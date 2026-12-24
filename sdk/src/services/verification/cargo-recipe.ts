import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import type { VerificationResult } from '@codebuff/common/types/toolchain-verification'

import type { VerificationAdapter } from './adapter-registry'
import type { CandidateCompilerRecipe } from './candidate-claim'
import { decodeCargoCompilerOutput, type CargoCompilerBasis } from './cargo-compiler-output'
import { captureQualifiedSupportingFiles, digestQualifiedExecutable, executeQualifiedVerification } from './qualified-executor'
import { assertQualifiedAllocation, canonicalPrivatePath, prepareQualifiedInput } from './qualified-inputs'
import { parseCargoJsonAndTestOutput } from './pilots/rust-borrow-pilot'
import { qualifiedNativeProfileRegistration } from './qualified-native'
import type { QualifiedCargoResources, QualifiedExecutionOutcome, QualifiedNativeExecutionHost } from './qualified-types'

const LIMITS = Object.freeze({ maxFiles: 4096, maxBytesPerFile: 8 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024 })
const ID = 'rust-cargo-compiler'
const CHECK = 'cargo-check-lib-and-tests'
const prepared = new WeakMap<CandidateCompilerRecipe, PreparedCargoContext>()
const fail = (reason: string) => ({ ok: false as const, reason })
const record = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const names = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 256 && v.every(x => typeof x === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,127}$/.test(x)) && new Set(v).size === v.length

type PreparedCargoContext = Readonly<{
  host: QualifiedNativeExecutionHost
  baselineDigest: string
  metadataInputRoot: string
  resources: QualifiedCargoResources
  basis: Omit<CargoCompilerBasis, 'inputRoot' | 'targetDirectory'>
}>

/** A process-private prepared recipe is not reconstructible from its JSON description. */
export function preparedCargoContext(recipe: CandidateCompilerRecipe): PreparedCargoContext | undefined {
  return prepared.get(recipe)
}

function assertSupportedCargoSource(bytes: Uint8Array): void {
  const text = Buffer.from(bytes).toString('utf8')
  if (!Buffer.from(text).equals(Buffer.from(bytes)) ||
      /\b(?:include|include_str|include_bytes|env|option_env|path|global_asm|debugger_visualizer|feature)\b/.test(text)) {
    throw new Error('Unsupported Cargo external input selector; include/env/path/assembly selectors require a future observed-input profile.')
  }
}

/** Conservative source subset, not a Rust parser: reject selector tokens even in comments. */
export function assertPreparedCargoSources(recipe: CandidateCompilerRecipe,
  files: readonly Readonly<{ path: string; bytes: Uint8Array }>[]): void {
  if (!prepared.has(recipe)) throw new Error('Missing prepared Cargo source profile.')
  for (const file of files) if (file.path.endsWith('.rs')) assertSupportedCargoSource(file.bytes)
}

function assertConventionalCargoManifest(text: string): void {
  // An intentionally small TOML subset, not a permissive TOML parser. Cargo
  // still parses the exact bytes. Unknown/quoted/dotted keys, target overrides,
  // build scripts and alternate harnesses are refused rather than guessed.
  let section = ''
  const seen = new Set<string>()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (line === '[package]' || line === '[features]') {
      if (seen.has(line)) throw new Error('Repeated Cargo manifest section is unsupported.')
      seen.add(line)
      section = line
      continue
    }
    const field = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line)
    if (!field || !section || seen.has(`${section}.${field[1]}`)) throw new Error('Unsupported Cargo manifest syntax; only conventional package/features declarations are admitted.')
    seen.add(`${section}.${field[1]}`)
    if (section === '[package]') {
      if (!['name', 'version', 'edition'].includes(field[1]!) || !/^"[A-Za-z0-9_.+-]+"$/.test(field[2]!)) {
        throw new Error('Unsupported Cargo package setting; compiler recipe admits only name/version/edition.')
      }
    } else {
      let value: unknown
      try { value = JSON.parse(field[2]!) } catch { throw new Error('Cargo feature declarations require simple double-quoted name arrays.') }
      if (!names(value)) throw new Error('Unsupported Cargo feature declaration.')
    }
  }
  if (!seen.has('[package].name') || !seen.has('[package].version')) throw new Error('Cargo manifest requires explicit package name/version.')
}

function assertStandaloneCargoAncestry(projectRoot: string): void {
  // Relocating a member into scratch must not silently sever an ancestor workspace
  // or ancestor Cargo configuration that was part of the operator's project.
  for (let ancestor = path.dirname(projectRoot); ancestor !== projectRoot; ancestor = path.dirname(ancestor)) {
    for (const relative of ['Cargo.toml', '.cargo/config', '.cargo/config.toml']) {
      try {
        fs.lstatSync(path.join(ancestor, relative))
        throw new Error('Ancestor Cargo workspace/configuration is unsupported; select a standalone root package.')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    if (path.dirname(ancestor) === ancestor) break
  }
}

/** Full package snapshot membership, not a caller-supplied list of guessed source files. */
export function assertPreparedCargoClosure(recipe: CandidateCompilerRecipe, scratchRoot: string): void {
  const context = prepared.get(recipe)
  if (!context) throw new Error('Cargo compiler recipe was not prepared by this SDK host.')
  qualifiedNativeProfileRegistration(context.host).assertSourceExcluded(recipe.projectRoot)
  assertStandaloneCargoAncestry(recipe.projectRoot)
  const pinned = prepareQualifiedInput({ sourceRoot: recipe.projectRoot, scratchParent: scratchRoot, limits: LIMITS })
  try {
    assertQualifiedAllocation(pinned)
    if (pinned.ownershipDigest !== context.baselineDigest) throw new Error('Cargo package closure changed since preparation; prepare a new recipe.')
  } finally { pinned.cleanupPrivateRoot() }
}

/**
 * Host-only preparation for one dependency-free library and its compiled test targets.
 * No shell, project command, dependency setup, test execution or publication is performed.
 * Runtime files are an operator-reviewed compiler installation, not inferred from PATH.
 * They are checked before/after execution, not sealed child-executable observations.
 */
export type QualifiedCargoRecipePreparationInput = {
  projectRoot: string
  scratchRoot: string
  host: QualifiedNativeExecutionHost
  cargo: string
  cargoSha256: string
  rustc: string
  rustcSha256: string
  sysroot: string
  hostTriple: string
  /** Canonical linked compiler/loader/runtime files selected by the embedder. */
  runtimeFiles: readonly Readonly<{ path: string; sha256: string }>[]
  /** Reviewed source patch surface; every other captured package file is protected. */
  editablePaths: readonly string[]
  features?: readonly string[]
  noDefaultFeatures?: boolean
  timeoutMs: number
  maxOutputBytes?: number
  signal?: AbortSignal
}

export async function prepareQualifiedCargoRecipe(
  input: QualifiedCargoRecipePreparationInput,
): Promise<{ ok: true; recipe: CandidateCompilerRecipe; adapter: VerificationAdapter } | { ok: false; reason: string }> {
  let pinned: ReturnType<typeof prepareQualifiedInput> | undefined
  let probeScratch: string | undefined
  let safeCleanup = true
  try {
    const projectRoot = canonicalPrivatePath(input.projectRoot, 'Cargo project')
    const scratchRoot = canonicalPrivatePath(input.scratchRoot, 'Cargo scratch')
    const host = input.host
    const signal = input.signal
    const cargo = input.cargo
    const rustc = input.rustc
    const cargoSha256 = input.cargoSha256
    const rustcSha256 = input.rustcSha256
    const sysroot = canonicalPrivatePath(input.sysroot, 'Rust sysroot')
    const hostTriple = input.hostTriple
    const timeoutMs = input.timeoutMs
    const maxOutputBytes = input.maxOutputBytes ?? 1024 * 1024
    const features = [...(input.features ?? [])].sort()
    const noDefaultFeatures = input.noDefaultFeatures === true
    const editablePaths = [...input.editablePaths]
    const runtimeFiles = input.runtimeFiles.map(file => Object.freeze({ path: file.path, sha256: file.sha256 }))
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120_000 ||
        !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1024 || maxOutputBytes > 1024 * 1024 ||
        !names(features) || !/^[a-zA-Z0-9_-]{1,128}$/.test(hostTriple) ||
        (input.noDefaultFeatures !== undefined && typeof input.noDefaultFeatures !== 'boolean')) return fail('Invalid Cargo preparation selection or budget.')
    qualifiedNativeProfileRegistration(host).assertSourceExcluded(projectRoot)
    assertStandaloneCargoAncestry(projectRoot)
    const started = performance.now()
    const remaining = () => {
      signal?.throwIfAborted()
      const value = Math.floor(timeoutMs - (performance.now() - started))
      if (value <= 0) throw new Error('Cargo preparation deadline exhausted.')
      return value
    }
    if (!/^[a-f0-9]{64}$/.test(cargoSha256) || !/^[a-f0-9]{64}$/.test(rustcSha256) ||
        digestQualifiedExecutable(cargo) !== cargoSha256 || digestQualifiedExecutable(rustc) !== rustcSha256) return fail('Selected Cargo/rustc installation identity does not match.')
    // Conservative host-target sysroot closure, including rmeta/rlib and the compiler
    // driver when installed there. No project-selected sysroot/target configuration.
    const lib = path.join(sysroot, 'lib/rustlib', hostTriple, 'lib')
    if (fs.realpathSync(lib) !== lib) return fail('Rust target libraries must not traverse aliases.')
    const libraryNames = fs.readdirSync(lib).sort()
    if (libraryNames.length > 256) return fail('Rust target library entry budget exceeded.')
    remaining()
    const libraries = libraryNames.map(name => path.join(lib, name))
    if (!libraries.length || !libraries.some(file => /\/libstd-[^/]+\.rmeta$/.test(file))) return fail('Selected host sysroot has no standard-library metadata.')
    if (!runtimeFiles.length) return fail('The host must explicitly select the linked compiler runtime files.')
    const expectedRuntime = new Map<string, string>()
    for (const file of runtimeFiles) {
      if (!/^[a-f0-9]{64}$/.test(file.sha256) || (expectedRuntime.has(file.path) && expectedRuntime.get(file.path) !== file.sha256)) {
        return fail('Contradictory or malformed compiler runtime identities.')
      }
      expectedRuntime.set(file.path, file.sha256)
    }
    // Preflight every type/size and the aggregate budget before streaming any
    // file. The shared reader uses no-follow/nonblocking bounded reads and
    // checks the remaining deadline between chunks, including initial capture.
    const capturedRuntime = captureQualifiedSupportingFiles([...new Set([...libraries, ...expectedRuntime.keys()])], { assertActive: remaining })
    const supportingFiles = capturedRuntime.files
    if (supportingFiles.some(file => expectedRuntime.has(file.path) && expectedRuntime.get(file.path) !== file.sha256)) {
      return fail('Compiler runtime differs from the host-selected identity.')
    }
    const supportingFilesDigest = capturedRuntime.digest
    const resources: QualifiedCargoResources = Object.freeze({ rustc, rustcSha256, supportingFiles })
    pinned = prepareQualifiedInput({ sourceRoot: projectRoot, scratchParent: scratchRoot, limits: LIMITS })
    const inputs = pinned.manifest.entries.map(file => file.selector).sort()
    if (!editablePaths.length || new Set(editablePaths).size !== editablePaths.length ||
        editablePaths.some(file => !inputs.includes(file) || !file.startsWith('src/') || !file.endsWith('.rs'))) {
      return fail('Cargo editable paths must be a nonempty reviewed subset of captured Rust sources.')
    }
    if (!inputs.includes('Cargo.toml') || !inputs.includes('Cargo.lock') || !inputs.includes('src/lib.rs') || inputs.some(file =>
      file.split('/').includes('.cargo') || /(^|\/)rust-toolchain(?:\.toml)?$/.test(file) ||
      (file.endsWith('/Cargo.toml')) || file === 'build.rs' || file.startsWith('target/'))) return fail('Cargo requires a root manifest/lock/library and no nested manifests, target output or project toolchain/config overrides.')
    assertConventionalCargoManifest(fs.readFileSync(path.join(pinned.inputRoot, 'Cargo.toml'), 'utf8'))
    for (const file of inputs) if (file.endsWith('.rs')) assertSupportedCargoSource(fs.readFileSync(path.join(pinned.inputRoot, file)))
    probeScratch = fs.mkdtempSync(path.join(scratchRoot, 'cargo-probes-'))
    const run = async (executable: string, args: readonly string[], executableDigest: string) => {
      const result = await executeQualifiedVerification({ executable, args, cwd: pinned!.inputRoot,
        inputRoot: pinned!.inputRoot, includeFiles: inputs, scratchDir: probeScratch!, host,
        effectClass: 'isolated-local', requiredProfile: 'native-sandbox', supportedProfiles: ['native-sandbox'],
        toolchainIdentity: { executableDigest }, cargoResources: resources,
        timeoutMs: remaining(), maxOutputBytes, signal })
      if (!result.cleanupConfirmed) safeCleanup = false
      if (result.status === 'refused') throw new Error(result.reason)
      if (result.status !== 'completed' || !result.eligibleForPropertyAnalysis || result.exitCode !== 0 ||
          result.identity.inputDigest !== pinned!.ownershipDigest ||
          result.identity.cargo?.supportingFilesDigest !== supportingFilesDigest ||
          result.identity.cargo?.postRunSupportingFilesDigest !== supportingFilesDigest || !result.identity.paths) {
        throw new Error(result.notice ?? `Qualified Cargo preparation ${result.status} (exit ${result.exitCode}).`)
      }
      assertQualifiedAllocation(pinned!)
      return result
    }
    const version = await run(rustc, ['--version', '--verbose'], rustcSha256)
    if (!version.stdout.startsWith('rustc ') || !version.stdout.split('\n').includes(`host: ${hostTriple}`)) return fail('Selected rustc reports a different host target.')
    const root = await run(rustc, ['--print', 'sysroot'], rustcSha256)
    if (root.stdout.trim() !== sysroot) return fail('Selected rustc reports a different sysroot.')
    const featureArgs = [...(noDefaultFeatures ? ['--no-default-features'] : []), ...(features.length ? ['--features', features.join(',')] : [])]
    const cargoVersion = await run(cargo, ['--version'], cargoSha256)
    if (!cargoVersion.stdout.startsWith('cargo ') || cargoVersion.stdout.trim().includes('\n')) return fail('Selected Cargo has no recognized version observation.')
    const metadata = await run(cargo, ['metadata', '--offline', '--locked', '--format-version', '1', ...featureArgs], cargoSha256)
    const data: unknown = JSON.parse(metadata.stdout)
    const origin = metadata.identity.paths!
    if (!record(data) || data.workspace_root !== origin.inputRoot || !Array.isArray(data.packages) || data.packages.length !== 1 ||
        !Array.isArray(data.workspace_members) || data.workspace_members.length !== 1 || !record(data.resolve) ||
        !Array.isArray(data.resolve.nodes) || data.resolve.nodes.length !== 1) return fail('Cargo metadata must describe exactly one self-contained root package.')
    const pkg = data.packages[0]
    const node = data.resolve.nodes[0]
    if (!record(pkg) || typeof pkg.id !== 'string' || !pkg.id || !names([pkg.name]) ||
        pkg.manifest_path !== path.join(origin.inputRoot, 'Cargo.toml') || pkg.source !== null ||
        !equal(data.workspace_members, [pkg.id]) || !equal(data.workspace_default_members, [pkg.id]) ||
        data.resolve.root !== pkg.id || !record(node) || node.id !== pkg.id || !equal(node.deps, []) || !equal(node.dependencies, []) ||
        !Array.isArray(pkg.dependencies) || pkg.dependencies.length !== 0 || !names(node.features) ||
        !record(pkg.features) || Object.entries(pkg.features).some(([key, values]) => !names([key]) || !names(values) || values.some(value => !(value in pkg.features))) ||
        features.some(feature => !(feature in pkg.features))) return fail('Unsupported Cargo dependencies, feature graph, workspace or manifest identity.')
    if (typeof pkg.id !== 'string' || !pkg.id.startsWith(`path+${pathToFileURL(origin.inputRoot).href}#`)) {
      return fail('Cargo package ID is not bound to the actual qualified input root.')
    }
    if (!Array.isArray(pkg.targets) || !pkg.targets.length || pkg.targets.length > 64) return fail('Cargo target set is missing or exceeds its bound.')
    const targets: CargoCompilerBasis['targets'][number][] = []
    for (const target of pkg.targets) {
      if (!record(target) || !names([target.name]) || typeof target.src_path !== 'string' || !Array.isArray(target.kind) ||
          !(equal(target.kind, ['lib']) || equal(target.kind, ['test'])) ||
          !(equal(target.crate_types, ['lib']) || equal(target.crate_types, ['bin'])) || target.test !== true ||
          target.doctest !== (target.kind[0] === 'lib') ||
          (target.kind[0] === 'lib' && target.src_path !== path.join(origin.inputRoot, 'src/lib.rs'))) return fail('Only a conventional library and standard-harness test targets are supported.')
      const relative = path.relative(origin.inputRoot, target.src_path)
      if (!inputs.includes(relative) || relative.includes('\\') || relative.startsWith('../') ||
          (target.kind[0] === 'test' && !relative.startsWith('tests/'))) return fail('Cargo target is outside the captured package.')
      // Cargo metadata omits the harness flag. Protect manifests but also require
      // the supported default harness, rather than trusting an arbitrary binary.
      targets.push(Object.freeze({ name: target.name, srcPath: relative, kind: Object.freeze([...target.kind]),
        crateTypes: Object.freeze([...target.crate_types]), test: target.test }))
    }
    if (targets.filter(target => equal(target.kind, ['lib'])).length !== 1) return fail('One library target is required.')
    const toolchainVersion = `${cargoVersion.stdout.trim()}; ${version.stdout.split('\n')[0]}`
    const basis = Object.freeze({ packageId: pkg.id, manifestRelativePath: 'Cargo.toml',
      targets: Object.freeze(targets), features: Object.freeze([...node.features].sort()), toolchainVersion })
    const recipe: CandidateCompilerRecipe = Object.freeze({ projectRoot, adapterId: ID, adapterVersion: '1', toolchainVersion,
      target: 'Cargo.toml', check: CHECK, executable: cargo, executableSha256: cargoSha256,
      args: Object.freeze(['check', '--lib', '--tests', '--offline', '--locked', '--message-format=json', '--package', pkg.name, ...featureArgs]),
      inputs: Object.freeze(inputs), protectedInputs: Object.freeze(Object.fromEntries(pinned.manifest.entries
        .filter(file => !editablePaths.includes(file.selector))
        .map(file => [file.selector, file.sha256]))),
      supportingToolchain: Object.freeze({ rustc, rustcSha256, supportingFilesDigest }),
    })
    remaining()
    prepared.set(recipe, Object.freeze({ host, baselineDigest: pinned.ownershipDigest, metadataInputRoot: origin.inputRoot, resources, basis }))
    const adapter: VerificationAdapter = Object.freeze({ id: ID, version: '1', tier: 'tier-1', effectClass: 'isolated-local',
      supportedOperations: Object.freeze(['rank-candidates'] as const), ownsTarget: (file: string) => file === 'Cargo.toml',
      checkPrerequisites: () => ({ available: true, missing: [], toolchainVersion }),
      decodeOutput: (args: Parameters<VerificationAdapter['decodeOutput']>[0]): VerificationResult => ({
        schemaVersion: 1, ...args, resultId: 'cargo-unbound-observation', adapterId: ID, adapterVersion: '1', toolchainVersion,
        outcome: 'inconclusive', freshness: 'unknown', claimKind: 'observation', parserComplete: false,
        payload: { kind: 'diagnostics', items: [], truncated: false }, evidenceRefs: [],
        notice: 'Cargo compiler interpretation requires the prepared host recipe and actual qualified execution paths.',
      }),
    })
    return { ok: true, recipe, adapter }
  } catch (error) { return fail(error instanceof Error ? error.message : 'Cargo compiler preparation failed.') }
  finally {
    if (safeCleanup) {
      pinned?.cleanupPrivateRoot()
      if (probeScratch) fs.rmSync(probeScratch, { recursive: true, force: true })
    }
  }
}

export type QualifiedCargoTestExecutionResult = Readonly<{
  ok: boolean
  refused?: boolean
  confirmedFailure?: boolean
  reason?: string
  executedPassed: readonly string[]
  executedFailed: readonly string[]
  executedIgnored: readonly string[]
  filteredOut: number
  cleanupConfirmed: boolean
}>

/**
 * Execute compiled Rust library/integration tests inside the exact same
 * `native-sandbox` confinement bound to a host-prepared Cargo recipe.
 * Refuses zero executed tests, ignored tests, filtered tests, or missing
 * required test names.
 */
export async function runQualifiedCargoTests(input: Readonly<{
  recipe: CandidateCompilerRecipe
  checkedInputDigest: string
  inputRoot: string
  scratchRoot: string
  requiredTests?: readonly string[]
  timeoutMs: number
  maxOutputBytes?: number
  signal?: AbortSignal
}>): Promise<QualifiedCargoTestExecutionResult> {
  const required = [...(input.requiredTests ?? [])]
  const context = prepared.get(input.recipe)
  if (!context || !/^[0-9a-f]{64}$/.test(input.checkedInputDigest)) {
    return {
      ok: false,
      reason: 'Cargo runtime test execution requires an original host-prepared recipe and compiler input digest.',
      executedPassed: [],
      executedFailed: [],
      executedIgnored: [],
      filteredOut: 0,
      cleanupConfirmed: true,
    }
  }
  // Extract the exact --package and feature flags from the prepared compiler args.
  const pkgIdx = input.recipe.args.indexOf('--package')
  const pkgName = pkgIdx >= 0 ? input.recipe.args[pkgIdx + 1] : undefined
  if (!pkgName) {
    return {
      ok: false,
      reason: 'Prepared Cargo recipe is missing package identity.',
      executedPassed: [],
      executedFailed: [],
      executedIgnored: [],
      filteredOut: 0,
      cleanupConfirmed: true,
    }
  }
  const extraFeatureArgs = input.recipe.args.slice(pkgIdx + 2)
  const testArgs = [
    'test',
    '--lib',
    '--tests',
    '--offline',
    '--locked',
    '--no-fail-fast',
    '--package',
    pkgName,
    ...extraFeatureArgs,
    '--',
    '--test-threads=1',
  ]

  const execScratch = fs.mkdtempSync(path.join(input.scratchRoot, 'cargo-test-'))
  let cleanupConfirmed = true
  try {
    const execRes = await executeQualifiedVerification({
      cwd: input.inputRoot,
      inputRoot: input.inputRoot,
      scratchDir: execScratch,
      includeFiles: input.recipe.inputs,
      host: context.host,
      effectClass: 'isolated-local',
      requiredProfile: 'native-sandbox',
      supportedProfiles: ['native-sandbox'],
      executable: input.recipe.executable,
      args: testArgs,
      toolchainIdentity: { executableDigest: input.recipe.executableSha256, inputDigest: input.checkedInputDigest },
      cargoResources: context.resources,
      signal: input.signal,
      timeoutMs: input.timeoutMs,
      maxOutputBytes: input.maxOutputBytes ?? 1024 * 1024,
    })
    cleanupConfirmed = execRes.cleanupConfirmed
    if (execRes.status === 'refused') {
      return {
        ok: false,
        refused: true,
        reason: execRes.reason,
        executedPassed: [],
        executedFailed: [],
        executedIgnored: [],
        filteredOut: 0,
        cleanupConfirmed,
      }
    }
    if (
      execRes.status !== 'completed' ||
      !execRes.eligibleForPropertyAnalysis ||
      execRes.identity.postRunInputDigest !== input.checkedInputDigest ||
      !execRes.cleanupConfirmed
    ) {
      return {
        ok: false,
        reason:
          execRes.notice ??
          `Qualified Cargo test execution status=${execRes.status} is ineligible.`,
        executedPassed: [],
        executedFailed: [],
        executedIgnored: [],
        filteredOut: 0,
        cleanupConfirmed,
      }
    }

    const parsed = parseCargoJsonAndTestOutput(execRes.stdout, { expectedSuites: context.basis.targets.length })
    const namesFor = (status: 'ok' | 'FAILED' | 'ignored') =>
      parsed.namedTests.filter(test => test.status === status).map(test => test.name)
    const passed = namesFor('ok')
    const failed = namesFor('FAILED')
    const ignored = namesFor('ignored')
    const { filteredOut } = parsed

    if (execRes.exitCode !== 0 || failed.length > 0) {
      return {
        ok: false,
        // Libtest prints failure details outside the summary grammar, and Cargo
        // may stop at a failed suite. A reconciled named failure is sufficient
        // for elimination, never for credit or for a complete coverage claim.
        confirmedFailure: execRes.exitCode === 101 && failed.length > 0 && parsed.observedFailedTests === failed.length,
        reason: `Qualified Cargo runtime tests failed (exit=${execRes.exitCode}, failed=${failed.join(',') || 'unknown'}).`,
        executedPassed: Object.freeze(passed),
        executedFailed: Object.freeze(failed),
        executedIgnored: Object.freeze(ignored),
        filteredOut,
        cleanupConfirmed,
      }
    }
    if (!parsed.parserComplete || passed.length === 0 || ignored.length > 0 || filteredOut > 0) {
      return {
        ok: false,
        reason: `Incomplete or non-reconciled Cargo test observation (passed=${passed.length}, ignored=${ignored.length}, filtered=${filteredOut}).`,
        executedPassed: Object.freeze(passed),
        executedFailed: Object.freeze(failed),
        executedIgnored: Object.freeze(ignored),
        filteredOut,
        cleanupConfirmed,
      }
    }
    const passedSet = new Set(passed)
    const missingRequired = required.filter(
      (name) => !passedSet.has(name),
    )
    if (missingRequired.length > 0) {
      return {
        ok: false,
        reason: `Required runtime test(s) did not execute: ${missingRequired.join(', ')}`,
        executedPassed: Object.freeze(passed),
        executedFailed: Object.freeze(failed),
        executedIgnored: Object.freeze(ignored),
        filteredOut,
        cleanupConfirmed,
      }
    }
    return {
      ok: true,
      executedPassed: Object.freeze(passed),
      executedFailed: Object.freeze(failed),
      executedIgnored: Object.freeze(ignored),
      filteredOut,
      cleanupConfirmed,
    }
  } finally {
    if (cleanupConfirmed) {
      fs.rmSync(execScratch, { recursive: true, force: true })
    }
  }
}

export function decodePreparedCargoExecution(recipe: CandidateCompilerRecipe,
  args: Parameters<VerificationAdapter['decodeOutput']>[0], execution: Exclude<QualifiedExecutionOutcome, { status: 'refused' }>): VerificationResult {
  const context = prepared.get(recipe)
  if (!context || !execution.identity.paths) throw new Error('Missing prepared Cargo origin.')
  const inputRoot = execution.identity.paths.inputRoot
  const packageId = `path+${pathToFileURL(inputRoot).href}#${context.basis.packageId.slice(`path+${pathToFileURL(context.metadataInputRoot).href}#`.length)}`
  return decodeCargoCompilerOutput({ ...args, basis: { ...context.basis, packageId, inputRoot,
    targetDirectory: path.join(execution.identity.paths.scratchDir, 'cargo-target') } })
}
