import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SLASH_COMMANDS } from '../../../data/slash-commands'
import { resolveWorkspaceKeymap, WORKSPACE_COMMANDS } from '../../../utils/workspace-command-keymap'
import {
  findWorkspaceShortcuts,
  preferenceChanges,
} from '../workspace-preferences-model'
import {
  detectSystemTheme,
  getThemeEnvironmentOverride,
} from '../../../hooks/use-theme'
import {
  loadLandingViewPreference,
  loadSettings,
  loadWorkspaceNavigationShortcuts,
  subscribeWorkspaceNavigationShortcuts,
  readUiPreferences,
  saveModePreference,
  saveReviewedUiPreferences,
} from '../../../utils/settings'

function withProfile(run: (file: string, root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'openbuff-preferences-'))
  const previous = process.env.OPENBUFF_CONFIG_DIR
  process.env.OPENBUFF_CONFIG_DIR = join(root, 'profile')
  try {
    run(join(root, 'profile', 'settings.json'), root)
  } finally {
    if (previous === undefined) delete process.env.OPENBUFF_CONFIG_DIR
    else process.env.OPENBUFF_CONFIG_DIR = previous
    rmSync(root, { recursive: true, force: true })
  }
}

test('shortcut changes refuse collisions and reserved keys; a reviewed save updates the active profile', () => withProfile(file => {
  expect(loadWorkspaceNavigationShortcuts()).toEqual({ workboardShortcut: 'off', problemsShortcut: 'off' })
  expect(() => saveReviewedUiPreferences(readUiPreferences(), { workboardShortcut: 'f9' } as never)).toThrow('Only UI preferences')
  expect(() => saveReviewedUiPreferences(readUiPreferences(), { workboardShortcut: 'f11', problemsShortcut: 'f11' })).toThrow('assigned to both')
  expect(existsSync(file)).toBe(false)
  const seen: ReturnType<typeof loadWorkspaceNavigationShortcuts>[] = []
  const stop = subscribeWorkspaceNavigationShortcuts(keys => seen.push(keys))
  try {
    saveReviewedUiPreferences(readUiPreferences(), { workboardShortcut: 'f11', problemsShortcut: 'f1' })
    expect(loadWorkspaceNavigationShortcuts()).toEqual({ workboardShortcut: 'f11', problemsShortcut: 'f1' })
    expect(seen).toEqual([{ workboardShortcut: 'f11', problemsShortcut: 'f1' }])
  } finally { stop() }
}))

test('reviewed shortcuts validate the entire binding map including inherited aliases', () => withProfile((file, root) => {
  mkdirSync(join(root, 'profile'))
  for (const dock of ['F12 C', 'f12']) {
    const raw = JSON.stringify({ workspaceKeymap: { dock } })
    writeFileSync(file, raw)
    expect(() => saveReviewedUiPreferences(readUiPreferences(), { workboardShortcut: 'f12' })).toThrow(/Workboard.*Dock/)
    expect(readFileSync(file, 'utf8')).toBe(raw)
  }
  writeFileSync(file, JSON.stringify({ workspaceKeymap: { dock: 'F12 C', workboard: 'off' } }))
  const saved = saveReviewedUiPreferences(readUiPreferences(), { workboardShortcut: 'f12' })
  expect(saved.values.workboardShortcut).toBe('f12')
}))

test('editor and layout choices validate strictly and session changes stay within the profile', () => withProfile((file, root) => {
  mkdirSync(join(root, 'profile'))
  const raw = '{"editorWrap":true,"workspaceChatPercent":40,"future":9007199254740993}'
  writeFileSync(file, raw)
  expect(loadSettings()).toMatchObject({ editorWrap: true, workspaceChatPercent: 40 })
  const before = readUiPreferences()
  const session = saveReviewedUiPreferences(before, { editorWrap: false, workspaceChatPercent: 25 }, 'session')
  expect(loadSettings()).toMatchObject({ editorWrap: false, workspaceChatPercent: 25 })
  expect(readFileSync(file, 'utf8')).toBe(raw)
  expect(() => saveReviewedUiPreferences(before, { editorWrap: true }, 'session')).toThrow(/changed/)
  const original = process.env.OPENBUFF_CONFIG_DIR
  try {
    process.env.OPENBUFF_CONFIG_DIR = join(root, 'another')
    expect(readUiPreferences().session).toEqual({})
    expect(() => saveReviewedUiPreferences(session, { editorWrap: true }, 'session')).toThrow(/profile changed/)
  } finally { process.env.OPENBUFF_CONFIG_DIR = original }
  const restored = saveReviewedUiPreferences(session, { editorWrap: 'inherit', workspaceChatPercent: 'inherit' }, 'session')
  expect(loadSettings()).toMatchObject({ editorWrap: true, workspaceChatPercent: 40 })
  const saved = saveReviewedUiPreferences(restored, { editorWrap: false, workspaceChatPercent: 32 })
  expect(loadSettings()).toMatchObject({ editorWrap: false, workspaceChatPercent: 32 })
  expect(readFileSync(file, 'utf8')).toContain('9007199254740993')
  expect(() => saveReviewedUiPreferences(saved, { workspaceChatPercent: 41 } as never)).toThrow(/Only UI/)
  expect(() => saveReviewedUiPreferences(saved, { landingView: 'workspace' }, 'session')).toThrow(/profile/)
  writeFileSync(file, '{"editorWrap":"true","workspaceChatPercent":"25"}')
  expect(readUiPreferences().issue).toMatch(/invalid/)
  expect(loadSettings().workspaceChatPercent).toBeUndefined()
  expect(loadSettings().editorWrap).toBeUndefined()
}))

test('inherit restores the lower scope while explicit defaults and disabled bindings stay distinguishable', () => withProfile((file, root) => {
  mkdirSync(join(root, 'profile'))
  writeFileSync(file, '{"theme":"dark","workboardShortcut":"f1","future":9007199254740993}')
  const before = readUiPreferences()
  const reset = saveReviewedUiPreferences(before, { theme: 'system', workboardShortcut: 'off' })
  expect(reset.values).toEqual({ theme: 'system', workboardShortcut: 'off' })
  const inherit = saveReviewedUiPreferences(reset, { theme: 'inherit', workboardShortcut: 'inherit' })
  expect(inherit.values).toEqual({})
  expect(readUiPreferences().issue).toBeUndefined()
  expect(loadSettings().theme).toBeUndefined()
  expect(readFileSync(file, 'utf8')).toContain('9007199254740993')
  expect(() => saveReviewedUiPreferences(inherit, { provider: 'inherit' } as never)).toThrow(/Only UI/)
}))

test('read-only defaults; reviewed creation feeds the existing launch and settings readers', () =>
  withProfile((file) => {
    const snapshot = readUiPreferences()
    expect(snapshot.values).toEqual({})
    expect(snapshot.issue).toBeUndefined()
    expect(loadLandingViewPreference()).toBe('chat')
    expect(existsSync(file)).toBe(false)
    expect(preferenceChanges({}, {})).toEqual({})
    expect(preferenceChanges({}, { autoCopySelection: true })).toEqual({ autoCopySelection: true })
    expect(preferenceChanges({ editorWrap: false }, {})).toEqual({ editorWrap: 'inherit' })
    expect(
      saveReviewedUiPreferences(snapshot, {
        theme: 'dark',
        landingView: 'workspace',
        autoCopySelection: false,
      }).values,
    ).toEqual({
      theme: 'dark',
      landingView: 'workspace',
      autoCopySelection: false,
    })
    expect(loadLandingViewPreference()).toBe('workspace')
    expect(loadSettings()).toMatchObject({
      theme: 'dark',
      autoCopySelection: false,
    })
  }))

test('reviewed UI changes preserve unrelated fields, including their exact JSON values', () =>
  withProfile((file, root) => {
    mkdirSync(join(root, 'profile'))
    const unknown =
      '"future": {"theme":"inside", "money": 9007199254740993, "string": "\\\"made up, }"}'
    writeFileSync(
      file,
      `{\n  ${unknown},\n  "mode": "LITE",\n  "th\\u0065me": "dark"\n}\n`,
    )
    const snapshot = readUiPreferences()
    expect(() =>
      saveReviewedUiPreferences(snapshot, { provider: 'no' } as never),
    ).toThrow(/Only UI preferences/)
    saveReviewedUiPreferences(snapshot, {
      theme: 'light',
      autoCopySelection: false,
    })
    expect(readFileSync(file, 'utf8')).toContain(unknown)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      mode: 'LITE',
      theme: 'light',
      autoCopySelection: false,
    })
    saveModePreference('PLAN')
    expect(readFileSync(file, 'utf8')).toContain(unknown)
    expect(loadSettings()).toMatchObject({
      mode: 'PLAN',
      theme: 'light',
      autoCopySelection: false,
    })
  }))

test('refuse malformed, replaced, or edited settings, including identical-byte replacement', () =>
  withProfile((file, root) => {
    const missing = readUiPreferences()
    mkdirSync(join(root, 'profile'))
    for (const raw of ['{broken', '[]', 'null', '{"autoCopySelection":"no"}']) {
      writeFileSync(file, raw)
      expect(readUiPreferences().issue).toBeDefined()
      expect(() =>
        saveReviewedUiPreferences(readUiPreferences(), { theme: 'dark' }),
      ).toThrow()
      expect(readFileSync(file, 'utf8')).toBe(raw)
    }
    writeFileSync(file, '{"unknown":true}')
    expect(() => saveReviewedUiPreferences(missing, { theme: 'dark' })).toThrow(
      /changed/,
    )
    const before = readUiPreferences()
    renameSync(file, join(root, 'original'))
    writeFileSync(file, '{"unknown":true}')
    expect(() => saveReviewedUiPreferences(before, { theme: 'dark' })).toThrow(
      /changed/,
    )
    const replacement = readUiPreferences()
    writeFileSync(file, '{"unknown":false}')
    expect(() =>
      saveReviewedUiPreferences(replacement, { theme: 'dark' }),
    ).toThrow(/changed/)
    expect(readFileSync(file, 'utf8')).toBe('{"unknown":false}')
  }))

test.skipIf(process.platform === 'win32')(
  'refuse settings and profile symlinks, including substitutions after review',
  () =>
    withProfile((file, root) => {
      const target = join(root, 'outside.json')
      const profile = join(root, 'profile')
      mkdirSync(profile)
      writeFileSync(target, '{"theme":"dark","autoCopySelection":false}')
      writeFileSync(file, '{"theme":"light"}')
      const review = readUiPreferences()
      rmSync(file)
      symlinkSync(target, file)
      expect(readUiPreferences()).toMatchObject({
        issue: expect.stringMatching(/symbolic link/),
        values: { theme: 'dark', autoCopySelection: false },
      })
      expect(loadSettings().autoCopySelection).toBe(false)
      expect(() =>
        saveReviewedUiPreferences(review, { theme: 'dark' }),
      ).toThrow()
      expect(readFileSync(target, 'utf8')).toBe(
        '{"theme":"dark","autoCopySelection":false}',
      )
      rmSync(file)
      const outside = join(root, 'elsewhere')
      renameSync(profile, outside)
      symlinkSync(outside, profile, 'dir')
      expect(readUiPreferences().issue).toMatch(/symbolic link/)
      expect(() =>
        saveReviewedUiPreferences(review, { theme: 'dark' }),
      ).toThrow()
    }),
)

test('a different profile or another settings writer prevents the reviewed save', () =>
  withProfile((file, root) => {
    const profile = join(root, 'profile')
    mkdirSync(profile)
    const snapshot = readUiPreferences()
    try {
      process.env.OPENBUFF_CONFIG_DIR = join(root, 'another-profile')
      expect(() =>
        saveReviewedUiPreferences(snapshot, { theme: 'dark' }),
      ).toThrow(/profile changed/)
    } finally {
      process.env.OPENBUFF_CONFIG_DIR = profile
    }
    const lock = `${file}.lock`
    writeFileSync(lock, 'another writer')
    expect(() =>
      saveReviewedUiPreferences(snapshot, { theme: 'dark' }),
    ).toThrow(/busy/)
    expect(readFileSync(lock, 'utf8')).toBe('another writer')
    expect(existsSync(file)).toBe(false)
  }))

test('shortcut help follows bare Chat remaps and links only registered slash and palette actions', () => {
  const { bindings } = resolveWorkspaceKeymap({ files: 'off', changes: 'f2', dock: 'f12 c', terminal: 'f12 /' })
  const find = (text: string) => findWorkspaceShortcuts(text, 'Navigation', undefined, bindings)
  const nav = find('').filter(entry => entry.context === 'bare Chat')
  expect(nav.map(entry => entry.label)).toEqual(Object.values(WORKSPACE_COMMANDS).map(command => command.label))
  expect(find('F2').map(entry => entry.command)).toEqual(['/changes'])
  expect(find('/files')).toMatchObject([{ keys: 'Off', label: 'Files' }])
  expect(find('f12 c worktree-dock')).toMatchObject([{ keys: 'F12 C', label: 'Dock', palette: 'Worktree dock' }])
  expect(find('task terminals')).toMatchObject([{ keys: 'F12 /', label: 'Terminal' }])
  expect(find('workspace-preferences')).toMatchObject([{ palette: 'Workspace preferences' }])
  for (const { command, description } of nav) if (command) {
    const matches = SLASH_COMMANDS.filter(item => `/${item.id}` === command)
    expect(matches).toHaveLength(1)
    expect(matches[0]?.description).toBe(description!)
  }
  const palette = nav.flatMap(item => item.paletteId ? [item.paletteId] : [])
  expect(new Set(palette).size).toBe(palette.length)
  expect(findWorkspaceShortcuts('needs me workboard')).toMatchObject([{ keys: 'T', context: 'Workboard' }])
})

test('theme precedence and shortcut filters match the runtime contexts', () => {
  expect(
    getThemeEnvironmentOverride({
      OPEN_TUI_THEME: 'LIGHT',
      OPENTUI_THEME: 'dark',
    }),
  ).toEqual({ variable: 'OPEN_TUI_THEME', value: 'light' })
  expect(getThemeEnvironmentOverride({ OPENTUI_THEME: 'opposite' })).toEqual({
    variable: 'OPENTUI_THEME',
    value: 'opposite',
  })
  expect(
    getThemeEnvironmentOverride({
      OPEN_TUI_THEME: 'ignore',
      OPENTUI_THEME: 'light',
    }),
  ).toBeUndefined()
  expect(detectSystemTheme('dark', { OPEN_TUI_THEME: 'LIGHT' })).toBe('light')
  expect(detectSystemTheme('light', {})).toBe('light')
  expect(findWorkspaceShortcuts(' F9 ')).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ label: 'Extensions', category: 'Navigation' }),
      expect.objectContaining({
        label: 'Older output page',
        category: 'Chat & reader',
      }),
    ]),
  )
  expect(
    findWorkspaceShortcuts('f9', 'Chat & reader').map((entry) => entry.label),
  ).not.toContain('Extensions')
  expect(
    findWorkspaceShortcuts('CTRL SHIFT f project', 'Files').map(
      (entry) => entry.label,
    ),
  ).toContain('Search project text')
  expect(findWorkspaceShortcuts('definitely absent')).toEqual([])
})
