import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createVerificationArtifactStore } from '../artifact-store'
import { executeCompositeVerificationPlan, type CompositeAdapter } from '../composite-executor'
import { TOOLCHAIN_VERIFICATION_SCHEMA_VERSION, type VerificationCompositeStep, type VerificationResult } from '@codebuff/common/types/toolchain-verification'

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tv01-unit-composite-'))

const result = (stepId: string, outcome: VerificationResult['outcome'] = 'pass'): VerificationResult => ({
  schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  resultId: `res-${stepId}`,
  planId: 'composite',
  adapterId: 'text',
  adapterVersion: '1.0.0',
  toolchainVersion: 'fixture',
  projectRoot: 'fixture',
  scope: stepId,
  inputManifestHash: 'f'.repeat(64),
  outcome,
  freshness: 'fresh',
  claimKind: 'check',
  parserComplete: outcome === 'pass',
  payload: { kind: 'executed-cases', requiredCases: 1, executedCases: 1, passedCases: outcome === 'pass' ? 1 : 0, failedCases: outcome === 'pass' ? 0 : 1, skippedCases: 0 },
  evidenceRefs: [],
})

function graph(): VerificationCompositeStep[] {
  return [
    {
      stepId: 'consume-a', adapterId: 'text', targetRoot: 'consume',
      producerRevision: 'rv1', dependsOnStepIds: ['a'],
      inputBindings: [{ slot: 'a.txt', producerStepId: 'a', outputKey: 'a-artifact', format: 'text/plain' }],
      outputs: [{ outputKey: 'consumed', format: 'consumer-proof-v1' }],
    },
    {
      stepId: 'a', adapterId: 'text', targetRoot: 'a', producerRevision: 'rv1',
      outputs: [{ outputKey: 'a-artifact', format: 'text/plain' }], expectedConsumerStepIds: ['consume-a'],
    },
    {
      stepId: 'b', adapterId: 'text', targetRoot: 'b', producerRevision: 'rv1',
      outputs: [{ outputKey: 'b-artifact', format: 'text/plain' }],
    },
  ]
}

describe('TV-01 composite execution controls', () => {
  test('runs independent producers concurrently, blocks a missing read, and preserves good independent work', async () => {
    const executions: string[] = []
    let release!: () => void
    const both = new Promise<void>((resolve) => { release = resolve })
    let skippedRead = false
    const adapter: CompositeAdapter = {
      id: 'text', version: '1.0.0',
      execute: async ({ step, inputs }) => {
        if (step.stepId === 'a' || step.stepId === 'b') {
          executions.push(step.stepId)
          if (executions.length === 2) release()
          await Promise.race([both, new Promise((_, reject) => setTimeout(() => reject(new Error('Producers were serialized')), 50))])
          return { result: result(step.stepId), outputs: [{ outputKey: `${step.stepId}-artifact`, format: 'text/plain', content: step.stepId }] }
        }
        if (step.stepId === 'consume-a') {
          skippedRead = inputs.get('a.txt')!.readCount() > 0
          return { result: result(step.stepId), outputs: [{ outputKey: 'consumed', format: 'consumer-proof-v1', content: 'not run' }] }
        }
        inputs.get('a.txt')!.read()
        return { result: result(step.stepId), outputs: [{ outputKey: 'consumed', format: 'consumer-proof-v1', content: 'observed' }] }
      },
    }
    const output = await executeCompositeVerificationPlan({
      steps: graph(), adapters: { text: adapter },
      artifactStore: createVerificationArtifactStore(scratchRoot),
      budgets: { wallClockMs: 2_000, maxOutputBytes: 1024, maxConcurrentChecks: 2 },
    })
    expect([...executions].sort()).toEqual(['a', 'b'])
    expect(output.outcome).toBe('incomplete')
    expect(output.steps.find((step) => step.stepId === 'consume-a')).toMatchObject({ status: 'unavailable', reads: [] })
    expect(output.steps.find((step) => step.stepId === 'b')?.status).toBe('pass')
    expect(skippedRead).toBe(false)
  })

  test('an adapter read and echoed digest do not attest consumption', async () => {
    const adapter: CompositeAdapter = {
      id: 'text', version: '1.0.0',
      execute: async ({ step, inputs }) => {
        if (step.stepId === 'a' || step.stepId === 'b') {
          return { result: result(step.stepId), outputs: [{ outputKey: `${step.stepId}-artifact`, format: 'text/plain', content: step.stepId }] }
        }
        const artifact = inputs.get('a.txt')!
        expect(artifact.read().toString()).toBe('a')
        return { result: result(step.stepId), outputs: [{ outputKey: 'consumed', format: 'consumer-proof-v1', content: artifact.sha256 }] }
      },
    }
    const output = await executeCompositeVerificationPlan({
      steps: graph(), adapters: { text: adapter },
      artifactStore: createVerificationArtifactStore(scratchRoot),
      budgets: { wallClockMs: 2_000, maxOutputBytes: 1024 },
    })
    expect(output.outcome).toBe('incomplete')
    expect(output.steps.find((step) => step.stepId === 'consume-a')).toMatchObject({ status: 'unavailable', reads: [] })
    expect(output.steps.find((step) => step.stepId === 'b')?.status).toBe('pass')
  })

  test.each(['extra', 'duplicate', 'oversized'])('rejects %s output without poisoning an independent branch', async (kind) => {
    const adapter: CompositeAdapter = {
      id: 'text', version: '1.0.0',
      execute: async ({ step }) => {
        const output = { outputKey: `${step.stepId}-artifact`, format: 'text/plain', content: 'ok' }
        return {
          result: result(step.stepId),
          outputs: step.stepId !== 'a' ? [output] : kind === 'extra' ? [output, { ...output, outputKey: 'extra' }]
            : kind === 'duplicate' ? [output, output] : [{ ...output, content: 'too many bytes' }],
        }
      },
    }
    const run = await executeCompositeVerificationPlan({
      steps: graph(), adapters: { text: adapter }, artifactStore: createVerificationArtifactStore(scratchRoot),
      budgets: { wallClockMs: 2_000, maxOutputBytes: 1024, maxArtifactBytes: 4, maxConcurrentChecks: 1 },
    })
    expect(run.steps.find((step) => step.stepId === 'a')).toMatchObject({ status: 'fail' })
    expect(run.steps.find((step) => step.stepId === 'a')?.producer).toBeUndefined()
    expect(run.steps.find((step) => step.stepId === 'consume-a')?.status).toBe('skip')
    expect(run.steps.find((step) => step.stepId === 'b')?.status).toBe('pass')
  })

  test('freezes the graph, adapter table, and budgets before scheduling', async () => {
    const steps = graph()
    const budget = { wallClockMs: 2_000, maxOutputBytes: 1024, maxArtifactBytes: 4 }
    let replacementCalled = false
    const adapter: CompositeAdapter = {
      id: 'text', version: '1.0.0',
      execute: async ({ step }) => {
        expect(Object.isFrozen(step.outputs?.[0])).toBe(true)
        return { result: result(step.stepId), outputs: [{ outputKey: `${step.stepId}-artifact`, format: 'text/plain', content: 'toolarge' }] }
      },
    }
    const adapters = { text: adapter }
    const run = executeCompositeVerificationPlan({ steps, adapters, artifactStore: createVerificationArtifactStore(scratchRoot), budgets: budget })
    steps.splice(0)
    adapters.text = { ...adapter, execute: async () => { replacementCalled = true; throw new Error('replacement') } }
    budget.maxArtifactBytes = 100
    const output = await run
    expect(replacementCalled).toBe(false)
    expect(output.steps.map((step) => [step.stepId, step.status])).toEqual([['a', 'fail'], ['consume-a', 'skip'], ['b', 'fail']])
  })

  test('rejects substituted artifact bytes even when the filename still matches', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv01-stale-artifact-'))
    const store = createVerificationArtifactStore(root)
    const producer = store.capture({ stepId: 'producer', revision: 'rv1', outputs: [{ outputKey: 'library', format: 'staticlib', content: 'correct' }] })
    const artifact = producer.outputs[0]!
    fs.chmodSync(artifact.contentPath, 0o600)
    fs.writeFileSync(artifact.contentPath, 'stale same name')
    fs.chmodSync(artifact.contentPath, 0o400)
    expect(() => store.materialize({
      producer,
      binding: { slot: 'library', producerStepId: 'producer', outputKey: 'library', format: 'staticlib' },
      consumerStepId: 'consumer', destinationNamespace: 'attempt',
    })).toThrow('digest')
  })

  test('cancels owned work and leaves dependent claims blocked', async () => {
    const controller = new AbortController()
    const adapter: CompositeAdapter = {
      id: 'text', version: '1.0.0',
      execute: async ({ step }) => {
        if (step.stepId === 'a') {
          controller.abort(new Error('operator cancelled'))
          throw new Error('cancelled')
        }
        return { result: result(step.stepId), outputs: [{ outputKey: 'b-artifact', format: 'text/plain', content: 'independent' }] }
      },
    }
    const output = await executeCompositeVerificationPlan({
      steps: graph(), adapters: { text: adapter },
      artifactStore: createVerificationArtifactStore(scratchRoot), signal: controller.signal,
      budgets: { wallClockMs: 2_000, maxOutputBytes: 1024 },
    })
    expect(output.outcome).toBe('incomplete')
    expect(output.steps.find((step) => step.stepId === 'a')?.status).toBe('cancelled')
    expect(output.steps.find((step) => step.stepId === 'consume-a')?.status).toBe('skip')
  })

  test('expires an adapter that exceeds the wall-clock budget and blocks its downstream claim', async () => {
    const adapter: CompositeAdapter = {
      id: 'text', version: '1.0.0',
      execute: async ({ signal }) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 100)
          signal.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(signal.reason ?? new Error('cancelled'))
          }, { once: true })
        })
        return { result: result('a'), outputs: [{ outputKey: 'a-artifact', format: 'text/plain', content: 'a' }] }
      },
    }
    const output = await executeCompositeVerificationPlan({
      steps: graph().filter((step) => step.stepId !== 'b'),
      adapters: { text: adapter },
      artifactStore: createVerificationArtifactStore(scratchRoot),
      budgets: { wallClockMs: 10, maxOutputBytes: 1024, maxConcurrentChecks: 1 },
    })
    expect(output.steps.find((step) => step.stepId === 'a')?.status).toBe('timeout')
    expect(output.steps.find((step) => step.stepId === 'a')?.result.notice).toContain('wall-clock')
    expect(output.steps.find((step) => step.stepId === 'consume-a')?.status).toBe('skip')
  })
})
