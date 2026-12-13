import { UI_PREFERENCES, UI_PREFERENCE_DEFAULTS } from '../../utils/settings'
import { workspaceCommandIds, workspaceCommandInfo, workspaceKeyLabel, type WorkspaceKeymap } from '../../utils/workspace-command-keymap'

import type { UiPreferences, UiPreferencePatch, UiPreferenceScope } from '../../utils/settings'

type PreferenceKey = keyof UiPreferences
export const PREFERENCE_ROWS = (Object.keys(UI_PREFERENCES) as PreferenceKey[])
  .map(key => ({ key, ...UI_PREFERENCES[key] }))

export function findPreferences(query: string, scope: UiPreferenceScope, t: (label: string) => string) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  return PREFERENCE_ROWS.filter(row => {
    if (scope === 'session' && !row.session) return false
    const text = [row.key, row.label, t(row.label), row.terms, ...row.choices.map(preferenceLabel)].join(' ').toLowerCase()
    return terms.every(term => text.includes(term))
  })
}

export function preferenceLabel(value: UiPreferencePatch[PreferenceKey]): string {
  if (typeof value === 'number') return `${value}%`
  if (typeof value === 'boolean') return value ? 'On' : 'Off'
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : 'Inherit'
}

/** Keep only scope-owned entries. An explicit default still overrides a parent. */
export function preferenceChanges(saved: Partial<UiPreferences>, draft: Partial<UiPreferences>): UiPreferencePatch {
  return Object.fromEntries(PREFERENCE_ROWS.flatMap(({ key }) =>
    draft[key] === saved[key] ? [] : [[key, draft[key] ?? 'inherit']],
  ))
}

export function cyclePreference(
  draft: Partial<UiPreferences>,
  row: (typeof PREFERENCE_ROWS)[number],
  step: number,
  inherited: Partial<UiPreferences> = {},
): Partial<UiPreferences> {
  const choices: readonly UiPreferences[keyof UiPreferences][] = row.choices
  const index = choices.indexOf(draft[row.key] ?? inherited[row.key] ?? UI_PREFERENCE_DEFAULTS[row.key])
  return {
    ...draft,
    [row.key]: choices[(index + step + choices.length) % choices.length],
  }
}

export const SHORTCUT_CATEGORIES = [
  'All',
  'Navigation',
  'Files',
  'Changes',
  'Jobs & diagnostics',
  'Chat & reader',
  'Workboard',
  'Preferences',
] as const
export type ShortcutCategory = (typeof SHORTCUT_CATEGORIES)[number]
type Shortcut = {
  category: Exclude<ShortcutCategory, 'All'>
  label: string
  keys?: string
  command?: string
  context?: string
  palette?: string
  paletteId?: string
  description?: string
}

function navigationShortcuts(bindings?: WorkspaceKeymap): Shortcut[] {
  return workspaceCommandIds.map(id => {
    const { label, defaultKey, slash, palette, description } = workspaceCommandInfo(id)
    return {
      category: 'Navigation', label, keys: workspaceKeyLabel(bindings?.[id] ?? defaultKey), context: 'bare Chat',
      command: slash, palette: palette?.label, paletteId: palette?.id, description,
    }
  })
}

// Read-only discovery. Each contextual chord is labeled; these entries do not register bindings.
const WORKSPACE_SHORTCUTS: readonly Shortcut[] = [
  { category: 'Navigation', keys: 'Ctrl+P', label: 'Command palette', context: 'Chat' },
  {
    category: 'Navigation',
    keys: 'F5',
    label: 'Switch pane focus',
    context: 'split layout',
  },
  { category: 'Navigation', keys: 'B', label: 'Open Workboard', context: 'Workspace overview' },
  { category: 'Files', keys: 'F6', label: 'File and editor actions' },
  { category: 'Files', keys: 'Q', label: 'Quick Open', context: 'file tree' },
  { category: 'Files', keys: 'Ctrl+Shift+F', label: 'Search project text' },
  {
    category: 'Files',
    keys: 'Ctrl+Shift+H',
    label: 'Replace in project (review first)',
  },
  { category: 'Files', keys: 'Ctrl+Shift+L', label: 'Reveal active file' },
  {
    category: 'Files',
    keys: 'Ctrl+Shift+N',
    label: 'File actions: new, move, delete',
  },
  { category: 'Files', keys: 'Ctrl+Shift+R', label: 'Recover editor drafts' },
  {
    category: 'Files',
    keys: 'Ctrl+S',
    label: 'Save file',
    context: 'editor focused',
  },
  { category: 'Changes', keys: 'F6', label: 'Changes actions' },
  { category: 'Changes', keys: 'B', label: 'Compare branch' },
  { category: 'Changes', keys: 'H', label: 'File history' },
  { category: 'Changes', keys: 'L', label: 'File blame' },
  {
    category: 'Changes',
    keys: '/',
    label: 'Find in diff',
    context: 'diff open',
  },
  {
    category: 'Changes',
    keys: '[ / ]',
    label: 'Previous / next hunk',
    context: 'diff focused',
  },
  {
    category: 'Changes',
    command: workspaceCommandInfo('captured-changes').slash,
    label: 'Retained change receipts',
  },
  {
    category: 'Jobs & diagnostics',
    keys: 'T',
    label: 'Task terminals',
    context: 'Jobs',
  },
  {
    category: 'Jobs & diagnostics',
    keys: 'P',
    label: 'Problems',
    context: 'Jobs',
  },
  {
    category: 'Jobs & diagnostics',
    keys: 'S / F',
    label: 'Filter severity / source',
    context: 'Problems',
  },
  {
    category: 'Chat & reader',
    keys: 'F6',
    label: 'Conversation controls',
    context: 'Chat',
  },
  {
    category: 'Chat & reader',
    keys: 'F9',
    label: 'Older output page',
    context: 'paged reader',
  },
  {
    category: 'Chat & reader',
    keys: 'Shift+F9',
    label: 'Newer output page',
    context: 'paged reader',
  },
  {
    category: 'Chat & reader',
    command: '/history',
    label: 'Conversation history',
  },
  {
    category: 'Chat & reader',
    command: '/theme:toggle',
    label: 'Toggle theme for this session',
  },
  {
    category: 'Chat & reader',
    command: '/help',
    label: 'Full local command directory',
  },
  { category: 'Workboard', keys: 'T', label: 'Next needs me', context: 'Workboard' },
  { category: 'Workboard', keys: 'Enter', label: 'Inspect selected evidence' },
  { category: 'Workboard', keys: 'P', label: 'Pin/unpin' },
  { category: 'Workboard', keys: 'D', label: 'Worktree dock' },
  { category: 'Workboard', keys: 'W', label: 'Filter worktree scope' },
  { category: 'Workboard', keys: 'S', label: 'Preferences' },
  { category: 'Preferences', keys: '/', label: 'Search preferences' },
  { category: 'Preferences', keys: 'G', label: 'Change scope' },
  { category: 'Preferences', keys: 'I / D', label: 'Inherit / reset to default' },
  { category: 'Preferences', keys: 'S / Y', label: 'Review / confirm changes' },
  { category: 'Preferences', keys: 'K', label: 'Navigation keymap', palette: 'Navigation keymap' },
  { category: 'Preferences', keys: 'P', command: '/setup', label: 'Stage provider setup', context: 'local Chat' },
  { category: 'Preferences', keys: 'M', command: '/models', label: 'Stage model setup', context: 'local Chat' },
]

export function findWorkspaceShortcuts(
  query: string,
  category: ShortcutCategory = 'All',
  translate?: (label: string) => string,
  bindings?: WorkspaceKeymap,
) {
  const terms = query
    .toLowerCase()
    .split(/[\s+]+/)
    .filter(Boolean)
  return [...navigationShortcuts(bindings), ...WORKSPACE_SHORTCUTS].filter((entry) => {
    if (category !== 'All' && category !== entry.category) return false
    const text = [
      entry.keys,
      entry.command,
      entry.label,
      entry.category,
      entry.context,
      entry.description,
      entry.paletteId,
      entry.palette && `palette Ctrl+P ${entry.palette}`,
      translate?.(entry.label),
      translate?.(entry.category),
      entry.context && translate?.(entry.context),
    ]
      .join(' ')
      .toLowerCase()
    return terms.every((term) => text.includes(term))
  })
}
