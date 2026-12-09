/** Optional, nonprinting navigation in bare Chat only; built-ins are never replaced. */
export const WORKSPACE_NAV_KEYS = ['off', 'f1', 'f11', 'f12'] as const
export type WorkspaceNavKey = typeof WORKSPACE_NAV_KEYS[number]
export type WorkspaceNavPreferences = { workboardShortcut?: WorkspaceNavKey; problemsShortcut?: WorkspaceNavKey }

export const isWorkspaceNavKey = (value: unknown): value is WorkspaceNavKey => WORKSPACE_NAV_KEYS.some(key => key === value)
export function workspaceNavigationConflict({ workboardShortcut, problemsShortcut }: WorkspaceNavPreferences) {
  return workboardShortcut && workboardShortcut !== 'off' && workboardShortcut === problemsShortcut
    ? `${workboardShortcut.toUpperCase()} is assigned to both Workboard and Problems.` : undefined
}

export function effectiveWorkspaceNavigationKeys(input: WorkspaceNavPreferences): Required<WorkspaceNavPreferences> {
  if (workspaceNavigationConflict(input)) return { workboardShortcut: 'off', problemsShortcut: 'off' }
  return { workboardShortcut: isWorkspaceNavKey(input.workboardShortcut) ? input.workboardShortcut : 'off',
    problemsShortcut: isWorkspaceNavKey(input.problemsShortcut) ? input.problemsShortcut : 'off' }
}
