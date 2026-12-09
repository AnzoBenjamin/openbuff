import path from 'path'

import { getConfigDir } from './auth'
import { AGENT_MODES } from './constants'
import { logger } from './logger'
import { effectiveWorkspaceNavigationKeys, isWorkspaceNavKey, workspaceNavigationConflict, type WorkspaceNavPreferences } from './workspace-keybindings'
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
}

export const UI_PREFERENCE_DEFAULTS: Readonly<UiPreferences> = {
  theme: 'system',
  landingView: 'chat',
  autoCopySelection: true,
  workboardShortcut: 'off',
  problemsShortcut: 'off',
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

/** Load the profile settings without creating or repairing a file. */
export const loadSettings = (): Settings => {
  try {
    const file = readRuntimeSettingsFile(profileSettingsPath())
    return file.file ? validateSettings(file.values) : DEFAULT_SETTINGS
  } catch (error) {
    logger.debug(
      {
        error: error instanceof Error ? error.message : String(error),
      },
      'Error reading settings',
    )
    return {}
  }
}

function uiPreferences(obj: Record<string, unknown>): Partial<UiPreferences> {
  const settings: Partial<UiPreferences> = {}
  if (obj.theme === 'system' || obj.theme === 'light' || obj.theme === 'dark')
    settings.theme = obj.theme
  if (obj.landingView === 'chat' || obj.landingView === 'workspace')
    settings.landingView = obj.landingView
  if (typeof obj.autoCopySelection === 'boolean')
    settings.autoCopySelection = obj.autoCopySelection
  if (isWorkspaceNavKey(obj.workboardShortcut)) settings.workboardShortcut = obj.workboardShortcut
  if (isWorkspaceNavKey(obj.problemsShortcut)) settings.problemsShortcut = obj.problemsShortcut
  return settings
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

export type UiPreferencesSnapshot = { values: Partial<UiPreferences> } & (
  { basis: SettingsFile; issue?: never } | { basis?: never; issue: string }
)

export function settingsErrorMessage(error: unknown, fallback: string): string {
  // Do not render filesystem paths, contents or exception strings from I/O.
  return error instanceof Error && !('code' in error) ? error.message : fallback
}

export function readUiPreferences(): UiPreferencesSnapshot {
  try {
    const basis = readProfileSettings()
    const values = uiPreferences(basis.values)
    if (
      Object.keys(UI_PREFERENCE_DEFAULTS).some(
        (key) =>
          Object.hasOwn(basis.values, key) && !Object.hasOwn(values, key),
      )
    ) {
      return { values, issue: 'Settings contain an invalid UI preference.' }
    }
    return { basis, values }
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
      values,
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
  changes: Partial<UiPreferences>,
): UiPreferencesSnapshot {
  if (!snapshot.basis) throw new Error(snapshot.issue)
  if (snapshot.basis.filename !== profileSettingsPath())
    throw new Error('Settings profile changed. Reload and review again.')
  const patch = uiPreferences({ ...changes })
  if (Object.keys(patch).length !== Object.keys(changes).length)
    throw new Error('Only UI preferences can be saved here.')
  const conflict = workspaceNavigationConflict({ ...snapshot.values, ...patch })
  if (conflict) throw new Error(conflict)
  const basis = patchSettingsFile(snapshot.basis, patch)
  if (patch.workboardShortcut !== undefined || patch.problemsShortcut !== undefined) {
    const keys = effectiveWorkspaceNavigationKeys(uiPreferences(basis.values))
    for (const listener of navKeyListeners) listener(basis.filename, keys)
  }
  const autoCopy = activeAutoCopy.get(basis.filename)
  if (autoCopy && patch.autoCopySelection !== undefined) {
    autoCopy.enabled = patch.autoCopySelection
    for (const listener of autoCopy.listeners) listener(autoCopy.enabled)
  }
  return { basis, values: uiPreferences(basis.values) }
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
