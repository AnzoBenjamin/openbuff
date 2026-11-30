import { lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, sep } from 'node:path'

import { normalizeLibrarianRepoUrl } from '@codebuff/agent-runtime/tools/handlers/tool/spawn-agent-librarian-custody'
import { isExecutionDeadlineSignal } from '@codebuff/common/util/execution-context'
import { deriveProjectOnlyReadPolicy } from '@codebuff/common/util/project-path-containment'

import { CREDENTIAL_ENV_KEYS } from '../credential-env-keys'
import { admitNodeLaunch, dispatchNodeLaunch } from './execution-launch'
import { bindHostFileSystem, hasGuardedProjectReads } from './host-filesystem'
import { captureNativeMountPolicy, nativeAdapterOptions } from './native-exec'
import {
  captureRegisteredNativeTarget, inheritNativeExecutionPort, registerPreparedNativeLaunch,
} from './native-host-execution'
import { getDefaultFilesystemAuthority } from '../tools/filesystem-authority'

import type {
  LibrarianCloneRequest, LibrarianClonePreflight,
} from '@codebuff/agent-runtime/tools/handlers/tool/spawn-agent-librarian-custody'
import type { TerminalExecutionStatus } from '@codebuff/common/tools/params/tool/run-terminal-command'
import type { ExecutionActor, ToolExecutionIdentity } from '@codebuff/common/types/contracts/client'
import type { Capability, ExecutionAdapterContext, TargetDescription } from '@codebuff/common/types/contracts/execution-context'
import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'
import type { RunHostServices } from '../host-execution'
import type { NodeDispatchHandle } from './execution-launch'
import type { NativeHostExecution } from './native-host-execution'
import type { FilesystemAuthorityPolicy } from '../tools/filesystem-authority'

/** Internal composition inputs, not a grant. The exact launch still needs an existing v2 approval. */
export type LibrarianCheckoutHost = Readonly<{
  nativeExecution: NativeHostExecution
  filesystemPolicy: FilesystemAuthorityPolicy | undefined
}>

const GIT = '/usr/bin/git'
const GIT_EXEC = '/usr/lib/git-core'
const BRANCH = 'sdk.librarian-owned-checkout'
const required: readonly Capability[] = ['exact-env', 'filesystem-isolation', 'process-tree-containment', 'deadline-termination']
const cloneEnvironment = Object.freeze({
  LC_ALL: 'C', PATH: '/dev/null', HOME: '/dev/null', XDG_CONFIG_HOME: '/dev/null', NETRC: '/dev/null',
  GIT_EXEC_PATH: GIT_EXEC,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'https', GIT_PROTOCOL_FROM_USER: '0', GIT_CEILING_DIRECTORIES: '/tmp',
})
const cloneArgs = (source: string) => Object.freeze([
  '--no-pager',
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.attributesFile=/dev/null',
  '-c', 'core.fsmonitor=false', '-c', 'core.symlinks=false',
  '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', '-c', 'credential.helper=',
  '-c', 'http.sslVerify=true', '-c', 'http.proxy=', '-c', 'http.followRedirects=false',
  '-c', 'submodule.recurse=false',
  'clone', '--quiet', '--no-local', '--depth=1', '--single-branch', '--no-tags',
  '--no-recurse-submodules', '--template=', '--', source, '.',
])
function encloses(root: string, target: string): boolean {
  const suffix = relative(root, target)
  return suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix)
}

function trustedGitRuntime() {
  try {
    const pin = (entry: string, directory: boolean) => {
      const stat = lstatSync(entry, { bigint: true })
      if (realpathSync(entry) !== entry || stat.uid !== 0n || (stat.mode & 0o022n) !== 0n ||
          !(directory ? stat.isDirectory() : stat.isFile() && (stat.mode & 0o111n) !== 0n)) throw new Error('Git runtime not trusted')
      return { source: entry, dev: String(stat.dev), ino: String(stat.ino) }
    }
    // The exact package paths are held by the native mount, even where an
    // ancestor directory of the binary can be renamed by the local operator.
    const helper = `${GIT_EXEC}/git-remote-https`
    const helperTarget = realpathSync(helper)
    if (helperTarget !== helper && helperTarget !== `${GIT_EXEC}/git-remote-http`) return
    pin(helperTarget, false)
    return [pin(GIT, false), pin(GIT_EXEC, true)]
  } catch { return }
}

function settled(request: LibrarianCloneRequest, status: TerminalExecutionStatus, checkout = false) {
  return { ...request, settlement: 'confirmed', executionStatus: status, ...(checkout && { checkout: 'confirmed' }) }
}

/** The platform's native transport must join, reap, and positively observe the whole scope. */
async function observeCheckout(node: NodeDispatchHandle) {
  if (!node.nativeResult || node.scope.tier !== 'linux-pid-namespace') {
    await node.scope.requestStop('adapter-error')
    return
  }
  const signal = node.input.resourceSignal
  const abortStatus = (): TerminalExecutionStatus => ({ version: 1,
    kind: isExecutionDeadlineSignal(signal) || signal.reason?.name === 'TimeoutError' ? 'timed-out' : 'cancelled' })
  node.child.stdin?.end()
  const { promise: cancelled, resolve } = Promise.withResolvers<undefined>()
  const onAbort = () => resolve(undefined)
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const final = signal.aborted ? undefined : await Promise.race([node.nativeResult, cancelled])
    if (signal.aborted) {
      const status = abortStatus()
      const cleanup = await node.scope.requestStop(status.kind === 'timed-out' ? 'deadline' : 'owner-cancel')
      return cleanup.status === 'complete' && cleanup.satisfiesSelectedTier ? status : undefined
    }
    if (!final?.ok || final.value.targetEntry !== 'entered' || final.value.waitStatusSource !== 'native-target-wait' ||
        final.value.cleanup.scopeTier !== 'linux-pid-namespace' || !final.value.cleanup.complete ||
        !required.every((capability) => final.value.enforced.some((fact) => fact.capability === capability && fact.status === 'enforced'))) return
    const observation = await node.scope.observe()
    if (observation.leader !== 'exited-reaped' || observation.scopePresence !== 'absent' ||
        observation.identity !== 'verified' || !observation.membershipComplete ||
        observation.streams.stdout !== 'drained' || observation.streams.stderr !== 'drained') return
    if (signal.aborted) return abortStatus()
    return final.value.exitCode === null ? { version: 1, kind: 'signalled' } as const
      : { version: 1, kind: 'exited', source: 'host', exitCode: final.value.exitCode } as const
  } finally { signal.removeEventListener('abort', onAbort) }
}

/** Only this fixed checkout producer can consume the SDK's host-bound spawn action. */
export function createLibrarianClonePreflight(options: {
  host: RunHostServices
  checkoutHost: LibrarianCheckoutHost
  registeredSpawn(identity: ToolExecutionIdentity): ExecutionAdapterContext | undefined
  fileSystemForActor(actor: ExecutionActor): CodebuffFileSystem | undefined
}): LibrarianClonePreflight | undefined {
  const { host, checkoutHost, registeredSpawn, fileSystemForActor } = options
  const native = { ...checkoutHost.nativeExecution, runtimePaths: Object.freeze([...checkoutHost.nativeExecution.runtimePaths]) }
  // A per-path callback cannot pre-authorize the unknown tree produced by Git.
  // An absent explicit filesystem policy is required, not a fallback from denial.
  if (checkoutHost.filesystemPolicy !== undefined || native.network !== 'inherit' || process.platform !== 'linux') return
  const snapshot = host.provider.snapshot
  const credentialNames = new Set([...CREDENTIAL_ENV_KEYS, ...snapshot.credentialNames])
  if (Object.keys(cloneEnvironment).some((name) => credentialNames.has(name))) return
  const environmentOverlay = Object.freeze({
    ...Object.fromEntries(Object.keys(snapshot.inputs.environment).map((name) => [name, undefined])),
    ...cloneEnvironment,
  })

  return (source, signal, { parentActor, spawn }) => {
    if (!parentActor || !spawn || parentActor.runId !== parentActor.rootRunId ||
        spawn.runId !== parentActor.runId || spawn.rootRunId !== parentActor.rootRunId || spawn.agentId !== parentActor.agentId ||
        signal.aborted || host.rootSignal.aborted || normalizeLibrarianRepoUrl(source.repoUrl) !== source.repoUrl) return
    const gitRuntime = trustedGitRuntime()
    if (!gitRuntime) return
    const context = registeredSpawn(spawn)
    if (!context || context.projectRoot !== snapshot.inputs.projectRoot) return
    const original = host.execution.actionRegistration(context.execution)
    if (!original.ok || !original.value.bounds || original.value.signal.aborted) return
    const { correlation, bounds } = original.value
    if (correlation.kind !== 'action' || correlation.owner.rootRunId !== spawn.rootRunId ||
        correlation.owner.parentRunId !== spawn.runId || correlation.owner.parentAgentId !== spawn.agentId ||
        correlation.actionId !== spawn.actionId || correlation.attemptId !== spawn.attemptId || correlation.basisId !== spawn.basisId ||
        bounds.mode !== 'assistant' || bounds.projectRoot !== context.projectRoot || bounds.profile.policy !== 'workspace-write' ||
        bounds.profile.preferredBackend !== 'native-exec' || bounds.profile.allowBackendFallback ||
        !required.every((capability) => bounds.profile.required.includes(capability))) return
    const fs = fileSystemForActor(parentActor)
    // The WeakMap-backed guarded factory proves this is the real host FS, not
    // a virtual/copied adapter merely asserting hostProcessView. Attenuated
    // actor tokens also cannot use the ordinary host's temporary-write lane.
    if (!fs || fs.hostProcessView !== true || fs.hostReadPolicy !== host.readPolicy ||
        !hasGuardedProjectReads(bindHostFileSystem(fs, deriveProjectOnlyReadPolicy(host.readPolicy)))) return
    const filesystem = getDefaultFilesystemAuthority(bounds.projectRoot, fs)
    let consumed = false
    return async (request, cloneSignal, _origin, checkout) => {
      const refused = () => settled(request, { version: 1, kind: 'refused' })
      if (consumed || request.schemaVersion !== 1 || request.repoUrl !== source.repoUrl || request.agentId !== source.agentId ||
          !/^\/tmp\/openbuff-librarian-[a-zA-Z0-9]{6}\/checkout$/.test(request.cloneDir)) return refused()
      consumed = true
      const cwd = request.cloneDir
      const authorizesDirectory = async (phase: 'resolve' | 'commit') => {
        for (const path of [dirname(cwd), cwd]) {
          for (const operation of ['create', 'delete'] as const) {
            const result = await filesystem.authorizePath(path, operation, phase)
            if (!result.allowed || result.path.canonicalPath !== path || result.path.operationPath !== path) return false
          }
        }
        return true
      }
      if (encloses(bounds.projectRoot, cwd) || !await authorizesDirectory('resolve') || !await checkout.matches(true)) return refused()

      const budget = host.execution.deriveBudget({ parent: original.value.budget, memoKey: `librarian:${request.custodyId}`,
        limit: { kind: 'finite', durationMs: Math.min(600_000, (host.terminalTimeoutPolicy?.maxSeconds ?? 600) * 1000) } })
      if (!budget.ok) return refused()
      const requestScope = host.execution.registerRequest({ budget: budget.value, signal: AbortSignal.any([original.value.signal, cloneSignal]) })
      if (!requestScope.ok) return refused()
      const port = host.execution.bindAction({ ...original.value, budget: budget.value, request: requestScope.value })
      if (!port.ok) return refused()
      inheritNativeExecutionPort(context.execution, port.value)

      // The generic native adapter mounts projectRoot and allowPaths writable.
      // Capture it against a *checkout-only* mount roster instead. Keep the
      // original project in the B02 approval for correlation; independently
      // match the native pins to the held inode and the selected installation.
      const mounts = captureNativeMountPolicy({ projectRoot: cwd, allowedPaths: [], policy: bounds.profile.policy, runtimePaths: native.runtimePaths })
      if (!mounts.ok) return refused()
      const writable = mounts.value.mounts.filter((mount) => mount.write)
      if (writable.length !== 1 || writable[0].source !== cwd || writable[0].destination !== cwd ||
          writable[0].dev !== checkout.dev || writable[0].ino !== checkout.ino ||
          !gitRuntime.every(({ source, dev, ino }) => mounts.value.mounts.some((mount) =>
            !mount.write && mount.source === source && mount.destination === source && mount.dev === dev && mount.ino === ino)) ||
          mounts.value.mounts.some((mount) => !mount.write && (encloses(mount.destination, cwd) || encloses(cwd, mount.destination))) ||
          mounts.value.symlinks.some(([, destination]) => encloses(cwd, destination) || encloses(destination, cwd))) return refused()
      const pins = nativeAdapterOptions(native.installation, mounts.value, { network: 'inherit', landlock: native.landlock ?? 'optional' })
      if (!pins.ok) return refused()
      const target = captureRegisteredNativeTarget(port.value, {
        executable: GIT, argv: cloneArgs(source.repoUrl), cwd, projectRoot: cwd, allowedPaths: [],
        mode: 'assistant', processType: 'SYNC', profile: bounds.profile, family: 'native-role', branchId: BRANCH,
        environmentOverlay, adapterOptions: { runtime: 'node', shell: false, detached: false, stdio: 'pipe', librarianCustodyId: request.custodyId },
      })
      if (!target.ok || Object.entries(pins.value).some(([key, expected]) => target.value.adapterOptions[key] !== expected)) return refused()
      const bound: TargetDescription = Object.freeze({ ...target.value, projectRoot: bounds.projectRoot })
      const prepared = port.value.prepareTarget({ target: bound })
      if (!prepared.ok) return refused()
      registerPreparedNativeLaunch(port.value, bound, prepared.value)
      const facts = prepared.value.facts()
      // Constants survive credential stripping (checked above); any extra run
      // env name that was not in the captured host roster increases this count.
      if (facts.profile.selected?.backend !== 'native-exec' || facts.profile.selected.cancellation !== 'os-scoped' ||
          facts.environment.entryCount !== Object.keys(cloneEnvironment).length || facts.environment.delegationIds.length) return refused()
      const admission = await admitNodeLaunch(prepared.value, port.value.signal)
      const approval = host.getTerminalLaunchMetadata(facts.launchId)
      if (!admission.ok || !approval?.approvalReceiptId || approval.executionBindingDigest !== facts.executionBindingDigest) return refused()
      if (cloneSignal.aborted || !await authorizesDirectory('commit') || !await checkout.matches(true)) return refused()
      if (cloneSignal.aborted || port.value.signal?.aborted || JSON.stringify(trustedGitRuntime()) !== JSON.stringify(gitRuntime)) return refused()
      const dispatch = dispatchNodeLaunch(admission.value, () => { throw new Error('Librarian has no portable fallback') })
      // Once dispatch is attempted, only native scope evidence can prove no
      // more processes own the directory, even if the transport threw.
      if (!dispatch.ok) return
      const executionStatus = await observeCheckout(dispatch.value)
      if (!executionStatus) return
      const verified = executionStatus.kind === 'exited' && executionStatus.exitCode === 0 &&
        !cloneSignal.aborted && await checkout.matches() && await checkout.hasCheckedOutIndex()
      return settled(request, executionStatus, verified)
    }
  }
}
