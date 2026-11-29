import { spawn as nodeSpawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { constants } from 'node:fs'
import { createConnection } from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createNodeProcessScope } from '@codebuff/common/util/node-process-scope'

import { ExecutionRefusalError } from '../services/execution-launch'
import { raceAbort } from './concurrency'

import type { ChildProcess } from 'node:child_process'
import type {
  BoundResourceFactory,
  BoundResourcePort,
  ExecutionAdapterContext,
  TargetDescription,
} from '@codebuff/common/types/contracts/execution-context'
import type { OwnedProcessScope } from '@codebuff/common/types/contracts/process-scope'
import type { WebArtifact } from '@codebuff/common/types/browser-evidence'

// RWEB-0 verified the published 0.41.2 Linux x64 GNU binary. The private
// daemon protocol is tied to these bytes, not just to a version banner.
const PIN = 'c4351f3802ffa5254d8c69f20a52e2fcf56925c6016fcf4203db25a07d811379'
const NATIVE_BYTES_LIMIT = 96 * 1024 * 1024
const MAX_FRAME_BYTES = 2 * 1024 * 1024

export class BrowserDaemonError extends Error {}
export class BrowserTransportError extends Error {}
export class BrowserUnavailableError extends Error {}

export type ResearchBrowserContext = ExecutionAdapterContext & {
  resources: BoundResourceFactory
  chromePath: () => string
  captureArtifact?: (artifact: WebArtifact) => void
}

type OwnedProcess = {
  child: ChildProcess
  resource: BoundResourcePort
  scope: OwnedProcessScope
}

export async function selectResearchBrowserExecutable(
  environment: Readonly<Record<string, string | undefined>>,
) {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new BrowserUnavailableError(
      'The verified agent-browser backend supports Linux x64 only.',
    )
  }
  const override = environment.OPENBUFF_AGENT_BROWSER_PATH
  if (override && !path.isAbsolute(override)) {
    throw new BrowserUnavailableError(
      'OPENBUFF_AGENT_BROWSER_PATH must name an absolute native executable path.',
    )
  }
  const candidates = override
    ? [override]
    : (environment.PATH ?? '')
        .split(path.delimiter)
        .filter((dir) => path.isAbsolute(dir))
        .flatMap((dir) => [
          path.join(dir, 'agent-browser-linux-x64'),
          path.join(dir, 'agent-browser'),
        ])
  for (const candidate of new Set(candidates)) {
    try {
      const executable = await realpath(candidate)
      const info = await stat(executable)
      if (
        !info.isFile() ||
        info.size > NATIVE_BYTES_LIMIT ||
        info.size < 1_000_000
      )
        continue
      await access(executable, constants.X_OK)
      const bytes = await readFile(executable)
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (digest === PIN) return bytes
    } catch {
      // Not a verified, executable candidate. Never probe it by executing it.
    }
  }
  throw new BrowserUnavailableError(
    'The verified native agent-browser 0.41.2 (Linux x64 GNU) was not found. Set OPENBUFF_AGENT_BROWSER_PATH to its native executable; Openbuff does not install it.',
  )
}

function exactEnvironment(
  inheritedNames: readonly string[],
  privateHome: string,
  extra: Record<string, string>,
) {
  return {
    ...Object.fromEntries(inheritedNames.map((name) => [name, undefined])),
    // A private home and fixed PATH also prevent user/project browser config,
    // credential helpers, proxy vars and dynamic loader settings from entering.
    PATH: '/usr/bin:/bin',
    HOME: privateHome,
    TMPDIR: privateHome,
    XDG_CONFIG_HOME: privateHome,
    XDG_CACHE_HOME: privateHome,
    XDG_DATA_HOME: privateHome,
    XDG_RUNTIME_DIR: privateHome,
    LANG: 'C.UTF-8',
    ...extra,
  }
}

async function startProcess(params: {
  context: ResearchBrowserContext
  executable: string
  argv: readonly string[]
  privateHome: string
  environmentOverlay: Record<string, string | undefined>
  branchId: 'research.chrome' | 'research.agent-browser'
  signal: AbortSignal
  onOwnerAbort: () => void
}): Promise<OwnedProcess> {
  const { context, privateHome, branchId, environmentOverlay, signal } = params
  signal.throwIfAborted()
  const target: TargetDescription = {
    executable: params.executable,
    argv: params.argv,
    cwd: context.projectRoot,
    projectRoot: context.projectRoot,
    allowedPaths: context.allowedPaths,
    mode: context.mode,
    profile: context.profile,
    family: 'chrome',
    branchId,
    processType: 'BACKGROUND',
    environmentOverlay,
    adapterOptions: {
      runtime: 'node',
      shell: false,
      stdio: 'ignore-ignore-pipe',
      detached: true,
    },
  }
  const bound = context.resources(target)
  if (!bound.ok) throw new ExecutionRefusalError(bound)
  const lease = bound.value.request(context.execution)
  if (!lease.ok) throw new ExecutionRefusalError(lease)
  let owned: OwnedProcess | undefined
  try {
    const prepared = lease.value.prepareLaunch()
    if (!prepared.ok) throw new ExecutionRefusalError(prepared)
    const admitted = await prepared.value.admit(signal)
    if (!admitted.ok) throw new ExecutionRefusalError(admitted)
    signal.throwIfAborted()
    let started: Promise<void> | undefined
    const dispatched = prepared.value.dispatchNow(
      admitted.value.permit,
      (input, observer) => {
        // Slice no secrets out of an already spawned process. Check the exact
        // environment registered with the host before the child can enter.
        if (
          input.env.HOME !== privateHome ||
          Object.entries(input.env).some(
            ([name, value]) => environmentOverlay[name] !== value,
          )
        ) {
          throw new BrowserUnavailableError(
            'The host could not isolate the browser child environment.',
          )
        }
        const child = (context.spawn ?? nodeSpawn)(
          input.executable,
          [...input.argv],
          {
            cwd: input.cwd,
            env: input.env,
            shell: false,
            detached: true,
            stdio: ['ignore', 'ignore', 'pipe'],
          },
        )
        const onOwnerAbort = params.onOwnerAbort
        input.resourceSignal.addEventListener('abort', onOwnerAbort, {
          once: true,
        })
        if (input.resourceSignal.aborted) onOwnerAbort()
        child.once('close', () =>
          input.resourceSignal.removeEventListener('abort', onOwnerAbort),
        )
        const clock = prepared.value.clock()
        const time = clock.nowMs()
        const scope = createNodeProcessScope(child, {
          signal: input.resourceSignal,
          detached: true,
          clock,
          remainingMs: () =>
            input.resourceRemainingMs === null
              ? null
              : Math.max(0, input.resourceRemainingMs - (clock.nowMs() - time)),
          originalDeadline: input.deadlines.resourceLifetime,
          onStop: () => {
            observer.cleanupCommitted()
          },
          launchFacts: () => prepared.value.facts(),
        })
        owned = { child, scope, resource: bound.value }
        started = new Promise<void>((resolve, reject) => {
          child.once('spawn', () => {
            if (!child.pid) {
              reject(
                new BrowserUnavailableError(
                  `${branchId} did not report a PID.`,
                ),
              )
              return
            }
            const receipt = observer.spawnObserved({
              source: 'node-spawn-event',
              pid: child.pid,
            })
            if (receipt.ok) resolve()
            else reject(new ExecutionRefusalError(receipt))
          })
          child.on('error', (error) => {
            observer.failure({
              source: 'node-error-event',
              cause: error.message,
            })
            reject(error)
          })
          child.once('exit', () =>
            reject(
              new BrowserUnavailableError(`${branchId} exited during startup.`),
            ),
          )
        })
        return child
      },
    )
    if (!dispatched.ok) {
      if (dispatched.reason === 'dispatch-failed')
        throw new BrowserUnavailableError(
          `${branchId} could not start: ${dispatched.cause}`,
        )
      throw new ExecutionRefusalError(dispatched)
    }
    if (!owned || !started)
      throw new BrowserUnavailableError(`${branchId} was not dispatched.`)
    await raceAbort(started, signal)
    return owned
  } catch (error) {
    if (owned) await stopProcess(owned)
    throw error
  } finally {
    lease.value.release()
  }
}

async function stopProcess(process: OwnedProcess) {
  const result = await process.scope.requestStop('owner-shutdown')
  if (result.status !== 'complete')
    throw new BrowserTransportError(
      `Managed browser cleanup unconfirmed: ${result.cause ?? result.status}`,
    )
}

function querySocket(
  socketPath: string,
  command: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  signal.throwIfAborted()
  // No upstream CLI invocation here: its auto-start path may detach a daemon
  // into a new process group if a session disappears between two calls. Send
  // only the fixed adapter commands to the already-observed foreground daemon.
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    const id = randomUUID()
    let bytes = 0
    const chunks: Buffer[] = []
    const finish = (error?: unknown, data?: Record<string, unknown>) => {
      signal.removeEventListener('abort', abort)
      socket.destroy()
      if (data) resolve(data)
      else reject(error)
    }
    const abort = () =>
      finish(
        new BrowserTransportError(
          `Browser ${String(command.action)} was interrupted.`,
        ),
      )
    signal.addEventListener('abort', abort, { once: true })
    socket.once('connect', () =>
      socket.write(JSON.stringify({ ...command, id }) + '\n'),
    )
    socket.once('error', () =>
      finish(
        new BrowserTransportError(
          'The owned browser daemon connection failed.',
        ),
      ),
    )
    socket.once('end', () =>
      finish(
        new BrowserTransportError(
          'The browser daemon closed without a result.',
        ),
      ),
    )
    socket.on('data', (chunk: Buffer) => {
      const newline = chunk.indexOf(10)
      const part = newline === -1 ? chunk : chunk.subarray(0, newline)
      bytes += part.length
      if (bytes > MAX_FRAME_BYTES)
        return finish(
          new BrowserTransportError(
            'Browser response exceeded the wire limit.',
          ),
        )
      chunks.push(part)
      if (newline === -1) return
      try {
        const reply = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'))
        if (reply?.id !== id || typeof reply.success !== 'boolean')
          throw new BrowserTransportError('Invalid browser daemon response.')
        if (!reply.success)
          throw new BrowserDaemonError(
            typeof reply.error === 'string'
              ? reply.error.slice(0, 1000)
              : 'Browser rejected the operation without an error message.',
          )
        if (
          !reply.data ||
          typeof reply.data !== 'object' ||
          Array.isArray(reply.data)
        )
          throw new BrowserTransportError('Missing browser daemon result data.')
        finish(undefined, reply.data)
      } catch (error) {
        finish(error)
      }
    })
  })
}

async function refuseMachineChromePolicies() {
  // These are the system policy roots of the supported Linux distributions.
  // Policy can override --proxy-server, even with a private Chrome home.
  for (const root of [
    '/etc/opt/chrome/policies',
    '/etc/opt/chrome_for_testing/policies',
    '/etc/chromium/policies',
    '/etc/chromium-browser/policies',
  ]) {
    for (const level of ['managed', 'recommended']) {
      try {
        if (
          (await readdir(path.join(root, level))).some((name) =>
            name.endsWith('.json'),
          )
        ) {
          throw new BrowserUnavailableError(
            'Rendered research is unavailable when Chrome has system policy files that can replace its egress configuration.',
          )
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
}

export type AgentBrowserSession = Awaited<ReturnType<typeof startAgentBrowser>>

export async function startAgentBrowser(params: {
  executable: Buffer
  proxyUrl: string
  context: ResearchBrowserContext
  inheritedNames: readonly string[]
  signal: AbortSignal
  onOwnerAbort: () => void
  trackCleanup: (cleanup: () => Promise<void>) => void
}) {
  const { context, executable, proxyUrl, signal } = params
  signal.throwIfAborted()
  // Do not inherit the legacy --no-sandbox fallbacks. Untrusted public pages
  // are rendered only when this Chrome can actually start with its sandbox.
  let chromePath: string
  try {
    chromePath = await realpath(context.chromePath())
    await access(chromePath, constants.X_OK)
  } catch {
    throw new BrowserUnavailableError(
      'Chrome or Chromium was not found. Set CHROME_PATH to its executable.',
    )
  }
  await refuseMachineChromePolicies()
  signal.throwIfAborted()
  // Keep the Unix socket path short even when project/temp paths are long.
  const work = await mkdtemp('/tmp/ob-rweb-')
  const profile = path.join(work, 'chrome')
  const socketPath = path.join(work, 'research.sock')
  const processes: OwnedProcess[] = []
  let closed: Promise<void> | undefined
  const close = () =>
    (closed ??= (async () => {
      const results = await Promise.allSettled(processes.map(stopProcess))
      const failure = results.find((result) => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
      await rm(work, { recursive: true, force: true })
    })())
  params.trackCleanup(close)
  try {
    // Spawn a private copy of the bytes that were verified, not an install
    // pathname that could have changed since verification.
    const staged = path.join(work, 'agent-browser')
    await writeFile(staged, executable, { mode: 0o500, flag: 'wx' })
    // Chrome is a separate directly observed process group, not the
    // agent-browser daemon's unobserved, separately grouped grandchild.
    await mkdir(profile, { mode: 0o700 })
    const chrome = await startProcess({
      context,
      executable: chromePath,
      privateHome: work,
      signal,
      onOwnerAbort: params.onOwnerAbort,
      branchId: 'research.chrome',
      environmentOverlay: exactEnvironment(params.inheritedNames, work, {}),
      argv: [
        '--headless=new',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-extensions',
        '--disable-sync',
        '--disable-component-update',
        '--disable-dev-shm-usage',
        '--disable-breakpad',
        '--disable-crash-reporter',
        '--disable-quic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        // Explicit HTTP URLs must reach the checked HTTP transport; upgrades
        // specified by the origin (redirects/HSTS) remain subject to the proxy.
        '--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable',
        `--proxy-server=${proxyUrl}`,
        '--proxy-bypass-list=<-loopback>',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        '--window-size=1280,720',
        'about:blank',
      ],
    })
    processes.push(chrome)
    const daemon = await startProcess({
      context,
      executable: staged,
      privateHome: work,
      signal,
      onOwnerAbort: params.onOwnerAbort,
      branchId: 'research.agent-browser',
      argv: [],
      environmentOverlay: exactEnvironment(params.inheritedNames, work, {
        AGENT_BROWSER_DAEMON: '1',
        AGENT_BROWSER_SESSION: 'research',
        AGENT_BROWSER_SOCKET_DIR: work,
        AGENT_BROWSER_NO_WEBMCP: '1',
        AGENT_BROWSER_NO_VERSION_CHECK: '1',
        AGENT_BROWSER_IDLE_TIMEOUT_MS: '0',
        AGENT_BROWSER_AUTOSAVE_INTERVAL_MS: '0',
      }),
    })
    processes.push(daemon)
    const portPath = path.join(profile, 'DevToolsActivePort')
    for (;;) {
      signal.throwIfAborted()
      if (
        processes.some(
          ({ child }) => child.exitCode !== null || child.signalCode !== null,
        )
      )
        throw new BrowserUnavailableError(
          'Chrome or agent-browser exited before becoming ready.',
        )
      const [port, endpoint] = (
        await readFile(portPath, 'utf8').catch(() => '')
      )
        .trim()
        .split('\n')
      if (
        port &&
        /^[1-9]\d{0,4}$/.test(port) &&
        Number(port) <= 65535 &&
        /^\/devtools\/browser\/[a-f0-9-]+$/i.test(endpoint ?? '') &&
        (await lstat(socketPath).catch(() => undefined))?.isSocket()
      ) {
        await querySocket(
          socketPath,
          { action: 'launch', cdpUrl: `ws://127.0.0.1:${port}${endpoint}` },
          signal,
        )
        break
      }
      await delay(25, undefined, { signal })
    }
    return {
      work,
      resources: [chrome.resource, daemon.resource],
      close,
      command: (command: Record<string, unknown>, signal: AbortSignal) =>
        querySocket(socketPath, command, signal),
    }
  } catch (error) {
    await close()
    if (error instanceof ExecutionRefusalError || signal.aborted) throw error
    throw new BrowserUnavailableError(
      error instanceof Error
        ? error.message
        : 'Managed browser could not start.',
    )
  }
}
