import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  validateVerificationResult,
  type VerificationBudgets,
  type VerificationCompositeStep,
  type VerificationOutcome,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

import {
  DEFAULT_VERIFICATION_ARTIFACT_BYTES,
  verificationArtifactByteLength,
  type ConsumedVerificationArtifact,
  type VerificationArtifactOutputBytes,
  type VerificationProducerReceipt,
  type createVerificationArtifactStore,
} from './artifact-store'
import { validateCompositeVerificationSteps } from './composite-plans'
import { isCompositeHostRunner } from './composite-tool-runner'
import { getNativeCompositeRecipe } from './pilots/composite-pilots'
import type { QualifiedWasmSelection } from './qualified-types'

export type CompositeToolCall = Readonly<{
  executable: string
  argv: readonly string[]
  cwd: string
  label: string
  timeoutMs: number
  signal?: AbortSignal
  maxOutputBytes?: number
  requiredProfile?: 'native-sandbox' | 'wasm-sandbox'
  includeFiles?: readonly string[]
  inputRoot?: string
  wasm?: QualifiedWasmSelection
}>

export type CompositeAdapterContext = Readonly<{
  step: VerificationCompositeStep
  inputs: ReadonlyMap<string, ConsumedVerificationArtifact>
  signal: AbortSignal
  maxArtifactBytes?: number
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
    outputs: readonly VerificationArtifactOutputBytes[]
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
    path: string
    byteLength: number
    attemptNamespace: string
    method: 'host-in-process'
  }>[]
}>

export type CompositeRunOutcome = Readonly<{
  schemaVersion: 1
  recipeId: string
  outcome: 'pass' | 'incomplete'
  steps: readonly CompositeStepOutcome[]
}>

function blocked(
  step: VerificationCompositeStep,
  reason: string,
  outcome: 'skip' | 'unavailable' | 'cancelled' | 'timeout' | 'fail',
  adapterVersion: string,
  recipeId: string,
  reads: CompositeStepOutcome['reads'] = [],
): CompositeStepOutcome {
  return {
    stepId: step.stepId, status: outcome, blockedReason: reason, reads,
    result: {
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
    },
  }
}

async function raceWithSignal<T>(effect: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const settle = (callback: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      callback()
    }
    const onAbort = () => settle(() => reject(new Error('Composite verification stopped.')))
    signal.addEventListener('abort', onAbort, { once: true })
    effect.then(
      (value) => settle(() => resolve(value)),
      (error) => settle(() => reject(error)),
    )
    if (signal.aborted) onAbort()
  })
}

function validateOutputs(step: VerificationCompositeStep, outputs: readonly VerificationArtifactOutputBytes[]): number {
  const expected = new Map(step.outputs?.map((output) => [output.outputKey, output]))
  if (!Array.isArray(outputs) || outputs.length !== expected.size) throw new Error('Adapter output set does not match its declared recipe.')
  let totalBytes = 0
  for (const output of outputs) {
    const declaration = expected.get(output.outputKey)
    if (!declaration || declaration.format !== output.format || declaration.schemaId !== output.schemaId) {
      throw new Error('Adapter output set, format, or schema does not match its declared recipe.')
    }
    expected.delete(output.outputKey)
    totalBytes += verificationArtifactByteLength(output.content)
  }
  return totalBytes
}

/** Execute a frozen graph; materialization and adapter reads are not evidence of use. */
export async function executeCompositeVerificationPlan(input: {
  steps: readonly VerificationCompositeStep[]
  adapters: Readonly<Record<string, CompositeAdapter>>
  artifactStore: ReturnType<typeof createVerificationArtifactStore>
  budgets: VerificationBudgets
  signal?: AbortSignal
  runTool?: CompositeAdapterContext['runTool']
}): Promise<CompositeRunOutcome> {
  const { artifactStore, runTool } = input
  const budgets = Object.freeze({ ...input.budgets })
  const {
    wallClockMs, maxOutputBytes, maxConcurrentChecks = 2, maxProcesses = 64,
    maxArtifactBytes = DEFAULT_VERIFICATION_ARTIFACT_BYTES, maxFanout,
  } = budgets
  if ([wallClockMs, maxOutputBytes, maxConcurrentChecks, maxProcesses, maxArtifactBytes,
    maxFanout ?? 1, budgets.maxCandidates ?? 1, budgets.repeatConfirmations ?? 1].some(
    (value) => !Number.isSafeInteger(value) || value <= 0,
  ) || wallClockMs > 2 ** 31 - 1) throw new Error('Composite budgets must be positive integers within supported bounds.')
  if ((budgets.repeatConfirmations ?? 1) > 1) throw new Error('Composite execution does not support repeat confirmations.')

  const adapters = new Map(Object.entries(input.adapters).map(([key, adapter]) => {
    if (key !== adapter?.id || typeof adapter.version !== 'string' || !adapter.version.trim() || typeof adapter.execute !== 'function') {
      throw new Error(`Invalid composite adapter registration for "${key}".`)
    }
    return [key, { version: adapter.version, execute: adapter.execute.bind(adapter), recipe: getNativeCompositeRecipe(adapter) }] as const
  }))
  const validated = validateCompositeVerificationSteps({
    steps: input.steps, maxFanout,
    adapterVersions: Object.fromEntries([...adapters].map(([id, adapter]) => [id, adapter.version])),
  })
  if (!validated.ok) throw new Error(validated.reason)
  const graph = validated.value
  for (const step of graph.steps) {
    const recipe = adapters.get(step.adapterId)?.recipe
    if (!recipe) continue
    const outputs = step.outputs ?? []
    const bindings = step.inputBindings ?? []
    if (outputs.length !== 1 || outputs[0]?.outputKey !== recipe.outputKey || outputs[0].format !== recipe.format ||
      (outputs[0].schemaId !== undefined && outputs[0].schemaId !== recipe.schemaId) ||
      (step.permittedEffects !== undefined && !step.permittedEffects.includes(recipe.effect)) ||
      bindings.length !== (recipe.input ? 1 : 0)) {
      throw new Error(`Step "${step.stepId}" does not match its registered pilot recipe.`)
    }
    if (recipe.input) {
      const binding = bindings[0]!
      const producer = graph.byId.get(binding.producerStepId)!
      if (binding.slot !== recipe.input.slot || binding.outputKey !== recipe.input.outputKey || binding.format !== recipe.input.format ||
        producer.adapterId !== recipe.input.producerAdapterId || !adapters.get(producer.adapterId)?.recipe) {
        throw new Error(`Step "${step.stepId}" requires its registered pilot producer and typed input.`)
      }
    }
  }

  const attemptNamespace = randomUUID()
  const deadlineAt = performance.now() + wallClockMs
  const remaining = () => Math.floor(deadlineAt - performance.now())
  const ownController = new AbortController()
  const signal = input.signal ? AbortSignal.any([input.signal, ownController.signal]) : ownController.signal
  const deadline = setTimeout(() => ownController.abort(), wallClockMs)
  const completed = new Map<string, CompositeStepOutcome>()
  let processCount = 0
  let artifactBytes = 0

  const executeStep = async (step: VerificationCompositeStep): Promise<CompositeStepOutcome> => {
    const adapter = adapters.get(step.adapterId)!
    const stop = (reason: string, status: 'unavailable' | 'cancelled' | 'timeout' | 'fail', reads?: CompositeStepOutcome['reads']) =>
      blocked(step, reason, status, adapter.version, graph.recipeId, reads)
    const reads = new Map<string, CompositeStepOutcome['reads'][number]>()
    const dependencies = new Map<string, ConsumedVerificationArtifact>()
    const stepController = new AbortController()
    const stepSignal = AbortSignal.any([signal, stepController.signal])
    let activeCalls = 0
    let toolRefusal: string | undefined
    try {
      stepSignal.throwIfAborted()
      if (remaining() <= 0) throw new Error('Composite wall-clock budget exhausted.')
      if (adapter.recipe?.input && !adapter.recipe.consume) {
        return stop('No host-instrumented consumer is available for this pilot.', 'unavailable')
      }
      if (adapter.recipe?.effect === 'isolated-local' && !isCompositeHostRunner(runTool)) {
        return stop('The compiled pilot requires an SDK host tool runner.', 'unavailable')
      }
      const staged = (step.inputBindings ?? []).map((binding) => {
        const producer = completed.get(binding.producerStepId)?.producer
        const output = producer?.outputs.find((candidate) => candidate.outputKey === binding.outputKey)
        if (!producer || !output) throw new Error(`No artifact receipt exists for "${binding.producerStepId}/${binding.outputKey}".`)
        return { binding, producer, bytes: output.byteLength }
      })
      const stagedBytes = staged.reduce((total, entry) => total + entry.bytes, 0)
      if (stagedBytes > maxArtifactBytes - artifactBytes) throw new Error('Composite artifact byte budget exceeded during staging.')
      for (const { binding, producer, bytes } of staged) {
        dependencies.set(binding.slot, artifactStore.materialize({ producer, binding, consumerStepId: step.stepId, destinationNamespace: attemptNamespace }))
        artifactBytes += bytes
      }
      const context: CompositeAdapterContext = Object.freeze({
        step, inputs: new Map(dependencies), signal: stepSignal, maxArtifactBytes: maxArtifactBytes - artifactBytes,
        runTool: async (call: CompositeToolCall) => {
          const refuse = (reason: string): never => { toolRefusal = reason; throw new Error(reason) }
          stepSignal.throwIfAborted()
          const time = remaining()
          if (!runTool || step.permittedEffects?.every((effect) => effect !== 'isolated-local' && effect !== 'external-preview' && effect !== 'live-inspection' && effect !== 'live-mutation')) {
            return refuse('No host tool execution is permitted for this step.')
          }
          if (time <= 0 || processCount >= maxProcesses) return refuse('Composite process-start or wall-clock budget exceeded.')
          const outputLimit = Math.min(call.maxOutputBytes ?? maxOutputBytes, maxOutputBytes)
          if (!Number.isSafeInteger(call.timeoutMs) || call.timeoutMs <= 0 || !Number.isSafeInteger(outputLimit) || outputLimit <= 0) {
            return refuse('Invalid composite tool bounds.')
          }
          processCount++
          activeCalls++
          try {
            let run: Awaited<ReturnType<typeof runTool>>
            try {
              run = await runTool({
                ...call, argv: [...call.argv], signal: stepSignal, label: `${attemptNamespace}:${step.stepId}:${processCount}:${call.label}`,
                timeoutMs: Math.min(call.timeoutMs, time), maxOutputBytes: outputLimit,
              })
            } catch {
              return refuse(`Host tool launch failed for ${adapter.recipe ? call.label : step.stepId}; check the selected executable and policy.`)
            }
            if (run.exitCode === -1 || Buffer.byteLength(run.stdout) + Buffer.byteLength(run.stderr) > outputLimit) {
              return refuse('Composite tool did not complete within its output, time, or execution bounds.')
            }
            return run
          } finally {
            activeCalls--
          }
        },
      })
      const consume = adapter.recipe?.consume
      const executed = await raceWithSignal(Promise.resolve().then(() => {
        stepSignal.throwIfAborted()
        return consume ? consume(context, (slot) => {
          stepSignal.throwIfAborted()
          const artifact = dependencies.get(slot)
          if (!artifact) throw new Error('Host consumer requested an undeclared artifact slot.')
          const bytes = artifact.read()
          const { producerStepId, producerReceiptId, consumerInvocationId, sha256, path, byteLength } = artifact
          reads.set(slot, Object.freeze({ slot, producerStepId, producerReceiptId, consumerInvocationId, sha256, path, byteLength, attemptNamespace, method: 'host-in-process' }))
          return bytes
        }) : adapter.execute(context)
      }), stepSignal)
      stepSignal.throwIfAborted()
      if (remaining() <= 0) throw new Error('Composite wall-clock budget exhausted.')
      if (toolRefusal || activeCalls > 0) return stop(toolRefusal ?? 'Adapter returned with outstanding tool calls.', 'unavailable')
      const result = structuredClone(executed.result)
      const invalid = validateVerificationResult(result)
      if (!invalid.ok) throw new Error(invalid.reason)
      if (result.adapterId !== step.adapterId || result.adapterVersion !== adapter.version) throw new Error('Adapter result identity does not match the graph.')
      if (result.evidenceRefs.some((ref) => ref.consumerInvocationId || ref.producerReceiptId || ref.producerStepId)) {
        throw new Error('Adapter results cannot assert artifact receipt or invocation authority.')
      }
      const observedReads = Object.freeze([...reads.values()])
      if (result.outcome !== 'pass') {
        return { stepId: step.stepId, status: result.outcome, result, blockedReason: result.notice ?? 'Dependent step did not pass.', reads: observedReads }
      }
      if (reads.size !== dependencies.size) {
        return stop('Required artifact use was not observed by a trusted host consumer.', 'unavailable', observedReads)
      }
      const outputBytes = validateOutputs(step, executed.outputs)
      if (outputBytes > maxArtifactBytes - artifactBytes) throw new Error('Composite artifact byte budget exceeded during capture.')
      const producer = artifactStore.capture({
        stepId: step.stepId, revision: step.producerRevision ?? 'unversioned', attemptNamespace,
        outputs: executed.outputs,
      })
      artifactBytes += outputBytes
      stepSignal.throwIfAborted()
      if (remaining() <= 0) throw new Error('Composite wall-clock budget exhausted.')
      return { stepId: step.stepId, status: 'pass', result, producer, reads: observedReads }
    } catch (error) {
      const observed = Object.freeze([...reads.values()])
      if (ownController.signal.aborted || remaining() <= 0) return stop('Composite wall-clock budget exhausted.', 'timeout', observed)
      if (signal.aborted) return stop('Composite verification was cancelled.', 'cancelled', observed)
      return stop(toolRefusal ?? (error instanceof Error ? error.message : String(error)), toolRefusal ? 'unavailable' : 'fail', observed)
    } finally {
      stepController.abort()
    }
  }

  try {
    const pending = new Set(graph.steps.map((step) => step.stepId))
    while (pending.size > 0) {
      const cohort = graph.steps.filter((step) => pending.has(step.stepId) &&
        (step.dependsOnStepIds ?? []).every((dependency) => completed.has(dependency))).slice(0, maxConcurrentChecks)
      if (!cohort.length) throw new Error('Validated composite graph failed to produce a ready node.')
      const settled = await Promise.all(cohort.map((step) => {
        const failures = (step.dependsOnStepIds ?? []).filter((id) => completed.get(id)?.status !== 'pass')
        return failures.length === 0 ? executeStep(step) : blocked(step, `Blocked by upstream dependencies: ${failures.join(', ')}.`,
          'skip', adapters.get(step.adapterId)!.version, graph.recipeId)
      }))
      for (const outcome of settled) {
        completed.set(outcome.stepId, outcome)
        pending.delete(outcome.stepId)
      }
    }
  } finally {
    clearTimeout(deadline)
  }
  const steps = graph.steps.map((step) => Object.freeze(completed.get(step.stepId)!))
  return Object.freeze({ schemaVersion: 1, recipeId: graph.recipeId,
    outcome: steps.every((step) => step.status === 'pass') ? 'pass' : 'incomplete', steps: Object.freeze(steps) })
}
