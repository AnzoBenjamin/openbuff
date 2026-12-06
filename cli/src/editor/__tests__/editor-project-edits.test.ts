import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { EditorTabs } from '../editor-tabs'
import { EditorLifecycle, type EditorLifecyclePersistence } from '../editor-lifecycle'
import { createEditorPersistence } from '../editor-persistence'
import { prepareProjectReplacement, prepareSemanticWorkspaceEdits, type ProjectEditPreparation } from '../editor-project-edits'
import { createScopedWorkspaceFiles } from '../../workspace/workspace-scope'
import { createLocalWorkspaceFiles, type WorkspaceFilesPort, type WorkspaceFileSnapshot } from '../../workspace/workspace-files'

const snapshot = (p: string, text: string): WorkspaceFileSnapshot => ({ path: p, text, kind: 'text',
  byteLength: Buffer.byteLength(text), truncated: false, revision: `basis:${text}` })
function recoveryFixture(overrides: Partial<EditorLifecyclePersistence> = {}) {
  const lifecycle = new EditorLifecycle({ initializeRecovery: async () => {}, enqueueRecovery: () => {},
    enqueueRecoveryBatch: () => {}, flushRecovery: async () => {}, listRecovery: async () => [], ...overrides })
  return { lifecycle, persistence: { save: async () => ({ status: 'unavailable' as const, message: 'Fixture' }) } }
}
function fixture(input: Record<string, string>, overrides?: Partial<EditorLifecyclePersistence>) {
  const disk = new Map(Object.entries(input))
  const tabs = new EditorTabs()
  const files: WorkspaceFilesPort = {
    listDirectory: async p => ({ path: p, truncated: false, entries: p ? [] : [...disk.keys()].map(p => ({ path: p, name: p, kind: 'file' })) }),
    readFile: async p => {
      if (!disk.has(p)) throw Object.assign(new Error('Missing file'), { code: 'ENOENT' })
      return snapshot(p, disk.get(p)!)
    },
  }
  const recovery = recoveryFixture(overrides)
  return { files, tabs, disk, recovery, prepare: (query = 'foo', replacement = 'longer') => prepareProjectReplacement({ files, tabs, recovery, query, replacement }) }
}
function preview(result: ProjectEditPreparation) {
  if (!result.ok) throw new Error(result.reason)
  return result.preview
}

describe('project edit transactions', () => {
  test('dirty live bytes and unopened files preview without mutation, apply retained dirty buffers, and undo independently', async () => {
    const f = fixture({ 'a.ts': 'foo', 'b.ts': 'foo foo' })
    const a = f.tabs.open(await f.files.readFile('a.ts'), true).tab!
    a.buffer.insert('local foo ')
    const original = a.buffer.snapshot()
    const plan = preview(await f.prepare())
    expect(plan.count).toBe(4)
    expect(plan.documents.map(d => [d.path, d.before, d.after])).toEqual([
      ['a.ts', 'local foo foo', 'local longer longer'], ['b.ts', 'foo foo', 'longer longer'],
    ])
    expect(f.tabs.entries.size).toBe(1)
    expect(a.buffer.snapshot()).toEqual(original)
    expect(await plan.apply()).toEqual({ ok: true, paths: ['a.ts', 'b.ts'] })
    expect(a.pinned).toBe(true)
    for (const tab of f.tabs.entries.values()) expect(tab.buffer.snapshot().dirty).toBe(true)
    expect([...f.disk.values()]).toEqual(['foo', 'foo foo'])
    expect(a.buffer.undo()).toBe(true)
    expect(a.buffer.snapshot().text).toBe(original.text)
    const b = f.tabs.entries.get('b.ts')!
    expect(b.pinned).toBe(true)
    expect(b.buffer.undo()).toBe(true)
    expect(b.buffer.snapshot()).toMatchObject({ text: 'foo foo', dirty: false })
    expect((await plan.apply()).ok).toBe(false)
  })

  test('repeated replacements rebuild offsets against current dirty buffers', async () => {
    const f = fixture({ 'a': 'foo foo' })
    const first = preview(await f.prepare())
    expect((await first.apply()).ok).toBe(true)
    const second = preview(await f.prepare('longer', 'x'))
    expect(second.documents[0]!.before).toBe('longer longer')
    expect((await second.apply()).ok).toBe(true)
    expect(f.tabs.entries.get('a')!.buffer.snapshot().text).toBe('x x')
    expect(f.tabs.entries.get('a')!.buffer.undo()).toBe(true)
    expect(f.tabs.entries.get('a')!.buffer.snapshot().text).toBe('longer longer')
  })

  test('disk race in a real temp workspace rejects all files with no tab installation or disk write', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'openbuff-replace-'))
    try {
      await writeFile(path.join(root, 'a.ts'), 'foo')
      await writeFile(path.join(root, 'b.ts'), 'foo')
      const files = createLocalWorkspaceFiles(root), tabs = new EditorTabs()
      const a = tabs.open(await files.readFile('a.ts')).tab!
      const plan = preview(await prepareProjectReplacement({ files, tabs, recovery: recoveryFixture(), query: 'foo', replacement: 'bar' }))
      await writeFile(path.join(root, 'b.ts'), 'agent changed disk')
      expect(await plan.apply()).toMatchObject({ ok: false, reason: expect.stringContaining('disk changed') })
      expect(a.buffer.snapshot()).toMatchObject({ text: 'foo', dirty: false })
      expect(a.buffer.undo()).toBe(false)
      expect(tabs.entries.size).toBe(1)
      expect(await readFile(path.join(root, 'a.ts'), 'utf8')).toBe('foo')
      expect(await readFile(path.join(root, 'b.ts'), 'utf8')).toBe('agent changed disk')
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  test('recovery must finish initializing before publication; refusal leaves every buffer alone', async () => {
    let deny!: (reason: Error) => void, calls = 0
    const f = fixture({ a: 'foo', b: 'foo' }, {
      initializeRecovery: () => new Promise((_resolve, reject) => { deny = reject }),
      enqueueRecoveryBatch: () => { calls++ },
    })
    const plan = preview(await f.prepare())
    const applying = plan.apply()
    expect(f.tabs.entries.size).toBe(0)
    deny(new Error('permission verification failed'))
    expect(await applying).toMatchObject({ ok: false, reason: expect.stringContaining('Recovery unavailable') })
    expect(f.tabs.entries.size).toBe(0)
    expect(f.recovery.lifecycle.hasDirty()).toBe(false)
    expect(calls).toBe(0)
  })

  test('rolls back a real second-row failure, then journals the entire retry and can Save without any editor pane', async () => {
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'openbuff-replace-journal-'))
    const root = path.join(temporary, 'project'), stateDir = path.join(temporary, 'state')
    let persistence: ReturnType<typeof createEditorPersistence> | undefined
    let reopened: typeof persistence
    let db: Database | undefined
    try {
      await mkdir(root)
      for (const name of ['a.ts', 'b.ts', 'unrelated.ts']) await writeFile(path.join(root, name), name === 'unrelated.ts' ? 'clean' : 'foo')
      const files = createLocalWorkspaceFiles(root), tabs = new EditorTabs()
      const a = tabs.open(await files.readFile('a.ts')).tab!
      const unrelated = tabs.open(await files.readFile('unrelated.ts'), true).tab!
      persistence = createEditorPersistence(root, stateDir)
      const lifecycle = new EditorLifecycle(persistence)
      await lifecycle.ready
      a.buffer.insert('local ')
      const before = a.buffer.snapshot()
      lifecycle.track(before)
      const plan = preview(await prepareProjectReplacement({ files, tabs, recovery: { lifecycle, persistence }, query: 'foo', replacement: 'bar' }))
      const [identity] = await readdir(path.join(stateDir, 'editor-recovery'))
      db = new Database(path.join(stateDir, 'editor-recovery', identity!, 'drafts.sqlite'))
      db.run(`CREATE TRIGGER refuse_second BEFORE INSERT ON drafts WHEN NEW.path = 'b.ts'
        BEGIN SELECT RAISE(ABORT, 'refused second draft'); END`)
      expect(await plan.apply()).toMatchObject({ ok: false, reason: expect.stringContaining('refused second draft') })
      expect(a.buffer.snapshot()).toEqual(before)
      expect([...tabs.entries.keys()]).toEqual(['a.ts', 'unrelated.ts'])
      expect(unrelated.pinned).toBe(false)
      db.run('DROP TRIGGER refuse_second')
      await lifecycle.flush()
      expect(await lifecycle.listRecovery()).toEqual([expect.objectContaining({ path: 'a.ts', text: 'local foo' })])
      expect(await plan.apply()).toEqual({ ok: true, paths: ['a.ts', 'b.ts'] })
      expect(unrelated.pinned).toBe(false)
      expect(await readFile(path.join(root, 'b.ts'), 'utf8')).toBe('foo')
      reopened = createEditorPersistence(root, stateDir)
      expect((await reopened.listRecovery()).map(({ path, text, version }) => [path, text, version]).sort()).toEqual([
        ['a.ts', 'local bar', before.version + 1], ['b.ts', 'bar', 1],
      ])
      let proceeded = false
      expect(lifecycle.request('Exit', () => { proceeded = true })).toBe(false)
      await lifecycle.choose('save')
      expect(lifecycle.getSnapshot().error).toBeUndefined()
      expect(proceeded).toBe(true)
      expect(lifecycle.hasDirty()).toBe(false)
      expect(await readFile(path.join(root, 'a.ts'), 'utf8')).toBe('local bar')
      expect(await readFile(path.join(root, 'b.ts'), 'utf8')).toBe('bar')
      expect(await lifecycle.listRecovery()).toEqual([])
    } finally {
      db?.close()
      await reopened?.dispose()
      await persistence?.dispose()
      await rm(temporary, { recursive: true, force: true })
    }
  })

  test('live edit during awaited disk validation refuses every buffer and preserves undo', async () => {
    const f = fixture({ a: 'foo', b: 'foo' })
    const a = f.tabs.open(await f.files.readFile('a')).tab!
    const b = f.tabs.open(await f.files.readFile('b')).tab!
    const plan = preview(await f.prepare())
    const read = f.files.readFile
    f.files.readFile = async (p, signal) => {
      if (p === 'b') b.buffer.insert('local ')
      return read(p, signal)
    }
    expect((await plan.apply()).ok).toBe(false)
    expect(a.buffer.snapshot().text).toBe('foo')
    expect(a.buffer.undo()).toBe(false)
    expect(b.buffer.snapshot().text).toBe('local foo')
    expect(b.buffer.undo()).toBe(true)
  })

  test('closing or replacing live Map entries invalidates preview', async () => {
    for (const remove of [true, false]) {
      const f = fixture({ a: 'foo', b: 'foo' })
      const a = f.tabs.open(await f.files.readFile('a')).tab!
      const plan = preview(await f.prepare())
      f.tabs.entries.delete('a')
      if (!remove) f.tabs.open(await f.files.readFile('a'))
      expect((await plan.apply()).ok).toBe(false)
      expect(a.buffer.snapshot().text).toBe('foo')
      expect(f.tabs.entries.has('b')).toBe(false)
    }
  })

  test('capacity refusal never evicts clean previews, pinned or dirty tabs', async () => {
    const f = fixture({ target: 'foo' })
    for (let i = 0; i < 32; i++) { f.disk.set(`open${i}`, 'clean'); f.tabs.open(snapshot(`open${i}`, 'clean')) }
    f.tabs.entries.get('open0')!.pinned = false
    const before = [...f.tabs.entries]
    const result = await f.prepare()
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('capacity') })
    expect([...f.tabs.entries]).toEqual(before)
    expect(f.tabs.entries.get('open0')!.pinned).toBe(false)
  })

  test('limited text, partial inventory, unsupported reads, conflict and cancellation refuse with explanation', async () => {
    const f = fixture({ a: 'foo' })
    f.files.readFile = async p => p === '.gitignore' ? Promise.reject(Object.assign(new Error('Missing'), { code: 'ENOENT' })) : ({ ...snapshot(p, 'foo'), truncated: true, byteLength: 500000 })
    expect(await f.prepare()).toMatchObject({ ok: false, reason: expect.stringContaining('truncated') })
    f.files.listDirectory = async p => ({ path: p, entries: [], truncated: true })
    expect(await f.prepare()).toMatchObject({ ok: false, reason: expect.stringContaining('truncated') })
    const g = fixture({ a: 'foo' })
    g.files.readFile = async () => { throw new Error('Unsupported encoding') }
    expect(await g.prepare()).toEqual({ ok: false, reason: 'Unsupported encoding' })
    const abort = new AbortController(); abort.abort()
    expect(await prepareProjectReplacement({ ...g, query: 'foo', replacement: '', signal: abort.signal })).toMatchObject({ ok: false, reason: expect.stringContaining('Cancelled') })
  })

  test('abort after preview never installs or changes buffers', async () => {
    const f = fixture({ a: 'foo' })
    const plan = preview(await f.prepare())
    const abort = new AbortController()
    f.files.readFile = async p => { abort.abort(); return snapshot(p, 'foo') }
    expect(await plan.apply(abort.signal)).toMatchObject({ ok: false, reason: expect.stringContaining('Cancelled') })
    expect(f.tabs.entries.size).toBe(0)
  })

  test('input preemption and changed tab capacity during validation refuse without installing documents', async () => {
    for (const capacity of [false, true]) {
      const f = fixture({ target: 'foo' })
      const plan = preview(await f.prepare())
      let active = true
      const read = f.files.readFile
      f.files.readFile = async (p, signal) => {
        if (p === 'target') {
          if (capacity) for (let i = 0; i < 32; i++) f.tabs.open(snapshot(`other${i}`, 'clean'))
          else active = false
        }
        return read(p, signal)
      }
      expect((await plan.apply(undefined, () => active)).ok).toBe(false)
      expect(f.tabs.entries.has('target')).toBe(false)
      for (const tab of f.tabs.entries.values()) expect(tab.buffer.snapshot().dirty).toBe(false)
    }
  })

  test('shared scope changes after preview refuse and default scope hides dotfiles', async () => {
    const f = fixture({ a: 'foo', '.hidden': 'foo' })
    const plan = preview(await f.prepare())
    expect(plan.documents.map(d => d.path)).toEqual(['a'])
    f.disk.set('.gitignore', 'a\n')
    expect(await plan.apply()).toMatchObject({ ok: false, reason: expect.stringContaining('scope changed') })
    expect(f.tabs.entries.size).toBe(0)
  })

  test('shared scope excludes ignored paths, binary files and symlinks, including ignored dirty tabs', async () => {
    const f = fixture({ '.hidden': 'foo', binary: 'binary', ignored: 'foo', '.gitignore': 'ignored\n' })
    const dirty = f.tabs.open(await f.files.readFile('ignored')).tab!
    dirty.buffer.insert('local ')
    f.files.listDirectory = async p => ({ path: p, truncated: false, entries: p ? [] : [
      { path: '.hidden', name: '.hidden', kind: 'file' }, { path: 'binary', name: 'binary', kind: 'file' },
      { path: 'ignored', name: 'ignored', kind: 'file' }, { path: 'link', name: 'link', kind: 'symlink' },
    ] })
    const read = f.files.readFile
    f.files.readFile = async p => p === 'binary' ? { ...snapshot(p, ''), kind: 'binary' } : read(p)
    const files = createScopedWorkspaceFiles(f.files, { hidden: true })
    const result = await prepareProjectReplacement({ ...f, files, query: 'foo', replacement: 'bar' })
    expect(preview(result).documents.map(d => d.path)).toEqual(['.hidden'])
    expect(dirty.buffer.snapshot().text).toBe('local foo')
  })
})

describe('semantic editor workspace edits', () => {
  const root = '/project'
  const uri = (p: string) => pathToFileURL(path.join(root, p)).href
  const edit = (line: number, start: number, end: number, newText: string) => ({ range: { start: { line, character: start }, end: { line, character: end } }, newText })
  test('normalized UTF-16 CRLF ranges stage against dirty buffers and use the same atomic/undo boundary', async () => {
    const f = fixture({ 'a.ts': '🐈 foo\r\nfoo', 'b.ts': 'foo' })
    const a = f.tabs.open(await f.files.readFile('a.ts')).tab!
    a.buffer.insert('x')
    const prepared = preview(await prepareSemanticWorkspaceEdits({ ...f, root, edit: { documentChanges: [
      { textDocument: { uri: uri('a.ts'), version: a.buffer.snapshot().version }, edits: [edit(0, 4, 7, 'renamed'), edit(1, 0, 3, 'name')] },
      { textDocument: { uri: uri('b.ts'), version: null }, edits: [edit(0, 0, 3, 'name')] },
    ] } }))
    expect(prepared.documents.map(d => d.after)).toEqual(['x🐈 renamed\r\nname', 'name'])
    expect((await prepared.apply()).ok).toBe(true)
    expect(a.buffer.undo()).toBe(true)
    expect(a.buffer.snapshot().text).toBe('x🐈 foo\r\nfoo')
  })
  test('resource ops, foreign paths, stale versions, invalid ranges and overlapping edits refuse the whole proposal', async () => {
    const f = fixture({ 'a.ts': 'foo' })
    const bad = [
      { documentChanges: [{ kind: 'create', uri: uri('new') }] },
      { changes: { 'file:///elsewhere/a.ts': [edit(0, 0, 1, 'x')] } },
      { changes: { 'https://host/a.ts': [edit(0, 0, 1, 'x')] } },
      { documentChanges: [{ textDocument: { uri: uri('a.ts'), version: 99 }, edits: [edit(0, 0, 1, 'x')] }] },
      { changes: { [uri('a.ts')]: [edit(1, 0, 0, 'x')] } },
      { changes: { [uri('a.ts')]: [edit(0, 0, 2, 'x'), edit(0, 1, 3, 'x')] } },
      { changes: { [uri('a.ts')]: [edit(0, 0, 1, 'x')] }, changeAnnotations: {} },
    ]
    for (const edit of bad) {
      expect((await prepareSemanticWorkspaceEdits({ ...f, root, edit })).ok).toBe(false)
      expect(f.tabs.entries.size).toBe(0)
    }
  })
  test('semantic multi-file disk staleness is zero partial', async () => {
    const f = fixture({ a: 'foo', b: 'foo' })
    const prepared = preview(await prepareSemanticWorkspaceEdits({ ...f, root, edit: { changes: {
      [uri('a')]: [edit(0, 0, 3, 'bar')], [uri('b')]: [edit(0, 0, 3, 'bar')],
    } } }))
    f.disk.set('b', 'agent')
    expect((await prepared.apply()).ok).toBe(false)
    expect(f.tabs.entries.size).toBe(0)
    expect([...f.disk.values()]).toEqual(['foo', 'agent'])
  })
})
