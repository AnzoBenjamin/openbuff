import { expect, spyOn, test } from 'bun:test'
import React from 'react'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { enableMapSet } from 'immer'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NativeError, NativeStatus, TextAttributes } from '@opentui/core'

import { evaluatePerformanceBudget } from '../workspace/workspace-release-hardening'
import { Chat } from '../chat'
import { initializeThemeStore, useThemeStore } from '../hooks/use-theme'
import { getCurrentChatId, getProjectRoot, setCurrentChatId, setProjectRoot } from '../project-files'
import { useChatStore } from '../state/chat-store'
import { usePermissionsStore } from '../state/permissions-store'
import { useOutputReaderStore } from '../state/output-reader-store'
import * as clients from '../utils/codebuff-client'
import * as readiness from '../utils/openbuff-provider'
import { drainPersistenceQueue } from '../utils/persistence-queue'
import { computeWorkspaceShellLayout, WorkspaceShell } from '../components/workspace/workspace-shell'
import { AskUserBridge } from '@codebuff/common/utils/ask-user-bridge'
import { buildHarnessApprovalPrompt } from '../utils/create-run-config'
import { getCommandApprovalOverride, setCommandApprovalMode } from '../utils/command-approvals'
import { createTextDocument } from '../utils/output-document'
import { openTaskTerminalHost } from '../workspace/task-terminal-host'
import { createWorkspaceReviewStore } from '../workspace/workspace-review'
import { readUiPreferences, saveReviewedUiPreferences } from '../utils/settings'
import { readWorkspaceKeymapSettings, saveReviewedWorkspaceKeymap } from '../utils/workspace-keymap-settings'
import * as relay from '../utils/local-coordination-relay'
import * as jobsClient from '../utils/worktree-jobs'
import type { ServedJobsSnapshot } from '@openbuff/sdk'

enableMapSet()
initializeThemeStore()
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test
const keys: Record<string, string> = { f1: '\x1bOP', f2: '\x1bOQ', f3: '\x1bOR', f4: '\x1bOS', f5: '\x1b[15~', f6: '\x1b[17~', f7: '\x1b[18~', f8: '\x1b[19~', f9: '\x1b[20~', f10: '\x1b[21~', f12: '\x1b[24~', down: '\x1b[B', enter: '\r', escape: '\x1b' }

async function captureWorkspaceFrame<T>(capture: () => T): Promise<T> {
  // A rendered frame may still be leased to native terminal output. Retry only
  // capture, not the keypress or the assertions, and fail if it never settles.
  for (let attempt = 1; ; attempt++) {
    try { return capture() }
    catch (error) {
      if (attempt >= 12 || !(error instanceof NativeError) || error.status !== NativeStatus.OutputBusy ||
        error.operation !== 'ot_session_acquire_buffer_lease') throw error
      await Bun.sleep(16)
    }
  }
}

test('workspace fixture retries only a transient native frame lease conflict', async () => {
  let captures = 0
  expect(await captureWorkspaceFrame(() => {
    if (++captures === 1) throw new NativeError('ot_session_acquire_buffer_lease', NativeStatus.OutputBusy)
    return 'captured frame'
  })).toBe('captured frame')
  expect(captures).toBe(2)
  const unexpected = new NativeError('different_operation', NativeStatus.OutputBusy)
  await expect(captureWorkspaceFrame(() => { throw unexpected })).rejects.toBe(unexpected)
})

const checkoutBranch = 'chrome-ref'

async function removeFixtureDirectory(directory: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(directory, { recursive: true, force: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || !['EACCES', 'EBUSY', 'EPERM'].includes(code ?? '') || attempt >= 9) throw error
      await Bun.sleep(50)
    }
  }
}

renderTest.each([[80, 24], [160, 40]] as const)('workspace clips both mounted panes at %ix%i', async (width, height) => {
  const { testRender } = await import('@opentui/react/test-utils')
  const layout = computeWorkspaceShellLayout(width, height, 'files')
  const setup = await testRender(
    <WorkspaceShell width={width} height={height} active="files" focus="content" content={<text wrapMode="none">{'W'.repeat(width * 2)}</text>}
      onNavigate={() => {}} onFocus={() => {}}>
      <text wrapMode="none">{'C'.repeat(width * 2)}</text>
    </WorkspaceShell>, { width, height })
  try {
    await setup.renderOnce()
    const view = (await captureWorkspaceFrame(() => setup.captureCharFrame())).split('\n')[1]
    expect(view).toBe('W'.repeat(layout.contentWidth) + (layout.docked ? ` ${'C'.repeat(layout.chatWidth)}` : ''))
  } finally { await React.act(async () => setup.renderer.destroy()) }
})

async function fixture(width = 160, height = 40, theme?: 'dark' | 'light', checkout?: 'local' | 'attached') {
  const temp = realpathSync(mkdtempSync(path.join(tmpdir(), 'ob-p0-shell-')))
  const root = path.join(temp, 'project')
  const config = path.join(temp, 'config')
  mkdirSync(root); mkdirSync(config)
  if (checkout) execFileSync('git', ['init', '--quiet', `--initial-branch=${checkoutBranch}`], { cwd: root })
  const configFile = path.join(config, 'openbuff.json')
  writeFileSync(configFile, JSON.stringify({ indexing: { enabled: false }, defaultModel: 'fixture/test',
    providers: { fixture: { type: 'openai-compatible', models: ['test'], baseURL: 'http://127.0.0.1:1/v1' } } }))
  writeFileSync(path.join(root, 'fixture.ts'), 'alpha source\nbeta source\ngamma source\n')
  const previousConfig = process.env.OPENBUFF_CONFIG_DIR
  const previousProvider = process.env.OPENBUFF_PROVIDER_CONFIG
  const previousChat = getCurrentChatId()
  let previousRoot: string | undefined
  try { previousRoot = getProjectRoot() } catch { /* No project initialized. */ }
  const previousAttach = clients.getAttachTarget()
  process.env.OPENBUFF_CONFIG_DIR = config
  process.env.OPENBUFF_PROVIDER_CONFIG = configFile
  setProjectRoot(root); setCurrentChatId('p0-fixture')
  clients.setAttachTarget(checkout === 'attached' ? { socketPath: path.join(temp, 'attached.sock') } : undefined)
  useChatStore.getState().reset()
  useChatStore.setState({ agentMode: 'DEFAULT' })
  usePermissionsStore.getState().close()
  useOutputReaderStore.getState().close()
  let clientCalls = 0
  const client = spyOn(clients, 'getCodebuffClient').mockImplementation(async () => { clientCalls++; throw new Error('Navigation must not send') })
  const ready = spyOn(readiness, 'getOpenbuffProviderReadiness').mockReturnValue({ ok: true })
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const { testRender } = await import('@opentui/react/test-utils')
  const previousTheme = useThemeStore.getState().theme.name
  if (theme) useThemeStore.getState().setThemeName(theme)
  let setup!: Awaited<ReturnType<typeof testRender>>
  await React.act(async () => {
    setup = await testRender(<QueryClientProvider client={query}><Chat authStatus="ok" continueChat={false}
      fileTree={[]} initialPrompt={null} inputRef={{ current: null }} headerContent={null} /></QueryClientProvider>, { width, height })
  })
  const frame = async () => {
    await React.act(async () => { await Bun.sleep(20); await setup.renderOnce() })
    return captureWorkspaceFrame(() => setup.captureCharFrame())
  }
  const press = async (...names: string[]) => {
    await React.act(async () => {
      for (const name of names) setup.mockInput.pressKey(keys[name] ?? name)
      await Bun.sleep(names.includes('escape') ? 50 : 10)
    })
    return frame()
  }
  const see = async (text: string, timeoutMs?: number) => {
    let output = ''
    const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs
    for (let attempt = 0; deadline === undefined ? attempt < 80 : performance.now() < deadline; attempt++) {
      output = await frame()
      if (output.includes(text)) return output
    }
    throw new Error(`Missing ${text}:\n${output}`)
  }
  const palette = async (search: string) => {
    await press('\x10'); await see('Search commands or files')
    await React.act(async () => setup.mockInput.pasteBracketedText(search))
    await press('enter')
  }
  const selectFile = async () => {
    await press('f2'); await see('fixture.ts')
    // Startup can create bounded index/log directories; selection is deliberate.
    for (let i = 0; i < 12 && !(await frame()).includes('› fixture.ts'); i++) await press('down')
    await press('enter'); await see('alpha source')
  }
  return { root, config, frame, press, see, palette, selectFile, setup, calls: () => clientCalls,
    close: async () => {
      await React.act(async () => setup.renderer.destroy())
      useThemeStore.getState().setThemeName(previousTheme)
      query.clear(); await drainPersistenceQueue()
      client.mockRestore(); ready.mockRestore(); clients.setAttachTarget(previousAttach)
      AskUserBridge.cancelAll()
      usePermissionsStore.getState().close(); useOutputReaderStore.getState().close(); useChatStore.getState().reset()
      if (previousRoot) setProjectRoot(previousRoot)
      setCurrentChatId(previousChat)
      if (previousConfig === undefined) delete process.env.OPENBUFF_CONFIG_DIR
      else process.env.OPENBUFF_CONFIG_DIR = previousConfig
      if (previousProvider === undefined) delete process.env.OPENBUFF_PROVIDER_CONFIG
      else process.env.OPENBUFF_PROVIDER_CONFIG = previousProvider
      await removeFixtureDirectory(temp)
    },
  }
}

renderTest('retained panes release keyboard listeners when focus moves', async () => {
  const screen = await fixture()
  const input = screen.setup.renderer.keyInput
  const count = () => input.listenerCount('keypress')
  const limit = input.getMaxListeners()
  const warnings: Error[] = []
  const capture = (warning: Error) => {
    if (warning.name === 'MaxListenersExceededWarning') warnings.push(warning)
  }
  process.on('warning', capture)
  try {
    await screen.frame()
    const chat = count()
    const paste = input.listenerCount('paste')
    expect(paste).toBeGreaterThan(0)
    await screen.press('f2'); await screen.see('fixture.ts')
    const files = count()
    expect(files).toBeLessThanOrEqual(limit)
    expect(input.listenerCount('paste')).toBeLessThan(paste)
    await screen.selectFile()
    expect(count()).toBe(files)
    for (let round = 0; round < 3; round++) {
      await screen.press('f3'); await screen.see('Local Changes')
      expect(count()).toBe(files)
      await screen.press('f2'); await screen.see('alpha source')
      expect(count()).toBe(files)
      await screen.press('f6'); await screen.see('Editor actions')
      expect(count()).toBeLessThanOrEqual(limit)
      await screen.press('f6')
      expect(count()).toBe(files)
      await screen.press('f5'); await screen.see('F5 Focus files')
      expect(count()).toBe(chat)
      expect(input.listenerCount('paste')).toBe(paste)
      await screen.press('f4')
      expect(count()).toBe(chat)
    }
    expect(input.getMaxListeners()).toBe(limit)
    expect(warnings).toEqual([])
  } finally {
    process.off('warning', capture)
    await screen.close()
  }
})

renderTest('workspace header shows one checkout in compact Chat and both wide docks', async () => {
  const screen = await fixture(54, 18, 'dark', 'local')
  const assertCheckout = (frame: string) => {
    const header = frame.split('\n', 1)[0]!
    expect(header).toContain(`project · ${checkoutBranch}`)
    for (const label of ['F4 Chat', 'F2 Files', 'F3 Changes']) expect(header).toContain(label)
    expect(frame.split(checkoutBranch)).toHaveLength(2)
    return header
  }
  const assertActive = async (label: string) => {
    const { lines } = await captureWorkspaceFrame(() => screen.setup.captureSpans())
    const span = lines[0]!.spans.find(({ text }) => text.includes(` ${label}`))
    expect((span?.attributes ?? 0) & TextAttributes.UNDERLINE).toBe(TextAttributes.UNDERLINE)
  }
  const clickNav = async (label: string) => {
    const header = (await screen.frame()).split('\n', 1)[0]!
    const column = header.indexOf(label)
    expect(column).toBeGreaterThanOrEqual(0)
    await React.act(async () => screen.setup.mockMouse.click(column, 0))
  }
  try {
    expect(assertCheckout(await screen.see(checkoutBranch))).not.toContain('F5')
    await assertActive('Chat')
    await React.act(async () => screen.setup.resize(36, 18))
    const compactHeader = (await screen.frame()).split('\n', 1)[0]!
    expect(compactHeader).toContain(`F4 F2 F3 │ project · ${checkoutBranch}`)
    await React.act(async () => screen.setup.resize(160, 40))
    await clickNav('F2 Files')
    expect(assertCheckout(await screen.see('fixture.ts'))).toContain('F5 Focus chat')
    await assertActive('Files')
    const { lines } = await captureWorkspaceFrame(() => screen.setup.captureSpans())
    expect(lines[0]!.spans[0]!.bg.toInts()[3]).toBe(255) // Inset shell chrome.
    expect(lines[1]!.spans[0]!.bg.toInts()[3]).toBe(0) // Browser gutter uses the terminal canvas.
    await screen.press('f6')
    await screen.see('Files actions')
    await screen.press('f6')
    await clickNav('F5 Focus chat')
    expect(assertCheckout(await screen.see('F5 Focus files'))).toContain('F5 Focus files')
    expect(await screen.press('f6')).not.toContain('Files actions')
    await screen.press('f3')
    expect(assertCheckout(await screen.see('Local Changes'))).toContain('F5 Focus chat')
    await assertActive('Changes')
    await screen.press('f4')
    expect(assertCheckout(await screen.frame())).not.toContain('F5')
    expect(screen.calls()).toBe(0)
  } finally { await screen.close() }
})

renderTest('attached workspace header does not represent the local checkout', async () => {
  const screen = await fixture(160, 40, 'light', 'attached')
  try {
    const frame = await screen.see('Server mode')
    const header = frame.split('\n', 1)[0]!
    expect(header).toContain('Attached session')
    expect(header).not.toContain(screen.root)
    expect(frame).not.toContain(checkoutBranch)
  } finally { await screen.close() }
})

renderTest.each((['dark', 'light'] as const).flatMap(theme =>
  [[60, 18], [80, 24], [100, 30], [120, 32], [160, 40]].map(([width, height]) => [theme, width!, height!] as const),
))('P0 keeps one chat and exact draft through Files / Changes in %s theme at %ix%i', async (theme, width, height) => {
  const screen = await fixture(width, height, theme)
  try {
    await React.act(async () => {
      useChatStore.getState().setInputValue({ text: 'before AFTER', cursorPosition: 7, lastEditDueToNav: false })
      useChatStore.getState().addPendingAttachment({ kind: 'text', id: 'kept', content: 'immutable evidence', preview: 'kept', charCount: 18 })
    })
    const session = useChatStore.getState().chatSessionId
    await screen.selectFile()
    await screen.press('v', 'down')
    expect(await screen.frame()).toContain('Selecting lines 1–2')
    await screen.press('f3'); await screen.see('Local Changes')
    await screen.press('f2')
    expect(await screen.frame()).toContain('Selecting lines 1–2')
    await screen.press('f4')
    expect(useChatStore.getState()).toMatchObject({ inputValue: 'before AFTER', cursorPosition: 7, chatSessionId: session })
    expect(useChatStore.getState().pendingAttachments.map(a => a.id)).toEqual(['kept'])
    await screen.press('X')
    expect(useChatStore.getState().inputValue).toBe('before XAFTER')
    await screen.press('f2')
    expect(await screen.frame()).toContain('Selecting lines 1–2')
    await screen.press('f8')
    await screen.see('Agents ·')
    await screen.press('escape')
    expect(await screen.frame()).toContain('Selecting lines 1–2')
    expect(screen.calls()).toBe(0)
    expect(computeWorkspaceShellLayout(width!, height!, 'files').docked).toBe(width === 160)
  } finally { await screen.close() }
}, 15_000)

renderTest('attached answer citations never read a same-name client file or offer it in Files', async () => {
  const ui = await fixture(100, 30, 'dark', 'attached')
  try {
    await React.act(async () => useChatStore.getState().setMessages([{ id: 'remote-answer', variant: 'ai', isComplete: true, content: 'Inspect `fixture.ts:2`.', timestamp: '' }]))
    await ui.palette('Answer citations'); await ui.see('Retained reads only')
    await ui.press('enter'); const view = await ui.see('Current source unavailable')
    expect(view).not.toContain('beta source'); expect(view).not.toContain('P Open current in Files')
    await ui.press('p'); expect(await ui.frame()).not.toContain('Read-only · fixture.ts')
    expect(ui.calls()).toBe(0)
  } finally { await ui.close() }
}, 15_000)

renderTest('answer citations prefer the answer capture, open the current file at its cited line, and return to the same draft', async () => {
  const ui = await fixture(100, 30)
  try {
    await React.act(async () => {
      useChatStore.getState().setMessages([{ id: 'cited-answer', variant: 'ai', isComplete: true, timestamp: '', content: '', blocks: [
        { type: 'tool', toolName: 'read_files', toolCallId: 'read-citation', input: {}, outputRaw: [{ type: 'json', value: { kind: 'read_files_result', version: 1, results: [
          { selector: 'range', path: 'fixture.ts', status: 'ok', complete: true, startLine: 3, endLine: 3, sourceContent: 'historical gamma' },
        ] } }] }, { type: 'text', content: 'Inspect `fixture.ts:3`, then fixture.ts:2.' },
      ] }])
      useChatStore.getState().setInputValue({ text: 'keep draft', cursorPosition: 5, lastEditDueToNav: false })
      useChatStore.getState().addPendingAttachment({ kind: 'text', id: 'kept-citation', content: 'held', preview: 'held', charCount: 4 })
    })
    await ui.palette('Answer citations'); await ui.see('Answer citations')
    await ui.press('enter'); await ui.see('historical gamma')
    expect(await ui.frame()).not.toContain('gamma source')
    await ui.press('escape'); await ui.press('down'); await ui.press('enter'); await ui.see('beta source')
    await ui.press('escape'); await ui.press('p'); await ui.see('Read-only · fixture.ts')
    expect(await ui.frame()).toMatch(/2\s+beta source/)
    await ui.see('E Edit') // Recovery admission can be asynchronous on native runners.
    expect(await ui.press('e')).toContain('Editing · fixture.ts')
    await ui.press('Z'); await ui.press('\x13')
    // Hosted Windows CAS and ACL verification can outlast the render-only polling budget.
    // Observe one save to settlement; never retry it or accept the intermediate Saving state.
    await ui.see('Saved · exact disk basis verified', 10_000)
    const { readFileSync } = await import('node:fs')
    expect(readFileSync(path.join(ui.root, 'fixture.ts'), 'utf8')).toBe('alpha source\nZbeta source\ngamma source\n')
    await ui.press('f4'); await ui.press('X')
    expect(useChatStore.getState().inputValue).toBe('keep Xdraft')
    expect(useChatStore.getState().pendingAttachments.map(item => item.id)).toEqual(['kept-citation'])
    expect(ui.calls()).toBe(0)
  } finally { await ui.close() }
}, 25_000)

renderTest('reviewed alternate navigation shortcuts apply in bare Chat and leave built-in routes intact', async () => {
  const ui = await fixture(90, 24)
  try {
    await React.act(async () => { saveReviewedUiPreferences(readUiPreferences(), { workboardShortcut: 'f1' }) })
    await ui.press('f1'); await ui.see('Workboard · project')
    await ui.press('escape'); await ui.press('f2'); await ui.see('Q Quick Open')
    expect(await ui.press('f1')).not.toContain('Workboard · project')
    await ui.press('f4'); await ui.press('f1'); await ui.see('Workboard · project')
    expect(ui.calls()).toBe(0)
  } finally { await ui.close() }
}, 15_000)

renderTest('admitting a worktree adds exact notes to Workboard without opening that worktree; replacement refuses', async () => {
  const ui = await fixture(115, 29)
  const external = path.join(ui.root, '..', 'other-tree')
  mkdirSync(external)
  const canonical = realpathSync.native(external)
  const store = createWorkspaceReviewStore(canonical, path.join(ui.root, '..', 'config', 'state', 'review-notes'))
  try {
    await React.act(async () => {
      await store.add({ path: 'shared.ts', revision: 'other-tree-basis', startLine: 2, endLine: 3, patch: '-old\n+new' }, 'Check the other tree')
      useChatStore.getState().setInputValue({ text: 'keep this draft', cursorPosition: 5, lastEditDueToNav: false })
    })
    await ui.press('f7'); await ui.see('B Workboard'); await ui.press('b'); await ui.see('Next needs me · none')
    await ui.press('d'); await ui.see('Worktree dock'); await ui.press('a'); await ui.see('absolute canonical path')
    await React.act(async () => ui.setup.mockInput.pasteBracketedText(canonical))
    await ui.press('enter'); await ui.see('Admit this worktree'); await ui.press('y')
    await ui.see('1 unresolved notes'); await ui.press('escape'); await ui.see('Review note: shared.ts')
    await ui.press('t'); await ui.see('Review notes')
    expect(useOutputReaderStore.getState().request?.document?.text).toContain('other-tree-basis')
    expect(getProjectRoot()).toBe(ui.root)
    await ui.press('escape'); await ui.see('Workboard · project')
    renameSync(external, external + '-retired'); mkdirSync(external)
    await ui.press('enter'); await ui.see('observation changed or is unavailable')
    expect(useOutputReaderStore.getState().request).toBeNull()
    await ui.press('f4'); await ui.press('X')
    expect(useChatStore.getState().inputValue).toBe('keep Xthis draft')
    expect(ui.calls()).toBe(0)
  } finally { await ui.close() }
}, 25_000)

renderTest('bare Chat dispatches reviewed chords, cancels on same-frame approval, and respects Off', async () => {
  const ui = await fixture(112, 28)
  try {
    await React.act(async () => {
      saveReviewedWorkspaceKeymap(readWorkspaceKeymapSettings(), { files: 'off', workboard: 'f12 b' })
      useChatStore.getState().setInputValue({ text: 'keep this', cursorPosition: 5, lastEditDueToNav: false })
    })
    expect(await ui.press('f2')).not.toContain('Q Quick Open')
    await ui.press('f12'); await ui.see('F12 … finish shortcut')
    await React.act(async () => { usePermissionsStore.getState().open(); usePermissionsStore.getState().close() })
    expect(await ui.press('b')).not.toContain('Workboard · project')
    expect(useChatStore.getState().inputValue).toBe('keep bthis')
    await ui.press('f12', 'b'); await ui.see('Workboard · project')
    expect(useChatStore.getState().inputValue).toBe('keep bthis')
    expect(ui.calls()).toBe(0)
  } finally { await ui.close() }
}, 20_000)

renderTest('Workboard inspects the exact unresolved note, pins it in this profile, and returns the unsent draft', async () => {
  const ui = await fixture(112, 30)
  const store = createWorkspaceReviewStore(ui.root, path.join(ui.root, '..', 'config', 'state', 'review-notes'))
  try {
    const note = await React.act(async () => store.add({ path: 'fixture.ts', revision: 'p9-note-fixture', startLine: 2, endLine: 3,
      patch: '-beta old\n+beta source' }, 'Check the beta line'))
    await React.act(async () => {
      useChatStore.getState().setInputValue({ text: 'p9 draft', cursorPosition: 3, lastEditDueToNav: false })
      useChatStore.getState().addPendingAttachment({ id: 'p9-keep', kind: 'text', content: 'keep', charCount: 4, preview: 'keep' })
    })
    await ui.press('f7'); await ui.see('B Workboard'); await ui.press('b')
    await ui.see('T Next needs me · Review note: fixture.ts')
    await ui.press('t'); expect((await ui.see('Review notes')).includes('Workboard ·')).toBe(false)
    expect(useOutputReaderStore.getState().request?.document?.text).toContain('p9-note-fixture')
    const notes = await React.act(async () => store.list())
    expect(notes.find(row => row.id === note.id)?.resolved).toBe(false)
    await ui.press('escape'); await ui.see('Next needs me · none')
    await ui.press('p'); await ui.see('Pins updated in this profile'); await ui.press('3'); await ui.see('1 results')
    expect(await ui.frame()).toContain('◆ Review note · fixture.ts')
    await ui.press('escape'); await ui.see('B Workboard'); await ui.press('escape'); await ui.press('X')
    expect(useChatStore.getState()).toMatchObject({ inputValue: 'p9 Xdraft', pendingAttachments: [{ id: 'p9-keep' }] })
    expect(ui.calls()).toBe(0)
  } finally { await ui.close() }
}, 20_000)

renderTest('Jobs opens an interactive terminal, captured compiler Problems, and exact source without submitting the draft', async () => {
  const ui = await fixture(112, 30)
  const enterText = async (text: string) => {
    await React.act(async () => { await ui.setup.mockInput.pasteBracketedText(text); ui.setup.mockInput.pressEnter() })
  }
  try {
    await React.act(async () => {
      useChatStore.getState().setInputValue({ text: 'keep this draft', cursorPosition: 5, lastEditDueToNav: false })
      useChatStore.getState().addPendingAttachment({ id: 'p8-kept', kind: 'text', content: 'kept', charCount: 4, preview: 'kept' })
    })
    await ui.press('f10'); await ui.see('T Task terminals'); await ui.press('t'); await ui.see('N New terminal')
    await ui.press('n'); await ui.see('Start a local interactive shell?'); await ui.press('enter')
    await ui.see('F6 Controls')
    await enterText('echo fixture.ts:2:3: error: P8_BUILD_CANARY')
    await ui.see('P8_BUILD_CANARY')
    await ui.press('f6'); await ui.see('Task terminal controls')
    await ui.press('down', 'down', 'down', 'enter')
    await ui.see('Problems · 1 matching')
    await ui.see('P8_BUILD_CANARY')
    await ui.press('down', 'd'); const preview = await ui.see('beta source')
    expect(preview).toContain('beta source'); expect(preview).toContain('not a match')
    await ui.press('escape'); await ui.see('Problems · 1 matching'); await ui.press('escape'); await ui.see('F6 Controls')
    await enterText('exit 7'); await ui.see('Exited (7)')
    await ui.press('f4'); await ui.press('X')
    expect(useChatStore.getState()).toMatchObject({ inputValue: 'keep Xthis draft', pendingAttachments: [{ id: 'p8-kept' }] })
    expect(ui.calls()).toBe(0)
  } finally { await openTaskTerminalHost(ui.root).close(); await ui.close() }
}, 25_000)

renderTest.each(['attached', 'PLAN'] as const)('interactive local shell is not offered for %s', async scope => {
  const ui = await fixture(80, 24, 'dark', scope === 'attached' ? 'attached' : undefined)
  try {
    if (scope === 'PLAN') await React.act(async () => useChatStore.setState({ agentMode: 'PLAN' }))
    await ui.press('f10'); await ui.see('T Task terminals'); await ui.press('t')
    await ui.see(scope === 'PLAN' ? 'unavailable in PLAN' : 'No local shell is opened')
    expect(await ui.press('n', 'enter')).not.toContain('Start a local interactive shell?')
    // Attached Jobs may read its authenticated seat; those observations are not submissions.
    if (scope === 'PLAN') expect(ui.calls()).toBe(0)
  } finally { await ui.close() }
}, 15_000)

renderTest('dirty editor close uses Cancel and Keep recovery without writing source or sending a prompt', async () => {
  const screen = await fixture(100, 30)
  try {
    await screen.selectFile()
    // Recovery initializes asynchronously on the real host. Enter edit mode
    // only once its capability is ready, before sending any source keystrokes.
    let output = ''
    for (let attempt = 0; attempt < 160; attempt++) {
      output = await screen.press('e')
      if (output.includes('Editing ·')) break
      if (output.includes('Recovery unavailable;')) throw new Error(output)
    }
    expect(output).toContain('Editing ·')
    await screen.press('X'); await screen.press('escape')
    expect(await screen.see('Modified')).toContain('fixture.ts*')
    await screen.press('\x17')
    await screen.see('Modified editor buffers')
    await screen.press('c')
    expect(await screen.see('Read-only · fixture.ts')).toContain('Xalpha source')
    await screen.press('\x17')
    await screen.see('Modified editor buffers')
    await screen.press('k')
    await screen.see('No open files')
    expect(screen.calls()).toBe(0)
    const { readFileSync } = await import('node:fs')
    expect(readFileSync(path.join(screen.root, 'fixture.ts'), 'utf8')).toBe('alpha source\nbeta source\ngamma source\n')
  } finally { await screen.close() }
}, 15_000)

renderTest('P0 approval/question preemption and resize restore the exact source selection and dock focus', async () => {
  const screen = await fixture()
  try {
    await React.act(async () => useChatStore.getState().setInputValue({ text: 'retained draft', cursorPosition: 3, lastEditDueToNav: false }))
    await screen.selectFile(); await screen.press('v', 'down')
    for (const decision of ['question', 'approval', 'permissions'] as const) {
      const approvalRequest = { action: 'arbitrary-code' as const, target: 'P0 exact command', commandHash: 'fixture', risk: 'high' as const, reason: 'P0 approval fixture' }
      let approval: Promise<unknown> | undefined
      if (decision === 'question') await screen.press('i')
      const retainedReader = useOutputReaderStore.getState().request
      await React.act(async () => {
        if (decision === 'question') useChatStore.getState().setAskUserState({ toolCallId: 'exact-question',
          questions: [{ question: 'P0 exact question', options: ['Yes', 'No'] }], selectedAnswers: [-1], otherTexts: [''] })
        else if (decision === 'approval') approval = AskUserBridge.request('harness-approval', [buildHarnessApprovalPrompt(approvalRequest)])
        else usePermissionsStore.getState().open()
      })
      await screen.see(decision === 'question' ? 'P0 exact question' : decision === 'approval' ? 'P0 exact command' : 'Permissions')
      await screen.press('f3', 'f4') // A decision owns these keys; no route mutation.
      await React.act(async () => {
        if (decision === 'question') useChatStore.getState().setAskUserState(null)
        else if (decision === 'approval') AskUserBridge.submit({ answers: [{ selectedOption: 'Deny' }] }, AskUserBridge.getPendingRequest()?.requestId)
        else usePermissionsStore.getState().close()
      })
      if (approval) expect(await approval).toEqual({ answers: [{ selectedOption: 'Deny' }] })
      if (retainedReader) {
        expect(useOutputReaderStore.getState().request).toBe(retainedReader)
        await screen.press('escape')
      }
      expect(await screen.frame()).toContain('Selecting lines 1–2')
    }
    for (const [width, height] of [[60, 18], [80, 24], [100, 30], [120, 32], [160, 40]]) {
      await React.act(async () => screen.setup.resize(width!, height!))
      expect(await screen.frame()).toContain('Selecting lines 1–2')
    }
    await screen.press('f5')
    await React.act(async () => {
      useChatStore.getState().setAskUserState({ toolCallId: 'same-frame-question',
        questions: [{ question: 'Same-frame P0 decision', options: ['Yes', 'No'] }], selectedAnswers: [-1], otherTexts: [''] })
      screen.setup.mockInput.pressEnter()
    })
    await screen.see('Same-frame P0 decision')
    expect(screen.calls()).toBe(0)
    expect(useChatStore.getState().inputValue).toBe('retained draft')
    await React.act(async () => useChatStore.getState().setAskUserState(null))
    await screen.press('Z')
    expect(useChatStore.getState().inputValue).toBe('retZained draft')
    await screen.press('\x10')
    await screen.see('Search commands or files')
    await screen.press('escape')
    expect(await screen.frame()).toContain('Selecting lines 1–2')
    expect(useChatStore.getState().inputValue).toBe('retZained draft')
    await screen.press('f5', 'a')
    expect(useChatStore.getState().pendingAttachments).toHaveLength(1)
    expect(screen.calls()).toBe(0)
  } finally { await screen.close() }
}, 15_000)

function ask(question: string) {
  useChatStore.getState().setAskUserState({ toolCallId: question,
    questions: [{ question, options: ['Yes', 'No'] }], selectedAnswers: [-1], otherTexts: [''] })
}

renderTest('same-frame decision blocks attachment removal, selection and close; returns to the exact attachment', async () => {
  const screen = await fixture()
  try {
    await React.act(async () => {
      for (const id of ['first', 'second']) {
        useChatStore.getState().addPendingAttachment({ kind: 'text', id, content: id, preview: id, charCount: id.length })
      }
    })
    await screen.palette('Attachments')
    await screen.see('Composer attachments · 1/2')
    await screen.press('down')
    await screen.see('› Text · second')
    await React.act(async () => {
      ask('Attachment preemption question')
      for (const key of ['x', '\x1b[A', keys.escape!]) screen.setup.mockInput.pressKey(key)
    })
    expect(await screen.see('Attachment preemption question')).not.toContain('Composer attachments')
    expect(useChatStore.getState().pendingAttachments.map(a => a.id)).toEqual(['first', 'second'])
    await React.act(async () => useChatStore.getState().setAskUserState(null))
    expect(await screen.see('Composer attachments · 2/2')).toContain('› Text · second')
    await screen.press('x')
    expect(useChatStore.getState().pendingAttachments.map(a => a.id)).toEqual(['first'])
  } finally { await screen.close() }
})

renderTest('same-frame decision blocks queue editor paste and save, preserving its unsaved text and cursor', async () => {
  const screen = await fixture()
  try {
    await React.act(async () => {
      const store = useChatStore.getState()
      store.setIsChainInProgress(true)
      store.setInputValue({ text: 'queued original', cursorPosition: 15, lastEditDueToNav: false })
    })
    await screen.press('enter')
    await screen.palette('Work queue')
    await screen.see('Work queue · 1 prompts')
    await screen.press('e')
    await screen.press('!')
    await screen.press('\x1b[D')
    await screen.see('Enter saves · Shift+Enter newline')
    await React.act(async () => {
      ask('Queue preemption question')
      screen.setup.mockInput.pressKey('X')
      screen.setup.mockInput.pressEnter()
    })
    expect(await screen.see('Queue preemption question')).not.toContain('Work queue')
    await React.act(async () => useChatStore.getState().setAskUserState(null))
    await screen.see('Enter saves · Shift+Enter newline')
    await screen.press('Y', 'enter')
    expect(await screen.see('Queued prompt saved')).toContain('queued originalY!')
    expect(screen.calls()).toBe(0)
  } finally { await screen.close() }
})

renderTest('same-frame decision blocks reader navigation and close, preserving its position', async () => {
  const screen = await fixture()
  try {
    await React.act(async () => useOutputReaderStore.getState().open({ document: createTextDocument({
      id: 'shell-focus-reader', title: 'Focus test reader', text: 'first\nsecond\nthird',
    }) }))
    const retained = useOutputReaderStore.getState().request
    await screen.press('down')
    await screen.see('Line 2/3')
    await React.act(async () => {
      ask('Reader preemption question')
      screen.setup.mockInput.pressArrow('down')
      screen.setup.mockInput.pressEscape()
    })
    expect(await screen.see('Reader preemption question')).not.toContain('Focus test reader')
    expect(useOutputReaderStore.getState().request).toBe(retained)
    await React.act(async () => useChatStore.getState().setAskUserState(null))
    expect(await screen.see('Focus test reader')).toContain('Line 2/3')
    await screen.press('escape')
    expect(useOutputReaderStore.getState().request).toBeNull()
  } finally { await screen.close() }
})

renderTest('approval visually and financially independent of Permissions, then restores its exact selection', async () => {
  const screen = await fixture()
  const previousMode = getCommandApprovalOverride()
  try {
    setCommandApprovalMode(undefined)
    await React.act(async () => usePermissionsStore.getState().open())
    await screen.see('Permissions')
    expect(await screen.press('\x1b[A')).toContain('› Allow all')
    const request = { action: 'arbitrary-code' as const, target: 'Exact shell focus command', commandHash: 'fixture', risk: 'high' as const, reason: 'Approval fixture' }
    let response!: Promise<unknown>
    await React.act(async () => {
      response = AskUserBridge.request('harness-approval', [buildHarnessApprovalPrompt(request)], undefined, request)
      screen.setup.mockInput.pressEnter() // Must not apply the previously focused Allow all choice.
    })
    expect(getCommandApprovalOverride()).toBeUndefined()
    expect((await screen.see(request.target))).not.toContain('Permissions')
    await screen.press('down')
    await screen.press('enter')
    expect(AskUserBridge.getPendingRequest()).not.toBeNull()
    await screen.press('\t')
    await screen.press('enter')
    expect(AskUserBridge.getPendingRequest()).toBeNull()
    expect(await response).toEqual({ answers: [{ questionIndex: 0, selectedOption: 'Deny' }] })
    expect(await screen.see('Permissions')).toContain('› Allow all')
    expect(getCommandApprovalOverride()).toBeUndefined()
    await screen.press('enter')
    expect(getCommandApprovalOverride()).toBe('allow-all')
    expect(usePermissionsStore.getState().isOpen).toBe(false)
  } finally { setCommandApprovalMode(previousMode); await screen.close() }
})

renderTest('F9 pages older Jobs output and only opens Extensions from bare Chat', async () => {
  const screen = await fixture()
  const snapshot: ServedJobsSnapshot = { generation: crypto.randomUUID(), revision: 1, omitted: 0, receipts: [],
    jobs: [{ jobId: 'shell-job', label: 'Focus test job', state: 'running', runId: 'run', agentId: 'builder', createdAt: 1, canStop: false }] }
  const shared = spyOn(relay, 'hasStandaloneCoordination').mockReturnValue(true)
  const cursor = { sequence: 1, offset: 0 }
  const requests: unknown[] = []
  const service = spyOn(jobsClient, 'sharedWorktreeJobsClient').mockReturnValue({
    getViewer: async () => { throw new Error('Unused viewer') },
    close: async () => {},
    jobs: async (request, options) => {
      if (request.op === 'snapshot') return { status: 'ok', snapshot }
      if (request.op === 'wait') return new Promise(resolve => {
        options?.signal?.addEventListener('abort', () => resolve({ status: 'unavailable' }), { once: true })
      })
      if (request.op === 'output') {
        requests.push(request.before)
        return { status: 'output', output: request.before ? { text: 'Older fixture output', truncated: false }
          : { text: 'Tail fixture output', truncated: true, nextBefore: cursor } }
      }
      return { status: 'unavailable' }
    },
  })
  try {
    await screen.press('f9'); await screen.see('Extensions')
    await screen.press('escape')
    await screen.press('f10'); await screen.see('Focus test job')
    await screen.press('enter'); await screen.see('F9 older output')
    await screen.press('f9'); await screen.see('Older fixture output')
    expect(requests).toEqual([undefined, cursor])
    await screen.press('escape'); await screen.see('Live snapshot')
    expect(screen.calls()).toBe(0)
  } finally { await screen.close(); service.mockRestore(); shared.mockRestore() }
})

renderTest('F9 workspace manifests open Problems through Chat with the ASCII header enabled', async () => {
  const previous = process.env.OPENBUFF_ASCII
  process.env.OPENBUFF_ASCII = '1'
  const screen = await fixture(120, 32, 'light', 'local').finally(() => {
    if (previous === undefined) delete process.env.OPENBUFF_ASCII
    else process.env.OPENBUFF_ASCII = previous
  })
  try {
    const directory = path.join(screen.config, 'workspace-extensions')
    mkdirSync(directory)
    writeFileSync(path.join(directory, 'sample.extension.json'), JSON.stringify({
      id: 'fixture', name: 'Demo', minApiVersion: 1, maxApiVersion: 1, requestedCapabilities: ['diagnostics'],
      diagnostics: [{ path: 'fixture.ts', line: 2, severity: 'warning', message: 'Captured example' }],
    }))
    expect((await screen.see(checkoutBranch)).split('\n')[0]).toContain('| project / chrome-ref')
    await screen.press('f9'); await screen.see('W Workspace')
    await screen.press('w'); await screen.see('P Problems')
    await screen.press('p'); await screen.see('Captured example')
    expect(screen.calls()).toBe(0)
  } finally { await screen.close() }
})

renderTest(
  'workspace mounted input-to-frame budgets with and without incoming output', async () => {
    const screen = await fixture()
    try {
      writeFileSync(path.join(screen.root, 'next.ts'), 'next content')
      await screen.press('f2'); await screen.see('next.ts')
      for (let i = 0; i < 12 && !(await screen.frame()).includes('› fixture.ts'); i++) await screen.press('down')
      const measure = process.env.OPENBUFF_WORKSPACE_BENCHMARKS === '1'
      for (const stream of [false, true]) {
        const samples: number[] = []
        for (let i = 0; i < (measure ? 40 : 4); i++) {
          const start = performance.now()
          await React.act(async () => {
            if (stream) useChatStore.getState().setMessages([{
              id: 'stream', timestamp: '', variant: 'ai', isComplete: false,
              content: 'progress '+i, blocks: [
                { type: 'text', content: 'progress '+i },
                { type: 'tool', toolName: 'run_terminal_command', toolCallId: 'log', input: {},
                  outputRaw: [{ type: 'json', value: { stdout: 'fixture log\n'.repeat(500) + i } }] },
              ],
            }])
            screen.setup.mockInput.pressKey(i % 2 ? '\x1b[A' : '\x1b[B')
          })
          await React.act(async () => screen.setup.renderOnce())
          const frame = await captureWorkspaceFrame(() => screen.setup.captureCharFrame())
          samples.push(performance.now() - start)
          expect(frame).toContain(i % 2 ? '› fixture.ts' : '› next.ts')
        }
        if (!measure) continue
        const receipt = evaluatePerformanceBudget(samples, {
          metric: stream ? 'mounted-files-with-output' : 'mounted-files', p95MaxMs: stream ? 100 : 50,
        })
        console.log(JSON.stringify({ ...receipt, platform: process.platform, bun: Bun.version }))
        expect(receipt.passed).toBe(true)
      }
    } finally { await screen.close() }
  }, 30000)
