import { describe, expect, test } from 'bun:test'

import {
  checkBudgets,
  oldestTranscriptRow,
  summarize,
} from '../measure-cli-baseline'

describe('CLI benchmark oracle', () => {
  test('uses nearest-rank percentiles without mutating the input', () => {
    const samples = [20, 10, 15, 12, 13]
    expect(summarize(samples)).toEqual({
      count: 5,
      min: 10,
      p50: 13,
      p95: 20,
      max: 20,
    })
    expect(samples).toEqual([20, 10, 15, 12, 13])
    expect(() => summarize([])).toThrow()
    expect(() => summarize([Infinity])).toThrow()
  })

  test('fails closed on partial, repeated, out-of-range, failed and nonfinite samples', () => {
    const first = {
      name: 'input',
      run: 0,
      outcome: 'observed' as const,
      value: 10,
    }
    const second = { ...first, run: 1, value: 20 }
    const budget = { input: { p95Below: 21 } }
    expect(checkBudgets([first, second], budget, 2)).toEqual([])
    for (const rows of [
      [],
      [first],
      [first, first],
      [first, { ...second, run: 2 }],
      [first, { ...second, outcome: 'failed' as const }],
      [first, { ...second, value: Number.NaN }],
    ])
      expect(checkBudgets(rows, budget, 2)).toHaveLength(1)
    expect(
      checkBudgets([first, second], { input: { p95Below: 20 } }, 2),
    ).toEqual(['input: p95 20 is not below 20'])
  })

  test('reads the visible transcript rows, not status or unpadded IDs', () => {
    expect(
      oldestTranscriptRow('Workspace\nB32 transcript row 001 text\n'),
    ).toBeUndefined()
    expect(
      oldestTranscriptRow(
        '\n   B32 transcript row 496 text\n    B32 transcript row 478 text\n',
      ),
    ).toBe(478)
  })
})
