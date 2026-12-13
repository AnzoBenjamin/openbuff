import { expect, test } from 'bun:test'
import React from 'react'

import { initializeThemeStore } from '../../../hooks/use-theme'
import type { WorkspaceDirectory, WorkspaceFilesPort } from '../../../workspace/workspace-files'
import { EditorTabs } from '../../../editor/editor-tabs'
import { FileSearchScreen } from '../file-search-screen'

initializeThemeStore()
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test
const file = (path: string) => ({ name: path.split('/').at(-1)!, path, kind: 'file' as const })
const snapshot = (path: string, text: string) => ({ path, kind: 'text' as const, text,
  byteLength: new TextEncoder().encode(text).length, truncated: false, revision: 'test-v1' })
async function render(files: WorkspaceFilesPort, mode: 'path' | 'text' = 'path', tabs?: EditorTabs) {
  const { testRender } = await import('@opentui/react/test-utils')
  const opened: Array<{ path: string; line?: number }> = []
  const closed: boolean[] = []
  const setup = await React.act(async () => await testRender(<FileSearchScreen root="/fixture" files={files} mode={mode} tabs={tabs}
    onOpen={({ path, line }) => { opened.push({ path, line }) }} onClose={() => closed.push(true)} />, { width: 90, height: 24 }))
  const frame = async () => { await setup.renderOnce(); return setup.captureCharFrame() }
  const waitSearch = async () => React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 190)) })
  return { ...setup, opened, closed, frame, waitSearch, close: () => React.act(async () => setup.renderer.destroy()) }
}

renderTest('path results update after debounce and Enter opens the exact highlighted item', async () => {
  const files: WorkspaceFilesPort = {
    listDirectory: async (path): Promise<WorkspaceDirectory> => path ? { path, entries: [], truncated: false } :
      { path: '', entries: [file('src/first.ts'), file('src/second.ts')], truncated: false },
    readFile: async (path) => snapshot(path, ''),
  }
  const screen = await render(files)
  try {
    await React.act(async () => screen.mockInput.typeText('src'))
    await screen.waitSearch()
    expect(await screen.frame()).toContain('src/first.ts')
    await React.act(async () => { screen.mockInput.pressKey('\x1b[B'); screen.mockInput.pressEnter() })
    expect(screen.opened).toEqual([{ path: 'src/second.ts', line: undefined }])
  } finally { await screen.close() }
})

renderTest('Enter cannot activate a result from the previous query while a new search is pending', async () => {
  const files: WorkspaceFilesPort = {
    listDirectory: async () => ({ path: '', entries: [file('old.txt'), file('new.txt')], truncated: false }),
    readFile: async (path) => snapshot(path, ''),
  }
  const screen = await render(files)
  try {
    await React.act(async () => screen.mockInput.typeText('old'))
    await screen.waitSearch()
    expect(await screen.frame()).toContain('› old.txt')
    await React.act(async () => {
      for (let i = 0; i < 3; i++) screen.mockInput.pressKey('\x7f')
      screen.mockInput.typeText('new')
      screen.mockInput.pressEnter()
    })
    expect(screen.opened).toEqual([])
    await screen.waitSearch()
    expect(await screen.frame()).toContain('› new.txt')
    await React.act(async () => screen.mockInput.pressEnter())
    expect(screen.opened).toEqual([{ path: 'new.txt', line: undefined }])
  } finally { await screen.close() }
})

renderTest('text results carry the exact source line and suspended screens do not read', async () => {
  const reads: string[] = []
  const files: WorkspaceFilesPort = {
    listDirectory: async (path) => path ? { path, entries: [], truncated: false } :
      { path: '', entries: [file('notes/界.txt')], truncated: false },
    readFile: async (path) => { reads.push(path); return snapshot(path, 'first\r\nneedle here') },
  }
  const screen = await render(files, 'text')
  try {
    expect(reads).toEqual([])
    await React.act(async () => screen.mockInput.typeText('needle'))
    await screen.waitSearch()
    expect(await screen.frame()).toContain('界.txt:2: needle here')
    await React.act(async () => screen.mockInput.pressEnter())
    expect(screen.opened).toEqual([{ path: 'notes/界.txt', line: 2 }])
    expect(reads).toEqual(['notes/界.txt'])
  } finally { await screen.close() }
})

renderTest('keyboard preview follows selection, cancels superseded reads and ignores late completion', async () => {
  let resolve!: (capture: ReturnType<typeof snapshot>) => void
  const reads: AbortSignal[] = []
  const files: WorkspaceFilesPort = {
    listDirectory: async () => ({ path: '', entries: [file('a.txt'), file('b.txt')], truncated: false }),
    readFile: async (path, signal) => {
      reads.push(signal!)
      return path === 'a.txt' ? new Promise(done => { resolve = done }) : snapshot(path, 'second preview')
    },
  }
  const screen = await render(files)
  try {
    await screen.waitSearch()
    expect(reads).toHaveLength(1)
    await React.act(async () => screen.mockInput.pressKey('\x1b[B'))
    expect(reads[0]!.aborted).toBe(true)
    expect(await screen.frame()).toContain('second preview')
    await React.act(async () => resolve(snapshot('a.txt', 'stale preview')))
    expect(await screen.frame()).not.toContain('stale preview')
    expect(screen.opened).toEqual([])
    await React.act(async () => { screen.mockInput.pressKey('\x1b'); await Bun.sleep(55) })
    expect(reads[1]!.aborted).toBe(true)
  } finally { await screen.close() }
})

renderTest('Quick Open promotes retained tabs and previews a dirty tab without touching disk or retargeting after close', async () => {
  const tabs = new EditorTabs()
  const draft = () => tabs.open(snapshot('z.txt', '')).tab!.buffer.insert('unsaved bytes')
  draft()
  const reads: string[] = []
  const screen = await render({
    listDirectory: async () => ({ path: '', entries: [file('a.txt')], truncated: false }),
    readFile: async path => { reads.push(path); return snapshot(path, 'disk') },
  }, 'path', tabs)
  try {
    await screen.waitSearch()
    expect(await screen.frame()).toContain('› z.txt [unsaved]')
    expect(await screen.frame()).toContain('unsaved bytes')
    expect(reads).toEqual([])
    tabs.close('z.txt'); draft()
    await React.act(async () => screen.mockInput.pressEnter())
    expect(await screen.frame()).toContain('result is stale')
    expect(screen.opened).toEqual([])
  } finally { await screen.close() }
})

renderTest('Escape closes and stale canceled query results cannot replace the latest query', async () => {
  let resolveFirst!: (value: ReturnType<typeof snapshot>) => void
  let reads = 0
  const files: WorkspaceFilesPort = {
    listDirectory: async () => ({ path: '', entries: [file('a.txt'), file('b.txt')], truncated: false }),
    readFile: async (path, signal) => {
      reads++
      if (reads === 1) return new Promise((resolve, reject) => {
        resolveFirst = resolve
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
      return snapshot(path, path === 'b.txt' ? 'new needle' : 'unrelated')
    },
  }
  const screen = await render(files, 'text')
  try {
    await React.act(async () => screen.mockInput.typeText('old'))
    await screen.waitSearch()
    await React.act(async () => { screen.mockInput.pressKey('\x7f'); screen.mockInput.pressKey('\x7f'); screen.mockInput.pressKey('\x7f'); screen.mockInput.typeText('new') })
    await screen.waitSearch()
    expect(await screen.frame()).toContain('b.txt:1: new needle')
    resolveFirst?.(snapshot('a.txt', 'old needle'))
    await React.act(async () => { await Promise.resolve() })
    expect(await screen.frame()).toContain('b.txt:1: new needle')
    await React.act(async () => { screen.mockInput.pressKey('\x1b'); await new Promise(resolve => setTimeout(resolve, 50)) })
    expect(screen.closed).toEqual([true])
    expect(reads).toBeGreaterThanOrEqual(1)
  } finally { await screen.close() }
})
