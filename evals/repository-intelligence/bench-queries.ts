import { createHash } from 'node:crypto'

import type { LinearRankerWeights } from '../../packages/indexer/src/ranker-model'
import { queryIndex } from '../../packages/indexer/src/query'
import type { MetadataIndex } from '../../packages/indexer/src/types'
import { measureAblations } from './bench-ablations'
import type { Question } from './bench-fixtures'
import { measureAttempt, type Attempt } from './bench-interactions'
import {
  confirmHybrid,
  confirmedHybridLatency,
  LocalModelError,
  localModel,
  validateModelPin,
} from './bench-local-model'
import {
  withSdkQueries,
  type QueryResult,
  type SdkFixture,
  type SdkQueries,
  type SdkQuery,
} from './bench-sdk-queries'
import {
  computeNdcgAtK,
  createSeededRng,
  summarizeLatencies,
  type BenchmarkLatency,
} from './schemas'

export const queryDeadlineMs = 15_000

// Mirror compute_worktree_source_digest (SQLite BINARY path ordering). A
// matching file count alone would miss substitutions or changed content.
export function sourceDigest(index: MetadataIndex) {
  const hash = createHash('sha256')
  const sorted = Object.keys(index.files)
    .map((p) => Buffer.from(p))
    .sort(Buffer.compare)
  for (const bytes of sorted) {
    hash
      .update(bytes)
      .update(`=sha256:${index.files[bytes.toString()]!.hash}\n`)
  }
  return `sha256:${hash.digest('hex')}`
}

export function scoreQuestion(
  q: Question,
  paths: string[],
  files: ReadonlySet<string>,
) {
  const graded = new Map(q.relevant.map((r) => [r.path, r.relevance ?? 1]))
  const relevantCount = [...graded.values()].filter((g) => g > 0).length
  if (!relevantCount) throw new Error(`Missing positive judgments for ${q.id}`)
  const seen = new Set<string>()
  let filterViolations = 0
  // A duplicate occupies a rank, but cannot earn another relevance gain.
  const ranked = paths.slice(0, 10).map((p) => {
    if (!files.has(p) || (q.ext && !p.endsWith(`.${q.ext}`))) {
      filterViolations++
      return ''
    }
    if (seen.has(p)) return ''
    seen.add(p)
    return p
  })
  const isRelevant = (p: string) => (graded.get(p) ?? 0) > 0
  const rank = ranked.findIndex(isRelevant)
  const hits = ranked.filter(isRelevant).length
  return {
    recall: hits / relevantCount,
    rr: rank < 0 ? 0 : 1 / (rank + 1),
    ndcg: computeNdcgAtK(ranked, graded, 10),
    precision: ranked.length ? hits / ranked.length : 0,
    noise: ranked.length ? (ranked.length - hits) / ranked.length : 0,
    falseNegatives: relevantCount - hits,
    filterViolations,
  }
}

type QueryAttempt = Attempt & Omit<QueryResult, 'paths'> & { queryId: string }

function summarize(questions: Question[], files: Set<string>) {
  const scoreById = new Map<string, ReturnType<typeof scoreQuestion>>()
  const firstPaths = new Map<string, string[]>()
  const attempts: QueryAttempt[] = []
  let filterViolations = 0
  return {
    async sample(q: Question, retrieve: SdkQuery, hybrid = false) {
      let result: QueryResult = { paths: [] }
      const attempt = await measureAttempt(queryDeadlineMs, async () => {
        result = await retrieve(q)
        if (result.modelError === 'local-model-timeout')
          throw new LocalModelError(result.modelError)
        return !hybrid || confirmHybrid(result)
      })
      const { paths, ...evidence } = result
      const observed = scoreQuestion(q, paths, files)
      const score =
        attempt.outcome === 'hit' ? observed : scoreQuestion(q, [], files)
      if (attempt.outcome === 'hit' && !score.rr) attempt.outcome = 'miss'
      attempts.push({ queryId: q.id, ...attempt, ...evidence })
      filterViolations += observed.filterViolations
      // Repeat queries to measure performance, never to inflate label counts.
      if (!scoreById.has(q.id)) {
        scoreById.set(q.id, score)
        firstPaths.set(q.id, attempt.outcome === 'timeout' ? [] : paths)
      }
    },
    firstPaths,
    partial() {
      return { attempts, filterViolations }
    },
    finish() {
      const observations = questions.map((q) => ({
        queryId: q.id,
        ...scoreById.get(q.id)!,
      }))
      const sum = (field: keyof ReturnType<typeof scoreQuestion>) =>
        observations.reduce((n, score) => n + score[field], 0)
      return {
        recallAt10: sum('recall') / questions.length,
        mrr: sum('rr') / questions.length,
        ndcgAt10: sum('ndcg') / questions.length,
        precisionAt10: sum('precision') / questions.length,
        falseNegatives: sum('falseNegatives'),
        noiseRateAt10: sum('noise') / questions.length,
        filterViolations,
        observations,
        attempts,
      }
    },
  }
}

type Scores = ReturnType<ReturnType<typeof summarize>['finish']>
function latency(scores: Scores) {
  return summarizeLatencies(scores.attempts.map((a) => a.elapsedMs))
}

type HybridRun = Partial<Scores> & {
  status: 'disabled' | 'unavailable' | 'available'
  reason?: string
  model?: string
  modelSha256?: string
  path?: 'sdk.query_index'
  embeddedChunks?: number
  attempts: QueryAttempt[]
  filterViolations: number
  warmHybridLatency?: BenchmarkLatency
}

export async function measureQueries(
  index: MetadataIndex,
  questions: Question[],
  fixture: SdkFixture | undefined,
  workload: { queries: number; seed: number; localModelSha256?: string },
  ranker?: LinearRankerWeights,
) {
  if (
    !questions.length ||
    new Set(questions.map((q) => q.id)).size !== questions.length
  ) {
    throw new Error('A corpus must have distinct labeled query IDs')
  }
  const digest = sourceDigest(index)
  const files = new Set(Object.keys(index.files))
  if (!Number.isSafeInteger(workload.queries) || workload.queries < 0)
    throw new Error('Invalid query count')
  const expected = Math.max(workload.queries, questions.length)
  const pin =
    workload.localModelSha256 === undefined
      ? undefined
      : validateModelPin(workload.localModelSha256)
  const hybrid: HybridRun = {
    status: pin ? 'unavailable' : 'disabled',
    attempts: [],
    filterViolations: 0,
    ...(pin && {
      model: localModel,
      modelSha256: pin,
      reason: 'native-unavailable',
    }),
  }
  const reference = summarize(questions, files)
  const candidate = fixture ? summarize(questions, files) : undefined
  const ts: SdkQuery = async (q) => ({
    paths: queryIndex(index, q.query, {
      limit: 10,
      ...(q.ext && { fileTypes: [q.ext] }),
    }).map((r) => r.path),
  })

  let ablations: Awaited<ReturnType<typeof measureAblations>> | undefined
  async function run(sdk?: SdkQueries) {
    const probe = questions[0]!
    await ts(probe)
    if (sdk) await sdk.lexical(probe)
    let prepared: Awaited<ReturnType<SdkQueries['prepareHybrid']>> | undefined
    if (pin && sdk) {
      hybrid.path = 'sdk.query_index'
      try {
        const warm = await sdk.prepareHybrid(pin)
        hybrid.embeddedChunks = warm.embeddedChunks
        const first = await warm.query(probe)
        if (warm.model.failure) throw warm.model.failure
        if (!confirmHybrid(first))
          throw new LocalModelError('hybrid-warmup-unconfirmed')
        prepared = warm
      } catch (error) {
        if (!(error instanceof LocalModelError)) throw error
        hybrid.reason = error.message
      }
    }
    const fused = prepared && summarize(questions, files)
    const rng = createSeededRng(workload.seed)
    // Adding hybrid leaves the TS/lexical comparisons in their original order.
    const position = createSeededRng(workload.seed ^ 0x485942)
    let remaining = expected
    while (remaining > 0) {
      const order = [...questions]
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1))
        ;[order[i], order[j]] = [order[j]!, order[i]!]
      }
      for (const q of order) {
        const steps = [() => reference.sample(q, ts)]
        const nativeFirst = rng() < 0.5
        if (candidate && sdk)
          steps.splice(nativeFirst ? 0 : 1, 0, () =>
            candidate.sample(q, sdk.lexical),
          )
        if (prepared && !prepared.model.failure && fused) {
          const { query } = prepared
          steps.splice(Math.floor(position() * 3), 0, () =>
            fused.sample(q, query, true),
          )
        }
        for (const sample of steps) await sample()
        if (--remaining === 0) break
      }
    }
    if (prepared && fused) {
      Object.assign(hybrid, fused.partial())
      try {
        if (prepared.model.failure) throw prepared.model.failure
        await prepared.model.verifyInstalled()
        const warmHybridLatency = confirmedHybridLatency(
          hybrid.attempts,
          expected,
        )
        if (!warmHybridLatency)
          throw new LocalModelError('hybrid-channel-unconfirmed')
        Object.assign(hybrid, fused.finish())
        hybrid.status = 'available'
        delete hybrid.reason
        hybrid.warmHybridLatency = warmHybridLatency
      } catch (error) {
        if (!(error instanceof LocalModelError)) throw error
        hybrid.reason = error.message
      }
    }
    if (sdk && candidate) {
      ablations = await measureAblations(
        index,
        questions,
        digest,
        sdk.client,
        reference.firstPaths,
        candidate.firstPaths,
        prepared && fused && hybrid.status === 'available' && pin
          ? {
              pin,
              attempts: hybrid.attempts,
              vectors: prepared.queryVectors,
              paths: fused.firstPaths,
              embedder: prepared.model.embedder,
            }
          : undefined,
        ranker,
      )
      prepared?.queryVectors.clear()
    }
  }
  if (fixture) await withSdkQueries(index, digest, fixture, run)
  else await run()
  const lexical = candidate?.finish()
  const baseline = reference.finish()
  const channels = (key: 'activeChannels' | 'omittedChannels') =>
    [...new Set(lexical?.attempts.flatMap((a) => a[key] ?? []))].sort()
  return {
    ablations,
    sourceDigest: digest,
    queryDigest:
      ablations?.queryDigest ??
      createHash('sha256').update(JSON.stringify(questions)).digest('hex'),
    reference: { ...baseline, warmLexicalLatency: latency(baseline) },
    candidate: lexical && {
      ...lexical,
      path: 'sdk.query_index' as const,
      warmLexicalLatency: latency(lexical),
    },
    hybrid,
    activeChannels: channels('activeChannels'),
    omittedChannels: channels('omittedChannels'),
  }
}
