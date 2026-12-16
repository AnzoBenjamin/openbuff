import fs from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

import type { Policy } from './paired-live-arms'
import { hashSchema } from './paired-live-corpus'
import {
  computeBundleChecksum,
  containsUnredactedSecret,
  IntelligenceRunBundleSchema,
  type IntelligenceRunBundle,
} from './schemas'
import { computeTrainingResult } from './train'
import { verifyDevelopment, type Revision } from './train-development'

// Replay from the signed observations, never from the weights or promotion
// decisions supplied by the result file. Seeded training is development-only.
export function replayTraining(bundle: IntelligenceRunBundle, pem?: string) {
  const { payload } = bundle
  if (
    bundle.kind !== 'train' || bundle.status !== 'passed' || bundle.dryRun ||
    bundle.clockSource !== 'monotonic-performance-now' ||
    bundle.manifestPath !== 'evals/repository-intelligence/manifest.json' ||
    computeBundleChecksum(payload, bundle.commit, 'train', bundle) !== bundle.checksum
  ) throw new Error('Invalid training envelope')
  const development = payload.development === undefined ? undefined
    : verifyDevelopment(payload.development, pem ?? '', bundle)
  const replay = computeTrainingResult(payload.exportedTrackedArtifacts === true, development)
  if (!replay.passed || !isDeepStrictEqual(payload, replay.payload))
    throw new Error('Training replay failed')
  if (!development || !('policies' in replay.payload)) return undefined
  const { rows, nativeSha256, workerSha256 } = development.body
  return {
    checksum: bundle.checksum,
    nativeSha256,
    workerSha256,
    ranker: replay.payload.trainedModel,
    policies: replay.payload.policies,
    repositories: new Set(rows.map(r => r.repoId.toLowerCase())),
    sources: new Set(rows.map(r => r.sourceSha256)),
    queries: new Set(rows.map(r => r.querySha256)),
  }
}

export type MeasuredTraining = NonNullable<ReturnType<typeof replayTraining>>

export function loadTraining(file: string, pem: string, revision: Revision, nativeSha256: string) {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error()
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const bundle = IntelligenceRunBundleSchema.parse(raw)
    if (!isDeepStrictEqual(raw, bundle) || containsUnredactedSecret(raw) ||
        bundle.commit !== revision.commit || bundle.dirtyTreeDigest !== revision.dirtyTreeDigest)
      throw new Error()
    const training = replayTraining(bundle, pem)
    if (!training || training.nativeSha256 !== nativeSha256) throw new Error()
    return training
  } catch {
    // Input paths, validation details and signed bodies can contain private data.
    throw new Error('Expected verified measured training for this revision and native binary')
  }
}

export function trainingPins(training: MeasuredTraining) {
  return {
    trainingChecksum: training.checksum,
    rankerChecksum: training.ranker.checksumSha256,
  }
}

interface TrialBasis {
  nativeSha256: string
  workerSha256: string
  trainingChecksum?: string
  rankerChecksum?: string
  fixtures: readonly { repoId: string; sourceSha256: string; promptSha256: string }[]
}

export function verifyTrialTraining(training: MeasuredTraining, plan: TrialBasis, policies: readonly Policy[]) {
  if (training.nativeSha256 !== plan.nativeSha256 || training.workerSha256 !== plan.workerSha256 ||
      training.checksum !== plan.trainingChecksum || training.ranker.checksumSha256 !== plan.rankerChecksum ||
      !isDeepStrictEqual(policies, training.policies))
    throw new Error('Mismatched trial training, build or policy')
  for (const f of plan.fixtures) {
    if (training.repositories.has(f.repoId.toLowerCase()) || training.sources.has(f.sourceSha256) ||
        training.queries.has(f.promptSha256)) throw new Error('Trial overlaps development data')
  }
}

const benchmarkBasis = z.object({
  nativeBinarySha256: hashSchema,
  workload: z.object({ trainingChecksum: hashSchema, rankerChecksum: hashSchema }),
  corpora: z.array(z.object({
    corpusId: z.string().min(1),
    queries: z.object({
      sourceDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      ablations: z.object({
        rankerChecksum: hashSchema,
        rows: z.array(z.object({ queryHash: hashSchema })).min(1),
      }),
    }),
  })).min(1),
})

export function verifyBenchmarkTraining(training: MeasuredTraining, payload: unknown) {
  const { workload, corpora, nativeBinarySha256 } = benchmarkBasis.parse(payload)
  if (training.nativeSha256 !== nativeBinarySha256 || !isDeepStrictEqual(workload, trainingPins(training)))
    throw new Error('Mismatched benchmark training or native binary')
  for (const { corpusId, queries } of corpora) {
    if (queries.ablations.rankerChecksum !== training.ranker.checksumSha256)
      throw new Error('Benchmark used a different ranker')
    if (training.repositories.has(corpusId.toLowerCase()) || training.sources.has(queries.sourceDigest.slice(7)) ||
        queries.ablations.rows.some(row => training.queries.has(row.queryHash)))
      throw new Error('Benchmark overlaps development data')
  }
}
