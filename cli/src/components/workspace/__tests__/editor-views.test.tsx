import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'

import { EditorTabs } from '../../../editor/editor-tabs'
import { initializeThemeStore } from '../../../hooks/use-theme'
import { useTerminalDimensions } from '../../../hooks/use-terminal-dimensions'
import type { WorkspaceFileSnapshot, WorkspaceFilesPort } from '../../../workspace/workspace-files'
import { captureEditorView, restoreEditorView } from '../editor-views'
import { RepositoryBrowserScreen } from '../repository-browser-screen'
import { WorkspaceShell, computeWorkspaceShellLayout } from '../workspace-shell'

initializeThemeStore()
const nativeTest = process.env.NODE_ENV === 'production' ? test.skip : test
const text = Array.from({ length: 50 }, (_, index) => `row${index + 1}-word`).join('\n')
const snapshot = (path: string): WorkspaceFileSnapshot => ({ path, kind: 'text', text: path === 'a.txt' ? text : 'other tab',
  byteLength: path === 'a.txt' ? text.length : 9, revision: 'saved', truncated: false })
const files: WorkspaceFilesPort = {
  listDirectory: async path => ({ path, entries: ['a.txt', 'b.txt'].map(name => ({ path: name, name, kind: 'file' as const })), truncated: false }),
  readFile: async path => snapshot(path),
}
async function mount(tabs = new EditorTabs(), shell = false) {
  const { testRender } = await import('@opentui/react/test-utils')
  const recoveries: string[] = []
  const saves: string[] = []
  let subscriptions = 0
  const browser = <RepositoryBrowserScreen root="/fixture" mode="files" files={files} retainedTabs={tabs} onClose={() => {}} onModeChange={() => {}}
    observation={{ subscribe: paths => { const file = paths.length === 1 && !!paths[0]; if (file) subscriptions++; return () => { if (file) subscriptions-- } }, dispose: () => {} }}
    editorServices={{ persistence: { save: async input => { saves.push(input.text); throw new Error('fixture') },
      writeRecovery: async input => { recoveries.push(input.text) }, readRecovery: async () => undefined, clearRecovery: async () => {} } }} />
  function Chat() { return <text>Chat width {useTerminalDimensions().terminalWidth}</text> }
  const setup = await React.act(async () => testRender(shell ? <WorkspaceShell width={200} height={36} active="files" focus="content"
    content={browser} onFocus={() => {}} onNavigate={() => {}}><Chat /></WorkspaceShell> : browser, { width: shell ? 200 : 148, height: 36 }))
  const frame = async () => {
    await React.act(async () => { await setup.renderOnce() })
    return setup.captureCharFrame()
  }
  const press = async (...keys: string[]) => {
    await React.act(async () => {
      for (const key of keys) setup.mockInput.pressKey(({ enter: '\r', down: '\x1b[B', esc: '\x1b', tab: '\t', f6: '\x1b[17~' } as Record<string,string>)[key] ?? key)
      await Bun.sleep(keys.includes('esc') ? 55 : 8)
    })
    return frame()
  }
  const resize = async (width: number, height: number) => {
    await React.act(async () => { setup.resize(width, height) })
    await frame()
    return frame()
  }
  const click = async (needle: string) => {
    const lines = (await frame()).split('\n'), y = lines.findIndex(line => line.includes(needle))
    expect(y).toBeGreaterThanOrEqual(0)
    await React.act(async () => setup.mockMouse.click(lines[y]!.indexOf(needle), y))
    return frame()
  }
  await frame()
  return { press, frame, resize, click, recoveries, saves, tabs, subscriptions: () => subscriptions,
    close: () => React.act(async () => setup.renderer.destroy()) }
}

test('restoring a new text generation with the same version drops stale view selections', () => {
  const tab = new EditorTabs().open(snapshot('a.txt')).tab!
  tab.buffer.setSelections([{ anchor: 22, head: 32 }])
  const prior = captureEditorView(tab, 8, 0, 'word', { anchor: 1, line: 2 })
  tab.buffer.restore({ ...tab.buffer.snapshot(), text: 'x' })
  const restored = restoreEditorView(prior)
  expect(restored.range).toBeUndefined()
  expect(restored.character).toBe(0)
  expect(tab.buffer.snapshot().selections).toEqual([{ anchor: 1, head: 1 }])
})

nativeTest('one live editor, two independent viewports, one transaction per key and shared undo', async () => {
  const view = await mount()
  try {
    await view.press('enter')
    expect(await view.press('2')).toContain('Other view')
    const tab = view.tabs.entries.get('a.txt')!
    expect(view.tabs.layout).toEqual({ direction: 'vertical', ratio: 50, secondary: 'a.txt', line: 1 })
    expect((await view.frame()).match(/row1-word/g)).toHaveLength(2)
    await view.press('down', 'down', 'w')
    expect(tab.scroll).toBe(2)
    expect(view.tabs.layout?.line).toBe(1)
    expect(tab.wrap).toBe(true)
    await view.press('4')
    expect(tab.scroll).toBe(0)
    expect(tab.wrap).toBe(false)
    expect(view.tabs.layout?.line).toBe(3)
    await view.press('e')
    await view.press('2')
    expect(tab.buffer.snapshot().text).toBe('2' + text)
    expect(view.recoveries).toEqual(['2' + text])
    expect(view.subscriptions()).toBe(1)
    await view.press('esc')
    await view.click('Other view')
    expect(tab.scroll).toBe(2)
    expect(tab.wrap).toBe(true)
    expect(await view.press('\x1a')).toContain('row1-word')
    expect(tab.buffer.snapshot().text).toBe(text)
    expect(view.saves).toEqual([])
    expect(view.tabs.entries.size).toBe(1)
  } finally { await view.close() }
  expect(view.subscriptions()).toBe(0)
})

nativeTest('split orientation, resizing, maximize, reset and changing file in the focused pane', async () => {
  const view = await mount()
  try {
    await view.press('enter'); await view.press('2'); await view.press('4')
    await view.press('tab'); await view.press('down'); await view.press('enter')
    expect(view.tabs.activePath).toBe('b.txt')
    expect(view.tabs.layout?.secondary).toBe('a.txt')
    expect(await view.frame()).toContain('row1-word')
    const wider = await view.press('=')
    expect(view.tabs.layout?.ratio).toBe(55)
    expect(wider.split('\n').some(line => line.includes('Other view') && line.includes('b.txt'))).toBe(true)
    expect(await view.resize(60, 18)).not.toContain('Other view')
    expect(await view.frame()).toContain('other tab')
    expect(await view.resize(148, 36)).toContain('Other view')
    await view.press('3')
    expect(view.tabs.layout?.direction).toBe('horizontal')
    expect(await view.press('1')).not.toContain('Other view')
    expect(await view.frame()).not.toContain('Browse')
    expect(await view.press('1')).toContain('Other view')
    expect(await view.press('0')).not.toContain('Other view')
    expect(view.tabs.layout).toBeUndefined()
    expect(await view.frame()).toContain('Browse')
    expect(view.tabs.entries.size).toBe(2)
  } finally { await view.close() }
})

nativeTest('restored split starts on the saved secondary line and closing its owner clears the layout', async () => {
  const tabs = new EditorTabs()
  tabs.open(snapshot('a.txt')); tabs.open(snapshot('b.txt'))
  tabs.activePath = 'b.txt'
  tabs.layout = { direction: 'horizontal', ratio: 45, secondary: 'a.txt', line: 27, secondFocused: true, wrap: true }
  const view = await mount(tabs)
  try {
    expect(await view.frame()).toContain('row27-word')
    expect(await view.frame()).not.toContain('row26-word')
    await view.press('4')
    expect(tabs.entries.get('a.txt')!.scroll).toBe(26)
    expect(tabs.entries.get('a.txt')!.wrap).toBe(true)
    expect(tabs.activePath).toBe('a.txt')
    expect(tabs.layout?.secondFocused).toBeUndefined()
    await view.press('4')
    expect(tabs.layout?.secondFocused).toBe(true)
    expect(tabs.layout?.wrap).toBe(true)
    await React.act(async () => { tabs.close('a.txt') })
    expect(await view.frame()).not.toContain('Other view')
    expect(tabs.layout).toBeUndefined()
  } finally { await view.close() }
})

nativeTest('hide file list stays disabled when no detail is open and syncs shared ranged windows across splits', async () => {
  const rangedFiles: WorkspaceFilesPort = {
    listDirectory: async path => ({ path, entries: [{ path: 'big.log', name: 'big.log', kind: 'file' as const }], truncated: false }),
    readFile: async path => ({ path, kind: 'text', text: 'win1-line1\nwin1-line2\n', byteLength: 400_000, fileVersion: 'v1', revision: 'range:v1:0', truncated: true }),
    readRange: async (path, { offset }) => ({
      path,
      kind: 'text',
      text: offset > 0 ? 'win2-line3\nwin2-line4\n' : 'win1-line1\nwin1-line2\n',
      offset,
      nextOffset: offset + 22,
      byteLength: 400_000,
      version: 'v1',
      truncated: true,
    }),
  }
  const { testRender } = await import('@opentui/react/test-utils')
  const tabs = new EditorTabs()
  const setup = await React.act(async () => testRender(
    <RepositoryBrowserScreen root="/fixture" mode="files" files={rangedFiles} retainedTabs={tabs} onClose={() => {}} onModeChange={() => {}}
      observation={{ subscribe: () => () => {}, dispose: () => {} }}
      editorServices={{ persistence: { save: async () => { throw new Error('fixture') }, writeRecovery: async () => {}, readRecovery: async () => undefined, clearRecovery: async () => {} } }} />,
    { width: 148, height: 36 },
  ))
  const frame = async () => {
    await React.act(async () => { await setup.renderOnce() })
    return setup.captureCharFrame()
  }
  const press = async (...keys: string[]) => {
    await React.act(async () => {
      for (const key of keys) setup.mockInput.pressKey(({ enter: '\r', esc: '\x1b' } as Record<string, string>)[key] ?? key)
      await Bun.sleep(15)
    })
    return frame()
  }
  try {
    await frame()
    // Pressing '5' with no open file must NOT hide the file list rail.
    expect(await press('5')).toContain('big.log')
    await press('enter')
    expect(await press('2')).toContain('Other view')
    expect(await frame()).toContain('win1-line1')
    // Advancing to the next byte window on the shared ranged tab updates both split views cleanly.
    const moved = await press('n')
    expect(moved).toContain('win2-line3')
    expect(tabs.layout?.line).toBe(3)
    await press('4')
    expect(tabs.entries.get('big.log')!.scroll).toBe(0)
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

nativeTest('the shell reads the chat width preference and returns from full-editor maximize', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'workspace-views-'))
  const previous = process.env.OPENBUFF_CONFIG_DIR
  try {
    process.env.OPENBUFF_CONFIG_DIR = profile
    await writeFile(join(profile, 'settings.json'), JSON.stringify({ workspaceChatPercent: 40 }))
    const view = await mount(new EditorTabs(), true)
    try {
      expect(await view.frame()).toContain('Chat width 80')
      await view.press('enter')
      expect(await view.press('1')).not.toContain('Chat width')
      expect(await view.press('0')).toContain('Chat width 80')
    } finally { await view.close() }
  } finally {
    if (previous === undefined) delete process.env.OPENBUFF_CONFIG_DIR
    else process.env.OPENBUFF_CONFIG_DIR = previous
    await rm(profile, { recursive: true, force: true })
  }
  expect(computeWorkspaceShellLayout(200, 40, 'files', 25).chatWidth).toBe(50)
  expect(computeWorkspaceShellLayout(160, 40, 'changes', 25).chatWidth).toBe(48)
  expect(computeWorkspaceShellLayout(80, 20, 'files', 40).docked).toBe(false)
})
