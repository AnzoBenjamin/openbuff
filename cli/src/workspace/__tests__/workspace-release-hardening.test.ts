import { describe, expect, test } from 'bun:test'

import {
  evaluatePerformanceBudget,
  measureTerminalCells,
  resolveAccessibleThemePolicy,
  resolveWorkspaceDisplay,
  truncateToTerminalCells,
} from '../workspace-release-hardening'

describe('P11 accessibility, Unicode cell mapping, and performance budgets', () => {
  test('measures and truncates wide CJK/emoji and combining marks without splitting glyphs', () => {
    // 'e' + combining acute accent = 1 cell
    expect(measureTerminalCells('e\u0301')).toBe(1)
    // Two CJK characters = 4 cells
    expect(measureTerminalCells('日本語')).toBe(6)
    // Strips ANSI escapes before measuring
    expect(measureTerminalCells('\x1b[31mhello\x1b[0m')).toBe(5)

    // Truncating 6-cell CJK string to 5 cells leaves 2 CJK chars (4 cells) + '…' (1 cell)
    const truncated = truncateToTerminalCells('日本語', 5)
    expect(truncated).toBe('日本…')
    expect(measureTerminalCells(truncated)).toBeLessThanOrEqual(5)

    // ASCII fallback uses '...'
    expect(truncateToTerminalCells('abcdefghij', 6, { asciiFallback: true })).toBe('abc...')
  })

  test('resolves explicit workspace language with a readable English ASCII fallback', () => {
    expect(resolveWorkspaceDisplay({})).toEqual({ locale: 'en', asciiFallback: false })
    expect(resolveWorkspaceDisplay({ OPENBUFF_WORKSPACE_LOCALE: 'fr' }).locale).toBe('en')
    const requested = { OPENBUFF_WORKSPACE_LOCALE: 'zh-CN' }
    expect(resolveWorkspaceDisplay(requested).locale).toBe('zh-CN')
    for (const env of [{ TERM: 'dumb' }, { OPENBUFF_ASCII: '1' }]) {
      expect(resolveWorkspaceDisplay({ ...requested, ...env })).toEqual({ locale: 'en', asciiFallback: true })
    }
    const path = '界e\u0301/文件.ts'
    expect(truncateToTerminalCells(path, 6, { asciiFallback: true })).toBe('界e\u0301...')
    expect(truncateToTerminalCells(path, 5, { asciiFallback: true })).toBe('界...')
  })

  test('resolves accessible theme policy for ASCII fallback and terminal-default backgrounds', () => {
    const ascii = resolveAccessibleThemePolicy({
      asciiFallback: true,
      terminalDefaultBackground: true,
      highContrast: true,
    })
    expect(ascii.backgroundColor).toBeNull()
    expect(ascii.borders.horizontal).toBe('-')
    expect(ascii.borders.topLeft).toBe('+')
    expect(ascii.ellipsis).toBe('...')

    const unicode = resolveAccessibleThemePolicy({
      asciiFallback: false,
      terminalDefaultBackground: false,
      themeBackground: '#101418',
    })
    expect(unicode.backgroundColor).toBe('#101418')
    expect(unicode.borders.horizontal).toBe('─')
  })

  test('evaluates latency and memory budgets into source-free benchmark receipts', () => {
    const passReceipt = evaluatePerformanceBudget(
      [4, 8, 12, 15, 22, 31, 45],
      { metric: 'input-to-frame', p95MaxMs: 50, maxMemoryDeltaMiB: 64 },
      18.5,
    )
    expect(passReceipt.passed).toBe(true)
    expect(passReceipt.p95Ms).toBeLessThanOrEqual(50)
    expect(passReceipt.memoryDeltaMiB).toBe(18.5)

    const failLatency = evaluatePerformanceBudget([10, 20, 60, 80, 120], {
      metric: 'input-to-frame',
      p95MaxMs: 50,
    })
    expect(failLatency.passed).toBe(false)
    expect(failLatency.reason).toContain('exceeded budget')

    const failMemory = evaluatePerformanceBudget(
      [5, 6, 7],
      { metric: 'large-file-open', p95MaxMs: 300, maxMemoryDeltaMiB: 64 },
      72,
    )
    expect(failMemory.passed).toBe(false)
    expect(failMemory.reason).toContain('Memory delta')
  })
})

test('handles grapheme clusters and fails incomplete budget receipts', () => {
  expect(measureTerminalCells('👨‍👩‍👧‍👦')).toBe(2)
  expect(truncateToTerminalCells('👨‍👩‍👧‍👦abcd', 3)).toBe('👨‍👩‍👧‍👦…')
  const target = { metric: 'bounded', p95MaxMs: 10, maxMemoryDeltaMiB: 64 }
  expect(evaluatePerformanceBudget([1], target).passed).toBe(false)
  expect(evaluatePerformanceBudget([1, NaN], target, 10).passed).toBe(false)
})
