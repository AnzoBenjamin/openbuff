import { describe, expect, test } from 'bun:test'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  validateVerificationPlan,
  validateVerificationResult,
  type VerificationPlan,
  type VerificationResult,
  type VerificationPayload,
} from '../toolchain-verification'

describe('TV-01 toolchain verification contracts', () => {
  test('validates standalone and composite VerificationPlan contracts and rejects unknown versions', () => {
    const plan: VerificationPlan = {
      schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
      planId: 'plan-1',
      operation: 'check',
      adapterId: 'rust-cargo',
      adapterVersion: '1.0.0',
      projectRoot: '/repo',
      targets: ['rust/authority'],
      selectedChecks: ['cargo-check'],
      effectClass: 'isolated-local',
      budgets: { wallClockMs: 30_000, maxOutputBytes: 512 * 1024 },
      compositeSteps: [
        { stepId: 'gen-bindings', adapterId: 'rust-bindgen', targetRoot: '/repo/rust' },
        { stepId: 'check-ts', adapterId: 'ts-api', targetRoot: '/repo/sdk', dependsOnStepIds: ['gen-bindings'] },
      ],
    }

    expect(validateVerificationPlan(plan)).toEqual({ ok: true })
    expect(validateVerificationPlan({ ...plan, schemaVersion: 99 })).toMatchObject({
      ok: false,
      code: 'UNSUPPORTED_VERSION',
    })
  })

  test('enforces illegal pass claim guards on incomplete parse and zero executed cases', () => {
    const baseResult: VerificationResult = {
      schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
      resultId: 'res-1',
      planId: 'plan-1',
      adapterId: 'rust-cargo',
      adapterVersion: '1.0.0',
      toolchainVersion: 'rustc 1.85.0',
      projectRoot: '/repo',
      scope: 'rust/authority',
      inputManifestHash: 'a'.repeat(64),
      outcome: 'pass',
      freshness: 'fresh',
      claimKind: 'check',
      parserComplete: true,
      payload: {
        kind: 'executed-cases',
        requiredCases: 3,
        executedCases: 3,
        passedCases: 3,
        failedCases: 0,
        skippedCases: 0,
      },
      evidenceRefs: [],
    }

    expect(validateVerificationResult(baseResult)).toEqual({ ok: true })

    expect(validateVerificationResult({ ...baseResult, parserComplete: false })).toMatchObject({
      ok: false,
      code: 'ILLEGAL_PASS_CLAIM',
    })

    expect(
      validateVerificationResult({
        ...baseResult,
        payload: {
          kind: 'executed-cases',
          requiredCases: 3,
          executedCases: 0,
          passedCases: 0,
          failedCases: 0,
          skippedCases: 0,
        },
      }),
    ).toMatchObject({
      ok: false,
      code: 'ILLEGAL_PASS_CLAIM',
    })
  })
})

describe('TV-01 payload and identity coverage', () => {
  const resultWith = (payload: VerificationPayload): VerificationResult => ({
    schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
    resultId: 'res-coverage',
    planId: 'plan-coverage',
    adapterId: 'artifact-inspector',
    adapterVersion: '1.0.0',
    toolchainVersion: 'host 1.0.0',
    projectRoot: '/repo',
    scope: 'inputs',
    inputManifestHash: 'b'.repeat(64),
    outcome: 'pass',
    freshness: 'fresh',
    claimKind: 'check',
    parserComplete: true,
    payload,
    evidenceRefs: [],
    coverage: { requiredClaims: 1, satisfiedClaims: 1, blockedReasons: [], incompleteBranches: [] },
  })

  test('every discriminated payload kind and optional identity survives JSON round trips', () => {
    const payloads: VerificationPayload[] = [
      { kind: 'diagnostics', items: [{ file: 'src/a.ts', line: 2, column: 3, severity: 'warning', code: 'TS1', message: 'notice' }], truncated: false },
      { kind: 'executed-cases', requiredCases: 2, executedCases: 2, passedCases: 2, failedCases: 0, skippedCases: 0, caseIds: ['case-a', 'case-b'] },
      { kind: 'compatibility', breakingChanges: [], compatibleAdditions: 1 },
      { kind: 'measurements', metric: 'duration', unit: 'ms', baselineMedian: 2, candidateMedian: 1, sampleCount: 5, comparable: true },
      { kind: 'trace', artifactFormat: 'vcd', firstDivergence: { cycleOrStep: 3, signalOrLocation: 'ready', detail: 'changed' } },
      { kind: 'preview', destructiveCount: 1, changes: [{ resource: 'new', action: 'create' }, { resource: 'stack', action: 'replace' }] },
      { kind: 'proof-obligations', proved: 2, unproved: 0, bounded: true, boundDescription: 'depth 8' },
    ]
    for (const payload of payloads) {
      const result = resultWith(payload)
      expect(validateVerificationResult(JSON.parse(JSON.stringify(result)))).toEqual({ ok: true })
    }
    expect(validateVerificationResult({ ...resultWith(payloads[0]), schemaVersion: 2 })).toMatchObject({ ok: false, code: 'UNSUPPORTED_VERSION' })
    expect(validateVerificationResult({ ...resultWith(payloads[0]), payload: { kind: 'unsupported' } })).toMatchObject({ ok: false, code: 'INVALID_SHAPE' })
    expect(validateVerificationResult({ ...resultWith(payloads[0]), outcome: 'passed' })).toMatchObject({ ok: false, code: 'INVALID_SHAPE' })
  })

  test('rejects incomplete passes while retaining honest incomplete results', () => {
    const skipped = resultWith({
      kind: 'executed-cases', requiredCases: 2, executedCases: 2, passedCases: 1, failedCases: 0, skippedCases: 1,
    })
    expect(validateVerificationResult(skipped)).toMatchObject({ ok: false, code: 'ILLEGAL_PASS_CLAIM' })
    expect(validateVerificationResult({ ...skipped, outcome: 'inconclusive' })).toEqual({ ok: true })
    expect(validateVerificationResult(resultWith({
      kind: 'executed-cases', requiredCases: 2, executedCases: 1, passedCases: 1, failedCases: 0, skippedCases: 0,
    }))).toMatchObject({ ok: false, code: 'ILLEGAL_PASS_CLAIM' })
    const diagnostics = resultWith({ kind: 'diagnostics', items: [], truncated: false })
    const complete = diagnostics.coverage!
    for (const coverage of [
      { ...complete, satisfiedClaims: 0 },
      { ...complete, blockedReasons: ['prerequisite-unavailable'] },
      { ...complete, incompleteBranches: ['consumer'] },
    ]) {
      expect(validateVerificationResult({ ...diagnostics, coverage })).toMatchObject({ ok: false, code: 'ILLEGAL_PASS_CLAIM' })
      expect(validateVerificationResult({ ...diagnostics, coverage, outcome: 'inconclusive' })).toEqual({ ok: true })
    }
    expect(validateVerificationResult(resultWith({
      kind: 'preview', destructiveCount: 1, changes: [{ resource: 'new', action: 'create' }],
    }))).toMatchObject({ ok: false, code: 'INVALID_SHAPE' })
  })

  test('rejects false passes, inconsistent counts, and a zero-case suite', () => {
    expect(validateVerificationResult(resultWith({
      kind: 'executed-cases', requiredCases: 1, executedCases: 1, passedCases: 0, failedCases: 0, skippedCases: 0,
    })).ok).toBe(false)
    expect(validateVerificationResult(resultWith({
      kind: 'executed-cases', requiredCases: 0, executedCases: 0, passedCases: 0, failedCases: 0, skippedCases: 0,
    })).ok).toBe(false)
    expect(validateVerificationResult(resultWith({
      kind: 'compatibility', compatibleAdditions: 0,
      breakingChanges: [{ symbol: 'old_api', consumer: 'consumer-a', reason: 'removed export' }],
    })).ok).toBe(false)
    expect(validateVerificationResult(resultWith({
      kind: 'proof-obligations', proved: 1, unproved: 1, bounded: true,
    })).ok).toBe(false)
  })
})
