/**
 * Theme Hooks
 *
 * Simple hooks for accessing theme from zustand store
 */

import { create } from 'zustand'

import { getCliEnv } from '../utils/env'
import { loadSettings, UI_PREFERENCE_DEFAULTS } from '../utils/settings'
import { themeConfig, buildTheme } from '../utils/theme-config'
import {
  chatThemes,
  cloneChatTheme,
  detectIDETheme,
  detectPlatformTheme,
  detectTerminalOverrides,
  getOscDetectedTheme,
  getLastDetectedTheme,
  initializeThemeWatcher,
  setThemeResolver,
  setLastDetectedTheme,
  setupFileWatchers,
} from '../utils/theme-system'

import type { ChatTheme, ThemeName } from '../types/theme-system'
import type { CliEnv } from '../types/env'
import type { ThemePreference } from '../utils/settings'
import type { StoreApi, UseBoundStore } from 'zustand'

type ThemeStore = {
  theme: ChatTheme
  setThemeName: (name: ThemeName) => void
}

export let useThemeStore: UseBoundStore<StoreApi<ThemeStore>> = (() => {
  throw new Error('useThemeStore not initialized')
}) as any
let themeStoreInitialized = false

type ThemeDetector = {
  description: string
  detect: () => ThemeName | null
}

const THEME_PRIORITY: ThemeDetector[] = [
  {
    description: 'Terminal override (e.g., OPENAI_THEME)',
    detect: detectTerminalOverrides,
  },
  {
    description: 'IDE configuration (VS Code, JetBrains, Zed)',
    detect: detectIDETheme,
  },
  {
    description: 'OSC terminal colors',
    detect: () => getOscDetectedTheme(),
  },
  {
    description: 'Operating system theme',
    detect: detectPlatformTheme,
  },
]

type ThemeEnvironment = Pick<CliEnv, 'OPEN_TUI_THEME' | 'OPENTUI_THEME'>

export function getThemeEnvironmentOverride(
  env: ThemeEnvironment = getCliEnv(),
) {
  const variable =
    env.OPEN_TUI_THEME === undefined ? 'OPENTUI_THEME' : 'OPEN_TUI_THEME'
  const value = env[variable]?.toLowerCase()
  return value === 'dark' || value === 'light' || value === 'opposite'
    ? { variable, value }
    : undefined
}

export const detectSystemTheme = (
  preference?: ThemePreference,
  env: ThemeEnvironment = getCliEnv(),
): ThemeName => {
  const override = getThemeEnvironmentOverride(env)?.value
  if (override === 'dark' || override === 'light') return override
  if (!override) {
    const profile =
      preference ?? loadSettings().theme ?? UI_PREFERENCE_DEFAULTS.theme
    if (profile !== 'system') return profile
  }

  const preferredTheme = (): ThemeName => {
    for (const detector of THEME_PRIORITY) {
      const result = detector.detect()
      if (result) {
        return result
      }
    }
    return 'dark'
  }

  const resolved = preferredTheme()

  if (override === 'opposite') {
    return resolved === 'dark' ? 'light' : 'dark'
  }

  return resolved
}

export function initializeThemeStore() {
  if (themeStoreInitialized) {
    return
  }
  themeStoreInitialized = true

  setThemeResolver(detectSystemTheme)
  setupFileWatchers()

  const initialThemeName = detectSystemTheme()
  setLastDetectedTheme(initialThemeName)
  const initialTheme = buildTheme(
    cloneChatTheme(chatThemes[initialThemeName]),
    initialThemeName,
    themeConfig.customColors,
    themeConfig.plugins,
  )

  useThemeStore = create<ThemeStore>((set, get) => ({
    theme: initialTheme,

    setThemeName: (name: ThemeName) => {
      const currentTheme = get().theme

      // Skip if theme name hasn't changed
      if (currentTheme.name === name) {
        return
      }

      const baseTheme = cloneChatTheme(chatThemes[name])
      const theme = buildTheme(
        baseTheme,
        name,
        themeConfig.customColors,
        themeConfig.plugins,
      )
      set({ theme })
    },
  }))

  // Set up the theme watcher for reactive updates when system theme changes
  initializeThemeWatcher((name: ThemeName) => {
    useThemeStore.getState().setThemeName(name)
  })

  // Note: OSC detection is started concurrently with startup in index.tsx and
  // resolved before OpenTUI starts; when it resolves after this store is first
  // built, index.tsx applies it via applyOscDetectedThemeToStore() below.
}

/** Apply a reviewed preference or a late OSC detection using the same startup precedence. */
export function refreshThemeFromPreferences(): void {
  if (!themeStoreInitialized) {
    return
  }
  const resolvedName = detectSystemTheme()
  if (resolvedName !== getLastDetectedTheme()) {
    setLastDetectedTheme(resolvedName)
  }
  useThemeStore.getState().setThemeName(resolvedName)
}

export const applyOscDetectedThemeToStore = refreshThemeFromPreferences

export const useTheme = (): ChatTheme => {
  return useThemeStore((state) => state.theme)
}
