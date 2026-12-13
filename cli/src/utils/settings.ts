import path from 'path'

import { getConfigDir } from './auth'
import { AGENT_MODES } from './constants'
import { logger } from './logger'
import { effectiveWorkspaceNavigationKeys, WORKSPACE_NAV_KEYS, type WorkspaceNavPreferences } from './workspace-keybindings'
import { resolveWorkspaceKeymap } from './workspace-command-keymap'
import {
  patchSettingsFile,
  readRuntimeSettingsFile,
  readSettingsFile,
} from './settings-file'

import type { AgentMode } from './constants'
import type { LandingView } from './launch-intent'
import type { SettingsFile } from './settings-file'
import type { ThemeName } from '../types/theme-system'

export type ThemePreference = 'system' | ThemeName
export interface UiPreferences extends WorkspaceNavPreferences {
  theme: ThemePreference
  landingView: LandingView
  /** Auto-copy selected terminal text to the system clipboard. */
  autoCopySelection: boolean
  editorWrap: boolean
  workspaceChatPercent: 25 | 32 | 40
}

export type UiPreferenceScope = 'profile' | 'session'
export type UiPreferencePatch = { [K in keyof UiPreferences]?: UiPreferences[K] | 'inherit' }

/** The profile writer only replaces top-level values. 'inherit' clears an override without rewriting unrelated JSON. */
export const UI_PREFERENCES = {
  theme: { label: 'Theme', choices: ['system', 'dark', 'light'], session: true, terms: 'appearance colors' },
  landingView: { label: 'Startup landing', choices: ['chat', 'workspace'], session: false, terms: 'launch' },
  autoCopySelection: { label: 'Auto-copy selection', choices: [true, false], session: true, terms: 'clipboard' },
  workboardShortcut: { label: 'Workboard shortcut', choices: WORKSPACE_NAV_KEYS, session: false, terms: 'navigation keys' },
  problemsShortcut: { label: 'Problems shortcut', choices: WORKSPACE_NAV_KEYS, session: false, terms: 'navigation keys' },
  editorWrap: { label: 'Editor wrap', choices: [false, true], session: true, terms: 'files line wrapping' },
  workspaceChatPercent: { label: 'Chat width', choices: [25, 32, 40], session: true, terms: 'layout split pane percent' },
} as const satisfies { [K in keyof Required<UiPreferences>]: {
  label: string; choices: readonly UiPreferences[K][]; session: boolean; terms: string
} }

export const UI_PREFERENCE_DEFAULTS: Readonly<Required<UiPreferences>> = {
  theme: 'system',
  landingView: 'chat',
  autoCopySelection: true,
  workboardShortcut: 'off',
  problemsShortcut: 'off',
  editorWrap: false,
  workspaceChatPercent: 32,
}

const DEFAULT_SETTINGS: Settings = {
  mode: 'DEFAULT',
  adsEnabled: true,
  autoCopySelection: UI_PREFERENCE_DEFAULTS.autoCopySelection,
}

// Note: The old FREE/LITE/MAX modes have been removed; migrate them to DEFAULT on load.

/**
 * Settings schema - add new settings here as the product evolves
 */
export interface Settings extends Partial<UiPreferences> {
  mode?: AgentMode
  adsEnabled?: boolean
  /** @deprecated Use server-side fallbackToALaCarte setting instead */
  alwaysUseALaCarte?: boolean
  /** @deprecated Use server-side fallbackToALaCarte setting instead */
  fallbackToALaCarte?: boolean
}

/**
 * Get the settings file path
 */
export const getSettingsPath = (): string => {
  return path.join(getConfigDir(), 'settings.json')
}

const profileSettingsPath = () => path.resolve(getSettingsPath())
const readProfileSettings = () => readSettingsFile(profileSettingsPath())
const noOverrides = Object.freeze({})
const sessions = new Map<string, Readonly<Partial<UiPreferences>>>()
const sessionFor = (filename: string): Readonly<Partial<UiPreferences>> => sessions.get(filename) ?? noOverrides

/** Apply temporary overrides only in this process and profile. */
export const loadSettings = (): Settings => {
  const filename = profileSettingsPath()
  const session = sessionFor(filename)
  try {
    const file = readRuntimeSettingsFile(filename)
    return { ...(file.file ? validateSettings(file.values) : DEFAULT_SETTINGS), ...session }
  } catch (error) {
    logger.debug(
      {
        error: error instanceof Error ? error.message : String(error),
      },
      'Error reading settings',
    )
    return { ...session }
  }
}

function uiPreferences(obj: Record<string, unknown>): Partial<UiPreferences> {
  return Object.fromEntries(Object.entries(UI_PREFERENCES).flatMap(([key, row]) =>
    row.choices.some(choice => choice === obj[key]) ? [[key, obj[key]]] : [],
  ))
}

const validateSettings = (obj: Record<string, unknown>): Settings => {
  const settings: Settings = uiPreferences(obj)

  // Validate mode; migrate removed FREE/LITE/MAX values to DEFAULT.
  if (typeof obj.mode === 'string') {
    const normalized = ['FREE', 'LITE', 'MAX'].includes(obj.mode)
      ? 'DEFAULT'
      : obj.mode
    if (AGENT_MODES.includes(normalized as AgentMode)) {
      settings.mode = normalized as AgentMode
    }
  }

  if (typeof obj.adsEnabled === 'boolean') {
    settings.adsEnabled = obj.adsEnabled
  }

  // Validate alwaysUseALaCarte (legacy)
  if (typeof obj.alwaysUseALaCarte === 'boolean') {
    settings.alwaysUseALaCarte = obj.alwaysUseALaCarte
  }

  // Validate fallbackToALaCarte (legacy)
  if (typeof obj.fallbackToALaCarte === 'boolean') {
    settings.fallbackToALaCarte = obj.fallbackToALaCarte
  }

  return settings
}

/** Legacy mode saves share the guarded writer and leave UI/unknown values intact. */
export const saveSettings = (newSettings: Partial<Settings>): void => {
  try {
    const patch = Object.fromEntries(
      Object.entries(newSettings).filter(([, value]) => value !== undefined),
    )
    patchSettingsFile(readProfileSettings(), patch)
  } catch (error) {
    logger.debug(
      {
        error: error instanceof Error ? error.message : String(error),
      },
      'Error saving settings',
    )
  }
}

export type UiPreferencesSnapshot = {
  values: Partial<UiPreferences>
  session: Readonly<Partial<UiPreferences>>
} & (
  { basis: SettingsFile; issue?: never } | { basis?: never; issue: string }
)

export function settingsErrorMessage(error: unknown, fallback: string): string {
  // Do not render filesystem paths, contents or exception strings from I/O.
  return error instanceof Error && !('code' in error) ? error.message : fallback
}

export function readUiPreferences(): UiPreferencesSnapshot {
  const session = sessionFor(profileSettingsPath())
  try {
    const basis = readProfileSettings()
    const values = uiPreferences(basis.values)
    if (
      Object.keys(UI_PREFERENCE_DEFAULTS).some(
        (key) =>
          Object.hasOwn(basis.values, key) && basis.values[key] !== 'inherit' && !Object.hasOwn(values, key),
      )
    ) {
      return { values, session, issue: 'Settings contain an invalid UI preference.' }
    }
    return { basis, values, session }
  } catch (error) {
    // Linked files remain readable for existing launch/theme/clipboard consumers.
    let values: Partial<UiPreferences> = {}
    try {
      values = uiPreferences(
        readRuntimeSettingsFile(profileSettingsPath()).values,
      )
    } catch {
      /* Keep defaults. */
    }
    return {
      values, session,
      issue: settingsErrorMessage(error, 'Settings could not be read.'),
    }
  }
}

type AutoCopyListener = (enabled: boolean) => void
const activeAutoCopy = new Map<
  string,
  { enabled: boolean; listeners: Set<AutoCopyListener> }
>()

export function getEffectiveAutoCopySelection(): boolean | undefined {
  return activeAutoCopy.get(profileSettingsPath())?.enabled
}

export function subscribeAutoCopySelectionPreference(
  listener: AutoCopyListener,
): () => void {
  const filename = profileSettingsPath()
  const state = activeAutoCopy.get(filename) ?? {
    enabled:
      loadSettings().autoCopySelection ??
      UI_PREFERENCE_DEFAULTS.autoCopySelection,
    listeners: new Set<AutoCopyListener>(),
  }
  activeAutoCopy.set(filename, state)
  state.listeners.add(listener)
  listener(state.enabled)
  return () => {
    state.listeners.delete(listener)
    if (!state.listeners.size) activeAutoCopy.delete(filename)
  }
}

const navKeyListeners = new Set<(profile: string, keys: Required<WorkspaceNavPreferences>) => void>()
export const loadWorkspaceNavigationShortcuts = () => effectiveWorkspaceNavigationKeys(loadSettings())
export function subscribeWorkspaceNavigationShortcuts(listener: (keys: Required<WorkspaceNavPreferences>) => void) {
  const profile = profileSettingsPath()
  const notify = (changed: string, keys: Required<WorkspaceNavPreferences>) => { if (changed === profile) listener(keys) }
  navKeyListeners.add(notify)
  return () => { navKeyListeners.delete(notify) }
}

export function saveReviewedUiPreferences(
  snapshot: UiPreferencesSnapshot,
  changes: UiPreferencePatch,
  scope: UiPreferenceScope = 'profile',
): UiPreferencesSnapshot {
  if (!snapshot.basis) throw new Error(snapshot.issue)
  const { filename } = snapshot.basis
  if (filename !== profileSettingsPath())
    throw new Error('Settings profile changed. Reload and review again.')
  if (snapshot.session !== sessionFor(filename)) throw new Error('Session changed. Reload and review again.')
  const patch = { ...changes }
  for (const [key, value] of Object.entries(patch)) {
    const row = UI_PREFERENCES[key as keyof UiPreferences]
    if (!Object.hasOwn(UI_PREFERENCES, key) || (value !== 'inherit' && !row.choices.some(choice => choice === value)))
      throw new Error('Only UI preferences can be saved here.')
    if (scope === 'session' && !row.session) throw new Error(`${row.label} is profile-only.`)
  }
  let basis = snapshot.basis, session = snapshot.session
  if (scope === 'session') {
    const current = readProfileSettings()
    if (current.raw !== basis.raw || current.file?.ino !== basis.file?.ino || current.file?.ctimeNs !== basis.file?.ctimeNs)
      throw new Error('Settings changed on disk. Reload and review again.')
    session = Object.freeze(uiPreferences({ ...session, ...patch }))
    sessions.set(filename, session)
  } else {
    const candidate = uiPreferences({ ...basis.values, ...patch })
    const { issues } = resolveWorkspaceKeymap(basis.values.workspaceKeymap, candidate)
    if (issues.length) throw new Error(issues.join(' '))
    basis = patchSettingsFile(basis, patch)
  }
  const values = uiPreferences(basis.values)
  if (patch.workboardShortcut !== undefined || patch.problemsShortcut !== undefined) {
    const keys = effectiveWorkspaceNavigationKeys(values)
    for (const listener of navKeyListeners) listener(basis.filename, keys)
  }
  const autoCopy = activeAutoCopy.get(basis.filename)
  if (autoCopy && patch.autoCopySelection !== undefined) {
    autoCopy.enabled = session.autoCopySelection ?? values.autoCopySelection ?? UI_PREFERENCE_DEFAULTS.autoCopySelection
    for (const listener of autoCopy.listeners) listener(autoCopy.enabled)
  }
  return { basis, values, session }
}

/** A landing preference is profile-local and never creates or repairs a file on launch. */
export const loadLandingViewPreference = (): LandingView =>
  loadSettings().landingView ?? UI_PREFERENCE_DEFAULTS.landingView

/**
 * Load the saved agent mode preference
 * @returns The saved mode, or 'DEFAULT' if not found or invalid
 */
export const loadModePreference = (): AgentMode => {
  const settings = loadSettings()
  return settings.mode ?? 'DEFAULT'
}

/**
 * Save the agent mode preference
 */
export const saveModePreference = (mode: AgentMode): void => {
  saveSettings({ mode })
}
