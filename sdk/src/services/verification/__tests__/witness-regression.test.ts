import { describe, expect, test } from 'bun:test'

import {
  VERIFICATION_WITNESS_SCHEMA_VERSION,
  type PortableWitness,
} from '@codebuff/common/types/verification-witness'

import {
  certifyFrozenRegressionLifecycle,
  reducePortableWitness,
  renderWitnessRegressionTest,
  replayPortableWitness,
  validatePortableWitness,
} from '../witness-regression'

function makeBaseWitness(overrides?: Partial<PortableWitness>): PortableWitness {
  return Object.freeze({
    schemaVersion: VERIFICATION_WITNESS_SCHEMA_VERSION,
    witnessId: 'w-001',
    producerKind: 'recorded-input',
    propertyId: 'undo-preserves-text',
    sourceLinks: Object.freeze([
      Object.freeze({ file: 'src/editor.ts', line: 84, symbol: 'undo', traceArtifactId: 'trace-99' }),
    ]),
    initialState: Object.freeze({ text: '' }),
    actions: Object.freeze([
      Object.freeze({ stepIndex: 0, op: 'insert', args: Object.freeze({ text: 'hello world' }) }),
      Object.freeze({ stepIndex: 1, op: 'noop', args: Object.freeze({}) }),
      Object.freeze({ stepIndex: 2, op: 'delete', args: Object.freeze({ count: 4 }), dependsOnSteps: Object.freeze([0]) }),
      Object.freeze({ stepIndex: 3, op: 'undo', args: Object.freeze({}), dependsOnSteps: Object.freeze([2]) }),
    ]),
    seed: 42,
    bounds: Object.freeze({ maxSteps: 10 }),
    environment: Object.freeze({ runtime: 'bun-1.4.4' }),
    oracleSource: 'independent-reference',
    expectedBehavior: 'Undo restores text before delete.',
    failureSignature: 'UNDO_MISMATCH',
    recordedAt: '2026-12-22T09:00:00Z',
    ...overrides,
  })
}

describe('TV-32 portable witness reduction and frozen regression certification', () => {
  test('rejects self-fulfilling expected values copied from candidate output', () => {
    const forged = makeBaseWitness({ oracleSource: 'candidate-output' })
    const valid = validatePortableWitness(forged)
    expect(valid.ok).toBe(false)
    if (!valid.ok) {
      expect(valid.reason).toContain('Self-fulfilling oracle rejected')
    }
  })

  test('reduces action sequence while preserving dependencies and exact failure signature, rejecting different failures', async () => {
    const witness = makeBaseWitness()
    const reduced = await reducePortableWitness({
      witness,
      maxAttempts: 32,
      replay: async (cand) => {
        const ops = cand.actions.map((a) => a.op)
        // Only insert -> delete -> undo triggers UNDO_MISMATCH
        if (ops.includes('insert') && ops.includes('delete') && ops.includes('undo')) {
          return { outcome: 'failed', failureSignature: 'UNDO_MISMATCH' }
        }
        // Deleting insert while keeping delete would trigger a DIFFERENT error — must NOT be accepted
        if (!ops.includes('insert') && ops.includes('delete')) {
          return { outcome: 'failed', failureSignature: 'EMPTY_DELETE_ERROR' }
        }
        return { outcome: 'passed' }
      },
    })

    expect(reduced.ok).toBe(true)
    if (!reduced.ok) return
    // The redundant 'noop' step was deleted, and 'hello world' was simplified
    expect(reduced.report.originalActionCount).toBe(4)
    expect(reduced.report.reducedActionCount).toBe(3)
    expect(reduced.report.reducedWitness.actions.map((a) => a.op)).toEqual([
      'insert',
      'delete',
      'undo',
    ])
    expect(String(reduced.report.reducedWitness.actions[0]?.args.text).length).toBeLessThan(
      'hello world'.length,
    )
    expect(reduced.report.preservedFailureSignature).toBe(true)
  })

  test('replay classifies model-only, unstable, and different-failure honestly', async () => {
    const witness = makeBaseWitness()

    const modelOnly = await replayPortableWitness({
      witness,
      replay: async () => ({ outcome: 'model-only', detail: 'No concrete driver' }),
    })
    expect(modelOnly.status).toBe('model-only')

    let calls = 0
    const unstable = await replayPortableWitness({
      witness,
      repeats: 2,
      replay: async () => {
        calls++
        return calls === 1
          ? { outcome: 'failed', failureSignature: 'UNDO_MISMATCH' }
          : { outcome: 'passed' }
      },
    })
    expect(unstable.status).toBe('unstable')
    expect(unstable.consistentAcrossRepeats).toBe(false)

    const diffFail = await replayPortableWitness({
      witness,
      replay: async () => ({ outcome: 'failed', failureSignature: 'OTHER_CRASH' }),
    })
    expect(diffFail.status).toBe('different-failure')
  })

  test('emits named regression preserving source links and enforces red-green-red + tamper & filter controls', async () => {
    const witness = makeBaseWitness()
    const frozen = renderWitnessRegressionTest({
      witness,
      language: 'typescript',
      testFilePath: 'tests/regressions/undo.test.ts',
    })

    expect(frozen.frozenOutsideCandidateWriteScope).toBe(true)
    expect(frozen.testContent).toContain('src/editor.ts:84 [trace:trace-99]')
    expect(frozen.testName).toBe('regression_undo_preserves_text_w_001')

    // Valid red -> green -> red lifecycle succeeds
    const certified = await certifyFrozenRegressionLifecycle({
      regression: frozen,
      observedTestFileContent: frozen.testContent,
      runNamedTestOnBaseline: async (name) => ({ executedNames: [name], passed: false }),
      runNamedTestOnRepair: async (name) => ({ executedNames: [name], passed: true }),
      runNamedTestOnFaultReintroduced: async (name) => ({ executedNames: [name], passed: false }),
    })
    expect(certified.ok).toBe(true)
    if (certified.ok) {
      expect(certified.certified.baselineRedVerified).toBe(true)
      expect(certified.certified.repairGreenVerified).toBe(true)
      expect(certified.certified.faultReintroductionRedVerified).toBe(true)
    }

    // Tampered test bytes rejected
    const tampered = await certifyFrozenRegressionLifecycle({
      regression: frozen,
      observedTestFileContent: frozen.testContent + '\n// tampered',
      runNamedTestOnBaseline: async (name) => ({ executedNames: [name], passed: false }),
      runNamedTestOnRepair: async (name) => ({ executedNames: [name], passed: true }),
      runNamedTestOnFaultReintroduced: async (name) => ({ executedNames: [name], passed: false }),
    })
    expect(tampered.ok).toBe(false)
    if (!tampered.ok) expect(tampered.code).toBe('TAMPERED_TEST_BYTES')

    // Filtered-out test rejected
    const filtered = await certifyFrozenRegressionLifecycle({
      regression: frozen,
      observedTestFileContent: frozen.testContent,
      runNamedTestOnBaseline: async () => ({ executedNames: ['other_test'], passed: false }),
      runNamedTestOnRepair: async (name) => ({ executedNames: [name], passed: true }),
      runNamedTestOnFaultReintroduced: async (name) => ({ executedNames: [name], passed: false }),
    })
    expect(filtered.ok).toBe(false)
    if (!filtered.ok) expect(filtered.code).toBe('TEST_FILTERED_OUT')
  })
})
