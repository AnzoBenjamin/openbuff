import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'

import {
  finalizeOwnedLibrarianClone,
  prepareOwnedLibrarianClone,
} from '@codebuff/agent-runtime/tools/handlers/tool/spawn-agent-librarian-custody'
import { TEST_AGENT_RUNTIME_IMPL } from '@codebuff/common/testing/impl/agent-runtime'
import { hashActionInput } from '@codebuff/common/util/action-outcomes'
import { captureRootDeadline } from '@codebuff/common/util/execution-context'

import { loadHostConfigSnapshot, nodeConfigReadFs } from '../host-config'
import { createHostExecutionServices, executionClock } from '../host-execution'
import { getAgentRuntimeImpl } from '../impl/agent-runtime'
import { HarnessApprovalService } from '../services/harness-enforcement'
import { bindHostFileSystem } from '../services/host-filesystem'
import { LocalHarnessStore } from '../services/local-harness-store'
import {
  calibrateNativeClock, encodeNativeFrame, joinNativeScopeCleanup, nativeFilterSha256,
  NativeFrameDecoder, verifyNativeInstallation,
} from '../services/native-exec'
import { createNodeFileSystem } from '../tools/node-filesystem'

import type { ChildProcess } from 'node:child_process'
import type { ExecutionActor, ToolExecutionIdentity } from '@codebuff/common/types/contracts/client'
import type { ExecutionAdapterContext, ProfileRequest, Result } from '@codebuff/common/types/contracts/execution-context'
import type { CodebuffSpawn } from '@codebuff/common/types/spawn'
import type { HarnessApprovalRequest } from '../services/harness-enforcement'
import type { NativeHostExecution } from '../services/native-host-execution'
import type { FilesystemAuthorityPolicy } from '../tools/filesystem-authority'

const repo = 'https://github.com/acme/repo'
const rawRepo = 'https://github.com/Acme/Repo.git/'
const profile: ProfileRequest = {
  policy: 'workspace-write', preferredBackend: 'native-exec', allowBackendFallback: false,
  required: ['exact-env', 'filesystem-isolation', 'process-tree-containment', 'deadline-termination'],
}
const disposals: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose()
})
function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.cause)
  return result.value
}

function git(cwd: string, argv: string[]) {
  // Only local, owned fixture paths. This executor cannot use HTTP, SSH or rewrites.
  return execFileSync('/usr/bin/git', argv, { cwd, timeout: 2000, stdio: 'pipe', env: {
    HOME: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0',
  } })
}

type Plan = { argv: string[]; executable: string; cwd: string; mode: string; network: string;
  mounts: { source: string; destination: string; write: boolean }[]; env: [string, string][]; expiryNs: string }
type Options = {
  deny?: boolean; allowAll?: boolean; noGrant?: boolean; nonHostView?: boolean; portable?: boolean
  filesystemPolicy?: FilesystemAuthorityPolicy; extraEnv?: boolean; networkDenied?: boolean; missingRuntime?: boolean; preferSupervision?: boolean
  noIsolation?: boolean; incompleteScope?: boolean; noCheckout?: boolean; nonzero?: boolean
  replaceWhileApproving?: boolean; cancelWhileApproving?: boolean; cancelAtCommit?: boolean
}

/** Authentic SDK policy/permit/entry paths; the monitor protocol and scope facts are synthetic.
 * Only the inert identity holder and owned local Git fixture execute real processes. */
async function fixture(options: Options = {}) {
  const root = mkdtempSync('/tmp/openbuff-librarian-sdk-test-')
  disposals.push(() => rmSync(root, { recursive: true, force: true }))
  const checkoutHolders = new Map<string, { dev: bigint; ino: bigint }>()
  function recordHolder(cwd: string) {
    if (!/^\/tmp\/openbuff-librarian-[a-zA-Z0-9]{6}\/checkout$/.test(cwd)) throw new Error('Fixture refuses an unowned checkout path')
    const holder = dirname(cwd)
    const stat = lstatSync(holder, { bigint: true })
    if (!stat.isDirectory() || Number(stat.uid) !== process.getuid!() || (stat.mode & 0o077n)) throw new Error('Fixture requires a private holder')
    const seen = checkoutHolders.get(holder)
    if (seen && (seen.dev !== stat.dev || seen.ino !== stat.ino)) throw new Error('Fixture holder was replaced')
    checkoutHolders.set(holder, { dev: stat.dev, ino: stat.ino })
  }
  disposals.push(() => {
    for (const [holder, { dev, ino }] of checkoutHolders) {
      const stat = lstatSync(holder, { bigint: true, throwIfNoEntry: false })
      if (stat?.isDirectory() && stat.dev === dev && stat.ino === ino) rmSync(holder, { recursive: true })
    }
  })
  const bash = '/usr/bin/bash'
  const identityHolder = spawn(bash, ['-c', 'read -r fixture'], { env: {}, stdio: ['pipe', 'ignore', 'ignore'] })
  const identityClosed = new Promise<void>((resolve) => identityHolder.once('close', () => resolve()))
  disposals.push(async () => { identityHolder.stdin!.end(); await identityClosed })
  await new Promise<void>((resolve, reject) => {
    identityHolder.once('error', reject)
    identityHolder.once('spawn', resolve)
  })
  const sha256 = createHash('sha256').update(readFileSync(bash)).digest('hex')
  const installation = value(verifyNativeInstallation({
    artifact: { path: bash, sha256, platform: 'linux-x64-gnu', crateVersion: '0.1.0', workspaceProtocol: '1' },
    bwrap: { path: bash, sha256 },
  }))
  disposals.push(() => installation.close())
  const version = { execProtocol: 'openbuff.exec.v1', workspaceProtocol: '1', crateVersion: '0.1.0', platform: 'linux-x64-gnu' }
  const mapping = value(await calibrateNativeClock(installation, executionClock, () => {
    const stdout = new PassThrough(), stderr = new PassThrough()
    const child = Object.assign(new EventEmitter(), { stdout, stderr, kill: () => false })
    queueMicrotask(() => {
      stdout.end(JSON.stringify({ ...version, monotonicNs: '100000000' }))
      child.emit('close', 0)
    })
    return { ok: true, value: child as unknown as ChildProcess }
  }))
  const native: NativeHostExecution = {
    installation, mapping, clock: executionClock, runtimePaths: options.missingRuntime ? ['/usr/bin/git'] : ['/usr/bin/git', '/usr/lib/git-core'],
    network: options.networkDenied ? 'deny' : 'inherit', landlock: 'required',
  }
  const plans: Plan[] = [], approvals: HarnessApprovalRequest[] = []
  let launches = 0, entries = 0
  const abort = new AbortController()
  const executor: CodebuffSpawn = (executable, argv = [], spawnOptions) => {
    launches++
    expect(executable).toBe('/proc/self/fd/5')
    expect(argv.slice(0, 2)).toEqual(['exec', '--expiry-ns'])
    expect(spawnOptions).toMatchObject({ shell: false, detached: false })
    const decoder = new NativeFrameDecoder()
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough(), reports = new PassThrough()
    const scopeId = `synthetic-librarian-scope-${launches}`
    const waiter = { waiterPid: identityHolder.pid!, waiterStartTime: '42', pidNamespace: 'pid:[42]', namespaceDepth: 2 }
    const target = { targetPid: identityHolder.pid! + 1, targetStartTime: '43', targetLocalPid: 2 }
    const enforced = profile.required.filter((c) => !options.noIsolation || c !== 'filesystem-isolation')
      .map((capability) => ({ capability, status: 'enforced', evidenceId: scopeId }))
    let plan: Plan, nonce: object, closed = false, entered = false
    const report = (frame: object) => reports.write(encodeNativeFrame(frame))
    function finish() {
      if (closed) return
      closed = true
      const complete = !options.incompleteScope
      report({
        type: 'final', ...nonce, scopeId, ...waiter,
        ...(entered ? target : { targetPid: null, targetLocalPid: null, targetStartTime: null }),
        targetEntry: entered ? 'entered' : 'not-entered', exitCode: entered ? (options.nonzero ? 1 : 0) : null,
        signal: null, waitStatusSource: entered ? 'native-target-wait' : 'not-observed', wrapperExitCode: 0,
        wrapperSignal: null, cause: null, enforced,
        usage: { cpuMicros: 0, maxRssKiB: 0, scope: 'direct-and-adopted-wait4; maxrss is not aggregate tree memory' },
        targetUsage: entered ? { cpuMicros: 0, maxRssKiB: 0, scope: 'actual-target-wait4; maxrss is target peak' } : null,
        cleanup: { complete, scopeTier: 'linux-pid-namespace', pidNamespace: waiter.pidNamespace,
          namespaceAbsent: complete, initAbsent: complete, outerChildReaped: true, allChildrenReaped: complete,
          reapedPids: [], reapCount: 0, observationsTruncated: false, stopAtNs: null,
          observedAtNs: '100000000', originalExpiryNs: plan.expiryNs, signals: [] },
      })
      const drained = Promise.all([stdout, stderr, reports].map((stream) => new Promise<void>((resolve) => stream.once('end', resolve))))
      stdout.end(); stderr.end(); reports.end()
      void drained.then(() => { child.exitCode = 0; child.emit('close', 0, null) })
    }
    const control = new Writable({
      write(bytes, _encoding, done) {
        const frames = decoder.push(Buffer.from(bytes))
        done()
        for (const frame of frames) queueMicrotask(() => {
          if (frame.type === 'initialize') report({ type: 'initialized', ...version, filterDigests: { inherit: nativeFilterSha256('inherit') } })
          else if (frame.type === 'prepare') {
            nonce = { nonce: frame.nonce, planDigest: frame.planDigest, artifactSha256: frame.artifactSha256 }
            plan = JSON.parse(String(frame.planJson))
            plans.push(plan)
            recordHolder(plan.cwd)
            report({ type: 'prepared', ...nonce, scopeId, ...waiter, enforced })
          } else if (frame.type === 'commit') {
            entered = true
            entries++
            report({ type: 'target-created', ...nonce, scopeId, ...waiter, ...target })
            report({ type: 'target-entered', ...nonce, scopeId, ...waiter, ...target, pid: target.targetPid, observation: 'exec-image' })
            if (options.noCheckout) git(plan.cwd, ['init', '--quiet', '--template='])
            else if (!options.nonzero) {
              const source = join(root, 'source')
              mkdirSync(source)
              git(source, ['init', '--quiet', '--template='])
              writeFileSync(join(source, 'README.md'), 'owned, offline fixture\n')
              git(source, ['add', '--', 'README.md'])
              git(source, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid', 'commit', '--quiet', '-m', 'fixture'])
              git(plan.cwd, ['clone', '--quiet', '--template=', '--depth=1', '--no-local', '--', `file://${source}`, '.'])
            }
            if (options.cancelAtCommit) abort.abort()
            else finish()
          } else if (frame.type === 'stop') finish()
        })
      },
    })
    const child = Object.assign(new EventEmitter(), {
      pid: identityHolder.pid!, stdin, stdout, stderr, stdio: [stdin, stdout, stderr, control, reports],
      exitCode: null as number | null, signalCode: null, kill: () => false,
    })
    queueMicrotask(() => child.emit('spawn'))
    return child as unknown as ChildProcess
  }
  const env = { PATH: root, HOME: root, GIT_CONFIG_COUNT: '2', GIT_TEMPLATE_DIR: root, HTTPS_PROXY: 'not-for-git' }
  const captured = loadHostConfigSnapshot({ fs: nodeConfigReadFs, inputs: {
    environment: env, platform: process.platform, invocationCwd: root, projectRoot: root,
    home: { kind: 'none' }, globals: { kind: 'disabled' }, selection: { kind: 'none' },
    trust: { ancestorConfig: false, projectReadableRoots: false },
  } })
  if (captured.status !== 'complete') throw new Error(captured.cause)
  const store = new LocalHarnessStore(join(root, 'state'))
  const service = new HarnessApprovalService(store)
  const approvedScope = { repositoryId: 'local', workspaceId: 'local', runId: 'root-run', snapshotId: 'test-snapshot' }
  const host = value(createHostExecutionServices({
    snapshot: captured.snapshot, clock: executionClock, signal: abort.signal,
    boundary: value(captureRootDeadline({ clock: executionClock, limit: { kind: 'finite', durationMs: 10_000 } })),
    childInheritanceEnvironment: env, env: options.extraEnv ? { GIT_CONFIG_KEY_0: 'url.fixture.insteadOf' } : undefined,
    nativeExecution: native, spawn: executor, approvalMode: options.allowAll ? 'allow-all' : 'balanced',
    profile: options.portable ? { policy: 'workspace-write', preferredBackend: 'portable-ts', required: ['exact-env'], allowBackendFallback: false } : profile,
    resolveApprovalContext: async () => ({ ...approvedScope, service, receiptIds: [], isCurrent: () => !abort.signal.aborted }),
    requestApproval: async (input) => {
      approvals.push(input)
      const cwd = input.executionAuthority!.binding.cwd
      recordHolder(cwd)
      if (options.replaceWhileApproving) {
        renameSync(cwd, `${cwd}-original`)
        symlinkSync(root, cwd)
      }
      if (options.cancelWhileApproving) abort.abort()
      return !options.deny
    },
  }))
  disposals.push(async () => {
    abort.abort()
    const event = host.events.find((event) => 'facts' in event)
    if (event && 'facts' in event) await joinNativeScopeCleanup(event.facts.hostContextId)
  })
  const fs = bindHostFileSystem(createNodeFileSystem(), host.readPolicy)
  let actor: ExecutionActor | undefined
  let identity: ToolExecutionIdentity | undefined
  let context: Result<ExecutionAdapterContext> | undefined
  const impl = getAgentRuntimeImpl({
    ...TEST_AGENT_RUNTIME_IMPL, hostServices: host, apiKey: '', processSupervision: options.preferSupervision ? 'prefer' : 'off',
    fileSystem: fs, getFileSystemForActor: () => options.nonHostView ? { ...fs } : fs,
    registerExecutionActor: (p) => { actor = p.actor },
    executionForAction: (candidate) => {
      if (candidate !== identity || !context?.ok) throw new Error('foreign spawn')
      return context.value
    },
    onExecutionActionStart: (start) => {
      const { actionId, attemptId, basisId } = start.identity
      const scope = value(host.registerRun({ clientSessionId: 'librarian-test', parentRunId: actor!.runId,
        parentAgentId: actor!.agentId, rootRunId: actor!.rootRunId }))
      context = scope.action({ actionId, attemptId, basisId, signal: start.signal })
    },
    ...(options.noGrant ? {} : { librarianCheckoutHost: { nativeExecution: native, filesystemPolicy: options.filesystemPolicy } }),
  })
  await impl.startAgentRun({ agentId: 'test-root', agentState: { agentId: 'root-agent' }, ancestorRunIds: [], apiKey: '', logger: impl.logger } as Parameters<typeof impl.startAgentRun>[0])
  const input = { agents: [{ agent_type: 'librarian', params: { repoUrl: rawRepo } }] }
  const basis = { inputHash: hashActionInput('spawn_agents', input) }
  identity = { ...actor!, actionId: 'spawn-librarian', attemptId: 'one', basis,
    basisId: hashActionInput('openbuff.execution-b02-basis.v1', { basis, workspaceSnapshotId: null }) }
  await impl.onExecutionActionStart!({ identity, toolName: 'spawn_agents', input, signal: abort.signal })
  const prepare = (overrides: Partial<Parameters<typeof prepareOwnedLibrarianClone>[0]> = {}) =>
    prepareOwnedLibrarianClone({ startAgentRun: impl.startAgentRun, agentId: 'librarian-child',
      parentActor: actor, executionIdentity: identity, repoUrl: rawRepo, signal: abort.signal,
      planOnly: false, joinedInProcess: true, ...overrides })
  return { root, prepare, approvals, plans, launched: () => launches, entered: () => entries, host }
}

const answer = { type: 'structuredOutput', value: { status: 'answered', answer: 'Fixture evidence', relevantFiles: [] } }

// A user namespace may hide host UID 0 as overflow UID 65534. The stock
// preflight must refuse that install; it cannot exercise the positive lane.
const systemGitVisible = process.platform === 'linux' && process.arch === 'x64' &&
  ['/usr/bin/git', '/usr/lib/git-core'].every(path => {
    const info = lstatSync(path, { throwIfNoEntry: false })
    return info?.uid === 0 && (info.mode & 0o022) === 0
  })

describe.skipIf(!systemGitVisible)('SDK librarian custody (offline with root-owned system Git)', () => {
  test('exact approval plus a confirmed scoped checkout gives a usable answer and joined cleanup', async () => {
    const f = await fixture()
    const result = await f.prepare()
    if (result.status !== 'ready') throw new Error(JSON.stringify({ result, events: f.host.events }))
    expect(result.receipt.repoUrl).toBe(repo)
    expect(readFileSync(join(result.receipt.cloneDir, 'README.md'), 'utf8')).toBe('owned, offline fixture\n')
    expect(f.approvals).toHaveLength(1)
    expect(f.approvals[0].executionAuthority).toMatchObject({ version: 2, usage: 'one-target-dispatch', binding: { mode: 'assistant', processType: 'SYNC', projectRoot: f.root, cwd: result.receipt.cloneDir, detachTransferId: null } })
    expect(f.launched()).toBe(1)
    expect(f.entered()).toBe(1)
    const [plan] = f.plans
    expect(plan).toMatchObject({ executable: '/usr/bin/git', cwd: result.receipt.cloneDir, mode: 'linux-bwrap-seccomp', network: 'inherit' })
    expect(plan.argv.slice(-3)).toEqual(['--', repo, '.'])
    for (const flag of ['http.followRedirects=false', 'credential.helper=', 'core.hooksPath=/dev/null', '--template=', '--no-recurse-submodules']) expect(plan.argv).toContain(flag)
    expect(plan.mounts.filter((mount) => mount.write)).toEqual([expect.objectContaining({ source: plan.cwd, destination: plan.cwd })])
    expect(plan.mounts.some((mount) => mount.source === f.root)).toBe(false)
    expect(Object.fromEntries(plan.env)).toMatchObject({ HOME: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'https', GIT_TERMINAL_PROMPT: '0' })
    for (const name of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_TEMPLATE_DIR', 'HTTPS_PROXY']) expect(Object.fromEntries(plan.env)).not.toHaveProperty(name)
    const final = await finalizeOwnedLibrarianClone(result, answer, { retain: false })
    expect(final.value).toMatchObject({ status: 'answered', cloneStatus: 'completed', cloneCustody: 'cleaned', cloneRetained: false, cloneDir: '' })
    expect(existsSync(dirname(plan.cwd))).toBe(false)
  })

  test('explicit retention transfers the same checkout and does not remove its contents', async () => {
    const f = await fixture()
    const result = await f.prepare()
    if (result.status !== 'ready') throw new Error(JSON.stringify(result))
    const final = await finalizeOwnedLibrarianClone(result, answer, { retain: true })
    expect(final.value).toMatchObject({ status: 'answered', cloneStatus: 'completed', cloneCustody: 'retained', cloneRetained: true, cloneDir: f.plans[0].cwd })
    expect(readFileSync(join(final.value.cloneDir, 'README.md'), 'utf8')).toBe('owned, offline fixture\n')
  })

  test.each([
    ['missing host binding', { noGrant: true }, 0],
    ['virtual/copied filesystem view', { nonHostView: true }, 0],
    ['custom filesystem policy', { filesystemPolicy: { name: 'deny', evaluate: () => ({ allowed: false }) } }, 0],
    ['portable profile', { portable: true }, 0],
    ['missing trusted HTTPS helper mount', { missingRuntime: true }, 0],
    ['preferred supervision (no in-process fallback)', { preferSupervision: true }, 0],
    ['isolated network without GitHub access', { networkDenied: true }, 0],
    ['unproven clean environment', { extraEnv: true }, 0],
    ['allow-all policy without an exact approval', { allowAll: true }, 0],
    ['declined approval', { deny: true }, 1],
    ['directory changed while waiting for approval', { replaceWhileApproving: true }, 1],
    ['cancellation while waiting for approval', { cancelWhileApproving: true }, 1],
  ] as const)('refuses %s without starting a native or portable process', async (_label, options, approvalCalls) => {
    const f = await fixture(options)
    const result = await f.prepare()
    const final = await finalizeOwnedLibrarianClone(result, answer, { retain: true })
    expect(final.value).toMatchObject({ status: 'failed', cloneDir: '', cloneRetained: false })
    expect(f.approvals).toHaveLength(approvalCalls)
    expect(f.launched()).toBe(0)
    if ('replaceWhileApproving' in options) {
      expect(final.value.cloneCustody).toBe('unconfirmed')
      expect(existsSync(f.root)).toBe(true)
    }
  })

  test.each([
    ['filesystem isolation not enforced', { noIsolation: true }, 0, 'unconfirmed'],
    ['process settlement incomplete', { incompleteScope: true }, 1, 'unconfirmed'],
    ['successful exit with HEAD but no index', { noCheckout: true }, 1, 'cleaned'],
    ['nonzero exit', { nonzero: true }, 1, 'cleaned'],
    ['cancellation after native entry', { cancelAtCommit: true }, 1, 'cleaned'],
  ] as const)('does not manufacture success or retention: %s', async (_label, options, entries, custody) => {
    const f = await fixture(options)
    const result = await f.prepare()
    const final = await finalizeOwnedLibrarianClone(result, answer, { retain: true })
    expect(f.launched()).toBe(1)
    expect(f.entered()).toBe(entries)
    expect(final.value).toMatchObject({ status: 'failed', cloneDir: '', cloneRetained: false, cloneCustody: custody })
    expect(existsSync(dirname(f.plans[0].cwd))).toBe(custody === 'unconfirmed')
  })

  test('PLAN, unjoined work, non-GitHub URLs, and requests without an authenticated spawn never start', async () => {
    const f = await fixture()
    for (const options of [{ planOnly: true }, { joinedInProcess: false }, { repoUrl: 'file:///tmp/local' }, { executionIdentity: undefined }]) {
      expect(await f.prepare(options)).toMatchObject({ custody: 'not-created' })
    }
    expect(f.approvals).toHaveLength(0)
    expect(f.launched()).toBe(0)
  })
})
