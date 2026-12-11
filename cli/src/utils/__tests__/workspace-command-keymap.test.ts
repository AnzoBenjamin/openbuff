import { expect, test } from 'bun:test'

import {
  matchWorkspaceKey,
  resolveWorkspaceKeymap,
  WORKSPACE_COMMANDS,
  workspaceKeyStroke,
} from '../workspace-command-keymap'

import type { WorkspaceKeymap } from '../workspace-command-keymap'

const defaults: WorkspaceKeymap = {
  files: 'f2',
  changes: 'f3',
  chat: 'f4',
  workspace: 'f7',
  activity: 'f8',
  extensions: 'f9',
  jobs: 'f10',
  terminal: 'off',
  problems: 'off',
  workboard: 'off',
  preferences: 'off',
  dock: 'off',
  'captured-changes': 'off',
}

test('only workspace navigation commands have the existing bare-Chat defaults', () => {
  expect(Object.keys(WORKSPACE_COMMANDS).sort()).toEqual(Object.keys(defaults).sort())
  expect(WORKSPACE_COMMANDS.activity.label).toBe('Agents')
  expect(resolveWorkspaceKeymap(undefined)).toEqual({ bindings: defaults, issues: [] })
  for (const [id, command] of Object.entries(WORKSPACE_COMMANDS)) {
    expect<string>(command.defaultKey).toBe(defaults[id as keyof WorkspaceKeymap])
    expect(command.label.trim()).not.toBe('')
    expect(command.description.trim()).not.toBe('')
  }
})

test('off displaces a default, an absent override inherits, and chords may share a prefix', () => {
  const { bindings, issues } = resolveWorkspaceKeymap(
    { files: 'off', changes: 'F2', terminal: 'F12 C', dock: 'f12 /', problems: 'f12 é' },
    { workboardShortcut: 'f1', problemsShortcut: 'f12' },
  )
  expect(issues).toEqual([])
  expect(bindings).toEqual({
    ...defaults, files: 'off', changes: 'f2', terminal: 'f12 c', dock: 'f12 /', problems: 'f12 é', workboard: 'f1',
  })
  expect(matchWorkspaceKey(bindings, 'f2')).toEqual({ kind: 'dispatch', id: 'changes' })
  expect(matchWorkspaceKey(bindings, 'f3')).toEqual({ kind: 'none' })
  expect(matchWorkspaceKey(bindings, 'f12')).toEqual({ kind: 'prefix', prefix: 'f12' })
  expect(matchWorkspaceKey(bindings, 'c', 'f12')).toEqual({ kind: 'dispatch', id: 'terminal' })
  expect(matchWorkspaceKey(bindings, '/', 'f12')).toEqual({ kind: 'dispatch', id: 'dock' })
  expect(matchWorkspaceKey(bindings, 'é', 'f12')).toEqual({ kind: 'dispatch', id: 'problems' })
  expect(matchWorkspaceKey(bindings, 'f2', 'f12')).toEqual({ kind: 'none' })
  expect(matchWorkspaceKey(bindings, 'x', 'f12')).toEqual({ kind: 'none' })
  expect(matchWorkspaceKey(bindings, 'c')).toEqual({ kind: 'none' })
})

test('reject malformed, reserved, modified, and unrecognized overrides without partial activation', () => {
  const legacy = { workboardShortcut: 'f11' } as const
  const safe = { ...defaults, workboard: 'f11' }
  for (const key of [
    'f5', 'f6', 'f5 c', 'f6 y', 'f0', 'f01', 'f13', 'ctrl+c', 'y', 'c f12',
    'enter', 'f12 enter', 'f12 ctrl+c', 'f12 f1', 'f12 c x', 'f12  c', 'f12\tc',
    ' f12 c', 'f12 c\n', 'f12 \u001b', 'f12 \u200b', '', false, null, 1, [], undefined,
  ]) {
    const result = resolveWorkspaceKeymap({ files: 'off', dock: key }, legacy)
    expect(result.issues.join(' ')).toContain('Dock')
    expect(result.bindings).toEqual(safe)
  }
  for (const id of ['approve', 'run-tool', 'f2', 'constructor', '__proto__']) {
    const result = resolveWorkspaceKeymap({ [id]: 'f12' }, legacy)
    expect(result.issues.join(' ')).toContain(id)
    expect(result.bindings).toEqual(safe)
  }
  for (const invalid of [null, false, 'off', [], new Date()]) {
    const result = resolveWorkspaceKeymap(invalid, legacy)
    expect(result.issues).not.toHaveLength(0)
    expect(result.bindings).toEqual(safe)
  }
})

test('duplicates and single/prefix collisions report both commands and fall back', () => {
  const examples = [
    { overrides: { jobs: 'F2' }, diagnostic: /assigned to both Files and Jobs/ },
    { overrides: { dock: 'f2 c' }, diagnostic: /prefix.*Files.*Dock/ },
    { overrides: { terminal: 'f12 c', dock: 'F12 C' }, diagnostic: /assigned to both Terminal and Dock/ },
  ]
  for (const { overrides, diagnostic } of examples) {
    const result = resolveWorkspaceKeymap(overrides)
    expect(result.issues.join(' ')).toMatch(diagnostic)
    expect(result.bindings).toEqual(defaults)
  }
  const legacy = { workboardShortcut: 'f12', problemsShortcut: 'f12' } as const
  expect(resolveWorkspaceKeymap(undefined, legacy)).toMatchObject({
    bindings: defaults,
    issues: [expect.stringMatching(/assigned to both Problems and Workboard/)],
  })
  expect(resolveWorkspaceKeymap({ problems: 'off' }, legacy)).toEqual({
    bindings: { ...defaults, workboard: 'f12' },
    issues: [],
  })
  expect(resolveWorkspaceKeymap({ dock: 'f12 c' }, { workboardShortcut: 'f12' })).toMatchObject({
    bindings: { ...defaults, workboard: 'f12' },
    issues: [expect.stringMatching(/prefix.*Workboard.*Dock/)],
  })
})

test('stroke conversion and matching never take reserved or printable first strokes', () => {
  const { bindings } = resolveWorkspaceKeymap({ dock: 'f12 y' })
  expect(workspaceKeyStroke({ name: 'F12' })).toBe('f12')
  expect(workspaceKeyStroke({ name: 'Y' })).toBe('y')
  expect(workspaceKeyStroke({ name: '?' })).toBe('?')
  expect(workspaceKeyStroke({ name: '🙂' })).toBe('🙂')
  for (const event of [
    { name: 'c', ctrl: true }, { name: 'y', meta: true }, { name: 'y', option: true },
    { name: 'y', shift: true }, { name: 'f2', shift: true }, { name: 'f5' },
    { name: 'f6' }, { name: 'f13' }, { name: 'escape' }, { name: 'return' },
    { name: 'space' }, { name: '\n' }, { name: '\u001b' },
  ]) expect(workspaceKeyStroke(event)).toBeUndefined()

  const unsafe = { ...bindings, files: 'y', chat: 'f5', changes: 'f6 z' }
  for (const stroke of ['y', 'f5', 'f6', 'ctrl+c', 'off', 'f12 y']) {
    expect(matchWorkspaceKey(unsafe, stroke)).toEqual({ kind: 'none' })
  }
  expect(matchWorkspaceKey(unsafe, 'z', 'f6')).toEqual({ kind: 'none' })
  expect(matchWorkspaceKey(bindings, 'y', 'f12')).toEqual({ kind: 'dispatch', id: 'dock' })
})
