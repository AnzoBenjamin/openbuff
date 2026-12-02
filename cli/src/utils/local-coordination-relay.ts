import { spawn } from 'node:child_process'
import {
  constants,
  lstatSync,
  openSync,
  fstatSync,
  closeSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Database } from 'bun:sqlite'

import {
  connectCoordinationRelay,
  connectWorktreeJobsOwner,
  connectWorktreeJobsViewer,
  getConfiguredCredentialEnvKeys,
  openWorktreeJobDirectory,
  publishWorkspaceJobs,
  WELL_KNOWN_CREDENTIAL_ENV_KEYS,
  CoordinationHost,
  installCoordinationMailboxes,
  serveCoordinationRelay,
  type CoordinationMailboxTransfer,
  type CoordinationPort,
  type RelayCoordinationSession,
} from '@openbuff/sdk'

import { getConfigDir } from './auth'
import { getCliEnv, getSystemProcessEnv } from './env'
import {
  chooseLocalRelaySocket,
  localRelayPaths,
  publishLocalRelaySocket,
  readLocalRelaySocket,
} from './local-relay-endpoint'

export const LOCAL_COORDINATION_DAEMON_FLAG = '--openbuff-local-coordination'
let launch: ((profile: string) => void) | undefined
let jobsPublisher: ReturnType<typeof publishWorkspaceJobs> | undefined

export function enableStandaloneCoordination(
  entry: string,
  executable: string,
  compiledEntry = false,
) {
  if (!process.geteuid || process.platform === 'win32') return
  const compiled = compiledEntry || entry.includes('$bunfs')
  launch = (profile) => {
    const args = compiled
      ? [LOCAL_COORDINATION_DAEMON_FLAG]
      : ['run', entry, LOCAL_COORDINATION_DAEMON_FLAG]
    const runtime = getCliEnv().XDG_RUNTIME_DIR
    const child = spawn(executable, args, {
      detached: true,
      stdio: 'ignore',
      cwd: profile,
      // Forward only location hints; never inherit provider credentials.
      env: {
        OPENBUFF_CONFIG_DIR: profile,
        OPENBUFF_TELEMETRY: '0',
        DO_NOT_TRACK: '1',
        TMPDIR: tmpdir(),
        ...(runtime ? { XDG_RUNTIME_DIR: runtime } : {}),
      },
    })
    child.on('error', () => {})
    child.unref()
  }
  jobsPublisher ??= publishWorkspaceJobs({
    connect: (identity) => withLocalRelay((endpoint) => connectWorktreeJobsOwner({ ...endpoint, ...identity })),
    credentialValues: () => {
      const env = getSystemProcessEnv()
      const keys = new Set<string>(WELL_KNOWN_CREDENTIAL_ENV_KEYS)
      try { for (const key of getConfiguredCredentialEnvKeys(env)) keys.add(key) } catch { /* Still redact known keys. */ }
      return [...keys].flatMap((key) => env[key] ? [env[key]!] : [])
    },
  })
}

export const hasStandaloneCoordination = () => !!launch

export async function closeStandaloneJobPublisher() {
  const publisher = jobsPublisher
  jobsPublisher = undefined
  await publisher?.close(true)
}

function readToken(file: string): string {
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const info = fstatSync(fd)
    if (
      !info.isFile() ||
      info.uid !== process.geteuid?.() ||
      info.nlink !== 1 ||
      info.size !== 64 ||
      info.mode & 0o077
    )
      throw new Error('Invalid local coordination credential.')
    const bytes = Buffer.alloc(65)
    const count = readSync(fd, bytes, 0, bytes.length, null)
    const token = bytes.subarray(0, count).toString('utf8')
    if (!/^[a-f0-9]{64}$/.test(token))
      throw new Error('Invalid local coordination credential.')
    return token
  } finally {
    closeSync(fd)
  }
}

/** One crash-released OS lock covers state startup, the socket and all writes. */
export async function runLocalCoordinationRelay() {
  const paths = localRelayPaths(path.resolve(getConfigDir()))
  const { directory, tokenPath } = paths
  const lockPath = path.join(directory, 'authority.sqlite')
  try {
    writeFileSync(lockPath, '', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const lockStat = lstatSync(lockPath)
  if (
    !lockStat.isFile() ||
    lockStat.nlink !== 1 ||
    lockStat.uid !== process.geteuid?.() ||
    lockStat.mode & 0o077
  )
    throw new Error('Local coordination authority lock is unsafe.')
  const lock = new Database(lockPath)
  try {
    lock.run('PRAGMA busy_timeout = 0')
    lock.run('BEGIN EXCLUSIVE')
  } catch (error) {
    lock.close()
    if (
      String(error).toLowerCase().includes('locked') ||
      String(error).toLowerCase().includes('busy')
    )
      return
    throw error
  }
  try {
    let socketPath: string
    try {
      socketPath = readLocalRelaySocket(paths)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      socketPath = chooseLocalRelaySocket(paths, [
        getCliEnv().XDG_RUNTIME_DIR,
        tmpdir(),
      ])
    }
    const existing = lstatSync(socketPath, { throwIfNoEntry: false })
    if (existing) {
      if (!existing.isSocket() || existing.uid !== process.geteuid?.())
        throw new Error('Refusing an unsafe relay endpoint.')
      rmSync(socketPath)
    }
    let token: string
    try {
      token = readToken(tokenPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      token = randomBytes(32).toString('hex')
      writeFileSync(tokenPath, token, { flag: 'wx', mode: 0o600, flush: true })
    }
    const host = new CoordinationHost({
      path: path.join(directory, 'sessions.json'),
    })
    let active = 0
    let manageIdle: () => void = () => {}
    // A damaged job directory must not disable the separate mailbox plane.
    let worktreeJobs: ReturnType<typeof openWorktreeJobDirectory> | undefined
    try {
      worktreeJobs = openWorktreeJobDirectory(path.join(directory, 'job-directory.json'), path.join(directory, 'shared-job-stops.json'), path.join(directory, 'service-reservations.json'))
    } catch { /* Shared Jobs fails closed; local custody remains unchanged. */ }
    const relay = await serveCoordinationRelay({
      socketPath,
      token,
      host,
      worktreeJobs,
      onConnections: (count) => {
        active = count
        manageIdle()
      },
    })
    try {
      publishLocalRelaySocket(paths, socketPath)
    } catch (error) {
      await relay.close()
      throw error
    }
    await new Promise<void>((resolve) => {
      let closing = false
      let idle: ReturnType<typeof setTimeout> | undefined
      const finish = () => {
        if (closing) return
        closing = true
        if (idle) clearTimeout(idle)
        process.removeListener('SIGINT', finish)
        process.removeListener('SIGTERM', finish)
        void relay.close().then(resolve, resolve)
      }
      manageIdle = () => {
        if (idle) clearTimeout(idle)
        if (!closing && active === 0) idle = setTimeout(finish, 120_000)
      }
      process.once('SIGINT', finish)
      process.once('SIGTERM', finish)
      manageIdle()
    })
  } finally {
    lock.close()
  }
}

export function connectLocalCoordination(identity: {
  sessionId: string
  proof: string
  workspace: string
  label: string
  staged?: true
  observeOnly?: true
}) {
  return withLocalRelay(
    (endpoint) => connectCoordinationRelay({ ...endpoint, ...identity }),
    identity.observeOnly === true,
  )
}

export function connectLocalWorktreeJobs(cwd: string, operator?: string, existingOnly = false) {
  return withLocalRelay((endpoint) => connectWorktreeJobsViewer({ ...endpoint, cwd, operator }), existingOnly)
}

const MIN_LIVE_RECOVERY_DELAY = 50
const MAX_LIVE_RECOVERY_DELAY = 2_000

type RelayOpening = Promise<RelayCoordinationSession>
type LiveRelease = () => Promise<void>
type LocalLiveBinding = {
  steer: Parameters<CoordinationPort['bindLive']>[0]
  custody?: Parameters<CoordinationPort['bindLive']>[1]
  state: 'binding' | 'live' | 'superseded'
  remote?: { opening: RelayOpening; lease: Promise<LiveRelease | undefined> }
  releasing?: Promise<void>
}

export function reconnectingMailbox(
  id: string,
  connect: () => RelayOpening,
  initial?: RelayCoordinationSession,
): CoordinationPort & { ready(): Promise<void>; close(): Promise<void> } {
  const listeners = new Set<() => void>()
  let current: RelayOpening | undefined
  let closing: Promise<void> | undefined
  let live: LocalLiveBinding | undefined
  const idle = Promise.resolve()
  let released = idle
  let recovery: ReturnType<typeof setTimeout> | undefined
  let delay = MIN_LIVE_RECOVERY_DELAY
  const stopped = () => new Error('The mailbox owner is closed.')
  const superseded = () => new Error('The live mailbox owner was superseded.')
  const changed = () => {
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        /* Display callbacks do not own this connection. */
      }
    }
  }
  const cancelRecovery = () => {
    clearTimeout(recovery)
    recovery = undefined
  }
  const owns = (binding: LocalLiveBinding, opening: RelayOpening) =>
    !closing && live === binding && binding.state !== 'superseded' && current === opening
  const bindOn = (binding: LocalLiveBinding, opening: RelayOpening, port: RelayCoordinationSession) => {
    if (binding.remote?.opening === opening) return binding.remote.lease
    if (!owns(binding, opening)) return Promise.resolve(undefined)
    // A connection can finish accepting a bind while its local run releases it.
    // Order transitions so that late disposal cannot race the successor's bind.
    const lease = released.then(async () => {
      const active = () => owns(binding, opening) && !port.superseded
      if (!active()) return undefined
      const dispose = await port.bindLive((text, permit) => {
        if (!active() || !permit) return undefined
        return binding.steer(text, async () => active() && (await permit()) && active())
      }, binding.custody)
      if (!active() && dispose) {
        await dispose()
        return undefined
      }
      return dispose
    })
    binding.remote = { opening, lease }
    return lease
  }
  const release = (binding: LocalLiveBinding) => {
    if (binding.releasing) return binding.releasing
    if (live !== binding) return idle
    live = undefined
    cancelRecovery()
    delay = MIN_LIVE_RECOVERY_DELAY
    const remote = binding.remote
    binding.remote = undefined
    if (!remote) return idle
    binding.releasing = remote.lease.then((dispose) => dispose?.(), () => {})
    released = binding.releasing.catch(() => {})
    return binding.releasing
  }
  const recover = () => {
    const binding = live
    if (closing || current || recovery || binding?.state !== 'live') return
    recovery = setTimeout(() => {
      recovery = undefined
      if (closing || current || live !== binding || binding.state !== 'live') return
      void open().catch(() => {})
    }, delay)
    recovery.unref()
    delay = Math.min(delay * 2, MAX_LIVE_RECOVERY_DELAY)
  }
  const attach = (opening: RelayOpening) => {
    current = opening
    cancelRecovery()
    void opening.then((port) => {
      if (closing || current !== opening) return
      const unsubscribe = port.subscribe(() => {
        if (!closing && current === opening) changed()
      })
      void port.closed.then(() => {
        unsubscribe()
        if (current !== opening) return
        current = undefined
        if (port.superseded && live) live.state = 'superseded'
        recover()
        changed()
      })
      const binding = live
      if (binding?.state === 'live') {
        void bindOn(binding, opening, port).then((dispose) => {
          if (!owns(binding, opening)) return
          if (dispose) delay = MIN_LIVE_RECOVERY_DELAY
          // The replacement may already contain mail committed while offline.
          changed()
        }, () => {
          // A failed transport is handled by its close notification.
        })
      }
    }, () => {
      if (current !== opening) return
      current = undefined
      recover()
    })
    return opening
  }
  const open = () => {
    if (closing) throw stopped()
    if (live?.state === 'superseded') throw superseded()
    return current ?? attach(Promise.resolve().then(() => {
      if (closing) throw stopped()
      return connect()
    }))
  }
  const get = async () => {
    const port = await open()
    if (closing) throw stopped()
    if (port.superseded) throw superseded()
    return port
  }
  if (initial) attach(Promise.resolve(initial))
  return {
    id,
    durable: true,
    async ready() {
      await get()
    },
    async control(request, signal) {
      signal?.throwIfAborted()
      const port = await get()
      signal?.throwIfAborted()
      return port.control(request, signal)
    },
    subscribe(listener) {
      if (closing) return () => {}
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    pending: async (excludeIds) => (await get()).pending(excludeIds),
    acknowledge: async (ids) => (await get()).acknowledge(ids),
    publish: async (envelope, forModel) =>
      (await get()).publish(envelope, forModel),
    recordLaunch: async (envelope) => (await get()).recordLaunch(envelope),
    async bindLive(steer, custody) {
      if (live || typeof steer !== 'function') return undefined
      const opening = open()
      const binding: LocalLiveBinding = { steer, custody, state: 'binding' }
      live = binding
      try {
        const dispose = await bindOn(binding, opening, await opening)
        if (dispose && owns(binding, opening)) {
          binding.state = 'live'
          return () => release(binding)
        }
      } catch (error) {
        await release(binding)
        throw error
      }
      await release(binding)
      return undefined
    },
    sendAgentMail: async (to, input) => (await get()).sendAgentMail(to, input),
    close() {
      if (closing) return closing
      const opening = current
      closing = Promise.resolve().then(async () => {
        await Promise.all([opening?.then((port) => port.close(), () => {}), released])
      })
      current = undefined
      cancelRecovery()
      if (live) void release(live).catch(() => {})
      listeners.clear()
      return closing
    },
  }
}

export function installLocalCoordinationMailboxes(
  transfer: CoordinationMailboxTransfer,
): Promise<void> {
  return withLocalRelay((endpoint) =>
    installCoordinationMailboxes({ ...endpoint, transfer }),
  )
}

async function withLocalRelay<T>(
  use: (endpoint: { socketPath: string; token: string }) => Promise<T>,
  existingOnly = false,
): Promise<T> {
  const paths = localRelayPaths(path.resolve(getConfigDir()), !existingOnly)
  const connect = () =>
    use({
      socketPath: readLocalRelaySocket(paths),
      token: readToken(paths.tokenPath),
    })
  try {
    return await connect()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw error
    if (existingOnly || !launch) throw error
    launch(paths.profile)
  }
  // Only rendezvous startup retries; normal coordination is push-driven.
  const deadline = Date.now() + 6_000
  for (
    let delay = 25;
    Date.now() < deadline;
    delay = Math.min(150, delay * 2)
  ) {
    await new Promise<void>((done) => setTimeout(done, delay))
    try {
      return await connect()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw error
    }
  }
  throw new Error('The local coordination relay did not become ready.')
}
