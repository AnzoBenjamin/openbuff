import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

import { sanitizeIndexCacheDir } from '../../packages/indexer/src/index-store'
import { validateLinearRankerWeights, type LinearRankerWeights } from '../../packages/indexer/src/ranker-model'
import type { RepositoryIntelligenceV2Client } from '../../packages/indexer/src/repository-service-client'
import type { EmbedFn } from '../../packages/indexer/src/semantic'
import { sourceModelFingerprint } from '../../packages/indexer/src/source-index'
import type { MetadataIndex } from '../../packages/indexer/src/types'
import type { Question } from './bench-fixtures'
import { localModel } from './bench-local-model'
import { computeNdcgAtK } from './schemas'

const hash = (text: string | Buffer) =>
  createHash('sha256').update(text).digest('hex')
const { ranker } = JSON.parse(
  fs.readFileSync(path.join(import.meta.dir, 'ranker-weights.json'), 'utf8'),
)
if (!validateLinearRankerWeights(ranker))
  throw new Error('Invalid evaluation ranker')
export const rankerChecksum: string = ranker.checksumSha256
const channels = [
  'text',
  'ts',
  'sdk',
  'lexical',
  'symbol',
  'graph',
  'vector',
  'hnswVector',
  'fused',
  'reranked',
] as const
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const hits = z
  .array(digest)
  .max(10)
  .refine((list) => new Set(list).size === list.length)
const method = z.enum(['hnsw', 'exhaustive'])
const diagnostic = z
  .object({
    lexical: z.string().array(),
    symbol: z.string().array(),
    graph: z.string().array(),
    fused: z.string().array(),
    reranked: z.string().array(),
    vector: z.string().array().nullable(),
    hnswVector: z.string().array().nullable(),
    exactVector: z.string().array().nullable(),
    vectorMethod: method.nullable(),
    rankerChecksum: digest,
  })
  .strict()
const rowSchema = z
  .object({
    queryId: z.string().min(1),
    queryHash: digest,
    extension: z.string().nullable(),
    grades: z
      .array(z.tuple([digest, z.number().finite().min(0).max(31)]))
      .nonempty(),
    text: hits,
    ts: hits,
    sdk: hits,
    lexical: hits,
    symbol: hits,
    graph: hits,
    vector: hits.nullable(),
    hnswVector: hits.nullable(),
    exactVector: hits.nullable(),
    vectorMethod: method.nullable(),
    fused: hits,
    reranked: hits,
  })
  .strict()
export type AblationRow = z.infer<typeof rowSchema>

// Hash paths only after checking membership and filters in the private fixture.
// The replay needs equality and order, never file contents or coordinates.
function score(row: AblationRow, ranked: string[]) {
  const labels = new Map(row.grades)
  const count = row.grades.filter(([, grade]) => grade > 0).length
  if (!count || labels.size !== row.grades.length)
    throw new Error('Invalid graded targets')
  const relevant = (id: string) => (labels.get(id) ?? 0) > 0
  const first = ranked.findIndex(relevant)
  return {
    recall: ranked.filter(relevant).length / count,
    rr: first < 0 ? 0 : 1 / (first + 1),
    ndcg: computeNdcgAtK(ranked, labels, 10),
  }
}

export function summarizeAblations(
  rows: AblationRow[],
  sourceDigest: string,
  modelSha256: string | null,
  appliedRankerChecksum = rankerChecksum,
) {
  const retrievalPaths = channels.filter((channel) =>
    rows.every((r) => r[channel] !== null),
  )
  const scores = Object.fromEntries(
    retrievalPaths.map((channel) => {
      const samples = rows.map((r) => score(r, r[channel]!))
      const mean = (key: 'recall' | 'rr' | 'ndcg') =>
        samples.reduce((sum, s) => sum + s[key], 0) / samples.length
      return [
        channel,
        {
          recallAt10: mean('recall'),
          mrr: mean('rr'),
          ndcgAt10: mean('ndcg'),
          empty: rows.filter((r) => !r[channel]!.length).length,
        },
      ]
    }),
  )
  // A diagnostic traversal always uses the graph, including when the SDK
  // served an exhaustive fallback. Keep empty graph responses in the denominator.
  const ann = rows.filter(
    (row) => row.hnswVector !== null && row.exactVector?.length === 10,
  )
  const overlap = ann.map(
    (row) =>
      row.exactVector!.filter((id) => row.hnswVector!.includes(id)).length,
  )
  return {
    sourceDigest,
    modelSha256,
    rankerChecksum: appliedRankerChecksum,
    rows,
    retrievalPaths,
    scores,
    queryDigest: hash(
      JSON.stringify(
        rows.map((r) => [r.queryId, r.queryHash, r.extension, r.grades]),
      ),
    ),
    hnswSamples: ann.length,
    sdkHnswSamples: rows.filter((r) => r.vectorMethod === 'hnsw').length,
    exhaustiveSamples: rows.filter((r) => r.vectorMethod === 'exhaustive')
      .length,
    ...(ann.length === rows.length &&
      ann.length > 0 && {
        hnswRecallAt10:
          overlap.reduce((sum, r) => sum + r, 0) / (10 * ann.length),
      }),
  }
}

const observations = z.object({
  observations: z.array(
    z.object({
      queryId: z.string(),
      recall: z.number(),
      rr: z.number(),
      ndcg: z.number(),
    }),
  ),
})
const recordedRankings = z.object({
  queryCount: z.number().int().positive(),
  retrievalPaths: z.string().array(),
  queries: z.object({
    sourceDigest: z.string(),
    queryDigest: digest,
    ablations: z.object({ rows: rowSchema.array() }).passthrough(),
    candidate: observations,
    reference: observations,
  }),
})
const recorded = recordedRankings.extend({
  hnswRecallAt10: z.number(),
  queries: recordedRankings.shape.queries.extend({
    hybrid: observations.extend({
      attempts: z.array(
        z.object({ queryId: z.string(), vectorMethod: method }),
      ),
    }),
  }),
})

// Capped and development runs can legitimately lack vectors. Their recorded
// SDK and TS rankings still have to reproduce every graded observation.
export function verifyRankings(corpus: unknown, expectedRanker = rankerChecksum): boolean {
  const parsed = recordedRankings.safeParse(corpus)
  if (!parsed.success) return false
  const { queryCount, queries, retrievalPaths } = parsed.data
  const { rows, modelSha256 } = queries.ablations
  if (rows.length !== queryCount || new Set(rows.map(r => r.queryId)).size !== queryCount) return false
  try {
    const pin = digest.nullable().parse(modelSha256)
    const replay = summarizeAblations(rows, queries.sourceDigest, pin, expectedRanker)
    return replay.queryDigest === queries.queryDigest &&
      isDeepStrictEqual(retrievalPaths, replay.retrievalPaths) &&
      isDeepStrictEqual(queries.ablations, replay) &&
      [queries.candidate, queries.reference].every((run, i) =>
        isDeepStrictEqual(run.observations, rows.map(row => ({
          queryId: row.queryId,
          ...score(row, i === 0 ? row.sdk : row.ts),
        }))),
      )
  } catch {
    return false
  }
}

export function verifyAblations(corpus: unknown, pin: string, expectedRanker = rankerChecksum): boolean {
  const parsed = recorded.safeParse(corpus)
  if (!parsed.success || !verifyRankings(corpus, expectedRanker)) return false
  const { queries, queryCount, hnswRecallAt10 } = parsed.data
  const { rows } = queries.ablations
  const methods = new Map(rows.map((r) => [r.queryId, r.vectorMethod]))
  const attempts = queries.hybrid.attempts
  if (
    rows.length !== queryCount ||
    methods.size !== queryCount ||
    new Set(attempts.map((a) => a.queryId)).size !== queryCount ||
    attempts.some((a) => methods.get(a.queryId) !== a.vectorMethod)
  )
    return false
  try {
    for (const [i, row] of rows.entries()) {
      if (
        !row.vectorMethod ||
        !row.vector?.length ||
        row.exactVector?.length !== 10 ||
        row.hnswVector === null ||
        (row.vectorMethod === 'exhaustive' &&
          !isDeepStrictEqual(row.vector, row.exactVector))
      )
        return false
      if (!isDeepStrictEqual(queries.hybrid.observations[i], {
        queryId: row.queryId,
        ...score(row, row.fused),
      })) return false
    }
    return queries.hybrid.observations.length === queryCount &&
      queries.ablations.modelSha256 === pin &&
      queries.ablations.hnswSamples === queryCount &&
      queries.ablations.hnswRecallAt10 === hnswRecallAt10
  } catch {
    return false
  }
}

// Plain case-insensitive literal search. Read each eligible source once, in
// deterministic path order. This is quality-only work outside the SDK timers.
function literalSearch(index: MetadataIndex, questions: Question[]) {
  const probes = questions.map((q) => ({
    q,
    needle: q.query.toLowerCase(),
    paths: [] as string[],
  }))
  for (const relative of Object.keys(index.files).sort()) {
    const file = path.join(index.projectRoot, relative)
    if (
      fs.realpathSync(file) !== file ||
      !file.startsWith(index.projectRoot + path.sep)
    )
      throw new Error('Unexpected text fixture path')
    const bytes = fs.readFileSync(file)
    if (hash(bytes) !== index.files[relative]!.hash)
      throw new Error('Text source cohort mismatch')
    const text = bytes.toString('utf8').toLowerCase()
    for (const { q, paths, needle } of probes) {
      if (
        paths.length < 10 &&
        (!q.ext || relative.endsWith(`.${q.ext}`)) &&
        text.includes(needle)
      )
        paths.push(relative)
    }
  }
  return probes
}

export async function measureAblations(
  index: MetadataIndex,
  questions: Question[],
  sourceDigest: string,
  client: RepositoryIntelligenceV2Client,
  reference: Map<string, string[]>,
  candidate: Map<string, string[]>,
  hybrid?: {
    pin: string
    vectors: Map<string, number[]>
    paths: Map<string, string[]>
    embedder: EmbedFn
    attempts: readonly {
      queryId: string
      vectorMethod?: 'hnsw' | 'exhaustive'
    }[]
  },
  model: LinearRankerWeights = ranker,
) {
  const rows: AblationRow[] = []
  const cache = sanitizeIndexCacheDir()
  let generation: unknown
  for (const { q, paths } of literalSearch(index, questions)) {
    const queryVector = hybrid?.vectors.get(q.query)
    if (hybrid && !queryVector)
      throw new Error('Missing timed SDK query vector')
    const raw = await client.query({
      mode: 'explain',
      rankDiagnostics: true,
      linearRanker: model,
      query: q.query,
      limit: 10,
      exclude: [cache, `${cache}/`],
      ...(q.ext && { fileTypes: [q.ext] }),
      ...(hybrid && {
        queryVector,
        modelFingerprint: sourceModelFingerprint(localModel, hybrid.embedder),
      }),
    })
    generation ??= raw.generation
    if (
      raw.state !== 'completed' ||
      raw.mode !== 'explain' ||
      raw.sourceDigest !== sourceDigest ||
      raw.livePathOmitted !== false ||
      raw.uncertainty !== Boolean(index.coverage?.truncated) ||
      !Number.isSafeInteger(generation) ||
      raw.generation !== generation ||
      raw.cursor !== raw.overlayRevision ||
      !isDeepStrictEqual(raw.unresolvedGaps, [])
    )
      throw new Error('Unverified ablation snapshot')
    const diag = diagnostic.parse(raw.rankDiagnostics)
    const fixed = hybrid ? hybrid.paths : candidate
    if (
      diag.rankerChecksum !== model.checksumSha256 ||
      !isDeepStrictEqual(diag.fused, fixed.get(q.id)) ||
      Boolean(hybrid) !== Boolean(diag.vectorMethod) ||
      Boolean(hybrid) !== (diag.hnswVector !== null) ||
      Boolean(hybrid) !== Boolean(diag.vector?.length) ||
      Boolean(hybrid) !== Boolean(diag.exactVector?.length) ||
      (diag.vectorMethod === 'exhaustive' &&
        !isDeepStrictEqual(diag.vector, diag.exactVector))
    )
      throw new Error('Inconsistent diagnostic ranking or vector method')
    const ids = (list: string[]) =>
      list.map((p) => {
        if (
          !Object.hasOwn(index.files, p) ||
          (q.ext && !p.endsWith(`.${q.ext}`))
        )
          throw new Error('Ablation filter violation')
        return hash(p)
      })
    rows.push(
      rowSchema.parse({
        queryId: q.id,
        queryHash: hash(q.query),
        extension: q.ext ?? null,
        grades: q.relevant.map((r) => [hash(r.path), r.relevance ?? 1]),
        text: ids(paths),
        ts: ids(reference.get(q.id)!),
        sdk: ids(candidate.get(q.id)!),
        lexical: ids(diag.lexical),
        symbol: ids(diag.symbol),
        graph: ids(diag.graph),
        vector: diag.vector && ids(diag.vector),
        hnswVector: diag.hnswVector && ids(diag.hnswVector),
        exactVector: diag.exactVector && ids(diag.exactVector),
        vectorMethod: diag.vectorMethod,
        fused: ids(diag.fused),
        reranked: ids(diag.reranked),
      }),
    )
  }
  const methods = new Map(rows.map((r) => [r.queryId, r.vectorMethod]))
  if (
    hybrid?.attempts.some(
      (a) => !a.vectorMethod || methods.get(a.queryId) !== a.vectorMethod,
    )
  )
    throw new Error('Timed SDK vector method differs from diagnostic traversal')
  return summarizeAblations(rows, sourceDigest, hybrid?.pin ?? null, model.checksumSha256)
}
