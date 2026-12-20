import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createVerificationAdapterRegistry } from '../adapter-registry'
import { createCompositeToolRunner } from '../composite-tool-runner'
import { createTerminalExecutionFixture, createRealExecutionProcessRecorder } from '../../../__tests__/fixtures/b19-terminal-execution'
import { createToolchainVerificationService } from '../verification-service'
import { createNativeCompositeAdapters } from '../pilots/composite-pilots'
import type { VerificationCompositeStep } from '@codebuff/common/types/toolchain-verification'

const steps: VerificationCompositeStep[] = [
  {
    stepId: 'schema', adapterId: 'json-schema-producer', targetRoot: 'schema',
    outputs: [{ outputKey: 'schema', format: 'json-schema-draft2020-12' }], expectedConsumerStepIds: ['consumer'],
  },
  {
    stepId: 'consumer', adapterId: 'typescript-schema-consumer', targetRoot: 'client',
    dependsOnStepIds: ['schema'],
    inputBindings: [{ slot: 'schema.json', producerStepId: 'schema', outputKey: 'schema', format: 'json-schema-draft2020-12' }],
    outputs: [{ outputKey: 'client-proof', format: 'consumer-proof-v1' }],
  }]

describe('TV-01 SDK discovery and composite integration', () => {
  test('selects nested owners without executing discovery and runs reviewed adapters only', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv01-service-'))
    try {
      const service = createToolchainVerificationService({
        registry: createVerificationAdapterRegistry(), evidenceDir: root, scratchRoot: root,
        supportedProfiles: ['native-sandbox'],
        inventory: [{ path: 'Cargo.lock', kind: 'file' }, { path: 'nested/Cargo.toml', kind: 'file' }],
        compositeAdapters: createNativeCompositeAdapters({ typescriptRuntime: process.execPath }),
      })
      const discovery = await service.discoverTarget({
        projectRoot: root, targetPath: 'nested/src/lib.rs', descriptorId: 'language.rust',
      })
      expect(discovery).toMatchObject({ status: 'selected', root: 'nested', lockfiles: ['Cargo.lock'], policy: { status: 'unadmitted' } })
      expect(discovery.coverage.status).toBe('discovery-only')

      const host = (() => {
        const recorder = createRealExecutionProcessRecorder()
        return createTerminalExecutionFixture({ projectRoot: root, spawn: recorder.spawn })
      })()
      const runner = createCompositeToolRunner(host.context)
      try {
        const outcome = await service.verifyComposite({ steps, runTool: runner })
        expect(outcome.outcome).toBe('pass')
        expect(outcome.steps.map((step) => step.status)).toEqual(['pass', 'pass'])
        expect(outcome.steps[1]?.reads.length).toBe(1)
      } finally {
        host.dispose()
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test('refuses composite execution without reviewed host adapters', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv01-service-refused-'))
    try {
      const service = createToolchainVerificationService({
        registry: createVerificationAdapterRegistry(), evidenceDir: root, scratchRoot: root,
        supportedProfiles: ['native-sandbox'], inventory: [],
      })
      await expect(service.verifyComposite({ steps, runTool: async () => ({ exitCode: 0, stdout: '', stderr: '' }) })).rejects.toThrow('No reviewed composite adapters')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
