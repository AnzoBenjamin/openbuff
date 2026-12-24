import { describe, expect, test } from 'bun:test'

import {
  evaluatePairedMeasurements,
  runDisposableSqlitePlanComparison,
  runGoAllocationBenchmarkComparison,
} from '../measurement-harness'

const ENV = {
  workloadId: 'w-1',
  hardwareId: 'linux-x64-cpu1',
  runtimeVersion: 'bun-1.4.4',
  toolVersion: 'bench-1.0',
} as const

const CONFIG = {
  metric: 'latency',
  unit: 'ms',
  direction: 'lower-is-better' as const,
  warmupCount: 1,
  sampleCount: 5,
  minImprovementFraction: 0.1,
}

const GO_BASELINE_CONCAT = `package joiner

func JoinN(parts []string) string {
	out := ""
	for _, p := range parts {
		out += p
	}
	return out
}
`

const GO_CANDIDATE_BUILDER = `package joiner

import "strings"

func JoinN(parts []string) string {
	total := 0
	for _, p := range parts {
		total += len(p)
	}
	var b strings.Builder
	b.Grow(total)
	for _, p := range parts {
		b.WriteString(p)
	}
	return b.String()
}
`

const GO_WRONG_OUTPUT = `package joiner

func JoinN(parts []string) string {
	return "wrong"
}
`

const GO_BENCH_TEST = `package joiner

import "testing"

var sampleParts = []string{"alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"}

func TestJoinN(t *testing.T) {
	got := JoinN(sampleParts)
	want := "alphabetagammadeltaepsilonzetaetatheta"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}

func BenchmarkJoinN(b *testing.B) {
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		_ = JoinN(sampleParts)
	}
}
`

describe('TV-12 measurement harness & optimization adapters', () => {
  test('enforces known improvement, noise control, wrong-output rejection, env mismatch, single-sample guard, and profiler-only observation', () => {
    // 1. Known improvement passes & promotes
    const improved = evaluatePairedMeasurements({
      planId: 'p1',
      scope: 'hot-fn',
      config: CONFIG,
      baselineEnv: ENV,
      candidateEnv: ENV,
      baselineOutputHash: 'hash-ok',
      candidateOutputHash: 'hash-ok',
      baselineSamples: [100, 102, 99, 101, 100],
      candidateSamples: [70, 71, 69, 70, 72],
    })
    expect(improved.promoted).toBe(true)
    expect(improved.result.outcome).toBe('pass')

    // 2. No-change / noise control does not promote
    const noisy = evaluatePairedMeasurements({
      planId: 'p2',
      scope: 'hot-fn',
      config: CONFIG,
      baselineEnv: ENV,
      candidateEnv: ENV,
      baselineOutputHash: 'hash-ok',
      candidateOutputHash: 'hash-ok',
      baselineSamples: [100, 105, 95, 102, 98],
      candidateSamples: [99, 104, 96, 101, 97],
    })
    expect(noisy.promoted).toBe(false)

    // 3. Wrong-output control fails BEFORE timing credit even if faster
    const wrong = evaluatePairedMeasurements({
      planId: 'p3',
      scope: 'hot-fn',
      config: CONFIG,
      baselineEnv: ENV,
      candidateEnv: ENV,
      baselineOutputHash: 'hash-ok',
      candidateOutputHash: 'hash-WRONG',
      baselineSamples: [100, 100, 100, 100, 100],
      candidateSamples: [1, 1, 1, 1, 1],
    })
    expect(wrong.outputEquivalent).toBe(false)
    expect(wrong.promoted).toBe(false)
    expect(wrong.result.outcome).toBe('fail')

    // 4. Hardware/tool mismatch invalidates comparability
    const mismatched = evaluatePairedMeasurements({
      planId: 'p4',
      scope: 'hot-fn',
      config: CONFIG,
      baselineEnv: ENV,
      candidateEnv: { ...ENV, hardwareId: 'different-cpu' },
      baselineOutputHash: 'hash-ok',
      candidateOutputHash: 'hash-ok',
      baselineSamples: [100, 100, 100],
      candidateSamples: [50, 50, 50],
    })
    expect(mismatched.comparable).toBe(false)
    expect(mismatched.result.outcome).toBe('inconclusive')

    // 5. Single favorable sample cannot promote
    const single = evaluatePairedMeasurements({
      planId: 'p5',
      scope: 'hot-fn',
      config: CONFIG,
      baselineEnv: ENV,
      candidateEnv: ENV,
      baselineOutputHash: 'hash-ok',
      candidateOutputHash: 'hash-ok',
      baselineSamples: [100],
      candidateSamples: [20],
    })
    expect(single.promoted).toBe(false)
    expect(single.result.outcome).toBe('inconclusive')

    // 6. Profiler-only observation does not claim speedup
    const profilerOnly = evaluatePairedMeasurements({
      planId: 'p6',
      scope: 'hot-fn',
      config: CONFIG,
      baselineEnv: ENV,
      candidateEnv: ENV,
      baselineOutputHash: 'hash-ok',
      candidateOutputHash: 'hash-ok',
      baselineSamples: [100, 100, 100],
      candidateSamples: [50, 50, 50],
      profilerOnlyObservation: true,
    })
    expect(profilerOnly.promoted).toBe(false)
    expect(profilerOnly.result.claimKind).toBe('observation')
  })

  test('real Go benchmem promotes preallocated strings.Builder allocation reduction and rejects wrong-output candidate', () => {
    const good = runGoAllocationBenchmarkComparison({
      planId: 'tv12-go-alloc',
      goModName: 'openbuff.dev/joiner',
      baselineGoSource: GO_BASELINE_CONCAT,
      candidateGoSource: GO_CANDIDATE_BUILDER,
      testAndBenchSource: GO_BENCH_TEST,
      sampleCount: 3,
    })

    expect(good.comparison.outputEquivalent).toBe(true)
    expect(good.comparison.promoted).toBe(true)
    expect(good.baselineAllocsPerOp.length).toBeGreaterThanOrEqual(3)
    expect(good.candidateAllocsPerOp.length).toBeGreaterThanOrEqual(3)
    expect(good.comparison.candidateStats.median).toBeLessThan(good.comparison.baselineStats.median)

    const bad = runGoAllocationBenchmarkComparison({
      planId: 'tv12-go-wrong',
      goModName: 'openbuff.dev/joiner',
      baselineGoSource: GO_BASELINE_CONCAT,
      candidateGoSource: GO_WRONG_OUTPUT,
      testAndBenchSource: GO_BENCH_TEST,
      sampleCount: 3,
    })
    expect(bad.comparison.outputEquivalent).toBe(false)
    expect(bad.comparison.promoted).toBe(false)
    expect(bad.comparison.result.outcome).toBe('fail')
  }, 45_000)

  test('disposable SQLite EXPLAIN QUERY PLAN + paired timing observes index speedup with identical row checksums', () => {
    const setupSql = `
      CREATE TABLE items (id INTEGER PRIMARY KEY, category TEXT NOT NULL, val INTEGER NOT NULL);
      WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 4000)
      INSERT INTO items (id, category, val)
      SELECT x, CASE WHEN x % 200 = 0 THEN 'target' ELSE 'other' END, x * 2 FROM cnt;
    `
    const out = runDisposableSqlitePlanComparison({
      planId: 'tv12-sqlite-index',
      setupSql,
      candidateIndexSql: 'CREATE INDEX idx_items_category ON items(category);',
      querySql: "SELECT id, val FROM items WHERE category = 'target' ORDER BY id;",
      sampleCount: 7,
    })

    expect(out.rowsIdentical).toBe(true)
    expect(out.baselinePlan.join(' ')).toContain('SCAN items')
    expect(out.candidatePlan.join(' ')).toContain('idx_items_category')
    expect(out.comparison.promoted).toBe(true)
    expect(out.comparison.candidateStats.median).toBeLessThan(out.comparison.baselineStats.median)
  })
})
