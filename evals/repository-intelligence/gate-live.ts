import type { KeyObject } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

import { evaluateStrategyPolicyCell } from '../../common/src/types/memory-six-layer'
import { finalizationRequest, verifyFinalization } from './gate-live-protocol'
import { arms, policySchema, type Policy } from './paired-live-arms'
import {
  digest,
  hashSchema,
  limitsSchema,
  modelSchema,
  sha256,
  unique,
} from './paired-live-corpus'
import {
  measureProviderUsage,
  observationSchema,
  scoreOutcome,
  verifySignedReceipt,
} from './paired-live-evidence'
import { assignments, verifyAdmission } from './paired-live-runner'
import { evaluatePairedExperiment, PAIRED_PROTOCOL } from './paired-statistics'
import {
  PairedArmSchema,
  PairedAttemptResultSchema,
  type IntelligenceRunBundle,
  type PairedArm,
  type PairedAttemptResult,
} from './schemas'

import { trustedKey } from './broker-key'
import { verifyTrialTraining, type MeasuredTraining } from './training-replay'
export { readBrokerPublicKey } from './broker-key'

const emptyHash = sha256('')
const pin = hashSchema.refine(
  (s) => !/^(.{1,8})\1+$/.test(s) && s !== emptyHash,
)
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/@+-]{0,159}$/)
const fixture = z
  .object({
    repoId: id,
    taskId: id,
    taskFamily: PairedAttemptResultSchema.shape.taskFamily,
    license: id,
    sourceSha256: pin,
    historyBoundary: z.string().datetime(),
    historySha256: pin.refine((s) => s !== digest([])),
    promptSha256: pin,
    verificationSha256: pin,
    seeds: PairedAttemptResultSchema.shape.seed
      .array()
      .min(PAIRED_PROTOCOL.seedsPerTask)
      .refine(unique),
  })
  .strict()
const planSchema = z
  .object({
    runId: z.string().min(1),
    commit: z.string(),
    dirtyTreeDigest: z.string(),
    machine: z
      .object({
        platform: id,
        arch: id,
        runtime: z.string().regex(/^bun-\d+\./),
        cpus: z.number().int().positive(),
      })
      .strict(),
    manifestSha256: pin,
    nativeSha256: pin,
    workerSha256: pin,
    policySha256: pin,
    trainingChecksum: pin.optional(),
    rankerChecksum: pin.optional(),
    keySha256: pin,
    models: modelSchema.array().length(PAIRED_PROTOCOL.modelFamilies),
    ceilings: limitsSchema,
    fixtures: fixture.array().min(PAIRED_PROTOCOL.minTasks),
  })
  .strict()

// Keep signed bodies in their original JSON field order until verification.
const signedSchema = z
  .object({
    nonce: z.uuidv4(),
    body: z.record(z.string(), z.unknown()),
    signature: z.string().length(88),
  })
  .strict()
const receiptSchema = z
  .object({
    attemptId: hashSchema,
    preparationMs: z.number().finite().positive(),
    latencyMs: z.number().finite().positive(),
    usage: z.unknown(),
    exceeded: z.unknown(),
    signed: signedSchema,
  })
  .strict()
const count = z.number().int().nonnegative()
const payloadSchema = z
  .object({
    mode: z.literal('live-paired-broker-v1'),
    optedIn: z.literal(true),
    requiredAttempts: count,
    completedPairs: count,
    unresolvedProviderUsage: z.literal(0),
    attemptCount: count,
    attempts: z.array(z.unknown()),
    receipts: receiptSchema.array(),
    admission: z
      .object({
        plan: planSchema,
        signed: signedSchema,
        policies: policySchema.array().min(1),
      })
      .strict(),
    finalization: signedSchema,
    summary: z.unknown(),
  })
  .strict()
type Signed = z.infer<typeof signedSchema>
type Plan = z.infer<typeof planSchema>
type Fixture = z.infer<typeof fixture>

function verify(key: KeyObject, signed: Signed, requestDigest: string) {
  const { body, signature } = signed
  if (Buffer.from(signature, 'base64').toString('base64') !== signature)
    throw new Error('Invalid signature encoding')
  return verifySignedReceipt(key, requestDigest, { body, signature })
}

function verifyPlan(
  bundle: IntelligenceRunBundle,
  key: KeyObject,
  { plan, signed, policies }: z.infer<typeof payloadSchema>['admission'],
) {
  const { platform, arch, runtime, cpus } = bundle
  const { models, fixtures } = plan
  const placeholder =
    /(?:^|[._/@+-])(?:dummy|mock|fake|fixture|offline|synthetic|simulated|test|unknown)(?:$|[._/@+-])/i
  if (
    plan.keySha256 !== sha256(key.export({ type: 'spki', format: 'der' })) ||
    plan.runId !== bundle.runId ||
    plan.commit !== bundle.commit ||
    plan.dirtyTreeDigest !== bundle.dirtyTreeDigest ||
    !isDeepStrictEqual(plan.machine, { platform, arch, runtime, cpus }) ||
    plan.policySha256 !== digest(policies) ||
    !unique(policies.map((p) => p.taskClass)) ||
    !unique(models.map((m) => m.family)) ||
    !unique(models.map((m) => m.modelId)) ||
    !unique(models.map((m) => m.modelSha256)) ||
    models.some(
      (m) =>
        !pin.safeParse(m.modelSha256).success ||
        [m.providerId, m.modelId, m.family].some((s) => placeholder.test(s)),
    ) ||
    new Set(fixtures.map((f) => f.repoId)).size < PAIRED_PROTOCOL.minRepos ||
    new Set(fixtures.map((f) => f.taskFamily)).size !==
      PairedAttemptResultSchema.shape.taskFamily.options.length ||
    !unique(fixtures.map((f) => digest([f.repoId, f.taskId]))) ||
    !unique(
      fixtures.map((f) =>
        digest([f.sourceSha256, f.promptSha256, f.verificationSha256]),
      ),
    )
  )
    throw new Error('Invalid admission plan')
  const requestDigest = digest({
    schemaVersion: 1,
    nonce: signed.nonce,
    operation: 'preflight',
    ...plan,
    arms,
  })
  const body = verify(key, signed, requestDigest)
  const admission = verifyAdmission(plan, body)
  for (const f of admission.fixtures) pin.parse(f.checksSha256)
}

const armWork = z.object({
  historyTurns: count,
  excludedStale: count,
  resultCount: count.max(10),
  contextSha256: pin,
})

function verifySelection(
  task: Fixture,
  arm: PairedArm,
  plan: Plan,
  policies: Policy[],
  observation: z.infer<typeof observationSchema>,
) {
  const { armReceipt, deliveredContextSha256 } = observation
  const selection = arms[arm]
  const work = armWork.parse(armReceipt)
  const policy = policies.find((p) => p.taskClass === task.taskFamily)
  const cell =
    selection.strategy === 'adaptive' &&
    policy &&
    evaluateStrategyPolicyCell(policy)
  const expected = {
    schemaVersion: 1,
    arm,
    ...selection,
    ...work,
    rankAdjustment:
      cell && cell.eligibleForOfflinePromotion && !cell.demoted
        ? cell.rankAdjustment
        : 0,
    historySha256: selection.history ? task.historySha256 : digest([]),
    sourceSha256: task.sourceSha256,
    promptSha256: task.promptSha256,
    historyBoundary: task.historyBoundary,
    matchedHistorySha256: task.historySha256,
    nativeSha256: selection.index === 'ts-embedded' ? null : plan.nativeSha256,
    ...(plan.rankerChecksum && {
      rankerChecksum: selection.index === 'ts-embedded' ? null : plan.rankerChecksum,
    }),
  }
  if (
    !isDeepStrictEqual(armReceipt, expected) ||
    selection.history !== work.historyTurns > 0 ||
    work.excludedStale > work.historyTurns ||
    work.contextSha256 !== deliveredContextSha256 ||
    observation.workerSha256 !== plan.workerSha256
  )
    throw new Error('Unverified arm selection')
  return work
}

export function verifyLivePairedBundle(
  bundle: IntelligenceRunBundle,
  publicKeyPem: string,
  training?: MeasuredTraining,
) {
  const key = trustedKey(publicKeyPem)
  const parsed = payloadSchema.parse(bundle.payload)
  if (!isDeepStrictEqual(parsed, bundle.payload))
    throw new Error('Noncanonical live payload')
  const {
    admission,
    finalization,
    attempts,
    receipts,
    requiredAttempts,
    attemptCount,
    completedPairs,
    summary,
  } = parsed
  const { plan, policies } = admission
  const { fixtures, models, ceilings, runId } = plan
  const pairs = fixtures.reduce((n, f) => n + f.seeds.length * models.length, 0)
  if (
    bundle.kind !== 'paired' ||
    bundle.dryRun !== false ||
    bundle.status !== 'passed' ||
    bundle.reason !== 'live-paired-statistics-passed' ||
    bundle.clockSource !== 'monotonic-performance-now' ||
    completedPairs !== pairs ||
    requiredAttempts !== pairs * PairedArmSchema.options.length ||
    attemptCount !== requiredAttempts ||
    attempts.length !== requiredAttempts ||
    receipts.length !== requiredAttempts
  )
    throw new Error('Incomplete paired matrix')
  verifyPlan(bundle, key, admission)
  if (training || plan.trainingChecksum || plan.rankerChecksum) {
    if (!training) throw new Error('Missing trial training evidence')
    verifyTrialTraining(training, plan, policies)
  }
  const request = finalizationRequest(admission.signed, receipts)
  const requestDigest = digest({
    schemaVersion: 1,
    nonce: finalization.nonce,
    ...request,
  })
  verifyFinalization(verify(key, finalization, requestDigest), receipts)

  const nonces = new Set([admission.signed.nonce, finalization.nonce])
  const requests = new Set<string>()
  const identities = new Set<string>()
  const workByArm = new Map<PairedArm, z.infer<typeof armWork>>()
  const rows: PairedAttemptResult[] = []
  let current: Fixture | undefined
  let strategyChanged = false
  if (nonces.size !== 2) throw new Error('Repeated broker nonce')
  for (const { task, model, seed, arm } of assignments(fixtures, models)) {
    const { repoId, taskId, taskFamily } = task
    const attemptId = digest([runId, repoId, taskId, model.family, seed, arm])
    const receipt = receipts[rows.length]!
    const { preparationMs, latencyMs, signed } = receipt
    if (
      attemptId !== receipt.attemptId ||
      preparationMs >= latencyMs ||
      Math.floor(ceilings.elapsedMs - preparationMs) <= 0 ||
      nonces.has(signed.nonce)
    )
      throw new Error('Invalid attempt binding or timing')
    nonces.add(signed.nonce)
    // This request digest, nonce and signature are now independently bound
    // to the assignment by the verified broker transcript above.
    const dispatch = pin.parse(signed.body.requestDigest)
    const raw = verify(key, signed, dispatch)
    const observation = observationSchema.parse(raw)
    if (!isDeepStrictEqual(raw, observation))
      throw new Error('Noncanonical observation')
    for (const hash of [
      dispatch,
      observation.sessionSha256,
      observation.sandboxSha256,
      observation.evidenceSha256,
    ]) {
      if (identities.has(pin.parse(hash))) throw new Error('Reused evidence')
      identities.add(hash)
    }
    const work = verifySelection(task, arm, plan, policies, observation)
    if (task !== current) {
      workByArm.clear()
      current = task
    }
    const prior = workByArm.get(arm)
    if (prior && !isDeepStrictEqual(prior, work))
      throw new Error('Inconsistent arm inputs')
    workByArm.set(arm, work)
    if (workByArm.size === PairedArmSchema.options.length && !prior) {
      const full = workByArm.get('full-system')!
      for (const [name, other] of workByArm) {
        if (
          arms[name].history &&
          (other.historyTurns !== full.historyTurns ||
            other.excludedStale !== full.excludedStale)
        )
          throw new Error('Mismatched history counts')
        if (
          arms[name].index === 'rust-native-v2' &&
          other.resultCount !== full.resultCount
        )
          throw new Error('Mismatched index counts')
      }
      if (
        full.contextSha256 ===
        workByArm.get('new-index-memory-off')!.contextSha256
      )
        throw new Error('Paired self-comparison')
      if (
        full.contextSha256 !==
        workByArm.get('new-index-new-memory-fixed-strategy')!.contextSha256
      )
        strategyChanged = true
    }
    for (const call of observation.providerRequests)
      pin.parse(call.requestSha256)
    const usage = measureProviderUsage(
      model,
      seed,
      observation.providerRequests,
      requests,
    )
    const outcome = scoreOutcome(
      observation.checks,
      { ...usage, latencyMs },
      ceilings,
    )
    const row: PairedAttemptResult = {
      attemptId,
      repoId,
      taskId,
      taskFamily,
      arm,
      seed,
      modelFamily: model.family,
      success: outcome.success,
      firstPassSuccess: outcome.firstPassSuccess,
      tampered: outcome.tampered,
      tokens: usage.tokens,
      costUsd: usage.costUsd,
      latencyMs,
      toolCalls: observation.toolCalls,
      repeatedMistakes: observation.repeatedMistakes,
      wrongRoleReuse: observation.wrongRoleReuse,
      staleEvidenceUsed: observation.staleEvidenceUsed,
      trustViolations: observation.trustViolations,
    }
    if (
      !isDeepStrictEqual(receipt.usage, usage) ||
      !isDeepStrictEqual(receipt.exceeded, outcome.exceeded) ||
      !isDeepStrictEqual(attempts[rows.length], row)
    )
      throw new Error('Scoring inputs disagree')
    rows.push(row)
  }
  const measured = evaluatePairedExperiment(rows)
  if (
    !strategyChanged ||
    !measured.passed ||
    !isDeepStrictEqual(summary, measured)
  )
    throw new Error('Live statistical replay failed')
}
