import { expect, test } from 'bun:test'
import React from 'react'
import { createHash } from 'node:crypto'
import { EditorPane, type EditorServices } from '../editor-pane'
import { EditorBuffer } from '../../../editor/editor-buffer'
import { EditorTabs } from '../../../editor/editor-tabs'
import { createEditorComparison, type EditorCompareRevision } from '../../../editor/editor-comparisons'
import { initializeThemeStore } from '../../../hooks/use-theme'
import { useOutputReaderStore } from '../../../state/output-reader-store'
import { createTextDocument } from '../../../utils/output-document'
import type { WorkspaceFilesPort, WorkspaceFileSnapshot } from '../../../workspace/workspace-files'

initializeThemeStore()
const nativeTest = process.env.NODE_ENV === 'production' ? test.skip : test
const base = '\ufeffalpha\r\nbeta\r\n'
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const snapshot = (path: string, text = base): WorkspaceFileSnapshot => ({ path, text, kind: 'text', byteLength: Buffer.byteLength(text), truncated: false, revision: `sha256:${sha(text)}:${Buffer.byteLength(text)}` })
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
async function fixture(options: { readFile?: WorkspaceFilesPort['readFile']; compareRevision?: EditorCompareRevision } = {}) {
  useOutputReaderStore.getState().close()
  const tabs = new EditorTabs(), effects: unknown[] = [], attached: unknown[] = []
  let reads = 0, leaves = 0, inputActive = true
  const files: WorkspaceFilesPort = { listDirectory: async () => ({ path: '', entries: [], truncated: false }), readFile: async (path, signal) => { reads++; return options.readFile ? options.readFile(path, signal) : snapshot(path, 'DISK\r\ncurrent\r\n') } }
  const services: EditorServices = { persistence: {
    save: async input => { effects.push(input); throw new Error('comparison must not save') },
    writeRecovery: async input => { effects.push(input) }, readRecovery: async () => undefined, clearRecovery: async path => { effects.push(path) },
  } }
  let change!: (value: WorkspaceFileSnapshot) => void, activate!: (value: boolean) => void, refresh!: () => void
  function Harness() {
    const [value, setValue] = React.useState(snapshot('one.ts'))
    const [active, setActive] = React.useState(true)
    const [revision, setRevision] = React.useState(0)
    change = setValue; activate = value => { inputActive = value; setActive(value) }; refresh = () => setRevision(value => value + 1)
    return <EditorPane root="/fixture" snapshot={value} editorTabs={tabs} tabsRevision={revision} active={active} isInputActive={() => inputActive} files={files} services={services} compareRevision={options.compareRevision ? (path, ref, signal) => options.compareRevision!(path, ref, signal) : undefined} onLeave={() => leaves++} onAttach={value => attached.push(value)} />
  }
  const { testRender } = await import('@opentui/react/test-utils')
  const screen = await React.act(async () => testRender(<Harness />, { width: 120, height: 36 }))
  const frame = async () => { await React.act(async () => { await Bun.sleep(5); await screen.renderOnce() }); return screen.captureCharFrame() }
  const press = async (key: string) => { await React.act(async () => { screen.mockInput.pressKey(({ f6: '\x1b[17~', down: '\x1b[B', esc: '\x1b', enter: '\r', nextTab: '\x1b[27;5;9~' } as Record<string, string>)[key] ?? key); await Bun.sleep(key === 'esc' ? 50 : 5) }); return frame() }
  const choose = async (label: string) => {
    await press('f6')
    for (let index = 0; index < 70; index++) {
      if ((await frame()).includes(`› ${label}`)) { await press('enter'); return }
      await press('down')
    }
    throw new Error(`Action not found: ${label}`)
  }
  await frame()
  const buffer = tabs.entries.get('one.ts')!.buffer
  buffer.insert('draft\r\n')
  buffer.setSelections([{ anchor: 0, head: 5 }, { anchor: 7, head: 7 }])
  await React.act(async () => refresh())
  return { tabs, buffer, effects, attached, reads: () => reads, leaves: () => leaves, frame, press, choose,
    type: async (text: string) => { await React.act(async () => screen.mockInput.typeText(text)); return frame() },
    paste: async (text: string) => { await React.act(async () => screen.mockInput.pasteBracketedText(text)); return frame() },
    refresh: async () => { await React.act(async () => refresh()); return frame() },
    change: async (path: string) => { await React.act(async () => change(snapshot(path))); return frame() },
    active: async (value: boolean) => { await React.act(async () => activate(value)); return frame() },
    close: async () => { await React.act(async () => screen.renderer.destroy()); useOutputReaderStore.getState().close() },
  }
}

nativeTest.each(['base', 'disk', 'HEAD', 'ref'] as const)('%s comparison retains exact source, draft, selections and save basis', async kind => {
  const calls: unknown[] = []
  const commitText = 'committed\r\n界\r\n', pinned = `commit:${'a'.repeat(40)}:blob:${'b'.repeat(40)}`
  const editor = await fixture({ compareRevision: async (path, ref, signal) => { calls.push({ path, ref, signal }); return { text: commitText, revision: pinned, truncated: false, notice: 'Pinned commit and blob' } } })
  try {
    const before = editor.buffer.snapshot(), effects = [...editor.effects]
    // Range selection is independent of the buffer cursors and must survive too.
    await editor.press('v'); await editor.press('down')
    const actions = { base: 'Compare buffer with saved base', disk: 'Compare buffer with current disk', HEAD: 'Compare buffer with HEAD', ref: 'Compare buffer with selected ref…' }
    await editor.choose(actions[kind])
    if (kind === 'ref') {
      expect(await editor.frame()).toContain('Git ref to compare (default HEAD)')
      await editor.type('feature/topic'); await editor.press('enter')
    }
    const document = useOutputReaderStore.getState().request?.document
    expect(document).toBeDefined()
    const source = kind === 'base' ? 'BASE' : kind === 'disk' ? 'DISK' : 'COMMIT'
    expect(document!.landmarks.map(value => value.label)).toEqual([source, 'BUFFER'])
    expect(document!.copySection!(source)).toBe(kind === 'base' ? base : kind === 'disk' ? 'DISK\r\ncurrent\r\n' : commitText)
    expect(document!.copySection!('BUFFER')).toBe(before.text)
    expect(document!.text).toContain(`${source}\n${document!.copySection!(source)}\n\nBUFFER\n${before.text}`)
    expect(document!.text).toContain('Buffer path: "one.ts"')
    expect(document!.text).toContain(`Buffer version: ${before.version}`)
    expect(document!.text).toContain(`Buffer baseHash: "${before.baseHash}"`)
    expect(document!.text).toContain(`Observed sha256: ${sha(document!.copySection!(source)!)}`)
    expect(document!.text).toContain('no save or mutation authority')
    expect(document!.availability).toBe('retained')
    expect(document!.provenance?.freshness).toBe('captured')
    expect(editor.buffer.snapshot()).toEqual(before)
    expect(editor.effects).toEqual(effects)
    expect(await editor.frame()).toContain('Selecting lines 1–2')
    expect(editor.attached).toEqual([])
    expect(editor.leaves()).toBe(0)
    expect(editor.reads()).toBe(kind === 'disk' ? 1 : 0)
    if (kind === 'HEAD' || kind === 'ref') {
      expect(calls).toMatchObject([{ path: 'one.ts', ref: kind === 'HEAD' ? 'HEAD' : 'feature/topic' }])
      expect(document!.text).toContain(`Observed revision: "${pinned}"`)
    } else expect(calls).toEqual([])
    expect(editor.buffer.undo()).toBe(true)
    expect(editor.buffer.snapshot().text).toBe(base)
  } finally { await editor.close() }
})

nativeTest('comparison prompt cancellation and default HEAD preserve the editing draft', async () => {
  const refs: string[] = []
  const editor = await fixture({ compareRevision: async (_path, ref) => { refs.push(ref); return { text: base, revision: 'pinned-commit-and-blob', truncated: false } } })
  try {
    await editor.press('e')
    const before = editor.buffer.snapshot(), effects = [...editor.effects]
    await editor.choose('Compare buffer with selected ref…')
    await editor.paste('feature/ref')
    expect(editor.buffer.snapshot()).toEqual(before)
    await editor.press('esc')
    expect(await editor.frame()).toContain('Editing · one.ts')
    expect(refs).toEqual([])
    expect(editor.buffer.snapshot()).toEqual(before)
    await editor.choose('Compare buffer with selected ref…')
    await editor.press('enter')
    expect(refs).toEqual(['HEAD'])
    expect(editor.buffer.snapshot()).toEqual(before)
    expect(editor.effects).toEqual(effects)
    expect(await editor.frame()).toContain('Editing · one.ts')
  } finally { await editor.close() }
})

nativeTest.each(['tab', 'owner', 'reader', 'edit', 'replacement', 'superseded', 'unmount'] as const)('delayed disk comparison cannot open after %s preemption', async reason => {
  const pending = deferred<WorkspaceFileSnapshot>()
  let signal: AbortSignal | undefined
  const editor = await fixture({ readFile: async (_path, abort) => { signal = abort; return pending.promise } })
  let closed = false
  try {
    const before = editor.buffer.snapshot()
    await editor.choose('Compare buffer with current disk')
    expect(signal).toBeDefined()
    if (reason === 'tab') { await editor.change('two.ts'); await editor.change('one.ts') }
    if (reason === 'owner') { await editor.active(false); await editor.active(true) }
    if (reason === 'reader') {
      useOutputReaderStore.getState().open({ document: createTextDocument({ id: 'other', title: 'Other reader', text: 'preemption' }) })
      useOutputReaderStore.getState().close()
    }
    if (reason === 'edit') editor.buffer.insert('changed ')
    if (reason === 'replacement') editor.tabs.entries.get('one.ts')!.buffer = new EditorBuffer({ path: 'one.ts', text: base, baseHash: sha(base) })
    if (reason === 'superseded') await editor.choose('Compare buffer with saved base')
    if (reason === 'unmount') { await editor.close(); closed = true }
    const request = useOutputReaderStore.getState().request
    await React.act(async () => { pending.resolve(snapshot('one.ts', 'STALE\r\n')); await pending.promise })
    if (!closed) await editor.frame()
    expect(useOutputReaderStore.getState().request).toBe(request)
    if (!['edit', 'replacement'].includes(reason)) expect(signal?.aborted).toBe(true)
    if (reason !== 'edit') expect(editor.buffer.snapshot()).toEqual(before)
  } finally { if (!closed) await editor.close() }
})

nativeTest('pending revision comparison survives an inline callback rerender with the same input owner', async () => {
  const pending = deferred<Awaited<ReturnType<EditorCompareRevision>>>()
  let signal: AbortSignal | undefined
  const editor = await fixture({ compareRevision: async (_path, _ref, abort) => { signal = abort; return pending.promise } })
  try {
    const before = editor.buffer.snapshot()
    await editor.choose('Compare buffer with HEAD')
    await editor.refresh()
    expect(signal?.aborted).toBe(false)
    await React.act(async () => { pending.resolve({ text: base, revision: 'pinned-commit-and-blob', truncated: false }); await pending.promise })
    expect(useOutputReaderStore.getState().request?.document?.copySection?.('COMMIT')).toBe(base)
    expect(editor.buffer.snapshot()).toEqual(before)
  } finally { await editor.close() }
})

nativeTest('delayed revision resolution and its errors respect reader and input ownership', async () => {
  const pending = deferred<Awaited<ReturnType<EditorCompareRevision>>>()
  let signal: AbortSignal | undefined
  const editor = await fixture({ compareRevision: async (_path, _ref, abort) => { signal = abort; return pending.promise } })
  try {
    await editor.choose('Compare buffer with HEAD')
    await editor.active(false); await editor.active(true)
    await React.act(async () => { pending.reject(new Error('STALE ERROR')); await pending.promise.catch(() => {}) })
    expect(signal?.aborted).toBe(true)
    expect(useOutputReaderStore.getState().request).toBeNull()
    expect(await editor.frame()).not.toContain('STALE ERROR')
  } finally { await editor.close() }
})

nativeTest.each(['truncated', 'binary', 'wrong-path', 'incomplete'] as const)('current disk comparison refuses %s captures without observing or rebasing the buffer', async kind => {
  const editor = await fixture({ readFile: async () => ({ ...snapshot(kind === 'wrong-path' ? 'other.ts' : 'one.ts', 'current disk'), ...(kind === 'truncated' ? { truncated: true } : kind === 'binary' ? { kind: 'binary', text: '' } : kind === 'incomplete' ? { byteLength: 999 } : {}) }) })
  try {
    const before = editor.buffer.snapshot()
    await editor.choose('Compare buffer with current disk')
    expect(useOutputReaderStore.getState().request).toBeNull()
    expect(await editor.frame()).toContain('Comparison unavailable:')
    expect(editor.buffer.snapshot()).toEqual(before)
  } finally { await editor.close() }
})

nativeTest('partial revision captures are refused and comparison never arms conflict rebasing', async () => {
  const editor = await fixture({ compareRevision: async () => ({ text: 'prefix', revision: 'pinned', truncated: true }) })
  try {
    editor.buffer.observeDisk('external\r\n', sha('external\r\n'))
    const before = editor.buffer.snapshot()
    await editor.choose('Compare buffer with HEAD')
    expect(await editor.frame()).toContain('complete pinned text capture')
    expect(useOutputReaderStore.getState().request).toBeNull()
    await editor.choose('Compare buffer with saved base')
    await editor.press('m')
    expect(await editor.frame()).toContain('Inspect base/local/disk with I')
    expect(editor.buffer.snapshot()).toEqual(before)
    await editor.press('i')
    expect(useOutputReaderStore.getState().request?.document?.title).toContain('Compare base / local / disk')
    await editor.press('m'); await editor.press('m')
    expect(editor.buffer.snapshot().baseText).toBe('external\r\n')
    expect(editor.buffer.snapshot().text).toBe(before.text)
  } finally { await editor.close() }
})

test('comparison projection bounds both source sections and exposes exact retained prefixes', () => {
  const text = '界\r\n'.repeat(100_000)
  const document = createEditorComparison({ root: '/fixture', buffer: { path: 'one.ts', version: 3, baseHash: sha(base), text }, source: 'DISK', text, revision: 'observed' })
  expect(document.text.length).toBeLessThanOrEqual(8_000_000)
  expect(document.lineCount).toBeLessThanOrEqual(100_000)
  expect(document.availability).toBe('limited')
  expect(document.provenance?.exact).toBe(false)
  expect(document.notice).toContain('projection limit')
  expect(text.startsWith(document.copySection!('BUFFER')!)).toBe(true)
  expect(text.startsWith(document.copySection!('DISK')!)).toBe(true)
  for (const landmark of document.landmarks) expect(document.line(landmark.line)).toBe(landmark.label)
  const long = createEditorComparison({ root: '/fixture', buffer: { path: 'one.ts', version: 3, baseHash: sha(base), text: 'x'.repeat(8_000_000) }, source: 'COMMIT', text: 'y'.repeat(8_000_000), revision: 'pinned' })
  expect(long.text.length).toBeLessThanOrEqual(8_000_000)
  expect(long.availability).toBe('limited')
})
