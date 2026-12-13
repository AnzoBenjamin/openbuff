import { expect, spyOn, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'

import { useClipboard } from '../../../hooks/use-clipboard'
import {
  initializeThemeStore,
  refreshThemeFromPreferences,
  useThemeStore,
} from '../../../hooks/use-theme'
import { useChatStore } from '../../../state/chat-store'
import { loadSettings } from '../../../utils/settings'
import { getAttachTarget, setAttachTarget } from '../../../utils/codebuff-client'
import * as clipboard from '../../../utils/clipboard'
import { WorkspacePreferencesScreen } from '../workspace-preferences-screen'

const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test
const down = '\x1b[B',
  backspace = '\x7f'

async function mount({
  initial,
  theme,
  useLiveClipboard = false,
}: { initial?: string; theme?: string; useLiveClipboard?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'openbuff-preferences-screen-'))
  const file = join(root, 'settings.json')
  if (initial !== undefined) writeFileSync(file, initial)
  const prior = {
    OPENBUFF_CONFIG_DIR: process.env.OPENBUFF_CONFIG_DIR,
    OPEN_TUI_THEME: process.env.OPEN_TUI_THEME,
    OPENTUI_THEME: process.env.OPENTUI_THEME,
  }
  process.env.OPENBUFF_CONFIG_DIR = root
  delete process.env.OPENTUI_THEME
  if (theme === undefined) delete process.env.OPEN_TUI_THEME
  else process.env.OPEN_TUI_THEME = theme
  initializeThemeStore()
  const previousTheme = useThemeStore.getState().theme.name
  refreshThemeFromPreferences()
  let closed = 0,
    owns = true
  let suspend!: (value: boolean) => void
  const { testRender } = await import('@opentui/react/test-utils')
  function ClipboardListener() {
    useClipboard()
    return null
  }
  function Harness() {
    const [suspended, setSuspended] = React.useState(false)
    suspend = setSuspended
    return (
      <>
        {useLiveClipboard && <ClipboardListener />}
        <WorkspacePreferencesScreen
          suspended={suspended}
          isInputActive={() => owns}
          onClose={() => {
            closed++
          }}
        />
      </>
    )
  }
  const renderer = await React.act(async () =>
    testRender(<Harness />, { width: 60, height: 18 }),
  )
  const frame = async () => {
    await React.act(async () => renderer.renderOnce())
    return renderer.captureCharFrame()
  }
  return {
    frame,
    file,
    closed: () => closed,
    own: (value: boolean) => {
      owns = value
    },
    suspend: (value: boolean) => React.act(async () => suspend(value)),
    press: async (...keys: string[]) => {
      await React.act(async () => {
        for (const key of keys) {
          if (key === 'enter') renderer.mockInput.pressEnter()
          else if (key === 'escape') {
            renderer.mockInput.pressEscape()
            await Bun.sleep(70)
          } else renderer.mockInput.pressKey(key)
        }
      })
      return frame()
    },
    click: async (target: string) => {
      const lines = (await frame()).split('\n'),
        y = lines.findIndex((line) => line.includes(target))
      expect(y).toBeGreaterThanOrEqual(0)
      await React.act(async () =>
        renderer.mockMouse.click(lines[y]!.indexOf(target), y),
      )
      return frame()
    },
    select: (text: string) =>
      React.act(async () => renderer.renderer.emit('selection', text)),
    close: async () => {
      await React.act(async () => renderer.renderer.destroy())
      useThemeStore.getState().setThemeName(previousTheme)
      for (const [key, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      rmSync(root, { recursive: true, force: true })
    },
  }
}

renderTest(
  'draft is inert until its explicit review is saved, then theme and copy apply live',
  async () => {
    const screen = await mount({ useLiveClipboard: true })
    const initialTheme = useThemeStore.getState().theme.name
    const copied = spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(
      undefined,
    )
    try {
      const initial = await screen.frame()
      expect(initial).toContain('Theme: System (default)')
      expect(initial).toContain('Effective: Chat · Default: Chat')
      expect(initial).toContain('Effective: On · Default: On')
      expect(existsSync(screen.file)).toBe(false)
      await screen.press(initialTheme === 'dark' ? '\x1b[D' : '\x1b[C')
      await screen.press(down)
      await screen.press('enter')
      await screen.press(down)
      await screen.press('enter')
      await screen.press(down, down, down, down, down)
      const review = await screen.press('enter')
      expect(review).toContain('Review changes to settings.json')
      expect(review).toContain('Startup landing: Chat → Workspace')
      expect(review).toContain('Auto-copy selection: On → Off')
      expect(useThemeStore.getState().theme.name).toBe(initialTheme)
      expect(existsSync(screen.file)).toBe(false)
      await screen.press('enter', 'enter')
      expect(existsSync(screen.file)).toBe(false)
      screen.own(false)
      await screen.press('y', 'escape')
      expect(existsSync(screen.file)).toBe(false)
      expect(screen.closed()).toBe(0)
      screen.own(true)
      await screen.suspend(true)
      await screen.press('y')
      expect(existsSync(screen.file)).toBe(false)
      await screen.suspend(false)
      await screen.press('y')
      expect(existsSync(screen.file)).toBe(false)
      // A higher-priority view cancels confirmation, not the editable settings draft.
      await screen.click('Review changes')
      await screen.select('selected but must not copy')
      expect(await screen.press('y')).toContain(
        'Startup applies on the next idle local launch.',
      )
      expect(useThemeStore.getState().theme.name).toBe(
        initialTheme === 'dark' ? 'light' : 'dark',
      )
      expect(JSON.parse(readFileSync(screen.file, 'utf8'))).toMatchObject({
        landingView: 'workspace',
        autoCopySelection: false,
      })
      await screen.select('new selection after opt-out')
      await React.act(async () => {
        await Bun.sleep(280)
      })
      expect(copied).not.toHaveBeenCalled()
    } finally {
      copied.mockRestore()
      await screen.close()
    }
  },
)

renderTest(
  'theme override is visible and a reviewed stale edit does not write',
  async () => {
    const screen = await mount({
      initial: '{"theme":"dark","keep":true}',
      theme: 'LIGHT',
    })
    try {
      expect(await screen.frame()).toContain(
        'Theme override: OPEN_TUI_THEME=light',
      )
      expect(await screen.frame()).toContain(
        'Effective: Light · Default: System',
      )
      await screen.click('Theme: Dark (profile)')
      const preview = await screen.click('Review changes')
      expect(preview).toContain('Theme: Dark → Light')
      expect(preview).toContain('Theme override: OPEN_TUI_THEME=light')
      writeFileSync(screen.file, '{"theme":"dark","keep":false}')
      expect(await screen.press('y')).toContain(
        'Settings changed on disk. Reload and review again.',
      )
      expect(readFileSync(screen.file, 'utf8')).toBe(
        '{"theme":"dark","keep":false}',
      )
      await screen.press('r')
      await screen.click('Theme: Dark (profile)')
      await screen.click('Review changes')
      await screen.press('escape')
      expect(readFileSync(screen.file, 'utf8')).toBe(
        '{"theme":"dark","keep":false}',
      )
      expect(screen.closed()).toBe(0)
      await screen.click('Theme: Light (pending)')
      await screen.click('Review changes')
      expect(await screen.click('Y Save changes')).toContain(
        'Effective: Light · Default: System',
      )
      expect(JSON.parse(readFileSync(screen.file, 'utf8'))).toEqual({
        theme: 'system',
        keep: false,
      })
      await screen.press('escape')
      expect(screen.closed()).toBe(1)
    } finally {
      await screen.close()
    }
  },
)

renderTest('preference search previews session changes and distinguishes inherit from explicit reset', async () => {
  const initial = '{"workspaceChatPercent":40,"editorWrap":true}'
  const screen = await mount({ initial })
  try {
    expect(await screen.press('g')).toContain('Session')
    await screen.press('/')
    const results = await screen.press('l', 'a', 'y', 'o', 'u', 't')
    expect(results).toContain('Chat width: 40% (profile)')
    expect(results).not.toContain('Editor wrap')
    await screen.press('enter')
    const preview = await screen.press('enter')
    expect(preview).toContain('Preview')
    expect(preview).toContain('25%')
    expect(loadSettings().workspaceChatPercent).toBe(40)
    expect(await screen.press('s')).toContain('Review session changes')
    await screen.press('escape')
    expect(loadSettings().workspaceChatPercent).toBe(40)
    await screen.press('s')
    expect(await screen.press('y')).toContain('Chat width: 25% (session)')
    expect(loadSettings().workspaceChatPercent).toBe(25)
    await screen.press('d')
    await screen.press('s')
    await screen.press('y')
    expect(loadSettings().workspaceChatPercent).toBe(32)
    await screen.press('i')
    expect(await screen.press('s')).toContain('Inherit')
    expect(await screen.press('y')).toContain('Chat width: 40% (profile)')
    expect(loadSettings().workspaceChatPercent).toBe(40)
    expect(readFileSync(screen.file, 'utf8')).toBe(initial)
  } finally { await screen.close() }
})

renderTest('settings preview catches chord overlaps and shows the effective keymap origin', async () => {
  const initial = '{"workspaceKeymap":{"dock":"f12 c","problems":"f11"}}'
  const screen = await mount({ initial })
  try {
    expect(await screen.frame()).toContain('Effective: F11 · Default: Off · keymap')
    await screen.press(down, down, down)
    expect(await screen.press('\x1b[D')).toContain('prefix overlap')
    expect(await screen.press('s')).not.toContain('Y Save changes')
    await screen.press('y')
    expect(readFileSync(screen.file, 'utf8')).toBe(initial)
  } finally { await screen.close() }
})

renderTest('batched search input cannot stage setup or change the scope before the search field mounts', async () => {
  const screen = await mount()
  const before = useChatStore.getState().inputValue
  try {
    const filtered = await screen.press('/', 'p', 'r', 'o', 'b')
    expect(useChatStore.getState().inputValue).toBe(before)
    expect(filtered).toContain('Problems shortcut')
    expect(filtered).not.toContain('Startup landing')
    await screen.press('enter')
    await screen.press('enter')
    expect(await screen.press('g')).toContain('Save or reload')
    expect(await screen.press('s')).toContain('Problems shortcut: Off → F1')
    await screen.press('escape')
    const shortcuts = await screen.press('\t', 'p', 'r', 'o', 'b')
    expect(shortcuts).toContain('Problems')
    expect(shortcuts).not.toContain('Quick Open')
    expect(useChatStore.getState().inputValue).toBe(before)
    expect(existsSync(screen.file)).toBeFalse()
  } finally { await screen.close() }
})

renderTest('provider shortcuts only stage an explicit command in an empty local draft', async () => {
  const previous = getAttachTarget()
  const screen = await mount()
  const store = useChatStore.getState()
  const original = { text: store.inputValue, cursorPosition: store.cursorPosition, lastEditDueToNav: false }
  try {
    store.setInputValue({ ...original, text: 'my draft', cursorPosition: 2 })
    expect(await screen.press('p')).toContain('empty composer')
    expect(useChatStore.getState().inputValue).toBe('my draft')
    store.setInputValue({ ...original, text: '', cursorPosition: 0 })
    setAttachTarget({ socketPath: '/attached' })
    expect(await screen.press('m')).toContain('Attached')
    expect(useChatStore.getState().inputValue).toBe('')
    setAttachTarget(undefined)
    await screen.press('p')
    expect(useChatStore.getState().inputValue).toBe('/setup')
    expect(existsSync(screen.file)).toBeFalse()
    expect(screen.closed()).toBe(0)
  } finally { setAttachTarget(previous); store.setInputValue(original); await screen.close() }
})

renderTest('shortcut search displays reviewed chords and palette names without dispatching', async () => {
  const initial = '{"workspaceKeymap":{"dock":"F12 C","files":"off"}}'
  const screen = await mount({ initial })
  try {
    const result = await screen.press('\t', 'f', '1', '2')
    expect(result).toContain('F12 C')
    expect(result).toContain('Worktree dock')
    expect(await screen.press(backspace, backspace, backspace, '/', 'f', 'i', 'l', 'e', 's')).toContain('Off /files')
    expect(readFileSync(screen.file, 'utf8')).toBe(initial)
    expect(screen.closed()).toBe(0)
  } finally { await screen.close() }
})

renderTest(
  'shortcut discovery is filtered and categorized but never executes anything',
  async () => {
    const screen = await mount()
    try {
      expect(await screen.press('\t')).toContain('Ctrl+G Category: All')
      const results = await screen.press('f', '9')
      expect(results).toContain('Extensions (bare Chat)')
      expect(results).toContain('Older output page (paged reader)')
      const category = await screen.click('Ctrl+G Category: All')
      expect(category).toContain('Category: Navigation · 1 match')
      expect(category).not.toContain('Older output page')
      expect(await screen.press(backspace, backspace, 'x', 'x')).toContain(
        'No shortcuts match.',
      )
      await screen.press('enter')
      expect(screen.closed()).toBe(0)
      expect(existsSync(screen.file)).toBe(false)
      expect(await screen.press('\t')).toContain(
        'Startup landing: Chat (default)',
      )
    } finally {
      await screen.close()
    }
  },
)
