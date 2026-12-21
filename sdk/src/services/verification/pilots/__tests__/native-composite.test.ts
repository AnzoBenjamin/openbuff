import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { VerificationCompositeStep } from '@codebuff/common/types/toolchain-verification'
import { createTerminalExecutionFixture, createRealExecutionProcessRecorder } from '../../../../__tests__/fixtures/b19-terminal-execution'
import { createVerificationArtifactStore } from '../../artifact-store'
import { executeCompositeVerificationPlan } from '../../composite-executor'
import { createCompositeToolRunner } from '../../composite-tool-runner'
import { createNativeCompositeAdapters } from '../composite-pilots'

const hosts: ReturnType<typeof createTerminalExecutionFixture>[] = []
const roots: string[] = []
afterEach(() => {
  while (hosts.length) hosts.pop()!.dispose()
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true })
})

function pair(params: {
  producer: string
  consumer: string
  artifactKey: string
  format: string
  slot: string
  proofKey: string
}): VerificationCompositeStep[] {
    return [{
      stepId: params.producer, adapterId: params.producer, targetRoot: 'producer',
      producerRevision: 'rv1', outputs: [{ outputKey: params.artifactKey, format: params.format }], expectedConsumerStepIds: [params.consumer],
    }, {
      stepId: params.consumer, adapterId: params.consumer, targetRoot: 'consumer',
      producerRevision: 'rv2', dependsOnStepIds: [params.producer],
      inputBindings: [{ slot: params.slot, producerStepId: params.producer, outputKey: params.artifactKey, format: params.format }],
      outputs: [{ outputKey: params.proofKey, format: 'consumer-proof-v1' }],
    }]
}

const nativeSteps: VerificationCompositeStep[] = [
  ...pair({ producer: 'rust-ffi-producer', consumer: 'rust-c-consumer', artifactKey: 'ffi-staticlib', format: 'staticlib-archive-v1', slot: 'libmath.a', proofKey: 'ffi-proof' }),
  ...pair({ producer: 'rust-wasm-producer', consumer: 'typescript-wasm-consumer', artifactKey: 'wasm-module', format: 'wasm-v1', slot: 'openbuff.wasm', proofKey: 'wasm-proof' }),
  ...pair({ producer: 'rust-pyo3-producer', consumer: 'python-pyo3-consumer', artifactKey: 'python-extension', format: 'python-extension-v1', slot: 'openbuff_pyo3.so', proofKey: 'pyo3-proof' }),
  ...pair({ producer: 'json-schema-producer', consumer: 'typescript-schema-consumer', artifactKey: 'schema', format: 'json-schema-draft2020-12', slot: 'schema.json', proofKey: 'client-proof' }),
]

describe('TV-01 verified native composite handoffs', () => {
  const rustCompiler = process.env.OPENBUFF_VERIFICATION_RUSTC ?? Bun.which('rustc') ?? undefined
  const cCompiler = Bun.which('gcc') ?? undefined
  const pythonRuntime = Bun.which('python3') ?? undefined
  const optionalProfile = {
    wasmSysroot: process.env.OPENBUFF_VERIFICATION_WASM_SYSROOT,
    pyo3Root: process.env.OPENBUFF_VERIFICATION_PYO3_ROOT,
    pyo3SourceDirectory: process.env.OPENBUFF_VERIFICATION_PYO3_SOURCE_DIR,
  }

  test.skipIf(!rustCompiler || !cCompiler)('links a real Rust static library into C, runs a generated schema client, and blocks missing engines', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv01-native-'))
    roots.push(root)
    const recorder = createRealExecutionProcessRecorder()
    const host = createTerminalExecutionFixture({ projectRoot: root, spawn: recorder.spawn })
    hosts.push(host)
    const adapters = createNativeCompositeAdapters({
      rustCompiler,
      cCompiler,
      typescriptRuntime: process.execPath,
      pythonRuntime,
    })
    const run = await executeCompositeVerificationPlan({
      steps: nativeSteps,
      adapters,
      artifactStore: createVerificationArtifactStore(root),
      budgets: { wallClockMs: 120_000, maxOutputBytes: 64 * 1024, maxConcurrentChecks: 2, maxProcesses: 16 },
      runTool: createCompositeToolRunner(host.context),
    })

    const byId = new Map(run.steps.map((step) => [step.stepId, step]))
    expect(byId.get('rust-ffi-producer')?.status).toBe('pass')
    expect(byId.get('rust-c-consumer')?.status).toBe('pass')
    expect(byId.get('json-schema-producer')?.status).toBe('pass')
    expect(byId.get('typescript-schema-consumer')?.status).toBe('pass')
    expect(byId.get('rust-wasm-producer')?.status).toBe('unavailable')
    expect(byId.get('typescript-wasm-consumer')?.status).toBe('skip')
    expect(byId.get('rust-pyo3-producer')?.status).toBe('unavailable')
    expect(byId.get('python-pyo3-consumer')?.status).toBe('skip')
    expect(run.outcome).toBe('incomplete')

    const ffiConsumer = byId.get('rust-c-consumer')!
    expect(ffiConsumer.reads[0]?.producerReceiptId).toBe(byId.get('rust-ffi-producer')!.producer!.receiptId)
    expect(ffiConsumer.reads[0]?.sha256).toBe(byId.get('rust-ffi-producer')!.producer!.outputs[0]!.sha256)
    expect(recorder.calls.some((call) => call.executable.endsWith('/bin/rustc') && call.argv.includes('--crate-type=staticlib'))).toBe(true)
    const linked = recorder.calls.find((call) => call.executable === '/usr/bin/gcc' && call.argv.includes('-std=c11'))
    expect(linked).toBeDefined()
    expect(linked!.spawnObserved).toBe(true)
    expect(recorder.calls.some((call) => call.argv.some((argument) => argument.endsWith('client.mjs')))).toBe(true)
  }, 130_000)

  test.skipIf(!rustCompiler || !pythonRuntime || !optionalProfile.wasmSysroot || !optionalProfile.pyo3Root || !optionalProfile.pyo3SourceDirectory)('runs real Rust→WASM and Rust→Python consumers with qualified local dependencies', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv01-optional-engines-'))
    roots.push(root)
    const recorder = createRealExecutionProcessRecorder()
    const host = createTerminalExecutionFixture({ projectRoot: root, spawn: recorder.spawn })
    hosts.push(host)
    const adapters = createNativeCompositeAdapters({
      rustCompiler,
      cCompiler,
      typescriptRuntime: process.execPath,
      pythonRuntime,
      ...optionalProfile,
    })
    const run = await executeCompositeVerificationPlan({
      steps: nativeSteps,
      adapters,
      artifactStore: createVerificationArtifactStore(root),
      budgets: { wallClockMs: 120_000, maxOutputBytes: 64 * 1024, maxConcurrentChecks: 2, maxProcesses: 16 },
      runTool: createCompositeToolRunner(host.context),
    })
    const byId = new Map(run.steps.map((step) => [step.stepId, step]))
    expect(byId.get('rust-wasm-producer')?.status).toBe('pass')
    expect(byId.get('typescript-wasm-consumer')?.status).toBe('pass')
    expect(byId.get('rust-pyo3-producer')?.status).toBe('pass')
    expect(byId.get('python-pyo3-consumer')?.status).toBe('pass')
    expect(run.outcome).toBe('pass')
    for (const consumerId of ['rust-c-consumer', 'typescript-wasm-consumer', 'python-pyo3-consumer', 'typescript-schema-consumer']) {
      expect(byId.get(consumerId)?.reads).toHaveLength(1)
    }
    expect(recorder.calls.some((call) => call.executable.endsWith('/cargo') && call.argv.includes('generate-lockfile') && call.argv.includes('--offline'))).toBe(true)
    expect(recorder.calls.some((call) => call.executable.endsWith('/cargo') && call.argv.includes('generate-lockfile') && call.argv.includes('--offline'))).toBe(true)
    expect(recorder.calls.some((call) => call.executable.endsWith('/cargo') && call.argv.includes('rustc') && call.argv.includes('--locked') && call.argv.includes('--offline'))).toBe(true)
    const pythonExecutable = fs.realpathSync(pythonRuntime!)
    expect(recorder.calls.some((call) => call.executable === pythonExecutable && call.argv.some((argument) => argument.endsWith('consumer.py')))).toBe(true)
  }, 130_000)
})
