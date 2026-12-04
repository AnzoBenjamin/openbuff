import { describe, expect, test } from 'bun:test'

import { resolveExtensions, toLegacyRecord } from '../resolve'

import type { ExtensionCandidate } from '../types'

const c = (
  id: string,
  scope: ExtensionCandidate<string>['scope'],
  order: number,
  value = `${scope}:${id}`,
): ExtensionCandidate<string> => ({
  kind: 'skill',
  id,
  scope,
  order,
  sourcePath: `/${scope}/${id}/SKILL.md`,
  value,
})

describe('resolveExtensions', () => {
  test('later order wins and loser is kept as shadow', () => {
    const snap = resolveExtensions('skill', [
      c('meta', 'global', 0),
      c('meta', 'project', 3),
    ])
    expect(snap.entries).toHaveLength(1)
    const [entry] = snap.entries
    expect(entry.scope).toBe('project')
    expect(entry.shadows.map((s) => s.scope)).toEqual(['global'])
    expect(entry.diagnostics[0]?.code).toBe('shadowed')
  })

  test('legacy projection matches Object.assign merge', () => {
    const dirs = [
      { a: 'g-a', b: 'g-b' },
      { b: 'p-b', c: 'p-c' },
    ]
    const expected = Object.assign({}, ...dirs)
    const candidates = dirs.flatMap((dir, order) =>
      Object.entries(dir).map(([id, v]) =>
        c(id, order === 0 ? 'global' : 'project', order, v),
      ),
    )
    const legacy = toLegacyRecord(resolveExtensions('skill', candidates))
    expect(legacy).toEqual(expected)
    expect(Object.keys(legacy)).toEqual(Object.keys(expected))
  })

  test('equal order: last inserted wins', () => {
    const snap = resolveExtensions('skill', [
      c('x', 'project', 2, 'first'),
      c('x', 'project', 2, 'second'),
    ])
    expect(snap.entries[0].value).toBe('second')
  })

  test('ignores candidates of another kind', () => {
    const snap = resolveExtensions('mcp', [c('x', 'global', 0)])
    expect(snap.entries).toEqual([])
  })
})
