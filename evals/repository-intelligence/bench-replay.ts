import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

import { verifyAblations } from './bench-ablations'
import { attachSnapshot, matchesAttach, verifyExact } from './bench-exact'
import { combineWorkers } from './bench-repetitions'
import { validateModelPin } from './bench-local-model'
import {
  IntelligenceRunBundleSchema,
  summarizeLatencies,
  type IntelligenceRunBundle,
} from './schemas'

// Read the recorded settings without looking at the verifier's environment.
const qualification = z
  .object({
    profile: z.literal('qualification'),
    includeSelf: z.literal(true),
    polyglotFiles: z.number().int().min(50_000),
    queries: z.number().int().min(1000),
    edits: z.number().int().min(200),
    attaches: z.number().int().min(100),
    idleMs: z.number().int().min(1_800_000),
    seed: z.literal(20261213),
    interactionDeadlineMs: z.literal(2000),
    queryDeadlineMs: z.literal(15000),
    localModelSha256: z.string(),
    trainingChecksum: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    rankerChecksum: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    holdoutSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })
  .strict()
  .refine((w) => Boolean(w.trainingChecksum) === Boolean(w.rankerChecksum))

const worker = z
  .object({
    runId: z.string(),
    pid: z.number().int().positive(),
    bundle: IntelligenceRunBundleSchema,
  })
  .strict()

const zero = z.literal(0)
const count = z.number().int().positive()
const idleEvidence = z.object({
  snapshot: attachSnapshot,
  ticks: count,
  elapsedMs: z.number().finite(),
  maxGapMs: z.number().positive().lt(60_000),
  statusReads: count,
  logWrites: count,
  actorStarts: count,
  usefulContexts: count,
  healthy: z.literal(true),
  noOp: z.literal(true),
  work: zero,
  deltas: z
    .object({
      walks: zero,
      fullGraphHydrations: zero,
      vectorRequests: zero,
      hashes: zero,
      parses: zero,
      publications: zero,
      timerSweeps: zero,
      journalEvents: zero,
    })
    .strict(),
})

const timedQuery = z.object({
  outcome: z.enum(['hit', 'miss']),
  elapsedMs: z.number().positive().finite(),
})
const series = z.object({
  queries: z.object({
    sourceDigest: z.string(),
    candidate: z.object({
      path: z.literal('sdk.query_index'),
      attempts: timedQuery
        .extend({
          activeChannels: z.string().array(),
          omittedChannels: z.string().array(),
        })
        .array(),
    }),
    reference: z.object({ attempts: timedQuery.array() }),
    hybrid: z.object({ status: z.literal('available') }),
  }),
  interactions: z.object({
    idle: idleEvidence,
    attaches: timedQuery.passthrough().array(),
  }),
  idleUnnecessaryWork: zero,
  referenceLexicalLatency: z.unknown(),
})

/** Rebuild every repetition from the worker envelopes, including the raw SDK
 * samples. A parent checksum alone cannot establish consistency between them. */
export function replayBenchmarkWorkers(
  bundle: IntelligenceRunBundle,
  errors: string[],
) {
  const { payload } = bundle
  const workers = worker.array().length(3).safeParse(payload.workers)
  const workload = qualification.safeParse(payload.workload)
  if (
    !workers.success ||
    !workload.success ||
    typeof payload.nativeBinarySha256 !== 'string' ||
    !isDeepStrictEqual(workers.data, payload.workers) ||
    workers.data.some((w, i) => w.runId !== `${bundle.runId}-worker-${i + 1}`)
  ) {
    errors.push(
      'bench requires three complete worker reports and a pinned qualification workload',
    )
    return
  }
  try {
    const config = workload.data
    validateModelPin(config.localModelSha256)
    const replay = combineWorkers(
      workers.data,
      bundle,
      config,
      payload.nativeBinarySha256,
    )
    if (
      replay.measuredFailures.length ||
      replay.qualificationGaps.length ||
      !isDeepStrictEqual(replay.corpora, payload.corpora)
    ) {
      errors.push('bench worker checksums, samples or aggregate failed replay')
      return
    }
    const targets = new Map<string, { pathHash: string; indexedHash: string }>()
    for (const { bundle: report, pid } of workers.data) {
      const rows = z
        .array(
          z
            .object({ corpusId: z.string(), truncated: z.boolean() })
            .passthrough(),
        )
        .parse(report.payload.corpora)
      for (const [i, row] of rows.entries()) {
        if (row.truncated) continue
        const result = series.safeParse(row)
        const name = `bench worker ${pid} ${row.corpusId}`
        if (!result.success) {
          errors.push(`${name} missing or invalid SDK series, idle counters or warm attach evidence`)
          continue
        }
        const {
          interactions: { idle, attaches },
          queries,
          referenceLexicalLatency,
        } = result.data
        // Generations and cursors belong to one service. All workers must
        // discover the same file version on the common corpus, however.
        const { pathHash, indexedHash } = idle.snapshot
        const target = targets.get(row.corpusId)
        if (!target) targets.set(row.corpusId, { pathHash, indexedHash })
        if (
          (target && (pathHash !== target.pathHash || indexedHash !== target.indexedHash)) ||
          attaches.length !== config.attaches ||
          attaches.some((sample) =>
            sample.outcome !== 'hit' ||
            sample.elapsedMs >= config.interactionDeadlineMs ||
            !matchesAttach(idle.snapshot, sample, queries.sourceDigest),
          )
        ) {
          errors.push(`${name} stale or inconsistent warm attach evidence`)
        }
        if (!verifyAblations(row, config.localModelSha256, config.rankerChecksum))
          errors.push(
            `${name} missing or inconsistent ablation rankings or vector recall`,
          )
        if (!verifyExact(row.exact, queries.sourceDigest, row.corpusId))
          errors.push(`${name} invalid path/reference evidence`)
        if (
          idle.elapsedMs < config.idleMs ||
          (idle.ticks - 1) * idle.maxGapMs < config.idleMs ||
          [
            idle.statusReads,
            idle.actorStarts,
            idle.usefulContexts,
            idle.logWrites,
          ].some((n) => n !== idle.ticks)
        ) {
          errors.push(`${name} incomplete idle interval or traffic`)
        }
        if (
          queries.candidate.attempts.some(
            (s) =>
              !s.activeChannels.includes('lexical') ||
              s.activeChannels.includes('vector'),
          ) ||
          queries.reference.attempts.length < config.queries ||
          !isDeepStrictEqual(
            referenceLexicalLatency,
            summarizeLatencies(
              queries.reference.attempts.map((a) => a.elapsedMs),
            ),
          )
        ) {
          errors.push(`${name} inconsistent reference or SDK measurements`)
        }
        const rep = replay.corpora[i]?.repetitions.find(
          (r) => r.processId === pid,
        )
        if (
          !rep ||
          rep.editToVisibleLatency.samples < config.edits ||
          rep.warmAttachLatency.samples < config.attaches ||
          !(
            [
              'warmLexicalLatency',
              'localHybridLatency',
              'warmAttachLatency',
              'editToVisibleLatency',
            ] as const
          ).every((key) => isDeepStrictEqual(rep[key], row[key]))
        ) {
          errors.push(`${name} inconsistent timing summary`)
        }
      }
    }
  } catch {
    errors.push('bench worker data failed verification')
  }
}
