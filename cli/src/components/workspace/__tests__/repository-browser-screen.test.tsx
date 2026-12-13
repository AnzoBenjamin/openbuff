import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'

import { initializeThemeStore } from '../../../hooks/use-theme'
import type { OutputDocument } from '../../../utils/output-document'
import { createLocalWorkspaceFiles, type WorkspaceDirectory, type WorkspaceFileSnapshot, type WorkspaceFilesPort } from '../../../workspace/workspace-files'
import type { WorkspaceChangesSnapshot, WorkspaceDiffSnapshot, WorkspaceGitPort } from '../../../workspace/workspace-git'
import type { WorkspaceReviewNote, WorkspaceReviewPort } from '../../../workspace/workspace-review'
import type { WorkspaceGitIndexPort } from '../../../workspace/workspace-git-index'
import type { WorkspaceGitCommitPort } from '../../../workspace/workspace-git-commit'
import type { WorkspaceGitDiscardPort } from '../../../workspace/workspace-git-discard'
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
    onInspect: (document) => documents.push(document), onAttachSelection: (selection) => { selections.push(selection) }, ...overrides }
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
    await React.act(async () => { await setup.renderOnce() })
    return setup.captureCharFrame()
  }
  await frame()
  const press = async (...keys: string[]) => {
    await React.act(async () => {
      for (const key of keys) {
        if (key === 'enter') setup.mockInput.pressEnter()
        else setup.mockInput.pressKey(({ f6: '\x1b[17~', down: '\x1b[B', up: '\x1b[A', left: '\x1b[D', right: '\x1b[C', escape: '\x1b', tab: '\t', backspace: '\x7f', pagedown: '\x1b[6~', pageup: '\x1b[5~' } as Record<string, string>)[key] ?? key)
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

async function waitForFrame(screen: Awaited<ReturnType<typeof render>>, text: string) {
  for (let i = 0; i < 175; i++) {
    const frame = await screen.frame()
    if (frame.includes(text)) return frame
    await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 8)) })
  }
  const frame = await screen.frame()
  expect(frame).toContain(text)
  return frame
}

renderTest('Files expands folders inline, keeps siblings, and reuses already loaded folder pages', async () => {
  const screen = await render()
  try {
    const initial = await screen.frame()
    expect(initial.indexOf('src/')).toBeLessThan(initial.indexOf('a.ts'))
    expect(screen.lists).toEqual([''])
    const opened = await screen.press('enter')
    expect(opened).toContain('▾ src/')
    expect(opened).toContain('    nested.ts')
    expect(opened.indexOf('nested.ts')).toBeLessThan(opened.indexOf('a.ts'))
    expect(opened).toContain('z.ts')
    expect(await screen.press('down', 'left')).toContain('› ▾ src/')
    expect(await screen.press('backspace')).not.toContain('nested.ts')
    expect(await screen.click('src/')).toContain('nested.ts')
    expect(await screen.click('src/')).not.toContain('nested.ts')
    expect(await screen.press('right')).toContain('nested.ts')
    await screen.press('left')
    expect(screen.lists).toEqual(['', 'src'])
    expect(await screen.press('down', 'down', 'enter')).toContain('source z.ts')
    expect(screen.reads).toEqual(['z.ts'])
    expect(screen.actions).toEqual([])
    expect(await screen.press('escape')).toContain('src/')
    await screen.press('escape')
    expect(screen.actions).toEqual(['chat'])
  } finally { await screen.close() }
})

renderTest('Files exposes separate scope controls, retaining root PLAN.md and its capture', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openbuff-files-tree-'))
  try {
    await Promise.all([mkdir(join(root, '.agents')), mkdir(join(root, '.git'))])
    await Promise.all([
      writeFile(join(root, 'PLAN.md'), 'retained plan source'),
      writeFile(join(root, '.agents', 'session.md'), 'session source'),
      writeFile(join(root, '.git', 'config'), 'internal config'),
      writeFile(join(root, '.env'), 'mandatory deny fixture'),
      writeFile(join(root, '.gitignore'), 'generated.log\n'),
      writeFile(join(root, 'generated.log'), 'ignored source'),
    ])
    const screen = await render({ root, files: createLocalWorkspaceFiles(root), manageScope: true }, 120, 30)
    try {
      const initial = await waitForFrame(screen, '› PLAN.md')
      expect(initial).toContain('. Hidden: off')
      expect(initial).toContain('Ignored: off')
      expect(initial).not.toContain('.agents/')
      expect(initial).not.toContain('generated.log')
      await screen.press('enter')
      await waitForFrame(screen, 'retained plan source')
      expect(await screen.press('.')).toContain('. Hidden: off') // Reader, not list, owns input.
      await screen.press('tab', '.')
      const hidden = await waitForFrame(screen, '.agents/')
      expect(hidden).toContain('. Hidden: on')
      expect(hidden).toContain('Ignored: off')
      expect(hidden).toContain('› PLAN.md')
      expect(hidden).toContain('retained plan source')
      expect(hidden).not.toContain('generated.log')
      await screen.click('.agents/')
      expect(await waitForFrame(screen, 'session.md')).toContain('retained plan source')
      await screen.click('Ignored: off')
      const all = await waitForFrame(screen, 'session.md')
      expect(all).toContain('Ignored: on')
      expect(all).toContain('generated.log')
      expect(all).not.toContain('.git/')
      await screen.click('.env')
      await screen.press('enter')
      const refused = await waitForFrame(screen, 'Sensitive file reads are refused')
      expect(refused).not.toContain('mandatory deny fixture')
      await screen.click('. Hidden: on')
      const reset = await waitForFrame(screen, 'retained plan source')
      expect(reset).toContain('Ignored: on')
      expect(reset).not.toContain('.agents/')
    } finally { await screen.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

renderTest('Files pages the selected branch with a bounded revision cursor and keeps root siblings', async () => {
  const requests: { path: string; offset?: number; limit?: number; revision?: string }[] = []
  let wrongRevision = true
  const files: WorkspaceFilesPort = {
    listDirectory: async (path, _signal, page) => {
      requests.push({ path, ...page })
      if (!path) return directory()
      const offset = page?.offset ?? 0
      const name = `item${offset}.ts`
      return { path, entries: [{ name, path: `${path}/${name}`, kind: 'file' }], nextOffset: offset + 1,
        truncated: true, revision: offset && wrongRevision ? 'changed' : 'src-revision' }
    },
    readFile: async path => snapshot(path),
  }
  const screen = await render({ files }, 90, 26)
  try {
    expect(await screen.press('right')).toContain('item0.ts')
    expect(requests.map(request => request.path)).toEqual(['', 'src'])
    const failed = await screen.press('m')
    expect(failed).toContain('Directory revision changed')
    expect(failed).toContain('item0.ts')
    expect(failed).not.toContain('item1.ts')
    expect(requests.at(-1)).toEqual({ path: 'src', offset: 1, limit: 256, revision: 'src-revision' })
    wrongRevision = false
    expect(await screen.press('r')).toContain('▾ src/')
    expect(requests.slice(-2).map(request => [request.path, request.offset])).toEqual([['', undefined], ['src', undefined]])
    expect(await screen.press('m')).toContain('item1.ts')
    await screen.press('enter', 'enter')
    expect(requests).toHaveLength(5 + 1)
    for (let i = 0; i < 18; i++) await screen.press('m')
    expect(requests.slice(5).map(request => request.offset)).toEqual(Array.from({ length: 15 }, (_, index) => index + 1))
    const last = await screen.frame()
    expect(last).toContain('item15.ts')
    expect(last).toContain('a.ts')
    expect(last).toContain('Directory listing capped')
    expect(last).not.toContain('M More entries')
  } finally { await screen.close() }
})

renderTest('Files refresh leaves collapsed folders lazy and discards their old pages', async () => {
  let changed = false
  const lists: string[] = []
  const files: WorkspaceFilesPort = {
    listDirectory: async path => {
      lists.push(path)
      return path && changed ? { path, entries: [{ name: 'updated.ts', path: `${path}/updated.ts`, kind: 'file' }], truncated: false } : directory(path)
    },
    readFile: async path => snapshot(path),
  }
  const screen = await render({ files })
  try {
    expect(await screen.press('right')).toContain('nested.ts')
    await screen.press('left')
    changed = true
    expect(await screen.press('r')).not.toContain('nested.ts')
    expect(lists).toEqual(['', 'src', ''])
    const reopened = await screen.press('enter')
    expect(reopened).toContain('updated.ts')
    expect(reopened).not.toContain('nested.ts')
    expect(lists).toEqual(['', 'src', '', 'src'])
  } finally { await screen.close() }
})

renderTest('Files ignores late expanded pages from a previous visibility scope even when the port ignores abort', async () => {
  const late = deferred<WorkspaceDirectory>()
  let oldSignal: AbortSignal | undefined
  let branchCalls = 0
  const files: WorkspaceFilesPort = {
    listDirectory: async (path, signal) => {
      if (!path) return { ...directory(), entries: [...directory().entries, { name: '.agents', path: '.agents', kind: 'directory' }] }
      if (++branchCalls === 1) { oldSignal = signal; return late.promise }
      return directory(path)
    },
    readFile: async path => {
      if (path.endsWith('.gitignore')) throw Object.assign(new Error('missing rules'), { code: 'ENOENT' })
      return snapshot(path)
    },
  }
  const screen = await render({ files, manageScope: true })
  try {
    expect(await screen.press('right')).toContain('Loading src/')
    expect(oldSignal?.aborted).toBe(false)
    expect(await screen.press('.')).toContain('.agents/')
    expect(oldSignal?.aborted).toBe(true)
    expect(await screen.frame()).toContain('nested.ts')
    await React.act(async () => late.resolve({ path: 'src', entries: [{ name: 'ghost.ts', path: 'src/ghost.ts', kind: 'file' }], truncated: false }))
    expect(await screen.frame()).not.toContain('ghost.ts')
    expect(branchCalls).toBe(2)
  } finally { await screen.close() }
})

renderTest('Reveal active opens a paged ancestor chain from Quick Open without touching an unrelated branch', async () => {
  const lists: string[] = []
  const file = { name: 'target.ts', path: 'src/deep/target.ts', kind: 'file' as const }
  const files: WorkspaceFilesPort = {
    listDirectory: async (path, _signal, page) => {
      lists.push(`${path}:${page?.offset ?? 0}`)
      if (!path && !page?.offset) return { path, entries: [{ name: 'docs', path: 'docs', kind: 'directory' }], revision: 'root-rev', nextOffset: 1, truncated: true }
      if (!path) return { path, entries: [{ name: 'src', path: 'src', kind: 'directory' }], revision: 'root-rev', truncated: false }
      if (path === 'src') return { path, entries: [{ name: 'deep', path: 'src/deep', kind: 'directory' }], truncated: false }
      return { path, entries: path === 'src/deep' ? [file] : [], truncated: false }
    },
    readFile: async path => snapshot(path),
  }
  const screen = await render({ files, editorServices: { persistence: {
    save: async () => { throw new Error('Reveal must not save') }, writeRecovery: async () => {},
    readRecovery: async () => undefined, clearRecovery: async () => {},
  } } }, 120, 30)
  try {
    expect(lists).toEqual([':0'])
    await screen.press('q')
    await React.act(async () => screen.mockInput.typeText('target.ts'))
    await waitForFrame(screen, 'src/deep/target.ts')
    await screen.press('enter')
    await waitForFrame(screen, 'source src/deep/target.ts')
    lists.length = 0
    const revealed = await screen.press('\x1b[108;6u') // Ctrl+Shift+L
    expect(revealed).toContain('▾ src/')
    expect(revealed).toContain('▾ deep/')
    expect(revealed).toContain('›     target.ts')
    expect(revealed).toContain('▸ docs/')
    expect(revealed).toContain('source src/deep/target.ts')
    expect(lists).toEqual([':1', 'src:0', 'src/deep:0'])
  } finally { await screen.close() }
})

renderTest('compact Files puts secondary operations in one keyboard and mouse accessible menu', async () => {
  const screen = await render({ editorServices: { persistence: {
    save: async () => { throw new Error('Browsing must not save') }, writeRecovery: async () => {},
    readRecovery: async () => undefined, clearRecovery: async () => {},
  } } }, 60, 18)
  try {
    const frame = await screen.frame()
    expect(frame).toContain('Q Quick Open')
    expect(frame).toContain('F6 Actions')
    expect(frame).not.toContain('Move or Delete')
    expect(await screen.press('f6')).toContain('Files actions')
    expect(await screen.frame()).toContain('New, Save As, Move or Delete')
    await screen.press('escape')
    expect(screen.actions).toEqual([])
    expect(await screen.click('F6 Actions')).toContain('Files actions')
    expect(await screen.click('Quick Open')).toContain('Find a file')
    expect(screen.reads).toEqual([])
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
    await screen.press('down', 'enter')
    expect(await screen.frame()).toContain('a.ts*')
    await screen.press('\x09') // Leave editor for the directory rail.
    await screen.press('backspace', 'backspace') // Select and then collapse src/.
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
    const tabRow = (await screen.frame()).split('\n').find(line => line.includes('z.ts') && line.includes('a.ts [preview]'))
    expect(tabRow?.indexOf('z.ts')).toBeLessThan(tabRow?.indexOf('a.ts [preview]') ?? -1)
    expect((await screen.frame()).match(/F6 Actions/g)).toHaveLength(1)
    expect((await screen.press('tab')).match(/F6 Actions/g)).toHaveLength(1)
    expect(await screen.update({ suspended: true })).not.toContain('F6 Actions')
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
    expect(opened).toContain('Browse · 3 entries')
    expect(opened).toContain('1 retained line 1')
    expect(opened).toContain('Captured locally')
    const scrolled = await screen.press('pagedown')
    expect(scrolled).toContain('23 retained line 23')
    const changed = await screen.press('tab', 'down')
    expect(changed).toContain('retained line 23')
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
    expect(await screen.press('escape')).toContain('Browse · 3 entries')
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

renderTest('background listing refresh does not cancel an accepted detail open', async () => {
  const slow = deferred<WorkspaceFileSnapshot>()
  let notify: (() => void) | undefined
  let detailSignal: AbortSignal | undefined
  let listings = 0
  const files: WorkspaceFilesPort = {
    listDirectory: async () => { listings++; return directory() },
    readFile: (_, signal) => { detailSignal = signal; return slow.promise },
  }
  const screen = await render({ files, observation: { subscribe: (_, listener) => { notify = listener; return () => {} }, dispose: () => {} } }, 110, 26)
  try {
    expect(await screen.press('down', 'enter')).toContain('Loading a.ts')
    await React.act(async () => notify?.())
    expect(listings).toBe(2)
    expect(detailSignal?.aborted).toBe(false)
    await React.act(async () => slow.resolve(snapshot('a.ts', 'chosen capture')))
    expect(await screen.frame()).toContain('chosen capture')
  } finally { await screen.close() }
})

renderTest('Changes cannot attach the previous selection while a new file capture loads', async () => {
  const slow = deferred<WorkspaceDiffSnapshot>()
  const git: WorkspaceGitPort = {
    status: async () => ({ entries: [change('a.ts'), change('b.ts')], observedAt: 1 }),
    diff: async row => row.path === 'a.ts' ? { text: '+previous', truncated: false } : slow.promise,
  }
  const screen = await render({ mode: 'changes', git }, 110, 26)
  try {
    await screen.press('enter')
    expect(await screen.press('v')).toContain('Selecting lines')
    expect(await screen.press('tab', 'down', 'enter', 'a')).toContain('Loading b.ts')
    expect(screen.selections).toEqual([])
    await React.act(async () => slow.resolve({ text: '+chosen', truncated: false }))
    await screen.press('v', 'a')
    expect(screen.selections).toMatchObject([{ path: 'b.ts', text: '+chosen' }])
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

renderTest('Changes keeps rows interactive while status refreshes and preserves an opened diff', async () => {
  const pending = deferred<WorkspaceChangesSnapshot>()
  const entries = [change('a.ts'), change('b.ts')]
  let reads = 0
  const git: WorkspaceGitPort = {
    status: async () => ++reads === 1 ? { entries, observedAt: 1 } : pending.promise,
    diff: async entry => ({ text: '+preview ' + entry.path, truncated: false }),
  }
  const screen = await render({ mode: 'changes', git }, 120, 30)
  try {
    const before = await screen.frame()
    expect(before).toContain('a.ts')
    expect(await screen.press('r')).toEqual(before)
    expect(reads).toBe(2)
    expect(await screen.press('down', 'enter')).toContain('+preview b.ts')
    expect(await screen.press(',')).toContain('+preview a.ts')
    expect(await screen.click('b.ts')).toContain('+preview b.ts')
    await React.act(async () => pending.resolve({ entries: [change('new.ts'), ...entries], observedAt: 2 }))
    const after = await screen.frame()
    expect(after).toContain('new.ts')
    expect(after).toContain('+preview b.ts')
    expect(after).toContain('› unstaged · M · b.ts')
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

renderTest('Changes compares an explicit ref and adds a revision-bound review note without sending', async () => {
  const seen: string[] = []
  const notes: WorkspaceReviewNote[] = []
  const reviewStore: WorkspaceReviewPort = {
    list: async () => notes,
    add: async (anchor, message) => {
      const note = { ...anchor, id: 'note-1', createdAt: 1, resolved: false, message }
      notes.push(note); return note
    },
    resolve: async () => { throw new Error('Must not resolve on attach') },
  }
  const ref = { ref: 'main', refRevision: 'ref', base: 'base-revision', target: 'head-revision' }
  const entry = { id: 'comparison:a.ts', path: 'a.ts', group: 'comparison' as const, status: 'M', basis: {
    kind: 'comparison' as const, revision: 'exact-diff-version', checkout: 'checkout', comparison: ref, before: null, after: null,
  } }
  const git: WorkspaceGitPort = {
    status: async () => ({ entries: [], observedAt: 1 }),
    compare: async input => { seen.push(input); return { entries: [entry], observedAt: 2, comparison: ref } },
    diff: async selected => {
      expect(selected).toBe(entry)
      return { text: 'diff header\n@@ -1 +1 @@\n-previous\n+replacement', revision: entry.basis.revision, truncated: false }
    },
  }
  const screen = await render({ mode: 'changes', git, reviewStore }, 120, 30)
  try {
    expect(await screen.press('b')).toContain('Compare merge base')
    await React.act(async () => screen.mockInput.typeText('main'))
    expect(await screen.press('enter')).toContain('Compare main')
    expect(seen).toEqual(['main'])
    await screen.press('enter')
    expect(await screen.press(']', 'v', 'down', 'down', 'c')).toContain('Review note')
    await React.act(async () => screen.mockInput.typeText('Please revise this.'))
    expect(await screen.press('enter')).toContain('Review notes')
    expect(notes[0]).toMatchObject({ path: 'a.ts', revision: 'exact-diff-version', message: 'Please revise this.' })
    await screen.press('a')
    expect(screen.actions).toEqual([])
    expect(screen.selections).toMatchObject([{ revision: 'exact-diff-version', path: 'a.ts' }])
    expect(screen.selections[0]?.text).toContain('Please revise this.')
    expect(screen.selections[0]?.text).toContain('-previous\n+replacement')
  } finally { await screen.close() }
})

renderTest('Changes opens read-only Combined and Commit scopes without offering writes', async () => {
  const calls: string[] = []
  const git: WorkspaceGitPort = {
    status: async () => ({ entries: [change('live.ts')], observedAt: 1 }),
    combined: async () => {
      calls.push('combined')
      return { entries: [{ ...change('combined.ts'), group: 'combined' }], observedAt: 2 }
    },
    commit: async ref => {
      calls.push(ref)
      return { entries: [{ ...change('history.ts'), group: 'comparison' }], observedAt: 3 }
    },
    diff: async row => ({ text: `@@ -1 +1 @@\n-old\n+${row.path} review`, truncated: false }),
  }
  const refuse = () => { throw new Error('Read-only scopes cannot invoke mutations') }
  const screen = await render({ mode: 'changes', git, gitCommit: { preview: refuse, apply: refuse },
    gitIndex: { preview: refuse, apply: refuse } }, 125, 30)
  try {
    expect(await screen.press('z')).toContain('Combined Changes')
    expect(await screen.frame()).not.toContain('live.ts')
    expect(await screen.press('enter')).toContain('combined.ts review')
    await screen.press('p', 'g')
    expect(await screen.frame()).not.toContain('Commit the complete staged tree')
    expect(await screen.press('e')).toContain('Review one commit')
    await React.act(async () => screen.mockInput.typeText('HEAD'))
    expect(await screen.press('enter')).toContain('Review commit HEAD')
    expect(await screen.press('enter')).toContain('history.ts review')
    expect(await screen.press('s')).toContain('live.ts')
    expect(calls).toEqual(['combined', 'HEAD'])
  } finally { await screen.close() }
})

renderTest('viewed state is bound to the captured revision and stays historical after a refresh', async () => {
  let revision = 'revision-one'
  const marks: string[] = []
  const reviewStore: WorkspaceReviewPort = {
    list: async () => [], add: async () => { throw new Error('unused') }, resolve: async () => { throw new Error('unused') },
    markViewed: async (_, token) => { marks.push(token) }, isViewed: async (_, token) => marks.includes(token),
  }
  const git: WorkspaceGitPort = {
    status: async () => ({ observedAt: 1, entries: [{ ...change('a.ts'), basis: {
      kind: 'live', revision, checkout: 'git-root', head: 'head', headEntry: null, index: [],
    } }] }),
    diff: async row => ({ text: '@@ -1 +1 @@\n-old\n+new', revision: row.basis?.revision, truncated: false }),
  }
  const screen = await render({ mode: 'changes', git, reviewStore }, 125, 30)
  try {
    await screen.press('enter')
    expect(await screen.press('k')).toContain('Viewed ·')
    revision = 'revision-two'
    expect(await screen.press('r')).toContain('Historical capture')
    expect(await screen.press('k')).toContain('Reopen it before marking it viewed')
    expect(marks).toEqual(['revision-one'])
    expect(await screen.press('enter')).not.toContain('Viewed ·')
    expect(await screen.press('k')).toContain('Viewed ·')
    expect(marks).toEqual(['revision-one', 'revision-two'])
  } finally { await screen.close() }
})

renderTest('Changes blocks keyboard and menu write previews when inventory becomes incomplete with an exact row', async () => {
  for (const group of ['staged', 'unstaged'] as const) {
    let incomplete = false
    const entry = { ...change('a.ts'), group, basis: { kind: 'live' as const, revision: 'current', checkout: 'git', head: 'HEAD', headEntry: null, index: [] } }
    const git: WorkspaceGitPort = {
      status: async () => ({ entries: [entry], observedAt: 1, incomplete }),
      diff: async () => ({ text: '@@ -1 +1 @@\n-old\n+new', truncated: false, revision: 'current' }),
    }
    const calls: string[] = []
    const gitIndex: WorkspaceGitIndexPort = {
      preview: async () => { calls.push(group); return { kind: 'unavailable', notice: 'unexpected preview' } },
      apply: async () => { throw new Error('unexpected apply') },
    }
    const gitDiscard: WorkspaceGitDiscardPort = {
      preview: async () => { calls.push('discard'); return { kind: 'unavailable', notice: 'unexpected discard' } },
      listRecovery: async () => ({ kind: 'available', records: [] }),
      previewRecovery: async () => { throw new Error('unexpected recovery') },
      apply: async () => { throw new Error('unexpected apply') },
    }
    const screen = await render({ mode: 'changes', git, gitIndex, gitDiscard }, 120, 45)
    try {
      expect(await screen.press('enter')).toContain('+new')
      incomplete = true
      await screen.press('r')
      expect(await screen.press('g')).toContain('Incomplete change inventory')
      if (group === 'unstaged') expect(await screen.press('d')).toContain('Incomplete change inventory')
      await screen.press('f6')
      expect(await screen.click(group === 'staged' ? 'Unstage…' : 'Stage…')).toContain('Changes actions')
      if (group === 'unstaged') expect(await screen.click('Discard unstaged…')).toContain('Changes actions')
      expect(calls).toEqual([])
      await screen.press('escape')
      incomplete = false
      await screen.press('r')
      await screen.press('g')
      expect(calls).toEqual([group])
      // A new status result can arrive while the confirmation panel is open.
      incomplete = true
      await screen.update({ git: { ...git } })
      expect(await screen.press('f')).toContain('Incomplete change inventory')
      expect(calls).toEqual([group])
      expect(await screen.press('escape')).not.toContain('Index only')
      if (group === 'unstaged') {
        incomplete = false
        await screen.press('r')
        await screen.press('d')
        incomplete = true
        await screen.update({ git: { ...git } })
        expect(await screen.press('r')).toContain('Incomplete change inventory')
        expect(calls).toEqual([group, 'discard'])
        expect(await screen.press('escape')).not.toContain('Discard unstaged changes · restore index bytes')
      }
    } finally { await screen.close() }
  }
})

renderTest('Changes previews a selected index action and requires explicit confirmation', async () => {
  const entry = { ...change('a.ts'), basis: { kind: 'live' as const, revision: 'current', checkout: 'git', head: 'HEAD', headEntry: null, index: [] } }
  const git: WorkspaceGitPort = {
    status: async () => ({ entries: [entry], observedAt: 1 }),
    diff: async () => ({ text: '@@ -1 +1 @@\n-old\n+new', truncated: false, revision: 'current' }),
  }
  const requested: string[] = [], applied: string[] = []
  const gitIndex: WorkspaceGitIndexPort = {
    preview: async (_row, choice) => {
      requested.push(choice.kind)
      return { kind: 'ready', token: `token:${choice.kind}`, version: 'current', path: 'a.ts', action: 'stage', selection: choice.kind,
        head: null, worktree: null, staged: null, nextStaged: null, hunks: [{ id: 'h1', oldStart: 1, newStart: 1, lines: [
          { id: 'add-1', kind: 'add', line: 1, text: 'new\n', atomId: 'edit-1' },
        ] }], capabilities: { file: true, hunk: true, lines: true } }
    },
    apply: async token => { applied.push(token); return { kind: 'applied', oid: 'new-blob' } },
  }
  const screen = await render({ mode: 'changes', git, gitIndex }, 120, 30)
  try {
    await screen.press('enter')
    expect(await screen.press('g')).toContain('Index only')
    expect(requested).toEqual(['file'])
    expect(applied).toEqual([])
    expect(await screen.press('h')).toContain('hunk · stage a.ts')
    expect(requested).toEqual(['file', 'hunk'])
    expect(applied).toEqual([])
    expect(await screen.press('y')).toContain('Index updated')
    expect(applied).toEqual(['token:hunk'])
  } finally { await screen.close() }
})

renderTest('Commit preview refresh shows validation scope and freshness from the frozen staged preview', async () => {
  let validation: 'fresh' | 'stale' | 'files-match' | 'unavailable' | undefined
  const git: WorkspaceGitPort = {
    status: async () => ({ entries: [], observedAt: 1 }),
    diff: async () => { throw new Error('unexpected diff') },
  }
  const gitCommit: WorkspaceGitCommitPort = {
    preview: async () => ({ kind: 'ready', token: 'preview', version: 'version', branch: 'refs/heads/main',
      head: 'parent', tree: 'staged-tree', diff: 'diff', paths: ['a.ts'], validation }),
    apply: async () => { throw new Error('unexpected commit') },
  }
  const screen = await render({ mode: 'changes', git, gitCommit }, 100, 30)
  try {
    expect(await screen.press('p')).toContain('Validation: unavailable')
    validation = 'fresh'
    expect(await screen.press('r')).toContain('Validation: fresh')
    validation = 'stale'
    expect(await screen.press('r')).toContain('Validation: stale')
    validation = 'files-match'
    expect(await screen.press('r')).toContain('Validation: staged files match')
    validation = 'unavailable'
    expect(await screen.press('r')).toContain('Validation: unavailable')
  } finally { await screen.close() }
})

renderTest('Changes keeps discard/recovery and complete staged commit behind separate confirmation panels', async () => {
  const entry = { ...change('target.ts'), basis: { kind: 'live' as const, revision: 'target-rev', checkout: 'git', head: 'HEAD', headEntry: null, index: [] } }
  const git: WorkspaceGitPort = {
    status: async () => ({ entries: [entry], observedAt: 1 }),
    diff: async () => ({ text: '@@ -1 +1 @@\n-index\n+worktree', truncated: false, revision: 'target-rev' }),
  }
  const calls: string[] = []
  const gitDiscard: WorkspaceGitDiscardPort = {
    preview: async row => { calls.push(`preview-discard:${row.id}`); return { kind: 'ready', token: 'discard-token', path: row.path, before: 'worktree bytes', after: 'index bytes' } },
    listRecovery: async () => ({ kind: 'available', records: [{ id: 'exact-recovery', path: 'target.ts', kind: 'confirmed' }] }),
    previewRecovery: async id => { calls.push(`preview-recover:${id}`); return { kind: 'ready', token: 'restore-token', path: 'target.ts', before: 'index bytes', after: 'worktree bytes' } },
    apply: async (token, _signal, active) => {
      expect(active?.()).toBe(true)
      calls.push(token)
      return token === 'discard-token' ? { kind: 'applied', path: 'target.ts', recoveryId: 'exact-recovery' }
        : { kind: 'restored', path: 'target.ts' }
    },
  }
  const gitCommit: WorkspaceGitCommitPort = {
    preview: async () => {
      calls.push('preview-commit')
      return { kind: 'ready', token: 'commit-token', branch: 'refs/heads/main', head: 'old', tree: 'exact-tree', paths: ['target.ts', 'other.ts'],
        diff: 'complete staged patch', version: 'planned' }
    },
    apply: async (token, value, _signal, active) => {
      expect(active?.()).toBe(true)
      calls.push(`${token}:${value}`)
      return { kind: 'applied', oid: 'committed', branch: 'refs/heads/main', tree: 'exact-tree' }
    },
  }
  const screen = await render({ mode: 'changes', git, gitDiscard, gitCommit }, 120, 30)
  try {
    await screen.press('enter')
    expect(await screen.press('d')).toContain('worktree bytes')
    expect(calls).toEqual(['preview-discard:unstaged:target.ts'])
    expect(await screen.press('tab')).toContain('index bytes')
    expect(await screen.press('y')).toContain('Private recovery: exact-recovery')
    await screen.press('escape')
    expect(await screen.press('u')).toContain('exact-recovery')
    expect(await screen.press('enter')).toContain('Restore a private discard recovery record')
    expect(calls.at(-1)).toBe('preview-recover:exact-recovery')
    expect(await screen.press('y')).toContain('Restored the retained bytes')
    await screen.press('escape') // restore → private list
    await screen.press('escape') // list → Changes
    expect(await screen.press('p')).toContain('Commit the complete staged tree')
    expect(await screen.press('tab')).toContain('other.ts')
    await screen.press('m')
    await React.act(async () => screen.mockInput.typeText('Apply staged changes'))
    await screen.press('enter')
    expect(calls.at(-1)).toBe('preview-commit')
    expect(await screen.press('y')).toContain('Nothing was pushed')
    expect(calls).toEqual(['preview-discard:unstaged:target.ts', 'discard-token', 'preview-recover:exact-recovery', 'restore-token', 'preview-commit', 'commit-token:Apply staged changes'])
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
    expect(frame).not.toContain('Browse · 3 entries')
    expect(await screen.press('escape')).toContain('Browse · 3 entries')
    await screen.update({ unavailable: 'Project access unavailable' })
    expect(await screen.press('r', 'enter')).toContain('Project access unavailable')
    expect(screen.reads).toEqual(['a.ts'])
    expect(screen.lists).toEqual([''])
  } finally { await screen.close() }
})
