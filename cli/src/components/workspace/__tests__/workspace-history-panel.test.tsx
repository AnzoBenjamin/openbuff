import { expect, test } from 'bun:test'
import React from 'react'
import { initializeThemeStore } from '../../../hooks/use-theme'
import { WorkspaceHistoryPanel, type WorkspaceHistoryPort } from '../workspace-history-panel'

initializeThemeStore()
const nativeTest = process.env.NODE_ENV === 'production' ? test.skip : test
const tip = 'a'.repeat(40), old = 'b'.repeat(40)
async function fixture(kind: 'history' | 'blame' | 'stashes', width = 80) {
  const calls: unknown[] = [], commits: string[] = [], stashes: unknown[] = []
  let active = true, closed = 0
  const port: WorkspaceHistoryPort = {
    historyPage: async (path, signal, cursor) => { calls.push({ path, cursor }); return { tip, path, entries: [{ commit: cursor ? old : tip, path: cursor ? 'old name.ts' : path, date: '2026-01-01', subject: 'Renamed file', parents: [old] }], ...(cursor ? {} : { next: { tip, path, offset: 40 } }) } },
    blameLines: async path => ({ location: { commit: tip, path }, lines: [{ line: 1, text: 'exact historical source', boundary: false, origin: { commit: old, path: 'old name.ts', line: 7 } }] }),
    revisionFile: async location => { calls.push(location); return { location, blob: 'c'.repeat(40), text: 'old content\r\n', truncated: false } },
    stashes: async () => ({ entries: [{ oid: old, date: '2026-01-01', label: 'retained stash' }] }),
  }
  const { testRender } = await import('@opentui/react/test-utils')
  let screen!: Awaited<ReturnType<typeof testRender>>
  await React.act(async () => { screen = await testRender(<WorkspaceHistoryPanel port={port} kind={kind} path="new name.ts" width={width} height={20} active={() => active} onClose={() => closed++} onCommit={oid => { commits.push(oid) }} onStash={(oid, component) => stashes.push({ oid, component })} />, { width, height: 20, kittyKeyboard: true }) })
  const frame = async () => { await React.act(async () => { await screen.renderOnce() }); return screen.captureCharFrame() }
  const press = async (key: string) => { await React.act(async () => { if (key === 'enter') screen.mockInput.pressEnter(); else if (key === 'escape') screen.mockInput.pressEscape(); else screen.mockInput.pressKey(key) }); return frame() }
  return { frame, press, calls, commits, stashes, setActive: (value: boolean) => { active = value }, closed: () => closed, close: () => React.act(async () => screen.renderer.destroy()) }
}

nativeTest('history keeps captured pagination and Back restores the selected historical page', async () => {
  const screen = await fixture('history')
  try {
    expect(await screen.frame()).toContain('Renamed file')
    await screen.press('n')
    expect(screen.calls[1]).toMatchObject({ cursor: { tip, path: 'new name.ts', offset: 40 } })
    await screen.press('enter')
    expect(screen.calls[2]).toEqual({ commit: old, path: 'old name.ts' })
    expect(await screen.frame()).toContain('old content')
    expect(await screen.press('escape')).toContain('old name.ts')
    await screen.press('c'); expect(screen.commits).toEqual([old])
    expect(screen.closed()).toBe(0)
  } finally { await screen.close() }
})

nativeTest('blame navigates exact old path and line and suspended input has no effect', async () => {
  const screen = await fixture('blame', 60)
  try {
    expect(await screen.frame()).toContain('old name.ts:7')
    screen.setActive(false); await screen.press('enter'); expect(screen.calls).toEqual([])
    screen.setActive(true); await screen.press('enter')
    expect(screen.calls).toEqual([{ commit: old, path: 'old name.ts', line: 7 }])
    await screen.press('c'); expect(screen.commits).toEqual([old])
  } finally { await screen.close() }
})

nativeTest('stash choices dispatch the captured OID and exact component without applying it', async () => {
  const screen = await fixture('stashes')
  try {
    await screen.press('i'); await screen.press('u'); await screen.press('w')
    expect(screen.stashes).toEqual(['index', 'untracked', 'worktree'].map(component => ({ oid: old, component })))
    expect(screen.calls).toEqual([])
  } finally { await screen.close() }
})
