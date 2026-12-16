import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

import { digest } from './paired-live-corpus'
import { confirmHybrid, localModel } from './bench-local-model'
import type { resolveWorkload } from './bench'
import type { Attempt } from './bench-interactions'
import {
  BenchmarkCorpusMetricsSchema,
  computeBundleChecksum,
  IntelligenceRunBundleSchema,
  redactSensitiveText,
  summarizeLatencies,
  type IntelligenceRunBundle,
} from './schemas'

type Workload = ReturnType<typeof resolveWorkload>
type Metadata = Pick<
  IntelligenceRunBundle,
  | 'commit'
  | 'dirtyTreeDigest'
  | 'runtime'
  | 'platform'
  | 'arch'
  | 'cpus'
  | 'clockSource'
  | 'manifestPath'
>
export interface WorkerResult {
  runId: string
  pid?: number
  bundle?: IntelligenceRunBundle
  error?: string
}
const workerCount = 3

export function failureText(error: unknown) {
  return redactSensitiveText(
    error instanceof Error ? error.message : String(error),
  ).slice(0, 2000)
}

export async function collectWorkers(
  parentId: string,
  launch: (runId: string) => Promise<WorkerResult>,
) {
  const results: WorkerResult[] = []
  // Deliberately serial. Competing workers would perturb each other's p95.
  for (let i = 1; i <= workerCount; i++) {
    const runId = `${parentId}-worker-${i}`
    try {
      results.push(await launch(runId))
    } catch (error) {
      results.push({ runId, error: failureText(error) })
    }
  }
  return results
}

export async function launchWorker(
  runId: string,
  workload: Workload,
  training?: { trainingBundle: string; brokerPublicKey: string; holdout?: string },
): Promise<WorkerResult> {
  // Outside the checkout so the first result cannot change the next dirty digest.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e1-worker-'))
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        '--no-install',
        path.join(import.meta.dir, 'bench.ts'),
        '--measurement-worker',
        runId,
        '--out-dir',
        dir,
        '--profile',
        workload.profile,
        '--polyglot-files',
        String(workload.polyglotFiles),
        ...(workload.includeSelf ? [] : ['--skip-self-repo']),
        ...(training ? ['--training-bundle', training.trainingBundle, '--broker-public-key', training.brokerPublicKey] : []),
        ...(training?.holdout ? ['--holdout', training.holdout] : []),
      ],
      { stdout: 'inherit', stderr: 'inherit' },
    )
    const code = await child.exited
    const result: WorkerResult = { runId, pid: child.pid }
    if (child.pid === process.pid)
      throw new Error('Expected an independent worker process')
    if (code !== 0) result.error = `worker exit ${code}`
    try {
      result.bundle = IntelligenceRunBundleSchema.parse(
        JSON.parse(fs.readFileSync(path.join(dir, 'bench.json'), 'utf8')),
      )
    } catch (error) {
      result.error = [result.error, failureText(error)]
        .filter(Boolean)
        .join(' ')
    }
    return result
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const attempt = z
  .object({
    elapsedMs: z.number().finite().nonnegative(),
    outcome: z.enum(['hit', 'miss', 'timeout']),
  })
  .passthrough()
const queryId = z.string().trim().min(1)
const queryRun = z
  .object({
    attempts: attempt.extend({ queryId }).array(),
    observations: z.object({ queryId }).passthrough().array(),
  })
  .passthrough()
const corpusSchema = BenchmarkCorpusMetricsSchema.extend({
  queryCount: z.number().int().positive(),
  primaryEngine: z.literal('rust-native-v2'),
  maxFiles: z.number().int().positive(),
  skippedFiles: z.number().int().nonnegative(),
  missingTargets: z.number().int().nonnegative(),
  queries: z
    .object({
      sourceDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      queryDigest: z.string().regex(/^[a-f0-9]{64}$/),
      reference: queryRun,
      candidate: queryRun,
      hybrid: z
        .object({
          status: z.enum(['disabled', 'unavailable', 'available']),
          path: z.string().optional(),
          model: z.string().optional(),
          modelSha256: z.string().optional(),
          embeddedChunks: z.number().int().optional(),
          filterViolations: z.number().int(),
          attempts: attempt
            .extend({
              queryId,
              activeChannels: z.string().array().optional(),
              omittedChannels: z.string().array().optional(),
              semantic: z.string().optional(),
            })
            .array(),
          warmHybridLatency: z.unknown().optional(),
        })
        .passthrough()
        .optional(),
    })
    .passthrough(),
  interactions: z
    .object({
      edits: attempt.array(),
      attaches: attempt.array(),
    })
    .passthrough()
    .optional(),
}).passthrough()
type Corpus = z.infer<typeof corpusSchema>

const targets = {
  warmLexicalLatency: [1000, 25],
  localHybridLatency: [1000, 150],
  editToVisibleLatency: [200, 250],
  warmAttachLatency: [100, 200],
} as const
type Samples = Record<keyof typeof targets, Attempt[] | undefined>

function latency(samples: Attempt[]) {
  return summarizeLatencies(samples.map((a) => a.elapsedMs))
}

export function makeRepetition(processId: number, samples: Samples) {
  const {
    warmLexicalLatency,
    localHybridLatency,
    editToVisibleLatency,
    warmAttachLatency,
  } = samples
  if (
    !warmLexicalLatency?.length ||
    !localHybridLatency?.length ||
    !editToVisibleLatency?.length ||
    !warmAttachLatency?.length
  )
    return undefined
  const all = [
    warmLexicalLatency,
    localHybridLatency,
    editToVisibleLatency,
    warmAttachLatency,
  ].flat()
  return {
    processId,
    samples,
    warmLexicalLatency: latency(warmLexicalLatency),
    localHybridLatency: latency(localHybridLatency),
    editToVisibleLatency: latency(editToVisibleLatency),
    warmAttachLatency: latency(warmAttachLatency),
    misses: all.filter((a) => a.outcome !== 'hit').length,
    timeouts: all.filter((a) => a.outcome === 'timeout').length,
  }
}

function hybridSamples(c: Corpus, workload: Workload) {
  const { hybrid, candidate } = c.queries
  if (hybrid?.status !== 'available') return undefined
  const samples = hybrid.attempts
  if (
    !workload.localModelSha256 ||
    hybrid.modelSha256 !== workload.localModelSha256 ||
    hybrid.model !== localModel ||
    hybrid.path !== 'sdk.query_index' ||
    !hybrid.embeddedChunks ||
    hybrid.embeddedChunks < 1 ||
    hybrid.filterViolations ||
    !samples.length ||
    samples.length !== candidate.attempts.length ||
    samples.some(
      (a, i) =>
        !confirmHybrid(a) || a.queryId !== candidate.attempts[i]?.queryId,
    ) ||
    !isDeepStrictEqual(hybrid.warmHybridLatency, latency(samples))
  ) {
    throw new Error(`${c.corpusId} inconsistent SDK hybrid evidence`)
  }
  return samples
}

function cohort(c: Corpus) {
  const { candidate, reference, sourceDigest, queryDigest } = c.queries
  const ids = reference.observations.map((q) => q.queryId)
  const labels = new Set(ids)
  const order = reference.attempts.map((a) => a.queryId)
  if (
    ids.length !== c.queryCount ||
    labels.size !== ids.length ||
    !isDeepStrictEqual(
      ids,
      candidate.observations.map((q) => q.queryId),
    ) ||
    !isDeepStrictEqual(
      order,
      candidate.attempts.map((a) => a.queryId),
    ) ||
    new Set(order).size !== labels.size ||
    order.some((id) => !labels.has(id))
  ) {
    throw new Error(`${c.corpusId} inconsistent labels or query order`)
  }
  const {
    corpusId,
    fileCount,
    queryCount,
    truncated,
    maxFiles,
    skippedFiles,
    missingTargets,
  } = c
  // Repetitions vary in elapsed time. The same immutable source, labels and
  // deterministic retrieval paths must yield the same quality evidence.
  return {
    corpusId,
    fileCount,
    queryCount,
    truncated,
    maxFiles,
    skippedFiles,
    missingTargets,
    sourceDigest,
    queryDigest,
    ids,
    order,
    quality: {
      candidate: candidate.observations,
      reference: reference.observations,
      hybrid: c.queries.hybrid?.observations,
      pairs: c.ndcgPairs,
      recall: [
        c.recallAt10,
        c.candidateRecallAt10,
        c.referenceRecallAt10,
        c.hnswRecallAt10,
      ],
      mrr: [c.mrr, c.candidateMrr, c.referenceMrr],
      ndcg: [c.ndcgAt10, c.candidateNdcgAt10, c.referenceNdcgAt10],
      filters: [
        c.filterViolations,
        candidate.filterViolations,
        reference.filterViolations,
        c.queries.hybrid?.filterViolations,
      ],
      ablations: c.queries.ablations,
      exactEvidence: c.exact,
      paths: c.retrievalPaths,
      exact: c.exactPathFixturesPassed,
      references: c.referenceFixturesPassed,
    },
  }
}

export function verifyRevision(
  expected: Metadata,
  actual: Metadata | IntelligenceRunBundle,
) {
  for (const key of [
    'commit',
    'dirtyTreeDigest',
    'runtime',
    'platform',
    'arch',
    'cpus',
    'clockSource',
    'manifestPath',
  ] as const) {
    if (
      !actual[key] ||
      actual[key] === 'unknown' ||
      expected[key] !== actual[key]
    ) {
      throw new Error(`missing or mismatched ${key}`)
    }
  }
}

function verifyWorker(
  worker: WorkerResult,
  meta: Metadata,
  workload: Workload,
  binary: string,
) {
  const { bundle, pid, runId } = worker
  if (
    !bundle ||
    bundle.kind !== 'bench' ||
    bundle.runId !== runId ||
    bundle.dryRun ||
    !pid ||
    pid !== bundle.payload.processId
  ) {
    throw new Error('missing or mismatched worker identity')
  }
  const { payload } = bundle
  if (
    computeBundleChecksum(payload, bundle.commit, bundle.kind, bundle) !==
    bundle.checksum
  )
    throw new Error('invalid worker checksum')
  verifyRevision(meta, bundle)
  if (
    payload.profile !== 'qualification' ||
    !isDeepStrictEqual(payload.workload, workload)
  )
    throw new Error('mismatched worker configuration')
  if (
    payload.nativeBuild !== 'release' ||
    payload.nativeBinaryTested !== true ||
    !/^[a-f0-9]{64}$/.test(binary) ||
    payload.nativeBinarySha256 !== binary
  )
    throw new Error('missing or mismatched release binary')
  const reviewPin = 'holdoutSha256' in workload ? workload.holdoutSha256 : undefined
  if ((payload.review === undefined ? undefined : digest(payload.review)) !== reviewPin)
    throw new Error('mismatched worker holdout review')
  const corpora = corpusSchema.array().parse(payload.corpora)
  const ids = [
    'synthetic-small-60',
    'openbuff-self-repo',
    'openbuff-heldout-54',
    `polyglot-monorepo-${workload.polyglotFiles}`,
    'polyglot-truncated-cap',
  ]
  if (
    !isDeepStrictEqual(
      corpora.map((c) => c.corpusId),
      ids,
    ) ||
    corpora.some(
      (c) => c.truncated !== (c.corpusId === 'polyglot-truncated-cap'),
    )
  ) {
    throw new Error('missing or mismatched corpus set')
  }
  return {
    pid,
    corpora,
    cohort: corpora.map(cohort),
    hybrid: corpora.map((c) => hybridSamples(c, workload)),
  }
}

export function combineWorkers(
  workers: WorkerResult[],
  meta: Metadata,
  workload: Workload,
  binary: string,
) {
  const measuredFailures: string[] = []
  const gaps = new Set<string>()
  const accepted: ReturnType<typeof verifyWorker>[] = []
  const seen = new Set<number>()
  for (const worker of workers) {
    const { runId, bundle, error } = worker
    if (error) measuredFailures.push(`${runId} ${error}`)
    try {
      if (bundle) {
        const failures = z
          .string()
          .array()
          .parse(bundle.payload.measuredFailures)
        for (const message of failures)
          measuredFailures.push(`${runId} ${message}`)
        if (bundle.status === 'failed' && !failures.length)
          measuredFailures.push(`${runId} failed`)
        const reasons = z
          .string()
          .array()
          .parse(bundle.payload.qualificationGaps)
        for (const gap of reasons) gaps.add(gap)
        if (bundle.status === 'incomplete' && !reasons.length)
          gaps.add(`${runId} incomplete`)
      }
      if (error) continue
      const verified = verifyWorker(worker, meta, workload, binary)
      if (seen.has(verified.pid)) throw new Error('duplicate process ID')
      seen.add(verified.pid)
      if (
        accepted.length &&
        !isDeepStrictEqual(verified.cohort, accepted[0]!.cohort)
      )
        throw new Error(
          'mismatched corpus coverage, source, labels or retrieval quality',
        )
      accepted.push(verified)
    } catch (error) {
      measuredFailures.push(`${runId} ${failureText(error)}`)
    }
  }
  if (accepted.length !== workerCount)
    gaps.add('requires three independent matching processes')
  // Keep the first matched quality cohort intact. Repeating a label in three
  // processes does not turn it into three independent judgments.
  const corpora = (accepted[0]?.corpora ?? []).map((corpus, i) => {
    const repetitions = []
    if (!corpus.truncated) {
      for (const { pid, corpora, hybrid } of accepted) {
        const c = corpora[i]!
        const name = `${c.corpusId} process ${pid}`
        const samples = {
          warmLexicalLatency: c.queries.candidate.attempts,
          localHybridLatency: hybrid[i],
          editToVisibleLatency: c.interactions?.edits,
          warmAttachLatency: c.interactions?.attaches,
        }
        for (const key of Object.keys(targets) as Array<keyof typeof targets>) {
          const raw = samples[key]
          const [minimum, limit] = targets[key]
          if (!raw || raw.length < minimum)
            gaps.add(`${name} insufficient ${key} samples`)
          if (!raw?.length) continue
          const { p95Ms } = latency(raw)
          if (
            p95Ms <= 0 ||
            p95Ms >= limit ||
            raw.some((a) => a.outcome !== 'hit')
          )
            measuredFailures.push(
              `${name} ${key} missed target or had unsuccessful attempts`,
            )
        }
        const rep = makeRepetition(pid, samples)
        if (rep) repetitions.push(rep)
      }
    }
    return { ...corpus, repetitions }
  })
  return {
    profile: workload.profile,
    workload,
    measuredFailures,
    qualificationGaps: [...gaps],
    nativeBinaryTested: accepted.length === workerCount,
    nativeBinarySha256: binary,
    nativeBuild: 'release',
    workers,
    corpora,
  }
}
