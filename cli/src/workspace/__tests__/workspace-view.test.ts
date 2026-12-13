import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { worktreeScope } from '@openbuff/sdk'
import { EditorTabs } from '../../editor/editor-tabs'
import { createEditorPersistence } from '../../editor/editor-persistence'
import { createLocalWorkspaceFiles } from '../workspace-files'
import { captureWorkspaceView, decodeWorkspaceView, restoreWorkspaceTabs } from '../workspace-view'

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'ob-view-'))
  const root = join(dir, 'project')
  await mkdir(root)
  const scope = worktreeScope(root)
  const files = createLocalWorkspaceFiles(root)
  const open = () => createEditorPersistence(root, join(dir, 'profile', 'editor'))
  const draft = { input: { text: 'say hello', cursorPosition: 4, lastEditDueToNav: false },
    attachments: [{ kind: 'text' as const, content: 'frozen', preview: 'file.ts', charCount: 6, id: 'capture' }] }
  const tabs = new EditorTabs()
  const view = () => captureWorkspaceView({ scope, chatId: 'chat-1', root, tabs, draft, route: 'files', savedChat: false })
  return { root, scope, files, open, draft, tabs, view, close: () => rm(dir, { recursive: true, force: true }) }
}

test('independent writers preserve their own view and reject stale discard, malformed content and replaced roots', async () => {
  const f = await fixture(), a = f.open(), b = f.open()
  try {
    await a.initializeRecovery(); await b.initializeRecovery()
    const one = a.saveWorkspaceView(f.view())
    f.draft.input.text = 'new text'
    const updated = a.saveWorkspaceView(f.view())
    const other = b.saveWorkspaceView(f.view())
    expect(updated.id).toBe(one.id)
    expect(other.id).not.toBe(one.id)
    expect(a.listWorkspaceViews()).toHaveLength(2)
    expect(() => b.discardWorkspaceView(one)).toThrow()
    expect(decodeWorkspaceView(updated.content, f.root).draft.input.text).toBe('new text')
    expect(() => decodeWorkspaceView(updated.content.replace('"cursorPosition":4', '"cursorPosition":400'), f.root)).toThrow()
    b.discardWorkspaceView(updated)
    expect(a.listWorkspaceViews()).toEqual([other])
    await rename(f.root, f.root + '-old'); await mkdir(f.root)
    expect(() => decodeWorkspaceView(other.content, f.root)).toThrow()
  } finally { await Promise.all([a.dispose(), b.dispose()]); await f.close() }
})

test('repeated dock transfers only move the departing owner’s exact retained data', async () => {
  const f = await fixture(), other = f.open()
  let current = f.open()
  try {
    await current.initializeRecovery(); await other.initializeRecovery()
    await writeFile(join(f.root, 'tab.ts'), 'base')
    const tab = f.tabs.open(await f.files.readFile('tab.ts')).tab!
    tab.buffer.insert('draft')
    const state = tab.buffer.snapshot()
    other.retainRecovery([state])
    const untouched = other.saveWorkspaceView(f.view())
    for (let i = 0; i < 34; i++) {
      current.retainRecovery([state])
      const old = current.saveWorkspaceView(f.view())
      const row = current.saveWorkspaceView(f.view())
      await current.dispose()
      current = f.open()
      await current.initializeRecovery()
      expect(() => current.returnWorkspaceView(old, [state])).toThrow()
      expect(() => current.returnWorkspaceView(row, [{ ...state, version: state.version + 1 }])).toThrow()
      expect(current.listWorkspaceViews()).toEqual([row, untouched])
      const moved = current.returnWorkspaceView(row, [state])
      expect(current.listWorkspaceViews()).toEqual([moved, untouched])
      expect(await current.listRecovery()).toHaveLength(2)
    }
    current.discardWorkspaceView(current.listWorkspaceViews()[0]!)
    expect(await current.listRecovery()).toHaveLength(2)
    expect(current.listWorkspaceViews()).toEqual([untouched])
  } finally { await Promise.all([current.dispose(), other.dispose()]); await f.close() }
}, 30000)

test('a fresh owner recovers exact drafts, tabs, split, cursor and changed disk as conflict without writing it', async () => {
  const f = await fixture(), a = f.open(), b = f.open()
  try {
    await a.initializeRecovery()
    await writeFile(join(f.root, 'a.ts'), 'first\nsecond\nthird\n')
    await writeFile(join(f.root, 'b.ts'), 'other\n')
    const first = f.tabs.open(await f.files.readFile('a.ts')).tab!
    f.tabs.open(await f.files.readFile('b.ts'))
    f.tabs.activePath = 'a.ts'; first.scroll = 1; first.wrap = true
    f.tabs.layout = { direction: 'vertical', ratio: 50, secondary: 'b.ts', line: 1 }
    first.buffer.setSelections([{ anchor: 7, head: 7 }])
    first.buffer.insert('local')
    a.enqueueRecovery(first.buffer.snapshot())
    a.saveWorkspaceView(f.view())
    await a.dispose()
    await writeFile(join(f.root, 'a.ts'), 'external\n')
    await b.initializeRecovery()
    const view = decodeWorkspaceView(b.listWorkspaceViews()[0]!.content, f.root)
    expect(view.draft).toEqual(f.draft)
    const { tabs, unavailable } = await restoreWorkspaceTabs(view, f.files, await b.listRecovery())
    expect(unavailable).toBe(0)
    expect(tabs.layout).toEqual(f.tabs.layout)
    expect(tabs.activePath).toBe('a.ts')
    expect([...tabs.entries.keys()]).toEqual(['a.ts', 'b.ts'])
    expect(tabs.entries.get('a.ts')!.buffer.snapshot()).toMatchObject({
      text: first.buffer.snapshot().text, selections: first.buffer.snapshot().selections,
      dirty: true, conflict: { text: 'external\n' },
    })
    expect(tabs.entries.get('a.ts')).toMatchObject({ scroll: 1, wrap: true })
    expect((await f.files.readFile('a.ts')).text).toBe('external\n')
    const missing = await restoreWorkspaceTabs(view, f.files, [])
    expect(missing.unavailable).toBe(1)
    expect(missing.tabs.entries.has('a.ts')).toBe(false)
  } finally { await Promise.all([a.dispose(), b.dispose()]); await f.close() }
})
