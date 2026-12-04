import { describe, expect, test } from 'bun:test'

import { resolveExtensions, toLegacyRecord } from '../resolve'
import {
  applyExtensionsSettings,
  emptyExtensionsSettings,
  mergeExtensionsSettings,
  parseExtensionsSettings,
} from '../settings'

const snap = () =>
  resolveExtensions('skill', [
    { kind: 'skill', id: 'a', scope: 'project', order: 0, sourcePath: '/a', value: 1 },
    { kind: 'skill', id: 'b', scope: 'project', order: 0, sourcePath: '/b', value: 2 },
  ])

describe('extensions settings', () => {
  test('empty settings change nothing', () => {
    const s = applyExtensionsSettings(snap(), emptyExtensionsSettings())
    expect(toLegacyRecord(s)).toEqual(toLegacyRecord(snap()))
    expect(s.diagnostics).toEqual([])
  })

  test('disabled skill is dropped from legacy record', () => {
    const s = applyExtensionsSettings(snap(), { skills: { b: { enabled: false } }, mcpServers: {} })
    expect(toLegacyRecord(s)).toEqual({ a: 1 })
    expect(s.entries.find((e) => e.id === 'b')?.enabled).toBe(false)
  })

  test('project layer overrides global per field', () => {
    const merged = mergeExtensionsSettings([
      { skills: {}, mcpServers: { gh: { enabled: false, tools: ['x'] } } },
      { skills: {}, mcpServers: { gh: { enabled: true } } },
    ])
    expect(merged.mcpServers.gh).toEqual({ enabled: true, tools: ['x'] })
  })

  test('invalid file is reported and ignored', () => {
    expect(parseExtensionsSettings('{ nope', '/x').settings).toBeNull()
    const bad = parseExtensionsSettings('{"skills":{"a":{"enabld":false}}}', '/x')
    expect(bad.settings).toBeNull()
    expect(bad.diagnostics[0].code).toBe('invalid_schema')
  })

  test('unknown names warn', () => {
    const s = applyExtensionsSettings(snap(), { skills: { typo: { enabled: false } }, mcpServers: {} })
    expect(s.diagnostics.map((d) => d.code)).toEqual(['invalid_name'])
  })
})
