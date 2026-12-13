import { expect, test } from 'bun:test'
import { useKeyboard } from '@opentui/react'
import type { KeyEvent } from '@opentui/core'
import React from 'react'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { initializeThemeStore } from '../../../hooks/use-theme'
import { EditorPane, type EditorServices, type EditorLanguagePort } from '../editor-pane'
import { RepositoryBrowserScreen } from '../repository-browser-screen'
import { createWorkspaceObservation, type WorkspaceObservation } from '../../../workspace/workspace-observation'
import { useOutputReaderStore } from '../../../state/output-reader-store'
import { EditorTabs } from '../../../editor/editor-tabs'
import { EditorLifecycle } from '../../../editor/editor-lifecycle'
import { createEditorPersistence } from '../../../editor/editor-persistence'
import { prepareWorkspaceEdits } from '../../../editor/editor-workspace-edits'
import { createLocalWorkspaceFiles, type WorkspaceFilesPort, type WorkspaceFileSnapshot } from '../../../workspace/workspace-files'
import { WorkspaceProblems, type WorkspaceProblemLocation } from '../../../workspace/workspace-problems'

initializeThemeStore()
const nativeTest = process.env.NODE_ENV === 'production' ? test.skip : test
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const fixtureRoot = path.resolve('/fixture')
const source = 'alpha = 1\nbeta = 2\ngamma = 3\n'
const snapshot = (path: string, text = source): WorkspaceFileSnapshot => ({ path, text, kind: 'text', byteLength: Buffer.byteLength(text), truncated: false, revision: `sha256:${hash(text)}:${Buffer.byteLength(text)}` })
async function fixture(language?: EditorLanguagePort, initialLine?: number, initialSnapshot?: WorkspaceFileSnapshot, rangedFiles?: WorkspaceFilesPort, initialPreview = false, recovered?: Awaited<ReturnType<EditorServices['persistence']['readRecovery']>>, withLifecycle: boolean | EditorServices = false, options?: { width?: number; height?: number; registered?: boolean; observation?: WorkspaceObservation; browser?: boolean; problems?: WorkspaceProblems; tabs?: EditorTabs }) {
  const saves: { path: string; text: string; beforeHash: string }[] = []
  const recovery: unknown[] = []
  const cleared: string[] = []
  const selections: unknown[] = []
  let leave = 0
  const tabs = options?.tabs ?? new EditorTabs()
  const injected = typeof withLifecycle === 'object' ? withLifecycle : undefined
  const lifecycle = injected?.lifecycle ?? (withLifecycle ? new EditorLifecycle({
    initializeRecovery: async () => {}, enqueueRecovery: state => { recovery.push(state) },
    retainRecovery: states => { recovery.push(...states) }, flushRecovery: async () => {}, listRecovery: async () => [],
  }) : undefined)
  await lifecycle?.ready
  const files: WorkspaceFilesPort = rangedFiles ?? { listDirectory: async () => ({ path: '', entries: [], truncated: false }), readFile: async path => snapshot(path, saves.findLast(value => value.path === path)?.text ?? source) }
  const services: EditorServices = injected ?? { persistence: {
    save: async input => { saves.push(input); return { status: 'saved', revision: hash(input.text), receiptId: 'fixture-receipt' } },
    writeRecovery: async input => { recovery.push(input) }, readRecovery: async path => path === recovered?.path ? recovered : undefined, clearRecovery: async path => { cleared.push(path) },
  }, ...(language ? { language } : {}), ...(lifecycle ? { lifecycle } : {}) }
  let change!: (value: WorkspaceFileSnapshot) => void
  let previewChange!: (value: boolean) => void
  let activate!: (value: boolean) => void
  let refreshTabs!: () => void
  let setLocation!: (location: WorkspaceProblemLocation) => void
  let inputActive = true
  let keyboard: ((event: KeyEvent) => void) | undefined
  const registerKeyboard = (handler: (event: KeyEvent) => void) => { keyboard = handler; return () => { keyboard = undefined } }
  function Harness() {
    useKeyboard(event => keyboard?.(event))
    const [value, update] = React.useState(initialSnapshot ?? snapshot('one.ts'))
    const [active, setActive] = React.useState(true)
    const [preview, setPreview] = React.useState(initialPreview)
    const [tabsRevision, setTabsRevision] = React.useState(0)
    const [location, updateLocation] = React.useState<WorkspaceProblemLocation>()
    setLocation = updateLocation
    change = update; activate = value => { inputActive = value; setActive(value) }; previewChange = setPreview
    refreshTabs = () => setTabsRevision(revision => revision + 1)
    if (options?.browser) return <RepositoryBrowserScreen root={fixtureRoot} files={files} mode="files" editorServices={services} problems={options.problems} openLocation={location} observation={options.observation} onClose={() => leave++} onModeChange={() => {}} />
    return <EditorPane root={fixtureRoot} editorTabs={tabs} tabsRevision={tabsRevision} snapshot={value} preview={preview} initialLine={initialLine} files={files} services={services} observation={options?.observation} active={active} isInputActive={() => inputActive} registerKeyboard={options?.registered ? registerKeyboard : undefined} onLeave={() => leave++} onAttach={value => selections.push(value)} />
  }
  const { testRender } = await import('@opentui/react/test-utils')
  let screen!: Awaited<ReturnType<typeof testRender>>
  await React.act(async () => { screen = await testRender(<Harness />, { width: options?.width ?? 100, height: options?.height ?? 30 }) })
  const frame = async () => { await React.act(async () => { await Bun.sleep(10); await screen.renderOnce() }); return screen.captureCharFrame() }
  const waitForText = async (text: string) => {
    for (let i = 0; i < 100; i++) if ((await frame()).includes(text)) return
    expect(await frame()).toContain(text)
  }
  const send = (key: string) => {
    if (key === 'enter') screen.mockInput.pressEnter()
    else screen.mockInput.pressKey(({ esc: '\x1b', down: '\x1b[B', save: '\x13', undo: '\x1a', redo: '\x19', tab: '\x09', back: '\x1b[1;3D', forward: '\x1b[1;3C', f6: '\x1b[17~', nextTab: '\x1b[27;5;9~' } as Record<string, string>)[key] ?? key)
  }
  const press = async (...keys: string[]) => {
    await React.act(async () => { for (const key of keys) send(key); await Bun.sleep(keys.includes('esc') ? 50 : 10) })
    return frame()
  }
  await frame()
  return { saves, recovery, cleared, selections, tabs, lifecycle, press, frame, waitForText, leave: () => leave,
    typeFrame: async (key: string) => {
      const start = performance.now()
      await React.act(async () => { send(key) })
      await React.act(async () => { await screen.renderOnce() })
      return { ms: performance.now() - start, frame: screen.captureCharFrame() }
    },
    click: async (label: string) => {
      const rows = (await frame()).split('\n')
      const y = rows.findIndex(row => row.includes(label))
      expect(y).toBeGreaterThanOrEqual(0)
      await React.act(async () => screen.mockMouse.click(rows[y]!.indexOf(label), y))
      return frame()
    },
    openMenuAndPaste: async (text: string) => {
      await React.act(async () => { send('f6'); send('!'); send('save'); await screen.mockInput.pasteBracketedText(text) })
      return frame()
    },
    refreshTabs: async () => { await React.act(async () => refreshTabs()); return frame() },
    openProblem: async (location: WorkspaceProblemLocation) => { await React.act(async () => setLocation(location)); return frame() },
    change: async (value: WorkspaceFileSnapshot, preview = initialPreview) => { await React.act(async () => { change(value); previewChange(preview) }); return frame() },
    active: async (value: boolean) => { await React.act(async () => activate(value)); return frame() },
    close: () => React.act(async () => screen.renderer.destroy()),
  }
}

nativeTest('registered editor menu takes live ownership of typing, paste, editing shortcuts and Escape', async () => {
  const editor = await fixture(undefined, undefined, undefined, undefined, false, undefined, false, { width: 46, height: 18, registered: true })
  try {
    const read = await editor.frame()
    expect(read).toContain('Read-only · one.ts')
    const actionRow = read.split('\n').find(row => row.includes('F6 Actions'))!
    expect(actionRow).toContain('E Edit')
    expect(actionRow).toContain('/ Find')
    expect(actionRow).toContain('V Range')

    await editor.press('e')
    await editor.press('?')
    expect(editor.tabs.entries.get('one.ts')!.buffer.snapshot().text).toBe(`?${source}`)
    expect(await editor.openMenuAndPaste('PASTE')).toContain('Editor actions')
    await editor.press('undo', 'save', 'a')
    expect(editor.tabs.entries.get('one.ts')!.buffer.snapshot().text).toBe(`?${source}`)
    expect(editor.saves).toEqual([])
    await editor.active(false)
    expect(await editor.press('enter', 'esc')).toContain('Editor actions')
    expect(editor.saves).toEqual([])
    await editor.active(true)
    expect(await editor.press('esc')).toContain('Editing · one.ts')
    expect(editor.leave()).toBe(0)
    expect(await editor.press('esc')).toContain('Read-only · one.ts')
    expect(await editor.press('?')).toContain('Editor actions')
    expect(await editor.press('enter')).toContain('Editing · one.ts')
    await editor.press('f6')
    expect(await editor.press('enter')).toContain('Saved · exact disk basis verified')
    expect(editor.saves[0]?.text).toBe(`?${source}`)
  } finally { await editor.close() }
})

nativeTest('narrow editor keeps the selected tab, a single action row and source content visible', async () => {
  const editor = await fixture(undefined, undefined, undefined, undefined, false, undefined, false, { width: 26, height: 12 })
  try {
    for (let i = 1; i <= 12; i++) editor.tabs.open(snapshot(`directory-${i}/file-${i}.ts`))
    const last = await editor.change(snapshot('nested/界-last.ts'))
    expect(last.split('\n').some(row => row.includes('› 界-last.ts') && /\+\d+/.test(row))).toBe(true)
    expect(last.split('\n').filter(row => row.includes('F6'))).toHaveLength(1)
    expect(last).toContain('alpha = 1')
    expect(last).toContain('gamma = 3')
    const first = await editor.press('nextTab')
    expect(first.split('\n').some(row => row.includes('› one.ts') && /\+\d+/.test(row))).toBe(true)
  } finally { await editor.close() }
})

nativeTest('a bounded document omits disabled quick actions and the menu skips them', async () => {
  const editor = await fixture(undefined, undefined, { ...snapshot('large.ts'), truncated: true }, undefined, false, undefined, false, { width: 40, height: 16 })
  try {
    const row = (await editor.frame()).split('\n').find(line => line.includes('F6 Actions'))!
    expect(row).not.toContain('E Edit')
    expect(row).toContain('/ Find')
    expect(await editor.press('e')).toContain('read-only.')
    const menu = await editor.press('f6')
    expect(menu).toContain('Document')
    expect(menu).toContain('› Find')
    expect(await editor.press('enter')).toContain('Find literal text in buffer')
  } finally { await editor.close() }
})

nativeTest('Keep closes the requested tab when a delayed snapshot activates another dirty tab', async () => {
  const editor = await fixture(undefined, undefined, undefined, undefined, false, undefined, true)
  const lifecycle = editor.lifecycle!
  let resolveSnapshot!: (value: WorkspaceFileSnapshot) => void
  const pendingSnapshot = new Promise<WorkspaceFileSnapshot>(resolve => { resolveSnapshot = resolve })
  try {
    await editor.press('e')
    await editor.press('X')
    await editor.press('esc')
    const original = editor.tabs.entries.get('one.ts')!
    const other = editor.tabs.open(snapshot('two.ts')).tab!
    expect(other.buffer.insert('OTHER ')).toBe(true)
    const otherState = other.buffer.snapshot()
    const delivery = pendingSnapshot.then(value => editor.change(value))

    await editor.press('\x17')
    expect(lifecycle.getSnapshot()).toMatchObject({ label: 'Close one.ts', paths: ['one.ts'] })
    resolveSnapshot(snapshot('two.ts'))
    expect(await delivery).toContain('Read-only · two.ts')
    expect(editor.tabs.entries.get('one.ts')).toBe(original)

    await React.act(async () => lifecycle.choose('keep'))
    expect(editor.tabs.entries.has('one.ts')).toBe(false)
    expect(editor.tabs.entries.get('two.ts')).toBe(other)
    expect(other.buffer.snapshot()).toEqual(otherState)
    expect(await editor.frame()).toContain('Read-only · two.ts')
    expect(lifecycle.getSnapshot().label).toBeUndefined()
    expect(editor.recovery).toContainEqual(expect.objectContaining({ path: 'one.ts', text: `X${source}`, dirty: true }))
    expect(editor.saves).toEqual([])
    expect(editor.leave()).toBe(0)
  } finally { await editor.close() }
})

nativeTest('a pending recovery read cannot erase a draft explicitly retained by discard', async () => {
  let deliver!: (value: undefined) => void
  const pending = new Promise<undefined>(resolve => { deliver = resolve })
  const retained: string[] = []
  const services: EditorServices = { persistence: {
    save: async () => { throw new Error('This fixture never saves') },
    readRecovery: () => pending,
    writeRecovery: async () => {}, clearRecovery: async () => {},
    retainRecovery: states => { retained.push(...states.map(state => state.text)) },
  } }
  const editor = await fixture(undefined, undefined, undefined, undefined, false, undefined, services)
  try {
    await editor.press('e'); await editor.press('X'); await editor.press('esc')
    await editor.press('o'); await editor.press('o')
    expect(retained).toEqual([`X${source}`])
    expect(await editor.frame()).toContain('Recovered draft available')
    await React.act(async () => { deliver(undefined); await pending })
    expect(await editor.frame()).toContain('Recovered draft available')
    await editor.press('u')
    expect(editor.tabs.entries.get('one.ts')!.buffer.snapshot()).toMatchObject({ text: `X${source}`, dirty: true })
    expect(await editor.frame()).toContain('Recovered local draft')
  } finally { await editor.close() }
})

nativeTest('discard retains a real draft across later clean tracking, exit Keep and reopening', async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'ob-discard-'))
  const root = path.join(temporary, 'project'), stateDir = path.join(temporary, 'private')
  const persistence = createEditorPersistence(root, stateDir)
  let reopened: ReturnType<typeof createEditorPersistence> | undefined
  try {
    await mkdir(root)
    await writeFile(path.join(root, 'one.ts'), source)
    await writeFile(path.join(root, 'two.ts'), source)
    const lifecycle = new EditorLifecycle(persistence)
    const actions: string[] = []
    const language: EditorLanguagePort = { request: async input => { actions.push(input.action); return { version: input.version, result: [] } }, dispose: async () => {} }
    const editor = await fixture(undefined, undefined, undefined, undefined, false, undefined, { lifecycle, persistence, language }, { height: 80 })
    try {
      await editor.press('u') // No draft offered: this is the code-action shortcut.
      expect(actions).toEqual(['codeActions'])
      await editor.press('e'); await editor.press('X'); await editor.press('esc')
      const before = editor.tabs.entries.get('one.ts')!.buffer.snapshot()
      expect(before.dirty).toBe(true)
      await editor.press('o'); await editor.press('o')
      expect(await editor.frame()).toContain('Recovered draft available')
      expect(lifecycle.hasDirty()).toBe(false)
      const kept = editor.tabs.entries.get('one.ts')!.buffer
      expect(kept.snapshot()).toMatchObject({ text: source, dirty: false })
      await editor.press('e'); await editor.press('Y'); await editor.press('esc')
      const live = kept.snapshot()
      expect(live.text).toBe(`Y${source}`)
      expect(await editor.press('u')).toContain('modified tab')
      expect(kept.snapshot()).toEqual(live)
      expect(actions).toEqual(['codeActions'])
      // The disabled menu action cannot restore either. Both the live and retained rows still exist.
      expect(await editor.press('f6')).toContain('Restore draft')
      expect(await editor.click('Restore draft')).toContain('Editor actions')
      await editor.press('esc')
      expect((await persistence.listRecovery()).map(state => state.text).sort()).toEqual([`X${source}`, `Y${source}`])
      expect(await readFile(path.join(root, 'one.ts'), 'utf8')).toBe(source)
      await editor.press('undo')
      expect(kept.snapshot()).toMatchObject({ text: source, dirty: false })
      expect(await editor.frame()).toContain('Recovered draft available')
      await editor.change(snapshot('two.ts'))
      await editor.press('e'); await editor.press('Z'); await editor.press('esc')
      let exits = 0
      // Actual exit flushes again before the renderer unmounts.
      expect(lifecycle.request('Exit', async () => { await lifecycle.flush(); exits++ })).toBe(false)
      expect(lifecycle.getSnapshot().paths).toEqual(['two.ts'])
      await React.act(async () => lifecycle.choose('keep'))
      expect(exits).toBe(1)
    } finally { await editor.close() }
    await persistence.dispose()
    reopened = createEditorPersistence(root, stateDir)
    expect((await reopened.listRecovery()).map(s => [s.path, s.text]).sort()).toEqual([
      ['one.ts', `X${source}`], ['two.ts', `Z${source}`],
    ])
  } finally {
    await reopened?.dispose()
    await persistence.dispose()
    await rm(temporary, { recursive: true, force: true })
  }
})

nativeTest('tabsRevision registers newly shared replacement buffers for lifecycle Save without switching tabs', async () => {
  const editor = await fixture(undefined, undefined, undefined, undefined, false, undefined, true)
  const lifecycle = editor.lifecycle!
  try {
    const added = ['two.ts', 'three.ts'].map(path => editor.tabs.open(snapshot(path)).tab!)
    const plan = prepareWorkspaceEdits(added.map(tab => ({
      path: tab.snapshot.path, buffer: tab.buffer, expectedVersion: tab.buffer.currentVersion,
      edits: [{ start: 0, end: 5, text: 'omega' }],
    })))!
    expect(plan.apply()).toBe(true)
    // Match project-replacement notification: track the new dirty tabs and
    // advance only the registry revision, not the pane's active snapshot.
    for (const tab of added) lifecycle.track(tab.buffer.snapshot())
    expect(await editor.refreshTabs()).toContain('Read-only · one.ts')
    let proceeded = false
    await React.act(async () => {
      expect(lifecycle.request('Exit', () => { proceeded = true })).toBe(false)
    })
    expect(lifecycle.getSnapshot().paths).toEqual(['two.ts', 'three.ts'])
    await React.act(async () => lifecycle.choose('save'))

    expect(proceeded).toBe(true)
    expect(lifecycle.getSnapshot()).toMatchObject({ label: undefined, error: undefined, busy: false })
    expect(editor.saves).toEqual(['two.ts', 'three.ts'].map(path => ({ path, text: source.replace('alpha', 'omega'), beforeHash: hash(source) })))
    for (const tab of added) expect(tab.buffer.snapshot().dirty).toBe(false)
    expect(lifecycle.hasDirty()).toBe(false)
    expect(await editor.frame()).toContain('Read-only · one.ts')
  } finally { await editor.close() }
})

nativeTest('large-file search line opens the matching bounded read-only window', async () => {
  let page = 0
  const firstPage = ['line1', 'line2', 'line3', ''].join(String.fromCharCode(10))
  const secondPage = ['line4', 'targetSymbol', 'next'].join(String.fromCharCode(10))
  const files: WorkspaceFilesPort = {
    listDirectory: async () => ({ path: '', entries: [], truncated: false }),
    readFile: async () => ({ ...snapshot('one.ts', firstPage), truncated: true, byteLength: 100_000, fileVersion: 'v1' }),
    readRange: async (path, options) => {
      expect(options.version === undefined || options.version === 'v1').toBe(true)
      page++
      const text = page === 1 ? firstPage : secondPage
      return { path, text, kind: 'text', byteLength: 100_000, offset: options.offset,
        nextOffset: options.offset + Buffer.byteLength(text), version: 'v1', truncated: page === 1 }
    },
  }
  const editor = await fixture(undefined, 4, { ...snapshot('one.ts', firstPage), truncated: true, byteLength: 100_000, fileVersion: 'v1' }, files)
  try {
    expect(await editor.frame()).toContain('Read-only byte window')
    expect(await editor.frame()).toContain('line4')
    expect(await editor.frame()).toContain('targetSymbol')
    expect(await editor.frame()).toContain('5    targetSymbol')
    expect(page).toBe(2)
  } finally { await editor.close() }
})

nativeTest('formatting shows a bounded before/after preview and applies only after explicit Y', async () => {
  const editor = await fixture({ request: async input => ({ version: input.version, result: input.action === 'format' ? [
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: 'omega' },
  ] : [] }), dispose: async () => {} })
  try {
    const preview = await editor.press('f')
    expect(preview).toContain('Formatting preview · Y apply to buffer')
    expect(preview).toContain('- alpha = 1')
    expect(preview).toContain('+ omega = 1')
    expect(editor.saves).toEqual([])
    const applied = await editor.press('y')
    expect(applied).toContain('omega = 1')
    expect(applied).not.toContain('alpha = 1')
    expect(editor.saves).toEqual([])
  } finally { await editor.close() }
})

nativeTest('formatting cannot apply to another tab and language versions survive reopening a tab', async () => {
  const versions: number[] = []
  const owners: Array<symbol | undefined> = []
  const releases: Array<{ path: string; owner: symbol }> = []
  const editor = await fixture({ request: async input => {
    if (input.path === 'one.ts') { versions.push(input.version); owners.push(input.owner) }
    return { version: input.version, result: input.action === 'format' ? [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: 'omega' },
    ] : [] }
  }, releaseDocument: async input => { releases.push(input) }, dispose: async () => {} })
  try {
    await editor.press('f')
    await editor.change(snapshot('two.ts', 'second tab'))
    await editor.press('y', 'save')
    expect(editor.saves[0]?.text).toBe('second tab')
    await editor.change(snapshot('one.ts'))
    await editor.press('\x17') // Ctrl+W closes the clean first tab.
    expect(typeof owners[0]).toBe('symbol')
    expect(releases).toEqual([{ path: 'one.ts', owner: owners[0]! }])
    await editor.change(snapshot('one.ts'))
    await editor.press('s')
    expect(versions).toHaveLength(2)
    expect(versions[1]!).toBeGreaterThan(versions[0]!)
    expect(owners[1]).not.toBe(owners[0])
    expect(await editor.frame()).not.toContain('omega')
  } finally { await editor.close() }
})

nativeTest('preview eviction releases a synchronized owner and never requests language work for unopened previews', async () => {
  const requests: Array<{ path: string; owner?: symbol }> = []
  const releases: Array<{ path: string; owner: symbol }> = []
  const editor = await fixture({ request: async input => { requests.push(input); return { version: input.version, result: [] } },
    releaseDocument: async input => { releases.push(input) }, dispose: async () => {} }, undefined, undefined, undefined, true)
  try {
    await editor.press('s')
    await editor.change(snapshot('two.ts'))
    await editor.change(snapshot('three.ts'))
    expect(requests.map(request => request.path)).toEqual(['one.ts'])
    expect(typeof requests[0]!.owner).toBe('symbol')
    expect(releases).toEqual([{ path: 'one.ts', owner: requests[0]!.owner! }])
    expect([...editor.tabs.entries.keys()]).toEqual(['three.ts'])
  } finally { await editor.close() }
})

nativeTest('word selections replace exact text and bounded captures refuse block editing and language requests', async () => {
  const editor = await fixture()
  try {
    await editor.press('e')
    await editor.press('\x04')
    await editor.press('X')
    await editor.press('save')
    expect(editor.saves[0]?.text).toBe(source.replace('alpha', 'X'))
  } finally { await editor.close() }
  let requests = 0
  const limited = await fixture({ request: async input => { requests++; return { version: input.version } }, dispose: async () => {} }, undefined, { ...snapshot('one.ts'), truncated: true })
  try {
    expect(await limited.press('b')).toContain('read-only')
    expect(await limited.press('s')).toContain('require a complete file')
    await limited.press('e', 'Z', 'save')
    expect(requests).toBe(0)
    expect(limited.saves).toEqual([])
    expect(limited.recovery).toEqual([])
  } finally { await limited.close() }
})

nativeTest('editor symbols navigate to the selected source line in the current buffer', async () => {
  const editor = await fixture({ request: async input => ({ version: input.version, result: [
    { name: 'firstSymbol', selectionRange: { start: { line: 0, character: 0 } } },
    { name: 'targetSymbol', selectionRange: { start: { line: 2, character: 0 } } },
  ] }), dispose: async () => {} })
  try {
    expect(await editor.press('s')).toContain('firstSymbol · 1')
    expect(await editor.press('down')).toContain('targetSymbol · 3')
    expect(await editor.press('enter')).toContain('At targetSymbol · line 3')
    expect(await editor.frame()).toContain('  3    gamma = 3')
  } finally { await editor.close() }
})

nativeTest('editor types and explicitly saves exact local bytes through its persistence port; undo stays local', async () => {
  const editor = await fixture()
  try {
    expect(await editor.press('e')).toContain('Editing')
    await editor.press('X')
    await editor.press('save')
    expect(editor.saves).toEqual([{ path: 'one.ts', beforeHash: hash(source), text: `X${source}` }])
    expect(editor.recovery.length).toBeGreaterThan(0)
    await editor.press('undo')
    await editor.press('esc')
    expect(await editor.frame()).toContain('Modified')
    expect(editor.saves).toHaveLength(1)
    await editor.press('save')
    expect(editor.saves[1]).toEqual({ path: 'one.ts', beforeHash: hash(`X${source}`), text: source })
  } finally { await editor.close() }
})

nativeTest('clicking surrounding source while editing targets that line at the clicked column', async () => {
  const original = Array.from({ length: 100 }, (_, i) => `line number ${i}`).join('\r\n')
  const editor = await fixture(undefined, 51, snapshot('one.ts', original))
  try {
    await editor.press('e')
    await editor.click('number 60')
    await editor.press('X')
    const buffer = editor.tabs.entries.get('one.ts')!.buffer
    expect(buffer.snapshot().text).toBe(original.replace('number 60', 'Xnumber 60'))
    expect(await editor.frame()).toContain('Line 61/100')
    await editor.click('number 56')
    await editor.press('Y')
    expect(buffer.snapshot().text).toBe(original.replace('number 60', 'Xnumber 60').replace('number 56', 'Ynumber 56'))
  } finally { await editor.close() }
})

nativeTest('windowed typing keeps grapheme and mixed-EOL coordinates through batched keys and document jumps', async () => {
  const prefix = 'a long line of context\r\n'.repeat(200)
  const suffix = '\nmore\rtext'.repeat(200)
  const original = `${prefix}aaaaa${suffix}`
  const editor = await fixture(undefined, 201, snapshot('one.ts', original), undefined, false, undefined, false, { registered: true })
  try {
    const buffer = editor.tabs.entries.get('one.ts')!.buffer
    await editor.press('e')
    const right = '\x1b[C', left = '\x1b[D', erase = '\x7f'
    await editor.press(right, right, erase, 'X', 'Y', left, 'Z')
    expect(buffer.snapshot().text === `${prefix}aXZYaaa${suffix}`).toBe(true)
    expect(buffer.snapshot().selections[0]?.head).toBe(prefix.length + 3)
    await editor.press('undo', 'undo', 'undo', 'undo')
    expect(buffer.snapshot().text === original).toBe(true)
    await editor.press(left, left, erase)
    expect(buffer.snapshot().text === `${prefix.slice(0, -2)}aaaaa${suffix}`).toBe(true)
    await editor.press('undo')
    await editor.press('enter', 'X', 'Y')
    expect(buffer.storageStats().materializedUnits).toBe(0)
    expect(buffer.snapshot().text === `${prefix}\r\nXYaaaaa${suffix}`).toBe(true)
    await editor.press('\x1b[1;5F', 'Z')
    expect(buffer.snapshot().text.endsWith(`${suffix}Z`)).toBe(true)
    await editor.press('\x1b[1;5H', 'T')
    expect(buffer.snapshot().text.startsWith(`T${prefix}`)).toBe(true)
    await editor.press('save')
    expect(editor.saves[0]?.text === `T${prefix}\r\nXYaaaaa${suffix}Z`).toBe(true)
  } finally { await editor.close() }
})

nativeTest('mounted typing near the capture limit stays local through frame and synchronous recovery', async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'ob-typing-'))
  const root = path.join(temporary, 'project'), stateDir = path.join(temporary, 'private')
  const persistence = createEditorPersistence(root, stateDir)
  const line = `${'a'.repeat(62)}\r\n`, before = line.repeat(2048), after = `target\r\n${line.repeat(2047)}`
  const original = before + after
  const samples: number[] = []
  let typed = '', materialized = 0, segmented = 0
  try {
    await mkdir(root)
    const lifecycle = new EditorLifecycle(persistence)
    const editor = await fixture(undefined, 2049, snapshot('one.ts', original), undefined, false, undefined, { persistence, lifecycle }, { registered: true })
    try {
      const buffer = editor.tabs.entries.get('one.ts')!.buffer
      expect(await editor.press('e')).toContain('Editing')
      for (let i = 0; i < 40; i++) {
        const key = String.fromCharCode(65 + i % 26)
        const result = await editor.typeFrame(key)
        samples.push(result.ms); typed += key
        expect(result.frame).toContain(`${typed}target`)
        expect(result.frame).toContain('Line 2049/4097')
        expect(buffer.currentVersion).toBe(i + 1)
        expect(buffer.line(2048).text).toBe(`${typed}target`)
        expect(buffer.length).toBe(original.length + typed.length)
        const stats = buffer.storageStats()
        materialized += stats.materializedUnits; segmented += stats.segmentedUnits
        if (i === 0) expect((await persistence.listRecovery())[0]?.text === before + typed + after).toBe(true)
      }
      samples.sort((a, b) => a - b)
      const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!
      console.info('mounted editor typing', JSON.stringify({ bytes: Buffer.byteLength(original), frames: samples.length, p95, max: samples.at(-1), materialized, segmented }))
      expect(materialized).toBe(0)
      expect(segmented).toBeLessThan(samples.length * 5000)
      const p95BudgetMs =
        process.env.OPENBUFF_WORKSPACE_BENCHMARKS === '1'
          ? 50
          : process.platform === 'linux'
            ? 100
            : 1_000
      expect(p95).toBeLessThanOrEqual(p95BudgetMs)
      // A consumer explicitly requesting full text pays once for this generation.
      expect(buffer.snapshot().text === before + typed + after).toBe(true)
      expect(buffer.storageStats().materializedUnits).toBe(buffer.length)
      await editor.press('undo')
      expect(buffer.snapshot().text === before + typed.slice(0, -1) + after).toBe(true)
      await editor.press('redo')
      expect(buffer.snapshot().text === before + typed + after).toBe(true)
      expect(lifecycle.hasDirty()).toBe(true)
    } finally { await editor.close() }
    await persistence.dispose()
    const reopened = createEditorPersistence(root, stateDir)
    try {
      const draft = (await reopened.listRecovery())[0]!
      expect(draft.text === before + typed + after).toBe(true)
      expect(draft.version).toBe(42)
      expect(draft.baseHash).toBe(hash(original))
    } finally { await reopened.dispose() }
  } finally { await persistence.dispose(); await rm(temporary, { recursive: true, force: true }) }
}, 30_000)

nativeTest('a retained editor can save repeatedly after its full text outgrows the browser preview', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'ob-pane-save-'))
  const root = path.join(temp, 'project'), file = path.join(root, 'one.ts')
  const atLimit = `${'x'.repeat(63)}\n`.repeat(4096)
  await mkdir(root)
  await writeFile(file, atLimit)
  const persistence = createEditorPersistence(root, path.join(temp, 'state'))
  const files = createLocalWorkspaceFiles(root)
  const editor = await fixture(undefined, undefined, await files.readFile('one.ts'), files, false, undefined, { persistence })
  try {
    const buffer = editor.tabs.entries.get('one.ts')!.buffer
    const waitForSave = async (text: string) => {
      await editor.press('save')
      for (let i = 0; i < 160 && buffer.snapshot().baseText !== text; i++) await editor.frame()
      expect(buffer.snapshot().baseText).toBe(text)
      expect(buffer.snapshot().mutationBasis?.cooperative?.ino).toMatch(/^[1-9]\d*$/)
    }
    expect(buffer.insert('🙂')).toBe(true)
    await waitForSave('🙂' + atLimit)
    const preview = await files.readFile('one.ts')
    expect(preview.truncated).toBe(true)
    await editor.change(preview)
    expect(editor.tabs.entries.get('one.ts')!.limited).toBe(false)
    expect(buffer.insert('Z')).toBe(true)
    await waitForSave('🙂Z' + atLimit)
    expect((await files.readFile('one.ts')).text.startsWith('🙂Z')).toBe(true)
  } finally {
    await editor.close(); await persistence.dispose(); await rm(temp, { recursive: true, force: true })
  }
}, 15_000)

nativeTest.each(['prop', 'watcher'] as const)('atomic replacement through %s keeps attachment provenance and save identity until Use disk', async ingress => {
  const root = await mkdtemp(path.join(tmpdir(), 'ob-pane-replaced-'))
  const file = path.join(root, 'one.ts')
  await writeFile(file, 'OLD line\n')
  const files = createLocalWorkspaceFiles(root), before = await files.readFile('one.ts')
  const observation = ingress === 'watcher' ? createWorkspaceObservation(files, { intervalMs: 100 }) : undefined
  const editor = await fixture(undefined, undefined, before, files, false, undefined, false, { observation })
  try {
    const tab = editor.tabs.entries.get('one.ts')!
    await writeFile(path.join(root, 'replacement.tmp'), 'NEW line\n')
    await rename(path.join(root, 'replacement.tmp'), file)
    const after = await files.readFile('one.ts')
    expect(before.mutationBasis).not.toEqual(after.mutationBasis)
    if (ingress === 'prop') await editor.change(after)
    for (let i = 0; i < 100 && !tab.buffer.snapshot().conflict; i++) await editor.frame()
    expect(tab.buffer.snapshot()).toMatchObject({ text: before.text, dirty: false, mutationBasis: before.mutationBasis, conflict: { text: after.text } })
    await editor.press('v', 'a')
    expect(editor.selections.at(-1)).toMatchObject({ text: 'OLD line', revision: before.revision })

    expect(await editor.press('o')).toContain('Press O again')
    expect(tab.buffer.snapshot().mutationBasis).toEqual(before.mutationBasis)
    await editor.press('o') // Pure reload, not an overwrite or a recovery discard.
    expect(tab.buffer.snapshot()).toMatchObject({ text: after.text, dirty: false, mutationBasis: after.mutationBasis })
    expect(tab.buffer.snapshot().conflict).toBeUndefined()
    await editor.press('v', 'a')
    expect(editor.selections.at(-1)).toMatchObject({ text: 'NEW line', revision: after.revision })
    expect(editor.saves).toEqual([])
    expect(editor.recovery).toEqual([])
    expect(editor.cleared).toEqual([])
    expect((await files.readFile('one.ts')).mutationBasis).toEqual(after.mutationBasis)
  } finally { await editor.close(); observation?.dispose(); await rm(root, { recursive: true, force: true }) }
})

nativeTest('restored tabs retain independent wrap and scroll and new tabs take the current profile default', async () => {
  const previous = process.env.OPENBUFF_CONFIG_DIR
  const profile = await mkdtemp(path.join(tmpdir(), 'ob-wrap-'))
  process.env.OPENBUFF_CONFIG_DIR = profile
  try {
    await writeFile(path.join(profile, 'settings.json'), JSON.stringify({ editorWrap: true }))
    const initial = snapshot('one.ts', `first\n${'a'.repeat(100)}END\nlast`)
    const tabs = new EditorTabs(), restored = tabs.open(initial).tab!
    restored.scroll = 1; restored.wrap = false
    const editor = await fixture(undefined, undefined, initial, undefined, false, undefined, false, { width: 40, height: 12, tabs })
    try {
      expect(restored.scroll).toBe(1)
      expect(await editor.frame()).not.toContain('first')
      expect(await editor.frame()).not.toContain('END')
      const other = await editor.change(snapshot('two.ts', initial.text))
      expect(other).toContain('END')
      expect(tabs.entries.get('two.ts')?.wrap).toBe(true)
      expect(await editor.press('nextTab')).not.toContain('END')
      expect(await editor.press('w')).toContain('END')
      expect(restored.wrap).toBe(true)
      await editor.press('nextTab'); await editor.press('w')
      expect(tabs.entries.get('two.ts')?.wrap).toBe(false)
      expect(await editor.press('nextTab')).toContain('END')
      expect(restored.scroll).toBe(1)
    } finally { await editor.close() }
  } finally {
    if (previous === undefined) delete process.env.OPENBUFF_CONFIG_DIR
    else process.env.OPENBUFF_CONFIG_DIR = previous
    await rm(profile, { recursive: true, force: true })
  }
})

nativeTest('wrapped keyboard and page movement traverse a tall line and attach its original source coordinates', async () => {
  const rows = Array.from({ length: 22 }, (_, i) => `row${String(i).padStart(2, '0')}`.padEnd(33, 'x'))
  const tall = rows.join('')
  const editor = await fixture(undefined, undefined, snapshot('one.ts', `${tall}\nnext`), undefined, false, undefined, false, { width: 40, height: 10 })
  try {
    const tab = editor.tabs.entries.get('one.ts')!
    if (!tab.wrap) await editor.press('w')
    const initial = await editor.frame()
    const height = initial.split('\n').filter(line => line.includes('row')).length
    expect(height).toBeGreaterThan(1)
    expect(initial).not.toContain('row21')
    const page = await editor.press('\x1b[6~')
    expect(page).toContain(rows[height]!)
    expect(page).not.toContain(rows[height - 1]!)
    expect(tab.scroll).toBe(0)
    expect(await editor.press('\x1b[5~')).toContain('row00')
    await editor.press(...Array(21).fill('down'))
    expect(await editor.frame()).toContain('row21')
    expect(await editor.frame()).not.toContain('row20')
    await editor.press('v', 'a')
    expect(editor.selections.at(-1)).toMatchObject({ startLine: 1, endLine: 1, text: tall })
    await editor.press('down', 'a')
    expect(tab.scroll).toBe(1)
    expect(editor.selections.at(-1)).toMatchObject({ startLine: 1, endLine: 2, text: `${tall}\nnext` })
    expect(await editor.press('\x1b[A')).toContain('row21')
    await editor.press('esc'); await editor.press('/'); await editor.press('row14')
    expect(await editor.press('enter')).toContain('row14')
    expect(tab.buffer.snapshot().selections[0]?.anchor).toBe(tall.indexOf('row14'))
  } finally { await editor.close() }
})

nativeTest('same-tab refresh retains range, bookmark and logical scroll, then clamps them after truncation', async () => {
  const editor = await fixture()
  try {
    const tab = editor.tabs.entries.get('one.ts')!
    await editor.press('down', 'k', 'v', 'down')
    expect(tab.scroll).toBe(1)
    await editor.change(snapshot('one.ts', `inserted\n${source}`))
    expect(tab.scroll).toBe(2)
    await editor.press('a')
    expect(editor.selections.at(-1)).toMatchObject({ startLine: 3, endLine: 4, text: 'beta = 2\ngamma = 3' })
    await editor.press('esc'); await editor.press('j')
    expect(tab.scroll).toBe(2)
    await editor.press('v', 'down')
    expect(await editor.change(snapshot('one.ts', 'short'))).toContain('Selecting lines 1–1')
    expect(tab.scroll).toBe(0)
    await editor.press('a')
    expect(editor.selections.at(-1)).toMatchObject({ startLine: 1, endLine: 1, text: 'short' })
  } finally { await editor.close() }
})

nativeTest('one follow-up observes busy reads and saves, with no callbacks surviving loss of focus', async () => {
  const reads: { resolve(value: WorkspaceFileSnapshot): void; signal?: AbortSignal }[] = []
  const files: WorkspaceFilesPort = {
    listDirectory: async () => ({ path: '', entries: [], truncated: false }),
    readFile: (_, signal) => new Promise(resolve => reads.push({ resolve, signal })),
  }
  let notify!: () => void, finishSave!: () => void, stops = 0
  const observation: WorkspaceObservation = {
    subscribe: (_, listener) => { notify = listener; return () => { stops++ } }, dispose: () => {},
  }
  const services: EditorServices = { persistence: {
    save: input => new Promise(resolve => { finishSave = () => resolve({ status: 'saved', revision: hash(input.text), receiptId: 'saved' }) }),
    readRecovery: async () => undefined, writeRecovery: async () => {}, clearRecovery: async () => {},
  } }
  const editor = await fixture(undefined, 2, undefined, files, false, undefined, services, { observation })
  try {
    const tab = editor.tabs.entries.get('one.ts')!
    expect(reads).toHaveLength(1)
    await editor.press('e')
    notify(); notify()
    await React.act(async () => reads[0]!.resolve(snapshot('one.ts', 'superseded')))
    expect(reads).toHaveLength(2)
    await React.act(async () => reads[1]!.resolve(snapshot('one.ts', `prefix\n${source}`)))
    expect(tab.scroll).toBe(2)
    await editor.press('X')
    const saved = `prefix\n${source.replace('beta', 'Xbeta')}`
    expect(tab.buffer.snapshot().text).toBe(saved)
    await editor.press('save'); notify(); notify()
    expect(reads).toHaveLength(2)
    await React.act(async () => finishSave())
    expect(reads).toHaveLength(3)
    await editor.press('Z')
    await React.act(async () => reads[2]!.resolve(snapshot('one.ts', 'changed during save')))
    expect(tab.buffer.snapshot()).toMatchObject({ baseText: saved, dirty: true, conflict: { text: 'changed during save' } })
    notify(); notify()
    await editor.active(false)
    expect(reads[3]!.signal?.aborted).toBe(true)
    expect(stops).toBe(1)
    await React.act(async () => { reads[3]!.resolve(snapshot('one.ts', 'late')); notify() })
    expect(reads).toHaveLength(4)
    expect(tab.buffer.snapshot().conflict?.text).toBe('changed during save')
    await editor.active(true)
    expect(reads).toHaveLength(5)
  } finally { await editor.close() }
  expect(reads[4]!.signal?.aborted).toBe(true)
  expect(stops).toBe(2)
})

nativeTest('attachments follow local edits, undo, explicit rebase and in-place reload, not the latest disk observation', async () => {
  const original = snapshot('one.ts', 'start\n')
  const disk = { ...snapshot('one.ts', 'Xstart\n'), revision: 'host:capture-2' }
  const editor = await fixture(undefined, undefined, original)
  try {
    const buffer = editor.tabs.entries.get('one.ts')!.buffer
    const attach = async (text: string, revision: string) => {
      await editor.press('v', 'a')
      expect(editor.selections.at(-1)).toMatchObject({ text, revision })
    }
    await editor.press('e'); await editor.press('X'); await editor.press('Y'); await editor.press('esc')
    await editor.change(disk)
    await attach('XYstart', `buffer:${buffer.currentVersion}`)
    await editor.press('undo', 'undo')
    await attach('start', original.revision)
    await editor.press('redo', 'redo'); await editor.press('i'); await editor.press('m', 'm')
    expect(buffer.snapshot()).toMatchObject({ text: 'XYstart\n', baseText: disk.text, dirty: true })
    await attach('XYstart', `buffer:${buffer.currentVersion}`)
    await editor.press('undo')
    await attach('Xstart', disk.revision)
    const newer = { ...snapshot('one.ts', 'later\n'), revision: 'host:capture-3' }
    await editor.change(newer)
    await attach('later', newer.revision)
    expect(editor.saves).toEqual([])
  } finally { useOutputReaderStore.getState().close(); await editor.close() }
})

nativeTest('conflicted editing keeps ordinary i keystrokes in the local draft', async () => {
  const editor = await fixture()
  try {
    await editor.press('e')
    await editor.press('X')
    await editor.press('esc')
    await editor.change(snapshot('one.ts', 'external disk revision'))
    expect(await editor.frame()).toContain('Disk changed')
    await editor.press('e')
    await editor.press('i')
    await editor.press('save')
    expect(editor.saves[0]?.text).toBe(`Xi${source}`)
  } finally { await editor.close() }
})

nativeTest('dirty buffers survive an oversized disk revision and undo clears the obsolete recovery draft', async () => {
  const editor = await fixture()
  try {
    await editor.press('e')
    await editor.press('Z')
    await editor.press('esc')
    await editor.change({ ...snapshot('one.ts', 'huge disk prefix'), truncated: true, byteLength: 999_999 })
    expect(await editor.frame()).toContain('Zalpha')
    expect(await editor.frame()).toContain('local draft and undo retained')
    expect(editor.cleared).toEqual([])
    await editor.press('undo')
    expect(await editor.frame()).toContain('alpha = 1')
    expect(await editor.frame()).not.toContain('Zalpha')
    expect(editor.cleared).toEqual(['one.ts'])
    expect(editor.saves).toEqual([])
  } finally { await editor.close() }
})

nativeTest('dirty tabs survive opening another file, captured range is source text, and hidden editing cannot mutate', async () => {
  const editor = await fixture()
  try {
    await editor.press('v', 'down', 'a')
    expect(editor.selections).toMatchObject([{ path: 'one.ts', startLine: 1, endLine: 2, text: 'alpha = 1\nbeta = 2' }])
    await editor.press('esc')
    await editor.press('e')
    await editor.press('Z')
    await editor.press('esc')
    await editor.change(snapshot('two.ts', 'second tab'))
    expect(await editor.frame()).toContain('one.ts*')
    await editor.active(false)
    await editor.press('e', 'Q', 'save')
    expect(editor.saves).toHaveLength(0)
    await editor.active(true)
    await editor.change(snapshot('one.ts'))
    expect(await editor.frame()).toContain('Modified')
    expect(await editor.frame()).toContain('Zalpha')
    expect(editor.leave()).toBe(0)
  } finally { await editor.close() }
})

nativeTest('previews replace without losing pinned or edited tabs; Enter pins', async () => {
  const editor = await fixture(undefined, undefined, undefined, undefined, true)
  try {
    expect(await editor.frame()).toContain('one.ts [preview]')
    const replaced = await editor.change(snapshot('two.ts', 'second tab'), true)
    expect(replaced).toContain('two.ts [preview]')
    expect(replaced).not.toContain('one.ts')
    expect(await editor.press('enter')).not.toContain('[preview]')
    await editor.change(snapshot('three.ts'), true)
    await editor.press('e')
    await editor.press('X')
    await editor.press('esc')
    await editor.change(snapshot('four.ts'), true)
    expect(await editor.frame()).toContain('two.ts')
    expect(await editor.frame()).toContain('three.ts*')
    expect(await editor.frame()).toContain('four.ts [preview]')
    await editor.press('back')
    expect(await editor.frame()).toContain('Xalpha')
    expect(editor.saves).toEqual([])
  } finally { await editor.close() }
})

nativeTest('an offered recovery draft pins its preview until explicitly closed', async () => {
  const editor = await fixture(undefined, undefined, undefined, undefined, true, { path: 'one.ts', baseHash: hash(source), baseText: source, text: `RECOVERED ${source}`, version: 1 })
  try {
    expect(await editor.frame()).toContain('Recovered draft available')
    expect(await editor.frame()).not.toContain('[preview]')
    await editor.change(snapshot('two.ts'), true)
    expect(await editor.frame()).toContain('one.ts')
    await editor.press('back')
    await editor.press('u')
    expect(await editor.frame()).toContain('RECOVERED alpha')
    expect(editor.saves).toEqual([])
  } finally { await editor.close() }
})

nativeTest('Back/Forward reopens replaced previews at their source position and a new open truncates forward history', async () => {
  const reads: string[] = []
  const files: WorkspaceFilesPort = { listDirectory: async () => ({ path: '', entries: [], truncated: false }), readFile: async path => { reads.push(path); return snapshot(path) } }
  const editor = await fixture(undefined, undefined, undefined, files, true)
  try {
    await editor.press('down', 'down')
    await editor.change(snapshot('two.ts', 'second tab'), true)
    const back = await editor.press('back')
    expect(back).toContain('Read-only · one.ts')
    expect(back).toContain('3    gamma = 3')
    expect(reads).toEqual(['one.ts'])
    expect(await editor.press('forward')).toContain('Read-only · two.ts')
    expect(reads).toEqual(['one.ts', 'two.ts'])
    await editor.press('back')
    await editor.change(snapshot('three.ts', 'new branch'), true)
    expect(await editor.press('forward')).toContain('Read-only · three.ts')
    expect(reads).toEqual(['one.ts', 'two.ts', 'one.ts'])
    expect(editor.saves).toEqual([])
  } finally { await editor.close() }
})

nativeTest('completion results preview exact edits and apply only to the requested buffer version', async () => {
  const editor = await fixture({ request: async input => ({ version: input.version, result: input.action === 'completion' ? [{ label: 'omega', textEdit: { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: 'omega' } }] : [] }), dispose: async () => {} })
  try {
    expect(await editor.press('c')).toContain('omega')
    expect(await editor.press('enter')).toContain('Completion: omega preview')
    expect(editor.saves).toEqual([])
    expect(await editor.press('y')).toContain('omega = 1')
    expect(editor.saves).toEqual([])
    await editor.press('undo')
    expect(await editor.frame()).toContain('alpha = 1')
  } finally { await editor.close() }
})

nativeTest('diagnostics jump to exact source and rename stages a version-bound buffer preview', async () => {
  const editor = await fixture({ request: async input => ({ version: input.version, result: input.action === 'diagnostics' ? { items: [{ message: 'use another name', severity: 2, range: { start: { line: 2, character: 0 }, end: { line: 2, character: 5 } } }] } : input.action === 'rename' ? { documents: [{ uri: pathToFileURL(path.join(fixtureRoot, 'one.ts')).href, version: input.version, edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, newText: input.newName }] }] } : [] }), dispose: async () => {} })
  try {
    expect(await editor.press('l')).toContain('use another name')
    expect(await editor.press('enter')).toContain('3    gamma = 3')
    await editor.press('z')
    await editor.press('renamed')
    expect(await editor.press('enter')).toContain('Rename preview')
    expect(await editor.press('y')).toContain('Language edits applied')
    await editor.press('back')
    expect(editor.saves).toEqual([])
  } finally { await editor.close() }
})

nativeTest('Files publishes exact LSP diagnostics and lands guarded jumps without a disk fallback', async () => {
  const problems = new WorkspaceProblems(fixtureRoot)
  const requests: Parameters<EditorLanguagePort['request']>[0][] = []
  let pending = false, reads = 0
  const language: EditorLanguagePort = { request: async input => {
    requests.push(input)
    return { version: input.version, result: input.action !== 'diagnostics' ? null : pending ? { items: [], pending: true } : { items: [
      { message: 'versioned problem', severity: 2, source: 'fixture', range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } } },
    ] } }
  }, dispose: async () => {} }
  const files: WorkspaceFilesPort = {
    listDirectory: async () => ({ path: '', entries: [{ path: 'one.ts', name: 'one.ts', kind: 'file' }], truncated: false }),
    readFile: async name => { reads++; return snapshot(name) },
  }
  const editor = await fixture(language, undefined, undefined, files, false, undefined, false, { browser: true, problems, width: 120,
    observation: { subscribe: () => () => {}, dispose: () => {} } })
  const latest = () => problems.getSnapshot().batches[0]!
  const exactLocation = () => { const batch = latest(); return problems.editorLocation(batch, batch.diagnostics[0]!)! }
  try {
    await editor.press('enter')
    expect(problems.getSnapshot().batches).toEqual([])
    expect(requests).toEqual([])
    expect(await editor.press('l')).toContain('versioned problem')
    expect(latest()).toMatchObject({ freshness: 'live', diagnostics: [{ path: 'one.ts', line: 2, producer: 'fixture' }] })
    const readsBeforeJump = reads
    expect(await editor.openProblem(exactLocation())).toContain('Diagnostic location opened')
    expect(reads).toBe(readsBeforeJump)
    await editor.press('h')
    expect(requests.at(-1)).toMatchObject({ action: 'hover', line: 1, character: 0 })

    const preempted = exactLocation()
    pending = true
    expect(await editor.press('l')).toContain('Diagnostics pending')
    expect(latest().freshness).toBe('stale')
    expect(problems.canOpenEditor(preempted)).toBe(false)
    expect(await editor.openProblem(preempted)).toContain('Editor problem is no longer available')
    expect(reads).toBe(readsBeforeJump)

    pending = false
    await editor.press('l')
    const beforeEdit = exactLocation()
    await editor.press('esc')
    await editor.press('e')
    await editor.press('x')
    expect(latest().freshness).toBe('stale')
    expect(problems.canOpenEditor(beforeEdit)).toBe(false)
    expect(await editor.openProblem(beforeEdit)).toContain('Editor problem is no longer available')
    expect(reads).toBe(readsBeforeJump)
  } finally { await editor.close() }
})

nativeTest('opening a project text search hit targets its editable line for language work and typing', async () => {
  const calls: unknown[] = []
  const language: EditorLanguagePort = { request: async input => { calls.push(input); return { version: input.version, result: 'hover' } }, dispose: async () => {} }
  const files: WorkspaceFilesPort = { listDirectory: async () => ({ path: '', entries: [{ path: 'one.ts', name: 'one.ts', kind: 'file' }], truncated: false }), readFile: async path => snapshot(path) }
  const editor = await fixture(language, undefined, undefined, files, false, undefined, false, { browser: true })
  try {
    await editor.press('f6')
    expect(await editor.click('Search project')).toContain('Search for literal text')
    await editor.press('gamma')
    await editor.waitForText('one.ts:3: gamma = 3')
    await editor.press('enter')
    await editor.waitForText('3    gamma = 3')
    await editor.press('h')
    expect(calls).toMatchObject([{ path: 'one.ts', action: 'hover', line: 2, character: 0 }])
    await editor.press('e'); await editor.press('X'); await editor.press('save')
    expect(editor.saves.at(-1)?.text).toBe(source.replace('gamma', 'Xgamma'))
  } finally { await editor.close() }
})

nativeTest('same-file find keeps the exact match selection when typing after the jump', async () => {
  const editor = await fixture()
  try {
    await editor.press('/'); await editor.press('eta'); await editor.press('enter')
    await editor.press('e'); await editor.press('X')
    expect(editor.tabs.entries.get('one.ts')!.buffer.snapshot().text).toBe(source.replace('eta', 'X'))
  } finally { await editor.close() }
})

nativeTest('same-file line jumps and ranged-window history restore exact source positions', async () => {
  const editor = await fixture()
  try {
    const buffer = editor.tabs.entries.get('one.ts')!.buffer
    await editor.press('g')
    await editor.press('3')
    expect(await editor.press('enter')).toContain('3    gamma = 3')
    await editor.press('e'); await editor.press('X'); await editor.press('esc')
    expect(buffer.snapshot().text).toBe(source.replace('gamma', 'Xgamma'))
    expect(await editor.press('back')).toContain('1    alpha = 1')
    expect(buffer.snapshot().selections).toEqual([{ anchor: 0, head: 0 }])
    expect(await editor.press('forward')).toContain('3    Xgamma = 3')
    expect(buffer.snapshot().selections).toEqual([{ anchor: source.indexOf('gamma'), head: source.indexOf('gamma') }])
  } finally { await editor.close() }
  const text = 'first\nsecond\nthird\nfourth\n'
  const disk = { ...snapshot('large.ts', text), truncated: true, fileVersion: 'range-v1', byteLength: 900_000 }
  let unavailable = false
  const files: WorkspaceFilesPort = {
    listDirectory: async () => ({ path: '', entries: [], truncated: false }), readFile: async path => path === 'large.ts' ? disk : snapshot(path),
    readRange: async (path, options) => {
      if (unavailable) throw new Error('range unavailable')
      return { path, text, kind: 'text', byteLength: 900_000, offset: options.offset, nextOffset: Buffer.byteLength(text), version: 'range-v1', truncated: true }
    },
  }
  const ranged = await fixture(undefined, 3, disk, files, true)
  try {
    expect(await ranged.frame()).toContain('3    third')
    await ranged.change(snapshot('other.ts', 'current document'), true)
    unavailable = true
    expect(await ranged.press('back')).toContain('range unavailable')
    expect(await ranged.frame()).toContain('Read-only · other.ts')
    unavailable = false
    const restored = await ranged.press('back')
    expect(restored).toContain('Read-only · large.ts')
    expect(restored).toContain('3    third')
    expect(ranged.saves).toEqual([])
  } finally { await ranged.close() }
})

nativeTest('failed and superseded history reads cannot retarget the editor or advance its history', async () => {
  let reject = true
  let resolve!: (value: WorkspaceFileSnapshot) => void
  let signal: AbortSignal | undefined
  const files: WorkspaceFilesPort = { listDirectory: async () => ({ path: '', entries: [], truncated: false }), readFile: async (path, abort) => {
    if (reject) throw new Error('file deleted')
    signal = abort
    return new Promise<WorkspaceFileSnapshot>(yes => { resolve = yes })
  } }
  const editor = await fixture(undefined, undefined, undefined, files, true)
  try {
    await editor.change(snapshot('two.ts', 'current'), true)
    expect(await editor.press('back')).toContain('Cannot reopen one.ts: file deleted')
    expect(await editor.frame()).toContain('Read-only · two.ts')
    reject = false
    await editor.press('back')
    await editor.change(snapshot('three.ts', 'newest'), true)
    expect(signal?.aborted).toBe(true)
    await React.act(async () => resolve(snapshot('one.ts', 'STALE HISTORY')))
    expect(await editor.frame()).toContain('Read-only · three.ts')
    expect(await editor.frame()).not.toContain('STALE HISTORY')
  } finally { await editor.close() }
})

nativeTest('Alt arrows keep word movement in edit mode; closing the final clean tab really closes it', async () => {
  const editor = await fixture()
  try {
    await editor.change(snapshot('two.ts', 'second word'))
    await editor.press('e')
    await editor.press('\x1b[F', 'back')
    await editor.press('X')
    await editor.press('save')
    expect(editor.saves[0]?.path).toBe('two.ts')
    expect(editor.saves[0]?.text).toBe('second Xword')
    await editor.press('esc', '\x17')
    expect(await editor.frame()).toContain('Read-only · one.ts')
    expect(await editor.press('\x17')).toContain('No open files')
    expect(editor.leave()).toBe(1)
    expect(await editor.press('back')).toContain('Read-only · two.ts')
    expect(await editor.frame()).toContain('second Xword')
  } finally { await editor.close() }
})
