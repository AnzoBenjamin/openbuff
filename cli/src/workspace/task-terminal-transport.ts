import { win32 } from 'node:path'

import { getSystemProcessEnv } from '../utils/env'

export type TerminalSize = { cols: number; rows: number }
export type TerminalExit = { code: number | null; signal: string | number | null }
export type TerminalSignal = 'SIGTERM' | 'SIGKILL'

export type SpawnTaskTerminal = (request: {
  argv: readonly string[]
  cwd: string
  size: TerminalSize
  onData: (bytes: Uint8Array) => void
  onDrain: () => void
  onEnd: () => void
}) => {
  exited: Promise<TerminalExit>
  isLive(): boolean
  write(bytes: Uint8Array): number
  resize(size: TerminalSize): void
  kill(signal: TerminalSignal): void
  close(): void
  unref(): void
}

/** Runtime presence, not a guarantee the host will allocate a PTY. */
export function canUseTaskTerminals(): boolean {
  return (process.platform === 'linux' || process.platform === 'darwin' || process.platform === 'win32') &&
    typeof Bun !== 'undefined' && typeof Bun.Terminal === 'function' && typeof Bun.spawn === 'function' &&
    Bun.semver.satisfies(Bun.version, '>=1.4.4')
}

export function localTaskTerminalArgv(): readonly string[] {
  // Never resolve a workspace program via PATH, SHELL, or COMSPEC.
  if (process.platform !== 'win32') return ['/bin/sh', '-i']
  const env = getSystemProcessEnv()
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT
  if (!systemRoot || !/^[a-z]:[\\/]/i.test(systemRoot)) throw new Error('Windows system directory is unavailable')
  return [win32.join(systemRoot, 'System32', 'cmd.exe'), '/d'] // /d disables AutoRun
}

export const spawnTaskTerminal: SpawnTaskTerminal = ({ argv, cwd, size, onData, onDrain, onEnd }) => {
  // An interactive local shell runs with the caller's existing OS rights. In
  // particular, it is not a sandbox for a repository or a grant to an agent.
  const env: NodeJS.ProcessEnv = { ...getSystemProcessEnv(), TERM: 'xterm-256color' }
  if (process.platform !== 'win32') {
    delete env.ENV
    delete env.BASH_ENV
  }
  const child = Bun.spawn([...argv], {
    cwd, env,
    // Inline allocation lets Bun own the child/slave pair. Unlike an inherited
    // stdio or pipe fallback, this keeps all three child streams on the PTY.
    terminal: {
      ...size,
      data(_terminal, bytes) { onData(bytes) },
      drain() { onDrain() },
      // This is a PTY-stream notification, never a child exit status. Linux
      // reports normal last-slave hangup as EIO (nonzero PTY status).
      exit() { onEnd() },
    },
  })
  const terminal = child.terminal!
  const childIsLive = () => child.exitCode === null && child.signalCode === null
  return {
    exited: child.exited.then(() => ({ code: child.exitCode, signal: child.signalCode })),
    isLive: () => childIsLive() && !terminal.closed,
    write: (bytes) => terminal.write(bytes),
    resize: ({ cols, rows }) => terminal.resize(cols, rows),
    kill(signal) { if (childIsLive()) child.kill(signal) },
    close: () => terminal.close(),
    unref() { try { terminal.unref() } finally { child.unref() } },
  }
}

// POSIX Bun 1.4.4 emits drain only when buffered writes become empty. On
// Windows, drain is a libuv write completion and Bun has already promoted
// all queued bytes into the next request (see WindowsStreamingWriter in
// src/io/PipeWriter.rs). Account for that request rather than granting a new
// full budget on every pulse. Both modes use only counters, never a JS queue.
export class TaskTerminalInputBudget {
  #active = 0
  #queued = 0

  constructor(readonly maxBytes: number, readonly perRequest = process.platform === 'win32') {}

  reserve(length: number): boolean {
    if (this.#active + this.#queued + length > this.maxBytes) return false
    if (this.perRequest && this.#active) this.#queued += length
    else this.#active += length
    return true
  }

  drain() {
    this.#active = this.#queued
    this.#queued = 0
  }
}

/** Fixed storage and byte cursors for copied historical and coalesced live slices. */
export class TaskTerminalTail {
  readonly #buffer: Uint8Array
  #end = 0
  #revision = 0
  #incomplete = false

  constructor(capacity: number) { this.#buffer = new Uint8Array(capacity) }

  get end() { return this.#end }
  get start() { return Math.max(0, this.#end - this.#buffer.byteLength) }

  append(bytes: Uint8Array) {
    const length = bytes.byteLength
    if (!length) return
    const retained = bytes.subarray(Math.max(0, length - this.#buffer.byteLength))
    this.#end += length
    this.#revision++
    const offset = (this.#end - retained.byteLength) % this.#buffer.byteLength
    const first = Math.min(retained.byteLength, this.#buffer.byteLength - offset)
    this.#buffer.set(retained.subarray(0, first), offset)
    this.#buffer.set(retained.subarray(first), 0)
  }

  copy(from = this.start, to = this.#end): Uint8Array {
    from = Math.max(from, this.start)
    if (from >= to) return new Uint8Array()
    const bytes = new Uint8Array(to - from)
    const offset = from % this.#buffer.byteLength
    const first = Math.min(bytes.byteLength, this.#buffer.byteLength - offset)
    bytes.set(this.#buffer.subarray(offset, offset + first))
    bytes.set(this.#buffer.subarray(0, bytes.byteLength - first), first)
    return bytes
  }

  markIncomplete() {
    this.#incomplete = true
    this.#revision++
  }

  capture(): { bytes: Uint8Array; truncated: boolean; revision: number } {
    return { bytes: this.copy(), truncated: this.start > 0 || this.#incomplete, revision: this.#revision }
  }
}
