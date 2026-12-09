import { UI_PREFERENCE_DEFAULTS } from '../../utils/settings'
import { WORKSPACE_NAV_KEYS } from '../../utils/workspace-keybindings'

import type { UiPreferences } from '../../utils/settings'

export const PREFERENCE_ROWS = [
  { key: 'theme', label: 'Theme', choices: ['system', 'dark', 'light'] },
  {
    key: 'landingView',
    label: 'Startup landing',
    choices: ['chat', 'workspace'],
  },
  {
    key: 'autoCopySelection',
    label: 'Auto-copy selection',
    choices: [true, false],
  },
  { key: 'workboardShortcut', label: 'Workboard shortcut', choices: WORKSPACE_NAV_KEYS },
  { key: 'problemsShortcut', label: 'Problems shortcut', choices: WORKSPACE_NAV_KEYS },
] as const

export function preferenceLabel(
  value: UiPreferences[keyof UiPreferences],
): string {
  return typeof value === 'boolean'
    ? value
      ? 'On'
      : 'Off'
    : (value ?? 'off')[0]!.toUpperCase() + (value ?? 'off').slice(1)
}

export function preferenceChanges(
  saved: Partial<UiPreferences>,
  draft: UiPreferences,
): Partial<UiPreferences> {
  return Object.fromEntries(
    PREFERENCE_ROWS.flatMap(({ key }) =>
      (draft[key] ?? UI_PREFERENCE_DEFAULTS[key]) === (saved[key] ?? UI_PREFERENCE_DEFAULTS[key])
        ? []
        : [[key, draft[key]]],
    ),
  )
}

export function cyclePreference(
  draft: UiPreferences,
  row: (typeof PREFERENCE_ROWS)[number],
  step: number,
): UiPreferences {
  const choices: readonly UiPreferences[keyof UiPreferences][] = row.choices
  const index = choices.indexOf(draft[row.key] ?? UI_PREFERENCE_DEFAULTS[row.key])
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
] as const
export type ShortcutCategory = (typeof SHORTCUT_CATEGORIES)[number]
type Shortcut = {
  category: Exclude<ShortcutCategory, 'All'>
  label: string
  keys?: string
  command?: string
  context?: string
}

// Read-only discovery. Each contextual chord is labeled; these entries do not register bindings.
const WORKSPACE_SHORTCUTS: readonly Shortcut[] = [
  {
    category: 'Navigation',
    keys: 'F2',
    command: '/files',
    label: 'Open Files',
  },
  {
    category: 'Navigation',
    keys: 'F3',
    command: '/changes',
    label: 'Open Changes',
  },
  { category: 'Navigation', keys: 'F4', label: 'Return to Chat' },
  {
    category: 'Navigation',
    keys: 'F5',
    label: 'Switch pane focus',
    context: 'split layout',
  },
  {
    category: 'Navigation',
    keys: 'F7',
    command: '/workspace',
    label: 'Workspace overview',
  },
  {
    category: 'Navigation',
    keys: 'B',
    label: 'Open Workboard',
    context: 'Workspace overview',
  },
  { category: 'Navigation', keys: 'F8', label: 'Agent Activity' },
  {
    category: 'Navigation',
    keys: 'F9',
    command: '/extensions',
    label: 'Extensions',
    context: 'bare Chat',
  },
  {
    category: 'Navigation',
    keys: 'F10',
    command: '/jobs',
    label: 'Workspace Jobs',
  },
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
    command: '/captured-changes',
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
]

export function findWorkspaceShortcuts(
  query: string,
  category: ShortcutCategory = 'All',
) {
  const terms = query
    .toLowerCase()
    .split(/[\s+]+/)
    .filter(Boolean)
  return WORKSPACE_SHORTCUTS.filter((entry) => {
    if (category !== 'All' && category !== entry.category) return false
    const text = [
      entry.keys,
      entry.command,
      entry.label,
      entry.category,
      entry.context,
    ]
      .join(' ')
      .toLowerCase()
    return terms.every((term) => text.includes(term))
  })
}
