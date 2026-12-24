import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

import {
  createSqliteVerificationEvidenceStore,
  redactEvidencePayload,
  redactEvidenceText,
} from '../sqlite-evidence-store'
import {
  compareTwoRevisionResults,
  runTwoRevisionComparison,
} from '../two-revision-runner'
import {
  runVerificationSchedule,
  sortVerificationQueue,
} from '../verification-scheduler'

const tempDirs: string[] = []
const storesToClose: Array<{ close: () => void }> = []

const makeTempDir = (prefix = 'openbuff-tv04-sqlite-') => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (storesToClose.length > 0) {
    try {
      storesToClose.pop()!.close()
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const makeResult = (overrides: Partial<VerificationResult> = {}): VerificationResult => ({
  schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  resultId: 'res-1',
  planId: 'plan-1',
  adapterId: 'rust-cargo',
  adapterVersion: '1.0.0',
  toolchainVersion: 'rustc 1.85.0',
  projectRoot: '/repo',
  scope: 'crates/core',
  inputManifestHash: 'a'.repeat(64),
  outcome: 'pass',
  freshness: 'fresh',
  claimKind: 'check',
  parserComplete: true,
  payload: { kind: 'diagnostics', items: [], truncated: false },
  evidenceRefs: [],
  ...overrides,
})

describe('TV-04 SQLite evidence store', () => {
  test('persists records and artifacts across restart, enforces scope, redacts secrets, and supports bounded window reads', () => {
    const dir = makeTempDir()
    const scopeA = { worktreeScope: 'wt-alpha', sessionId: 'sess-1', actor: 'base2' }
    const scopeB = { worktreeScope: 'wt-beta', sessionId: 'sess-1', actor: 'base2' }

    const store1 = createSqliteVerificationEvidenceStore({ storageDir: dir })
    const saved = store1.save({
      scope: scopeA,
      result: makeResult({ resultId: 'res-persist' }),
      inputClosureHash: 'c'.repeat(64),
      policyHash: 'p'.repeat(64),
      artifacts: [
        {
          artifactId: 'art-log-1',
          kind: 'log',
          content: 'line1: ok\nAuthorization: Bearer secret_token_value_123456\nline3: done\n',
        },
      ],
    })
    expect(saved.ok).toBe(true)
    store1.appendEvent({
      scope: scopeA,
      runId: 'run-1',
      resultId: 'res-persist',
      kind: 'check.completed',
      payload: { apiKey: 'sk-1234567890abcdef', note: 'finished' },
    })
    store1.close()

    // Reopen store after simulated restart/compaction
    const store2 = createSqliteVerificationEvidenceStore({ storageDir: dir })
    storesToClose.push(store2)

    // Cross-worktree read is denied even with exact resultId / artifactId
    expect(
      store2.readAuthorized({ resultId: 'res-persist', scope: scopeB }),
    ).toMatchObject({ ok: false, code: 'UNAUTHORIZED_SCOPE' })
    expect(
      store2.readArtifactWindow({ artifactId: 'art-log-1', scope: scopeB }),
    ).toMatchObject({ ok: false, code: 'UNAUTHORIZED_SCOPE' })

    // Authorized read succeeds and window read returns redacted content
    const loaded = store2.readAuthorized({
      resultId: 'res-persist',
      scope: scopeA,
      currentManifestHash: 'a'.repeat(64),
      currentToolchainVersion: 'rustc 1.85.0',
    })
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.effectiveFreshness).toBe('fresh')
    expect(loaded.downgradedForMissingArtifact).toBe(false)

    const win1 = store2.readArtifactWindow({
      artifactId: 'art-log-1',
      scope: scopeA,
      offsetBytes: 0,
      maxBytes: 24,
    })
    expect(win1.ok).toBe(true)
    if (win1.ok) {
      expect(win1.truncated).toBe(true)
      expect(win1.returnedBytes).toBe(24)
    }

    const fullWin = store2.readArtifactWindow({
      artifactId: 'art-log-1',
      scope: scopeA,
      offsetBytes: 0,
      maxBytes: 4096,
    })
    expect(fullWin.ok).toBe(true)
    if (fullWin.ok) {
      expect(fullWin.chunk).not.toContain('secret_token_value_123456')
      expect(fullWin.chunk).toContain('[REDACTED]')
    }

    // Events are ordered, scope-filtered, and redacted
    const eventsA = store2.readEvents({ scope: scopeA, runId: 'run-1' })
    expect(eventsA.events).toHaveLength(1)
    expect(eventsA.events[0]!.payload.apiKey).toBe('[REDACTED]')
    expect(store2.readEvents({ scope: scopeB, runId: 'run-1' }).events).toHaveLength(0)

    // Export preview is redacted and carries artifact digests without raw bytes
    const preview = store2.previewExport({ resultId: 'res-persist', scope: scopeA })
    expect(preview.ok).toBe(true)
    if (preview.ok) {
      expect(preview.preview.redacted).toBe(true)
      expect(preview.preview.artifactDigests).toHaveLength(1)
    }
  })

  test('downgrades dependent passing claim when an artifact is tombstoned or missing on disk', () => {
    const dir = makeTempDir()
    const scope = { worktreeScope: 'wt-1', sessionId: 'sess-1' }
    const store = createSqliteVerificationEvidenceStore({ storageDir: dir })
    storesToClose.push(store)

    const saved = store.save({
      scope,
      result: makeResult({ resultId: 'res-tomb' }),
      artifacts: [{ artifactId: 'art-tomb', kind: 'report', content: 'report payload' }],
    })
    expect(saved.ok).toBe(true)

    const tomb = store.tombstoneArtifact({
      artifactId: 'art-tomb',
      scope,
      reason: 'retention-policy',
    })
    expect(tomb.ok).toBe(true)

    const readAfter = store.readAuthorized({ resultId: 'res-tomb', scope })
    expect(readAfter.ok).toBe(true)
    if (readAfter.ok) {
      expect(readAfter.downgradedForMissingArtifact).toBe(true)
      expect(readAfter.record.result.outcome).toBe('inconclusive')
      expect(readAfter.record.result.claimKind).toBe('observation')
      expect(readAfter.artifacts[0]!.state).toBe('tombstoned')
    }

    const win = store.readArtifactWindow({ artifactId: 'art-tomb', scope })
    expect(win).toMatchObject({ ok: false, code: 'TOMBSTONED' })
  })

  test('enforces TTL expiry, pinned retention, reuse matching, byte budgets, and orphan cleanup', () => {
    let now = 1_000_000
    const dir = makeTempDir()
    const scope = { worktreeScope: 'wt-1', sessionId: 'sess-1' }
    const store = createSqliteVerificationEvidenceStore({
      storageDir: dir,
      maxTotalBytes: 256,
      maxArtifactBytes: 128,
      defaultTtlMs: 5_000,
      clock: () => now,
    })
    storesToClose.push(store)

    // Oversized artifact is rejected
    expect(
      store.save({
        scope,
        result: makeResult({ resultId: 'res-big' }),
        artifacts: [{ kind: 'log', content: 'x'.repeat(200) }],
      }),
    ).toMatchObject({ ok: false })

    // Save one pinned and one ephemeral record
    store.save({
      scope,
      result: makeResult({ resultId: 'res-ephemeral' }),
      inputClosureHash: '1'.repeat(64),
      policyHash: '2'.repeat(64),
      artifacts: [{ artifactId: 'art-eph', kind: 'log', content: 'ephemeral' }],
    })
    store.save({
      scope,
      result: makeResult({ resultId: 'res-pinned' }),
      pinned: true,
      inputClosureHash: '3'.repeat(64),
      policyHash: '4'.repeat(64),
      artifacts: [{ artifactId: 'art-pin', kind: 'log', content: 'pinned' }],
    })

    // Reuse matches exact closure + policy + toolchain, and refuses when requireFresh is true
    expect(
      store.lookupReusableResult({
        scope,
        adapterId: 'rust-cargo',
        inputClosureHash: '1'.repeat(64),
        policyHash: '2'.repeat(64),
        toolchainVersion: 'rustc 1.85.0',
      })?.result.resultId,
    ).toBe('res-ephemeral')
    expect(
      store.lookupReusableResult({
        scope,
        adapterId: 'rust-cargo',
        inputClosureHash: '1'.repeat(64),
        policyHash: '2'.repeat(64),
        toolchainVersion: 'rustc 1.85.0',
        requireFresh: true,
      }),
    ).toBeUndefined()

    // Plant an orphan file in blobs/
    fs.writeFileSync(path.join(dir, 'blobs', 'orphan.tmp'), 'leftover')

    // Advance clock past TTL
    now += 10_000
    expect(
      store.readAuthorized({ resultId: 'res-ephemeral', scope }),
    ).toMatchObject({ ok: false, code: 'EXPIRED' })

    const maint = store.runMaintenance()
    expect(maint.expiredResults).toBe(1)
    expect(maint.tombstonedArtifacts).toBe(1)
    expect(maint.removedOrphanFiles).toBeGreaterThanOrEqual(1)

    // Pinned record survives maintenance
    const pinnedRead = store.readAuthorized({ resultId: 'res-pinned', scope })
    expect(pinnedRead.ok).toBe(true)
  })

  test('redacts credential patterns in text and nested objects', () => {
    expect(redactEvidenceText('token=ghp_12345678901234567890123456')).toBe('token=[REDACTED]')
    const redacted = redactEvidencePayload({
      nested: { password: 'p1', safe: 'ok', bearer: 'Bearer abcdef1234567890' },
    }) as { nested: Record<string, string> }
    expect(redacted.nested.password).toBe('[REDACTED]')
    expect(redacted.nested.safe).toBe('ok')
    expect(redacted.nested.bearer).toBe('[REDACTED]')
  })

  test('matches reference BFS ancestry traversal across restart and TTL expiry while rejecting cycles', () => {
    let now = 5_000_000
    const dir = makeTempDir()
    const scope = { worktreeScope: 'wt-lin', sessionId: 'sess-lin' }
    const otherScope = { worktreeScope: 'wt-other', sessionId: 'sess-lin' }
    const store1 = createSqliteVerificationEvidenceStore({
      storageDir: dir,
      defaultTtlMs: 1_000,
      clock: () => now,
    })

    // Diamond DAG: basis -> planA, basis -> planB, planA -> claim1, planB -> claim1, claim1 -> decision1
    // Pin the basis -> planA -> claim1 -> decision1 backbone; leave planB ephemeral.
    const edges = [
      { parentId: 'basis-1', childId: 'plan-a', relation: 'evaluated-on', pinned: true },
      { parentId: 'basis-1', childId: 'plan-b', relation: 'evaluated-on', pinned: false },
      { parentId: 'plan-a', childId: 'claim-1', relation: 'supports', pinned: true },
      { parentId: 'plan-b', childId: 'claim-1', relation: 'supports', pinned: false },
      { parentId: 'claim-1', childId: 'decision-1', relation: 'selected-over', pinned: true },
    ]
    for (const e of edges) {
      expect(store1.recordLineageEdge({ scope, ...e }).ok).toBe(true)
    }

    // Reject self-loop and indirect cycle
    expect(
      store1.recordLineageEdge({ scope, parentId: 'plan-a', childId: 'plan-a', relation: 'supports' }),
    ).toMatchObject({ ok: false })
    expect(
      store1.recordLineageEdge({ scope, parentId: 'decision-1', childId: 'basis-1', relation: 'supports' }),
    ).toMatchObject({ ok: false })

    store1.close()

    // Reference BFS traversal helper
    const referenceAncestors = (
      activeEdges: readonly { parentId: string; childId: string }[],
      start: string,
    ): Set<string> => {
      const visited = new Set<string>()
      const queue = [start]
      while (queue.length > 0) {
        const current = queue.shift()!
        for (const edge of activeEdges) {
          if (edge.childId === current && !visited.has(edge.parentId)) {
            visited.add(edge.parentId)
            queue.push(edge.parentId)
          }
        }
      }
      return visited
    }

    // Reopen after simulated crash/restart
    const store2 = createSqliteVerificationEvidenceStore({
      storageDir: dir,
      defaultTtlMs: 1_000,
      clock: () => now,
    })
    storesToClose.push(store2)

    // Cross-worktree sees nothing
    expect(store2.queryAncestry({ entityId: 'decision-1', scope: otherScope })).toEqual([])

    // Before expiry, SQL recursive CTE matches full reference BFS
    const beforeHops = store2.queryAncestry({ entityId: 'decision-1', scope })
    expect(new Set(beforeHops.map((h) => h.entityId))).toEqual(
      referenceAncestors(edges, 'decision-1'),
    )

    // Advance past TTL and run maintenance; only pinned backbone remains and still matches reference BFS
    now += 5_000
    const maint = store2.runMaintenance()
    expect(maint.expiredLineageEdges).toBe(2)

    const afterHops = store2.queryAncestry({ entityId: 'decision-1', scope })
    const pinnedEdges = edges.filter((e) => e.pinned)
    expect(new Set(afterHops.map((h) => h.entityId))).toEqual(
      referenceAncestors(pinnedEdges, 'decision-1'),
    )
    expect(afterHops.map((h) => h.entityId)).not.toContain('plan-b')
  })
})

describe('TV-04 two-revision runner and comparability', () => {
  test('compares baseline and candidate diagnostics and rejects mismatched config or incomplete parse', async () => {
    const baseDiag = makeResult({
      resultId: 'base-1',
      outcome: 'fail',
      payload: {
        kind: 'diagnostics',
        truncated: false,
        items: [
          { file: 'src/lib.rs', line: 10, code: 'E0502', severity: 'error', message: 'borrow conflict' },
        ],
      },
    })
    const candDiag = makeResult({
      resultId: 'cand-1',
      inputManifestHash: 'b'.repeat(64),
      outcome: 'fail',
      payload: {
        kind: 'diagnostics',
        truncated: false,
        items: [
          { file: 'src/lib.rs', line: 10, code: 'E0502', severity: 'error', message: 'borrow conflict' },
          { file: 'src/lib.rs', line: 30, code: 'E0382', severity: 'error', message: 'moved value' },
        ],
      },
    })

    const run = await runTwoRevisionComparison({
      adapterId: 'rust-cargo',
      adapterVersion: '1.0.0',
      scope: 'crates/core',
      baseline: { revisionId: 'base', manifestHash: 'a'.repeat(64), configurationDigest: 'cfg-1', environmentDigest: 'env-1', platformId: 'linux-x64' },
      candidate: { revisionId: 'cand', manifestHash: 'b'.repeat(64), configurationDigest: 'cfg-1', environmentDigest: 'env-1', platformId: 'linux-x64' },
      executeRevision: async (role) => (role === 'baseline' ? baseDiag : candDiag),
    })

    expect(run.comparable).toBe(true)
    expect(run.comparison.preExistingErrors).toHaveLength(1)
    expect(run.comparison.newRegressions).toHaveLength(1)
    expect(run.comparison.fixedErrors).toHaveLength(0)

    // Configuration mismatch makes the pair incomparable
    const mismatched = compareTwoRevisionResults({
      baseline: baseDiag,
      candidate: candDiag,
      baselineIdentity: { revisionId: 'base', manifestHash: 'a'.repeat(64), configurationDigest: 'cfg-1' },
      candidateIdentity: { revisionId: 'cand', manifestHash: 'b'.repeat(64), configurationDigest: 'cfg-2' },
    })
    expect(mismatched.comparable).toBe(false)

    // Incomplete parse makes the pair incomparable
    const incomplete = compareTwoRevisionResults({
      baseline: baseDiag,
      candidate: makeResult({ resultId: 'cand-inc', outcome: 'inconclusive', parserComplete: false }),
    })
    expect(incomplete.comparable).toBe(false)
  })
})

describe('TV-04 deterministic scheduler, budgets, and flake repeat-confirmation', () => {
  test('orders cheap before expensive before isolated benchmarks, prunes failed branches, and surfaces flaky disagreement', async () => {
    const executionLog: string[] = []
    let benchmarkOverlap = false
    let activeCount = 0

    const jobs = [
      {
        jobId: 'bench-a',
        candidateId: 'cand-a',
        tier: 'benchmark' as const,
        dependsOn: ['expensive-a'],
        execute: async () => {
          activeCount++
          if (activeCount > 1) benchmarkOverlap = true
          executionLog.push('bench-a')
          await new Promise((r) => setTimeout(r, 5))
          activeCount--
          return makeResult({ resultId: 'r-bench-a', outcome: 'pass' })
        },
      },
      {
        jobId: 'expensive-a',
        candidateId: 'cand-a',
        tier: 'expensive' as const,
        dependsOn: ['cheap-a'],
        execute: async () => {
          executionLog.push('expensive-a')
          return makeResult({ resultId: 'r-exp-a', outcome: 'pass' })
        },
      },
      {
        jobId: 'expensive-b',
        candidateId: 'cand-b',
        tier: 'expensive' as const,
        dependsOn: ['cheap-b'],
        execute: async () => {
          executionLog.push('expensive-b')
          return makeResult({ resultId: 'r-exp-b', outcome: 'pass' })
        },
      },
      {
        jobId: 'cheap-a',
        candidateId: 'cand-a',
        tier: 'cheap' as const,
        execute: async () => {
          executionLog.push('cheap-a')
          return makeResult({ resultId: 'r-cheap-a', outcome: 'pass' })
        },
      },
      {
        jobId: 'cheap-b',
        candidateId: 'cand-b',
        tier: 'cheap' as const,
        execute: async () => {
          executionLog.push('cheap-b')
          return makeResult({ resultId: 'r-cheap-b', outcome: 'fail' })
        },
      },
      {
        jobId: 'cheap-flaky',
        candidateId: 'cand-flaky',
        tier: 'cheap' as const,
        repeatConfirmations: 3,
        execute: async (attempt: number) => {
          executionLog.push(`cheap-flaky:${attempt}`)
          return makeResult({
            resultId: `r-flaky-${attempt}`,
            outcome: attempt === 2 ? 'fail' : 'pass',
          })
        },
      },
    ]

    const sorted = sortVerificationQueue(jobs).map((j) => j.jobId)
    expect(sorted).toEqual([
      'cheap-a',
      'cheap-b',
      'cheap-flaky',
      'expensive-a',
      'expensive-b',
      'bench-a',
    ])

    const run = await runVerificationSchedule({
      jobs,
      budgets: {
        wallClockMs: 10_000,
        maxConcurrentChecks: 2,
        maxProcesses: 20,
      },
    })

    expect(benchmarkOverlap).toBe(false)
    expect(run.outcomes['cheap-a']!.status).toBe('completed')
    expect(run.outcomes['cheap-b']!.status).toBe('failed')
    expect(run.outcomes['expensive-b']!.status).toBe('pruned')
    expect(run.outcomes['expensive-a']!.status).toBe('completed')
    expect(run.outcomes['bench-a']!.status).toBe('completed')
    // Flaky candidate must surface disagreement instead of selecting the passing runs
    expect(run.outcomes['cheap-flaky']!.status).toBe('failed')
    expect(run.outcomes['cheap-flaky']!.flakyDisagreement).toBe(true)
    expect(run.outcomes['cheap-flaky']!.passedAttempts).toBe(2)
    expect(run.outcomes['cheap-flaky']!.failedAttempts).toBe(1)
  })

  test('retains prior receipts as historical without re-executing effects or granting current credit', async () => {
    let calls = 0
    const prior = makeResult({ resultId: 'prior-1', outcome: 'pass' })
    const run = await runVerificationSchedule({
      jobs: [
        {
          jobId: 'job-1',
          candidateId: 'cand-1',
          tier: 'cheap',
          idempotencyKey: 'idem-1',
          execute: async () => {
            calls++
            return makeResult({ resultId: 'fresh-1', outcome: 'pass' })
          },
        },
      ],
      priorReceipts: { 'idem-1': prior },
      budgets: { wallClockMs: 5_000, maxConcurrentChecks: 1, maxProcesses: 5 },
    })

    expect(calls).toBe(0)
    expect(run.processesUsed).toBe(0)
    expect(run.outcomes['job-1']!.status).toBe('blocked')
    expect(run.outcomes['job-1']!.passedAttempts).toBe(0)
    expect(run.outcomes['job-1']!.reusedFromPriorReceipt).toBe(true)
  })
})
