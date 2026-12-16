import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

import { verifyRankings } from './bench-ablations'
import { replayBenchmarkWorkers } from './bench-replay'
import { pairedBounds } from './paired-statistics'
import {
  BenchmarkCorpusMetricsSchema,
  BenchmarkLatencySchema,
  summarizeLatencies,
  type BenchmarkCorpusMetrics,
  type IntelligenceRunBundle,
} from './schemas'

// Release-only evidence extends the small development benchmark. Missing
// measurements must stay missing when reading older bundles.
const latencyCells = {
  warmLexicalLatency: { samples: 1000, p95: 25 },
  localHybridLatency: { samples: 1000, p95: 150 },
  editToVisibleLatency: { samples: 200, p95: 250 },
  warmAttachLatency: { samples: 100, p95: 200 },
} as const
const attempts = z.array(
  z.object({
    elapsedMs: z.number().nonnegative(),
    outcome: z.enum(['hit', 'miss', 'timeout']),
  }),
)
const repetitionSchema = z.object({
  samples: z
    .object({
      warmLexicalLatency: attempts,
      localHybridLatency: attempts,
      editToVisibleLatency: attempts,
      warmAttachLatency: attempts,
    })
    .optional(),
  processId: z.union([z.string().trim().min(1), z.number().int().positive()]),
  warmLexicalLatency: BenchmarkLatencySchema,
  localHybridLatency: BenchmarkLatencySchema,
  editToVisibleLatency: BenchmarkLatencySchema,
  warmAttachLatency: BenchmarkLatencySchema,
  misses: z.number().int().nonnegative(),
  timeouts: z.number().int().nonnegative(),
})
const score = z.number().min(0).max(1)
const pairSchema = z.object({
  queryId: z.string().trim().min(1),
  candidate: score,
  reference: score,
})
const observations = z.object({
  observations: z.array(
    z.object({
      queryId: z.string().trim().min(1),
      ndcg: score,
      rr: score,
      recall: score,
      filterViolations: z.number().int().nonnegative(),
    }),
  ),
})
const releaseCorpus = BenchmarkCorpusMetricsSchema.extend({
  queries: z
    .object({ candidate: observations.optional(), reference: observations })
    .optional(),
  primaryEngine: z.string().optional(),
  skippedFiles: z.number().int().nonnegative().optional(),
  missingTargets: z.number().int().nonnegative().optional(),
  localHybridLatency: BenchmarkLatencySchema.optional(),
  repetitions: repetitionSchema.array().optional(),
  ndcgPairs: pairSchema.array().optional(),
  retrievalPaths: z.array(z.string()).optional(),
  exactPathFixturesPassed: z.boolean().optional(),
  referenceFixturesPassed: z.boolean().optional(),
  maxFiles: z.number().int().positive().optional(),
})
type Corpus = z.infer<typeof releaseCorpus>

function checkLatencies(
  name: string,
  metrics: Partial<z.infer<typeof repetitionSchema>>,
  errors: string[],
) {
  for (const field of Object.keys(latencyCells) as Array<
    keyof typeof latencyCells
  >) {
    const target = latencyCells[field]
    const cell = metrics[field]
    if (metrics.processId !== undefined) {
      const raw = metrics.samples?.[field]
      if (
        !raw ||
        raw.some((a) => a.outcome !== 'hit') ||
        !isDeepStrictEqual(
          cell,
          summarizeLatencies(raw.map((a) => a.elapsedMs)),
        )
      ) {
        errors.push(`${name} ${field} missing, failed or inconsistent samples`)
      }
    }
    if (!cell || cell.samples < target.samples) {
      errors.push(`${name} ${field} requires >= ${target.samples} samples`)
    }
    if (
      !cell ||
      cell.p50Ms > cell.p95Ms ||
      cell.p95Ms > cell.p99Ms ||
      cell.p95Ms <= 0 ||
      cell.p95Ms >= target.p95
    ) {
      errors.push(
        `${name} ${field} requires ordered percentiles and 0 < p95 < ${target.p95} ms`,
      )
    }
  }
}

function validateFullCorpus(c: Corpus, errors: string[], ndcgDiffs: number[]) {
  const name = `bench corpus ${c.corpusId}`
  if (
    c.primaryEngine !== 'rust-native-v2' ||
    c.skippedFiles !== 0 ||
    c.missingTargets !== 0
  ) {
    errors.push(`${name} missing full native coverage`)
  }
  if ((c.queryCount ?? 0) < 100)
    errors.push(`${name} requires >= 100 held-out queries`)
  if (
    c.fileCount === 0 ||
    (c.corpusId.startsWith('polyglot-monorepo-') && c.fileCount < 50_000)
  ) {
    errors.push(`${name} insufficient file count (${c.fileCount})`)
  }
  if (
    c.candidateRecallAt10 !== c.recallAt10 ||
    c.referenceRecallAt10 === undefined
  ) {
    errors.push(`${name} missing or inconsistent candidate/reference Recall@10`)
  }
  if (
    c.candidateMrr !== c.mrr ||
    c.referenceMrr === undefined ||
    c.mrr < c.referenceMrr
  ) {
    errors.push(`${name} missing, inconsistent or below-reference MRR`)
  }
  if (
    c.candidateNdcgAt10 !== c.ndcgAt10 ||
    c.referenceNdcgAt10 === undefined ||
    c.ndcgAt10 < c.referenceNdcgAt10
  ) {
    errors.push(`${name} missing, inconsistent or below-reference nDCG@10`)
  }
  if (c.hnswRecallAt10 === undefined)
    errors.push(`${name} missing HNSW Recall@10`)
  if (c.idleUnnecessaryWork === undefined)
    errors.push(`${name} missing idle work counters`)
  if (!c.exactPathFixturesPassed || !c.referenceFixturesPassed)
    errors.push(`${name} missing exact path/reference checks`)
  for (const channel of [
    'text',
    'ts',
    'lexical',
    'graph',
    'vector',
    'fused',
    'reranked',
  ]) {
    if (!c.retrievalPaths?.includes(channel))
      errors.push(`${name} missing retrieval path ${channel}`)
  }

  checkLatencies(name, c, errors)
  if (
    !c.referenceLexicalLatency ||
    c.referenceLexicalLatency.samples < 1000 ||
    c.referenceLexicalLatency.p95Ms <= 0
  )
    errors.push(`${name} missing 1000 measured reference lexical queries`)
  const repetitions = c.repetitions ?? []
  const processes = new Set(repetitions.map((r) => String(r.processId)))
  if (processes.size < 3 || processes.size !== repetitions.length) {
    errors.push(`${name} requires >= 3 independent processes with unique IDs`)
  }
  for (const rep of repetitions) {
    checkLatencies(`${name} process ${rep.processId}`, rep, errors)
    if (rep.misses || rep.timeouts)
      errors.push(`${name} process ${rep.processId} has misses or timeouts`)
  }

  validatePairs(c, errors, ndcgDiffs)
}

function validatePairs(c: Corpus, errors: string[], ndcgDiffs?: number[]) {
  const name = `bench corpus ${c.corpusId}`
  const pairs = c.ndcgPairs ?? []
  if (
    !pairs.length ||
    pairs.length !== c.queryCount ||
    new Set(pairs.map((p) => p.queryId)).size !== pairs.length
  ) {
    errors.push(`${name} requires one matched nDCG pair per held-out query`)
    return
  }
  for (const [engine, ndcg, mrr, recall] of [
    ['candidate', c.candidateNdcgAt10, c.candidateMrr, c.candidateRecallAt10],
    ['reference', c.referenceNdcgAt10, c.referenceMrr, c.referenceRecallAt10],
  ] as const) {
    const rows = c.queries?.[engine]?.observations ?? []
    const byId = new Map(rows.map((r) => [r.queryId, r]))
    const matches = (key: 'ndcg' | 'rr' | 'recall', reported?: number) => {
      const measured = rows.reduce((s, row) => s + row[key], 0) / rows.length
      return reported !== undefined && Math.abs(measured - reported) < 1e-10
    }
    if (
      rows.length !== pairs.length ||
      byId.size !== pairs.length ||
      pairs.some((p) => byId.get(p.queryId)?.ndcg !== p[engine]) ||
      rows.some((r) => r.filterViolations) ||
      !matches('ndcg', ndcg) ||
      !matches('rr', mrr) ||
      !matches('recall', recall)
    ) {
      errors.push(
        `${name} ${engine} observations do not match paired query IDs or quality metrics`,
      )
      return
    }
  }
  if (!ndcgDiffs) return
  pairs.sort((a, b) =>
    a.queryId < b.queryId ? -1 : a.queryId > b.queryId ? 1 : 0,
  )
  for (const pair of pairs) ndcgDiffs.push(pair.candidate - pair.reference)
}

function validateCommonMetrics(c: BenchmarkCorpusMetrics, errors: string[]) {
  const name = `bench corpus ${c.corpusId}`
  if (c.filterViolations)
    errors.push(`${name} had ${c.filterViolations} filter violations`)
  if (c.truncated) return
  if (
    c.recallAt10 < 0.9 ||
    (c.candidateRecallAt10 !== undefined && c.candidateRecallAt10 < 0.9)
  ) {
    errors.push(`${name} Recall@10 < 0.90`)
  }
  if (c.hnswRecallAt10 !== undefined && c.hnswRecallAt10 < 0.95)
    errors.push(`${name} HNSW Recall@10 < 0.95`)
  if (c.idleUnnecessaryWork)
    errors.push(`${name} recorded unnecessary idle work`)
}

export function validateBenchmark(
  bundle: IntelligenceRunBundle,
  strict: boolean,
  errors: string[],
) {
  const raw = z.array(z.unknown()).parse(bundle.payload.corpora)
  const corpora = releaseCorpus.array().min(1).parse(raw)
  const { rankerChecksum } = z.object({ rankerChecksum: z.string().optional() }).parse(bundle.payload.workload ?? {})
  const ids = new Set(corpora.map((c) => c.corpusId))
  if (ids.size !== corpora.length) errors.push('bench duplicate corpus IDs')
  for (const [i, c] of corpora.entries()) {
    validateCommonMetrics(c, errors)
    if (c.primaryEngine !== 'rust-native-v2' && !strict && !bundle.payload.review) continue
    // Keep capped scores out of the full-corpus improvement bound. The
    // denominator and all reported scores must still match the rankings.
    if (c.truncated || !strict) {
      if (c.candidateRecallAt10 !== c.recallAt10 || c.candidateMrr !== c.mrr ||
          c.candidateNdcgAt10 !== c.ndcgAt10 || !verifyRankings(raw[i], rankerChecksum))
        errors.push(`bench corpus ${c.corpusId} has inconsistent ranked evidence`)
      validatePairs(c, errors)
    }
  }
  if (!corpora.some((c) => !c.truncated))
    errors.push('bench missing full coverage')
  const {
    measuredFailures,
    qualificationGaps,
    profile,
    nativeBuild,
    nativeBinarySha256,
  } = bundle.payload
  if (!Array.isArray(measuredFailures) || measuredFailures.length)
    errors.push('bench missing or nonempty measured failures')
  if (!strict) return
  replayBenchmarkWorkers(bundle, errors)

  if (
    profile !== 'qualification' ||
    !Array.isArray(qualificationGaps) ||
    qualificationGaps.length
  ) {
    errors.push(
      'bench requires qualification profile without qualification gaps',
    )
  }
  if (
    bundle.payload.nativeBinaryTested !== true ||
    nativeBuild !== 'release' ||
    typeof nativeBinarySha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(nativeBinarySha256)
  ) {
    errors.push('bench missing native candidate or release binary digest')
  }
  const full = corpora.filter((c) => !c.truncated)
  for (const id of [
    'synthetic-small-60',
    'openbuff-self-repo',
    'openbuff-heldout-54',
  ]) {
    if (!full.some((c) => c.corpusId === id))
      errors.push(`bench missing full ${id}`)
  }
  const polyglot = full.find(
    (c) =>
      c.corpusId === `polyglot-monorepo-${c.fileCount}` &&
      c.fileCount >= 50_000,
  )
  if (!polyglot)
    errors.push('bench missing full polyglot monorepo with >= 50000 files')
  if (
    !polyglot ||
    !corpora.some(
      (c) =>
        c.corpusId === 'polyglot-truncated-cap' &&
        c.truncated &&
        c.maxFiles &&
        c.fileCount > 0 &&
        c.fileCount === c.maxFiles &&
        c.skippedFiles &&
        c.fileCount + c.skippedFiles === polyglot.fileCount &&
        c.queryCount === polyglot.queryCount,
    )
  ) {
    errors.push(
      'bench missing deliberately truncated polyglot case with explicit maxFiles',
    )
  }
  const diffs: number[] = []
  full.sort((a, b) =>
    a.corpusId < b.corpusId ? -1 : a.corpusId > b.corpusId ? 1 : 0,
  )
  for (const c of full) validateFullCorpus(c, errors, diffs)
  if (pairedBounds(diffs).lower95 <= 0) {
    errors.push(
      'bench overall paired nDCG@10 lower 95% confidence bound must be positive',
    )
  }
}
