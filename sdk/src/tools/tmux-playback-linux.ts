import { spawn, type SpawnOptions } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'

import type { ProcessIdentity } from '@codebuff/common/types/contracts/process-scope'
import { parseProcStat, readLinuxProcessIdentity } from '@codebuff/common/util/linux-process-scope'
import { createNodeProcessScope } from '@codebuff/common/util/node-process-scope'
import type { TmuxPlaybackReceipt } from '../../../agents/tmux-cli'
import { raceAbort } from './concurrency'

const tmux = '/usr/bin/tmux'
const bwrap = '/usr/bin/bwrap'
const transportNames = /^(?:tmux|bwrap|unshare|env|ssh|rsh|mosh|telnet|sh|bash|dash|zsh|ksh|fish|csh|tcsh|busybox)$/
const reservedMounts = ['/usr', '/lib', '/lib64', '/bin', '/proc', '/dev', '/etc', '/run']
const under = (root: string, entry: string) => entry === root || entry.startsWith(`${root}/`)
const plainAbsolutePath = (value: string) => isAbsolute(value) && resolve(value) === value &&
  !/[#;\\\x00-\x1f\x7f-\x9f]/.test(value) && Buffer.from(value).toString('utf8') === value

function stat(path: string): BigIntStats | undefined {
  try { return lstatSync(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}
const sameFile = (selected: BigIntStats, current: BigIntStats | undefined) =>
  current?.dev === selected.dev && current.ino === selected.ino && current.mode === selected.mode
const sameExecutable = (selected: BigIntStats, current: BigIntStats | undefined) =>
  sameFile(selected, current) && current?.size === selected.size && current.mtimeNs === selected.mtimeNs && current.ctimeNs === selected.ctimeNs

/** Held descriptors, not cwd or PATH strings substituted after approval. Only
 * the selected directory (not its parents) is mounted into the private server. */
export function pinTmuxTarget(executable: string, projectRoot: string, cwd: string) {
  if (!plainAbsolutePath(projectRoot) || !plainAbsolutePath(cwd) || !under(projectRoot, cwd) ||
    ['/', '/tmp', '/var', '/home', '/root', '/opt', '/srv', '/mnt'].includes(cwd) ||
    reservedMounts.some((prefix) => under(prefix, cwd)) || !plainAbsolutePath(executable) ||
    ['/proc', '/dev', '/run', '/etc'].some((prefix) => under(prefix, executable)) || transportNames.test(basename(executable))) return
  let cwdFd: number | undefined
  let exeFd: number | undefined
  try {
    if (realpathSync(cwd) !== cwd || realpathSync(executable) !== executable) return
    cwdFd = openSync(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    exeFd = openSync(executable, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    const dir = fstatSync(cwdFd, { bigint: true })
    const binary = fstatSync(exeFd, { bigint: true })
    const magic = Buffer.alloc(4)
    // Do not give tmux's execvp an arbitrary executable text file (ENOEXEC
    // fallback to a shell). A script can be passed as data to its approved ELF.
    if (!binary.isFile() || !(binary.mode & 0o111n) || readSync(exeFd, magic, 0, 4, 0) !== 4 ||
      !magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return
    const directoryFd = cwdFd, executableFd = exeFd
    const isCurrent = () => {
      try {
        return realpathSync(cwd) === cwd && realpathSync(executable) === executable &&
          sameFile(dir, stat(cwd)) && sameExecutable(binary, stat(executable))
      } catch { return false }
    }
    if (!isCurrent()) return
    cwdFd = exeFd = undefined
    return Object.freeze({ executable, cwd, directoryFd, executableFd, isCurrent, close() {
      closeSync(directoryFd)
      closeSync(executableFd)
    } })
  } catch { return }
  finally {
    if (cwdFd !== undefined) closeSync(cwdFd)
    if (exeFd !== undefined) closeSync(exeFd)
  }
}

type PinnedTarget = NonNullable<ReturnType<typeof pinTmuxTarget>>
type ClientResult = { code: number | null; overflow: boolean; output: string }
export type OwnedTmuxSession = {
  start(signal: AbortSignal): Promise<void>
  command(args: readonly string[], signal: AbortSignal, maxBytes?: number): Promise<ClientResult>
  close(): Promise<TmuxPlaybackReceipt['cleanup']>
}

// Exact environment for both tmux sides. No credential, loader, shell startup,
// tmux socket, config directory, or TERMINFO override is inherited.
const environment = { PATH: '/usr/bin:/bin', SHELL: '/bin/sh', LANG: 'C.UTF-8', TERM: 'xterm', HOME: '/tmp', XDG_CONFIG_HOME: '/tmp', TMPDIR: '/tmp' }
const controlMs = 1_000
const missing = { kind: 'failed', serverExited: false, socketReleased: false, scratchReleased: false } as const

function ownProcess(command: string, argv: string[], options: SpawnOptions) {
  const child = spawn(command, argv, { ...options, shell: false })
  const scope = createNodeProcessScope(child, { detached: options.detached === true && child.pid !== undefined })
  let done = false
  let started = child.pid !== undefined
  child.on('error', () => { /* wait for close; it also follows an unsuccessful spawn */ })
  child.once('spawn', () => { started = true })
  const wait = new Promise<number | null>((settle) => child.once('close', (code) => { done = true; settle(code) }))
  return { child, scope, wait, get done() { return done || child.exitCode !== null || child.signalCode !== null }, get started() { return started } }
}

const sameProcess = (selected: ProcessIdentity, current: ProcessIdentity) =>
  selected.pid === current.pid && selected.startTime === current.startTime && selected.pgid === current.pgid &&
  selected.sid === current.sid && selected.pidNamespace === current.pidNamespace

/** Own a foreground tmux as PID 1. tmux pane PTYs establish new sessions, so
 * finding an empty server process group alone would not cover the target.
 * Kernel PID-namespace teardown precedes reap of its init, including setsid
 * descendants. Verify init belongs to our group before allowing any pane. */
export function openLinuxTmuxSession(target: PinnedTarget): OwnedTmuxSession {
  // No TMPDIR or user-selected socket name. The bound pathname has only this
  // short, fresh 0700 parent and no user/server config file.
  const scratch = mkdtempSync('/tmp/openbuff-tmux-')
  const socket = join(scratch, 's')
  let scratchIdentity: BigIntStats | undefined
  try { scratchIdentity = stat(scratch) } catch { /* no setup without scratch custody */ }
  let socketIdentity: BigIntStats | undefined
  let server: ReturnType<typeof ownProcess> | undefined
  let anchor: ProcessIdentity | undefined
  let clientUnjoined: ReturnType<typeof ownProcess> | undefined
  let closing: Promise<TmuxPlaybackReceipt['cleanup']> | undefined
  const ownsScratch = () => !!scratchIdentity?.isDirectory() && scratchIdentity.uid === BigInt(process.getuid!()) &&
    (scratchIdentity.mode & 0o777n) === 0o700n && sameFile(scratchIdentity, stat(scratch))
  const ownsServer = () => {
    try {
      return !!server && !server.done && !!anchor && sameProcess(anchor, readLinuxProcessIdentity(anchor.pid)) &&
        ownsScratch() && !!socketIdentity?.isSocket() && sameFile(socketIdentity, stat(socket))
    } catch { return false }
  }
  async function client(args: readonly string[], signal: AbortSignal, maxBytes = 1024): Promise<ClientResult> {
    signal.throwIfAborted()
    if (clientUnjoined || !ownsServer()) return { code: null, overflow: false, output: '' }
    const call = ownProcess(tmux, ['-N', '-f', '/dev/null', '-S', socket, ...args], {
      cwd: scratch, env: { ...environment, HOME: scratch, XDG_CONFIG_HOME: scratch, TMPDIR: scratch },
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const limit = new AbortController()
    const commandSignal = AbortSignal.any([signal, limit.signal, AbortSignal.timeout(controlMs)])
    const chunks: Buffer[] = []
    let bytes = 0
    let overflow = false
    let drained = false
    call.child.stdout!.once('error', () => limit.abort())
    call.child.stdout!.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > maxBytes) { overflow = true; limit.abort(); return }
      chunks.push(chunk)
    })
    let code: number | null = null
    let interrupted = false
    try { code = await raceAbort(call.wait, commandSignal) }
    catch { interrupted = true }
    finally {
      try {
        const cleanup = await call.scope.requestStop(overflow ? 'output-limit' : interrupted ? 'owner-cancel' : 'normal-leader-exit')
        if (cleanup.status !== 'complete' || !cleanup.satisfiesSelectedTier) clientUnjoined = call
        drained = cleanup.finalObservation.streams.stdout === 'drained'
      } catch { clientUnjoined = call }
    }
    signal.throwIfAborted()
    if (clientUnjoined || !ownsServer()) return { code: null, overflow: false, output: '' }
    if (overflow) return { code, overflow, output: '' }
    if (interrupted || !drained) return { code: null, overflow: false, output: '' }
    try { return { code, overflow: false, output: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)) } }
    catch { return { code: null, overflow: false, output: '' } }
  }

  return {
    async start(signal) {
      signal.throwIfAborted()
      if (server || closing || !ownsScratch() || !target.isCurrent()) throw new Error('Cannot enter the owned tmux server.')
      server = ownProcess(bwrap, ['--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--disable-userns',
        '--die-with-parent', '--as-pid-1', '--cap-drop', 'ALL', '--info-fd', '3',
        '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin', '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
        '--dev', '/dev', '--proc', '/proc', '--dir', '/tmp', '--bind', scratch, scratch,
        '--ro-bind-fd', '4', target.cwd, '--ro-bind-fd', '5', target.executable,
        '--chdir', target.cwd, '--', tmux, '-D', '-f', '/dev/null', '-S', socket], {
        cwd: scratch, env: environment, detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'pipe', target.directoryFd, target.executableFd],
      })
      const infoStream = server.child.stdio[3] as Readable
      let info = '', ended = false, invalid = false
      infoStream.on('data', (chunk: Buffer) => {
        if (info.length + chunk.length > 1024) invalid = true
        else info += chunk.toString('utf8')
      })
      infoStream.once('end', () => { ended = true })
      infoStream.once('error', () => { invalid = true })
      const setup = AbortSignal.any([signal, AbortSignal.timeout(1_500)])
      while (!ended || !(socketIdentity = stat(socket))) {
        if (invalid || server.done || !ownsScratch()) throw new Error('The foreground tmux did not start.')
        await sleep(15, undefined, { signal: setup })
      }
      setup.throwIfAborted()
      if (invalid || !socketIdentity.isSocket() || socketIdentity.uid !== scratchIdentity!.uid) throw new Error('Unconfirmed private socket.')
      const metadata = JSON.parse(info)
      const pid = metadata['child-pid']
      const outer = readLinuxProcessIdentity(server.child.pid!)
      if (!Number.isSafeInteger(pid) || pid < 2 || outer.pgid !== outer.pid || outer.sid !== outer.pid)
        throw new Error('The owned namespace is not in the launch process group.')
      const init = readLinuxProcessIdentity(pid)
      if (init.pgid !== outer.pgid || init.sid !== outer.sid || init.pidNamespace === outer.pidNamespace ||
        init.pidNamespace !== `pid:[${metadata['pid-namespace']}]`)
        throw new Error('The owned namespace init could not be joined.')
      anchor = init
      const identity = await client(['display-message', '-p', '#{pid}'], setup)
      if (identity.code !== 0 || identity.output.trim() !== '1') throw new Error('tmux is not the owned namespace init.')
      for (const args of [['set-option', '-gw', 'remain-on-exit', 'on'], ['set-option', '-gw', 'remain-on-exit-format', ''],
        ['set-option', '-g', 'history-limit', '0']]) {
        if ((await client(args, setup)).code !== 0) throw new Error('Cannot configure the isolated tmux server.')
      }
    },
    async command(args, signal, maxBytes) {
      if (closing) return { code: null, overflow: false, output: '' }
      return client(args, signal, maxBytes)
    },
    close() {
      return closing ??= (async () => {
        if (ownsServer() && !clientUnjoined) await client(['kill-server'], AbortSignal.timeout(200)).catch(() => {})
        try {
          const joined = await server?.scope.requestStop('owner-shutdown')
          if (joined && (joined.status !== 'complete' || !joined.satisfiesSelectedTier ||
            (server?.started && joined.observedTier !== 'posix-owned-group'))) return missing
          if (server?.started && !await joinNamespaceExit(server.child.pid!, anchor)) return missing
        } catch { return missing }
        if (clientUnjoined) return { ...missing, serverExited: true }
        let socketReleased = false, scratchReleased = false
        try {
          if (ownsScratch()) {
            const current = stat(socket)
            if (current?.isSocket() && (!socketIdentity || sameFile(socketIdentity, current))) unlinkSync(socket)
            socketReleased = stat(socket) === undefined
            if (socketReleased) {
              rmdirSync(scratch) // Never traverse/unlink new files left by the target.
              scratchReleased = stat(scratch) === undefined
            }
          }
        } catch { /* retain whatever we did not positively release */ }
        return { kind: socketReleased && scratchReleased ? 'complete' : 'failed', serverExited: true, socketReleased, scratchReleased }
      })()
    },
  }
}

// The generic group scope intentionally ignores different PID namespaces.
// Prove the *kernel* teardown separately: the namespace init can't become a
// zombie until the kernel killed and reaped the other tasks in its namespace.
// On partial setup with no init observation, don't credit anything less than
// extinction of the entire private carrier group.
async function joinNamespaceExit(group: number, init: ProcessIdentity | undefined): Promise<boolean> {
  const until = performance.now() + 300
  do {
    try {
      if (!init) process.kill(-group, 0)
      else {
        const { identity, state } = parseProcStat(readFileSync(`/proc/${init.pid}/stat`, 'utf8'))
        if (identity.startTime !== init.startTime || 'ZXx'.includes(state)) return true
      }
    } catch (error) {
      return ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')
    }
    await sleep(10)
  } while (performance.now() < until)
  return false
}
