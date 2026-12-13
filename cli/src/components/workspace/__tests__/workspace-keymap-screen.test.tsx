import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'

import { useChatStore } from '../../../state/chat-store'
import { initializeThemeStore } from '../../../hooks/use-theme'
import { usePermissionsStore } from '../../../state/permissions-store'
import { WORKSPACE_COMMANDS, type WorkspaceCommandId } from '../../../utils/workspace-command-keymap'
import { readWorkspaceKeymapSettings, saveReviewedWorkspaceKeymap } from '../../../utils/workspace-keymap-settings'
import { WorkspaceKeymapScreen } from '../workspace-keymap-screen'

initializeThemeStore()
// The canonical unit schedule imports (but skips) this fixture with production React.
const { act } = React
const mounted = process.env.NODE_ENV === 'production' ? test.skip : test
const commands = Object.keys(WORKSPACE_COMMANDS) as WorkspaceCommandId[]
const first = commands[0]!
const second = commands[1]!
const enter = 'RETURN'
const escape = 'ESCAPE'

async function mount(seed?: WorkspaceCommandId) {
  const { testRender } = await import('@opentui/react/test-utils')
  const root = mkdtempSync(join(tmpdir(), 'openbuff-keymap-screen-'))
  const previousConfig = process.env.OPENBUFF_CONFIG_DIR
  const previousQuestion = useChatStore.getState().askUserState
  const previousPermissions = usePermissionsStore.getState().isOpen
  process.env.OPENBUFF_CONFIG_DIR = root
  let owner = true
  let closed = 0
  const restore = () => {
    useChatStore.getState().setAskUserState(previousQuestion)
    usePermissionsStore.setState({ isOpen: previousPermissions })
    if (previousConfig === undefined) delete process.env.OPENBUFF_CONFIG_DIR
    else process.env.OPENBUFF_CONFIG_DIR = previousConfig
    rmSync(root, { recursive: true, force: true })
  }
  try {
    if (seed) saveReviewedWorkspaceKeymap(readWorkspaceKeymapSettings(), { [seed]: 'off' })
    const ui = await act(async () => testRender(
      <WorkspaceKeymapScreen isInputActive={() => owner} onClose={() => { closed++ }} />,
      { width: 60, height: 18 },
    ))
    const frame = async () => {
      await act(async () => ui.renderOnce())
      return ui.captureCharFrame()
    }
    const batch = async (fn: (input: typeof ui.mockInput) => void) => {
      await act(async () => { fn(ui.mockInput) })
      return frame()
    }
    const press = async (...keys: string[]) => {
      await act(async () => {
        for (const key of keys) {
          ui.mockInput.pressKey(key)
          if (key === escape) await Bun.sleep(70)
        }
      })
      return frame()
    }
    return {
      frame, batch, press,
      saved: () => readWorkspaceKeymapSettings(),
      hasFile: () => existsSync(join(root, 'settings.json')),
      own: (value: boolean) => { owner = value },
      closed: () => closed,
      select: (id: WorkspaceCommandId) => press('HOME', ...Array<string>(commands.indexOf(id)).fill('ARROW_DOWN')),
      click: async (target: string) => {
        const lines = (await frame()).split('\n')
        const y = lines.findIndex(line => line.includes(target))
        expect(y).toBeGreaterThanOrEqual(0)
        await act(async () => ui.mockMouse.click(lines[y]!.indexOf(target), y))
        return frame()
      },
      close: async () => {
        try { await act(async () => ui.renderer.destroy()) }
        finally { restore() }
      },
    }
  } catch (error) {
    restore()
    throw error
  }
}

mounted('Enter stages a captured chord, but only explicit review confirmation writes', async () => {
  const screen = await mount()
  try {
    expect(await screen.frame()).toContain('Bare Chat')
    expect(await screen.press(enter)).toContain(`Capture: ${WORKSPACE_COMMANDS[first].label}`)
    expect(await screen.press('F1', 'a')).toContain('Proposal: F1 A')
    expect(screen.hasFile()).toBe(false)
    expect(await screen.press(enter)).toContain('Pending: F1 A')
    expect(screen.hasFile()).toBe(false)
    const review = await screen.press('r')
    expect(review).toContain('Review changes')
    expect(review).toContain(`${WORKSPACE_COMMANDS[first].label}: Inherit → F1 A`)
    await screen.press(enter)
    expect(screen.hasFile()).toBe(false)
    expect(await screen.click('Y Save changes')).toContain('Keymap saved.')
    expect(screen.saved().overrides).toEqual({ [first]: 'f1 a' })
  } finally { await screen.close() }
})

mounted('keymap shows command routes and captures printable chord suffixes from the registry', async () => {
  const screen = await mount()
  try {
    expect(await screen.frame()).toContain('/files')
    expect(await screen.select('dock')).toContain('Worktree dock')
    expect(await screen.press(enter, 'F12', '/')).toContain('Proposal: F12 /')
    await screen.press(enter, 'r')
    await screen.press('y')
    expect(screen.saved().bindings.dock).toBe('f12 /')
  } finally { await screen.close() }
})

mounted('prefix overlap and unsafe keys are visible and cannot be saved', async () => {
  const screen = await mount()
  try {
    await screen.press(enter, 'F1', enter)
    await screen.select(second)
    await screen.press(enter, 'F1', 'a', enter)
    const collision = await screen.press('r')
    expect(collision).toMatch(/overlap|conflict|collision/i)
    expect(collision).not.toContain('Y Save changes')
    await screen.press('y')
    expect(screen.hasFile()).toBe(false)
    await screen.press(escape)
    await screen.press(enter, 'F5', enter)
    const unsafe = await screen.press('r')
    expect(unsafe).toMatch(/F5.+(?:unsafe|reserved)|(?:unsafe|reserved).+F5/i)
    expect(unsafe).not.toContain('Y Save changes')
    await screen.press('y')
    expect(screen.hasFile()).toBe(false)
  } finally { await screen.close() }
})

mounted('same-frame Questions and Permissions preempt an armed review without losing the draft', async () => {
  const screen = await mount()
  try {
    await screen.press(enter, 'F1', enter, 'r')
    const interruptedBy = [
      () => {
        const { setAskUserState } = useChatStore.getState()
        setAskUserState({ toolCallId: 'question', questions: [], selectedAnswers: [], otherTexts: [] })
        setAskUserState(null)
      },
      () => { usePermissionsStore.getState().open(); usePermissionsStore.getState().close() },
    ]
    for (const interrupt of interruptedBy) {
      expect(await screen.frame()).toContain('Y Save changes')
      const resumed = await screen.batch(input => { interrupt(); input.pressKey('y') })
      expect(resumed).not.toContain('Y Save changes')
      expect(resumed).toContain('Pending: F1')
      expect(screen.hasFile()).toBe(false)
      await screen.press('r')
    }
    screen.own(false)
    await screen.press('y')
    expect(screen.hasFile()).toBe(false)
    screen.own(true)
    await screen.press('r', 'y')
    if (!screen.hasFile()) await screen.press('y')
    expect(screen.saved().overrides).toEqual({ [first]: 'f1' })
  } finally { await screen.close() }
})

mounted('Inherit removes an explicit Off; paging and Escape keep the controls reachable at 60x18', async () => {
  const last = commands.at(-1)!
  const screen = await mount(last)
  try {
    expect(await screen.press('END')).toContain(`› ${WORKSPACE_COMMANDS[last].label}`)
    expect(await screen.press(enter, 'F1', escape)).toContain('Enter Capture')
    expect(screen.closed()).toBe(0)
    expect(await screen.click('I Inherit')).toContain('Pending: Inherit')
    expect(await screen.click('R Review changes')).toContain(`${WORKSPACE_COMMANDS[last].label}: Off → Inherit`)
    await screen.press(escape)
    expect(screen.closed()).toBe(0)
    expect(screen.saved().overrides[last]).toBe('off')
    await screen.press('r')
    await screen.press('y')
    expect(screen.saved().overrides[last]).toBeUndefined()
    await screen.press(escape)
    expect(screen.closed()).toBe(1)
  } finally { await screen.close() }
})
