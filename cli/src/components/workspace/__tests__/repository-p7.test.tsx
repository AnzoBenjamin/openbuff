import { expect, test } from 'bun:test'
import React from 'react'
import { initializeThemeStore } from '../../../hooks/use-theme'
import { RepositoryBrowserScreen } from '../repository-browser-screen'
import type { WorkspaceGitPort } from '../../../workspace/workspace-git'

initializeThemeStore()
const nativeTest = process.env.NODE_ENV === 'production' ? test.skip : test
const oid = 'a'.repeat(40)

nativeTest('Changes routes history, explicit ranges and stash components through the new ports', async () => {
  const calls: unknown[] = []
  const row = { id: 'unstaged:a.ts', path: 'a.ts', group: 'unstaged' as const, status: 'M' }
  const git: WorkspaceGitPort = {
    status: async () => ({ entries: [row], observedAt: 1 }), diff: async () => ({ text: 'diff capture', truncated: false }),
    history: async () => { throw new Error('Structured history should be preferred') },
    historyPage: async path => ({ tip: oid, path, entries: [{ commit: oid, path: 'old.ts', date: '2026-01-01', subject: 'historical item', parents: [] }] }),
    revisionFile: async location => { calls.push(location); return { location, blob: oid, text: 'old text', truncated: false } },
    stashes: async () => ({ entries: [{ oid, label: 'saved stash', date: '2026-01-01' }] }),
    stash: async (oid, component) => { calls.push({ oid, component }); return { entries: [], observedAt: 2, comparison: { kind: 'stash', ref: oid, refRevision: oid, target: oid, base: oid, stashComponent: component } } },
    range: async (base, target, mode) => { calls.push({ base, target, mode }); return { entries: [], observedAt: 3, comparison: { kind: 'range', ref: 'captured', refRevision: oid, base: oid, target: oid } } },
  }
  const { testRender } = await import('@opentui/react/test-utils')
  let screen!: Awaited<ReturnType<typeof testRender>>
  await React.act(async () => { screen = await testRender(<RepositoryBrowserScreen mode="changes" root="/fixture" git={git} historyPort={git} onClose={() => {}} onModeChange={() => {}} />, { width: 100, height: 30, kittyKeyboard: true }) })
  const frame = async () => { await React.act(async () => { await screen.renderOnce() }); return screen.captureCharFrame() }
  const press = async (key: string) => { await React.act(async () => { if (key === 'enter') screen.mockInput.pressEnter(); else if (key === 'escape') screen.mockInput.pressEscape(); else if (key === 'f6') screen.mockInput.pressKey('F6'); else if (key === 'down') screen.mockInput.pressKey('ARROW_DOWN'); else screen.mockInput.pressKey(key) }); return frame() }
  const choose = async (label: string) => {
    await press('f6')
    for (let i = 0; i < 60; i++) {
      const rows = (await frame()).split('\n'), y = rows.findIndex(row => row.includes(label))
      if (y >= 0) { await React.act(async () => screen.mockMouse.click(rows[y]!.indexOf(label), y)); await frame(); return }
      await press('down')
    }
    throw new Error(`Action not visible: ${label}`)
  }
  try {
    await frame(); expect(await press('h')).toContain('historical item')
    await press('enter'); expect(calls).toEqual([{ commit: oid, path: 'old.ts' }])
    await press('escape'); await press('escape')
    await choose('Compare two revisions')
    await React.act(async () => { await screen.mockInput.pasteBracketedText('main HEAD direct') })
    await press('enter'); expect(calls).toContainEqual({ base: 'main', target: 'HEAD', mode: 'direct' })
    await press('s')
    await choose('Review stash snapshots'); expect(await frame()).toContain('saved stash')
    await press('i'); expect(calls).toContainEqual({ oid, component: 'index' })
    expect(await frame()).toContain('Stash aaaaaaaaaaaa')
  } finally { await React.act(async () => screen.renderer.destroy()) }
})
