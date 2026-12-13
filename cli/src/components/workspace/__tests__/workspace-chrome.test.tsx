import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'

import { initializeThemeStore } from '../../../hooks/use-theme'
import { projectWorkboard } from '../../../workspace/workboard'
import { createWorkspaceExtensionRegistry } from '../../../workspace/workspace-extensions'
import { WorkspaceProblems } from '../../../workspace/workspace-problems'
import { measureTerminalCells } from '../../../workspace/workspace-release-hardening'
import { workspaceChrome } from '../workspace-chrome'
import { workspaceChinese } from '../workspace-chrome-zh'
import { WorkspaceExtensionsScreen } from '../extensions-screen'
import { RepositoryBrowserScreen } from '../repository-browser-screen'
import { WorkspaceKeymapScreen } from '../workspace-keymap-screen'
import { WorkspacePreferencesScreen } from '../workspace-preferences-screen'
import { WorkspaceProblemsScreen } from '../workspace-problems-screen'
import { WorkspaceShell } from '../workspace-shell'
import { WorkspaceTaskTerminalScreen } from '../workspace-task-terminal-screen'
import { WorkspaceWorktreeDockScreen } from '../workspace-worktree-dock-screen'
import { EditorRecoveryScreen } from '../editor-recovery-screen'
import { WorkspaceReviewNotes } from '../workspace-review-panel'
import { WorkspaceWorkboardScreen } from '../workspace-workboard-screen'

const mounted = test.skipIf(process.env.NODE_ENV === 'production')
const keys = ['TERM', 'OPENBUFF_ASCII', 'OPENBUFF_WORKSPACE_LOCALE', 'OPENBUFF_CONFIG_DIR'] as const
const prior = new Map(keys.map(key => [key, process.env[key]] as const))
let directory: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ob-workspace-chrome-'))
  process.env.OPENBUFF_CONFIG_DIR = directory
  process.env.TERM = 'xterm-256color'
  process.env.OPENBUFF_WORKSPACE_LOCALE = 'zh-CN'
  delete process.env.OPENBUFF_ASCII
  initializeThemeStore()
})
afterEach(() => {
  for (const [key, value] of prior) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(directory, { recursive: true, force: true })
})

const noop = () => {}
const path = '界e\u0301·Files.ts'
const contents = 'Files · → e\u0301文…'
async function mount(element: React.ReactNode, width = 80, height = 24, kittyKeyboard = false) {
  const { testRender } = await import('@opentui/react/test-utils')
  const ui = await React.act(async () => testRender(element, { width, height, kittyKeyboard }))
  const frame = async () => {
    await React.act(async () => ui.renderOnce())
    return ui.captureCharFrame()
  }
  await frame()
  return {
    frame,
    press: async (key: string) => {
      await React.act(async () => {
        if (key === 'enter') ui.mockInput.pressEnter()
        else ui.mockInput.pressKey(key)
      })
      return frame()
    },
    paste: async (value: string) => React.act(async () => ui.mockInput.pasteBracketedText(value)),
    click: async (x: number, y: number) => React.act(async () => ui.mockMouse.click(x, y)),
    close: () => React.act(async () => ui.renderer.destroy()),
  }
}

test('catalog keeps all parameters and ASCII substitutions stop at display data', () => {
  const ascii = workspaceChrome({ locale: 'en', asciiFallback: true })
  const parameters = (value: string) => (value.match(/\{\d+\}/g) ?? []).sort()
  const invalid = Object.entries(workspaceChinese).filter(([label, translated]) =>
    !translated || parameters(label).join() !== parameters(translated).join() || /[^\x00-\x7f]/u.test(ascii.t(label)))
  expect(invalid).toEqual([])
  expect(ascii.t('Loading {0}…', '{1} $& ' + path)).toBe(`Loading {1} $& ${path}...`)
})

mounted('shortcut search accepts localized labels while keeping slash commands and bindings', async () => {
  const ui = await mount(<WorkspacePreferencesScreen onClose={noop} />)
  try {
    expect(await ui.press('\t')).toContain('搜索按键')
    await ui.paste('文件')
    const screen = await ui.frame()
    expect(screen).toContain('F2 /files  文件')
    expect(screen).not.toContain('/changes')
  } finally { await ui.close() }
})

mounted('wide navigation uses cell widths and keeps original click targets and branch', async () => {
  for (const [width, height] of [[60, 18], [80, 24], [100, 30], [120, 32], [160, 40]] as const) {
    const destinations: string[] = []
    const ui = await mount(<WorkspaceShell active="files" focus="content" width={width} height={height}
      identity={{ name: path.repeat(15), branch: '主线' }} onNavigate={d => destinations.push(d)}
      onFocus={noop} content={<text>{contents}</text>}><text>draft</text></WorkspaceShell>, width, height)
    try {
      const screen = await ui.frame()
      const header = screen.split('\n')[0]!
      expect(header).toContain('F4 聊天')
      expect(header).toContain('F2 文件')
      expect(header).toContain('F3 更改')
      expect(header).toContain('主线')
      expect(screen).toContain(contents)
      await ui.click(measureTerminalCells(header.split('更改')[0]!), 0)
      expect(destinations).toEqual(['changes'])
    } finally { await ui.close() }
  }
})

for (const ascii of [false, true]) {
  mounted(`dock, editor recovery and notes translate controls only (ASCII=${ascii})`, async () => {
    if (ascii) process.env.OPENBUFF_ASCII = '1'
    const dock = await mount(<WorkspaceWorktreeDockScreen rows={[{ entry: { label: path, root: directory, identity: 'a'.repeat(64) }, status: 'ok' }]}
      onAdd={noop} onRemove={noop} onRefresh={noop} onGroup={noop} onClose={noop} />)
    try {
      const frame = await dock.press('\x1b[B')
      expect(frame).toContain(ascii ? 'Worktree dock | local profile' : '工作树停靠栏 · 本地配置')
      expect(frame).toContain(path)
    } finally { await dock.close() }
    const recovery = await mount(<EditorRecoveryScreen records={[{ path, baseText: '', text: contents, baseHash: '', version: 1 }]}
      isInputActive={() => true} onClose={noop} onOpen={noop} />)
    try {
      const frame = await recovery.frame()
      expect(frame).toContain(ascii ? 'Recover editor drafts | 1 available' : '恢复编辑器草稿 · 1 个可用')
      expect(frame).toContain(path)
    } finally { await recovery.close() }
    const note = { id: 'id', path, createdAt: 1, startLine: 1, endLine: 1, patch: '+a', message: contents, revision: 'original', resolved: false }
    const review = await mount(<WorkspaceReviewNotes width={100} height={24} revision={() => 'original'}
      store={{ list: async () => [note], add: async () => note, resolve: async () => note }} active={() => true} onAttach={noop} onClose={noop} />, 100)
    try {
      const frame = await review.frame()
      expect(frame).toContain(ascii ? 'Review notes | Unresolved' : '审查备注 · 未解决')
      expect(frame).toContain(contents)
      expect(frame).toContain(path)
    } finally { await review.close() }
  })

  mounted(`Files and F6 preserve filenames, source and exact selection (ASCII=${ascii})`, async () => {
    if (ascii) process.env.OPENBUFF_ASCII = '1'
    const inspected: string[] = []
    const ui = await mount(<RepositoryBrowserScreen root={directory} mode="files" manageScope
      files={{ listDirectory: async root => ({ path: root, truncated: false, entries: [
        { path: 'src', name: 'src', kind: 'directory' }, { path, name: path, kind: 'file' },
      ] }), readFile: async name => ({ path: name, kind: 'text', text: contents, byteLength: Buffer.byteLength(contents), truncated: false, revision: 'v1' }) }}
      onInspect={doc => inspected.push(doc.text)} onModeChange={noop} onClose={noop} />)
    try {
      const list = await ui.frame()
      expect(list).toContain(ascii ? '> + src/' : '› ▸ src/')
      expect(list).toContain(ascii ? 'F6 Actions' : 'F6 操作')
      expect(list).toContain(ascii ? '. Hidden: off' : '. 隐藏: 关')
      if (ascii) expect(list.replace(path, '')).not.toMatch(/[^\x00-\x7f]/u)
      expect(await ui.press('\x1b[B')).toContain(path)
      const menu = await ui.press('\x1b[17~')
      expect(menu).toContain(ascii ? 'Files actions' : '文件操作')
      expect(menu).toContain(ascii ? '> Open' : '› 打开')
      if (ascii) expect(menu).not.toMatch(/[^\x00-\x7f]/u)
      const preview = await ui.press('enter')
      expect(preview).toContain(path)
      expect(preview).toContain(contents)
      if (ascii) expect(preview.replace(path, '').replace(contents, '')).not.toMatch(/[^\x00-\x7f]/u)
      await ui.press('i')
      expect(inspected).toEqual([contents])
    } finally { await ui.close() }
  })

  mounted(`Changes displays renamed paths and diff content verbatim (TERM=dumb: ${ascii})`, async () => {
    if (ascii) process.env.TERM = 'dumb'
    const diff = `@@ -1 +1 @@\n-before\n+${contents}`
    const ui = await mount(<RepositoryBrowserScreen root={directory} mode="changes" onClose={noop} onModeChange={noop}
      git={{ status: async () => ({ observedAt: 1, entries: [{ id: 'id', previousPath: 'old', path, group: 'staged', status: 'R' }] }),
        diff: async () => ({ text: diff, truncated: false }) }} />)
    try {
      const list = await ui.frame()
      expect(list).toContain(ascii ? '> staged | R | old -> ' + path : '› 已暂存 · R · old → ' + path)
      expect(list).toContain(ascii ? 'Local Changes' : '本地更改')
      const preview = await ui.press('enter')
      expect(preview).toContain('+' + contents)
      if (ascii) expect(preview.replace(path, '').replace(contents, '')).not.toMatch(/[^\x00-\x7f]/u)
    } finally { await ui.close() }
  })

  mounted(`Workboard filters bracketed paste and opens only the matched target (kittyKeyboard=${ascii})`, async () => {
    if (ascii) process.env.TERM = 'dumb'
    const opened: string[] = []
    const rows = projectWorkboard({ scope: directory, assignments: { canLink: false, canObserve: false },
      sessions: ['other', path].map(id => ({ id, kind: 'managed', key: `worker:${id}`, title: id, status: 'Failed', available: true, runId: id })) })
    const ui = await mount(<WorkspaceWorkboardScreen title="Files" rows={rows} pins={[]} onRefresh={noop} onClose={noop}
      onOpen={item => { opened.push(item.title); return true }} />, 80, 24, ascii)
    try {
      expect(await ui.frame()).toContain(ascii ? 'Workboard | Files' : '工作看板 · Files')
      await ui.press('/')
      await ui.paste(path)
      expect(await ui.press('enter')).toContain(ascii ? '1 results' : '1 项结果')
      expect(await ui.press('\x1b[B')).toContain(path)
      expect(opened).toEqual([])
      await ui.press('enter')
      expect(opened).toEqual([path])
    } finally { await ui.close() }
  })

  mounted(`Problems, extensions, preferences and terminal controls (ASCII=${ascii})`, async () => {
    if (ascii) process.env.OPENBUFF_ASCII = '1'
    const problems = new WorkspaceProblems(directory)
    problems.observeTaskOutput({ id: 't', revision: 1, cwd: directory, text: `src/a.ts:1:2: error: ${contents}`, truncated: false })
    const diagnostics = await mount(<WorkspaceProblemsScreen problems={problems} onClose={noop} />)
    try {
      const frame = await diagnostics.press('\x1b[B')
      expect(frame).toContain(ascii ? 'Problems | 1 matching' : '问题 · 1 项匹配')
      expect(frame).toContain(ascii ? '> Error | Task' : '› 错误 · 任务')
      expect(frame).toContain(contents)
      if (ascii) expect(frame.replace(contents, '')).not.toMatch(/[^\x00-\x7f]/u)
    } finally { await diagnostics.close() }
    const panels = [
      [<WorkspaceTaskTerminalScreen onClose={noop} />, 'Task terminals | this Openbuff process', '任务终端 · 当前 Openbuff 进程'],
      [<WorkspacePreferencesScreen onClose={noop} />, '> Theme:', '› 主题:'],
      [<WorkspaceKeymapScreen onClose={noop} />, '> Files | /files', '› 文件 · /files'],
      [<WorkspaceExtensionsScreen onClose={noop} host={{ directory, asciiFallback: false, onDiagnostics: noop, onInspect: noop, isActive: () => true }}
        report={{ directory, registry: createWorkspaceExtensionRegistry(), loaded: [], refused: [], hostApiVersion: 1, truncated: false }} />, 'Workspace extensions / API 1 / Esc Back', '工作区扩展 / API 1 / Esc 返回'],
    ] as const
    for (const [panel, fallback, translated] of panels) {
      const ui = await mount(panel)
      try {
        const frame = await ui.frame()
        expect(frame).toContain(ascii ? fallback : translated)
        if (ascii) expect(frame).not.toMatch(/[^\x00-\x7f]/u)
      } finally { await ui.close() }
    }
  })
}
