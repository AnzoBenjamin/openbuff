import { expect, test } from 'bun:test'
import { EditorTabs, EditorNavigationHistory } from '../editor-tabs'
import type { WorkspaceFileSnapshot } from '../../workspace/workspace-files'

const snapshot = (path: string, text = path): WorkspaceFileSnapshot => ({ path, text, kind: 'text', byteLength: Buffer.byteLength(text), truncated: false, revision: `fixture:${text}` })

test('previews replace only an unmodified preview; explicit pins and modified drafts survive', () => {
  const tabs = new EditorTabs()
  tabs.open(snapshot('pinned.ts'))
  tabs.open(snapshot('preview.ts'), true)
  tabs.open(snapshot('next.ts'), true)
  expect([...tabs.entries.keys()]).toEqual(['pinned.ts', 'next.ts'])
  const draft = tabs.entries.get('next.ts')!
  draft.buffer.insert('local ')
  tabs.open(snapshot('other.ts'), true)
  expect(draft.pinned).toBe(true)
  expect(draft.buffer.snapshot().text).toBe('local next.ts')
  expect([...tabs.entries.keys()]).toEqual(['pinned.ts', 'next.ts', 'other.ts'])
  tabs.pin('other.ts')
  tabs.open(snapshot('last.ts'), true)
  expect(tabs.entries.has('other.ts')).toBe(true)
})

test('opening an existing preview explicitly pins it and reopening cannot unpin it', () => {
  const tabs = new EditorTabs()
  const tab = tabs.open(snapshot('one.ts'), true).tab!
  expect(tab.pinned).toBe(false)
  expect(tabs.open(snapshot('one.ts')).tab).toBe(tab)
  expect(tab.pinned).toBe(true)
  tabs.open(snapshot('one.ts'), true)
  expect(tab.pinned).toBe(true)
})

test('the tab cap refuses new files without evicting pinned buffers, and still allows preview replacement', () => {
  const tabs = new EditorTabs()
  for (let i = 0; i < 32; i++) tabs.open(snapshot(`${i}.ts`))
  expect(tabs.open(snapshot('overflow.ts'), true).reason).toContain('32 retained tabs')
  expect(tabs.entries.size).toBe(32)
  expect(tabs.entries.has('0.ts')).toBe(true)
  tabs.entries.delete('31.ts')
  tabs.open(snapshot('preview.ts'), true)
  expect(tabs.open(snapshot('replacement.ts'), true).tab?.snapshot.path).toBe('replacement.ts')
  expect(tabs.entries.size).toBe(32)
})

test('a failed open cannot evict the previous preview', () => {
  const tabs = new EditorTabs()
  tabs.open(snapshot('previous.ts'), true)
  expect(() => tabs.open(snapshot('invalid.ts', '\ud800'), true)).toThrow()
  expect(tabs.entries.has('previous.ts')).toBe(true)
})

test('close notifies only for the exact removed tab, including a replaced preview', () => {
  const tabs = new EditorTabs(), released: unknown[] = []
  const stop = tabs.onClose((path, tab) => { released.push([path, tab]) })
  const preview = tabs.open(snapshot('preview.ts'), true).tab!
  const next = tabs.open(snapshot('next.ts'), true).tab!
  expect(released).toEqual([['preview.ts', preview]])
  expect(tabs.close('next.ts', preview)).toBe(false)
  expect(tabs.close('next.ts', next)).toBe(true)
  expect(tabs.close('next.ts', next)).toBe(false)
  expect(released).toEqual([['preview.ts', preview], ['next.ts', next]])
  stop()
  tabs.open(snapshot('pinned.ts'))
  tabs.close('pinned.ts')
  expect(released).toHaveLength(2)
})

test('reordering preserves exact buffer identity, undo and pinned state', () => {
  const tabs = new EditorTabs()
  tabs.open(snapshot('one.ts'))
  const two = tabs.open(snapshot('two.ts')).tab!
  two.buffer.insert('draft ')
  expect(tabs.move('two.ts', -1)).toBe(true)
  expect([...tabs.entries.keys()]).toEqual(['two.ts', 'one.ts'])
  expect(tabs.entries.get('two.ts')).toBe(two)
  expect(two.buffer.undo()).toBe(true)
  expect(two.buffer.snapshot().text).toBe('two.ts')
  expect(tabs.move('two.ts', -1)).toBe(false)
})

test('navigation retains source positions, truncates forward branches, and has a metadata bound', () => {
  const history = new EditorNavigationHistory()
  history.visit({ path: 'one.ts', line: 1 })
  history.update({ path: 'one.ts', line: 42 })
  history.visit({ path: 'two.ts', line: 7 })
  const back = history.target(-1)!
  expect(back.location).toEqual({ path: 'one.ts', line: 42 })
  expect(history.commit(back)).toBe(true)
  expect(history.target(1)?.location).toEqual({ path: 'two.ts', line: 7 })
  history.visit({ path: 'three.ts', line: 10 })
  expect(history.target(1)).toBeUndefined()
  for (let i = 0; i < 200; i++) history.visit({ path: `${i}.ts`, line: i + 1 })
  let count = 1
  while (history.target(-1)) { history.commit(history.target(-1)!); count++ }
  expect(count).toBe(128)
})

test('history advances only after a successful reopen, and superseded targets cannot commit', () => {
  const history = new EditorNavigationHistory()
  history.visit({ path: 'missing.ts', line: 3 })
  history.visit({ path: 'current.ts', line: 1 })
  const target = history.target(-1)!
  expect(history.target(-1)?.location.path).toBe('missing.ts')
  expect(history.target(1)).toBeUndefined()
  history.visit({ path: 'new.ts', line: 1 })
  expect(history.commit(target)).toBe(false)
  expect(history.target(-1)?.location.path).toBe('current.ts')
})
