import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'

import {
  TaskTerminalInputBudget,
  TaskTerminalTail,
  canUseTaskTerminals,
  localTaskTerminalArgv,
  spawnTaskTerminal,
} from './task-terminal-transport'

import type { SpawnTaskTerminal, TerminalExit, TerminalSignal, TerminalSize } from './task-terminal-transport'

export { canUseTaskTerminals }

export type TaskTerminal = {
  id: string
  generation: string
  title: string
  state: 'starting' | 'running' | 'stopping' | 'exited' | 'lost'
  exitCode?: number
  /** Confirmation is limited to the exact child and PTY, not its descendants. */
  cleanup?: 'confirmed' | 'unconfirmed'
  notice?: string
}

type Target = Pick<TaskTerminal, 'id' | 'generation'>
type OnData = (bytes: Uint8Array, historical: boolean) => void
type RootIdentity = { realpath: string; dev: bigint; ino: bigint }
type Options = {
  /** Host/test injection only; never sourced from a repository or a tool call. */
  argv?: readonly string[]
  spawn?: SpawnTaskTerminal
  identifyRoot?: (absolute: string) => RootIdentity
  maxTerminals?: number
  tailBytes?: number
  inputBudgetBytes?: number
  stopGraceMs?: number
  killWaitMs?: number
  drainMs?: number
}
type Observer = { cursor: number; receive: OnData }
type Entry = {
  row: TaskTerminal
  tail: TaskTerminalTail
  observers: Set<Observer>
  handle?: ReturnType<SpawnTaskTerminal>
  reaped?: TerminalExit
  ended: boolean
  done: boolean
  released: boolean
  stopRequested: boolean
  inputFailed: boolean
  input: TaskTerminalInputBudget
  delivery?: ReturnType<typeof setImmediate>
  deadline?: ReturnType<typeof setTimeout>
  settled: Promise<void>
  resolve: () => void
}

const INPUT_LIMIT = 'Terminal input budget reached. Wait for the PTY to drain; if it does not, stop the terminal.'
const NOOP = () => {}
const DESCENDANTS = 'Cleanup of descendants is not verified.'
const LIVE_GAP = 'Some live terminal output was dropped; only the latest output is retained.'
const bounded = (value: number | undefined, max: number) =>
  value !== undefined && Number.isInteger(value) && value > 0 ? Math.min(value, max) : max
const validSize = ({ cols, rows }: TerminalSize) =>
  Number.isInteger(cols) && cols > 0 && cols <= 1024 && Number.isInteger(rows) && rows > 0 && rows <= 512
const isLocalAbsolute = (path: string) => isAbsolute(path) && !path.includes('\0') &&
  (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path))

function identifyLocalRoot(absolute: string): RootIdentity {
  const realpath = realpathSync.native(absolute)
  if (!isLocalAbsolute(realpath)) throw new Error('Unsupported local worktree path')
  const info = lstatSync(realpath, { bigint: true })
  if (!info.isDirectory() || info.ino === 0n) throw new Error('Worktree identity is unavailable')
  return { realpath, dev: info.dev, ino: info.ino }
}

/**
 * One CLI-local worktree owner. The caller must admit the live local workspace
 * and gate activation/input/resize on its current trust, focus and mode. This
 * owner neither attaches to Jobs nor adopts PIDs, persists, or replays commands.
 * Disposing an observer only detaches the view; close the owner on scope exit.
 */
export class WorkspaceTaskTerminals {
  readonly #root: string
  readonly #basis?: RootIdentity
  readonly #identify: NonNullable<Options['identifyRoot']>
  readonly #spawn: SpawnTaskTerminal
  readonly #argv?: readonly string[]
  readonly #maxTerminals: number
  readonly #tailBytes: number
  readonly #inputBudget: number
  readonly #stopGrace: number
  readonly #killWait: number
  readonly #drainWait: number
  readonly #entries = new Map<string, Entry>()
  readonly #listeners = new Set<() => void>()
  #snapshot: readonly TaskTerminal[] = Object.freeze([])
  #closing?: Promise<void>
  #stale = false
  // Includes unresolved children, which remain represented even if their
  // active control window has expired.
  #occupied = 0
  #sequence = 0

  constructor(root: string, options: Options = {}) {
    this.#root = root
    this.#identify = options.identifyRoot ?? identifyLocalRoot
    this.#spawn = options.spawn ?? spawnTaskTerminal
    this.#argv = options.argv && [...options.argv]
    this.#maxTerminals = bounded(options.maxTerminals, 4)
    this.#tailBytes = bounded(options.tailBytes, 128 * 1024)
    this.#inputBudget = bounded(options.inputBudgetBytes, 1024 * 1024)
    this.#stopGrace = bounded(options.stopGraceMs, 350)
    this.#killWait = bounded(options.killWaitMs, 1000)
    this.#drainWait = bounded(options.drainMs, 1000)
    try {
      if (isLocalAbsolute(root)) this.#basis = { ...this.#identify(root) }
    } catch { /* reported as a sanitized refusal on explicit Start */ }
  }

  /** A replaced/unavailable root cannot subsequently revive this owner. */
  isCurrent = (): boolean => {
    if (this.#closing || this.#stale || !this.#basis) return false
    try {
      const current = this.#identify(this.#root)
      if (current.realpath === this.#basis.realpath && current.dev === this.#basis.dev && current.ino === this.#basis.ino) return true
    } catch { /* treat a failed identity check as stale */ }
    this.#stale = true
    for (const entry of this.#entries.values()) entry.observers.clear()
    return false
  }

  getSnapshot = (): readonly TaskTerminal[] => this.#snapshot

  subscribe = (callback: () => void): (() => void) => {
    this.#listeners.add(callback)
    return () => { this.#listeners.delete(callback) }
  }

  #publish() {
    this.#snapshot = Object.freeze([...this.#entries.values()].map((entry) => entry.row))
    for (const listener of [...this.#listeners]) {
      if (!this.#listeners.has(listener)) continue
      try { listener() } catch { /* a view callback cannot interrupt process custody */ }
    }
  }

  #patch(entry: Entry, patch: Partial<TaskTerminal>) {
    entry.row = Object.freeze({ ...entry.row, ...patch })
    if (this.#entries.get(entry.row.id) === entry) this.#publish()
  }

  start(size: TerminalSize): TaskTerminal {
    if (this.#closing) throw new Error('The local task-terminal owner is closed.')
    if (!validSize(size)) throw new Error('Invalid task terminal size.')
    if (!this.isCurrent()) throw new Error('The local worktree changed or is unavailable.')
    if (this.#spawn === spawnTaskTerminal && !canUseTaskTerminals()) throw new Error('Local task terminals are unavailable on this host.')
    if (this.#occupied >= this.#maxTerminals) throw new Error('Local task terminal process limit reached. Active or unresolved children occupy process slots.')
    if (this.#entries.size >= this.#maxTerminals) throw new Error('Local task terminal limit reached. Forget a settled terminal to free a display slot.')
    const completion = Promise.withResolvers<void>()
    const entry: Entry = {
      row: { id: randomUUID(), generation: randomUUID(), title: `Local terminal ${++this.#sequence}`, state: 'starting' },
      tail: new TaskTerminalTail(this.#tailBytes),
      observers: new Set(), ended: false, done: false, released: false, stopRequested: false,
      inputFailed: false, input: new TaskTerminalInputBudget(this.#inputBudget),
      settled: completion.promise, resolve: completion.resolve,
    }
    // Reserve custody before entering the driver so even a close during an
    // injected/re-entrant launch waits for this exact attempt to settle.
    this.#occupied++
    this.#entries.set(entry.row.id, entry)
    try {
      const argv = this.#argv ?? localTaskTerminalArgv()
      if (!argv[0] || !isLocalAbsolute(argv[0]) || argv.some((arg) => arg.includes('\0'))) throw new Error('Invalid shell argv')
      entry.handle = this.#spawn({
        argv, cwd: this.#basis!.realpath, size: { cols: size.cols, rows: size.rows },
        onData: (bytes) => this.#data(entry, bytes),
        onDrain: () => this.#drainInput(entry),
        onEnd: () => this.#streamEnded(entry),
      })
    } catch {
      entry.done = true
      clearTimeout(entry.deadline)
      this.#occupied--
      this.#entries.delete(entry.row.id)
      if (this.#snapshot.some((row) => row.id === entry.row.id)) this.#publish()
      entry.resolve()
      throw new Error('Could not start a local task terminal on this host.')
    }
    if (entry.stopRequested) this.#signal(entry, 'SIGTERM')
    void entry.handle.exited.then(
      (status) => this.#childExited(entry, status),
      () => this.#requestStop(entry, 'The terminal child exit could not be observed; stopping its owned handle.'),
    )
    // Bun accepts a cwd pathname, not an open directory handle. Recheck both
    // sides of spawn and stop on disagreement; this is not an atomic OS sandbox.
    if (this.#closing) throw new Error('The local task-terminal owner closed during launch; the child is being stopped.')
    if (!this.isCurrent()) {
      this.#requestStop(entry, 'The local worktree changed during launch; stopping the owned child.')
      throw new Error('The local worktree changed during launch; the task terminal is being stopped.')
    }
    this.#patch(entry, { state: 'running' })
    return entry.row
  }

  #find(target: Target): Entry | undefined {
    const entry = this.#entries.get(target.id)
    return entry?.row.generation === target.generation ? entry : undefined
  }

  capture(target: Target): { bytes: Uint8Array; truncated: boolean; revision: number } | undefined {
    const entry = this.#find(target)
    return entry && this.isCurrent() ? entry.tail.capture() : undefined
  }

  /**
   * Synchronously deliver one copied retained tail (if nonempty), then live
   * bytes in order on later turns. Bytes already replayed are never repeated
   * live. A live reader that falls behind the bounded tail skips the overwritten
   * prefix; capture().truncated discloses the history limit or an incomplete drain.
   * Unsubscribe does not close the PTY. A new observer starts with the tail again.
   */
  observe(target: Target, onData: OnData): () => void {
    const entry = this.#find(target)
    if (!entry || !this.isCurrent() || entry.observers.size >= 8) return NOOP
    const observer = { cursor: entry.tail.end, receive: onData }
    if (!entry.done) entry.observers.add(observer)
    this.#deliver(entry, observer, entry.tail.copy(), true)
    return () => { entry.observers.delete(observer) }
  }

  #deliver(entry: Entry, observer: Observer, bytes: Uint8Array, historical: boolean) {
    if (!bytes.byteLength) return
    try { observer.receive(bytes, historical) } catch { entry.observers.delete(observer) }
  }

  #data(entry: Entry, bytes: Uint8Array) {
    if (entry.done || entry.ended) return
    entry.tail.append(bytes)
    if (entry.observers.size && !entry.delivery) entry.delivery = setImmediate(() => this.#flush(entry))
  }

  #flush(entry: Entry) {
    if (entry.delivery) clearImmediate(entry.delivery)
    entry.delivery = undefined
    const end = entry.tail.end
    let gap = false
    for (const observer of [...entry.observers]) {
      if (!entry.observers.has(observer) || observer.cursor >= end) continue
      const from = observer.cursor
      observer.cursor = end
      gap ||= from < entry.tail.start
      this.#deliver(entry, observer, entry.tail.copy(from, end), false)
    }
    if (gap && !entry.done && !entry.row.notice) this.#patch(entry, { notice: LIVE_GAP })
  }

  #canControl(entry: Entry | undefined): entry is Entry & { handle: NonNullable<Entry['handle']> } {
    return !!entry && entry.row.state === 'running' && !entry.stopRequested && !entry.ended && !!entry.handle &&
      this.isCurrent() && entry.handle.isLive()
  }

  /** True means accepted by Bun for delivery, not that the child read the bytes. */
  send(target: Target, bytes: Uint8Array): boolean {
    const entry = this.#find(target)
    if (!this.#canControl(entry) || entry.inputFailed || !bytes.byteLength || bytes.byteLength > 64 * 1024) return false
    // Bun reports the whole accepted length, including native-buffered
    // bytes. Only native drain can restore credit; output is not a receipt.
    if (!entry.input.reserve(bytes.byteLength)) {
      if (entry.row.notice !== INPUT_LIMIT) this.#patch(entry, { notice: INPUT_LIMIT })
      return false
    }
    try {
      if (entry.handle.write(bytes) === bytes.byteLength) return true
    } catch { /* a failing write may still have accepted a prefix; never retry it */ }
    entry.inputFailed = true
    this.#patch(entry, { notice: 'The PTY no longer accepts terminal input.' })
    return false
  }

  #drainInput(entry: Entry) {
    if (entry.done || entry.ended) return
    entry.input.drain()
    if (entry.row.notice === INPUT_LIMIT) {
      // Do not invoke consumers from the native writer's drain callback.
      queueMicrotask(() => {
        if (!entry.done && entry.row.notice === INPUT_LIMIT) this.#patch(entry, { notice: undefined })
      })
    }
  }

  resize(target: Target, size: TerminalSize): boolean {
    const entry = this.#find(target)
    if (!validSize(size) || !this.#canControl(entry)) return false
    try {
      entry.handle.resize({ cols: size.cols, rows: size.rows })
      return true
    } catch { return false }
  }

  stop(target: Target): boolean {
    const entry = this.#find(target)
    // Ownership to cancel old effects survives a worktree replacement.
    return !!entry && this.#requestStop(entry)
  }

  #signal(entry: Entry, signal: TerminalSignal) {
    try { entry.handle?.kill(signal) } catch { /* only the exit receipt proves the result */ }
  }

  #requestStop(entry: Entry, notice = 'Stopping the owned terminal child.'): boolean {
    if (entry.done || entry.reaped || entry.stopRequested) return false
    entry.stopRequested = true
    entry.deadline = setTimeout(() => {
      if (entry.done || entry.reaped) return
      entry.deadline = setTimeout(() => this.#finish(entry), this.#killWait)
      this.#signal(entry, 'SIGKILL')
    }, this.#stopGrace)
    this.#signal(entry, 'SIGTERM')
    this.#patch(entry, { state: 'stopping', notice })
    return true
  }

  #streamEnded(entry: Entry) {
    if (entry.done || entry.ended) return
    entry.ended = true
    queueMicrotask(() => {
      if (entry.done) return
      if (entry.reaped) this.#finish(entry)
      else if (!entry.stopRequested) this.#patch(entry, { notice: 'The PTY stream ended; waiting for the owned child to exit.' })
    })
  }

  #childExited(entry: Entry, status: TerminalExit) {
    entry.reaped = status
    if (entry.done) {
      if (entry.released) this.#occupied--
      this.#patch(entry, {
        state: 'exited', ...this.#exitStatus(entry),
        notice: `Bun subsequently reaped the terminal child. Cleanup was not confirmed within the deadline. ${DESCENDANTS}`,
      })
      return
    }
    clearTimeout(entry.deadline)
    if (entry.ended) {
      this.#finish(entry)
    } else {
      entry.deadline = setTimeout(() => this.#finish(entry), this.#drainWait)
      this.#patch(entry, { state: 'stopping', notice: 'Draining terminal output after child exit.' })
    }
  }

  #exitStatus(entry: Entry): Pick<TaskTerminal, 'exitCode'> {
    return entry.reaped?.code != null ? { exitCode: entry.reaped.code } : {}
  }

  #finish(entry: Entry) {
    if (entry.done) return
    entry.done = true
    clearTimeout(entry.deadline)
    if (!entry.ended) entry.tail.markIncomplete()
    // If the stream or child fails to report completion, closing is still
    // best-effort. Unref first; closing ConPTY can continue asynchronously.
    const handle = entry.handle
    entry.handle = undefined
    if (handle) {
      if (!entry.ended || !entry.reaped) {
        try { handle.unref() } catch { /* cleanup will be marked unconfirmed */ }
      }
      try { handle.close(); entry.released = true } catch {
        try { handle.unref() } catch { /* exact release remains unconfirmed */ }
      }
    }
    if (entry.reaped && entry.released) this.#occupied--
    this.#flush(entry) // final data is visible before observers see the settled row
    entry.observers.clear()
    const notices = []
    const { signal } = entry.reaped ?? {}
    if (!entry.reaped) notices.push('Could not confirm that the terminal child exited.')
    else if (typeof signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(signal)) {
      notices.push(`Bun reaped the terminal child after ${signal}.`)
    } else if (typeof signal === 'number' && Number.isSafeInteger(signal) && signal > 0) {
      notices.push(`Bun reaped the terminal child after signal ${signal}.`)
    } else notices.push('Bun reaped the terminal child.')
    if (!entry.ended) notices.push('The PTY drain timed out; final output may be incomplete.')
    if (!entry.released) notices.push('Could not confirm PTY closure.')
    notices.push(DESCENDANTS)
    this.#patch(entry, {
      state: entry.reaped ? 'exited' : 'lost', ...this.#exitStatus(entry),
      cleanup: entry.reaped && entry.ended && entry.released ? 'confirmed' : 'unconfirmed',
      notice: notices.join(' '),
    })
    entry.resolve()
  }

  forget(target: Target): boolean {
    const entry = this.#find(target)
    // A lost row is not settled custody. Keep the unresolved receipt so a
    // host cannot discard/replace this owner and admit more unverified children.
    if (!entry || entry.row.state !== 'exited' || !entry.released) return false
    this.#entries.delete(entry.row.id)
    this.#publish()
    return true
  }

  close(): Promise<void> {
    if (!this.#closing) {
      const active = [...this.#entries.values()].filter((entry) => !entry.done)
      this.#closing = Promise.all(active.map((entry) => entry.settled)).then(() => {})
      for (const entry of active) this.#requestStop(entry)
    }
    return this.#closing
  }
}
