import { describe, expect, test } from 'bun:test'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  validateVerificationPlan,
  validateVerificationResult,
  type VerificationPlan,
  type VerificationResult,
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
