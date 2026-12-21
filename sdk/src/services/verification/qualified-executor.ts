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
  deriveExecutionContext,
  type NodeDispatchHandle,
} from '../execution-launch'
import { buildScopedExecutionEnvironment } from './qualified-environment'
import {
  assertQualifiedAllocation,
  canonicalPrivatePath,
  isPathInside,
  prepareQualifiedInput,
} from './qualified-inputs'
import { strictQualifiedNativeProfile } from './qualified-native-internals'
import { qualifiedNativeProfileRegistration } from './qualified-native'
import { inspectQualifiedNativeObservations } from './qualified-native-observations'

import type { NativeFinalResult } from '../native-exec'
import type { ToolchainExecutionContext } from '../toolchain-execution'
import type {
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
  processScope?: CleanupResult,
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
      (processScope === undefined || processScope.status === 'complete'),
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

function verifyExactInputImage(allocation: QualifiedInputAllocation): boolean {
  assertQualifiedAllocation(allocation)
  const files: { path: string; mode: number; bytes: Buffer }[] = []
  const visit = (relative: string): void => {
    const source = path.join(
      allocation.inputRoot,
      ...relative.split('/').filter(Boolean),
    )
    const stat = fs.lstatSync(source)
    if (stat.isSymbolicLink())
      throw new Error('Input snapshot contains a symbolic link')
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(source).sort()) {
        if (
          name === '.' ||
          name === '..' ||
          name.includes('/') ||
          name.includes('\\')
        ) {
          throw new Error('Unexpected input path separator')
        }
        visit(relative ? `${relative}/${name}` : name)
      }
    } else if (
      stat.isFile() &&
      stat.size <= INPUT_LIMITS.maxBytesPerFile &&
      (stat.mode & 0o777) === 0o400
    ) {
      files.push({
        path: relative,
        mode: 0o400,
        bytes: fs.readFileSync(source),
      })
    } else {
      throw new Error(
        'Input snapshot no longer contains only private read-only regular files',
      )
    }
  }
  visit('')
  const currentDigest = digest(
    JSON.stringify({
      format: 1,
      files: files.map((file) => ({
        path: file.path,
        mode: file.mode,
        digest: digest(file.bytes),
        bytes: file.bytes.length,
      })),
    }),
  )
  return (
    currentDigest === allocation.ownershipDigest &&
    files.length <= INPUT_LIMITS.maxFiles &&
    files.reduce((total, file) => total + file.bytes.length, 0) <=
      INPUT_LIMITS.maxTotalBytes
  )
}

/**
 * Exact target execution through the existing admitted native launch registry.
 * Any missing enforcement/output/cleanup observation is explicit, not an OS-label fallback.
 */
export async function executeQualifiedVerification(
  request: QualifiedExecutionRequest,
): Promise<QualifiedExecutionOutcome> {
  const rejected = validateRequest(request)
  if (rejected) return rejected
  const host = request.host!
  const startedAt = performance.now()
  let allocation: QualifiedInputAllocation | undefined
  const termination: { reason: StopReason } = { reason: 'normal-leader-exit' }
  const prepareCancellation = new AbortController()
  const onRequestAbort = () => {
    if (termination.reason !== 'deadline') termination.reason = 'owner-cancel'
    prepareCancellation.abort(new Error('Qualified verification cancelled'))
  }
  request.signal?.addEventListener('abort', onRequestAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  let handle: NodeDispatchHandle | undefined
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
    const environment = buildScopedExecutionEnvironment({
      ambient: request.ambientEnvironment ?? {},
      explicit: request.extraEnv ?? {},
      path: request.extraEnv?.PATH ?? '/usr/bin:/bin',
      scratchDirectory: allocation.scratchDir,
      ...(request.readOnlyCacheDir
        ? { readOnlyCacheDirectory: request.readOnlyCacheDir }
        : {}),
    })
    identity = Object.freeze({
      executable: request.executable,
      executableSha256,
      argumentDigest: digest(JSON.stringify(request.args)),
      environmentDigest: environment.digest,
      inputDigest: allocation.ownershipDigest,
      ...(registration.cache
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
    const baseContext: ToolchainExecutionContext = Object.freeze({
      ...host.context,
      allowedPaths: Object.freeze([allocation.scratchDir]),
      projectRoot: allocation.inputRoot,
      profile: strictQualifiedNativeProfile,
    })
    const derived = deriveExecutionContext(
      baseContext,
      branchId,
      Object.freeze({ kind: 'finite', durationMs: remainingMs }),
    )
    if (!derived.ok) throw new Error(derived.cause)
    const executionContext = derived.value as ToolchainExecutionContext
    const onDeadline = () => {
      termination.reason = 'deadline'
      prepareCancellation.abort(
        new Error('Qualified execution deadline exhausted'),
      )
    }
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
      cleanupInput(allocation),
      startedAt,
      failure,
      scopeCleanup,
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
    unchangedInput = verifyExactInputImage(allocation!)
    unchangedExecutable =
      digestQualifiedExecutable(request.executable) ===
      identity.executableSha256
  } catch (error) {
    failure ??= error instanceof Error ? error.message : String(error)
  }
  const unchangedCache = !registration?.cache || registration.cache.verify()
  const privateScratch = cleanupInput(allocation)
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
  const stable = unchangedInput && unchangedExecutable && unchangedCache
  const eligible =
    complete &&
    observations.outputComplete &&
    !observations.truncated &&
    stable &&
    observations.exitCode !== null &&
    !stopped &&
    !failure &&
    !native.cause &&
    outputLimitEnforced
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
      ...(unchangedInput ? { postRunInputDigest: identity.inputDigest } : {}),
      ...(unchangedExecutable
        ? { postRunExecutableSha256: identity.executableSha256 }
        : {}),
      ...(unchangedCache && registration?.cache
        ? { postRunCacheDigest: registration.cache.identity }
        : {}),
    }),
    profile: 'native-sandbox',
    backend: 'native-exec',
    enforcedCapabilities: observations.capabilities,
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
