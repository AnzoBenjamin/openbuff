import { spawn as nodeSpawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import type { CodebuffSpawn } from '@codebuff/common/types/spawn'
import type {
  CleanupResult,
  OwnedProcessScope,
  StopReason,
} from '@codebuff/common/types/contracts/process-scope'

import {
  admitNodeLaunch,
  dispatchNodeLaunch,
  prepareNodeLaunch,
  type NodeDispatchHandle,
} from '../execution-launch'
import { buildScopedExecutionEnvironment } from './qualified-environment'
import {
  assertQualifiedAllocation,
  canonicalPrivatePath,
  isPathInside,
  prepareQualifiedInput,
} from './qualified-inputs'
import { qualifiedNativeProfileRegistration } from './qualified-native'
import { inspectQualifiedNativeObservations } from './qualified-native-observations'

import type { NativeFinalResult } from '../native-exec'
import type {
  QualifiedCargoResources,
  QualifiedCargoSupportingFile,
  QualifiedExecutionIdentity,
  QualifiedExecutionOutcome,
  QualifiedExecutionRefusal,
  QualifiedExecutionRequest,
  QualifiedNativeExecutionHost,
  QualifiedOutput,
} from './qualified-types'
import type { QualifiedInputAllocation } from './qualified-inputs'

export { buildScrubbedVerificationEnv } from './qualified-environment'
export { createVerifiedNativeExecutionHost } from './qualified-native'
export type {
  IsolationProfileKind,
  QualifiedExecutionOutcome,
  QualifiedExecutionRequest,
  QualifiedNativeExecutionHost,
} from './qualified-types'

const MAX_EXECUTABLE_BYTES = 256 * 1024 * 1024
const CARGO_SUPPORT_LIMITS = Object.freeze({ files: 512, perFile: 512 * 1024 * 1024, total: 2 * 1024 ** 3 })
const FILE_IDENTITY_FIELDS = ['dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'size', 'mtimeNs', 'ctimeNs'] as const
type ResourceFileIdentity = Readonly<Pick<fs.BigIntStats, typeof FILE_IDENTITY_FIELDS[number]>>
type ResourceFile = Readonly<{ path: string; sha256: string; identity: ResourceFileIdentity }>
type ResourceSelection = Readonly<{ path: string; sha256?: string }>
type ResourceCaptureOptions = Readonly<{ assertActive?: () => void }>
type CargoGeneration = Readonly<{
  rustc: ResourceFile
  supportingFiles: readonly ResourceFile[]
  supportingFilesDigest: string
}>
const CARGO_RESOURCE_ENV = new Set([
  'CARGO_HOME', 'CARGO_TARGET_DIR', 'CARGO_NET_OFFLINE', 'CARGO_INCREMENTAL', 'RUSTC', 'RUSTDOC',
])
const INPUT_LIMITS = Object.freeze({
  maxFiles: 4096,
  maxBytesPerFile: 8 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
})
const OUTPUT_ZERO = Object.freeze({
  text: '',
  retainedBytes: 0,
  seenBytes: 0,
  truncated: true,
  complete: false,
})

function digest(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function refused(
  code: QualifiedExecutionRefusal['code'],
  reason: string,
): QualifiedExecutionRefusal {
  return Object.freeze({
    status: 'refused',
    code,
    reason,
    cleanupConfirmed: true,
  })
}

export function digestQualifiedExecutable(executable: string): string {
  if (!path.isAbsolute(executable) || executable.includes('\0')) {
    throw new Error('Qualified executable must be a canonical absolute path')
  }
  if (fs.realpathSync(executable) !== executable) {
    throw new Error('Qualified executable must not be an alias')
  }
  const fd = fs.openSync(
    executable,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  )
  try {
    const before = fs.fstatSync(fd, { bigint: true })
    if (
      !before.isFile() ||
      before.size <= 0n ||
      before.size > BigInt(MAX_EXECUTABLE_BYTES)
    ) {
      throw new Error('Qualified executable must be a bounded regular file')
    }
    const bytes = Buffer.alloc(Number(before.size))
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.readSync(
        fd,
        bytes,
        offset,
        bytes.length - offset,
        offset,
      )
      if (count === 0)
        throw new Error('Qualified executable changed while being hashed')
      offset += count
    }
    const after = fs.fstatSync(fd, { bigint: true })
    if (after.size !== before.size)
      throw new Error('Qualified executable size drifted while hashing')
    return digest(bytes)
  } finally {
    fs.closeSync(fd)
  }
}

function resourcePath(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0') || Buffer.byteLength(value) > 4096) {
    throw new Error('Cargo resources require bounded canonical absolute file paths')
  }
}

function resourceHash(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error('Cargo resources require lowercase SHA-256 identities')
  }
}

function snapshotSupportingPaths(paths: readonly string[], assertActive?: () => void): readonly string[] {
  assertActive?.()
  if (!Array.isArray(paths) || paths.length > CARGO_SUPPORT_LIMITS.files) {
    throw new Error('Cargo supporting files require an explicit array of at most 512 files')
  }
  const selected = [...paths]
  const seen = new Set<string>()
  for (const selectedPath of selected) {
    assertActive?.()
    resourcePath(selectedPath)
    if (seen.has(selectedPath)) throw new Error('Cargo supporting files must have unique paths')
    seen.add(selectedPath)
  }
  return Object.freeze(selected.sort())
}

function snapshotSupportingFiles(files: readonly QualifiedCargoSupportingFile[]): readonly QualifiedCargoSupportingFile[] {
  if (!Array.isArray(files) || files.length > CARGO_SUPPORT_LIMITS.files) {
    throw new Error('Cargo supporting files require an explicit array of at most 512 files')
  }
  const seen = new Set<string>()
  const captured: QualifiedCargoSupportingFile[] = []
  for (const file of files) {
    if (!file || typeof file !== 'object' || Array.isArray(file) || Object.keys(file).some(key => key !== 'path' && key !== 'sha256')) {
      throw new Error('Cargo supporting files accept only path and sha256 fields')
    }
    const { path: selected, sha256 } = file
    resourcePath(selected)
    resourceHash(sha256)
    if (seen.has(selected)) throw new Error('Cargo supporting files must have unique paths')
    seen.add(selected)
    captured.push(Object.freeze({ path: selected, sha256 }))
  }
  return Object.freeze(captured.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}

function snapshotCargoResources(resources: QualifiedCargoResources): QualifiedCargoResources {
  if (!resources || typeof resources !== 'object' || Array.isArray(resources) ||
    Object.keys(resources).some(key => !['rustc', 'rustcSha256', 'supportingFiles'].includes(key))) {
    throw new Error('Cargo resources accept only rustc, rustcSha256 and supportingFiles fields')
  }
  const { rustc, rustcSha256, supportingFiles } = resources
  resourcePath(rustc)
  resourceHash(rustcSha256)
  const files = snapshotSupportingFiles(supportingFiles)
  if (files.some(file => file.path === rustc)) throw new Error('Cargo rustc must be distinct from supporting files')
  return Object.freeze({ rustc, rustcSha256, supportingFiles: files })
}

function fileIdentity(stat: fs.BigIntStats): ResourceFileIdentity {
  return Object.freeze(Object.fromEntries(FILE_IDENTITY_FIELDS.map(key => [key, stat[key]]))) as ResourceFileIdentity
}

function assertResourceIdentity(expected: ResourceFileIdentity, observed: ResourceFileIdentity): void {
  if (FILE_IDENTITY_FIELDS.some(key => expected[key] !== observed[key])) {
    throw new Error('Cargo resource file generation changed')
  }
}

function observeResourceFile(selected: string, maxBytes: number, executable = false): ResourceFileIdentity {
  canonicalPrivatePath(selected, 'Cargo resource')
  const stat = fs.lstatSync(selected, { bigint: true })
  if (!stat.isFile() || stat.size < (executable ? 1n : 0n) || stat.size > BigInt(maxBytes)) {
    throw new Error('Cargo resource must be a bounded regular file')
  }
  return fileIdentity(stat)
}

/** Bounded streaming read; pin both the descriptor and the canonical path generation. */
function captureResourceFile(
  file: ResourceSelection,
  initial: ResourceFileIdentity,
  maxBytes: number,
  executable = false,
  assertActive?: () => void,
): ResourceFile {
  assertActive?.()
  assertResourceIdentity(initial, observeResourceFile(file.path, maxBytes, executable))
  assertActive?.()
  const fd = fs.openSync(file.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    assertActive?.()
    const before = fs.fstatSync(fd, { bigint: true })
    if (!before.isFile()) throw new Error('Cargo resource is not a regular file')
    assertResourceIdentity(initial, before)
    const hash = createHash('sha256')
    const buffer = Buffer.alloc(Math.min(1024 * 1024, Number(before.size)))
    for (let offset = 0; offset < Number(before.size);) {
      assertActive?.()
      const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, Number(before.size) - offset), offset)
      assertActive?.()
      if (count === 0) throw new Error('Cargo resource changed during streaming read')
      hash.update(buffer.subarray(0, count))
      offset += count
    }
    assertActive?.()
    assertResourceIdentity(initial, fs.fstatSync(fd, { bigint: true }))
    assertResourceIdentity(initial, observeResourceFile(file.path, maxBytes, executable))
    const sha256 = hash.digest('hex')
    assertActive?.()
    if (file.sha256 !== undefined && sha256 !== file.sha256) throw new Error('Cargo resource SHA-256 differs from the host-selected identity')
    return Object.freeze({ path: file.path, sha256, identity: initial })
  } finally {
    fs.closeSync(fd)
  }
}

/** Shared reader for path-only selection and expected-hash verification. Inputs are snapshotted by callers. */
function captureSupportingFiles(selected: readonly ResourceSelection[], assertActive?: () => void) {
  assertActive?.()
  let total = 0
  // Check the entire size budget before streaming any large file.
  const planned = selected.map(file => {
    assertActive?.()
    const identity = observeResourceFile(file.path, CARGO_SUPPORT_LIMITS.perFile)
    assertActive?.()
    total += Number(identity.size)
    if (total > CARGO_SUPPORT_LIMITS.total) throw new Error('Cargo supporting files exceed the 2 GiB total byte limit')
    return { file, identity }
  })
  const captured = Object.freeze(planned.map(({ file, identity }) =>
    captureResourceFile(file, identity, CARGO_SUPPORT_LIMITS.perFile, false, assertActive)))
  for (const file of captured) {
    assertActive?.()
    assertResourceIdentity(file.identity, observeResourceFile(file.path, CARGO_SUPPORT_LIMITS.perFile))
  }
  const manifest = Object.freeze({
    files: captured,
    digest: digest(JSON.stringify(captured.map(file => [file.path, file.sha256]))),
  })
  assertActive?.()
  return manifest
}

/** Select exactly the host's paths; no autodiscovery or runtime-closure certification. */
export function captureQualifiedSupportingFiles(
  paths: readonly string[],
  options: ResourceCaptureOptions = {},
): Readonly<{ files: readonly QualifiedCargoSupportingFile[]; digest: string }> {
  const { assertActive } = options
  const selected = snapshotSupportingPaths(paths, assertActive).map(selectedPath => Object.freeze({ path: selectedPath }))
  const captured = captureSupportingFiles(selected, assertActive)
  const files = Object.freeze(captured.files.map(file => Object.freeze({ path: file.path, sha256: file.sha256 })))
  assertActive?.()
  return Object.freeze({ files, digest: captured.digest })
}

/** Internal host-manifest helper: hashes exactly selected files, never discovers a runtime closure. */
export function digestQualifiedSupportingFiles(files: readonly QualifiedCargoSupportingFile[]): string {
  return captureSupportingFiles(snapshotSupportingFiles(files)).digest
}

function captureCargoGeneration(resources: QualifiedCargoResources, assertActive: () => void): CargoGeneration {
  assertActive()
  const selected = { path: resources.rustc, sha256: resources.rustcSha256 }
  const initial = observeResourceFile(selected.path, MAX_EXECUTABLE_BYTES, true)
  const rustc = captureResourceFile(selected, initial, MAX_EXECUTABLE_BYTES, true, assertActive)
  const supporting = captureSupportingFiles(resources.supportingFiles, assertActive)
  assertActive()
  assertResourceIdentity(rustc.identity, observeResourceFile(rustc.path, MAX_EXECUTABLE_BYTES, true))
  assertActive()
  return Object.freeze({ rustc, supportingFiles: supporting.files, supportingFilesDigest: supporting.digest })
}

function assertCargoGeneration(resources: QualifiedCargoResources, expected: CargoGeneration, assertActive: () => void): void {
  const observed = captureCargoGeneration(resources, assertActive)
  assertResourceIdentity(expected.rustc.identity, observed.rustc.identity)
  if (expected.supportingFilesDigest !== observed.supportingFilesDigest) throw new Error('Cargo supporting files changed')
  expected.supportingFiles.forEach((file, index) => {
    assertActive()
    assertResourceIdentity(file.identity, observed.supportingFiles[index]!.identity)
  })
  assertActive()
}

export function buildScopedVerificationEnvironment(request: {
  ambient?: Readonly<Record<string, string | undefined>>
  explicit?: Readonly<Record<string, string>>
  scratchDir: string
  readOnlyCacheDir?: string
}) {
  return buildScopedExecutionEnvironment({
    ambient: request.ambient ?? {},
    explicit: request.explicit ?? {},
    path: request.explicit?.PATH ?? '/usr/bin:/bin',
    scratchDirectory: request.scratchDir,
    ...(request.readOnlyCacheDir !== undefined
      ? { readOnlyCacheDirectory: request.readOnlyCacheDir }
      : {}),
  })
}

/** A candidate policy only; no native Apple target entry is claimed by this helper. */
export function buildDarwinConfinementCommand(input: {
  executable: string
  args: readonly string[]
  scratchDir: string
  inputRoot?: string
  readOnlyCacheDir?: string
  runtimePaths?: readonly string[]
}): { executable: string; args: readonly string[] } {
  const quote = (value: string) =>
    `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  if (
    !path.isAbsolute(input.executable) ||
    !path.isAbsolute(input.scratchDir) ||
    (input.inputRoot !== undefined && !path.isAbsolute(input.inputRoot))
  ) {
    throw new Error(
      'Seatbelt candidate requires absolute executable and scratch paths',
    )
  }
  const profile = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow signal)',
    '(allow sysctl-read)',
    '(allow file-read-metadata)',
    ...[
      input.inputRoot ?? path.dirname(input.executable),
      ...(input.runtimePaths ?? []),
      ...(input.readOnlyCacheDir ? [input.readOnlyCacheDir] : []),
    ].map((root) => `(allow file-read* (subpath ${quote(root)}))`),
    `(allow file-write* (subpath ${quote(input.scratchDir)}))`,
  ].join(' ')
  return {
    executable: 'sandbox-exec',
    args: Object.freeze(['-p', profile, input.executable, ...input.args]),
  }
}

export function buildWindowsConfinementCommand(_input?: unknown): never {
  throw new Error(
    'AppContainer/Job_Object backend is not registered; refusing a PowerShell substitute',
  )
}

export function buildLinuxConfinementCommand(
  _input: unknown,
  _host?: QualifiedNativeExecutionHost,
): never {
  throw new Error(
    'Only a registered verified native host can select Linux confinement; command construction is not admission',
  )
}

/** Capability discovery is separately per-OS verified, never inferred from PATH. */
export function detectHostIsolationProfiles(_platform?: string): readonly [] {
  return []
}

function validateRequest(
  request: QualifiedExecutionRequest,
): QualifiedExecutionRefusal | undefined {
  if (
    !path.isAbsolute(request.executable) ||
    request.executable.includes('\0') ||
    !Array.isArray(request.args) ||
    request.args.length > 256 ||
    request.args.some(
      (argument) =>
        typeof argument !== 'string' ||
        argument.includes('\0') ||
        Buffer.byteLength(argument) > 16 * 1024,
    )
  ) {
    return refused(
      'INVALID_EXECUTABLE_OR_ARGS',
      'Executable and literal arguments must be bounded strings',
    )
  }
  if (
    !Number.isSafeInteger(request.timeoutMs) ||
    request.timeoutMs <= 0 ||
    !Number.isSafeInteger(request.maxOutputBytes) ||
    request.maxOutputBytes <= 0 ||
    request.maxOutputBytes > 1024 * 1024 * 1024
  ) {
    return refused(
      'INVALID_BUDGET',
      'Verification requires finite wall-clock and output limits',
    )
  }
  if (
    request.requiredProfile !== 'native-sandbox' ||
    request.effectClass !== 'isolated-local'
  ) {
    if (!request.supportedProfiles.includes(request.requiredProfile)) {
      return refused(
        'UNSUPPORTED_ISOLATION_PROFILE',
        `Required profile ${request.requiredProfile} is unavailable`,
      )
    }
    if (!request.approvedTarget) {
      return refused(
        'MISSING_EXTERNAL_APPROVAL',
        'An external/attached profile requires an approved target',
      )
    }
    return refused(
      'EXTERNAL_PROFILE_NOT_REGISTERED',
      'The requested non-local engine has no admitted host profile',
    )
  }
  if (
    request.useOsConfinement === false ||
    !request.supportedProfiles.includes('native-sandbox')
  ) {
    return refused(
      'UNSUPPORTED_ISOLATION_PROFILE',
      'Required native confinement is not selected',
    )
  }
  if (!request.host) {
    return refused(
      'NATIVE_PROFILE_REQUIRED',
      'A registered native host object is required; profile labels are not authority',
    )
  }
  if (request.signal?.aborted) {
    return refused(
      'NATIVE_PROFILE_REQUIRED',
      'Verification was cancelled before launch',
    )
  }
  return undefined
}

function stageFailure(
  request: QualifiedExecutionRequest,
  identity: QualifiedExecutionIdentity,
  stopReason: StopReason,
  privateScratch: boolean,
  startedAt: number,
  cause: string | undefined,
  processScope: CleanupResult | undefined,
  dispatched: boolean,
): QualifiedExecutionOutcome {
  return Object.freeze({
    status:
      stopReason === 'deadline'
        ? 'timeout'
        : stopReason === 'owner-cancel'
          ? 'cancelled'
          : 'unavailable',
    exitCode: null,
    stdout: '',
    stderr: '',
    truncated: true,
    cleanupConfirmed:
      privateScratch &&
      (!dispatched || processScope?.status === 'complete'),
    durationMs: performance.now() - startedAt,
    output: { stdout: OUTPUT_ZERO, stderr: OUTPUT_ZERO },
    identity,
    profile: 'native-sandbox',
    backend: request.host?.backend ?? 'native-exec',
    enforcedCapabilities: [],
    ...(processScope
      ? {
          cleanup: {
            processScope,
            privateScratch,
            observationsComplete: false,
          },
        }
      : { cleanup: { privateScratch, observationsComplete: false } }),
    eligibleForPropertyAnalysis: false,
    ...(cause ? { notice: cause } : {}),
  })
}

function cleanupInput(
  allocation: QualifiedInputAllocation | undefined,
): boolean {
  if (!allocation) return true
  try {
    allocation.cleanupPrivateRoot()
    return true
  } catch {
    return false
  }
}

/** Wait for a bounded cleanup operation without converting timeout to confirmed cleanup. */
async function boundedCleanup(
  scope: OwnedProcessScope,
  reason: StopReason,
  force = false,
): Promise<CleanupResult | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      scope.requestStop(reason, force),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 2_000)
      }),
    ])
  } catch {
    return undefined
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function boundedAdmission<T>(
  operation: Promise<T>,
  timeoutMs: number,
  onDeadline: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          onDeadline()
          reject(new Error('Qualified admission deadline exhausted'))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function requestRelativeWorkingDirectory(value: string | undefined): string {
  const relative = value ?? '.'
  if (
    typeof relative !== 'string' ||
    relative.includes('\\') ||
    relative.includes('\0') ||
    relative.startsWith('/') ||
    relative.split('/').some((part) => part === '..')
  ) {
    throw new Error(
      'Verification working directory must be inside the pinned input',
    )
  }
  return relative.startsWith('./') ? relative.slice(2) || '.' : relative
}

/**
 * Exact target execution through the existing admitted native launch registry.
 * Any missing enforcement/output/cleanup observation is explicit, not an OS-label fallback.
 */
export async function executeQualifiedVerification(
  request: QualifiedExecutionRequest,
): Promise<QualifiedExecutionOutcome> {
  const startedAt = performance.now()
  const rejected = validateRequest(request)
  if (rejected) return rejected
  const deadlineAt = startedAt + request.timeoutMs
  const termination: { reason: StopReason } = { reason: 'normal-leader-exit' }
  const prepareCancellation = new AbortController()
  const onRequestAbort = () => {
    if (termination.reason !== 'deadline') termination.reason = 'owner-cancel'
    prepareCancellation.abort(new Error('Qualified verification cancelled'))
  }
  const onDeadline = () => {
    termination.reason = 'deadline'
    prepareCancellation.abort(new Error('Qualified execution deadline exhausted'))
  }
  // Timers cannot fire during synchronous hashing. Sample the absolute deadline and
  // caller signal around each bounded read, including after native cleanup completes.
  const assertCargoActive = () => {
    if (performance.now() >= deadlineAt) onDeadline()
    if (request.signal?.aborted) onRequestAbort()
    prepareCancellation.signal.throwIfAborted()
  }
  // Capture nested request data and verify every selected file before allocating or launching.
  let cargoResources: QualifiedCargoResources | undefined
  let cargoGeneration: CargoGeneration | undefined
  try {
    if (request.cargoResources !== undefined) {
      cargoResources = snapshotCargoResources(request.cargoResources)
      cargoGeneration = captureCargoGeneration(cargoResources, assertCargoActive)
    }
  } catch (error) {
    return refused(
      termination.reason === 'normal-leader-exit' ? 'INVALID_CARGO_RESOURCES' : 'NATIVE_ENFORCEMENT_UNAVAILABLE',
      error instanceof Error ? error.message : String(error),
    )
  }
  const host = request.host!
  let allocation: QualifiedInputAllocation | undefined
  request.signal?.addEventListener('abort', onRequestAbort, { once: true })
  if (request.signal?.aborted) onRequestAbort()
  let timer: ReturnType<typeof setTimeout> | undefined
  let handle: NodeDispatchHandle | undefined
  let dispatched = false
  let scopeCleanup: CleanupResult | undefined
  let failure: string | undefined
  let native: NativeFinalResult | undefined
  let outputLimitEnforced = false
  let identity: QualifiedExecutionIdentity | undefined
  let registration:
    ReturnType<typeof qualifiedNativeProfileRegistration> | undefined
  try {
    const sourceRoot = canonicalPrivatePath(
      request.inputRoot ?? request.cwd,
      'Input root',
    )
    allocation = prepareQualifiedInput({
      sourceRoot,
      scratchParent: canonicalPrivatePath(request.scratchDir, 'Scratch parent'),
      limits: INPUT_LIMITS,
      includeFiles: request.includeFiles,
    })
    assertQualifiedAllocation(allocation)
    if (request.toolchainIdentity?.inputDigest !== undefined &&
        request.toolchainIdentity.inputDigest !== allocation.ownershipDigest) {
      throw new Error('Input bytes differ from the qualified compiler decision')
    }
    if (request.readOnlyCacheDir) {
      const cache = canonicalPrivatePath(
        request.readOnlyCacheDir,
        'Read-only cache',
      )
      if (
        isPathInside(cache, allocation.inputRoot) ||
        isPathInside(allocation.inputRoot, cache) ||
        isPathInside(cache, allocation.scratchDir) ||
        isPathInside(allocation.scratchDir, cache)
      ) {
        throw new Error('Read-only cache must not overlap input or scratch')
      }
    }
    const executableSha256 = digestQualifiedExecutable(request.executable)
    if (
      executableSha256 !== request.toolchainIdentity?.executableDigest &&
      request.toolchainIdentity?.executableDigest
    ) {
      throw new Error(
        'Executable bytes differ from the qualified toolchain identity',
      )
    }
    registration = qualifiedNativeProfileRegistration(host)
    if (request.readOnlyCacheDir && !registration.cache?.verify()) {
      throw new Error(
        'Read-only cache generation differs from the host-selected immutable contents',
      )
    }
    if (
      request.readOnlyCacheDir &&
      registration.cache?.directory !== request.readOnlyCacheDir
    ) {
      throw new Error('Read-only cache differs from the host-selected cache')
    }
    const cwdRelative = requestRelativeWorkingDirectory(
      request.workingDirectory,
    )
    const cwd = path.join(allocation.inputRoot, ...cwdRelative.split('/'))
    if (
      !isPathInside(allocation.inputRoot, cwd) ||
      !fs.lstatSync(cwd).isDirectory()
    ) {
      throw new Error(
        'Verification working directory is not owned by the snapshot',
      )
    }
    const safeEnvironment = buildScopedExecutionEnvironment({
      ambient: request.ambientEnvironment ?? {},
      explicit: cargoResources
        ? Object.fromEntries(Object.entries(request.extraEnv ?? {}).filter(([name]) => !CARGO_RESOURCE_ENV.has(name.toUpperCase())))
        : request.extraEnv ?? {},
      path: request.extraEnv?.PATH ?? '/usr/bin:/bin',
      scratchDirectory: allocation.scratchDir,
      ...(request.readOnlyCacheDir
        ? { readOnlyCacheDirectory: request.readOnlyCacheDir }
        : {}),
    })
    let environment = safeEnvironment
    if (cargoResources) {
      for (const directory of ['home', 'tmp', 'cargo-home', 'cargo-target']) {
        fs.mkdirSync(path.join(allocation.scratchDir, directory), { recursive: true, mode: 0o700 })
      }
      // Typed resource locations win after explicit safe environment selection.
      // No RUSTDOC selection, argument expansion, callback or string template is admitted here.
      const entries = Object.entries({
        ...safeEnvironment.env,
        CARGO_HOME: path.join(allocation.scratchDir, 'cargo-home'),
        CARGO_TARGET_DIR: path.join(allocation.scratchDir, 'cargo-target'),
        CARGO_NET_OFFLINE: 'true',
        CARGO_INCREMENTAL: '0',
        RUSTC: cargoResources.rustc,
      }).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      environment = Object.freeze({ ...safeEnvironment, env: Object.freeze(Object.fromEntries(entries)), digest: digest(JSON.stringify(entries)) })
    }
    identity = Object.freeze({
      executable: request.executable,
      executableSha256,
      argumentDigest: digest(JSON.stringify(request.args)),
      environmentDigest: environment.digest,
      inputDigest: allocation.ownershipDigest,
      paths: Object.freeze({ inputRoot: allocation.inputRoot, workingDirectory: cwd, scratchDir: allocation.scratchDir }),
      ...(cargoResources && cargoGeneration
        ? { cargo: Object.freeze({ rustc: cargoResources.rustc, rustcSha256: cargoResources.rustcSha256, supportingFilesDigest: cargoGeneration.supportingFilesDigest }) }
        : {}),
      ...(request.readOnlyCacheDir && registration.cache
        ? { cacheDigest: registration.cache.identity }
        : {}),
    })
    const branchId = `qualified-verification-${randomUUID()}`
    const remainingMs =
      request.timeoutMs - Math.floor(performance.now() - startedAt)
    if (remainingMs <= 0) {
      termination.reason = 'deadline'
      throw new Error('Qualified execution budget exhausted during preparation')
    }
    const bound = registration.bindAttempt({
      inputRoot: allocation.inputRoot,
      scratchDir: allocation.scratchDir,
      sourceRoot,
      useCache: Boolean(request.readOnlyCacheDir),
      remainingMs,
      qualified: {
        executableSha256,
        environmentDigest: environment.digest,
        inputDigest: allocation.ownershipDigest,
        ...(cargoResources ? { scratchRefer: allocation.scratchDir } : {}),
        validateBeforeEntry: () => {
          if (cargoResources) assertCargoActive()
          assertQualifiedAllocation(allocation!)
          if (cargoResources && cargoGeneration) assertCargoGeneration(cargoResources, cargoGeneration, assertCargoActive)
        },
      },
    })
    if (!bound.ok) throw new Error(bound.cause)
    const executionContext = bound.value
    timer = setTimeout(onDeadline, Math.min(remainingMs, 0x7fffffff))
    const prepared = prepareNodeLaunch({
      executionContext,
      executable: request.executable,
      argv: [...request.args],
      cwd,
      family: 'diagnostic-build-version-scip',
      branchId,
      environmentOverlay: environment.env,
      adapterOptions: {
        runtime: 'node',
        shell: false,
        detached: true,
        qualifiedLocalVerification: 'v1',
        stdio: 'ignore,pipe,pipe',
        maxRetainedOutputBytes: request.maxOutputBytes,
      },
    })
    if (!prepared.ok) throw new Error(prepared.cause)
    const admitted = await boundedAdmission(
      admitNodeLaunch(prepared.value, prepareCancellation.signal),
      remainingMs,
      onDeadline,
    )
    if (!admitted.ok) throw new Error(admitted.cause)
    const spawnProcess: CodebuffSpawn =
      executionContext.spawn ??
      ((command, argv = [], options) =>
        nodeSpawn(command, [...argv], options ?? {}))
    prepareCancellation.signal.throwIfAborted()
    dispatched = true
    const launched = dispatchNodeLaunch(
      admitted.value,
      (target) =>
        spawnProcess(target.executable, [...target.argv], {
          cwd: target.cwd,
          env: target.env,
          detached: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      {
        scopeCancellation: {
          signal: prepareCancellation.signal,
          deadline: () => termination.reason === 'deadline',
        },
      },
    )
    if (!launched.ok) throw new Error(launched.cause)
    handle = launched.value
    if (!handle.nativeResult)
      throw new Error('Native host did not select the required native backend')
    const started = await handle.started
    if (!started.ok) throw new Error(started.cause)
    const final = await handle.nativeResult
    if (!final.ok) throw new Error(final.cause)
    native = final.value
    if (timer) clearTimeout(timer)
    scopeCleanup = await boundedCleanup(handle.scope, termination.reason)
    if (scopeCleanup?.selectedLimitSatisfied === false)
      termination.reason = 'deadline'
    outputLimitEnforced = native.outputAuthority === 'host-spool'
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  } finally {
    if (timer) clearTimeout(timer)
    if (handle && !scopeCleanup) {
      scopeCleanup = await boundedCleanup(
        handle.scope,
        failure ? 'adapter-error' : termination.reason,
        true,
      )
    }
    request.signal?.removeEventListener('abort', onRequestAbort)
  }

  if (!identity) {
    const privateScratch = cleanupInput(allocation)
    return Object.freeze({
      ...refused(
        termination.reason === 'owner-cancel'
          ? 'NATIVE_PROFILE_REQUIRED'
          : 'INPUT_SNAPSHOT_FAILED',
        failure ?? 'Unable to prepare a verified input or execution identity',
      ),
      cleanupConfirmed: privateScratch,
    })
  }
  if (!handle || !native) {
    return stageFailure(
      request,
      identity,
      termination.reason,
      (!dispatched || scopeCleanup?.status === 'complete') && cleanupInput(allocation),
      startedAt,
      failure,
      scopeCleanup,
      dispatched,
    )
  }
  const observations = inspectQualifiedNativeObservations({
    native,
    cleanup: scopeCleanup ?? null,
    outputLimitEnforced,
  })
  let unchangedInput = false
  let unchangedExecutable = false
  try {
    assertQualifiedAllocation(allocation!)
    unchangedInput = true
    unchangedExecutable =
      digestQualifiedExecutable(request.executable) ===
      identity.executableSha256
  } catch (error) {
    failure ??= error instanceof Error ? error.message : String(error)
  }
  let unchangedCargo = !cargoResources
  if (cargoResources && cargoGeneration) {
    try {
      assertCargoGeneration(cargoResources, cargoGeneration, assertCargoActive)
      unchangedCargo = true
    } catch (error) {
      failure ??= error instanceof Error ? error.message : String(error)
    }
  }
  const unchangedCache = !request.readOnlyCacheDir || registration?.cache?.verify() === true
  const privateScratch = scopeCleanup?.status === 'complete' && cleanupInput(allocation)
  const sealedExecutable = native.sealedExecutableSha256 === identity.executableSha256
  if (cargoResources) {
    try {
      assertCargoActive()
    } catch (error) {
      failure ??= error instanceof Error ? error.message : String(error)
    }
  }
  const stopped =
    termination.reason === 'deadline'
      ? 'timeout'
      : termination.reason === 'owner-cancel'
        ? 'cancelled'
        : undefined
  const complete =
    scopeCleanup?.status === 'complete' &&
    observations.cleanupComplete &&
    privateScratch
  const stable = unchangedInput && unchangedExecutable && unchangedCache && unchangedCargo
  const eligible =
    complete &&
    observations.outputComplete &&
    !observations.truncated &&
    stable &&
    observations.exitCode !== null &&
    !stopped &&
    !failure &&
    !native.cause &&
    outputLimitEnforced && sealedExecutable
  const status =
    stopped ??
    (failure
      ? 'unavailable'
      : observations.cleanupComplete && observations.outputComplete
        ? 'completed'
        : 'inconclusive')
  return Object.freeze({
    status,
    exitCode: observations.exitCode,
    stdout: observations.stdout.text,
    stderr: observations.stderr.text,
    truncated: observations.truncated || !observations.outputComplete,
    cleanupConfirmed: complete,
    durationMs: performance.now() - startedAt,
    output: { stdout: observations.stdout, stderr: observations.stderr },
    identity: Object.freeze({
      ...identity,
      ...(identity.cargo && unchangedCargo
        ? { cargo: Object.freeze({ ...identity.cargo, postRunSupportingFilesDigest: identity.cargo.supportingFilesDigest, postRunRustcSha256: identity.cargo.rustcSha256 }) }
        : {}),
      ...(unchangedInput ? { postRunInputDigest: identity.inputDigest } : {}),
      ...(unchangedExecutable
        ? { postRunExecutableSha256: identity.executableSha256 }
        : {}),
      ...(request.readOnlyCacheDir && unchangedCache && registration?.cache
        ? { postRunCacheDigest: registration.cache.identity }
        : {}),
    }),
    profile: 'native-sandbox',
    backend: 'native-exec',
    enforcedCapabilities: sealedExecutable && complete
      ? [...observations.capabilities, 'sealed-executable' as const]
      : observations.capabilities,
    cleanup: {
      ...(scopeCleanup ? { processScope: scopeCleanup } : {}),
      privateScratch,
      observationsComplete:
        observations.cleanupComplete && observations.outputComplete,
    },
    resourceUsage: observations.resourceUsage,
    eligibleForPropertyAnalysis: eligible,
    ...(failure || observations.refusedReason || !stable
      ? {
          notice:
            failure ??
            (!unchangedExecutable
              ? 'Executable generation drifted during verification'
              : !unchangedInput
                ? 'Input snapshot changed during verification'
                : !unchangedCache
                  ? 'Read-only cache generation changed during verification'
                  : observations.refusedReason),
        }
      : {}),
  })
}
