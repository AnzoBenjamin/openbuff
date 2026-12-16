import { expect, test } from 'bun:test'

import {
  summarizeAblations,
  type AblationRow,
  verifyAblations,
} from '../bench-ablations'
import { expectedExact } from '../bench-exact'
import { validateBenchmark } from '../paired-benchmark'
import { computeBundleChecksum, makeRunMetadata } from '../schemas'

const modelSha256 = '1234567890abcdef'.repeat(4)

// Protocol unit test only. These generated cells never enter a run directory.
function benchmarkCells() {
  const latency = (samples: number) => ({
    samples,
    p50Ms: 1,
    p95Ms: 2,
    p99Ms: 3,
  })
  const timings = () => ({
    warmLexicalLatency: latency(1000),
    localHybridLatency: latency(1000),
    editToVisibleLatency: latency(200),
    warmAttachLatency: latency(100),
  })
  const sourceDigest = `sha256:${'b'.repeat(64)}`
  const ids = Array.from({ length: 10 }, (_, i) => String(i).repeat(64))
  const rows = Array.from({ length: 100 }, (_, i): AblationRow => ({
    queryId: String(i),
    queryHash: i.toString(16).padStart(64, '0'),
    extension: null,
    grades: [[ids[0]!, 1]],
    text: ids,
    ts: [ids[1]!, ids[0]!],
    sdk: ids,
    lexical: ids,
    graph: [],
    symbol: ids,
    vector: ids,
    hnswVector: ids,
    exactVector: ids,
    vectorMethod: 'hnsw',
    fused: ids,
    reranked: ids,
  }))
  const ablations = summarizeAblations(rows, sourceDigest, modelSha256)
  const referenceScore = 1 / Math.log2(3)
  const observations = (ndcg: number) =>
    Array.from({ length: 100 }, (_, i) => ({
      queryId: String(i),
      ndcg,
      recall: 1,
      rr: ndcg === 1 ? 1 : 0.5,
      filterViolations: 0,
    }))
  const samples = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      outcome: 'hit',
      elapsedMs: i < count / 2 ? 1 : i < 0.97 * count ? 2 : 3,
    }))
  const snapshot = {
    sourceDigest,
    generation: 1,
    cursor: 4,
    pathHash: 'c'.repeat(64),
    indexedHash: `sha256:${'d'.repeat(64)}`,
  }
  const attaches = () => samples(100).map((timing) => ({
    ...timing,
    ...snapshot,
    state: 'completed',
    mode: 'search',
    overlayRevision: snapshot.cursor,
    uncertainty: false,
    unresolvedGaps: [],
    livePathOmitted: false,
    fromOverlay: false,
    coverage: { truncated: false, skippedFiles: 0 },
    watchCoverage: { active: true, complete: true },
  }))
  const full = [
    'synthetic-small-60',
    'openbuff-self-repo',
    'openbuff-heldout-54',
    'polyglot-monorepo-50000',
  ].map((corpusId) => ({
    corpusId,
    fileCount: corpusId.startsWith('polyglot') ? 50000 : 60,
    queryCount: 100,
    truncated: false,
    primaryEngine: 'rust-native-v2',
    skippedFiles: 0,
    maxFiles: corpusId.startsWith('polyglot') ? 50001 : 10000,
    missingTargets: 0,
    queries: {
      sourceDigest,
      ablations: structuredClone(ablations),
      queryDigest: ablations.queryDigest,
      candidate: {
        path: 'sdk.query_index',
        observations: observations(1),
        attempts: samples(1000).map((s, i) => ({
          ...s,
          queryId: String(i % 100),
          activeChannels: ['lexical'],
          omittedChannels: ['vector:disabled'],
        })),
      },
      reference: {
        observations: observations(referenceScore),
        attempts: samples(1000).map((s, i) => ({
          ...s,
          queryId: String(i % 100),
        })),
      },
      hybrid: {
        observations: observations(1),
        path: 'sdk.query_index',
        status: 'available',
        model: 'qwen3-embedding:0.6b',
        modelSha256,
        embeddedChunks: 60,
        filterViolations: 0,
        warmHybridLatency: latency(1000),
        attempts: samples(1000).map((s, i) => ({
          ...s,
          queryId: String(i % 100),
          vectorMethod: 'hnsw',
          semantic: 'ready',
          activeChannels: ['lexical', 'vector'],
          omittedChannels: [] as string[],
        })),
      },
    },
    interactions: {
      attaches: attaches(),
      edits: samples(200),
      idle: {
        snapshot: { ...snapshot },
        elapsedMs: 1_800_010,
        ticks: 61,
        maxGapMs: 30_001,
        statusReads: 61,
        actorStarts: 61,
        usefulContexts: 61,
        logWrites: 61,
        healthy: true,
        work: 0,
        noOp: true,
        deltas: {
          walks: 0,
          fullGraphHydrations: 0,
          hashes: 0,
          parses: 0,
          publications: 0,
          journalEvents: 0,
          timerSweeps: 0,
          vectorRequests: 0,
        },
      },
    },
    recallAt10: 1,
    candidateRecallAt10: 1,
    referenceRecallAt10: 1,
    mrr: 1,
    candidateMrr: 1,
    referenceMrr: 0.5,
    ndcgAt10: 1,
    candidateNdcgAt10: 1,
    referenceNdcgAt10: referenceScore,
    ndcgPairs: Array.from({ length: 100 }, (_, i) => ({
      queryId: String(i),
      candidate: 1,
      reference: referenceScore,
    })),
    filterViolations: 0,
    hnswRecallAt10: 1,
    idleUnnecessaryWork: 0,
    exact: expectedExact(corpusId, `sha256:${'b'.repeat(64)}`),
    exactPathFixturesPassed: true,
    referenceFixturesPassed: true,
    retrievalPaths: ablations.retrievalPaths,
    ...timings(),
    referenceLexicalLatency: latency(1000),
    repetitions: [1, 2, 3].map((processId) => ({
      processId,
      ...timings(),
      misses: 0,
      timeouts: 0,
      samples: {
        warmLexicalLatency: samples(1000),
        localHybridLatency: samples(1000),
        editToVisibleLatency: samples(200),
        warmAttachLatency: attaches(),
      },
    })),
  }))
  for (const c of full) {
    for (const rep of c.repetitions) {
      rep.samples.warmLexicalLatency = structuredClone(
        c.queries.candidate.attempts,
      )
      rep.samples.localHybridLatency = structuredClone(
        c.queries.hybrid.attempts,
      )
    }
  }
  const cap = {
    ...full[3]!,
    corpusId: 'polyglot-truncated-cap',
    fileCount: 120,
    truncated: true,
    maxFiles: 120,
    skippedFiles: 49880,
    repetitions: [],
  }
  const meta = makeRunMetadata('bench', 'protocol-test')
  const workload = {
    profile: 'qualification',
    includeSelf: true,
    polyglotFiles: 50000,
    queries: 1000,
    edits: 200,
    attaches: 100,
    idleMs: 1_800_000,
    seed: 20261213,
    interactionDeadlineMs: 2000,
    queryDeadlineMs: 15000,
    localModelSha256: modelSha256,
  }
  const workers = [1, 2, 3].map((pid) => {
    const runId = `${meta.runId}-worker-${pid}`
    const header = { ...meta, runId, status: 'passed' as const }
    const payload = {
      processId: pid,
      profile: 'qualification',
      workload,
      measuredFailures: [],
      qualificationGaps: [],
      nativeBinaryTested: true,
      nativeBinarySha256: 'a'.repeat(64),
      nativeBuild: 'release',
      corpora: structuredClone(
        [...full, cap].map(({ repetitions, ...row }) => row),
      ),
    }
    return {
      pid,
      runId,
      bundle: {
        ...header,
        payload,
        checksum: computeBundleChecksum(payload, meta.commit, 'bench', header),
      },
    }
  })
  return {
    full,
    meta,
    payload: {
      workers,
      workload,
      profile: 'qualification',
      measuredFailures: [],
      qualificationGaps: [] as string[],
      nativeBinaryTested: true,
      nativeBinarySha256: 'a'.repeat(64),
      nativeBuild: 'release',
      corpora: [...full, cap],
    },
  }
}

test('strict benchmark checks every independent process and replays the paired lower bound', () => {
  const { full, payload, meta } = benchmarkCells()
  const check = () => {
    const errors: string[] = []
    validateBenchmark(
      { ...meta, status: 'passed', checksum: 'unit', payload },
      true,
      errors,
    )
    return errors.join('\n')
  }
  expect(check()).toBe('')
  const last = full[0]!.repetitions[2]!
  last.localHybridLatency.p95Ms = last.localHybridLatency.p99Ms = 150
  expect(check()).toContain('process 3 localHybridLatency')
  last.localHybridLatency.p95Ms = 2
  last.localHybridLatency.p99Ms = 3
  last.samples.warmAttachLatency[0]!.outcome = 'timeout'
  expect(check()).toContain('warmAttachLatency')
  last.samples.warmAttachLatency[0]!.outcome = 'hit'
  last.processId = 1
  expect(check()).toContain('independent processes')
  last.processId = 3
  full[1]!.ndcgPairs[1]!.queryId = '0'
  expect(check()).toContain('one matched nDCG pair')
  full[1]!.ndcgPairs[1]!.queryId = '1'
  full[1]!.queries.reference.observations[0]!.queryId = 'unknown'
  expect(check()).toContain('reference observations')
  full[1]!.queries.reference.observations[0]!.queryId = '0'
  payload.qualificationGaps.push('single-process run')
  expect(check()).toContain('qualification gaps')
  payload.qualificationGaps.pop()
  expect(check()).toBe('')
  for (const c of full) {
    c.referenceNdcgAt10 = 1
    for (const observation of c.queries.reference.observations)
      observation.ndcg = 1
    for (const pair of c.ndcgPairs) pair.reference = pair.candidate
  }
  expect(check()).toContain('lower 95% confidence bound')
}, 30000)

test('channel names alone cannot certify per-query retrieval or vector recall', () => {
  const { payload, meta } = benchmarkCells()
  for (const row of [
    ...payload.corpora,
    ...payload.workers.flatMap((w) => w.bundle.payload.corpora),
  ]) {
    Reflect.deleteProperty(row.queries, 'ablations')
  }
  for (const { bundle } of payload.workers) {
    bundle.checksum = computeBundleChecksum(
      bundle.payload,
      bundle.commit,
      'bench',
      bundle,
    )
  }
  const errors: string[] = []
  validateBenchmark(
    { ...meta, status: 'passed', checksum: 'unit', payload },
    true,
    errors,
  )
  expect(errors.join('\n')).toContain('ablation')
})

test('diagnostic HNSW recall includes short and empty beams independently of SDK fallback', () => {
  const { queries } = benchmarkCells().full[0]!
  const rows = queries.ablations.rows.slice(0, 2)
  for (const r of rows) r.vectorMethod = 'exhaustive'
  rows[0]!.hnswVector = rows[0]!.exactVector!.slice(1)
  rows[1]!.hnswVector = []
  const summary = summarizeAblations(rows, queries.sourceDigest, modelSha256)
  expect(summary.hnswRecallAt10).toBe(0.45)
  expect(summary.hnswSamples).toBe(2)
  expect(summary.sdkHnswSamples).toBe(0)
  expect(summary.exhaustiveSamples).toBe(2)
})

test('replay checks channel order, exact fallback and model binding even after rechecksumming', () => {
  const { payload, meta } = benchmarkCells()
  const row = payload.corpora[0]!
  expect(verifyAblations(row, modelSha256)).toBe(true)
  const inconsistent = structuredClone(row)
  inconsistent.queries.hybrid.attempts[100]!.vectorMethod = 'exhaustive'
  expect(verifyAblations(inconsistent, modelSha256)).toBe(false)
  Reflect.deleteProperty(
    inconsistent.queries.hybrid.attempts[100]!,
    'vectorMethod',
  )
  expect(verifyAblations(inconsistent, modelSha256)).toBe(false)
  expect(verifyAblations(row, 'c'.repeat(64))).toBe(false)
  for (const change of [
    (r: AblationRow) => {
      r.vector![0] = 'f'.repeat(64)
    },
    (r: AblationRow) => {
      r.sdk = [...r.sdk].reverse()
    },
    (r: AblationRow) => {
      r.lexical = [r.sdk[0]!, r.sdk[0]!]
    },
    (r: AblationRow) => {
      r.vectorMethod = 'exhaustive'
    },
    (r: AblationRow) => {
      r.hnswVector = []
    },
    (r: AblationRow) => {
      r.hnswVector = null
    },
    (r: AblationRow) => {
      r.exactVector = null
    },
    (r: AblationRow) => {
      r.queryId = '1'
    },
  ]) {
    const changed = structuredClone(row)
    change(changed.queries.ablations.rows[0]!)
    expect(verifyAblations(changed, modelSha256)).toBe(false)
  }
  for (const c of [
    row,
    ...payload.workers.map((w) => w.bundle.payload.corpora[0]!),
  ]) {
    c.queries.ablations.rows[0]!.reranked = []
  }
  for (const { bundle } of payload.workers)
    bundle.checksum = computeBundleChecksum(
      bundle.payload,
      bundle.commit,
      'bench',
      bundle,
    )
  const errors: string[] = []
  validateBenchmark(
    { ...meta, status: 'passed', checksum: 'unit', payload },
    true,
    errors,
  )
  expect(errors.join('\n')).toContain('ablation')
})

test('release replay rejects stale warm attach evidence even with consistent timing summaries', () => {
  const { payload, meta } = benchmarkCells()
  const { bundle } = payload.workers[1]!
  const row = bundle.payload.corpora[0]!
  const sample = row.interactions.attaches[0]!
  const aggregate = payload.corpora[0]!.repetitions[1]!.samples.warmAttachLatency[0]!
  const check = () => {
    bundle.checksum = computeBundleChecksum(
      bundle.payload,
      bundle.commit,
      'bench',
      bundle,
    )
    const errors: string[] = []
    validateBenchmark(
      { ...meta, status: 'passed', checksum: 'unit', payload },
      true,
      errors,
    )
    return errors.join('\n')
  }
  expect(check()).toBe('')
  const original = structuredClone(sample)
  for (const change of [
    { indexedHash: `sha256:${'f'.repeat(64)}` },
    { sourceDigest: `sha256:${'e'.repeat(64)}` },
    { overlayRevision: 5 },
    { cursor: 5, overlayRevision: 5 },
    { generation: 2 },
    { uncertainty: true },
    { fromOverlay: true },
    { livePathOmitted: true },
    { watchCoverage: { active: true, complete: false } },
    { coverage: { truncated: true, skippedFiles: 1 } },
  ]) {
    for (const attempt of [sample, aggregate])
      Object.assign(attempt, original, change)
    expect(check()).toContain('warm attach')
  }
  for (const attempt of [sample, aggregate]) {
    Object.assign(attempt, original)
    Reflect.deleteProperty(attempt, 'indexedHash')
  }
  expect(check()).toContain('warm attach')
  for (const attempt of [sample, aggregate]) Object.assign(attempt, original)
  expect(check()).toBe('')
  // Change every sample and the expected target in just the second worker.
  const replacement = 'e'.repeat(64)
  row.interactions.idle.snapshot.pathHash = replacement
  for (const attempt of [
    ...row.interactions.attaches,
    ...payload.corpora[0]!.repetitions[1]!.samples.warmAttachLatency,
  ]) attempt.pathHash = replacement
  expect(check()).toContain('warm attach')
}, 30000)

test('release replay requires matching worker checksums, samples and real idle coverage', () => {
  const { payload, meta } = benchmarkCells()
  const check = () => {
    const errors: string[] = []
    validateBenchmark(
      {
        ...meta,
        status: 'passed',
        checksum: computeBundleChecksum(payload, meta.commit, 'bench', {
          ...meta,
          status: 'passed',
        }),
        payload,
      },
      true,
      errors,
    )
    return errors.join('\n')
  }
  const { bundle } = payload.workers[1]!
  const row = bundle.payload.corpora[0]!
  const resign = () => {
    bundle.checksum = computeBundleChecksum(
      bundle.payload,
      bundle.commit,
      'bench',
      bundle,
    )
  }
  expect(check()).toBe('')
  bundle.checksum = 'wrong'
  expect(check()).toContain('worker')
  resign()
  row.queries.hybrid.attempts[0]!.elapsedMs = 1.01
  resign()
  expect(check()).toContain('worker')
  row.queries.hybrid.attempts[0]!.elapsedMs = 1
  row.interactions.idle.elapsedMs = 10
  resign()
  expect(check()).toContain('idle')
  row.interactions.idle.elapsedMs = 1_800_010
  row.interactions.idle.deltas.walks = 1
  resign()
  expect(check()).toContain('idle')
  row.interactions.idle.deltas.walks = 0
  row.interactions.idle.deltas.fullGraphHydrations = 1
  resign()
  expect(check()).toContain('idle')
  Reflect.deleteProperty(row.interactions.idle.deltas, 'fullGraphHydrations')
  resign()
  expect(check()).toContain('idle')
  row.interactions.idle.deltas.fullGraphHydrations = 0
  row.queries.candidate.observations[0]!.ndcg = 0
  resign()
  expect(check()).toContain('worker')
  row.queries.candidate.observations[0]!.ndcg = 1
  row.filterViolations = 1
  resign()
  expect(check()).toContain('worker')
  row.filterViolations = 0
  row.queries.hybrid.modelSha256 = 'fedcba9876543210'.repeat(4)
  resign()
  expect(check()).toContain('worker')
  payload.workers.length = 0
  expect(check()).toContain('worker')
}, 30000)
