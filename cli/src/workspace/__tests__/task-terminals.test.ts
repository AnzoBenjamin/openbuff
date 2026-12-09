import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'

import { TaskTerminalInputBudget } from '../task-terminal-transport'
import { WorkspaceTaskTerminals } from '../task-terminals'

import type { TaskTerminal } from '../task-terminals'

const size = { cols: 80, rows: 24 }
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const bytes = (text: string) => encoder.encode(text)
const text = (value: Uint8Array | undefined) => decoder.decode(value)
const root = join(tmpdir(), 'openbuff-fake-task-terminal')
type Options = NonNullable<ConstructorParameters<typeof WorkspaceTaskTerminals>[1]>
type Spawn = NonNullable<Options['spawn']>
type Launch = Parameters<Spawn>[0]
type Exit = Awaited<ReturnType<Spawn>['exited']>

function fixture(overrides?: Options, workspaceRoot = root) {
  let basis = { realpath: root, dev: 10n, ino: 20n }
  const children: ControlledTerminal[] = []
  const store = new WorkspaceTaskTerminals(workspaceRoot, {
    argv: [process.execPath],
    identifyRoot: () => basis,
    spawn(launch) {
      const child = new ControlledTerminal(launch)
      children.push(child)
      return child
    },
    ...overrides,
  })
  return { store, children, replaceBasis: (patch: Partial<typeof basis>) => { basis = { ...basis, ...patch } } }
}

class ControlledTerminal implements ReturnType<Spawn> {
  #exit = Promise.withResolvers<Exit>()
  readonly exited = this.#exit.promise
  readonly signals: ('SIGTERM' | 'SIGKILL')[] = []
  closeCount = 0
  unrefCount = 0
  lastWrite = ''
  writeCount = 0
  lastSize = size
  live = true

  constructor(readonly launch: Launch) {}
  isLive() { return this.live }
  write(data: Uint8Array) { this.lastWrite = text(data); this.writeCount++; return data.byteLength }
  resize(next: typeof size) { this.lastSize = { ...next } }
  kill(signal: 'SIGTERM' | 'SIGKILL') { this.signals.push(signal) }
  close() { this.closeCount++ }
  unref() { this.unrefCount++ }

  emit(value: string) { this.launch.onData(bytes(value)) }
  exit(code: number | null = 0) {
    this.live = false
    this.#exit.resolve({ code, signal: code === null ? this.signals.at(-1) ?? 'SIGTERM' : null })
  }
  finish(code: number | null = 0) { this.exit(code); this.launch.onEnd() }
}

async function until(check: () => boolean, failure: string) {
  const deadline = performance.now() + 2_000
  while (!check()) {
    if (performance.now() > deadline) throw new Error(failure)
    await Bun.sleep(5)
  }
}

const forged = (row: TaskTerminal) => ({ id: row.id, generation: `${row.generation}-stale` })

test('starts only explicitly; snapshots and effects are scoped to the exact owner and generation', async () => {
  const { store, children } = fixture()
  const { store: other, children: otherChildren } = fixture()
  const states: TaskTerminal['state'][] = []
  const unsubscribe = store.subscribe(() => { states.push(store.getSnapshot()[0]!.state) })
  expect(store.isCurrent()).toBe(true)
  expect(store.getSnapshot()).toEqual([])
  expect(children).toHaveLength(0)
  const first = store.start(size)
  const child = children[0]!
  expect(first).toMatchObject({ state: 'running' })
  expect(child.launch).toMatchObject({ cwd: root, argv: [process.execPath], size })
  const second = other.start(size)
  let foreignDelivery = false
  for (const target of [forged(first), { id: first.id, generation: second.generation }, second]) {
    store.observe(target, () => { foreignDelivery = true })()
    expect(store.capture(target)).toBeUndefined()
    expect(store.send(target, bytes('bad'))).toBe(false)
    expect(store.resize(target, size)).toBe(false)
    expect(store.stop(target)).toBe(false)
    expect(store.forget(target)).toBe(false)
  }
  expect(store.send(first, bytes('ok'))).toBe(true)
  expect(child.lastWrite).toBe('ok')
  expect(store.resize(first, { cols: 100, rows: 33 })).toBe(true)
  expect(child.lastSize).toEqual({ cols: 100, rows: 33 })
  const unchanged = store.getSnapshot()
  child.emit('chunk')
  expect(store.getSnapshot()).toBe(unchanged)
  expect(foreignDelivery).toBe(false)
  expect(store.forget(first)).toBe(false)
  child.finish(3)
  await until(() => states.at(-1) === 'exited', 'owned child did not settle')
  expect(store.getSnapshot()[0]).toMatchObject({ exitCode: 3, cleanup: 'confirmed' })
  expect(first.state).toBe('running') // published rows are not mutated
  unsubscribe()
  expect(store.forget(first)).toBe(true)
  expect(store.capture(first)).toBeUndefined()
  await store.close()
  const closing = other.close()
  // Exercise the other owner's independent close without waiting its deadline.
  expect(other.isCurrent()).toBe(false)
  expect(other.stop(second)).toBe(false)
  otherChildren[0]!.finish()
  await closing
})

test('refuses a changed canonical path, device or inode without losing stop custody', async () => {
  for (const patch of [{ realpath: `${root}-other` }, { dev: 11n }, { ino: 21n }]) {
    const { store, children, replaceBasis } = fixture()
    const row = store.start(size)
    const child = children[0]!
    child.emit('old root')
    replaceBasis(patch)
    expect(store.isCurrent()).toBe(false)
    expect(() => store.start(size)).toThrow(/worktree/i)
    expect(store.capture(row)).toBeUndefined()
    let observed = false
    store.observe(row, () => { observed = true })()
    expect(observed).toBe(false)
    expect(store.send(row, bytes('bad'))).toBe(false)
    expect(store.resize(row, size)).toBe(false)
    expect(store.stop(row)).toBe(true)
    expect(child.signals).toEqual(['SIGTERM'])
    child.finish(null)
    await store.close()
    expect(store.getSnapshot()[0]).toMatchObject({ state: 'exited', cleanup: 'confirmed' })
  }
})

test('the default identity reader detects same-path directory replacement', async () => {
  const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), 'openbuff-pty-root-'))
  const workspace = join(scratch, 'root')
  mkdirSync(workspace)
  const { store, children } = fixture({ identifyRoot: undefined }, workspace)
  try {
    const row = store.start(size)
    renameSync(workspace, join(scratch, 'old-root'))
    mkdirSync(workspace)
    expect(store.isCurrent()).toBe(false)
    expect(() => store.start(size)).toThrow(/worktree/i)
    expect(store.stop(row)).toBe(true)
    children[0]!.finish()
  } finally {
    for (const child of children) child.finish()
    await store.close()
    rmSync(scratch, { force: true, recursive: true })
  }
})

test('rejects invalid or failed starts with a static error; startup races retain exact cleanup', async () => {
  const refusal = fixture({ spawn() { throw new Error('private command\x1b[31m') } }).store
  expect(() => refusal.start(size)).toThrow('Could not start a local task terminal on this host.')
  expect(refusal.getSnapshot()).toEqual([])
  expect(() => refusal.start({ cols: Infinity, rows: 42 })).toThrow(/size/i)
  expect(() => refusal.start({ cols: 90, rows: 0 })).toThrow(/size/i)
  await refusal.close()
  expect(() => refusal.start(size)).toThrow(/closed/i)

  let inode = 10n
  let child: ControlledTerminal | undefined
  const raced = fixture({
    identifyRoot: () => ({ realpath: root, dev: 1n, ino: inode }),
    spawn(launch) { inode++; return child = new ControlledTerminal(launch) },
  }).store
  expect(() => raced.start(size)).toThrow(/worktree.*launch/i)
  expect(raced.getSnapshot()[0]?.state).toBe('stopping')
  expect(child?.signals).toEqual(['SIGTERM'])
  child?.finish(null)
  await raced.close()
})

test('close during a launch still waits for the exact newly created child', async () => {
  let child: ControlledTerminal | undefined
  let closing: Promise<void> | undefined
  const { store } = fixture({ spawn(launch) {
    closing = store.close()
    return child = new ControlledTerminal(launch)
  } })
  expect(() => store.start(size)).toThrow(/closed during launch/i)
  expect(child?.signals).toEqual(['SIGTERM'])
  expect(store.getSnapshot()[0]?.state).toBe('stopping')
  expect(closing).toBe(store.close())
  child?.finish(null)
  await closing
  expect(store.getSnapshot()[0]).toMatchObject({ state: 'exited', cleanup: 'confirmed', notice: expect.stringMatching(/SIGTERM/) })
})

test('replays exactly one copied bounded tail before live bytes; detach is not a stop', async () => {
  const { store, children } = fixture({ tailBytes: 6 })
  const row = store.start(size)
  const child = children[0]!
  const firstChunk = bytes('abc')
  child.launch.onData(firstChunk)
  firstChunk.fill(0)
  child.emit('defgh')
  const captured = store.capture(row)!
  expect(text(captured.bytes)).toBe('cdefgh')
  expect(captured.truncated).toBe(true)
  captured.bytes.fill(0)
  const events: [string, boolean][] = []
  const detach = store.observe(row, (data, historical) => {
    events.push([text(data), historical])
    if (historical) {
      data.fill(0)
      child.emit('ij') // produced reentrantly during replay, never delivered before it
    }
  })
  expect(events).toEqual([['cdefgh', true]])
  await yieldToHost()
  expect(events).toEqual([['cdefgh', true], ['ij', false]])
  detach()
  child.emit('klmnopqrst')
  await yieldToHost()
  expect(events).toHaveLength(2)
  expect(child.signals).toEqual([])
  expect(store.capture(row)!.revision).toBeGreaterThan(captured.revision)
  expect(text(store.capture(row)!.bytes)).toBe('opqrst')
  const reopens: [string, boolean][] = []
  store.observe(row, (data, historical) => reopens.push([text(data), historical]))
  expect(reopens).toEqual([['opqrst', true]])
  expect(children).toHaveLength(1)
  child.finish()
  await until(() => store.getSnapshot()[0]?.state === 'exited', 'terminal did not settle')
  await store.close()
})

test('bounded live delivery discloses a gap instead of retaining an unlimited queue', async () => {
  const { store, children } = fixture({ tailBytes: 4 })
  const row = store.start(size)
  const events: [string, boolean][] = []
  store.observe(row, (data, historical) => events.push([text(data), historical]))
  children[0]!.emit('ab')
  children[0]!.emit('cdef')
  await yieldToHost()
  expect(events).toEqual([['cdef', false]])
  expect(store.getSnapshot()[0]?.notice).toMatch(/live terminal output was dropped/i)
  expect(store.capture(row)?.truncated).toBe(true)
  children[0]!.finish()
  await store.close()
})

test('bounds opaque native input and record count, and does not re-send any bytes', async () => {
  const { store, children } = fixture({ maxTerminals: 1, inputBudgetBytes: 8 })
  const row = store.start(size)
  const child = children[0]!
  expect(() => store.start(size)).toThrow(/limit/i)
  expect(store.send(row, bytes('123456789'))).toBe(false)
  expect(store.send(row, bytes('12345'))).toBe(true)
  expect(store.send(row, bytes('678'))).toBe(true)
  expect(store.send(row, bytes('a'))).toBe(false)
  expect(child.writeCount).toBe(2)
  child.emit('output does not prove input was drained')
  expect(store.send(row, bytes('a'))).toBe(false)
  child.launch.onDrain()
  expect(store.send(row, bytes('a'))).toBe(true)
  expect(child.writeCount).toBe(3)
  expect(child.lastWrite).toBe('a')
  child.finish()
  await until(() => store.getSnapshot()[0]?.state === 'exited', 'terminal did not settle')
  expect(() => store.start(size)).toThrow(/limit/i)
  expect(store.forget(row)).toBe(true)
  const next = store.start(size)
  expect(next.id).not.toBe(row.id)
  expect(next.generation).not.toBe(row.generation)
  child.emit('late old-generation bytes')
  expect(text(store.capture(next)?.bytes)).toBe('')
  children[1]!.finish()
  await store.close()
})

test('a Windows drain pulse does not release queued writes promoted into the next request', () => {
  const budget = new TaskTerminalInputBudget(8, true)
  expect(budget.reserve(1)).toBe(true)
  expect(budget.reserve(7)).toBe(true)
  expect(budget.reserve(1)).toBe(false)
  budget.drain()
  expect(budget.reserve(2)).toBe(false)
  expect(budget.reserve(1)).toBe(true)
  budget.drain()
  expect(budget.reserve(7)).toBe(true)
  expect(budget.reserve(1)).toBe(false)
  budget.drain()
  expect(budget.reserve(2)).toBe(false)
  budget.drain()
  expect(budget.reserve(8)).toBe(true)
})

test('stop refuses further input and delivers final bytes before publishing exit', async () => {
  const { store, children } = fixture()
  const row = store.start(size)
  const child = children[0]!
  const events: string[] = []
  store.observe(row, (data, historical) => events.push(`${historical}:${text(data)}`))
  store.subscribe(() => events.push(store.getSnapshot()[0]!.state))
  expect(store.stop(row)).toBe(true)
  expect(store.stop(row)).toBe(false)
  expect(store.send(row, bytes('too late'))).toBe(false)
  expect(store.resize(row, size)).toBe(false)
  expect(child.signals).toEqual(['SIGTERM'])
  child.exit(17) // a real exit receipt and a PTY end are independent facts
  await yieldToHost()
  expect(store.getSnapshot()[0]?.state).toBe('stopping')
  expect(child.closeCount).toBe(0)
  child.emit('last words')
  child.launch.onEnd()
  await until(() => store.getSnapshot()[0]?.state === 'exited', 'terminal did not settle')
  expect(events.at(-2)).toBe('false:last words')
  expect(events.at(-1)).toBe('exited')
  expect(store.getSnapshot()[0]).toMatchObject({ exitCode: 17, cleanup: 'confirmed', notice: expect.stringMatching(/descendants/i) })
  expect(child.closeCount).toBe(1)
  const closing = store.close()
  expect(store.close()).toBe(closing)
  await closing
})

test('forced output cutoff keeps actual exit status, marks the tail partial, and ignores late bytes', async () => {
  const { store, children } = fixture({ drainMs: 20 })
  const row = store.start(size)
  const child = children[0]!
  child.emit('before cutoff')
  const before = store.capture(row)!
  child.exit(8)
  await until(() => store.getSnapshot()[0]?.state === 'exited', 'terminal did not time out')
  expect(store.getSnapshot()[0]).toMatchObject({ exitCode: 8, cleanup: 'unconfirmed', notice: expect.stringMatching(/drain/i) })
  expect(child.signals).toEqual([])
  expect(child.closeCount).toBe(1)
  child.emit('late data')
  expect(store.capture(row)).toMatchObject({ truncated: true })
  expect(store.capture(row)!.revision).toBeGreaterThan(before.revision)
  expect(text(store.capture(row)?.bytes)).toBe('before cutoff')
  await store.close()
})

test('unverified child cleanup retains its lost row and process slot until an exact late reap', async () => {
  const { store, children } = fixture({ maxTerminals: 1, stopGraceMs: 5, killWaitMs: 20 })
  const row = store.start(size)
  const child = children[0]!
  expect(store.stop(row)).toBe(true)
  await until(() => store.getSnapshot()[0]?.state === 'lost', 'terminal did not time out')
  expect(child.signals).toEqual(['SIGTERM', 'SIGKILL'])
  expect(child.closeCount).toBe(1)
  expect(child.unrefCount).toBe(1)
  expect(store.getSnapshot()[0]).toMatchObject({ cleanup: 'unconfirmed', notice: expect.stringMatching(/could not confirm/i) })
  expect(store.getSnapshot()[0]?.exitCode).toBeUndefined()
  expect(store.stop(row)).toBe(false)
  expect(store.forget(row)).toBe(false)
  expect(() => store.start(size)).toThrow(/limit/i)
  child.exit(null) // only this exact late receipt releases process capacity
  await yieldToHost()
  expect(store.getSnapshot()[0]).toMatchObject({ state: 'exited', cleanup: 'unconfirmed' })
  expect(store.forget(row)).toBe(true)
  expect(store.getSnapshot()).toEqual([])
  const next = store.start(size)
  const closing = store.close()
  expect(store.getSnapshot()[0]).toMatchObject({ id: next.id, state: 'stopping' })
  expect(children[1]!.signals).toEqual(['SIGTERM'])
  children[1]!.finish(null)
  await closing
  expect(store.getSnapshot()[0]).toMatchObject({ state: 'exited', cleanup: 'confirmed' })
})
