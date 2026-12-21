import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { VerificationCompositeStep } from '@codebuff/common/types/toolchain-verification'
import { createTerminalExecutionFixture, createRealExecutionProcessRecorder } from '../../../../__tests__/fixtures/b19-terminal-execution'
import { createVerificationArtifactStore } from '../../artifact-store'
import { executeCompositeVerificationPlan, type CompositeRunOutcome } from '../../composite-executor'
import { createCompositeToolRunner } from '../../composite-tool-runner'
import { createNativeCompositeAdapters } from '../composite-pilots'

const roots: string[] = []
afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true })
})

function pair(producer: string, consumer: string, artifactKey: string, format: string, slot: string, proofKey: string): VerificationCompositeStep[] {
  return [{
    stepId: producer, adapterId: producer, targetRoot: 'producer',
    producerRevision: 'rv1', outputs: [{ outputKey: artifactKey, format }], expectedConsumerStepIds: [consumer],
  }, {
    stepId: consumer, adapterId: consumer, targetRoot: 'consumer', producerRevision: 'rv2', dependsOnStepIds: [producer],
    inputBindings: [{ slot, producerStepId: producer, outputKey: artifactKey, format }],
    outputs: [{ outputKey: proofKey, format: 'consumer-proof-v1' }],
  }]
}

const ffi = pair('rust-ffi-producer', 'rust-c-consumer', 'ffi-staticlib', 'staticlib-archive-v1', 'libmath.a', 'ffi-proof')
const wasm = pair('rust-wasm-producer', 'typescript-wasm-consumer', 'wasm-module', 'wasm-v1', 'openbuff.wasm', 'wasm-proof')
const pyo3 = pair('rust-pyo3-producer', 'python-pyo3-consumer', 'python-extension', 'python-extension-v1', 'openbuff_pyo3.so', 'pyo3-proof')
const schema = pair('json-schema-producer', 'typescript-schema-consumer', 'schema', 'json-schema-draft2020-12', 'schema.json', 'client-proof')
const budgets = { wallClockMs: 120_000, maxOutputBytes: 64 * 1024, maxConcurrentChecks: 2, maxProcesses: 16 }

function observed(run: CompositeRunOutcome) {
  return run.steps.map(({ stepId, status, blockedReason, result }) => ({ stepId, status, reason: blockedReason ?? result.notice }))
}

async function execute(steps: VerificationCompositeStep[], tools: Parameters<typeof createNativeCompositeAdapters>[0]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tv01-native-'))
  roots.push(root)
  const recorder = createRealExecutionProcessRecorder()
  const host = createTerminalExecutionFixture({ projectRoot: root, spawn: recorder.spawn })
  try {
    const run = await executeCompositeVerificationPlan({
      steps, adapters: createNativeCompositeAdapters(tools), artifactStore: createVerificationArtifactStore(root),
      budgets, runTool: createCompositeToolRunner(host.context),
    })
    return { run, calls: recorder.calls }
  } finally {
    host.dispose()
  }
}

describe('TV-01 compiled fixtures and handoff coverage', () => {
  const rustCompiler = process.env.OPENBUFF_VERIFICATION_RUSTC
  const wasmSysroot = process.env.OPENBUFF_VERIFICATION_WASM_SYSROOT
  const requireNative = process.env.OPENBUFF_VERIFICATION_REQUIRE_NATIVE === '1'

  test('does not guess tools or block the independent in-host wire fixture', async () => {
    const { run, calls } = await execute([...ffi, ...wasm, ...pyo3, ...schema], {})
    expect(observed(run).map(({ status }) => status)).toEqual(['unavailable', 'skip', 'unavailable', 'skip', 'unavailable', 'skip', 'pass', 'pass'])
    expect(calls).toHaveLength(0)
    expect(run.steps.at(-1)?.result.toolchainVersion).toBe('host-schema-wire-fixture')
  })

  test.skipIf(!rustCompiler && !requireNative)('builds a real Rust archive but grants no C handoff without observation', async () => {
    expect(rustCompiler && path.isAbsolute(rustCompiler)).toBe(true)
    const { run, calls } = await execute([...ffi, ...schema], { rustCompiler })
    expect(observed(run)).toMatchObject([
      { stepId: 'rust-ffi-producer', status: 'pass' },
      { stepId: 'rust-c-consumer', status: 'unavailable', reason: 'No host-instrumented consumer is available for this pilot.' },
      { stepId: 'json-schema-producer', status: 'pass' },
      { stepId: 'typescript-schema-consumer', status: 'pass' },
    ])
    const artifact = run.steps[0]!.producer!.outputs[0]!
    expect(fs.readFileSync(artifact.contentPath).subarray(0, 8).toString()).toBe('!<arch>\n')
    expect(run.steps[1]?.reads).toEqual([])
    expect(calls.find((call) => call.argv.includes('--crate-type=staticlib'))).toMatchObject({
      executable: fs.realpathSync(rustCompiler!), spawnObserved: true,
    })
  }, 130_000)

  test.skipIf(!wasmSysroot && !requireNative)('uses real compiled Rust WASM bytes in the host runtime', async () => {
    expect(wasmSysroot && path.isAbsolute(wasmSysroot)).toBe(true)
    expect(rustCompiler && path.isAbsolute(rustCompiler)).toBe(true)
    const { run, calls } = await execute(wasm, { rustCompiler, wasmSysroot })
    expect(observed(run)).toMatchObject([{ status: 'pass' }, { status: 'pass' }])
    const receipt = run.steps[0]!.producer!
    const artifact = receipt.outputs[0]!
    expect(run.steps[1]?.reads[0]).toMatchObject({
      method: 'host-in-process', producerReceiptId: receipt.receiptId, sha256: artifact.sha256, byteLength: artifact.byteLength,
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.argv).toContain('--target=wasm32-unknown-unknown')
  }, 130_000)
})
