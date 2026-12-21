import { randomUUID } from 'node:crypto'
import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  validateVerificationResult,
  type VerificationBudgets,
  type VerificationCompositeStep,
  type VerificationOutcome,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

import type {
  ConsumedVerificationArtifact,
  VerificationProducerReceipt,
} from './artifact-store'
import type { QualifiedWasmSelection } from './qualified-types'
import { createVerificationArtifactStore } from './artifact-store'
import { validateCompositeVerificationSteps } from './composite-plans'

export type CompositeToolCall = Readonly<{
  executable: string
  argv: readonly string[]
  cwd: string
  label: string
  timeoutMs: number
  signal?: AbortSignal
  maxOutputBytes?: number
  /** Explicit OS-isolated request; absence preserves the existing portable runner. */
  requiredProfile?: 'native-sandbox' | 'wasm-sandbox'
  /** Required for OS-isolated snapshots, not implicitly sourced from manifests. */
  includeFiles?: readonly string[]
  inputRoot?: string
  wasm?: QualifiedWasmSelection
}>

export type CompositeAdapterContext = Readonly<{
  step: VerificationCompositeStep
  inputs: ReadonlyMap<string, ConsumedVerificationArtifact>
  signal: AbortSignal
  runTool: (call: CompositeToolCall) => Promise<{
    exitCode: number
    stdout: string
    stderr: string
    executableSha256?: string
  }>
}>

export type CompositeAdapter = Readonly<{
  id: string
  version: string
  execute: (context: CompositeAdapterContext) => Promise<{
    result: VerificationResult
    outputs: readonly {
      outputKey: string
      format: string
      content: Buffer | string
    }[]
  }>
}>

export type CompositeStepOutcome = Readonly<{
  stepId: string
  status: VerificationOutcome
  result: VerificationResult
  blockedReason?: string
  producer?: VerificationProducerReceipt
  reads: readonly Readonly<{
    slot: string
    producerStepId: string
    producerReceiptId: string
    consumerInvocationId: string
    sha256: string
  }>[]
}>

export type CompositeRunOutcome = Readonly<{
  schemaVersion: 1
  recipeId: string
  outcome: 'pass' | 'incomplete'
  steps: readonly CompositeStepOutcome[]
}>

function resultBlocked(
  step: VerificationCompositeStep,
  reason: string,
  outcome: 'skip' | 'unavailable' | 'cancelled' | 'timeout' | 'fail',
  adapterVersion: string,
  recipeId: string,
): VerificationResult {
  return {
    schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
    resultId: `blocked-${step.stepId}`,
    planId: 'composite',
    adapterId: step.adapterId,
    adapterVersion,
    toolchainVersion: 'unobserved',
    projectRoot: step.targetRoot,
    scope: step.stepId,
    inputManifestHash: recipeId,
    outcome,
    freshness: 'unknown',
    claimKind: 'observation',
    parserComplete: false,
    payload: { kind: 'diagnostics', items: [], truncated: false },
    evidenceRefs: [],
    notice: reason,
    coverage: {
      requiredClaims: step.inputBindings?.length ?? 0,
      satisfiedClaims: 0,
      blockedReasons: [reason],
      incompleteBranches: [step.stepId],
    },
  }
}

async function raceWithSignal<T>(
  effect: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const settle = (callback: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      callback()
    }
    const onAbort = () =>
      settle(() =>
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Error('Composite verification was cancelled.'),
        ),
      )
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    effect.then(
      (value) => settle(() => resolve(value)),
      (error) => settle(() => reject(error)),
    )
  })
}

/**
 * Execute an immutable graph with exact artifact identity and independent-node
 * progress. Results for blocked branches never erase useful independent work.
 */
export async function executeCompositeVerificationPlan(input: {
  steps: readonly VerificationCompositeStep[]
  adapters: Readonly<Record<string, CompositeAdapter>>
  artifactStore: ReturnType<typeof createVerificationArtifactStore>
  budgets: VerificationBudgets
  signal?: AbortSignal
  runTool?: CompositeAdapterContext['runTool']
}): Promise<CompositeRunOutcome> {
  const adapterVersions = Object.fromEntries(
    Object.values(input.adapters).map((adapter) => [
      adapter.id,
      adapter.version,
    ]),
  )
  const validated = validateCompositeVerificationSteps({
    steps: input.steps,
    adapterVersions,
    maxFanout: input.budgets.maxFanout,
  })
  if (!validated.ok) throw new Error(validated.reason)
  const graph = validated.value
  const attemptNamespace = randomUUID()
  const concurrency = input.budgets.maxConcurrentChecks ?? 2
  const processBudget = input.budgets.maxProcesses ?? 64
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency <= 0 ||
    !Number.isSafeInteger(processBudget) ||
    processBudget <= 0 ||
    !Number.isSafeInteger(input.budgets.wallClockMs) ||
    input.budgets.wallClockMs <= 0 ||
    !Number.isSafeInteger(input.budgets.maxOutputBytes) ||
    input.budgets.maxOutputBytes <= 0
  ) {
    throw new Error(
      'Composite concurrency, process, wall-clock, and output bounds must be positive integers.',
    )
  }
  const parallel = Math.min(concurrency, graph.steps.length)
  const started = Date.now()
  const ownController = new AbortController()
  const signal = input.signal
    ? AbortSignal.any([input.signal, ownController.signal])
    : ownController.signal
  let deadlineExpired = false
  const deadline = setTimeout(() => {
    deadlineExpired = true
    ownController.abort(new Error('Composite wall-clock budget exhausted.'))
  }, input.budgets.wallClockMs)
  const completed = new Map<string, CompositeStepOutcome>()
  let processCount = 0

  const executeStep = async (
    step: VerificationCompositeStep,
  ): Promise<CompositeStepOutcome> => {
    const adapter = input.adapters[step.adapterId]
    if (!adapter) {
      const reason = `No registered adapter is available for "${step.adapterId}".`
      const result = resultBlocked(
        step,
        reason,
        'unavailable',
        adapterVersions[step.adapterId] ?? 'unknown',
        graph.recipeId,
      )
      return {
        stepId: step.stepId,
        status: 'unavailable',
        result,
        blockedReason: reason,
        reads: [],
      }
    }
    const reads: CompositeStepOutcome['reads'][number][] = []
    const dependencies = new Map<string, ConsumedVerificationArtifact>()
    try {
      for (const binding of step.inputBindings ?? []) {
        const parent = completed.get(binding.producerStepId)
        if (!parent?.producer)
          throw new Error(
            `No artifact receipt exists for "${binding.producerStepId}".`,
          )
        const consumed = input.artifactStore.materialize({
          producer: parent.producer,
          binding,
          consumerStepId: step.stepId,
          destinationNamespace: attemptNamespace,
        })
        dependencies.set(binding.slot, consumed)
        reads.push({
          slot: binding.slot,
          producerStepId: binding.producerStepId,
          producerReceiptId: parent.producer.receiptId,
          consumerInvocationId: consumed.consumerInvocationId,
          sha256: consumed.sha256,
        })
      }
      const remainingMs = input.budgets.wallClockMs - (Date.now() - started)
      if (remainingMs <= 0 || signal.aborted)
        throw new Error(
          signal.aborted
            ? 'Composite verification was cancelled.'
            : 'Composite wall-clock budget exhausted.',
        )
      const executed = await raceWithSignal(
        Promise.resolve().then(() =>
          adapter.execute({
            step,
            inputs: dependencies,
            signal,
            runTool:
              (input.runTool &&
                (async (call) => {
                  if (processCount >= processBudget)
                    throw new Error('Composite process-start budget exceeded.')
                  processCount++
                  return input.runTool!({
                    ...call,
                    signal,
                    timeoutMs: Math.max(
                      1,
                      Math.min(
                        call.timeoutMs,
                        input.budgets.wallClockMs - (Date.now() - started),
                      ),
                    ),
                    maxOutputBytes: Math.min(
                      call.maxOutputBytes ?? input.budgets.maxOutputBytes,
                      input.budgets.maxOutputBytes,
                    ),
                  })
                })) ||
              (async (call) => {
                throw new Error(
                  `Adapter "${adapter.id}" requested tool execution without a qualified host runner (${call.label}).`,
                )
              }),
          }),
        ),
        signal,
      )
      if (
        deadlineExpired ||
        Date.now() - started >= input.budgets.wallClockMs
      ) {
        throw new Error('Composite wall-clock budget exhausted.')
      }
      const invalid = validateVerificationResult(executed.result)
      if (!invalid.ok) throw new Error(invalid.reason)
      const unread = [...dependencies.values()].filter(
        (artifact) => artifact.readCount() === 0,
      )
      if (unread.length > 0) {
        throw new Error(
          `Consumer "${step.stepId}" skipped required artifact reads: ${unread.map((artifact) => artifact.slot).join(', ')}.`,
        )
      }
      if (executed.result.outcome === 'pass') {
        const declared = new Map(
          (step.outputs ?? []).map((output) => [
            output.outputKey,
            output.format,
          ]),
        )
        const actual = new Map(
          executed.outputs.map((output) => [output.outputKey, output.format]),
        )
        for (const [outputKey, format] of declared) {
          if (actual.get(outputKey) !== format)
            throw new Error(
              `Adapter "${adapter.id}" did not produce declared artifact "${outputKey}" (${format}).`,
            )
        }
      }
      const producer =
        executed.result.outcome === 'pass'
          ? input.artifactStore.capture({
              stepId: step.stepId,
              revision: step.producerRevision ?? 'unversioned',
              outputs: executed.outputs,
            })
          : undefined
      return {
        stepId: step.stepId,
        status: executed.result.outcome,
        result: executed.result,
        ...(executed.result.outcome === 'pass'
          ? {}
          : {
              blockedReason:
                executed.result.notice ?? 'Dependent step did not pass.',
            }),
        ...(producer ? { producer } : {}),
        reads,
      }
    } catch (error) {
      const cancelled = signal.aborted && !deadlineExpired
      const status: 'cancelled' | 'fail' | 'timeout' = deadlineExpired
        ? 'timeout'
        : cancelled
          ? 'cancelled'
          : 'fail'
      const reason = error instanceof Error ? error.message : String(error)
      return {
        stepId: step.stepId,
        status,
        result: resultBlocked(
          step,
          reason,
          status,
          adapter.version,
          graph.recipeId,
        ),
        blockedReason: reason,
        reads,
      }
    }
  }

  try {
    const pending = new Set(graph.steps.map((step) => step.stepId))
    while (pending.size > 0) {
      const ready = graph.steps.filter(
        (step) =>
          pending.has(step.stepId) &&
          (step.dependsOnStepIds ?? []).every((dependency) =>
            completed.has(dependency),
          ),
      )
      if (ready.length === 0)
        throw new Error(
          'Validated composite graph failed to produce a ready node.',
        )
      const cohort = ready.slice(0, parallel)
      const settled = await Promise.all(
        cohort.map((step) => {
          const previousFailures = (step.dependsOnStepIds ?? [])
            .map((id) => completed.get(id)!)
            .filter((result) => result.status !== 'pass')
          if (previousFailures.length === 0) return executeStep(step)
          const adapter = input.adapters[step.adapterId]
          const reason = `Blocked by upstream artifact dependency: ${previousFailures.map((failure) => failure.stepId).join(', ')}.`
          const result = resultBlocked(
            step,
            reason,
            'skip',
            adapter?.version ?? adapterVersions[step.adapterId]!,
            graph.recipeId,
          )
          return Promise.resolve({
            stepId: step.stepId,
            status: 'skip' as const,
            result,
            blockedReason: reason,
            reads: [],
          })
        }),
      )
      for (const outcome of settled) {
        completed.set(outcome.stepId, outcome)
        pending.delete(outcome.stepId)
      }
      if (
        settled.some(
          (outcome) =>
            outcome.status === 'cancelled' || outcome.status === 'timeout',
        )
      ) {
        ownController.abort(
          new Error(
            'Composite verification stopped after cancellation or deadline exhaustion.',
          ),
        )
      }
    }
  } finally {
    clearTimeout(deadline)
  }

  const steps = graph.steps.map((step) => completed.get(step.stepId)!)
  return Object.freeze({
    schemaVersion: 1 as const,
    recipeId: graph.recipeId,
    outcome: steps.every((step) => step.status === 'pass')
      ? ('pass' as const)
      : ('incomplete' as const),
    steps: Object.freeze(steps),
  })
}
