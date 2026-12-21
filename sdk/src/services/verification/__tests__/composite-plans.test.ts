import { describe, expect, test } from 'bun:test'

import type { VerificationCompositeStep } from '@codebuff/common/types/toolchain-verification'
import { validateCompositeVerificationSteps } from '../composite-plans'

const versions = { 'schema-producer': '1.0.0', 'client-consumer': '2.0.0' }
function steps(): VerificationCompositeStep[] {
  return [
    {
      stepId: 'client', adapterId: 'client-consumer', targetRoot: 'client/src',
      dependsOnStepIds: ['schema'],
      inputBindings: [{ slot: 'types.json', producerStepId: 'schema', outputKey: 'types', format: 'json-schema-draft2020-12' }],
      outputs: [{ outputKey: 'consumer-receipt', format: 'consumer-proof-v1' }],
      producerRevision: 'rv1',
    },
    {
      stepId: 'schema', adapterId: 'schema-producer', targetRoot: 'schema',
      outputs: [{ outputKey: 'types', format: 'json-schema-draft2020-12', schemaId: 'Example/1' }],
      producerRevision: 'rv2', expectedConsumerStepIds: ['client'],
    },
  ]
}

const validate = (input = steps(), maxFanout?: number) =>
  validateCompositeVerificationSteps({ steps: input, adapterVersions: versions, ...(maxFanout ? { maxFanout } : {}) })

describe('TV-01 composite graph validation', () => {
  test('topologically orders valid typed producer/consumer definitions and freezes identity', () => {
    const result = validate()
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.steps.map((step) => step.stepId)).toEqual(['schema', 'client'])
      expect(result.value.recipeId).toMatch(/^[a-f0-9]{64}$/)
      expect(validate().ok).toBe(true)
    }
  })

  test.each([
    ['duplicate outputs', false],
    ['missing producer', false],
    ['duplicate bindings', false],
    ['unsafe slots', false],
    ['cycles', false],
    ['unknown adapters', false],
    ['unknown expected consumers', false],
  ])('rejects %s before execution', (_name, expected) => {
    const base = steps()
    if (_name === 'duplicate outputs') {
      base.push({ stepId: 'other', adapterId: 'schema-producer', targetRoot: 'other', outputs: [{ outputKey: 'types', format: 'json-schema-draft2020-12' }] })
    } else if (_name === 'missing producer') {
      base[0] = { ...base[0]!, inputBindings: [{ slot: 'types.json', producerStepId: 'absent', outputKey: 'types', format: 'json-schema-draft2020-12' }] }
    } else if (_name === 'duplicate bindings') {
      base[0] = { ...base[0]!, inputBindings: [base[0]!.inputBindings![0]!, base[0]!.inputBindings![0]!] }
    } else if (_name === 'unsafe slots') {
      base[0] = { ...base[0]!, inputBindings: [{ ...base[0]!.inputBindings![0]!, slot: '../escape' }] }
    } else if (_name === 'cycles') {
      const cycle = steps()
      cycle[0] = { ...cycle[0]!, dependsOnStepIds: ['schema', 'client'] }
      expect(validate(cycle).ok).toBe(false)
      return
    } else if (_name === 'unknown adapters') {
      expect(validateCompositeVerificationSteps({ steps: base, adapterVersions: {} }).ok).toBe(false)
      return
    } else if (_name === 'unknown expected consumers') {
      base[1] = { ...base[1]!, expectedConsumerStepIds: ['absent'] }
    }
    expect(validate(base).ok).toBe(expected)
  })

  test('canonicalizes graph order and excludes unrelated registered versions from recipe identity', () => {
    const first = validate()
    const second = validateCompositeVerificationSteps({
      steps: steps().reverse().map((step) => ({ ...step, dependsOnStepIds: step.dependsOnStepIds ?? [] })),
      adapterVersions: { ...versions, unrelated: '3' },
    })
    expect(first.ok && second.ok && first.value.recipeId === second.value.recipeId).toBe(true)
  })

  test('enforces maximum fan-out before scheduling', () => {
    expect(validate(steps(), 1).ok).toBe(false)
  })
})
