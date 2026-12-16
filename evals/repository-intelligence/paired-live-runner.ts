import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

import { finalizationRequest, verifyFinalization } from './gate-live-protocol'
import { arms, prepareArm, verifyArmReceipt } from './paired-live-arms'
import { loadTraining, trainingPins, verifyTrialTraining, type MeasuredTraining } from './training-replay'
import { loadBroker, type Broker } from './paired-live-broker'
import {
  digest,
  freezeTask,
  hashSchema,
  limitsSchema,
  modelSchema,
  unique,
  withFreshSource,
  type FrozenTask,
  type LiveManifest,
  type Model,
} from './paired-live-corpus'
import {
  measureProviderUsage,
  observationSchema,
  scoreOutcome,
} from './paired-live-evidence'
import { evaluatePairedExperiment, PAIRED_PROTOCOL } from './paired-statistics'
import {
  createSeededRng,
  makeRunMetadata,
  PairedArmSchema,
  PairedAttemptResultSchema,
  type PairedArm,
  type PairedAttemptResult,
} from './schemas'

// Admission is a no-spend operation. The broker checks the pinned, private
// fixture corresponding to each digest before any worker gets a source tree.
const admissionSchema = z
  .object({
    requestDigest: hashSchema,
    workerSha256: hashSchema,
    models: modelSchema.array(),
    ceilings: limitsSchema,
    isolatedWorkers: z.literal(true),
    brokerOnlyProviderAccess: z.literal(true),
    historyVerified: z.literal(true),
    disjointPolicyVerified: z.literal(true),
    finalizationSupported: z.literal(true),
    supportedArms: PairedArmSchema.array(),
    fixtures: z.array(
      z
        .object({
          fixtureSha256: hashSchema,
          base: z.enum(['failed', 'independent-behavior-check']),
          reference: z.literal('passed'),
          priorRegression: z.literal('passed'),
          checksSha256: hashSchema,
        })
        .strict(),
    ),
  })
  .strict()

function fixture(task: FrozenTask) {
  const {
    repoId,
    taskId,
    taskFamily,
    license,
    sourceSha256,
    historyBoundary,
    historySha256,
    promptSha256,
    verificationSha256,
    seeds,
  } = task
  return {
    repoId,
    taskId,
    taskFamily,
    license,
    sourceSha256,
    historyBoundary,
    historySha256,
    promptSha256,
    verificationSha256,
    seeds,
  }
}

type Assignment<T> = {
  task: T
  model: Model
  seed: number
  arm: PairedArm
}

// Keep complete blocks together and vary arm order independently of the
// supplied manifest order. Each model and seed receives the same frozen task.
export function* assignments<T extends Pick<FrozenTask, 'seeds'>>(
  tasks: T[],
  models: Model[],
): Generator<Assignment<T>> {
  const rng = createSeededRng(PAIRED_PROTOCOL.seed)
  for (const task of tasks) {
    for (const seed of task.seeds) {
      for (const model of models) {
        const order = [...PairedArmSchema.options]
        for (let i = order.length - 1; i > 0; i--) {
          const j = Math.floor(rng() * (i + 1))
          ;[order[i], order[j]] = [order[j]!, order[i]!]
        }
        for (const arm of order) yield { task, model, seed, arm }
      }
    }
  }
}

async function admit(
  broker: Broker,
  manifest: LiveManifest,
  tasks: FrozenTask[],
  models: Model[],
  runId: string,
) {
  const fixtures = tasks.map(fixture)
  const revision = makeRunMetadata('paired', runId)
  if (revision.commit === 'unknown' || revision.dirtyTreeDigest === 'unknown')
    throw new Error('Unknown build')
  if (!broker.trainingBundle) throw new Error('Missing trial training bundle')
  const training = loadTraining(broker.trainingBundle, broker.publicKeyPem, revision, broker.native.sha256)
  const { platform, arch, runtime, cpus } = revision
  const plan = {
    runId,
    commit: revision.commit,
    dirtyTreeDigest: revision.dirtyTreeDigest,
    machine: { platform, arch, runtime, cpus },
    manifestSha256: broker.manifestSha256,
    nativeSha256: broker.native.sha256,
    workerSha256: broker.workerSha256,
    policySha256: digest(broker.policies),
    ...trainingPins(training),
    keySha256: broker.keySha256,
    models,
    ceilings: manifest.ceilings,
    fixtures,
  }
  verifyTrialTraining(training, plan, broker.policies)
  const signed = await broker.exchange(
    { operation: 'preflight', ...plan, arms },
    60_000,
  )
  verifyAdmission(plan, signed.body)
  return { admission: { plan, signed, policies: broker.policies }, training }
}

export function verifyAdmission(
  plan: Pick<
    Admission['plan'],
    'models' | 'fixtures' | 'workerSha256' | 'ceilings'
  >,
  body: unknown,
) {
  const { models, fixtures } = plan
  const admission = admissionSchema.parse(body)
  if (
    admission.workerSha256 !== plan.workerSha256 ||
    !isDeepStrictEqual(admission.models, models) ||
    !isDeepStrictEqual(admission.ceilings, plan.ceilings) ||
    !isDeepStrictEqual(
      admission.supportedArms.sort(),
      [...PairedArmSchema.options].sort(),
    ) ||
    admission.fixtures.length !== fixtures.length ||
    admission.fixtures.some((check, i) => {
      const f = fixtures[i]!
      return (
        check.fixtureSha256 !== digest(f) ||
        check.base !==
          (f.taskFamily === 'bug-fix' ? 'failed' : 'independent-behavior-check')
      )
    })
  )
    throw new Error('Admission mismatch')
  return admission
}

type Admission = Awaited<ReturnType<typeof admit>>['admission']
type Seen = {
  sessions: Set<string>
  sandboxes: Set<string>
  requests: Set<string>
}

async function runAssignment(
  broker: Broker,
  admission: Admission,
  training: MeasuredTraining,
  assignment: Assignment<FrozenTask>,
  seen: Seen,
  onDispatch: () => void,
) {
  const { task, model, seed, arm } = assignment
  const { repoId, taskId, taskFamily } = task
  const { ceilings, runId } = admission.plan
  const attemptId = digest([runId, repoId, taskId, model.family, seed, arm])
  return withFreshSource(task, async (cwd) => {
    const start = performance.now()
    const prepared = await prepareArm(
      cwd,
      task,
      arm,
      broker.policies,
      broker.native,
      training.ranker,
    )
    const preparationMs = performance.now() - start
    const remainingMs = Math.floor(ceilings.elapsedMs - preparationMs)
    if (remainingMs <= 0) throw new Error('No time left to dispatch')
    // Only the broker receives the control fields. The worker mounts cwd in
    // its isolated environment. It must attest the final dispatched context.
    const { contextSha256, ...selection } = prepared.receipt
    onDispatch()
    const signed = await broker.exchange(
      {
        operation: 'attempt',
        admissionSha256: digest(admission.signed),
        attemptId,
        fixtureSha256: digest(fixture(task)),
        model,
        seed,
        ceilings,
        remainingMs,
        cwd,
        selection,
        prompt: task.prompt,
        context: prepared.context,
      },
      remainingMs + 5000,
    ) // Allow terminal usage/timeout receipts after the worker deadline.
    const latencyMs = performance.now() - start
    const result = observationSchema.parse(signed.body)
    verifyArmReceipt(arm, task, prepared, result.armReceipt)
    if (
      result.workerSha256 !== broker.workerSha256 ||
      result.deliveredContextSha256 !== contextSha256 ||
      seen.sessions.has(result.sessionSha256) ||
      seen.sandboxes.has(result.sandboxSha256)
    ) {
      throw new Error('Unverified worker execution')
    }
    seen.sessions.add(result.sessionSha256)
    seen.sandboxes.add(result.sandboxSha256)
    const usage = measureProviderUsage(
      model,
      seed,
      result.providerRequests,
      seen.requests,
    )
    const outcome = scoreOutcome(
      result.checks,
      { ...usage, latencyMs },
      ceilings,
    )
    const row = PairedAttemptResultSchema.parse({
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
      toolCalls: result.toolCalls,
      repeatedMistakes: result.repeatedMistakes,
      wrongRoleReuse: result.wrongRoleReuse,
      staleEvidenceUsed: result.staleEvidenceUsed,
      trustViolations: result.trustViolations,
    })
    const evidence = {
      attemptId,
      preparationMs,
      latencyMs,
      usage,
      exceeded: outcome.exceeded,
      signed,
    }
    return { row, evidence }
  })
}

export async function executeLiveTrial(
  runId: string,
  corpus: string,
  manifest: LiveManifest,
  manifestSha256: string,
  brokerFile: string,
) {
  const attempts: PairedAttemptResult[] = []
  const receipts: Awaited<ReturnType<typeof runAssignment>>['evidence'][] = []
  const seen: Seen = {
    sessions: new Set(),
    sandboxes: new Set(),
    requests: new Set(),
  }
  const requiredAttempts = manifest.tasks.reduce(
    (n, t) => n + t.seeds.length * t.arms.length * manifest.models.length,
    0,
  )
  let admission: Admission | undefined
  let reason = 'live-broker-verification-unavailable'
  let completedPairs = 0
  let pending: object | undefined
  let unresolvedProviderUsage = 0
  const payload = () => ({
    mode: 'live-paired-broker-v1',
    optedIn: true,
    requiredAttempts,
    completedPairs,
    unresolvedProviderUsage,
    attemptCount: attempts.length,
    attempts,
    receipts,
    ...(admission && { admission }),
  })
  try {
    const broker = loadBroker(corpus, brokerFile, manifestSha256)
    reason = 'unverified-model-or-provider'
    const models = modelSchema.array().parse(manifest.models)
    if (
      !unique(models.map((m) => m.modelSha256)) ||
      !isDeepStrictEqual(models, broker.models) ||
      models.some((m) => !broker.providerIds.includes(m.providerId))
    ) {
      throw new Error('Unverified provider')
    }
    reason = 'unverified-corpus-or-history'
    const tasks = manifest.tasks.map((t) => freezeTask(corpus, t))
    if (
      new Set(tasks.map((t) => t.repoPath)).size < PAIRED_PROTOCOL.minRepos ||
      !unique(
        tasks.map((t) =>
          digest([t.sourceSha256, t.promptSha256, t.verificationSha256]),
        ),
      )
    ) {
      throw new Error('Duplicate fixtures')
    }
    reason = 'unverified-live-admission'
    const verified = await admit(broker, manifest, tasks, models, runId)
    admission = verified.admission
    reason = 'unverified-or-missing-attempt-receipt'
    for (const assignment of assignments(tasks, models)) {
      const { task, model, arm, seed } = assignment
      pending = {
        repoId: task.repoId,
        taskId: task.taskId,
        modelFamily: model.family,
        arm,
        seed,
      }
      let dispatched = false
      let completed: Awaited<ReturnType<typeof runAssignment>>
      try {
        completed = await runAssignment(
          broker,
          admission,
          verified.training,
          assignment,
          seen,
          () => {
            dispatched = true
            pending = {
              repoId: task.repoId,
              taskId: task.taskId,
              modelFamily: model.family,
              arm,
              seed,
              providerUsage: 'awaiting-signed-receipt',
            }
          },
        )
      } catch {
        if (dispatched) unresolvedProviderUsage++
        pending = {
          repoId: task.repoId,
          taskId: task.taskId,
          modelFamily: model.family,
          arm,
          seed,
          providerUsage: dispatched
            ? 'unknown-after-dispatch'
            : 'not-dispatched',
        }
        throw new Error('Unverified attempt')
      }
      attempts.push(completed.row)
      receipts.push(completed.evidence)
      pending = undefined
      if (attempts.length % PairedArmSchema.options.length === 0)
        completedPairs++
      if (completed.row.tampered || completed.row.trustViolations) {
        reason = 'trust-or-tampering-violation'
        throw new Error('Unsafe trial')
      }
    }
    reason = 'incomplete-assignment-matrix'
    if (attempts.length !== requiredAttempts)
      throw new Error('Incomplete assignments')
    reason = 'unverified-live-finalization'
    const finalization = await broker.exchange(
      finalizationRequest(admission.signed, receipts),
      60_000,
    )
    verifyFinalization(finalization.body, receipts)
    reason = 'trial-revision-changed'
    const current = makeRunMetadata('paired', runId)
    if (
      admission.plan.commit !== current.commit ||
      admission.plan.dirtyTreeDigest !== current.dirtyTreeDigest
    ) {
      throw new Error('Changed build')
    }
    const summary = evaluatePairedExperiment(attempts)
    return {
      status: summary.passed ? ('passed' as const) : ('failed' as const),
      reason: summary.passed
        ? 'live-paired-statistics-passed'
        : summary.failureReasons.join(';'),
      payload: { ...payload(), finalization, summary },
    }
  } catch {
    // No raw exception, command, source, prompt, history or provider text in artifacts.
    return {
      status: 'incomplete' as const,
      reason,
      payload: { ...payload(), ...(pending && { pending }) },
    }
  }
}
