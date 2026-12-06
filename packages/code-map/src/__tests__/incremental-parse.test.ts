import { describe, expect, test } from 'bun:test'

import { buildTokenCallers, getFileTokenScores } from '../parse'

import type { ParsedFileTokens } from '../parse'

describe('getFileTokenScores incremental reuse', () => {
  test('caller lookup treats inherited object names as ordinary symbols', () => {
    const names = ['toString', 'valueOf', 'constructor', '__proto__']
    const scores = Object.fromEntries(names.map((name) => [name, 1]))
    const callers = buildTokenCallers(
      { 'src/format.ts': scores },
      new Map([
        ['src/format.ts', names],
        ['src/use.ts', [...names, ...names]],
        ['src/other.ts', names],
        ['src/foreign.py', names],
      ]),
    )
    expect(Object.keys(callers)).toEqual(['src/format.ts'])
    expect(Object.keys(callers['src/format.ts']!).sort()).toEqual([...names].sort())
    for (const name of names) {
      expect(callers['src/format.ts']![name]).toEqual(['src/use.ts', 'src/other.ts'])
    }
  })

  test('fresh parsing keeps scores and caller edges for object-prototype names', async () => {
    const names = ['toString', 'valueOf', 'constructor', '__proto__']
    const sources: Record<string, string> = {
      'src/format.ts': `export class Formatter {\n${names.map((name) => `${name}() { return 1 }`).join('\n')}\n}\n`,
      'src/use.ts': `export function useFormatter(value: unknown) {\n${names.map((name) => `value.${name}()`).join('\n')}\n}\n`,
      'src/unrelated.ts': 'export function independentSymbol() { return 42 }\n',
    }
    const result = await getFileTokenScores(
      '/virtual-root',
      Object.keys(sources),
      (filePath) => sources[filePath] ?? null,
    )
    expect(result.diagnostics).toEqual([])
    expect(result.coverage).toMatchObject({ parsedFiles: 3, truncated: false })
    expect(result.tokenScores['src/unrelated.ts']?.independentSymbol).toBeGreaterThan(0)
    // The scoring policy deliberately excludes constructors; the other names
    // must remain ordinary scored symbols rather than inherited object values.
    expect(result.tokenScores['src/format.ts']?.constructor).toBeUndefined()
    for (const name of names.filter((name) => name !== 'constructor')) {
      expect(result.parsed['src/format.ts']?.identifiers).toContain(name)
      const score = result.tokenScores['src/format.ts']?.[name]
      expect(Number.isFinite(score)).toBe(true)
      expect(score).toBeGreaterThan(0)
      expect(result.tokenCallers['src/format.ts']?.[name]).toEqual(['src/use.ts'])
    }
  })

  test('reuses cached parse output instead of re-parsing a file', async () => {
    // A path that does not exist on disk: a real parse would yield nothing, so
    // any score present can only have come from the reused parse data.
    const reuse: Record<string, ParsedFileTokens> = {
      'virtual/does-not-exist.ts': {
        identifiers: ['SentinelSymbol', 'anotherOne'],
        calls: [],
        numLines: 10,
      },
    }

    const data = await getFileTokenScores(
      '/nonexistent-root',
      ['virtual/does-not-exist.ts'],
      undefined,
      reuse,
    )

    const scores = data.tokenScores['virtual/does-not-exist.ts'] ?? {}
    expect(Object.keys(scores)).toContain('SentinelSymbol')
    // And the parsed map echoes the reused entry back for the next round's cache.
    expect(data.parsed['virtual/does-not-exist.ts']?.identifiers).toContain(
      'SentinelSymbol',
    )
  })

  test('returns parsed output for freshly parsed files', async () => {
    // Inline source so this does not depend on process.cwd() / on-disk layout.
    const data = await getFileTokenScores(
      '/virtual-root',
      ['src/parse.ts'],
      () => 'export function parseTokens() { return 1 }\n',
    )
    expect(data.parsed['src/parse.ts']).toBeDefined()
    expect(data.parsed['src/parse.ts'].identifiers.length).toBeGreaterThan(0)
  })

  test('reports deterministic file-budget truncation and spreads work across prefixes', async () => {
    const files = ['apps/a.ts', 'packages/a.ts', 'apps/b.ts', 'packages/b.ts']
    const data = await getFileTokenScores(
      process.cwd(),
      files,
      () => 'export function sharedSymbol() { return 1 }\n',
      undefined,
      { maxFiles: 2, maxFileBytes: 10_000, maxTotalBytes: 100_000 },
    )

    expect(data.coverage).toMatchObject({
      requestedFiles: 4,
      freshParsedFiles: 2,
      skippedFiles: 2,
      fileBudgetExceeded: true,
      byteBudgetExceeded: false,
      truncated: true,
    })
    expect(
      Object.keys(data.parsed).some((file) => file.startsWith('apps/')),
    ).toBe(true)
    expect(
      Object.keys(data.parsed).some((file) => file.startsWith('packages/')),
    ).toBe(true)
    expect(data.coverage.skippedPrefixes).toEqual(['apps', 'packages'])
  })

  test('reports byte-budget and oversized-file coverage separately', async () => {
    const data = await getFileTokenScores(
      process.cwd(),
      ['src/large.ts', 'src/first.ts', 'src/after.ts'],
      (filePath) =>
        filePath.endsWith('large.ts')
          ? 'x'.repeat(50)
          : filePath.endsWith('first.ts')
            ? 'x'.repeat(8)
            : 'x'.repeat(5),
      undefined,
      { maxFiles: 10, maxFileBytes: 10, maxTotalBytes: 10 },
    )

    expect(data.coverage.oversizedFiles).toBe(1)
    expect(data.coverage.byteBudgetExceeded).toBe(true)
    expect(data.coverage.skippedFiles).toBe(2)
    expect(data.coverage.skippedKnownBytes).toBeGreaterThanOrEqual(50)
    expect(data.coverage.truncated).toBe(true)
  })
})
