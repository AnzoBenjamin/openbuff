import { createHash } from 'node:crypto'
import type { VerificationCompositeStep } from '@codebuff/common/types/toolchain-verification'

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
  const normalized = value.replace(/\\/g, '/')
  if (!ID.test(normalized)) throw new Error('Invalid artifact slot, output key, or adapter ID.')
  return normalized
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
    ...step,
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
    const maxNodes = input.maxNodes ?? 64
    const maxFanout = input.maxFanout ?? 32
    if (!Number.isSafeInteger(maxNodes) || maxNodes <= 0 || !Number.isSafeInteger(maxFanout) || maxFanout <= 0) {
      return { ok: false, reason: 'Composite graph bounds must be positive integers.' }
    }
    if (input.steps.length === 0 || input.steps.length > maxNodes) return { ok: false, reason: `Composite graph must contain between 1 and ${maxNodes} nodes.` }
    let edgeCount = 0
    for (const step of input.steps) {
      safePart(step.stepId, 'verification step ID')
      safePart(step.adapterId, 'verification adapter ID')
      if (byId.has(step.stepId)) return { ok: false, reason: `Duplicate verification step "${step.stepId}".` }
      if (typeof input.adapterVersions[step.adapterId] !== 'string' || !input.adapterVersions[step.adapterId]) {
        return { ok: false, reason: `No registered adapter version is available for "${step.adapterId}".` }
      }
      if (step.producerRevision !== undefined && !safePart(step.producerRevision, 'producer revision')) {
        return { ok: false, reason: `Invalid producer revision for "${step.stepId}".` }
      }
      if (!step.targetRoot || /[\u0000-\u001f\u007f]/.test(step.targetRoot)) {
        return { ok: false, reason: `Invalid target root for "${step.stepId}".` }
      }
      if (!step.outputs || step.outputs.length === 0) {
        return { ok: false, reason: `Verification step "${step.stepId}" declares no typed artifact output.` }
      }
      const localOutputs = new Set<string>()
      for (const output of step.outputs) {
        const key = safeSlot(output.outputKey)
        if (!output.format || typeof output.schemaId === 'string' && !output.schemaId.trim()) {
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

    for (const step of input.steps) {
      const bindings = step.inputBindings ?? []
      const slots = new Set<string>()
      const dependencies = new Set<string>(step.dependsOnStepIds ?? [])
      if (dependencies.has(step.stepId)) return { ok: false, reason: `Step "${step.stepId}" depends on itself.` }
      for (const binding of bindings) {
        if (slots.has(binding.slot)) return { ok: false, reason: `Duplicate input slot "${binding.slot}" for "${step.stepId}".` }
        slots.add(binding.slot)
        safeSlot(binding.slot)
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
        dependencies.add(binding.producerStepId)
        edgeCount++
      }
      const requiredConsumers = step.expectedConsumerStepIds ?? []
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
    for (const step of input.steps) visit(step.stepId)
    const edges = sortedEdges(input.steps)
    const identityInput = ordered.map(canonical)
    const recipeId = createHash('sha256').update(JSON.stringify({
      schemaVersion: 1,
      steps: identityInput,
      adapterVersions: Object.fromEntries(Object.entries(input.adapterVersions).sort(([left], [right]) => left.localeCompare(right))),
    })).digest('hex')
    return { ok: true, value: Object.freeze({ steps: Object.freeze(ordered), byId, edges, recipeId }) }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}
