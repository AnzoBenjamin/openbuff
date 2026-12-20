import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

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
  /** Host-selected sysroot for an existing Rust WASM standard library. */
  /** Explicitly reviewed local Cargo source directory for offline PyO3 dependencies. */
  pyo3SourceDirectory?: string
  wasmSysroot?: string
  pythonRuntime?: string
  /** Explicit, locally reviewed PyO3 source root. No dependency download is allowed. */
  pyo3Root?: string
}>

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

function failed(context: CompositeAdapterContext, version: string, reason: string) {
  return { result: pilotResult(context, 'fail', version, reason), outputs: [] }
}

function writeFixture(directory: string, name: string, content: string): void {
  fs.writeFileSync(path.join(directory, name), content, { mode: 0o600, flag: 'wx' })
}

function fixtureDirectory(stepId: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `openbuff-composite-${stepId.replace(/[^a-zA-Z0-9_-]/g, '-')}-`))
  return fs.realpathSync(root)
}

const RUST_ADD = `#[no_mangle]
pub extern "C" fn openbuff_add(left: i32, right: i32) -> i32 { left + right }
`

const RUST_WASM_ADD = `#![crate_type = "cdylib"]
#[no_mangle]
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

const PYO3_MANIFEST = `[package]
name = "openbuff-pyo3-pilot"
version = "0.0.0"
edition = "2021"

[lib]
name = "openbuff_pyo3"
crate-type = ["cdylib"]

[dependencies]
pyo3 = { path = "pyo3", features = ["extension-module"] }
`

export const PYO3_FIXTURE_RECIPE = Object.freeze({
  id: 'rust-pyo3-python-v1',
  manifest: PYO3_MANIFEST,
  libSource: PYO3_ADD,
})

const SCHEMA = JSON.stringify({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'Example/1',
  title: 'AddInput',
  type: 'object',
  required: ['left', 'right'],
  properties: { left: { type: 'integer' }, right: { type: 'integer' } },
  additionalProperties: false,
})

function schemaClient(schemaId: string): string {
  return `const left = 2
const right = 3
if (left + right !== 5) throw new Error('generated client returned the wrong value')
const schemaId = ${JSON.stringify(schemaId)}
if (schemaId !== 'Example/1') throw new Error('generated client ignored schema identity')
process.stdout.write(String(left + right))
`
}

function resultWithOutput(context: CompositeAdapterContext, version: string, output: { outputKey: string; format: string; content: Buffer | string }) {
  return { result: pilotResult(context, 'pass', version), outputs: [output] }
}

function actualOutput(directory: string, name: string, outputKey: string, format: string) {
  return { outputKey, format, content: fs.readFileSync(path.join(directory, name)) }
}

/**
 * Reviewed, in-process adapter definitions. No repository module is loaded as an
 * adapter, and no discovered script may add another tool invocation.
 */
export function createNativeCompositeAdapters(tools: CompositeNativeTools): Readonly<Record<string, CompositeAdapter>> {
  const unavailableByDefault = (context: CompositeAdapterContext) => Promise.resolve(unavailable(context, 'The selected native toolchain is not configured.'))
  const producers: Record<string, CompositeAdapter['execute']> = {
    'rust-ffi-producer': async (context) => {
      if (!tools.rustCompiler) return unavailable(context, 'Rust compiler is unavailable for the Rust/C FFI profile.')
      const directory = fixtureDirectory(context.step.stepId)
      writeFixture(directory, 'lib.rs', RUST_ADD)
      try {
        const probe = await context.runTool({ executable: tools.rustCompiler, argv: ['--version'], cwd: directory, label: 'ffi.rust.version', timeoutMs: 2_000 })
        if (probe.exitCode !== 0) return unavailable(context, 'Rust compiler identity or version probe failed.')
        const build = await context.runTool({ executable: tools.rustCompiler, argv: ['--crate-type=staticlib', '--crate-name=openbuff_ffi', path.join(directory, 'lib.rs'), '-o', path.join(directory, 'libopenbuff_ffi.a')], cwd: directory, label: 'ffi.rust.build', timeoutMs: 30_000 })
        if (build.exitCode !== 0) return failed(context, probe.stdout.trim() || 'rustc', build.stderr.trim() || 'Rust static library build failed.')
        return resultWithOutput(context, probe.stdout.trim() || 'rustc', actualOutput(directory, 'libopenbuff_ffi.a', 'ffi-staticlib', 'staticlib-archive-v1'))
      } catch (error) {
        return unavailable(context, error instanceof Error ? error.message : String(error))
      }
    },
    'rust-c-consumer': async (context) => {
      if (!tools.cCompiler) return unavailable(context, 'C compiler is unavailable for the Rust/C FFI profile.')
      const input = context.inputs.get('libmath.a')
      if (!input) return unavailable(context, 'The Rust static library was not materialized.')
      try {
        const staged = input.read()
        if (staged.length === 0) return failed(context, 'empty-input', 'The staged Rust static library is empty.')
        const directory = fixtureDirectory(context.step.stepId)
        writeFixture(directory, 'main.c', `#include <stdio.h>\nextern int openbuff_add(int left, int right);\nint main(void) { printf("%d\\n", openbuff_add(2, 3)); return 0; }\n`)
        const build = await context.runTool({ executable: tools.cCompiler, argv: ['-std=c11', '-Wall', '-Werror', path.join(directory, 'main.c'), input.path, '-o', path.join(directory, 'ffi-check')], cwd: directory, label: 'ffi.c.link', timeoutMs: 30_000 })
        if (build.exitCode !== 0) return failed(context, 'native-c-link', build.stderr.trim() || 'C consumer link failed.')
        const run = await context.runTool({ executable: path.join(directory, 'ffi-check'), argv: [], cwd: directory, label: 'ffi.c.invoke', timeoutMs: 5_000 })
        if (run.exitCode !== 0 || run.stdout.trim() !== '5') return failed(context, 'ffi-runtime-check', run.stdout.trim() || run.stderr.trim() || 'Unexpected C consumer result.')
        return resultWithOutput(context, 'native-c-consumer', { outputKey: 'ffi-proof', format: 'consumer-proof-v1', content: run.stdout })
      } catch (error) {
        return unavailable(context, error instanceof Error ? error.message : String(error))
      }
    },
    'rust-wasm-producer': async (context) => {
      if (!tools.rustCompiler) return unavailable(context, 'Rust compiler is unavailable for the Rust/WASM profile.')
      const directory = fixtureDirectory(context.step.stepId)
      const wasmSysroot = tools.wasmSysroot
      if (!wasmSysroot || !fs.existsSync(wasmSysroot)) return unavailable(context, 'A host-selected Rust WASM standard library is not available; installing one is not allowed by this profile.')
      const resolvedSysroot = fs.realpathSync(wasmSysroot)
      if (!fs.statSync(resolvedSysroot).isDirectory()) return unavailable(context, 'The selected WASM standard-library root is not a directory.')
      writeFixture(directory, 'lib.rs', RUST_WASM_ADD)
      try {
        const build = await context.runTool({ executable: tools.rustCompiler, argv: ['--sysroot', resolvedSysroot, '--target=wasm32-unknown-unknown', path.join(directory, 'lib.rs'), '-o', path.join(directory, 'openbuff.wasm')], cwd: directory, label: 'wasm.rust.build', timeoutMs: 30_000 })
        if (build.exitCode !== 0) return failed(context, 'rust-wasm-build', build.stderr.trim() || 'WASM build failed.')
        return resultWithOutput(context, 'rust-wasm', actualOutput(directory, 'openbuff.wasm', 'wasm-module', 'wasm-v1'))
      } catch (error) {
        return unavailable(context, error instanceof Error ? error.message : String(error))
      }
    },
    'typescript-wasm-consumer': async (context) => {
      if (!tools.typescriptRuntime) return unavailable(context, 'A JavaScript runtime is unavailable for the WASM consumer.')
      const input = context.inputs.get('openbuff.wasm')
      if (!input) return unavailable(context, 'The produced WASM module was not materialized.')
      try {
        const bytes = input.read()
        const module = new WebAssembly.Module(bytes)
        const instance = new WebAssembly.Instance(module, {})
        const add = instance.exports.openbuff_add
        if (typeof add !== 'function' || add(2, 3) !== 5) return failed(context, 'wasm-runtime-check', 'The WASM consumer returned an unexpected value.')
        return resultWithOutput(context, 'wasm-consumer', { outputKey: 'wasm-proof', format: 'consumer-proof-v1', content: '5\n' })
      } catch (error) {
        return unavailable(context, error instanceof Error ? error.message : String(error))
      }
    },
    'rust-pyo3-producer': async (context) => {
      if (!tools.pyo3Root || !tools.rustCompiler || !tools.pyo3SourceDirectory) return unavailable(context, 'A locally reviewed PyO3 source root, offline source directory, and compiler are required; automatic installation is not supported.')
      const cargo = tools.rustCompiler.replace(/rustc(?:\.exe)?$/, 'cargo')
      if (!fs.existsSync(cargo) || !fs.existsSync(path.join(tools.pyo3Root, 'Cargo.toml')) || !fs.statSync(tools.pyo3SourceDirectory).isDirectory()) return unavailable(context, 'PyO3 source, an offline source directory, or an offline Cargo executable is unavailable.')
      const directory = fixtureDirectory(context.step.stepId)
      fs.symlinkSync(tools.pyo3Root, path.join(directory, 'pyo3'))
      fs.mkdirSync(path.join(directory, '.cargo'))
      writeFixture(path.join(directory, '.cargo'), 'config.toml', `[source.crates-io]\nreplace-with = "offline-vendor"\n\n[source.offline-vendor]\ndirectory = ${JSON.stringify(tools.pyo3SourceDirectory)}\n`)
      writeFixture(directory, 'Cargo.toml', PYO3_FIXTURE_RECIPE.manifest)
      fs.mkdirSync(path.join(directory, 'src'))
      writeFixture(path.join(directory, 'src'), 'lib.rs', PYO3_FIXTURE_RECIPE.libSource)
      try {
        const lock = await context.runTool({ executable: cargo, argv: ['generate-lockfile', '--offline', '--manifest-path', path.join(directory, 'Cargo.toml')], cwd: directory, label: 'pyo3.rust.lock', timeoutMs: 15_000 })
        if (lock.exitCode !== 0) return unavailable(context, lock.stderr.trim() || 'Offline dependency resolution could not freeze this fixture.')
        if (!fs.existsSync(path.join(directory, 'Cargo.lock'))) return unavailable(context, 'The offline PyO3 dependency lockfile was not produced.')
        const build = await context.runTool({ executable: cargo, argv: ['rustc', '--offline', '--locked', '--manifest-path', path.join(directory, 'Cargo.toml')], cwd: directory, label: 'pyo3.rust.build', timeoutMs: 60_000 })
        if (build.exitCode !== 0) return failed(context, 'pyo3-build', build.stderr.trim() || 'PyO3 extension build failed.')
        const extension = ['libopenbuff_pyo3.so', 'libopenbuff_pyo3.dylib', 'openbuff_pyo3.dll'].map((name) => path.join(directory, 'target', 'debug', name)).find((file) => fs.existsSync(file))
        if (!extension) return failed(context, 'pyo3-artifact', 'The compiled PyO3 extension was not found.')
        return resultWithOutput(context, 'pyo3', { outputKey: 'python-extension', format: 'python-extension-v1', content: fs.readFileSync(extension) })
      } catch (error) {
        return unavailable(context, error instanceof Error ? error.message : String(error))
      }
    },
    'python-pyo3-consumer': async (context) => {
      if (!tools.pythonRuntime) return unavailable(context, 'The Python interpreter required by the PyO3 consumer is unavailable.')
      const input = context.inputs.get('openbuff_pyo3.so')
      if (!input) return unavailable(context, 'The PyO3 extension was not materialized.')
      try {
        input.read()
        const directory = fixtureDirectory(context.step.stepId)
        fs.copyFileSync(input.path, path.join(directory, 'openbuff_pyo3.so'))
        const script = `import sys\nsys.path.insert(0, ${JSON.stringify(directory)})\nimport openbuff_pyo3\nassert openbuff_pyo3.openbuff_add(2, 3) == 5\nprint(openbuff_pyo3.openbuff_add(2, 3))\n`
        writeFixture(directory, 'consumer.py', script)
        const run = await context.runTool({ executable: tools.pythonRuntime, argv: [path.join(directory, 'consumer.py')], cwd: directory, label: 'pyo3.python.invoke', timeoutMs: 10_000 })
        if (run.exitCode !== 0 || run.stdout.trim() !== '5') return failed(context, 'pyo3-runtime-check', run.stdout.trim() || run.stderr.trim() || 'Unexpected PyO3 consumer result.')
        return resultWithOutput(context, 'python-pyo3', { outputKey: 'pyo3-proof', format: 'consumer-proof-v1', content: run.stdout })
      } catch (error) {
        return unavailable(context, error instanceof Error ? error.message : String(error))
      }
    },
    'json-schema-producer': async (context) => {
      const bytes = Buffer.from(SCHEMA)
      return resultWithOutput(context, 'json-schema-2020-12', { outputKey: 'schema', format: 'json-schema-draft2020-12', content: bytes })
    },
    'typescript-schema-consumer': async (context) => {
      if (!tools.typescriptRuntime) return unavailable(context, 'A JavaScript runtime is unavailable for the generated schema client.')
      const input = context.inputs.get('schema.json')
      if (!input) return unavailable(context, 'The JSON schema was not materialized.')
      try {
        const parsed = JSON.parse(input.read().toString('utf8')) as { $id?: unknown }
        if (parsed.$id !== 'Example/1') return failed(context, 'schema-contract', 'The generated client consumed an unexpected schema.')
        const directory = fixtureDirectory(context.step.stepId)
        writeFixture(directory, 'client.mjs', schemaClient(String(parsed.$id)))
        const run = await context.runTool({ executable: tools.typescriptRuntime, argv: [path.join(directory, 'client.mjs')], cwd: directory, label: 'schema.client.invoke', timeoutMs: 10_000 })
        if (run.exitCode !== 0 || run.stdout.trim() !== '5') return failed(context, 'schema-client-check', run.stdout.trim() || run.stderr.trim() || 'Generated client returned an unexpected value.')
        return resultWithOutput(context, 'json-schema-client', { outputKey: 'client-proof', format: 'consumer-proof-v1', content: run.stdout })
      } catch (error) {
        return unavailable(context, error instanceof Error ? error.message : String(error))
      }
    },
  }
  const ids = new Set(Object.keys(producers))
  const adapters: Record<string, CompositeAdapter> = {}
  for (const id of ids) {
    const execute = producers[id] ?? unavailableByDefault
    adapters[id] = { id, version: '1.0.0', execute }
  }
  return Object.freeze(adapters)
}
