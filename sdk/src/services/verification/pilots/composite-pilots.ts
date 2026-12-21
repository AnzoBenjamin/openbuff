import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

import type { CompositeAdapter, CompositeAdapterContext } from '../composite-executor'
import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationOutcome,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

export type CompositeNativeTools = Readonly<{
  rustCompiler?: string
  cCompiler?: string
  typescriptRuntime?: string
  /** Explicitly reviewed local Cargo source directory for offline PyO3 dependencies. */
  pyo3SourceDirectory?: string
  /** Host-selected sysroot for an existing Rust WASM standard library. */
  wasmSysroot?: string
  pythonRuntime?: string
  /** Explicit, locally reviewed PyO3 source root. No dependency download is allowed. */
  pyo3Root?: string
}>

type NativeRecipe = Readonly<{
  outputKey: string
  format: string
  schemaId?: string
  effect: 'artifact-read' | 'isolated-local'
  input?: Readonly<{ slot: string; producerAdapterId: string; outputKey: string; format: string }>
  consume?: (context: CompositeAdapterContext, read: (slot: string) => Buffer) => ReturnType<CompositeAdapter['execute']>
  /** A supported host runner must complete a call carrying each staged path. */
  requiresArtifactPathInCompletedToolCall?: boolean
}>

// Registration by object identity, not adapter names, metadata, or checkout code.
const nativeRecipes = new WeakMap<CompositeAdapter, NativeRecipe>()
export const getNativeCompositeRecipe = (adapter: CompositeAdapter): NativeRecipe | undefined => nativeRecipes.get(adapter)

function pilotResult(context: CompositeAdapterContext, outcome: VerificationOutcome, toolchainVersion: string, notice?: string): VerificationResult {
  return {
    schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
    resultId: `pilot-${context.step.stepId}`,
    planId: 'composite',
    adapterId: context.step.adapterId,
    adapterVersion: '1.0.0',
    toolchainVersion,
    projectRoot: context.step.targetRoot,
    scope: context.step.stepId,
    inputManifestHash: createHash('sha256').update(`${context.step.stepId}:${toolchainVersion}`).digest('hex'),
    outcome,
    freshness: 'fresh',
    claimKind: 'check',
    parserComplete: outcome === 'pass',
    payload: outcome === 'pass'
      ? { kind: 'executed-cases', requiredCases: 1, executedCases: 1, passedCases: 1, failedCases: 0, skippedCases: 0, caseIds: [context.step.stepId] }
      : { kind: 'diagnostics', items: [{ file: context.step.targetRoot, line: 1, severity: 'info', message: notice ?? outcome }], truncated: false },
    evidenceRefs: [],
    ...(notice ? { notice } : {}),
  }
}

function unavailable(context: CompositeAdapterContext, reason: string) {
  return { result: pilotResult(context, 'unavailable', 'unavailable', reason), outputs: [] }
}

function failed(context: CompositeAdapterContext, stage: string, reason: string) {
  return { result: pilotResult(context, 'fail', stage, reason), outputs: [] }
}

function writeFixture(directory: string, name: string, content: string): void {
  fs.writeFileSync(path.join(directory, name), content, { mode: 0o600, flag: 'wx' })
}

async function withFixture<T>(effect: (directory: string) => Promise<T>): Promise<T> {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-composite-')))
  try {
    return await effect(directory)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

const RUST_ADD = `#[no_mangle]
pub extern "C" fn openbuff_add(left: i32, right: i32) -> i32 { left + right }
`

const PYO3_ADD = `use pyo3::prelude::*;
#[pyfunction]
fn openbuff_add(left: i32, right: i32) -> i32 { left + right }
#[pymodule]
fn openbuff_pyo3(_py: Python, module: &Bound<'_, PyModule>) -> PyResult<()> {
    module.add_function(wrap_pyfunction!(openbuff_add, module)?)?;
    Ok(())
}
`

export const PYO3_FIXTURE_RECIPE = Object.freeze({
  id: 'rust-pyo3-python-v1',
  manifest: `[package]
name = "openbuff-pyo3-pilot"
version = "0.0.0"
edition = "2021"

[lib]
name = "openbuff_pyo3"
crate-type = ["cdylib"]

[dependencies]
pyo3 = { path = "pyo3", features = ["extension-module"] }
`,
  libSource: PYO3_ADD,
})

const SCHEMA_DIALECT = 'https://json-schema.org/draft/2020-12/schema'
const SCHEMA = JSON.stringify({
  $schema: SCHEMA_DIALECT, $id: 'Example/1', title: 'AddInput', type: 'object',
  required: ['left', 'right'], properties: { left: { type: 'integer' }, right: { type: 'integer' } },
  additionalProperties: false,
})

function artifactBytes(context: CompositeAdapterContext, file: string): Buffer {
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || (context.maxArtifactBytes !== undefined && stat.size > context.maxArtifactBytes)) {
    throw new Error('Compiled fixture is not a regular artifact within its byte budget.')
  }
  return fs.readFileSync(file)
}

function resultWithOutput(context: CompositeAdapterContext, recipe: NativeRecipe, version: string, content: Buffer | string) {
  const { outputKey, format } = recipe
  const schemaId = context.step.outputs?.[0]?.schemaId
  return { result: pilotResult(context, 'pass', version), outputs: [{ outputKey, format, schemaId, content }] }
}

/** Fixed wire fixture, not a general JSON Schema validator or a TypeScript compiler. */
function wireEncoder(bytes: Buffer): (value: Record<string, unknown>) => string {
  const schema = JSON.parse(bytes.toString('utf8'))
  if (schema?.$schema !== SCHEMA_DIALECT || schema.$id !== 'Example/1' || schema.type !== 'object' ||
    schema.additionalProperties !== false || !Array.isArray(schema.required) || !schema.properties ||
    Object.keys(schema.properties).length !== 2 || schema.required.length !== 2 ||
    !['left', 'right'].every((name) => schema.required.includes(name) && schema.properties[name]?.type === 'integer')) {
    throw new Error('The staged schema does not match the supported wire fixture.')
  }
  const fields: string[] = [...schema.required]
  return (value) => {
    if (Object.keys(value).length !== fields.length || fields.some((field) => !Object.hasOwn(value, field) || !Number.isSafeInteger(value[field]))) {
      throw new Error('Wire value violates the fixture schema.')
    }
    return JSON.stringify(Object.fromEntries(fields.map((field) => [field, value[field]])))
  }
}

/** Reviewed built-ins only; configured tools and vendor inputs must be trusted by the SDK host. */
export function createNativeCompositeAdapters(tools: CompositeNativeTools): Readonly<Record<string, CompositeAdapter>> {
  tools = Object.freeze({ ...tools })
  const adapters: Record<string, CompositeAdapter> = Object.create(null)
  const register = (id: string, recipe: NativeRecipe, execute?: CompositeAdapter['execute']) => {
    const adapter = Object.freeze({ id, version: '1.0.0', execute: execute ?? (async (context: CompositeAdapterContext) =>
      unavailable(context, 'This consumer requires a supported host-observed artifact check.')) })
    nativeRecipes.set(adapter, Object.freeze({ ...recipe, ...(recipe.input ? { input: Object.freeze(recipe.input) } : {}) }))
    adapters[id] = adapter
  }

  const ffi = { outputKey: 'ffi-staticlib', format: 'staticlib-archive-v1', effect: 'isolated-local' } as const
  register('rust-ffi-producer', ffi, async (context) => {
    if (!tools.rustCompiler) return unavailable(context, 'An explicit Rust compiler is required for the Rust/C fixture.')
    const rustc = tools.rustCompiler
    return withFixture(async (cwd) => {
      writeFixture(cwd, 'lib.rs', RUST_ADD)
      const probe = await context.runTool({ executable: rustc, argv: ['--version'], cwd, label: 'ffi.rust.version', timeoutMs: 2_000 })
      if (probe.exitCode !== 0) return unavailable(context, `Rust compiler probe failed (exit ${probe.exitCode}); select the toolchain binary, not a rustup shim.`)
      const build = await context.runTool({ executable: rustc, argv: ['--crate-type=staticlib', '--crate-name=openbuff_ffi', 'lib.rs', '-o', 'libopenbuff_ffi.a'], cwd, label: 'ffi.rust.build', timeoutMs: 30_000 })
      if (build.exitCode !== 0) return failed(context, 'rust-ffi-build', `Rust static library build failed (exit ${build.exitCode}).`)
      return resultWithOutput(context, ffi, 'rust-staticlib', artifactBytes(context, path.join(cwd, 'libopenbuff_ffi.a')))
    })
  })
  register('rust-c-consumer', {
    outputKey: 'ffi-proof', format: 'consumer-proof-v1', effect: 'isolated-local',
    input: { slot: 'libmath.a', producerAdapterId: 'rust-ffi-producer', outputKey: ffi.outputKey, format: ffi.format },
  })

  const wasm = { outputKey: 'wasm-module', format: 'wasm-v1', effect: 'isolated-local' } as const
  register('rust-wasm-producer', wasm, async (context) => {
    const { rustCompiler, wasmSysroot } = tools
    if (!rustCompiler || !wasmSysroot || !path.isAbsolute(wasmSysroot) || !fs.statSync(wasmSysroot, { throwIfNoEntry: false })?.isDirectory()) {
      return unavailable(context, 'An explicit Rust compiler and an existing host-selected WASM sysroot are required.')
    }
    return withFixture(async (cwd) => {
      writeFixture(cwd, 'lib.rs', RUST_ADD)
      const build = await context.runTool({ executable: rustCompiler, argv: ['--sysroot', fs.realpathSync(wasmSysroot), '--target=wasm32-unknown-unknown', '--crate-type=cdylib', 'lib.rs', '-o', 'openbuff.wasm'], cwd, label: 'wasm.rust.build', timeoutMs: 30_000 })
      if (build.exitCode !== 0) return failed(context, 'rust-wasm-build', `Rust WASM build failed (exit ${build.exitCode}); check the selected sysroot and target.`)
      return resultWithOutput(context, wasm, 'rust-wasm', artifactBytes(context, path.join(cwd, 'openbuff.wasm')))
    })
  })
  const wasmConsumer = { outputKey: 'wasm-proof', format: 'consumer-proof-v1', effect: 'artifact-read' } as const
  register('typescript-wasm-consumer', {
    ...wasmConsumer,
    input: { slot: 'openbuff.wasm', producerAdapterId: 'rust-wasm-producer', outputKey: wasm.outputKey, format: wasm.format },
    consume: async (context, read) => {
      const module = new WebAssembly.Module(read('openbuff.wasm'))
      const add = new WebAssembly.Instance(module, {}).exports.openbuff_add
      if (typeof add !== 'function' || add(2, 3) !== 5 || add(-3, 2) !== -1) {
        return failed(context, 'host-wasm-fixture', 'The WASM fixture returned unexpected values.')
      }
      return resultWithOutput(context, wasmConsumer, 'host-wasm-fixture', '5\n')
    },
  })

  const pyo3 = { outputKey: 'python-extension', format: 'python-extension-v1', effect: 'isolated-local' } as const
  register('rust-pyo3-producer', pyo3, async (context) => {
    const { pyo3Root, rustCompiler, pyo3SourceDirectory } = tools
    if (!pyo3Root || !rustCompiler || !pyo3SourceDirectory || ![pyo3Root, rustCompiler, pyo3SourceDirectory].every(path.isAbsolute)) {
      return unavailable(context, 'Explicit reviewed PyO3 source, offline vendor, and Rust toolchain paths are required.')
    }
    const cargo = path.join(path.dirname(rustCompiler), process.platform === 'win32' ? 'cargo.exe' : 'cargo')
    if (!fs.existsSync(cargo) || !fs.existsSync(path.join(pyo3Root, 'Cargo.toml')) || !fs.statSync(pyo3SourceDirectory, { throwIfNoEntry: false })?.isDirectory()) {
      return unavailable(context, 'The reviewed PyO3 sources or offline Cargo executable are unavailable.')
    }
    return withFixture(async (cwd) => {
      fs.symlinkSync(pyo3Root, path.join(cwd, 'pyo3'), 'dir')
      fs.mkdirSync(path.join(cwd, '.cargo'))
      writeFixture(path.join(cwd, '.cargo'), 'config.toml', `[build]\nrustc = ${JSON.stringify(rustCompiler)}\n\n[source.crates-io]\nreplace-with = "offline-vendor"\n\n[source.offline-vendor]\ndirectory = ${JSON.stringify(pyo3SourceDirectory)}\n`)
      writeFixture(cwd, 'Cargo.toml', PYO3_FIXTURE_RECIPE.manifest)
      fs.mkdirSync(path.join(cwd, 'src'))
      writeFixture(path.join(cwd, 'src'), 'lib.rs', PYO3_FIXTURE_RECIPE.libSource)
      const lock = await context.runTool({ executable: cargo, argv: ['generate-lockfile', '--offline'], cwd, label: 'pyo3.rust.lock', timeoutMs: 15_000 })
      if (lock.exitCode !== 0 || !fs.existsSync(path.join(cwd, 'Cargo.lock'))) return unavailable(context, `Offline PyO3 lockfile was not produced (exit ${lock.exitCode}).`)
      const build = await context.runTool({ executable: cargo, argv: ['rustc', '--offline', '--locked'], cwd, label: 'pyo3.rust.build', timeoutMs: 60_000 })
      if (build.exitCode !== 0) return failed(context, 'pyo3-build', `Offline PyO3 fixture build failed (exit ${build.exitCode}).`)
      const extension = ['libopenbuff_pyo3.so', 'libopenbuff_pyo3.dylib', 'openbuff_pyo3.dll'].map((name) => path.join(cwd, 'target', 'debug', name)).find((file) => fs.existsSync(file))
      if (!extension) return failed(context, 'pyo3-artifact', 'The compiled PyO3 fixture extension was not found.')
      return resultWithOutput(context, pyo3, 'pyo3-offline-fixture', artifactBytes(context, extension))
    })
  })
  register('python-pyo3-consumer', {
    outputKey: 'pyo3-proof', format: 'consumer-proof-v1', effect: 'isolated-local',
    input: { slot: 'openbuff_pyo3.so', producerAdapterId: 'rust-pyo3-producer', outputKey: pyo3.outputKey, format: pyo3.format },
  })

  const schema = { outputKey: 'schema', format: 'json-schema-draft2020-12', schemaId: 'Example/1', effect: 'artifact-read' } as const
  register('json-schema-producer', schema, async (context) => resultWithOutput(context, schema, 'json-schema-fixture', SCHEMA))
  const schemaConsumer = { outputKey: 'client-proof', format: 'consumer-proof-v1', effect: 'artifact-read' } as const
  register('typescript-schema-consumer', {
    ...schemaConsumer,
    input: { slot: 'schema.json', producerAdapterId: 'json-schema-producer', outputKey: schema.outputKey, format: schema.format },
    consume: async (context, read) => {
      const encode = wireEncoder(read('schema.json'))
      const wire = encode({ left: 2, right: -3 })
      const decoded = JSON.parse(wire)
      if (decoded.left !== 2 || decoded.right !== -3) return failed(context, 'host-schema-wire-fixture', 'The fixture encoder returned unexpected wire values.')
      try {
        encode({ left: 2, right: '3' })
        return failed(context, 'host-schema-wire-fixture', 'The fixture encoder accepted an invalid field type.')
      } catch {
        return resultWithOutput(context, schemaConsumer, 'host-schema-wire-fixture', wire)
      }
    },
  })
  return Object.freeze(adapters)
}
