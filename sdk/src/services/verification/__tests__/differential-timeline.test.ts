import { describe, expect, test } from 'bun:test'

import {
  compareExecutionTimelines,
  type ExecutionTimeline,
  type TimelineObservation,
} from '../differential-timeline'

function makeTimeline(
  label: string,
  events: readonly TimelineObservation[],
  overrides?: Partial<ExecutionTimeline>,
): ExecutionTimeline {
  return Object.freeze({
    timelineId: `tl-${label}`,
    implementationLabel: label,
    alignmentMode: 'operation',
    complete: true,
    missingSpans: Object.freeze([]),
    events: Object.freeze(events),
    ...overrides,
  })
}

describe('TV-27 shared execution timeline & differential comparator', () => {
  const event: TimelineObservation = { eventId: 'e', inputId: 'input', alignmentKey: 'op', logicalClock: 1, kind: 'numeric', target: 'value', value: 1 }

  test('empty recordings and known capture gaps cannot establish a match', () => {
    for (const [baseline, candidate] of [
      [makeTimeline('a', []), makeTimeline('b', [])],
      [makeTimeline('a', [event], { missingSpans: [{ afterLogicalIndex: 0, reason: 'lost event' }] }), makeTimeline('b', [event])],
    ]) {
      const comparison = compareExecutionTimelines({ propertyId: 'nonvacuous', baseline, candidate, policy: { alignmentMode: 'operation' } })
      expect(comparison.status).toBe('inconclusive')
      expect(comparison.witness).toBeUndefined()
    }
  })

  test('different input identities or observation kinds are incomparable', () => {
    for (const changed of [{ inputId: 'different-input' }, { inputId: '' }, { kind: 'decimal' as const }]) {
      const comparison = compareExecutionTimelines({
        propertyId: 'same-inputs', baseline: makeTimeline('a', [event]), candidate: makeTimeline('b', [{ ...event, ...changed }]),
        policy: { alignmentMode: 'operation' },
      })
      expect(comparison.status).toBe('inconclusive')
      expect(comparison.witness).toBeUndefined()
    }
  })

  test('duplicate normalization cannot erase a different input or observation kind', () => {
    for (const changed of [{ inputId: 'different-input' }, { kind: 'state' as const }]) {
      const comparison = compareExecutionTimelines({
        propertyId: 'identity-before-dedup', baseline: makeTimeline('a', [event]),
        candidate: makeTimeline('b', [event, { ...event, eventId: 'other', ...changed }]),
        policy: { alignmentMode: 'operation', deduplicateAdjacentDuplicates: true },
      })
      expect(comparison.status).toBe('inconclusive')
    }
  })

  test('unknown sampling settings and invalid tolerances cannot produce comparison evidence', () => {
    const base = makeTimeline('a', [event], { samplingRateHz: 100 })
    expect(compareExecutionTimelines({ propertyId: 'sampling', baseline: base, candidate: makeTimeline('b', [event]), policy: { alignmentMode: 'operation' } }).status).toBe('inconclusive')
    for (const tolerance of [NaN, Infinity, -1]) {
      expect(compareExecutionTimelines({ propertyId: 'tolerance', baseline: base, candidate: base, policy: { alignmentMode: 'operation', numericAbsTolerance: tolerance } }).status).toBe('inconclusive')
    }
  })

  test('preflights late identity/kind mismatches before any earlier behavioral result', () => {
    for (const changed of [{ inputId: 'different' }, { kind: 'state' as const }]) {
      for (const first of [{ value: 2 }, { target: 'other' }, {}]) {
        const later = { ...event, eventId: 'later', alignmentKey: 'later' }
        const result = compareExecutionTimelines({
          propertyId: 'preflight',
          baseline: makeTimeline('a', [event, later]),
          candidate: makeTimeline('b', [{ ...event, ...first }, { ...later, ...changed }]),
          policy: { alignmentMode: 'operation' },
          externalExpected: { 'op:value': 3 },
        })
        expect(result.status).toBe('inconclusive')
        expect(result.comparedEvents).toBe(0)
        expect(result.witness).toBeUndefined()
      }
    }
  })

  test('rejects lossy, executable, nonplain and unbounded values without throwing or witnesses', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    let deep: unknown = null
    for (let i = 0; i < 66; i++) deep = [deep]
    const getter = Object.defineProperty({}, 'value', { enumerable: true, get() { throw new Error('must not execute') } })
    const unsupported: unknown[] = [
      NaN, Infinity, -Infinity, undefined, () => 1, Symbol('value'), BigInt(1),
      { value: NaN }, { value: undefined }, [undefined], cyclic, { nested: BigInt(1) },
      new Date(), new Map(), getter, Array(2), deep, Array(10_001).fill(null),
    ]
    for (const value of unsupported) {
      const valid = { ...event, kind: 'state' as const, value: null }
      const invalid = { ...valid, value }
      for (const [baseline, candidate] of [[invalid, valid], [valid, invalid]]) {
        const result = compareExecutionTimelines({
          propertyId: 'safe-values', baseline: makeTimeline('a', [baseline!]), candidate: makeTimeline('b', [candidate!]),
          policy: { alignmentMode: 'operation' },
        })
        expect(result.status).toBe('inconclusive')
        expect(result.witness).toBeUndefined()
      }
    }
    const nested = compareExecutionTimelines({
      propertyId: 'nested-nan-null', baseline: makeTimeline('a', [{ ...event, kind: 'state', value: { n: NaN } }]),
      candidate: makeTimeline('b', [{ ...event, kind: 'state', value: { n: null } }]),
      policy: { alignmentMode: 'operation' },
    })
    expect(nested.status).toBe('inconclusive')
    expect(nested.witness).toBeUndefined()
  })

  test('numeric values require finite numbers and decimal equality preserves types', () => {
    for (const value of [null, '1', {}, true]) {
      expect(compareExecutionTimelines({
        propertyId: 'numeric-type', baseline: makeTimeline('a', [{ ...event, value }]),
        candidate: makeTimeline('b', [{ ...event, value }]), policy: { alignmentMode: 'operation' },
      }).status).toBe('inconclusive')
    }
    for (const exactDecimal of [true, false]) {
      const result = compareExecutionTimelines({
        propertyId: 'decimal-type', baseline: makeTimeline('a', [{ ...event, kind: 'decimal', value: 1 }]),
        candidate: makeTimeline('b', [{ ...event, kind: 'decimal', value: '1' }]),
        policy: { alignmentMode: 'operation', exactDecimal },
      })
      expect(result.status).toBe('diverged')
    }
  })

  test('structural equality ignores object key order but preserves nested types and array order', () => {
    for (const [left, right, status] of [
      [{ a: 1, b: [true, null] }, { b: [true, null], a: 1 }, 'match'],
      [{ a: 1 }, { a: '1' }, 'diverged'],
      [[1, 2], [2, 1], 'diverged'],
    ] as const) {
      const result = compareExecutionTimelines({
        propertyId: 'structural', baseline: makeTimeline('a', [{ ...event, kind: 'state', value: left }]),
        candidate: makeTimeline('b', [{ ...event, kind: 'state', value: right }]), policy: { alignmentMode: 'operation' },
      })
      expect(result.status).toBe(status)
    }
  })

  test('normalization uses structural equality without erasing types, input identity or kind', () => {
    const first = { ...event, kind: 'state' as const, value: { a: 1, b: 2 }, unorderedGroup: 'group' }
    const reordered = { ...first, eventId: 'second', value: { b: 2, a: 1 } }
    const other = { ...first, eventId: 'third', value: { a: '1', b: 2 } }
    const policy = { alignmentMode: 'operation' as const, deduplicateAdjacentDuplicates: true, allowDeclaredUnorderedGroups: true }
    expect(compareExecutionTimelines({
      propertyId: 'normalization', baseline: makeTimeline('a', [first, other]),
      candidate: makeTimeline('b', [other, first, reordered]), policy,
    }).status).toBe('match')
    expect(compareExecutionTimelines({
      propertyId: 'typed-dedup', baseline: makeTimeline('a', [first]), candidate: makeTimeline('b', [first, other]),
      policy: { ...policy, allowDeclaredUnorderedGroups: false },
    }).status).toBe('inconclusive')
    for (const changed of [{ inputId: 'different' }, { kind: 'message' as const }]) {
      const result = compareExecutionTimelines({
        propertyId: 'typed-unordered', baseline: makeTimeline('a', [first, other]),
        candidate: makeTimeline('b', [other, { ...first, ...changed }]), policy,
      })
      expect(result.status).toBe('inconclusive')
      expect(result.witness).toBeUndefined()
    }
  })

  test('unusable external oracle entries prevent even earlier divergence witnesses', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    for (const oracle of [NaN, { nested: NaN }, cyclic, BigInt(1), undefined, '1']) {
      const result = compareExecutionTimelines({
        propertyId: 'oracle-validation', baseline: makeTimeline('a', [event]),
        candidate: makeTimeline('b', [{ ...event, value: 2 }]), policy: { alignmentMode: 'operation' },
        externalExpected: { 'op:value': oracle },
      })
      expect(result.status).toBe('inconclusive')
      expect(result.witness).toBeUndefined()
    }
    expect(compareExecutionTimelines({
      propertyId: 'late-invalid-oracle', baseline: makeTimeline('a', [event]),
      candidate: makeTimeline('b', [{ ...event, value: 2 }]), policy: { alignmentMode: 'operation' },
      externalExpected: { unused: BigInt(1) },
    }).status).toBe('inconclusive')
  })

  test('omitted sampling rates on both recordings explicitly support event-based capture', () => {
    expect(compareExecutionTimelines({
      propertyId: 'event-capture', baseline: makeTimeline('a', [event]), candidate: makeTimeline('b', [event]),
      policy: { alignmentMode: 'operation' },
    }).status).toBe('match')
  })

  test('detects planted decimal rounding, assignment, and message-order divergences and emits TV-32 witness', () => {
    const base = makeTimeline('cobol-ref', [
      { eventId: 'b1', inputId: 'in-1', alignmentKey: 'op-1', logicalClock: 1, kind: 'decimal', target: 'tax_amount', value: '12.35', sourceLink: { file: 'cobol/tax.cbl', line: 42 } },
      { eventId: 'b2', inputId: 'in-1', alignmentKey: 'op-2', logicalClock: 2, kind: 'decimal', target: 'total', value: '112.35' },
    ])
    const cand = makeTimeline('rust-port', [
      { eventId: 'c1', inputId: 'in-1', alignmentKey: 'op-1', logicalClock: 1, kind: 'decimal', target: 'tax_amount', value: '12.34', sourceLink: { file: 'rust/src/tax.rs', line: 19 } },
      { eventId: 'c2', inputId: 'in-1', alignmentKey: 'op-2', logicalClock: 2, kind: 'decimal', target: 'total', value: '112.34' },
    ])

    const res = compareExecutionTimelines({
      propertyId: 'cobol-to-rust-decimal',
      baseline: base,
      candidate: cand,
      policy: { alignmentMode: 'operation', exactDecimal: true },
    })

    expect(res.status).toBe('diverged')
    expect(res.earliestMismatch?.alignmentKey).toBe('op-1')
    expect(res.earliestMismatch?.target).toBe('tax_amount')
    expect(res.earliestMismatch?.baselineValue).toBe('12.35')
    expect(res.earliestMismatch?.candidateValue).toBe('12.34')
    expect(res.witness?.producerKind).toBe('differential')
    expect(res.witness?.sourceLinks).toHaveLength(2)
  })

  test('supports acceptable floating-point tolerance, declared unordered groups, and adjacent duplicate normalization', () => {
    const base = makeTimeline('fortran', [
      { eventId: 'b1', inputId: 'in-1', alignmentKey: 'step-1', logicalClock: 1, kind: 'numeric', target: 'energy', value: 1.0000001 },
      { eventId: 'b2', inputId: 'in-1', alignmentKey: 'step-2', logicalClock: 2, unorderedGroup: 'fanout', kind: 'message', target: 'msg_a', value: 'ok' },
      { eventId: 'b3', inputId: 'in-1', alignmentKey: 'step-2', logicalClock: 3, unorderedGroup: 'fanout', kind: 'message', target: 'msg_b', value: 'ok' },
    ])
    const cand = makeTimeline('python', [
      { eventId: 'c1', inputId: 'in-1', alignmentKey: 'step-1', logicalClock: 1, kind: 'numeric', target: 'energy', value: 1.0000002 },
      { eventId: 'c1-dup', inputId: 'in-1', alignmentKey: 'step-1', logicalClock: 1, kind: 'numeric', target: 'energy', value: 1.0000002 },
      { eventId: 'c2', inputId: 'in-1', alignmentKey: 'step-2', logicalClock: 2, unorderedGroup: 'fanout', kind: 'message', target: 'msg_b', value: 'ok' },
      { eventId: 'c3', inputId: 'in-1', alignmentKey: 'step-2', logicalClock: 3, unorderedGroup: 'fanout', kind: 'message', target: 'msg_a', value: 'ok' },
    ])

    const matched = compareExecutionTimelines({
      propertyId: 'fortran-to-python',
      baseline: base,
      candidate: cand,
      policy: {
        alignmentMode: 'operation',
        numericAbsTolerance: 1e-6,
        allowDeclaredUnorderedGroups: true,
        deduplicateAdjacentDuplicates: true,
      },
    })
    expect(matched.status).toBe('match')
    expect(matched.comparedEvents).toBe(3)
  })

  test('two matching wrong implementations are flagged as both-wrong against external expected output', () => {
    const events: TimelineObservation[] = [
      { eventId: 'e1', inputId: 'in-1', alignmentKey: 'req-1', logicalClock: 1, kind: 'numeric', target: 'sum', value: 99 },
    ]
    const res = compareExecutionTimelines({
      propertyId: 'external-oracle-check',
      baseline: makeTimeline('v1', events, { alignmentMode: 'request' }),
      candidate: makeTimeline('v2', events, { alignmentMode: 'request' }),
      policy: { alignmentMode: 'request' },
      externalExpected: { 'req-1:sum': 100 },
    })

    expect(res.status).toBe('both-wrong')
    expect(res.earliestMismatch?.externalExpectedValue).toBe(100)
    expect(res.witness).toBeDefined()
  })

  test('different sampling rates and truncated recordings stay inconclusive', () => {
    const ev: TimelineObservation[] = [
      { eventId: 'e1', inputId: 'in-1', alignmentKey: 1, logicalClock: 1, kind: 'signal', target: 'clk', value: '1' },
    ]

    const diffRate = compareExecutionTimelines({
      propertyId: 'rate-check',
      baseline: makeTimeline('a', ev, { alignmentMode: 'cycle', samplingRateHz: 100 }),
      candidate: makeTimeline('b', ev, { alignmentMode: 'cycle', samplingRateHz: 200 }),
      policy: { alignmentMode: 'cycle' },
    })
    expect(diffRate.status).toBe('inconclusive')

    const truncated = compareExecutionTimelines({
      propertyId: 'trunc-check',
      baseline: makeTimeline('a', ev, { alignmentMode: 'cycle', complete: true }),
      candidate: makeTimeline('b', ev, { alignmentMode: 'cycle', complete: false }),
      policy: { alignmentMode: 'cycle' },
    })
    expect(truncated.status).toBe('inconclusive')
  })
})
