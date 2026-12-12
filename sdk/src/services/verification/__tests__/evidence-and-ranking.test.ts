import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

import {
  compareAgainstBaseline,
  createVerificationEvidenceStore,
  rankVerificationCandidates,
} from '../evidence-and-ranking'

const tempDirs: string[] = []
const makeTempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openbuff-tv04-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const makeDiagResult = (overrides: Partial<VerificationResult> = {}): VerificationResult => ({
  schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  resultId: 'res-base',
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
  payload: { kind: 'diagnostics', items: [], truncated: false },
  evidenceRefs: [],
  ...overrides,
})

describe('TV-04 evidence store, baseline comparison, and candidate ranking', () => {
  test('enforces worktree/session scope isolation, staleness detection, and imported observation downgrade', () => {
    const store = createVerificationEvidenceStore(makeTempDir())
    const imported = store.save({
      worktreeScope: 'wt-1',
      sessionId: 'sess-1',
      result: makeDiagResult({ resultId: 'res-import', claimKind: 'check' }),
      imported: true,
    })
    expect(imported.ok).toBe(true)
    if (!imported.ok) return
    expect(imported.record.result.claimKind).toBe('observation')

    // Cross-worktree read is refused even with the exact resultId.
    expect(
      store.readAuthorized({
        resultId: 'res-import',
        worktreeScope: 'wt-other',
        sessionId: 'sess-1',
      }),
    ).toMatchObject({ ok: false, code: 'UNAUTHORIZED_SCOPE' })

    // Same scope with changed manifest marks effectiveFreshness as stale.
    const stale = store.readAuthorized({
      resultId: 'res-import',
      worktreeScope: 'wt-1',
      sessionId: 'sess-1',
      currentManifestHash: 'b'.repeat(64),
    })
    expect(stale.ok).toBe(true)
    if (stale.ok) {
      expect(stale.effectiveFreshness).toBe('stale')
    }
  })

  test('distinguishes pre-existing baseline errors from new regressions and ranks with flake confirmation', () => {
    const baseline = makeDiagResult({
      resultId: 'base',
      outcome: 'fail',
      payload: {
        kind: 'diagnostics',
        truncated: false,
        items: [{ file: 'src/lib.rs', line: 10, code: 'E0502', severity: 'error', message: 'pre-existing borrow' }],
      },
    })
    const candWithRegression = makeDiagResult({
      resultId: 'cand-reg',
      outcome: 'fail',
      payload: {
        kind: 'diagnostics',
        truncated: false,
        items: [
          { file: 'src/lib.rs', line: 10, code: 'E0502', severity: 'error', message: 'pre-existing borrow' },
          { file: 'src/lib.rs', line: 22, code: 'E0382', severity: 'error', message: 'new move error' },
        ],
      },
    })

    const diff = compareAgainstBaseline(baseline, candWithRegression)
    expect(diff.comparable).toBe(true)
    expect(diff.preExistingErrors).toHaveLength(1)
    expect(diff.newRegressions).toHaveLength(1)
    expect(diff.fixedErrors).toHaveLength(0)

    const ranked = rankVerificationCandidates(
      [
        { candidateId: 'cand-flaky', result: makeDiagResult({ resultId: 'r1' }), changedBytes: 10, passConfirmations: 1 },
        { candidateId: 'cand-large', result: makeDiagResult({ resultId: 'r2' }), changedBytes: 200, passConfirmations: 2 },
        { candidateId: 'cand-small', result: makeDiagResult({ resultId: 'r3' }), changedBytes: 40, passConfirmations: 2 },
      ],
      { expectedManifestHash: 'a'.repeat(64), requiredConfirmations: 2 },
    )
    expect(ranked.winner?.candidateId).toBe('cand-small')
    expect(ranked.rejected).toEqual([
      { candidateId: 'cand-flaky', reason: 'Flake repeat-confirmation incomplete (1/2).' },
    ])
  })
})
