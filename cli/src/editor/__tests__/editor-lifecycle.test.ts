import { afterEach, expect, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import * as fsPromises from 'node:fs/promises'
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { EditorLifecycle, activateEditorLifecycle, requestEditorTransition } from '../editor-lifecycle'
import { createEditorPersistence } from '../editor-persistence'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const state = (text = 'draft') => ({ path: 'file.ts', baseText: 'base', baseHash: hash('base'), text, version: 1, dirty: true })
const cleanups: (() => Promise<unknown>)[] = []
const killChild = (child: ReturnType<typeof Bun.spawn>) => process.platform === 'win32' ? child.kill() : child.kill('SIGKILL')
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
async function fixture() {
  const temp = await mkdtemp(path.join(tmpdir(), 'ob-lifecycle-'))
  const root = path.join(temp, 'project'), stateDir = path.join(temp, 'private')
  await mkdir(root); await writeFile(path.join(root, 'file.ts'), 'base')
  cleanups.push(() => rm(temp, { recursive: true, force: true }))
  const persistence = createEditorPersistence(root, stateDir)
  cleanups.push(() => persistence.dispose())
  return { temp, root, stateDir, persistence }
}

test.skipIf(process.platform === 'win32')('unmount disposal during pending initialization closes all handles and prevents lifecycle reopening', async () => {
  const f = await fixture()
  const probe = await fsPromises.open(path.join(f.root, 'file.ts'), 'r')
  const prototype = Object.getPrototypeOf(probe)
  await probe.close()
  const originalOpen = fsPromises.open, originalSync = prototype.sync
  const held: fsPromises.FileHandle[] = []
  let entered!: () => void, release!: () => void
  const paused = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const openSpy = spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
    const handle = await originalOpen(...args); held.push(handle); return handle
  })
  const syncSpy = spyOn(prototype, 'sync').mockImplementation(async function (this: fsPromises.FileHandle) {
    if ((await this.stat()).isFile()) { entered(); await gate }
    return originalSync.call(this)
  })
  const persistence = createEditorPersistence(f.root, path.join(f.temp, 'pending'), {
    platform: 'darwin', macAcl: { provisionDirectory() {}, verifyDirectory() {}, verifyFile() {} },
  })
  const lifecycle = new EditorLifecycle(persistence)
  const ready = lifecycle.ready.catch(error => error)
  try {
    await paused
    const disposed = persistence.dispose()
    expect(persistence.capabilities.recovery).toBe(false)
    expect(persistence.dispose()).toBe(disposed)
    await expect(persistence.initializeRecovery()).rejects.toThrow('disposed')
    release()
    await disposed
    expect(String(await ready)).toContain('disposed')
    const opens = held.length
    await expect(persistence.listRecovery()).rejects.toThrow('disposed')
    await expect(lifecycle.listRecovery()).rejects.toThrow('disposed')
    expect(held.length).toBe(opens)
    for (const handle of held) expect(handle.fd).toBe(-1)
    Bun.gc(true)
  } finally {
    release(); await persistence.dispose(); await ready
    openSpy.mockRestore(); syncSpy.mockRestore()
    for (const handle of held) if (handle.fd !== -1) await handle.close()
  }
})

test('accepted synchronous edits survive SIGKILL and enumerate without reopening source', async () => {
  const f = await fixture()
  const module = path.resolve(import.meta.dir, '../editor-persistence.ts')
  const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
    const { createEditorPersistence } = await import(process.argv[1])
    const p = createEditorPersistence(process.argv[2], process.argv[3])
    await p.initializeRecovery()
    p.enqueueRecovery(JSON.parse(process.argv[4]))
    console.log('accepted')
    setInterval(() => {}, 1000)
  `, module, f.root, f.stateDir, JSON.stringify(state('accepted before kill'))], { stdout: 'pipe', stderr: 'pipe' })
  try {
    const reader = child.stdout.getReader()
    let output = ''
    while (!output.includes('accepted')) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error(await new Response(child.stderr).text())
      output += new TextDecoder().decode(chunk.value)
    }
    reader.releaseLock()
    killChild(child); await child.exited
    expect(await f.persistence.listRecovery()).toEqual([expect.objectContaining({ text: 'accepted before kill' })])
    expect(await readFile(path.join(f.root, 'file.ts'), 'utf8')).toBe('base')
  } finally { if (child.exitCode === null) { killChild(child); await child.exited } }
}, 15_000)

test('failed synchronous writes retain pending bytes and flush retries after a competing lock', async () => {
  const f = await fixture()
  await f.persistence.initializeRecovery()
  const [identity] = await readdir(path.join(f.stateDir, 'editor-recovery'))
  const db = new Database(path.join(f.stateDir, 'editor-recovery', identity!, 'drafts.sqlite'))
  try {
    db.run('BEGIN IMMEDIATE')
    expect(() => f.persistence.enqueueRecovery(state('retry me'))).toThrow()
    db.run('ROLLBACK')
    await f.persistence.flushRecovery()
    expect(await f.persistence.listRecovery()).toEqual([expect.objectContaining({ text: 'retry me' })])
  } finally { db.close() }
})

test('two writer drafts coexist and cleaning one never clears another writer', async () => {
  const f = await fixture(), second = createEditorPersistence(f.root, f.stateDir)
  cleanups.push(() => second.dispose())
  await f.persistence.initializeRecovery(); await second.initializeRecovery()
  f.persistence.enqueueRecovery(state('first owner'))
  second.enqueueRecovery(state('second owner'))
  expect((await f.persistence.listRecovery()).map(s => s.text).sort()).toEqual(['first owner', 'second owner'])
  f.persistence.enqueueRecovery({ ...state('base'), dirty: false })
  expect((await f.persistence.listRecovery()).map(s => s.text)).toEqual(['second owner'])
})

test('Keep / Cancel protect transitions and Save refuses conflicts without replay', async () => {
  const f = await fixture(), lifecycle = new EditorLifecycle(f.persistence)
  await lifecycle.ready
  const deactivate = activateEditorLifecycle(lifecycle)
  cleanups.push(async () => deactivate())
  let proceeds = 0, current = state(), saved = false
  lifecycle.register('file.ts', { snapshot: () => current, save: async () => saved })
  lifecycle.track(current)
  expect(requestEditorTransition('project', () => { proceeds++ })).toBe(false)
  await lifecycle.choose('cancel'); expect(proceeds).toBe(0)
  requestEditorTransition('exit', () => { proceeds++ })
  await lifecycle.choose('save')
  expect(lifecycle.getSnapshot().error).toContain('Could not save')
  expect(proceeds).toBe(0)
  await lifecycle.choose('keep'); expect(proceeds).toBe(1)
  expect(await lifecycle.listRecovery()).toEqual([expect.objectContaining({ text: 'draft' })])
  const restarted = new EditorLifecycle(f.persistence)
  await restarted.ready
  expect(proceeds).toBe(1)
  expect(restarted.getSnapshot().label).toBeUndefined()
  expect(restarted.getSnapshot().recovered).toHaveLength(1)
})

test('Keep recovery survives reopening a clean tab and flushing another dirty tab', async () => {
  const f = await fixture(), lifecycle = new EditorLifecycle(f.persistence)
  await lifecycle.ready
  const kept = state('kept draft A')
  const stopA = lifecycle.register(kept.path, { snapshot: () => kept, save: async () => false })
  lifecycle.track(kept)
  let closes = 0
  expect(lifecycle.request('Close A', () => { stopA(); closes++ }, [kept.path])).toBe(false)
  await lifecycle.choose('keep')
  expect(closes).toBe(1)
  expect(lifecycle.hasDirty()).toBe(false)
  expect(await lifecycle.listRecovery()).toEqual([expect.objectContaining({ path: kept.path, text: kept.text })])

  // Reopening offers recovery but does not restore or discard the kept draft.
  const reopened = { ...kept, text: kept.baseText, version: 0, dirty: false }
  lifecycle.register(kept.path, { snapshot: () => reopened, save: async () => false })
  const other = { ...state('dirty draft B'), path: 'other.ts' }
  const stopB = lifecycle.register(other.path, { snapshot: () => other, save: async () => false })
  lifecycle.track(other)
  await lifecycle.flush()
  expect(await lifecycle.listRecovery()).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: kept.path, text: kept.text }),
    expect.objectContaining({ path: other.path, text: other.text }),
  ]))

  expect(lifecycle.request('Close B', () => { stopB(); closes++ }, [other.path])).toBe(false)
  await lifecycle.choose('keep')
  expect(closes).toBe(2)
  expect(lifecycle.hasDirty()).toBe(false)
  const records = await lifecycle.listRecovery()
  expect(records).toHaveLength(2)
  expect(records.find(record => record.path === kept.path)).toMatchObject({
    text: kept.text, baseText: kept.baseText, baseHash: kept.baseHash, version: kept.version,
  })
  expect(await readFile(path.join(f.root, kept.path), 'utf8')).toBe('base')
})

test('unavailable recovery permits clean shutdown but never releases a dirty owner', async () => {
  const lifecycle = new EditorLifecycle({ initializeRecovery: async () => { throw new Error('unsupported recovery host') },
    enqueueRecovery: () => { throw new Error('unsupported recovery host') }, flushRecovery: async () => {}, listRecovery: async () => [] })
  await lifecycle.ready.catch(() => {})
  await expect(lifecycle.flush()).resolves.toBeUndefined()
  expect(() => lifecycle.track(state())).toThrow('unsupported recovery host')
  await expect(lifecycle.flush()).rejects.toThrow('unsupported recovery host')
})

test('failed tracking retains a dirty owner and prevents Keep until flush succeeds', async () => {
  let failing = true, proceeded = false
  const lifecycle = new EditorLifecycle({ initializeRecovery: async () => {},
    enqueueRecovery: () => { if (failing) throw new Error('disk full') }, retainRecovery: () => {},
    flushRecovery: async () => { if (failing) throw new Error('disk full') }, listRecovery: async () => [] })
  await lifecycle.ready
  expect(() => lifecycle.track(state())).toThrow('disk full')
  expect(lifecycle.hasDirty()).toBe(true)
  expect(lifecycle.getSnapshot().error).toContain('retained in memory')
  lifecycle.request('Switch project', () => { proceeded = true })
  await lifecycle.choose('keep'); expect(proceeded).toBe(false)
  failing = false
  await lifecycle.choose('keep'); expect(proceeded).toBe(true)
})

test('Save waits for exact clean acknowledgement; tab-scoped close does not save other tabs', async () => {
  const f = await fixture(), lifecycle = new EditorLifecycle(f.persistence)
  await lifecycle.ready
  let current = state(), proceeds = 0
  lifecycle.register('file.ts', { snapshot: () => current, save: async () => { current = { ...current, dirty: false }; return true } })
  lifecycle.track(current)
  lifecycle.track({ ...state('other'), path: 'other.ts' })
  lifecycle.request('close', () => { proceeds++ }, ['file.ts'])
  expect(lifecycle.getSnapshot().paths).toEqual(['file.ts'])
  await lifecycle.choose('save')
  expect(proceeds).toBe(1)
  expect((await lifecycle.listRecovery()).map(s => s.path)).toEqual(['other.ts'])
})
