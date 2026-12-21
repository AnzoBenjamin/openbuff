import { createHash } from 'node:crypto'
import type { VerificationCompositeStep } from '@codebuff/common/types/toolchain-verification'

const EFFECTS = new Set(['artifact-read', 'isolated-local', 'external-preview', 'live-inspection', 'live-mutation'])

export type CompositePlanOrder = Readonly<{
  steps: readonly VerificationCompositeStep[]
  byId: ReadonlyMap<string, VerificationCompositeStep>
  edges: ReadonlyMap<string, readonly string[]>
  recipeId: string
}>

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function safePart(value: string | undefined, label: string): string {
  if (typeof value !== 'string' || !ID.test(value)) throw new Error(`Invalid ${label}.`)
  return value
}

function safeSlot(value: string): string {
  const part = safePart(value, 'artifact slot or output key')
  if (part.endsWith('.') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) {
    throw new Error('Artifact paths may not use aliased or reserved names.')
  }
  return part
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\u0000-\u001f\u007f]/.test(value)
}

function frozenStep(step: VerificationCompositeStep): VerificationCompositeStep {
  return Object.freeze({
    stepId: step.stepId, adapterId: step.adapterId, targetRoot: step.targetRoot,
    ...(step.producerRevision !== undefined ? { producerRevision: step.producerRevision } : {}),
    ...(step.dependsOnStepIds !== undefined ? { dependsOnStepIds: Object.freeze([...step.dependsOnStepIds]) } : {}),
    ...(step.inputBindings !== undefined ? { inputBindings: Object.freeze(step.inputBindings.map((binding) => Object.freeze({
      slot: binding.slot, producerStepId: binding.producerStepId, outputKey: binding.outputKey, format: binding.format,
    }))) } : {}),
    ...(step.outputs !== undefined ? { outputs: Object.freeze(step.outputs.map((output) => Object.freeze({
      outputKey: output.outputKey, format: output.format,
      ...(output.schemaId !== undefined ? { schemaId: output.schemaId } : {}),
      ...(output.required !== undefined ? { required: output.required } : {}),
    }))) } : {}),
    ...(step.expectedConsumerStepIds !== undefined ? { expectedConsumerStepIds: Object.freeze([...step.expectedConsumerStepIds]) } : {}),
    ...(step.permittedEffects !== undefined ? { permittedEffects: Object.freeze([...step.permittedEffects]) } : {}),
  })
}

function sortedEdges(steps: readonly VerificationCompositeStep[]): Map<string, readonly string[]> {
  const edges = new Map<string, readonly string[]>()
  for (const step of steps) {
    const dependencies = (step.dependsOnStepIds ?? []).filter((id) => id !== step.stepId).sort()
    edges.set(step.stepId, Object.freeze([...new Set(dependencies)]))
  }
  return edges
}

function canonical(step: VerificationCompositeStep) {
  return {
    stepId: step.stepId,
    adapterId: step.adapterId,
    targetRoot: step.targetRoot,
    producerRevision: step.producerRevision,
    dependsOnStepIds: [...(step.dependsOnStepIds ?? [])].sort(),
    inputBindings: [...(step.inputBindings ?? [])].sort((a, b) => a.slot.localeCompare(b.slot)),
    outputs: [...(step.outputs ?? [])].sort((a, b) => a.outputKey.localeCompare(b.outputKey)),
    expectedConsumerStepIds: [...(step.expectedConsumerStepIds ?? [])].sort(),
    permittedEffects: [...(step.permittedEffects ?? [])].sort(),
  }
}

/** Exclusive graph validation. No adapter, tool, or checkout script is launched. */
export function validateCompositeVerificationSteps(input: {
  steps: readonly VerificationCompositeStep[]
  adapterVersions: Readonly<Record<string, string>>
  maxNodes?: number
  maxFanout?: number
}): { ok: true; value: CompositePlanOrder } | { ok: false; reason: string } {
  try {
    const byId = new Map<string, VerificationCompositeStep>()
    const outputs = new Map<string, string>()
    const stepPaths = new Set<string>()
    const maxNodes = input.maxNodes ?? 64
    const maxFanout = input.maxFanout ?? 32
    if (!Number.isSafeInteger(maxNodes) || maxNodes <= 0 || !Number.isSafeInteger(maxFanout) || maxFanout <= 0) {
      return { ok: false, reason: 'Composite graph bounds must be positive integers.' }
    }
    if (input.steps.length === 0 || input.steps.length > maxNodes) return { ok: false, reason: `Composite graph must contain between 1 and ${maxNodes} nodes.` }
    let edgeCount = 0
    const steps = input.steps.map((step) => {
      for (const field of ['dependsOnStepIds', 'inputBindings', 'outputs', 'expectedConsumerStepIds', 'permittedEffects'] as const) {
        if (step[field] !== undefined && !Array.isArray(step[field])) throw new Error(`Invalid composite ${field}.`)
      }
      return frozenStep(step)
    })
    for (const step of steps) {
      const stepPath = safeSlot(step.stepId).toLowerCase()
      safePart(step.adapterId, 'verification adapter ID')
      if (stepPaths.has(stepPath)) return { ok: false, reason: `Duplicate or aliased verification step "${step.stepId}".` }
      stepPaths.add(stepPath)
      if (!Object.hasOwn(input.adapterVersions, step.adapterId) || !text(input.adapterVersions[step.adapterId])) {
        return { ok: false, reason: `No registered adapter version is available for "${step.adapterId}".` }
      }
      if (step.producerRevision !== undefined) safePart(step.producerRevision, 'producer revision')
      if (!text(step.targetRoot)) return { ok: false, reason: `Invalid target root for "${step.stepId}".` }
      if (step.permittedEffects?.some((effect) => !EFFECTS.has(effect))) {
        return { ok: false, reason: `Invalid permitted effect for "${step.stepId}".` }
      }
      if (!step.outputs || step.outputs.length === 0) {
        return { ok: false, reason: `Verification step "${step.stepId}" declares no typed artifact output.` }
      }
      const localOutputs = new Set<string>()
      for (const output of step.outputs) {
        const key = safeSlot(output.outputKey).toLowerCase()
        if (!text(output.format) || (output.schemaId !== undefined && !text(output.schemaId)) ||
          (output.required !== undefined && typeof output.required !== 'boolean')) {
          return { ok: false, reason: `Invalid output format or schema for "${key}".` }
        }
        if (localOutputs.has(key)) return { ok: false, reason: `Duplicate output "${key}" for "${step.stepId}".` }
        localOutputs.add(key)
        const owner = outputs.get(key)
        if (owner) return { ok: false, reason: `Artifact "${key}" is produced by both "${owner}" and "${step.stepId}".` }
        outputs.set(key, step.stepId)
      }
      byId.set(step.stepId, step)
    }

    for (const step of steps) {
      const bindings = step.inputBindings ?? []
      const slots = new Set<string>()
      const dependencies = new Set(step.dependsOnStepIds ?? [])
      if (dependencies.size !== (step.dependsOnStepIds?.length ?? 0) || dependencies.has(step.stepId)) {
        return { ok: false, reason: `Step "${step.stepId}" has duplicate dependencies or depends on itself.` }
      }
      const boundDependencies = new Set<string>()
      for (const binding of bindings) {
        const slot = safeSlot(binding.slot).toLowerCase()
        if (slots.has(slot)) return { ok: false, reason: `Duplicate or aliased input slot "${binding.slot}" for "${step.stepId}".` }
        slots.add(slot)
        const producer = byId.get(binding.producerStepId)
        if (!producer) return { ok: false, reason: `Artifact "${binding.slot}" references unknown producer "${binding.producerStepId}".` }
        if (!dependencies.has(binding.producerStepId)) {
          return { ok: false, reason: `Artifact "${binding.slot}" has no explicit producer dependency in "${step.stepId}".` }
        }
        const output = producer.outputs?.find((candidate) => candidate.outputKey === binding.outputKey)
        if (!output || output.format !== binding.format) {
          return { ok: false, reason: `Artifact "${binding.slot}" has an incompatible declared format for "${binding.producerStepId}/${binding.outputKey}".` }
        }
        if (binding.producerStepId === step.stepId) return { ok: false, reason: `Step "${step.stepId}" consumes its own artifact "${binding.slot}".` }
        boundDependencies.add(binding.producerStepId)
        edgeCount++
      }
      const requiredConsumers = step.expectedConsumerStepIds ?? []
      if (new Set(requiredConsumers).size !== requiredConsumers.length) {
        return { ok: false, reason: `Step "${step.stepId}" has duplicate expected consumers.` }
      }
      for (const consumerId of requiredConsumers) {
        const consumer = byId.get(consumerId)
        if (!consumer) return { ok: false, reason: `Step "${step.stepId}" expects unknown consumer "${consumerId}".` }
        const consumed = consumer.inputBindings?.some((binding) => binding.producerStepId === step.stepId)
        if (!consumed || !(consumer.dependsOnStepIds ?? []).includes(step.stepId)) {
          return { ok: false, reason: `Expected consumer "${consumerId}" has no typed binding for outputs from "${step.stepId}".` }
        }
        edgeCount++
      }
      for (const dependent of step.dependsOnStepIds ?? []) {
        const producer = byId.get(dependent)
        if (!producer) return { ok: false, reason: `Step "${step.stepId}" depends on unknown step "${dependent}".` }
        if (!boundDependencies.has(dependent)) edgeCount++
      }
    }
    if (edgeCount > maxFanout) return { ok: false, reason: `Composite graph fan-out ${edgeCount} exceeds its ${maxFanout} budget.` }

    const ordered: VerificationCompositeStep[] = []
    const visiting = new Set<string>()
    const visited = new Set<string>()
    const visit = (stepId: string) => {
      if (visited.has(stepId)) return
      if (visiting.has(stepId)) throw new Error(`Composite verification graph contains a cycle through "${stepId}".`)
      visiting.add(stepId)
      for (const dependency of sortedEdges([byId.get(stepId)!]).get(stepId) ?? []) visit(dependency)
      visiting.delete(stepId)
      visited.add(stepId)
      ordered.push(byId.get(stepId)!)
    }
    for (const step of steps) visit(step.stepId)
    const edges = sortedEdges(steps)
    const identityInput = [...steps].sort((a, b) => a.stepId.localeCompare(b.stepId)).map(canonical)
    const usedAdapters = [...new Set(identityInput.map((step) => step.adapterId))].sort()
    const recipeId = createHash('sha256').update(JSON.stringify({
      schemaVersion: 1,
      steps: identityInput,
      adapterVersions: usedAdapters.map((id) => [id, input.adapterVersions[id]]),
    })).digest('hex')
    return { ok: true, value: Object.freeze({ steps: Object.freeze(ordered), byId, edges, recipeId }) }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}
