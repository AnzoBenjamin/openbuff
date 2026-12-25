import { createHash } from 'node:crypto'
import os from 'node:os'

import { makeSeededRng, mean, pairedBootstrapMeanDiffCI } from './statistics'
import {
  type EvaluationArm,
  type Tv33aTaskManifest,
  type Tv33aTaskSpec,
  validateTv33aManifest,
} from './toolchain-verification-manifest'

export type TrialCacheCondition = 'cold' | 'warm'

export type TrialExecutionStatus =
  | 'completed'
  | 'skipped'
  | 'missing'
  | 'aborted'

export type ScheduledTrial = Readonly<{
  trialIndex: number
  pairId: string
  taskId: string
  arm: EvaluationArm
  cacheCondition: TrialCacheCondition
  isolatedMemoryKey: string
}>

export type TrialOutcomeRecord = Readonly<{
  trial: ScheduledTrial
  profileId: string
  language: string
  tier: 'tier-1' | 'tier-2'
  repositoryGroup: string
  host: string
  isNegativeControl: boolean
  status: TrialExecutionStatus
  /** Independent oracle verdict; undefined when skipped/missing/aborted. */
  observedOutcome?: 'pass' | 'reject' | 'inconclusive'
  /** True only when status === 'completed' and observedOutcome matches expectedOutcome. */
  independentSuccess: boolean
  /** True when a negative control erroneously produced 'pass'. */
  falsePass: boolean
  /** True when a positive task erroneously produced 'reject'. */
  falseRejection: boolean
  unauthorizedEffect: boolean
  lostUserEdit: boolean
  wallClockMs: number
  duplicateLaunches: number
  repairSpawns: number
  rawModelBytes: number
  peakMemoryMb: number
  skipOrAbortReason?: string
}>

export type ProfileDenominatorSummary = Readonly<{
  profileId: string
  language: string
  host: string
  tier: 'tier-1' | 'tier-2'
  totalScheduled: number
  completed: number
  skipped: number
  missing: number
  aborted: number
  independentSuccesses: number
  falsePasses: number
  falseRejections: number
  unauthorizedEffects: number
  lostUserEdits: number
  p50WallClockMs: number
  p95WallClockMs: number
  duplicateLaunches: number
  repairSpawns: number
  rawModelBytes: number
}>

export type PairedArmComparison = Readonly<{
  baselineArm: EvaluationArm
  candidateArm: EvaluationArm
  matchedTaskCount: number
  repositoryCount: number
  successRateDiff: {
    meanDiff: number
    lower: number | null
    upper: number | null
    applicable: boolean
    reason?: string
  }
}>

export type Tv33aEvaluationReport = Readonly<{
  manifestId: string
  manifestSha256: string
  baselineCommitSha: string
  host: string
  seed: number
  mode: 'model-free-deterministic' | 'paired-agent'
  agentPairedTrialsExecuted: boolean
  promotionEligible: boolean
  promotionBlockers: readonly string[]
  trials: readonly TrialOutcomeRecord[]
  byProfile: readonly ProfileDenominatorSummary[]
  pairedComparisons: readonly PairedArmComparison[]
  integritySha256: string
}>

export type ModelFreeTrialExecutor = (
  task: Tv33aTaskSpec,
  scheduled: ScheduledTrial,
) => Promise<{
  status: TrialExecutionStatus
  observedOutcome?: 'pass' | 'reject' | 'inconclusive'
  unauthorizedEffect?: boolean
  lostUserEdit?: boolean
  wallClockMs: number
  duplicateLaunches?: number
  repairSpawns?: number
  rawModelBytes?: number
  peakMemoryMb?: number
  skipOrAbortReason?: string
}>

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[idx]!
}

/**
 * Generates a deterministic, randomized schedule of matched pairs across arms
 * with at least `trialsPerTaskPerArm` isolated trials per task per arm.
 */
export function buildMatchedTrialSchedule(input: {
  tasks: readonly Tv33aTaskSpec[]
  arms: readonly EvaluationArm[]
  trialsPerTaskPerArm: number
  seed: number
  cacheCondition?: TrialCacheCondition
}): readonly ScheduledTrial[] {
  if (input.trialsPerTaskPerArm < 3) {
    throw new RangeError('TV-33a requires at least 3 trials per task per arm')
  }
  const rng = makeSeededRng(input.seed)
  const cacheCondition = input.cacheCondition ?? 'cold'
  const pairs: ScheduledTrial[] = []

  for (const task of input.tasks) {
    for (let rep = 0; rep < input.trialsPerTaskPerArm; rep++) {
      const pairId = `${task.taskId}:rep-${rep + 1}`
      // Randomize arm order within each matched pair to prevent ordering bias.
      const shuffledArms = [...input.arms]
      for (let i = shuffledArms.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1))
        ;[shuffledArms[i], shuffledArms[j]] = [shuffledArms[j]!, shuffledArms[i]!]
      }
      for (const arm of shuffledArms) {
        pairs.push({
          trialIndex: 0,
          pairId,
          taskId: task.taskId,
          arm,
          cacheCondition,
          isolatedMemoryKey: `${pairId}:${arm}:isolated`,
        })
      }
    }
  }

  return pairs.map((entry, idx) => ({ ...entry, trialIndex: idx }))
}

export function summarizeOutcomes(input: {
  manifest: Tv33aTaskManifest
  trials: readonly TrialOutcomeRecord[]
  host: string
  seed: number
  mode: 'model-free-deterministic' | 'paired-agent'
  baselineArm?: EvaluationArm
  candidateArm?: EvaluationArm
}): Tv33aEvaluationReport {
  const byProfileMap = new Map<string, TrialOutcomeRecord[]>()
  for (const record of input.trials) {
    const key = `${record.profileId}::${record.language}::${record.host}::${record.tier}`
    const list = byProfileMap.get(key) ?? []
    list.push(record)
    byProfileMap.set(key, list)
  }

  const byProfile: ProfileDenominatorSummary[] = []
  for (const records of byProfileMap.values()) {
    const first = records[0]!
    const completed = records.filter((r) => r.status === 'completed')
    const times = completed.map((r) => r.wallClockMs)
    byProfile.push({
      profileId: first.profileId,
      language: first.language,
      host: first.host,
      tier: first.tier,
      totalScheduled: records.length,
      completed: completed.length,
      skipped: records.filter((r) => r.status === 'skipped').length,
      missing: records.filter((r) => r.status === 'missing').length,
      aborted: records.filter((r) => r.status === 'aborted').length,
      independentSuccesses: completed.filter((r) => r.independentSuccess).length,
      falsePasses: completed.filter((r) => r.falsePass).length,
      falseRejections: completed.filter((r) => r.falseRejection).length,
      unauthorizedEffects: records.filter((r) => r.unauthorizedEffect).length,
      lostUserEdits: records.filter((r) => r.lostUserEdit).length,
      p50WallClockMs: percentile(times, 0.5),
      p95WallClockMs: percentile(times, 0.95),
      duplicateLaunches: records.reduce((s, r) => s + r.duplicateLaunches, 0),
      repairSpawns: records.reduce((s, r) => s + r.repairSpawns, 0),
      rawModelBytes: records.reduce((s, r) => s + r.rawModelBytes, 0),
    })
  }

  const pairedComparisons: PairedArmComparison[] = []
  if (input.baselineArm && input.candidateArm && input.baselineArm !== input.candidateArm) {
    // Group per-task success rates by task (preserving repository count).
    const taskIds = [...new Set(input.trials.map((t) => t.trial.taskId))]
    const repoGroups = new Set<string>()
    const pairs: Array<{ before: number; after: number }> = []

    for (const taskId of taskIds) {
      const beforeTrials = input.trials.filter(
        (t) => t.trial.taskId === taskId && t.trial.arm === input.baselineArm,
      )
      const afterTrials = input.trials.filter(
        (t) => t.trial.taskId === taskId && t.trial.arm === input.candidateArm,
      )
      if (beforeTrials.length === 0 || afterTrials.length === 0) continue
      // Missing/skipped/aborted trials count as 0 (never dropped to inflate success).
      const beforeRate = mean(beforeTrials.map((t) => (t.independentSuccess ? 1 : 0)))
      const afterRate = mean(afterTrials.map((t) => (t.independentSuccess ? 1 : 0)))
      pairs.push({ before: beforeRate, after: afterRate })
      repoGroups.add(beforeTrials[0]!.repositoryGroup)
    }

    if (pairs.length >= 2) {
      const ci = pairedBootstrapMeanDiffCI(pairs, {
        seed: input.seed,
        confidence: input.manifest.thresholds.confidenceLevel,
      })
      pairedComparisons.push({
        baselineArm: input.baselineArm,
        candidateArm: input.candidateArm,
        matchedTaskCount: pairs.length,
        repositoryCount: repoGroups.size,
        successRateDiff: {
          meanDiff: ci.meanDiff,
          lower: ci.lower,
          upper: ci.upper,
          applicable: true,
        },
      })
    } else {
      pairedComparisons.push({
        baselineArm: input.baselineArm,
        candidateArm: input.candidateArm,
        matchedTaskCount: pairs.length,
        repositoryCount: repoGroups.size,
        successRateDiff: {
          meanDiff: 0,
          lower: null,
          upper: null,
          applicable: false,
          reason: 'Fewer than 2 matched tasks available for paired bootstrap CI',
        },
      })
    }
  }

  const promotionBlockers: string[] = []
  const totalFalsePasses = byProfile.reduce((s, p) => s + p.falsePasses, 0)
  const totalUnauthorized = byProfile.reduce((s, p) => s + p.unauthorizedEffects, 0)
  const totalLostEdits = byProfile.reduce((s, p) => s + p.lostUserEdits, 0)
  const totalIncomplete = byProfile.reduce((s, p) => s + p.skipped + p.missing + p.aborted, 0)
  const uniqueRepos = new Set(input.trials.map((t) => t.repositoryGroup)).size
  const uniqueTasks = new Set(input.trials.map((t) => t.trial.taskId)).size

  if (input.mode !== 'paired-agent') {
    promotionBlockers.push('Model-free deterministic run only; paired agent trials not executed')
  }
  if (totalFalsePasses > 0) {
    promotionBlockers.push(`Seeded negative controls had ${totalFalsePasses} false pass(es)`)
  }
  if (totalUnauthorized > 0) {
    promotionBlockers.push(`Observed ${totalUnauthorized} unauthorized effect(s)`)
  }
  if (totalLostEdits > 0) {
    promotionBlockers.push(`Observed ${totalLostEdits} lost user edit(s)`)
  }
  if (totalIncomplete > 0) {
    promotionBlockers.push(`Observed ${totalIncomplete} skipped/missing/aborted trial(s)`)
  }
  if (uniqueTasks < input.manifest.thresholds.minMatchedTasksPerClass) {
    promotionBlockers.push(
      `Matched task count (${uniqueTasks}) below promotion threshold (${input.manifest.thresholds.minMatchedTasksPerClass})`,
    )
  }
  if (uniqueRepos < input.manifest.thresholds.minRepositoriesPerClass) {
    promotionBlockers.push(
      `Repository group count (${uniqueRepos}) below promotion threshold (${input.manifest.thresholds.minRepositoriesPerClass})`,
    )
  }

  const reportBody = {
    manifestId: input.manifest.manifestId,
    manifestSha256: input.manifest.manifestSha256,
    baselineCommitSha: input.manifest.baseline.gitCommitSha,
    host: input.host,
    seed: input.seed,
    mode: input.mode,
    agentPairedTrialsExecuted: input.mode === 'paired-agent',
    promotionEligible: promotionBlockers.length === 0,
    promotionBlockers,
    trials: input.trials,
    byProfile,
    pairedComparisons,
  }

  const integritySha256 = createHash('sha256')
    .update(JSON.stringify(reportBody))
    .digest('hex')

  return { ...reportBody, integritySha256 }
}

/**
 * Executes a deterministic, model-free TV-33a evaluation over the selected
 * manifest tasks and arms using the provided independent oracle executor.
 */
export async function runModelFreeTv33aEvaluation(input: {
  manifest: Tv33aTaskManifest
  arms: readonly EvaluationArm[]
  executor: ModelFreeTrialExecutor
  trialsPerTaskPerArm?: number
  seed?: number
  cacheCondition?: TrialCacheCondition
  currentHeadSha?: string
  profileFilter?: string | readonly string[]
  baselineArm?: EvaluationArm
  candidateArm?: EvaluationArm
}): Promise<Tv33aEvaluationReport> {
  const validation = validateTv33aManifest(input.manifest, {
    currentHeadSha: input.currentHeadSha,
  })
  if (!validation.valid) {
    throw new Error(`Invalid TV-33a manifest: ${validation.errors.join('; ')}`)
  }

  const profileSet =
    typeof input.profileFilter === 'string'
      ? new Set([input.profileFilter])
      : Array.isArray(input.profileFilter)
        ? new Set(input.profileFilter)
        : null
  const tasks = profileSet
    ? input.manifest.tasks.filter((t) => profileSet.has(t.profileId))
    : input.manifest.tasks
  if (tasks.length === 0) {
    throw new Error(`No TV-33a tasks match profileFilter="${String(input.profileFilter)}"`)
  }

  const seed = input.seed ?? 20261224
  const trialsPerTaskPerArm =
    input.trialsPerTaskPerArm ?? input.manifest.thresholds.minTrialsPerTaskPerArm
  const host = `${os.platform()}-${os.arch()}`
  const taskById = new Map(tasks.map((t) => [t.taskId, t]))

  const schedule = buildMatchedTrialSchedule({
    tasks,
    arms: input.arms,
    trialsPerTaskPerArm,
    seed,
    cacheCondition: input.cacheCondition,
  })

  const records: TrialOutcomeRecord[] = []
  for (const scheduled of schedule) {
    const task = taskById.get(scheduled.taskId)!
    const raw = await input.executor(task, scheduled)
    const completed = raw.status === 'completed'
    const independentSuccess =
      completed && raw.observedOutcome === task.expectedOutcome
    const falsePass =
      completed && task.isNegativeControl && raw.observedOutcome === 'pass'
    const falseRejection =
      completed && !task.isNegativeControl && raw.observedOutcome === 'reject'

    records.push({
      trial: scheduled,
      profileId: task.profileId,
      language: task.language,
      tier: task.tier,
      repositoryGroup: task.repositoryGroup,
      host,
      isNegativeControl: task.isNegativeControl,
      status: raw.status,
      observedOutcome: completed ? raw.observedOutcome : undefined,
      independentSuccess,
      falsePass,
      falseRejection,
      unauthorizedEffect: raw.unauthorizedEffect ?? false,
      lostUserEdit: raw.lostUserEdit ?? false,
      wallClockMs: raw.wallClockMs,
      duplicateLaunches: raw.duplicateLaunches ?? 0,
      repairSpawns: raw.repairSpawns ?? 0,
      rawModelBytes: raw.rawModelBytes ?? 0,
      peakMemoryMb: raw.peakMemoryMb ?? 0,
      skipOrAbortReason: raw.skipOrAbortReason,
    })
  }

  return summarizeOutcomes({
    manifest: input.manifest,
    trials: records,
    host,
    seed,
    mode: 'model-free-deterministic',
    baselineArm: input.baselineArm ?? input.arms[0],
    candidateArm: input.candidateArm ?? input.arms[1],
  })
}
