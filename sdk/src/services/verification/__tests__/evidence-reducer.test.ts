import { describe, expect, test } from 'bun:test'

import type {
  EvidenceId,
  EvidenceKind,
} from '@codebuff/common/types/evidence-graph'
import { reduceEvidenceDecision } from '@codebuff/common/util/evidence-reducer'
import { createEvidenceAuthority } from '../evidence-authority'
import {
  createEvidenceDecisionFixture,
  createUnvalidatedRuntimeFixture,
} from './fixtures/evidence-graph'

function mutableGraph<T>(value: T): MutableGraph<T> {
  return JSON.parse(JSON.stringify(value)) as MutableGraph<T>
}

type MutableGraph<T> = T extends string | number | boolean | null | undefined
  ? T
  : T extends readonly (infer E)[]
    ? MutableGraph<E>[]
    : T extends object
      ? { -readonly [K in keyof T]: MutableGraph<T[K]> }
      : T

const kinds: readonly EvidenceKind[] = [
  'compiler',
  'static-analysis',
  'runtime',
  'example',
  'property-generation',
  'fuzzing',
  'kernel-proof',
  'discharged-vcs',
  'bounded-search',
  'compatibility',
  'measurement',
  'observation',
  'preview',
  'reconstruction',
]

function decide(
  state: ReturnType<typeof createEvidenceDecisionFixture>,
  purpose: 'inspect' | 'verify' | 'compare' = 'verify',
  atMs = 100,
) {
  return reduceEvidenceDecision({
    graph: state.graph,
    claimId: state.claimId,
    purpose,
    evaluatedAtMs: atMs,
    authority: state.authority?.verify,
  })
}

describe('TV-21 canonical eligibility reducer', () => {
  for (const kind of kinds) {
    test(`supports ${kind} only with its required evidence`, () => {
      const state = createEvidenceDecisionFixture(kind)
      const purpose =
        kind === 'observation' ||
        kind === 'preview' ||
        kind === 'reconstruction'
          ? 'inspect'
          : kind === 'measurement'
            ? 'compare'
            : 'verify'
      const result = decide(state, purpose)
      expect(result.node?.data.reasons).toEqual([])
      expect(result.node?.data.eligibility).toBe(
        purpose === 'inspect' ? 'observed' : 'admissible',
      )
      expect(result.node?.data.evidenceKind).toBe(kind)
      expect(result.node?.data.witnessIds).toContain(state.witness.id)
      expect(result.node?.data.evidenceTrail).toContain(state.witness.id)
    })
  }

  test('zero runtime cases never pass', () => {
    const result = decide(
      createEvidenceDecisionFixture('runtime', {
        executions: [],
        complete: false,
      }),
    )
    expect(result.node?.data.eligibility).toBe('ineligible')
    expect(result.node?.data.reasons).toContain('zero-cases')
  })

  test('observed and executed cases can be listed in different orders', () => {
    const result = decide(
      createEvidenceDecisionFixture('runtime', {
        requiredCases: ['case-1', 'case-2'],
        runtimeCases: { executed: ['case-2', 'case-1'] },
      }),
    )
    expect(result.node?.data.eligibility).toBe('admissible')
  })

  test.each([
    [
      'full coverage with one executed case missing',
      {
        requiredCases: ['case-1', 'case-2'],
        runtimeCases: { executed: ['case-1'] },
      },
      'runtime-coverage-mismatch',
    ],
    [
      'equal counts with different observed and executed IDs',
      {
        skippedCases: ['platform-case'],
        runtimeCases: { executed: ['platform-case'], skipped: [] },
      },
      'runtime-coverage-mismatch',
    ],
    [
      'an executed case absent from observed coverage',
      {
        skippedCases: ['platform-case'],
        runtimeCases: { executed: ['case-1', 'platform-case'], skipped: [] },
      },
      'runtime-coverage-mismatch',
    ],
    [
      'a case both executed and discarded',
      { runtimeCases: { discarded: ['case-1'] } },
      'duplicate-case-classification',
    ],
    [
      'a case both skipped and discarded',
      {
        skippedCases: ['platform-case'],
        runtimeCases: { discarded: ['platform-case'] },
      },
      'duplicate-case-classification',
    ],
  ] as const)('rejects runtime evidence reporting %s', (_label, options, reason) => {
    const result = reduceEvidenceDecision({
      ...createUnvalidatedRuntimeFixture(options),
      purpose: 'verify',
      evaluatedAtMs: 100,
    })
    expect(result).toMatchObject({
      node: undefined,
      eligibility: 'ineligible',
      propertyVerdict: 'inconclusive',
      reasons: [{ code: reason }],
    })
  })

  test('detected failures do not become a failed engine run, but still force an inconclusive claim', () => {
    const state = createEvidenceDecisionFixture('runtime', {
      expected: 'fail',
      failures: ['case-1'],
    })
    const result = decide(state)
    expect(result.node?.data.propertyVerdict).toBe('fail')
    expect(result.node?.data.executionStatus).toBe('completed')
    expect(result.node?.data.eligibility).toBe('admissible')
  })

  test('an ordinary healthy claim contradicted by a failed result remains inconclusive', () => {
    const state = createEvidenceDecisionFixture('runtime', {
      observed: 'fail',
      failures: ['case-1'],
    })
    const result = decide(state)
    expect(result.node?.data.eligibility).toBe('ineligible')
    expect(result.node?.data.propertyVerdict).toBe('inconclusive')
    expect(result.node?.data.reasons).toContain('unresolved-contradiction')
  })

  test('skipped, explicitly excluded cases do not erase the observed case counts', () => {
    const result = decide(
      createEvidenceDecisionFixture('runtime', {
        skippedCases: ['platform-case'],
      }),
    )
    expect(result.node?.data.eligibility).toBe('admissible')
    expect(result.node?.data.executionStatus).toBe('completed')
  })

  test.each([
    ['cancelled execution', { cancelled: true }, 'incomplete-execution'],
    [
      'external output with native credit',
      { foreignOrigin: true },
      'foreign-observation',
    ],
    ['a missing artifact link', { noArtifact: true }, 'missing-artifact'],
    [
      'undischarged proof obligations',
      { unresolvedObligation: true },
      'unresolved-obligation',
    ],
    ['revocation', { revoked: true }, 'revoked'],
  ] as const)('refuses %s', (_label, options, reason) => {
    const decision = createEvidenceDecisionFixture('runtime', {
      ...options,
      noArtifact: false,
    })
    const graph = mutableGraph(decision.graph)
    if ('noArtifact' in options && options.noArtifact) {
      const witness = graph.records.find((record) => record.kind === 'witness')!
      witness.data.artifactIds = []
    }
    const result = decide({ ...decision, graph })
    if ('noArtifact' in options && options.noArtifact)
      expect(result.node).toBeUndefined()
    else {
      expect(result.node?.data.eligibility).toBe('ineligible')
      expect(result.node?.data.reasons).toContain(reason)
    }
  })

  test('live authority expires at the exact declared boundary', () => {
    const result = decide(createEvidenceDecisionFixture(), 'verify', 350)
    expect(result.node?.data.eligibility).toBe('ineligible')
    expect(result.node?.data.reasons).toContain('invalid-authority')
  })

  test('a tampered authority signature never grants eligibility', () => {
    const state = createEvidenceDecisionFixture()
    const wrong = createEvidenceAuthority({
      issuer: 'other',
      secret: new Uint8Array(32).fill(1),
    })
    const result = reduceEvidenceDecision({
      graph: state.graph,
      claimId: state.claimId,
      purpose: 'verify',
      evaluatedAtMs: 100,
      authority: wrong.verify,
    })
    expect(result.node?.data.eligibility).toBe('ineligible')
    expect(result.node?.data.reasons).toContain('invalid-authority')
  })

  test('generated fuzz/property seeds are preserved and required', () => {
    const seeded = decide(createEvidenceDecisionFixture('fuzzing', { seed: 0 }))
    expect(seeded.node?.data.eligibility).toBe('admissible')
    const parts = createEvidenceDecisionFixture('fuzzing')
    const graph = mutableGraph(parts.graph)
    const witness = graph.records.find((record) => record.kind === 'witness')!
    delete (witness.data.execution.replay as { seed?: string | number }).seed
    const result = decide({ ...parts, graph })
    expect(result.node?.data.eligibility).not.toBe('admissible')
  })

  test('an interrupted or partial finite search never becomes exhaustive evidence', () => {
    const state = createEvidenceDecisionFixture('bounded-search')
    const graph = mutableGraph(state.graph)
    const witness = graph.records.find((record) => record.kind === 'witness')!
    witness.data.search!.traversal = 'partial'
    witness.data.search!.exploredStates = 1
    const result = decide({ ...state, graph })
    expect(result.node?.data.eligibility).not.toBe('admissible')
  })

  test('compatibility needs actual consumption, not the artifact reference alone', () => {
    const state = createEvidenceDecisionFixture('compatibility')
    const graph = mutableGraph(state.graph)
    graph.links = graph.links.filter(
      (link) => link.relation !== 'actually-consumed',
    )
    const result = decide({ ...state, graph })
    expect(result.node).toBeUndefined()
  })

  test('a comparison cannot be empty or declared equivalent without evidence of equivalent outputs', () => {
    const empty = decide(createEvidenceDecisionFixture('runtime'), 'compare')
    expect(empty.node?.data.eligibility).toBe('ineligible')
    expect(empty.node?.data.reasons).toContain('empty-comparison-set')
    const weak = decide(
      createEvidenceDecisionFixture('measurement', { weakComparison: true }),
      'compare',
    )
    expect(weak.node?.data.eligibility).toBe('ineligible')
    expect(weak.node?.data.reasons).toContain('output-equivalence-unproven')
  })

  test('inspection and model-generated reconstruction never promote into verification', () => {
    const inspected = decide(
      createEvidenceDecisionFixture('reconstruction'),
      'inspect',
    )
    expect(inspected.node?.data.eligibility).toBe('observed')
    const promoted = decide(
      createEvidenceDecisionFixture('reconstruction'),
      'verify',
    )
    expect(promoted.node?.data.eligibility).toBe('ineligible')
  })

  test('wrong type changes and removed authority links are rejected', () => {
    const state = createEvidenceDecisionFixture('compiler')
    const wrongKind = mutableGraph(state.graph)
    const witness = wrongKind.records.find(
      (record) => record.kind === 'witness',
    )!
    witness.data.evidenceKind = 'reconstruction'
    const wrong = decide({ ...state, graph: wrongKind })
    expect(wrong.node).toBeUndefined()

    const unlinked = mutableGraph(state.graph)
    unlinked.links = unlinked.links.filter(
      (link) => link.relation !== 'validated-by',
    )
    const missing = decide({ ...state, graph: unlinked })
    expect(missing.node).toBeUndefined()
  })

  test('no authority, an unknown claim, and malformed schemas never earn a pass', () => {
    const state = createEvidenceDecisionFixture()
    const noAuthority = reduceEvidenceDecision({
      graph: state.graph,
      claimId: state.claimId,
      purpose: 'verify',
      evaluatedAtMs: 100,
    })
    expect(noAuthority.node?.data.eligibility).toBe('ineligible')
    const unknown = reduceEvidenceDecision({
      graph: state.graph,
      claimId:
        'claim:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' as EvidenceId<'claim'>,
      purpose: 'verify',
      evaluatedAtMs: 100,
      authority: state.authority?.verify,
    })
    expect(unknown.node).toBeUndefined()
    const malformed = reduceEvidenceDecision({
      graph: { schemaVersion: 1, records: [], links: [] },
      claimId: state.claimId,
      purpose: 'verify',
      evaluatedAtMs: 100,
    })
    expect(malformed.node).toBeUndefined()
  })

  test('decisions and receipts remain immutable', () => {
    const state = createEvidenceDecisionFixture()
    expect(Object.isFrozen(state.graph)).toBe(true)
    expect(Object.isFrozen(state.graph.records)).toBe(true)
    expect(Object.isFrozen(state.witness)).toBe(true)
    const result = decide(state)
    expect(Object.isFrozen(result.node)).toBe(true)
    const second = decide(state)
    expect(second.node).toEqual(result.node)
  })
})
