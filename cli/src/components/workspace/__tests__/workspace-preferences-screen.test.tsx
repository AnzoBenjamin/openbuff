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
      await screen.press(down, down, down)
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
