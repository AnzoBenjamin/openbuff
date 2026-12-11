import {
  effectiveWorkspaceNavigationKeys,
  isWorkspaceNavKey,
} from './workspace-keybindings'

import type { WorkspaceNavPreferences } from './workspace-keybindings'

/** Bare-Chat destinations only. Contextual shortcuts and effect controls are not commands here. */
export const WORKSPACE_COMMANDS = {
  files: { label: 'Files', defaultKey: 'f2', description: 'Open the workspace file browser.' },
  changes: { label: 'Changes', defaultKey: 'f3', description: 'Open workspace changes.' },
  chat: { label: 'Chat', defaultKey: 'f4', description: 'Return to Chat.' },
  workspace: { label: 'Workspace', defaultKey: 'f7', description: 'Open the workspace overview.' },
  activity: { label: 'Agents', defaultKey: 'f8', description: 'Open agent activity.' },
  extensions: { label: 'Extensions', defaultKey: 'f9', description: 'Open workspace extensions.' },
  jobs: { label: 'Jobs', defaultKey: 'f10', description: 'Open workspace jobs.' },
  terminal: { label: 'Terminal', defaultKey: 'off', description: 'Open the task terminals view.' },
  problems: { label: 'Problems', defaultKey: 'off', description: 'Open workspace diagnostics.' },
  workboard: { label: 'Workboard', defaultKey: 'off', description: 'Open the Workboard.' },
  preferences: { label: 'Preferences', defaultKey: 'off', description: 'Open workspace preferences.' },
  dock: { label: 'Dock', defaultKey: 'off', description: 'Open the worktree dock.' },
  'captured-changes': { label: 'Captured changes', defaultKey: 'off', description: 'Browse retained change receipts.' },
} as const satisfies Record<string, { label: string; defaultKey: string; description: string }>

export type WorkspaceCommandId = keyof typeof WORKSPACE_COMMANDS
export type WorkspaceKeymapOverrides = Partial<Record<WorkspaceCommandId, string>>
export type WorkspaceKeymap = Readonly<Record<WorkspaceCommandId, string>>

const commandIds = Object.keys(WORKSPACE_COMMANDS) as WorkspaceCommandId[]
const defaults = Object.fromEntries(commandIds.map(id => [id, WORKSPACE_COMMANDS[id].defaultKey])) as WorkspaceKeymap
const isCommandId = (id: string): id is WorkspaceCommandId => Object.hasOwn(WORKSPACE_COMMANDS, id)
const functionKey = /^f(?:[1-4789]|1[0-2])$/i
const printable = /^[\p{L}\p{N}\p{P}\p{S}]$/u

function printableStroke(name: string): string | undefined {
  if (printable.test(name)) return /^[A-Z]$/.test(name) ? name.toLowerCase() : name
  return undefined
}

function bindingKey(value: unknown): string | undefined {
  // At most 3 units for the starter, one space and one printable code point.
  if (typeof value !== 'string' || value.length > 6) return undefined
  const [first, second, extra] = value.split(' ')
  if (extra !== undefined) return undefined
  const key = first.toLowerCase()
  if (key === 'off' && second === undefined) return key
  if (!functionKey.test(key)) return undefined
  if (second === undefined) return key
  const trailing = printableStroke(second)
  return trailing === undefined ? undefined : `${key} ${trailing}`
}

/** Syntax only; a complete candidate map must also pass conflict validation. */
export const isWorkspaceKeymapBinding = (value: unknown): value is string => bindingKey(value) !== undefined

function isOverridesRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function conflictIssues(bindings: WorkspaceKeymap): string[] {
  const issues: string[] = []
  for (const [index, id] of commandIds.entries()) {
    const key = bindings[id]
    if (key === 'off') continue
    const label = WORKSPACE_COMMANDS[id].label
    for (const other of commandIds.slice(index + 1)) {
      const otherKey = bindings[other]
      const otherLabel = WORKSPACE_COMMANDS[other].label
      if (key === otherKey) {
        issues.push(`${key.replace(/^f/, 'F')} is assigned to both ${label} and ${otherLabel}.`)
      } else if (key.startsWith(`${otherKey} `) || otherKey.startsWith(`${key} `)) {
        const prefix = key.split(' ')[0].toUpperCase()
        issues.push(`${prefix} has a shortcut/prefix overlap between ${label} and ${otherLabel}.`)
      }
    }
  }
  return issues
}

export function resolveWorkspaceKeymap(
  overrides: unknown,
  legacy: WorkspaceNavPreferences = {},
): { bindings: WorkspaceKeymap; issues: readonly string[] } {
  const candidate = {
    ...defaults,
    problems: isWorkspaceNavKey(legacy.problemsShortcut) ? legacy.problemsShortcut : defaults.problems,
    workboard: isWorkspaceNavKey(legacy.workboardShortcut) ? legacy.workboardShortcut : defaults.workboard,
  }
  const issues: string[] = []
  if (isOverridesRecord(overrides)) {
    for (const [id, value] of Object.entries(overrides)) {
      if (!isCommandId(id)) {
        // A manually edited ID may contain terminal controls or arbitrary text.
        const name = /^[A-Za-z0-9_-]{1,64}$/.test(id) ? `: ${id}` : ''
        issues.push(`Unknown workspace command ID${name}.`)
        continue
      }
      const key = bindingKey(value)
      if (key !== undefined) candidate[id] = key
      else issues.push(`${WORKSPACE_COMMANDS[id].label}: use off, F1–F12 (F5/F6 reserved), or a function key followed by one printable non-space character.`)
    }
  } else if (overrides !== undefined) {
    issues.push('Workspace keymap overrides must be an object.')
  }
  issues.push(...conflictIssues(candidate))
  if (!issues.length) return { bindings: Object.freeze(candidate), issues }

  // A manual edit is one proposed map, never a partly active remapping. Keep
  // the built-ins and any legacy aliases that were safe before that edit.
  const safeLegacy = effectiveWorkspaceNavigationKeys(legacy)
  return {
    bindings: Object.freeze({ ...defaults, problems: safeLegacy.problemsShortcut, workboard: safeLegacy.workboardShortcut }),
    issues,
  }
}

/** Decode only unmodified keys; printable strokes can only complete a chord. */
export function workspaceKeyStroke(event: {
  name: string
  ctrl?: boolean
  meta?: boolean
  option?: boolean
  shift?: boolean
}): string | undefined {
  if (event.ctrl || event.meta || event.option || event.shift) return undefined
  return functionKey.test(event.name) ? event.name.toLowerCase() : printableStroke(event.name)
}

export function matchWorkspaceKey(
  bindings: WorkspaceKeymap,
  stroke: string,
  pending?: string,
): { kind: 'dispatch'; id: WorkspaceCommandId } | { kind: 'prefix'; prefix: string } | { kind: 'none' } {
  if (pending !== undefined) {
    if (!functionKey.test(pending) || !printable.test(stroke)) return { kind: 'none' }
    const id = commandIds.find(command => bindings[command] === `${pending} ${stroke}`)
    return id ? { kind: 'dispatch', id } : { kind: 'none' }
  }
  if (!functionKey.test(stroke)) return { kind: 'none' }
  const id = commandIds.find(command => bindings[command] === stroke)
  if (id) return { kind: 'dispatch', id }
  const prefix = `${stroke} `
  return commandIds.some(command => bindings[command].startsWith(prefix) && printable.test(bindings[command].slice(prefix.length)))
    ? { kind: 'prefix', prefix: stroke }
    : { kind: 'none' }
}
