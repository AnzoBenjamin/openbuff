import path from 'node:path'

import { getSettingsPath, settingsErrorMessage } from './settings'
import { patchSettingsFile, readRuntimeSettingsFile, readSettingsFile } from './settings-file'
import { WORKSPACE_COMMANDS, isWorkspaceKeymapBinding, resolveWorkspaceKeymap } from './workspace-command-keymap'
import { isWorkspaceNavKey } from './workspace-keybindings'

import type { SettingsFile } from './settings-file'
import type { WorkspaceCommandId, WorkspaceKeymap, WorkspaceKeymapOverrides } from './workspace-command-keymap'
import type { WorkspaceNavPreferences } from './workspace-keybindings'

const settingName = 'workspaceKeymap'
const profileSettingsPath = () => path.resolve(getSettingsPath())
const commandIds = Object.keys(WORKSPACE_COMMANDS) as WorkspaceCommandId[]

export type WorkspaceKeymapSettingsSnapshot = {
  overrides: WorkspaceKeymapOverrides
  legacy: WorkspaceNavPreferences
  bindings: WorkspaceKeymap
  issues: readonly string[]
} & ({ basis: SettingsFile; issue?: never } | { basis?: never; issue: string })

function legacyPreferences(values: SettingsFile['values']): WorkspaceNavPreferences {
  const { workboardShortcut, problemsShortcut } = values
  const legacy: WorkspaceNavPreferences = {}
  if (isWorkspaceNavKey(workboardShortcut)) legacy.workboardShortcut = workboardShortcut
  if (isWorkspaceNavKey(problemsShortcut)) legacy.problemsShortcut = problemsShortcut
  return legacy
}

function keymapValues(values: SettingsFile['values']) {
  const raw = values[settingName]
  const legacy = legacyPreferences(values)
  const overrides: WorkspaceKeymapOverrides = {}
  // Keep valid strings available for review, including conflicts. Never put
  // arbitrary malformed settings text into an editable key label.
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const id of commandIds) {
      const value = (raw as Record<string, unknown>)[id]
      if (Object.hasOwn(raw, id) && isWorkspaceKeymapBinding(value)) overrides[id] = value
    }
  }
  return { overrides, legacy, ...resolveWorkspaceKeymap(raw, legacy) }
}

/** Inspect the selected profile without creating, migrating, or repairing settings. */
export function readWorkspaceKeymapSettings(): WorkspaceKeymapSettingsSnapshot {
  const filename = profileSettingsPath()
  let basis: SettingsFile
  try {
    basis = readSettingsFile(filename)
  } catch (error) {
    // Runtime compatibility with linked settings does not confer a write basis.
    let values: SettingsFile['values'] = {}
    try { values = readRuntimeSettingsFile(filename).values } catch { /* Use defaults. */ }
    return { ...keymapValues(values), issue: settingsErrorMessage(error, 'Settings could not be read.') }
  }
  return { ...keymapValues(basis.values), basis }
}

export function loadWorkspaceKeymap(): WorkspaceKeymap {
  return readWorkspaceKeymapSettings().bindings
}

type KeymapListener = (profile: string, bindings: WorkspaceKeymap) => void
const keymapListeners = new Set<KeymapListener>()

/** Subscribe to reviewed saves in the profile selected at subscription time. */
export function subscribeWorkspaceKeymap(listener: (map: WorkspaceKeymap) => void): () => void {
  const filename = profileSettingsPath()
  const notify: KeymapListener = (changed, bindings) => {
    if (changed === filename) listener(bindings)
  }
  keymapListeners.add(notify)
  return () => { keymapListeners.delete(notify) }
}

/** Replace the overrides as a single reviewed value; omitted IDs inherit again. */
export function saveReviewedWorkspaceKeymap(
  snapshot: WorkspaceKeymapSettingsSnapshot,
  overrides: WorkspaceKeymapOverrides,
): WorkspaceKeymapSettingsSnapshot {
  if (!snapshot.basis) throw new Error(snapshot.issue)
  if (snapshot.basis.filename !== profileSettingsPath())
    throw new Error('Settings profile changed. Reload and review again.')
  const { issues } = resolveWorkspaceKeymap(overrides, legacyPreferences(snapshot.basis.values))
  if (issues.length) throw new Error(issues.join(' '))

  let basis: SettingsFile
  try {
    basis = patchSettingsFile(snapshot.basis, { [settingName]: { ...overrides } })
  } catch (error) {
    throw new Error(settingsErrorMessage(error, 'Workspace keymap could not be saved.'))
  }
  const saved = { ...keymapValues(basis.values), basis }
  for (const notify of [...keymapListeners]) {
    try { notify(basis.filename, saved.bindings) } catch { /* A listener cannot undo a committed save. */ }
  }
  return saved
}
