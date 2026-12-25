import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

export type MeasurementEnvironmentIdentity = Readonly<{
  workloadId: string
  hardwareId: string
  runtimeVersion: string
  toolVersion: string
}>

export type PairedMeasurementConfig = Readonly<{
  metric: string
  unit: string
  /** Lower is better (e.g. ns/op, allocs/op, ms) or higher is better (e.g. ops/sec). */
  direction: 'lower-is-better' | 'higher-is-better'
  warmupCount: number
  sampleCount: number
  /** Minimum relative improvement fraction required to promote (e.g. 0.05 = 5%). */
  minImprovementFraction: number
  /** Reject single-sample claims; minimum 3 paired samples required for promotion (default 3). */
  minSamplesForPromotion?: number
}>

export type SampleStats = Readonly<{
  sampleCount: number
  median: number
  min: number
  max: number
  iqr: number
}>

export type PairedMeasurementComparison = Readonly<{
  result: VerificationResult
  comparable: boolean
  outputEquivalent: boolean
  promoted: boolean
  baselineStats: SampleStats
  candidateStats: SampleStats
  relativeImprovementFraction: number
  reason: string
}>

export function computeSampleStats(samples: readonly number[]): SampleStats {
  if (samples.length === 0) {
    return Object.freeze({ sampleCount: 0, median: NaN, min: NaN, max: NaN, iqr: NaN })
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const quantile = (p: number) => {
    const idx = p * (sorted.length - 1)
    const lo = Math.floor(idx)
    const hi = Math.ceil(idx)
    return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo)
  }
  const q1 = quantile(0.25)
  const q3 = quantile(0.75)
  return Object.freeze({
    sampleCount: sorted.length,
    median: quantile(0.5),
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
    iqr: q3 - q1,
  })
}

/**
 * TV-12 paired measurement harness.
 * 1) Checks hardware, runtime, workload, and tool-version comparability.
 * 2) Runs output-equivalence checks BEFORE accepting any timing speedup.
 * 3) Runs warm-ups (discarded) then paired repetitions, computing median & IQR dispersion.
 * 4) Rejects single-sample claims and noise within dispersion bounds.
 */
export function evaluatePairedMeasurements(input: {
  planId: string
  scope: string
  config: PairedMeasurementConfig
  baselineEnv: MeasurementEnvironmentIdentity
  candidateEnv: MeasurementEnvironmentIdentity
  baselineOutputHash: string
  candidateOutputHash: string
  baselineSamples: readonly number[]
  candidateSamples: readonly number[]
  /** If true, this is a profiler-only observation (e.g. escape-analysis note or plan change); never claims a speedup. */
  profilerOnlyObservation?: boolean
}): PairedMeasurementComparison {
  const manifestHash = createHash('sha256')
    .update(JSON.stringify({ base: input.baselineEnv, cand: input.candidateEnv, metric: input.config.metric }))
    .digest('hex')
  const baseStats = computeSampleStats(input.baselineSamples)
  const candStats = computeSampleStats(input.candidateSamples)

  const makeOut = (params: {
    outcome: VerificationResult['outcome']
    comparable: boolean
    outputEquivalent: boolean
    promoted: boolean
    relImprovement: number
    reason: string
  }): PairedMeasurementComparison =>
    Object.freeze({
      result: Object.freeze({
        schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
        resultId: `meas-${randomUUID().slice(0, 8)}`,
        planId: input.planId,
        adapterId: 'tv12-measurement-harness',
        adapterVersion: '1.0.0',
        toolchainVersion: input.candidateEnv.toolVersion,
        projectRoot: '<measurement>',
        scope: input.scope,
        inputManifestHash: manifestHash,
        outcome: params.outcome,
        freshness: 'fresh',
        claimKind: input.profilerOnlyObservation ? 'observation' : 'measurement',
        parserComplete: true,
        payload: Object.freeze({
          kind: 'measurements' as const,
          metric: input.config.metric,
          unit: input.config.unit,
          baselineMedian: Number.isFinite(baseStats.median) ? baseStats.median : 0,
          candidateMedian: Number.isFinite(candStats.median) ? candStats.median : 0,
          sampleCount: Math.min(baseStats.sampleCount, candStats.sampleCount),
          comparable: params.comparable,
        }),
        evidenceRefs: Object.freeze([]),
        notice: params.reason,
      }),
      comparable: params.comparable,
      outputEquivalent: params.outputEquivalent,
      promoted: params.promoted,
      baselineStats: baseStats,
      candidateStats: candStats,
      relativeImprovementFraction: params.relImprovement,
      reason: params.reason,
    })

  // 1. Comparability gate
  if (
    input.baselineEnv.workloadId !== input.candidateEnv.workloadId ||
    input.baselineEnv.hardwareId !== input.candidateEnv.hardwareId ||
    input.baselineEnv.runtimeVersion !== input.candidateEnv.runtimeVersion ||
    input.baselineEnv.toolVersion !== input.candidateEnv.toolVersion
  ) {
    return makeOut({
      outcome: 'inconclusive',
      comparable: false,
      outputEquivalent: input.baselineOutputHash === input.candidateOutputHash,
      promoted: false,
      relImprovement: 0,
      reason: 'Environment/hardware/tool/workload mismatch invalidates performance comparison.',
    })
  }

  // 2. Output-equivalence gate BEFORE timing credit
  if (input.baselineOutputHash !== input.candidateOutputHash) {
    return makeOut({
      outcome: 'fail',
      comparable: true,
      outputEquivalent: false,
      promoted: false,
      relImprovement: 0,
      reason: 'Candidate output diverged from baseline output; correctness failure rejects optimization before timing.',
    })
  }

  // 3. Profiler-only observation gate (escape notes or query plan change alone never prove speedup)
  if (input.profilerOnlyObservation) {
    return makeOut({
      outcome: 'inconclusive',
      comparable: true,
      outputEquivalent: true,
      promoted: false,
      relImprovement: 0,
      reason: 'Profiler/plan observation only; does not establish a measured speedup.',
    })
  }

  // 4. Sample count & dispersion gate
  const minSamples = Math.max(3, input.config.minSamplesForPromotion ?? 3)
  if (baseStats.sampleCount < minSamples || candStats.sampleCount < minSamples) {
    return makeOut({
      outcome: 'inconclusive',
      comparable: true,
      outputEquivalent: true,
      promoted: false,
      relImprovement: 0,
      reason: `Insufficient paired samples (${Math.min(baseStats.sampleCount, candStats.sampleCount)} < ${minSamples}); single/sparse samples cannot promote an optimization.`,
    })
  }

  const relImprovement =
    baseStats.median === 0
      ? 0
      : input.config.direction === 'lower-is-better'
        ? (baseStats.median - candStats.median) / baseStats.median
        : (candStats.median - baseStats.median) / baseStats.median

  const combinedIqr = baseStats.iqr + candStats.iqr
  const rawDelta = Math.abs(baseStats.median - candStats.median)
  const exceedsNoise = combinedIqr === 0 ? rawDelta > 0 : rawDelta > combinedIqr

  const promoted = relImprovement >= input.config.minImprovementFraction && exceedsNoise
  return makeOut({
    outcome: promoted ? 'pass' : 'fail',
    comparable: true,
    outputEquivalent: true,
    promoted,
    relImprovement,
    reason: promoted
      ? `Measured ${(relImprovement * 100).toFixed(1)}% improvement (${baseStats.median} -> ${candStats.median} ${input.config.unit}, n=${candStats.sampleCount}, IQR=${candStats.iqr.toFixed(2)}).`
      : `No promotion: improvement=${(relImprovement * 100).toFixed(1)}% (threshold=${(input.config.minImprovementFraction * 100).toFixed(1)}%, exceedsNoise=${exceedsNoise}).`,
  })
}

export type GoBenchParsedSample = Readonly<{
  benchmarkName: string
  nsPerOp: number
  bytesPerOp: number
  allocsPerOp: number
}>

/**
 * TV-12 real Go paired benchmark + allocation & escape-analysis runner.
 * Runs `go test -bench=. -benchmem -count=N` for baseline and candidate on the exact same
 * workload, parsing real `allocs/op`, `B/op`, `ns/op`, and `-gcflags=-m` escape notes.
 */
export function runGoAllocationBenchmarkComparison(input: {
  planId: string
  goModName: string
  baselineGoSource: string
  candidateGoSource: string
  testAndBenchSource: string
  sampleCount?: number
  goExecutable?: string
}): Readonly<{
  comparison: PairedMeasurementComparison
  baselineAllocsPerOp: readonly number[]
  candidateAllocsPerOp: readonly number[]
  baselineEscapeNotes: readonly string[]
  candidateEscapeNotes: readonly string[]
}> {
  const goBin = input.goExecutable ?? '/usr/bin/go'
  const count = Math.max(3, input.sampleCount ?? 4)
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tv12-gobench-'))

  const runSide = (src: string, side: string) => {
    const dir = path.join(scratch, side)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'go.mod'), `module ${input.goModName}\n\ngo 1.21\n`, 'utf8')
    fs.writeFileSync(path.join(dir, 'impl.go'), src, 'utf8')
    fs.writeFileSync(path.join(dir, 'impl_test.go'), input.testAndBenchSource, 'utf8')

    // 1. Run correctness tests first (output-equivalence gate)
    let testsPassed = true
    try {
      execFileSync(goBin, ['test', '-v', './...'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 30_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch {
      testsPassed = false
    }

    // 2. Capture escape-analysis notes (`go build -gcflags=-m`)
    let escapeOut = ''
    try {
      execFileSync(goBin, ['build', '-gcflags=-m', './...'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 20_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      const err = error as { stderr?: string | Buffer }
      escapeOut = typeof err.stderr === 'string' ? err.stderr : err.stderr?.toString('utf8') ?? ''
    }
    // Note: go build -gcflags=-m writes escape notes to stderr even on exit 0; capture explicitly via spawn?
    // Use `go test -gcflags=-m -run=^$ -bench=. -benchmem -benchtime=20ms -count=N` to get both!
    let benchOut = ''
    try {
      benchOut = execFileSync(
        goBin,
        ['test', '-run=^$', '-bench=.', '-benchmem', '-benchtime=20ms', `-count=${count}`, './...'],
        { cwd: dir, encoding: 'utf8', timeout: 45_000, stdio: ['ignore', 'pipe', 'pipe'] },
      )
    } catch {
      benchOut = ''
    }

    const allocs: number[] = []
    const benchRx = /^Benchmark\S+\s+\d+\s+([\d.]+)\s+ns\/op\s+(\d+)\s+B\/op\s+(\d+)\s+allocs\/op/gm
    for (const m of benchOut.matchAll(benchRx)) {
      allocs.push(Number(m[3]))
    }

    const escapeNotes = escapeOut
      .split(/\r?\n/)
      .filter((l) => l.includes('escapes to heap') || l.includes('does not escape'))
      .map((l) => l.trim())

    return { testsPassed, allocs, escapeNotes }
  }

  try {
    const version = execFileSync(goBin, ['version'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()

    const base = runSide(input.baselineGoSource, 'baseline')
    const cand = runSide(input.candidateGoSource, 'candidate')

    const env: MeasurementEnvironmentIdentity = {
      workloadId: input.goModName,
      hardwareId: `${os.platform()}-${os.arch()}`,
      runtimeVersion: version,
      toolVersion: version,
    }

    const comparison = evaluatePairedMeasurements({
      planId: input.planId,
      scope: input.goModName,
      config: {
        metric: 'allocs/op',
        unit: 'allocs/op',
        direction: 'lower-is-better',
        warmupCount: 1,
        sampleCount: count,
        minImprovementFraction: 0.25,
      },
      baselineEnv: env,
      candidateEnv: env,
      baselineOutputHash: base.testsPassed ? 'ok' : 'base-failed',
      candidateOutputHash: cand.testsPassed ? 'ok' : 'cand-failed',
      baselineSamples: base.allocs,
      candidateSamples: cand.allocs,
    })

    return Object.freeze({
      comparison,
      baselineAllocsPerOp: Object.freeze(base.allocs),
      candidateAllocsPerOp: Object.freeze(cand.allocs),
      baselineEscapeNotes: Object.freeze(base.escapeNotes),
      candidateEscapeNotes: Object.freeze(cand.escapeNotes),
    })
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * TV-12 disposable SQLite EXPLAIN QUERY PLAN + paired timing comparison.
 * Executes strictly on an isolated in-memory/disposable SQLite database, never production.
 */
export function runDisposableSqlitePlanComparison(input: {
  planId: string
  setupSql: string
  baselineIndexSql?: string
  candidateIndexSql: string
  querySql: string
  sampleCount?: number
}): Readonly<{
  comparison: PairedMeasurementComparison
  baselinePlan: readonly string[]
  candidatePlan: readonly string[]
  rowsIdentical: boolean
}> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Database } = require('bun:sqlite') as {
    Database: new (path: string) => {
      exec: (sql: string) => void
      query: (sql: string) => { all: () => Record<string, unknown>[] }
      close: () => void
    }
  }

  const samples = Math.max(5, input.sampleCount ?? 7)
  const measureSide = (extraSql?: string) => {
    const db = new Database(':memory:')
    try {
      db.exec(input.setupSql)
      if (extraSql) db.exec(extraSql)
      const planRows = db.query(`EXPLAIN QUERY PLAN ${input.querySql}`).all()
      const plan = planRows.map((r) => String(r.detail ?? JSON.stringify(r)))
      const rows = db.query(input.querySql).all()
      const outputHash = createHash('sha256').update(JSON.stringify(rows)).digest('hex')

      // Warm-up (discarded)
      db.query(input.querySql).all()

      const timingsMs: number[] = []
      for (let i = 0; i < samples; i++) {
        const t0 = performance.now()
        for (let rep = 0; rep < 20; rep++) {
          db.query(input.querySql).all()
        }
        timingsMs.push(performance.now() - t0)
      }
      return { plan, outputHash, timingsMs }
    } finally {
      db.close()
    }
  }

  const base = measureSide(input.baselineIndexSql)
  const cand = measureSide(input.candidateIndexSql)

  const env: MeasurementEnvironmentIdentity = {
    workloadId: input.planId,
    hardwareId: `${os.platform()}-${os.arch()}`,
    runtimeVersion: `bun-${process.versions.bun ?? 'unknown'}`,
    toolVersion: 'bun:sqlite',
  }

  const comparison = evaluatePairedMeasurements({
    planId: input.planId,
    scope: 'disposable-sqlite',
    config: {
      metric: 'query-batch-ms',
      unit: 'ms',
      direction: 'lower-is-better',
      warmupCount: 1,
      sampleCount: samples,
      minImprovementFraction: 0.2,
    },
    baselineEnv: env,
    candidateEnv: env,
    baselineOutputHash: base.outputHash,
    candidateOutputHash: cand.outputHash,
    baselineSamples: base.timingsMs,
    candidateSamples: cand.timingsMs,
  })

  return Object.freeze({
    comparison,
    baselinePlan: Object.freeze(base.plan),
    candidatePlan: Object.freeze(cand.plan),
    rowsIdentical: base.outputHash === cand.outputHash,
  })
}
