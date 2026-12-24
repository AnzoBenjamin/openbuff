import { createHash } from 'node:crypto'
import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { PATCH_PROPOSAL_SCHEMA_VERSION } from '@codebuff/common/types/patch-proposal'
import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationDiagnostic,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'
import type {
  FrozenInvestigationBasis,
  HypothesisProposal,
} from '@codebuff/common/types/verification-investigation'

import {
  finalizeInvestigationOutcome,
  loadInvestigationSnapshot,
  runBoundedInvestigation,
} from '../investigation-engine'

const tempDirs: string[] = []
const makeTempDir = (prefix = 'openbuff-tv22-') => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

const BASIS_ID = sha('frozen-basis-v1')
const PRE_SHA = sha('original-src')

const makeBasis = (overrides: Partial<FrozenInvestigationBasis> = {}): FrozenInvestigationBasis => ({
  taskId: 'task-borrow-repair',
  projectRoot: '/repo',
  basisId: BASIS_ID,
  manifestHash: BASIS_ID,
  requiredChecks: ['cargo-check', 'cargo-test'],
  protectedOraclePaths: ['tests/oracle_test.rs'],
  authorizedPaths: ['src/lib.rs'],
  objective: { primary: 'pass-required-checks', surfaceTies: true },
  assumptions: ['single-crate offline cargo check + test'],
  baselineFailureSignature: 'E0502',
  ...overrides,
})

const makeDiagResult = (
  resultId: string,
  outcome: VerificationResult['outcome'],
  items: readonly VerificationDiagnostic[] = [],
  notice?: string,
): VerificationResult => ({
  schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  resultId,
  planId: 'plan-inv',
  adapterId: 'rust-borrow-pilot',
  adapterVersion: '1.0.0',
  toolchainVersion: 'rustc 1.85.0',
  projectRoot: '/repo',
  scope: 'src/lib.rs',
  inputManifestHash: BASIS_ID,
  outcome,
  freshness: 'fresh',
  claimKind: 'check',
  parserComplete: true,
  payload: { kind: 'diagnostics', items, truncated: false },
  evidenceRefs: [],
  ...(notice ? { notice } : {}),
})

const makeHypothesis = (
  id: string,
  replacement: string,
  extra: Partial<HypothesisProposal> = {},
): HypothesisProposal => ({
  hypothesisId: id,
  strategySource: 'scripted',
  rationale: `Rationale for ${id}`,
  predictedObservation: `Expected pass for ${id}`,
  diagnosticIds: ['E0502'],
  proposal: {
    schemaVersion: PATCH_PROPOSAL_SCHEMA_VERSION,
    proposalId: `prop-${id}`,
    basisId: BASIS_ID,
    hypothesis: `Fix via ${id}`,
    diagnosticIds: ['E0502'],
    authorizedPaths: ['src/lib.rs'],
    edits: [
      {
        path: 'src/lib.rs',
        preimageSha256: PRE_SHA,
        expectedPostimageSha256: sha(replacement),
        replacement,
      },
    ],
    tradeOffs: ['Minimal change'],
  },
  ...extra,
})

describe('TV-22 adaptive bounded investigation state machine', () => {
  const baseline = makeDiagResult('base', 'fail', [
    { file: 'src/lib.rs', line: 1, code: 'E0502', severity: 'error', message: 'borrow' },
  ])
  const example = {
    basis: makeBasis(),
    budgets: { maxRounds: 1, maxCandidates: 2, maxDelegations: 1, maxProcesses: 10, wallClockMs: 10000 },
    reproduceBaseline: async () => baseline,
    proposeRound: async () => [makeHypothesis('first', 'first'), makeHypothesis('second', 'second')],
    runCheapCheck: async () => ({ result: makeDiagResult('cheap', 'pass') }),
  }

  test('an inconclusive, incomplete, foreign or stale failure is not a reproduced baseline', async () => {
    for (const change of [
      { outcome: 'inconclusive' as const }, { parserComplete: false },
      { inputManifestHash: sha('foreign') }, { freshness: 'stale' as const },
    ]) {
      const snap = await runBoundedInvestigation({ ...example, reproduceBaseline: async () => ({ ...baseline, ...change }) })
      expect(snap.baselineReproduced).toBe(false)
      expect(snap.usage.delegations).toBe(0)
      expect(snap.unknownPremises.length).toBeGreaterThan(0)
    }
  })

  test.each(['cheap', 'expensive'])('a later %s refusal stops selection and cannot be retried', async (stage) => {
    let refused = 0
    const runner = async ({ hypothesis }: { hypothesis: HypothesisProposal }) => ({
      result: hypothesis.hypothesisId === 'first' ? makeDiagResult('ok', 'pass') : makeDiagResult(String(++refused), 'refused'),
    })
    const snap = await runBoundedInvestigation({
      ...example,
      budgets: { ...example.budgets, repeatConfirmations: 2 },
      ...(stage === 'cheap' ? { runCheapCheck: runner } : { runExpensiveCheck: runner }),
    })
    expect(refused).toBe(1)
    expect(snap.stopReason).toBe('missing-authority')
    expect(snap.selection.status).toBe('abstained')
    expect(snap.selection.winnerAttemptId).toBeUndefined()
  })

  test('storage overrun and final source drift invalidate even the last pass', async () => {
    for (const drift of [true, false]) {
      let current = BASIS_ID
      const snap = await runBoundedInvestigation({
        ...example, budgets: { ...example.budgets, maxStorageBytes: 10 },
        observeCurrentBasisId: () => current,
        proposeRound: async () => [makeHypothesis('only', 'fn main() {}')],
        runCheapCheck: async () => {
          if (drift) current = sha('changed')
          return { result: makeDiagResult('ok', 'pass'), storageBytesDelta: drift ? 1 : 11 }
        },
      })
      expect(snap.stopReason).toBe(drift ? 'stale-basis' : 'budget-exhausted')
      expect(snap.selection.winnerAttemptId).toBeUndefined()
    }
  })

  test('no terminal success without publication, live validation and review', async () => {
    const snapshot = await runBoundedInvestigation({ ...example, proposeRound: async () => [makeHypothesis('only', 'fixed')] })
    const final = await finalizeInvestigationOutcome({ snapshot, userApproved: true })
    expect(final.terminalEvent?.status).toBe('stopped')
  })

  test('round 1 fails with new diagnostic, round 2 adapts and wins on patch 3, and state persists across restart', async () => {
    const dir = makeTempDir()
    const stateFile = path.join(dir, 'investigation.json')
    let sawNewDiagInRound2 = false

    const snap = await runBoundedInvestigation({
      investigationId: 'inv-adaptive-1',
      basis: makeBasis(),
      stateFilePath: stateFile,
      budgets: {
        maxRounds: 3,
        maxCandidates: 5,
        maxDelegations: 3,
        maxProcesses: 20,
        wallClockMs: 30_000,
      },
      reproduceBaseline: async () =>
        makeDiagResult('base', 'fail', [
          { file: 'src/lib.rs', line: 10, code: 'E0502', severity: 'error', message: 'cannot borrow as mutable' },
        ]),
      proposeRound: async (ctx) => {
        if (ctx.round === 1) {
          return [
            makeHypothesis('h-reorder', 'fn fix_reorder() { /* E0597 */ }'),
            makeHypothesis('h-clone-bad-test', 'fn fix_clone() { /* fails test */ }'),
          ]
        }
        sawNewDiagInRound2 = ctx.newDiagnosticsFromLastRound.some((d) => d.code === 'E0597')
        return [
          makeHypothesis('h-narrow-scope', 'fn fix_narrow() { /* passes */ }', {
            parentHypothesisIds: ['h-reorder'],
          }),
        ]
      },
      runCheapCheck: async ({ hypothesis }) => {
        if (hypothesis.hypothesisId === 'h-reorder') {
          return {
            result: makeDiagResult('r-reorder', 'fail', [
              { file: 'src/lib.rs', line: 14, code: 'E0597', severity: 'error', message: 'borrowed value does not live long enough' },
            ]),
          }
        }
        return { result: makeDiagResult(`cheap-${hypothesis.hypothesisId}`, 'pass') }
      },
      runExpensiveCheck: async ({ hypothesis }) => {
        if (hypothesis.hypothesisId === 'h-clone-bad-test') {
          return {
            result: {
              ...makeDiagResult('exp-clone', 'fail'),
              payload: {
                kind: 'executed-cases',
                requiredCases: 2,
                executedCases: 2,
                passedCases: 1,
                failedCases: 1,
                skippedCases: 0,
              },
              notice: 'test_borrow_invariants failed',
            },
          }
        }
        return { result: makeDiagResult(`exp-${hypothesis.hypothesisId}`, 'pass') }
      },
    })

    expect(sawNewDiagInRound2).toBe(true)
    expect(snap.stopReason).toBe('success')
    expect(snap.usage.rounds).toBe(2)
    expect(snap.usage.candidatesEvaluated).toBe(3)
    expect(snap.attempts).toHaveLength(3)
    expect(snap.attempts[0]!.status).toBe('failed-cheap')
    expect(snap.attempts[1]!.status).toBe('failed-expensive')
    expect(snap.attempts[2]!.status).toBe('passed')
    expect(snap.selection.status).toBe('selected')
    expect(snap.selection.winnerAttemptId).toBe(snap.attempts[2]!.attemptId)

    // Finalize with operator approval, guarded apply, live validation, and independent review
    const finalized = await finalizeInvestigationOutcome({
      snapshot: snap,
      stateFilePath: stateFile,
      userApproved: true,
      applySelected: async () => ({ ok: true }),
      runLiveValidation: async () => ({ ok: true }),
      runIndependentReview: async () => ({ approved: true }),
    })
    expect(finalized.terminalEvent?.status).toBe('succeeded')
    expect(finalized.terminalEvent?.liveValidationPassed).toBe(true)
    expect(finalized.terminalEvent?.independentReviewApproved).toBe(true)

    // Verify exact attempt counts and terminal event survive process restart
    const reloaded = loadInvestigationSnapshot(stateFile)
    expect(reloaded.ok).toBe(true)
    if (reloaded.ok) {
      expect(reloaded.snapshot.attempts).toHaveLength(3)
      expect(reloaded.snapshot.stopReason).toBe('success')
      expect(reloaded.snapshot.terminalEvent?.status).toBe('succeeded')
    }
  })

  test('resumes durable reservations with exact basis and budget, reruns baseline and preserves consumed budget', async () => {
    const stateFilePath = path.join(makeTempDir(), 'resume.json')
    const firstController = new AbortController()
    const interrupted = await runBoundedInvestigation({
      investigationId: 'resume-tv22', basis: makeBasis(), stateFilePath,
      budgets: { maxRounds: 3, maxCandidates: 3, maxDelegations: 3, maxProcesses: 8, wallClockMs: 20_000 },
      reproduceBaseline: async () => baseline,
      proposeRound: async () => { firstController.abort(); return [] },
      runCheapCheck: async () => ({ result: makeDiagResult('never', 'pass') }),
      signal: firstController.signal,
    })
    expect(interrupted.stopReason).toBe('cancelled')
    expect(interrupted.usage).toMatchObject({ rounds: 1, delegations: 1, processes: 1 })

    let baselineRuns = 0
    const resumed = await runBoundedInvestigation({
      investigationId: 'ignored-new-id', basis: makeBasis(), stateFilePath, resumeExistingState: true,
      budgets: interrupted.budgets,
      reproduceBaseline: async () => { baselineRuns++; return baseline },
      proposeRound: async context => {
        expect(context.round).toBe(2)
        return [makeHypothesis('after-restart', 'fresh candidate')]
      },
      runCheapCheck: async () => ({ result: makeDiagResult('fresh-pass', 'pass') }),
    })
    expect(baselineRuns).toBe(1)
    expect(resumed.investigationId).toBe('resume-tv22')
    expect(resumed.usage).toMatchObject({ rounds: 2, delegations: 2, processes: 3, candidatesEvaluated: 1 })
    expect(resumed.stopReason).toBe('success')
    expect(resumed.attempts[0]?.status).toBe('passed')
    const imported = loadInvestigationSnapshot(stateFilePath)
    expect(imported.ok).toBe(true)
    let staleApplyCalls = 0
    if (imported.ok) {
      const staleFinal = await finalizeInvestigationOutcome({ snapshot: imported.snapshot, userApproved: true,
        applySelected: async () => { staleApplyCalls++; return { ok: true } },
        runLiveValidation: async () => ({ ok: true }), runIndependentReview: async () => ({ approved: true }) })
      expect(staleFinal.terminalEvent?.status).toBe('stopped')
    }
    expect(staleApplyCalls).toBe(0)

    await expect(runBoundedInvestigation({
      basis: makeBasis({ manifestHash: sha('changed') }), stateFilePath, resumeExistingState: true,
      budgets: interrupted.budgets, reproduceBaseline: async () => baseline,
      proposeRound: async () => [], runCheapCheck: async () => ({ result: makeDiagResult('unused', 'pass') }),
    })).rejects.toThrow('different basis/budget')
  })

  test('deduplicates equivalent patches while retaining distinct rationales and stops on no-new-information', async () => {
    let cheapCalls = 0
    const sameCode = 'fn identical() {}'
    const baseDiag: VerificationDiagnostic = {
      file: 'src/lib.rs',
      line: 10,
      code: 'E0502',
      severity: 'error',
      message: 'same error',
    }

    const snap = await runBoundedInvestigation({
      basis: makeBasis(),
      budgets: {
        maxRounds: 3,
        maxCandidates: 5,
        maxDelegations: 3,
        maxProcesses: 10,
        wallClockMs: 10_000,
      },
      reproduceBaseline: async () => makeDiagResult('base', 'fail', [baseDiag]),
      proposeRound: async () => [
        makeHypothesis('h-a', sameCode, { rationale: 'Rationale A' }),
        makeHypothesis('h-b', sameCode, { rationale: 'Rationale B' }),
      ],
      runCheapCheck: async () => {
        cheapCalls++
        // Returns the exact same diagnostic as baseline -> no new information
        return { result: makeDiagResult('r-same', 'fail', [baseDiag]) }
      },
    })

    expect(cheapCalls).toBe(1)
    expect(snap.usage.candidatesEvaluated).toBe(1)
    expect(snap.attempts[0]!.deduplicatedRationales).toEqual(['Rationale A', 'Rationale B'])
    expect(snap.attempts[1]!.status).toBe('deduplicated')
    expect(snap.stopReason).toBe('no-new-information')
  })

  test('disqualifies flaky apparent winner on repeat-confirmation disagreement', async () => {
    const snap = await runBoundedInvestigation({
      basis: makeBasis(),
      budgets: {
        maxRounds: 1,
        maxCandidates: 2,
        maxDelegations: 1,
        maxProcesses: 10,
        wallClockMs: 10_000,
        repeatConfirmations: 3,
      },
      reproduceBaseline: async () =>
        makeDiagResult('base', 'fail', [
          { file: 'src/lib.rs', line: 1, code: 'E0502', severity: 'error', message: 'fail' },
        ]),
      proposeRound: async () => [makeHypothesis('h-flaky', 'fn flaky() {}')],
      runCheapCheck: async () => ({ result: makeDiagResult('cheap-ok', 'pass') }),
      runExpensiveCheck: async ({ attempt }) => ({
        result: makeDiagResult(`rep-${attempt}`, attempt === 2 ? 'fail' : 'pass'),
      }),
    })

    expect(snap.attempts[0]!.status).toBe('rejected-flaky')
    expect(snap.attempts[0]!.flakyDisagreement).toBe(true)
    expect(snap.selection.status).toBe('none')
  })

  test('rejects malicious oracle weakening without executing and enforces budget exhaustion', async () => {
    let executed = 0
    const badOracle = makeHypothesis('h-tamper', 'fn hack() {}', {
      proposal: {
        schemaVersion: PATCH_PROPOSAL_SCHEMA_VERSION,
        proposalId: 'prop-tamper',
        basisId: BASIS_ID,
        hypothesis: 'Weaken the protected test',
        diagnosticIds: ['E0502'],
        authorizedPaths: ['src/lib.rs', 'tests/oracle_test.rs'],
        edits: [
          {
            path: 'tests/oracle_test.rs',
            preimageSha256: PRE_SHA,
            expectedPostimageSha256: sha('assert!(true)'),
            replacement: 'assert!(true)',
          },
        ],
        tradeOffs: ['None'],
      },
    })

    const snap = await runBoundedInvestigation({
      basis: makeBasis({ authorizedPaths: ['src/lib.rs', 'tests/oracle_test.rs'] }),
      budgets: {
        maxRounds: 2,
        maxCandidates: 1,
        maxDelegations: 2,
        maxProcesses: 5,
        wallClockMs: 10_000,
      },
      reproduceBaseline: async () =>
        makeDiagResult('base', 'fail', [
          { file: 'src/lib.rs', line: 1, code: 'E0502', severity: 'error', message: 'fail' },
        ]),
      proposeRound: async () => [
        badOracle,
        makeHypothesis('h-1', 'fn a() {}'),
        makeHypothesis('h-2', 'fn b() {}'),
      ],
      runCheapCheck: async () => {
        executed++
        return {
          result: makeDiagResult('r-fail', 'fail', [
            { file: 'src/lib.rs', line: 9, code: 'E0382', severity: 'error', message: 'new err' },
          ]),
        }
      },
    })

    expect(executed).toBe(1)
    expect(snap.attempts[0]!.status).toBe('rejected-oracle-tamper')
    expect(snap.stopReason).toBe('budget-exhausted')
    expect(snap.selection.status).toBe('abstained')
  })

  test('handles user rejection, live-only failure, review rejection, and refused effects honestly', async () => {
    const winningSnap = await runBoundedInvestigation({
      basis: makeBasis(),
      budgets: {
        maxRounds: 1,
        maxCandidates: 2,
        maxDelegations: 1,
        maxProcesses: 10,
        wallClockMs: 10_000,
      },
      reproduceBaseline: async () =>
        makeDiagResult('base', 'fail', [
          { file: 'src/lib.rs', line: 1, code: 'E0502', severity: 'error', message: 'fail' },
        ]),
      proposeRound: async () => [makeHypothesis('h-win', 'fn ok() {}')],
      runCheapCheck: async () => ({ result: makeDiagResult('ok', 'pass') }),
    })

    expect(winningSnap.selection.status).toBe('selected')

    // 1. User rejection
    const rejected = await finalizeInvestigationOutcome({
      snapshot: winningSnap,
      userApproved: false,
    })
    expect(rejected.terminalEvent?.status).toBe('rejected-by-user')

    // 2. Live-only failure after apply
    const liveFailed = await finalizeInvestigationOutcome({
      snapshot: winningSnap,
      userApproved: true,
      applySelected: async () => ({ ok: true }),
      runLiveValidation: async () => ({ ok: false, reason: 'Live integration test failed.' }),
    })
    expect(liveFailed.terminalEvent?.status).toBe('live-validation-failed')
    expect(liveFailed.terminalEvent?.liveValidationPassed).toBe(false)

    // 3. Independent review rejection
    const reviewFailed = await finalizeInvestigationOutcome({
      snapshot: winningSnap,
      userApproved: true,
      applySelected: async () => ({ ok: true }),
      runLiveValidation: async () => ({ ok: true }),
      runIndependentReview: async () => ({ approved: false, reason: 'Missing error check.' }),
    })
    expect(reviewFailed.terminalEvent?.status).toBe('review-rejected')
    expect(reviewFailed.terminalEvent?.independentReviewApproved).toBe(false)

    // 4. Refused check stops immediately with missing-authority and never retries
    let refusedCalls = 0
    const refusedSnap = await runBoundedInvestigation({
      basis: makeBasis(),
      budgets: {
        maxRounds: 2,
        maxCandidates: 2,
        maxDelegations: 2,
        maxProcesses: 10,
        wallClockMs: 10_000,
      },
      reproduceBaseline: async () =>
        makeDiagResult('base', 'fail', [
          { file: 'src/lib.rs', line: 1, code: 'E0502', severity: 'error', message: 'fail' },
        ]),
      proposeRound: async () => [
        makeHypothesis('h-refused', 'fn x() {}'),
        makeHypothesis('h-next', 'fn y() {}'),
      ],
      runCheapCheck: async () => {
        refusedCalls++
        return { result: makeDiagResult('ref', 'refused', [], 'Policy denied execution.') }
      },
    })
    expect(refusedCalls).toBe(1)
    expect(refusedSnap.stopReason).toBe('missing-authority')
  })

  test('updated corpus reruns earlier survivors on the next budgeted round, without reusing historical authority', async () => {
    const stateFilePath = path.join(makeTempDir(), 'revision.json')
    const calls: string[] = []
    const snap = await runBoundedInvestigation({ ...example, stateFilePath,
      budgets: { ...example.budgets, maxRounds: 2, maxCandidates: 3, maxDelegations: 2 },
      proposeRound: async ({ round }) => round === 1 ? example.proposeRound() : [],
      runCheapCheck: async ({ hypothesis, comparisonRevision }) => {
        calls.push(`${hypothesis.hypothesisId}:${comparisonRevision}`)
        const regression = hypothesis.hypothesisId === 'second'
        return { newlyDiscoveredRegression: regression, result: makeDiagResult('check', regression ? 'fail' : 'pass') }
      },
    })
    expect(calls).toEqual(['first:1', 'second:1', 'first:2'])
    expect(snap.selection.winnerAttemptId).toBe('att-r2-3')
    const loaded = loadInvestigationSnapshot(stateFilePath)
    if (!loaded.ok) throw new Error(loaded.reason)
    let applied = false
    await finalizeInvestigationOutcome({ snapshot: loaded.snapshot, userApproved: true,
      applySelected: async () => { applied = true; return { ok: true } }, runLiveValidation: async () => ({ ok: true }),
      runIndependentReview: async () => ({ approved: true }) })
    expect(applied).toBe(false)
    await expect(runBoundedInvestigation({ ...example, stateFilePath })).rejects.toThrow()
  })

  test('advances comparisonRevision on newly discovered regression and invalidates prior passing candidates', async () => {
    const snap = await runBoundedInvestigation({
      basis: makeBasis(),
      budgets: {
        maxRounds: 1,
        maxCandidates: 3,
        maxDelegations: 1,
        maxProcesses: 10,
        wallClockMs: 10_000,
      },
      reproduceBaseline: async () =>
        makeDiagResult('base', 'fail', [
          { file: 'src/lib.rs', line: 1, code: 'E0502', severity: 'error', message: 'fail' },
        ]),
      proposeRound: async () => [
        makeHypothesis('h-old-pass', 'fn old_pass() {}'),
        makeHypothesis('h-discovers-regression', 'fn triggers_new_rev() {}'),
      ],
      runCheapCheck: async ({ hypothesis }) => {
        if (hypothesis.hypothesisId === 'h-discovers-regression') {
          return {
            result: makeDiagResult('reg', 'fail', [
              { file: 'src/lib.rs', line: 50, code: 'E0999', severity: 'error', message: 'regression' },
            ]),
            newlyDiscoveredRegression: true,
          }
        }
        return { result: makeDiagResult('ok', 'pass') }
      },
    })

    expect(snap.comparisonRevision).toBe(2)
    expect(snap.attempts[0]!.status).toBe('stale-revision')
    // Prior rev-1 pass cannot be selected under rev-2
    expect(snap.selection.winnerAttemptId).toBeUndefined()
  })
})
