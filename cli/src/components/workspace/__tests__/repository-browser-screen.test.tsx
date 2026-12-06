import { expect, test } from 'bun:test'
import React from 'react'

import { initializeThemeStore } from '../../../hooks/use-theme'
import type { OutputDocument } from '../../../utils/output-document'
import type { WorkspaceDirectory, WorkspaceFileSnapshot, WorkspaceFilesPort } from '../../../workspace/workspace-files'
import type { WorkspaceChangesSnapshot, WorkspaceDiffSnapshot, WorkspaceGitPort } from '../../../workspace/workspace-git'
import { RepositoryBrowserScreen, type RepositoryBrowserScreenProps, type WorkspaceSourceSelection } from '../repository-browser-screen'

initializeThemeStore()
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const snapshot = (path: string, text = `source ${path}`): WorkspaceFileSnapshot =>
  ({ path, kind: 'text', text, byteLength: text.length, truncated: false, revision: 'fixture-v1' })
const directory = (path = ''): WorkspaceDirectory => ({ path, truncated: false, entries: path ? [
  { name: 'nested.ts', path: `${path}/nested.ts`, kind: 'file' },
] : [
  { name: 'z.ts', path: 'z.ts', kind: 'file' },
  { name: 'src', path: 'src', kind: 'directory' },
  { name: 'a.ts', path: 'a.ts', kind: 'file' },
] })
const change = (path: string) => ({ id: `unstaged:${path}`, path, group: 'unstaged' as const, status: 'M' })

async function render(overrides: Partial<RepositoryBrowserScreenProps> = {}, width = 72, height = 20) {
  const { testRender } = await import('@opentui/react/test-utils')
  const actions: string[] = []
  const reads: string[] = []
  const lists: string[] = []
  const documents: OutputDocument[] = []
  const selections: WorkspaceSourceSelection[] = []
  const files: WorkspaceFilesPort = {
    listDirectory: async (path) => { lists.push(path); return directory(path) },
    readFile: async (path) => { reads.push(path); return snapshot(path) },
  }
  let props: RepositoryBrowserScreenProps = { root: '/fixture', mode: 'files', files,
    observation: { subscribe: () => () => {}, dispose: () => {} },
    onClose: () => actions.push('chat'), onModeChange: (mode) => actions.push(mode),
    onInspect: (document) => documents.push(document), onAttachSelection: (selection) => selections.push(selection), ...overrides }
  let updateProps!: (props: RepositoryBrowserScreenProps) => void
  function Harness() {
    const [value, setValue] = React.useState(props)
    updateProps = setValue
    return <RepositoryBrowserScreen {...value} />
  }
  let setup!: Awaited<ReturnType<typeof testRender>>
  await React.act(async () => { setup = await testRender(<Harness />, { width, height }) })
  const frame = async () => {
    await React.act(async () => { await Promise.resolve() })
    await setup.renderOnce()
    return setup.captureCharFrame()
  }
  await frame()
  const press = async (...keys: string[]) => {
    await React.act(async () => {
      for (const key of keys) {
        if (key === 'enter') setup.mockInput.pressEnter()
        else setup.mockInput.pressKey(({ down: '\x1b[B', up: '\x1b[A', escape: '\x1b', tab: '\t', backspace: '\x7f', pagedown: '\x1b[6~', pageup: '\x1b[5~' } as Record<string, string>)[key] ?? key)
      }
      // The terminal parser waits briefly to distinguish bare Escape from CSI.
      if (keys.includes('escape')) await new Promise((resolve) => setTimeout(resolve, 40))
    })
    return frame()
  }
  return { ...setup, actions, reads, lists, documents, selections, frame, press,
    click: async (text: string) => {
      const lines = (await frame()).split('\n'), y = lines.findIndex(line => line.includes(text))
      expect(y).toBeGreaterThanOrEqual(0)
      await React.act(async () => setup.mockMouse.click(lines[y]!.indexOf(text), y))
      return frame()
    },
    update: async (next: Partial<RepositoryBrowserScreenProps>) => {
      props = { ...props, ...next }
      await React.act(async () => updateProps(props))
      return frame()
    },
    close: () => React.act(async () => setup.renderer.destroy()),
  }
}

renderTest('Files lazily sorts directories first, navigates parent, and batches arrows with Enter', async () => {
  const screen = await render()
  try {
    const initial = await screen.frame()
    expect(initial.indexOf('src/')).toBeLessThan(initial.indexOf('a.ts'))
    expect(screen.lists).toEqual([''])
    await screen.press('enter')
    expect(screen.lists).toEqual(['', 'src'])
    expect(await screen.frame()).toContain('nested.ts')
    await screen.press('backspace')
    expect(screen.lists).toEqual(['', 'src', ''])
    expect(await screen.press('down', 'down', 'enter')).toContain('source z.ts')
    expect(screen.reads).toEqual(['z.ts'])
    expect(screen.actions).toEqual([])
    expect(await screen.press('escape')).toContain('src/')
    await screen.press('escape')
    expect(screen.actions).toEqual(['chat'])
  } finally { await screen.close() }
})

renderTest('narrow directory navigation retains dirty editor tabs until an explicit save', async () => {
  const saves: { path: string; text: string }[] = []
  const dirty: [string, boolean][] = []
  const screen = await render({
    editorServices: { persistence: {
      save: async input => { saves.push(input); return { status: 'saved', revision: 'saved-hash', receiptId: 'test' } },
      writeRecovery: async () => {}, readRecovery: async () => undefined, clearRecovery: async () => {},
    } },
    onEditorDirtyChange: (path, value) => dirty.push([path, value]),
  })
  try {
    await screen.press('down', 'enter')
    await screen.press('e')
    await screen.press('X')
    await screen.press('escape')
    expect(await screen.frame()).toContain('a.ts*')
    await screen.press('escape')
    await screen.press('up', 'enter')
    expect(await screen.frame()).toContain('nested.ts')
    await screen.press('enter')
    expect(await screen.frame()).toContain('a.ts*')
    await screen.press('\x09') // Leave editor for the directory rail.
    await screen.press('backspace')
    await screen.press('down', 'enter')
    expect(await screen.frame()).toContain('Xsource a.ts')
    await screen.press('\x13')
    expect(saves).toMatchObject([{ path: 'a.ts', text: 'Xsource a.ts' }])
    expect(dirty).toContainEqual(['a.ts', true])
    expect(dirty.at(-1)).toEqual(['a.ts', false])
  } finally { await screen.close() }
})

renderTest('mouse file opens use a replaceable preview and Enter retains the selected file', async () => {
  const screen = await render({ editorServices: { persistence: {
    save: async () => { throw new Error('Navigation must not save') },
    writeRecovery: async () => {}, readRecovery: async () => undefined, clearRecovery: async () => {},
  } } }, 120, 30)
  try {
    expect(await screen.click('a.ts')).toContain('a.ts [preview]')
    const replaced = await screen.click('z.ts')
    expect(replaced).toContain('z.ts [preview]')
    expect(replaced).not.toContain('a.ts [preview]')
    expect(await screen.press('enter')).not.toContain('[preview]')
    await screen.click('a.ts')
    const tabRow = (await screen.frame()).split('\n').find(line => line.includes('← →'))
    expect(tabRow).toContain('z.ts a.ts [preview]')
    expect([...new Set(screen.reads)]).toEqual(['a.ts', 'z.ts'])
    expect(screen.actions).toEqual([])
  } finally { await screen.close() }
})

renderTest('wide layout retains the captured source while list selection changes and Tab scrolls reader', async () => {
  const text = Array.from({ length: 70 }, (_, i) => `retained line ${i + 1}`).join('\n')
  const files: WorkspaceFilesPort = { listDirectory: async () => directory(), readFile: async (path) => snapshot(path, text) }
  const screen = await render({ files }, 120, 30)
  try {
    const opened = await screen.press('down', 'enter')
    expect(opened).toContain('Files · 3 entries')
    expect(opened).toContain('1 retained line 1')
    expect(opened).toContain('Captured locally')
    const scrolled = await screen.press('pagedown')
    expect(scrolled).toContain('21 retained line 21')
    const changed = await screen.press('tab', 'down')
    expect(changed).toContain('retained line 21')
    expect(changed).toContain('Read-only · a.ts')
    await screen.press('i')
    expect(screen.documents[0]?.text).toBe(text)
    expect(screen.documents[0]?.provenance).toMatchObject({ source: 'capture', freshness: 'captured', version: 'fixture-v1' })
  } finally { await screen.close() }
})

renderTest('Files selects an exact bounded source range for the existing composer without sending', async () => {
  const source = 'const first = 1\nconst second = 2\nconst third = 3\nconst fourth = 4'
  const files: WorkspaceFilesPort = { listDirectory: async () => directory(), readFile: async (path) => snapshot(path, source) }
  const screen = await render({ files }, 112, 28)
  try {
    await screen.press('down', 'enter')
    expect(await screen.press('v', 'down', 'down')).toContain('Selecting lines 1–3')
    const selected = await screen.press('a')
    expect(selected).toContain('Selecting lines 1–3')
    expect(screen.selections).toHaveLength(1)
    expect(screen.selections[0]).toEqual({
      root: '/fixture', path: 'a.ts', kind: 'files', startLine: 1, endLine: 3,
      revision: 'fixture-v1', truncated: false, text: 'const first = 1\nconst second = 2\nconst third = 3',
    })
    expect(screen.actions).toEqual([])
  } finally { await screen.close() }
})

renderTest('Escape cancels a source selection before closing the reader or workspace', async () => {
  const source = 'alpha\nbeta\ngamma'
  const files: WorkspaceFilesPort = { listDirectory: async () => directory(), readFile: async (path) => snapshot(path, source) }
  const screen = await render({ files }, 112, 28)
  try {
    await screen.press('down', 'enter')
    expect(await screen.press('v', 'down')).toContain('Selecting lines 1–2')
    const canceled = await screen.press('escape')
    expect(canceled).not.toContain('Selecting lines')
    expect(canceled).toContain('Read-only · a.ts')
    expect(screen.actions).toEqual([])
    expect(await screen.press('escape')).toContain('Files · 3 entries')
    expect(screen.actions).toEqual([])
    expect(screen.selections).toEqual([])
  } finally { await screen.close() }
})

renderTest('late detail results cannot replace a newer selected capture, including ignored aborts', async () => {
  const slow = deferred<WorkspaceFileSnapshot>()
  let signal: AbortSignal | undefined
  const files: WorkspaceFilesPort = {
    listDirectory: async () => directory(),
    readFile: (path, abort) => { if (path === 'a.ts') { signal = abort; return slow.promise }; return Promise.resolve(snapshot(path, 'newest capture')) },
  }
  const screen = await render({ files }, 110, 26)
  try {
    expect(await screen.press('down', 'enter')).toContain('Loading a.ts')
    await screen.press('tab', 'down', 'enter')
    expect(signal?.aborted).toBe(true)
    await React.act(async () => slow.resolve(snapshot('a.ts', 'STALE DATA')))
    const frame = await screen.frame()
    expect(frame).toContain('newest capture')
    expect(frame).not.toContain('STALE DATA')
  } finally { await screen.close() }
})

renderTest('root and mode switches isolate requests and ignore old root/status completions', async () => {
  const old = deferred<WorkspaceDirectory>()
  const status = deferred<WorkspaceChangesSnapshot>()
  let oldSignal: AbortSignal | undefined
  let statusSignal: AbortSignal | undefined
  const oldFiles: WorkspaceFilesPort = { listDirectory: (_, signal) => { oldSignal = signal; return old.promise }, readFile: async (path) => snapshot(path) }
  const newFiles: WorkspaceFilesPort = { listDirectory: async () => ({ path: '', entries: [{ name: 'fresh.ts', path: 'fresh.ts', kind: 'file' }], truncated: false }), readFile: async (path) => snapshot(path) }
  const git: WorkspaceGitPort = { status: (signal) => { statusSignal = signal; return status.promise }, diff: async () => ({ text: '', truncated: false }) }
  const screen = await render({ files: oldFiles })
  try {
    await screen.update({ root: '/new-root', files: newFiles })
    expect(oldSignal?.aborted).toBe(true)
    await React.act(async () => old.resolve(directory()))
    expect(await screen.frame()).not.toContain('z.ts')
    await screen.update({ mode: 'changes', git })
    await screen.update({ mode: 'files' })
    expect(statusSignal?.aborted).toBe(true)
    await React.act(async () => status.resolve({ entries: [change('ghost.ts')], observedAt: 1 }))
    const frame = await screen.frame()
    expect(frame).toContain('fresh.ts')
    expect(frame).not.toContain('ghost.ts')
  } finally { await screen.close() }
})

renderTest('Changes distinguishes groups, captures bounded diffs, and refresh preserves vanished identity', async () => {
  let entries = [change('a.ts'), { ...change('b.ts'), id: 'staged:b.ts', group: 'staged' as const }]
  const diffs: string[] = []
  const git: WorkspaceGitPort = {
    status: async () => ({ entries, observedAt: 1 }),
    diff: async (entry) => { diffs.push(entry.path); return { text: 'diff --git a/b.ts b/b.ts\n+captured diff', truncated: true, notice: 'Diff limited' } },
  }
  const screen = await render({ mode: 'changes', git }, 120, 30)
  try {
    const list = await screen.frame()
    expect(list).toContain('unstaged · M · a.ts')
    expect(list).toContain('staged · M · b.ts')
    expect(await screen.press('down', 'enter')).toContain('+captured diff')
    await screen.press('i')
    expect(screen.documents[0]?.availability).toBe('limited')
    expect(screen.documents[0]?.notice).toContain('Source incomplete; bounded preview')
    expect(screen.documents[0]?.provenance?.exact).toBe(false)
    entries = [change('a.ts')]
    await screen.press('tab', 'r')
    await screen.press('enter')
    expect(diffs).toEqual(['b.ts'])
    expect(await screen.frame()).toContain('Choose an available entry first')
  } finally { await screen.close() }
})

renderTest('refresh generations ignore an earlier status completion and show honest empty and error states', async () => {
  const first = deferred<WorkspaceChangesSnapshot>()
  let calls = 0
  let firstSignal: AbortSignal | undefined
  const git: WorkspaceGitPort = {
    status: (signal) => { calls++; if (calls === 1) { firstSignal = signal; return first.promise }; if (calls === 2) return Promise.resolve({ entries: [], observedAt: 1 }); return Promise.reject(new Error('git unavailable')) },
    diff: async (): Promise<WorkspaceDiffSnapshot> => ({ text: '', truncated: false }),
  }
  const screen = await render({ mode: 'changes', git })
  try {
    expect(await screen.press('r')).toContain('No local changes')
    expect(firstSignal?.aborted).toBe(true)
    await React.act(async () => first.resolve({ entries: [change('late.ts')], observedAt: 1 }))
    expect(await screen.frame()).not.toContain('late.ts')
    expect(await screen.press('r')).toContain('git unavailable')
    expect(await screen.frame()).toContain('Last-seen observation')
  } finally { await screen.close() }
})

renderTest('suspended screen ignores all keyboard navigation, inspection, refresh and close', async () => {
  const screen = await render()
  try {
    await screen.update({ suspended: true })
    await screen.press('down', 'enter', 'tab', 'up', 'pagedown', 'pageup', 'r', 'backspace', 'i', 'escape')
    expect(screen.reads).toEqual([])
    expect(screen.lists).toEqual([''])
    expect(screen.actions).toEqual([])
    expect(screen.documents).toEqual([])
    await screen.update({ suspended: false })
    expect(await screen.press('enter')).toContain('nested.ts')
  } finally { await screen.close() }
})

renderTest('binary and capped files expose honest notices and safe terminal cells without executing escapes', async () => {
  let binary = true
  const files: WorkspaceFilesPort = {
    listDirectory: async () => ({ path: '', truncated: true, entries: [{ name: '\x1b[31m界👩‍💻.bin\x00', path: 'file.bin', kind: 'file' }] }),
    readFile: async (path) => binary ? { ...snapshot(path, ''), kind: 'binary', byteLength: 4096 } : { ...snapshot(path, 'hello\x1b[31m red\x00\nsecond line'), truncated: true },
  }
  const screen = await render({ files }, 78, 22)
  try {
    expect(await screen.frame()).toContain('Directory listing capped')
    expect(await screen.frame()).toContain('界👩‍💻.bin')
    expect(await screen.press('enter')).toContain('Binary file · 4096 bytes')
    binary = false
    await screen.press('escape')
    const frame = await screen.press('enter')
    expect(frame).toContain('Source incomplete; bounded preview')
    expect(frame).toContain('hello red')
    expect(frame).not.toContain('\x1b')
    await screen.press('i')
    expect(screen.documents[0]?.availability).toBe('limited')
  } finally { await screen.close() }
})

renderTest('Files orders numbered names naturally and status notices remain unavailable until retry succeeds', async () => {
  const files: WorkspaceFilesPort = {
    listDirectory: async () => ({ path: '', truncated: false, entries: ['file10.ts', 'file2.ts'].map((name) => ({ name, path: name, kind: 'file' as const })) }),
    readFile: async (path) => snapshot(path),
  }
  let failed = true
  const git: WorkspaceGitPort = {
    status: async () => ({ entries: [], observedAt: 1, notice: failed ? 'Not a Git repository.' : undefined }),
    diff: async () => ({ text: '', truncated: false }),
  }
  const screen = await render({ files, git })
  try {
    const list = await screen.frame()
    expect(list.indexOf('file2.ts')).toBeLessThan(list.indexOf('file10.ts'))
    const unavailable = await screen.update({ mode: 'changes' })
    expect(unavailable).toContain('Changes unavailable')
    expect(unavailable).toContain('Not a Git repository')
    expect(unavailable).not.toContain('No local changes')
    expect(unavailable).toContain('Last-seen observation')
    failed = false
    expect(await screen.press('r')).toContain('No local changes')
    expect(await screen.frame()).toContain('Captured locally')
  } finally { await screen.close() }
})

renderTest('short wide terminals use narrow drill-in and unavailable ports never issue reads', async () => {
  const screen = await render({}, 110, 20)
  try {
    const frame = await screen.press('down', 'enter')
    expect(frame).toContain('source a.ts')
    expect(frame).not.toContain('Files · 3 entries')
    expect(await screen.press('escape')).toContain('Files · 3 entries')
    await screen.update({ unavailable: 'Project access unavailable' })
    expect(await screen.press('r', 'enter')).toContain('Project access unavailable')
    expect(screen.reads).toEqual(['a.ts'])
    expect(screen.lists).toEqual([''])
  } finally { await screen.close() }
})
