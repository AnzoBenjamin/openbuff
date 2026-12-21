import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  executeQualifiedVerification,
  digestQualifiedExecutable,
} from './qualified-executor'
import {
  createVerifiedNativeExecutionHost,
  type NativeHostExecutionOptions,
} from './qualified-native'
import {
  QUALIFIED_WASM_INTERFACE,
  type QualifiedGuestObservation,
  type QualifiedNativeExecutionHost,
  type QualifiedWasmEngine,
  type QualifiedWasmExecutionRequest,
  type QualifiedExecutionOutcome,
  type QualifiedExecutionRefusal,
} from './qualified-types'

const WASM_LIMITS = Object.freeze({
  maxFuel: 1_000_000_000,
  maxMemoryBytes: 64 * 1024 * 1024,
  maxModuleBytes: 16 * 1024 * 1024,
  maxInputBytes: 64 * 1024,
  minOutputBytes: 1024,
})
const WASM_ERROR_CODES = new Set([
  'InvalidConfig',
  'HashMismatch',
  'InputBounds',
  'ModuleReadError',
  'UnsupportedInterface',
  'GuestTrap',
  'OutOfFuel',
  'ResourceLimit',
])
const registeredEngines = new WeakMap<
  QualifiedNativeExecutionHost,
  QualifiedWasmEngine
>()

function refusal(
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

function canonicalSelection(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.includes('\0') &&
    !value.includes('\\') &&
    !/[\u0000-\u001f\u007f]/.test(value) &&
    !path.posix.isAbsolute(value) &&
    path.posix.normalize(value) === value
  )
}

function selectedBytes(
  sourceRoot: string,
  relative: string,
  limit: number,
): Buffer {
  const root = fs.realpathSync(sourceRoot)
  const file = path.join(root, ...relative.split('/'))
  if (
    !file.startsWith(root + path.sep) ||
    !fs.existsSync(file) ||
    fs.realpathSync(file) !== file ||
    !fs.lstatSync(file).isFile()
  ) {
    throw new Error(
      'Selected Wasm input must be a canonical regular file owned by the source root',
    )
  }
  const bytes = fs.readFileSync(file)
  if (bytes.length > limit)
    throw new Error('Selected Wasm input exceeds the host budget')
  return bytes
}

function assertEngineDescriptor(
  input: QualifiedWasmEngine,
): QualifiedWasmEngine {
  if (
    input.implementation !== 'wasmtime' ||
    input.version !== '40.0.0' ||
    input.interfaceVersion !== QUALIFIED_WASM_INTERFACE ||
    !/^[a-f0-9]{64}$/.test(input.sha256)
  ) {
    throw new Error(
      'Wasm execution requires the pinned Wasmtime 40.0.0 core-v1 identity',
    )
  }
  // The current path/bytes are re-hashed again by the native executor, both
  // before and after target execution. No host label substitutes for this.
  const actual = digestQualifiedExecutable(input.executable)
  if (actual !== input.sha256) {
    throw new Error(
      'Selected Wasm engine differs from its registered executable identity',
    )
  }
  return Object.freeze({ ...input })
}

/** Host-only registration. A plain object with this shape has no registry entry. */
export function createVerifiedWasmExecutionHost(
  options: NativeHostExecutionOptions & { wasmEngine: QualifiedWasmEngine },
): QualifiedNativeExecutionHost {
  const engine = assertEngineDescriptor(options.wasmEngine)
  const host = createVerifiedNativeExecutionHost({
    ...options,
    native: {
      ...options.native,
      runtimePaths: Object.freeze([
        ...options.native.runtimePaths,
        engine.executable,
      ]),
    },
  })
  registeredEngines.set(host, engine)
  return host
}

/** @internal Used by composition tests; it never makes an engine configurable. */
export function qualifiedWasmEngineRegistration(
  host: QualifiedNativeExecutionHost,
): QualifiedWasmEngine {
  const engine = registeredEngines.get(host)
  if (!engine)
    throw new Error('Wasm engine is not registered on this native host')
  return engine
}

function validateWasm(
  request: QualifiedWasmExecutionRequest,
): QualifiedExecutionRefusal | undefined {
  if (
    request.requiredProfile !== 'wasm-sandbox' ||
    request.effectClass !== 'isolated-local' ||
    !request.supportedProfiles.includes('wasm-sandbox')
  ) {
    return refusal(
      'UNSUPPORTED_ISOLATION_PROFILE',
      'Qualified Wasm requires the selected isolated sandbox effect',
    )
  }
  const wasm = request.wasm
  if (
    !wasm ||
    !Number.isSafeInteger(wasm.fuel) ||
    wasm.fuel < 1 ||
    wasm.fuel > WASM_LIMITS.maxFuel ||
    !Number.isSafeInteger(wasm.maxMemoryBytes) ||
    wasm.maxMemoryBytes < 1 ||
    wasm.maxMemoryBytes > WASM_LIMITS.maxMemoryBytes ||
    !Number.isSafeInteger(request.timeoutMs) ||
    request.timeoutMs < 1 ||
    !Number.isSafeInteger(request.maxOutputBytes) ||
    request.maxOutputBytes < WASM_LIMITS.minOutputBytes
  ) {
    return refusal(
      'INVALID_BUDGET',
      'Wasm requires finite fuel, guest-memory, wall-clock, and complete JSON output bounds',
    )
  }
  if (
    !canonicalSelection(wasm.moduleFile) ||
    !/^[a-f0-9]{64}$/.test(wasm.moduleSha256) ||
    (wasm.inputFile !== undefined &&
      (!canonicalSelection(wasm.inputFile) ||
        typeof wasm.inputSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(wasm.inputSha256))) ||
    (wasm.inputFile === undefined) !== (wasm.inputSha256 === undefined)
  ) {
    return refusal(
      'INPUT_SNAPSHOT_FAILED',
      'Wasm files and their expected hashes must be canonical source-relative selections',
    )
  }
  if (!request.host || request.signal?.aborted) {
    return refusal(
      'NATIVE_PROFILE_REQUIRED',
      'A live registered native and Wasm host is required',
    )
  }
  return undefined
}

function guestObservation(
  outcome: Extract<QualifiedExecutionOutcome, { output: unknown }>,
): {
  eligible: boolean
  guest?: QualifiedGuestObservation
  notice?: string
} {
  if (
    !outcome.output.stdout.bytes ||
    !outcome.output.stdout.complete ||
    outcome.output.stderr.seenBytes !== 0
  ) {
    return {
      eligible: false,
      notice:
        'Wasm engine output must have exact, separate stdout and empty stderr observations.',
    }
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(
      outcome.output.stdout.bytes,
    )
  } catch {
    return { eligible: false, notice: 'Wasm engine output is not valid UTF-8.' }
  }
  const success =
    /^\{"interfaceVersion":"openbuff\.wasm\.core\.v1","status":"success","returnValue":(-?(?:0|[1-9][0-9]*))\}\n?$/.exec(
      text,
    )
  if (success && outcome.exitCode === 0) {
    try {
      const result = BigInt(success[1]!)
      if (result >= -(2n ** 63n) && result < 2n ** 63n) {
        return {
          eligible: true,
          guest: {
            interfaceVersion: QUALIFIED_WASM_INTERFACE,
            status: 'returned',
            returnValue: result.toString(),
          },
        }
      }
    } catch {
      // The public JSON representation deliberately cannot lose i64 precision.
    }
    return {
      eligible: false,
      notice: 'Wasm engine returned an out-of-range guest result.',
    }
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return {
      eligible: false,
      notice:
        'Wasm engine failed to produce its bounded core-v1 JSON observation.',
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      eligible: false,
      notice: 'Wasm engine observation is not a JSON object.',
    }
  }
  const observation = value as Record<string, unknown>
  if (observation.interfaceVersion !== QUALIFIED_WASM_INTERFACE) {
    return {
      eligible: false,
      notice: 'Wasm engine observation uses an unsupported interface version.',
    }
  }
  if (observation.status === 'success' && outcome.exitCode === 0) {
    return {
      eligible: false,
      notice:
        'Wasm engine result does not match its exact core-v1 representation.',
    }
  }
  if (
    observation.status !== 'error' ||
    !observation.error ||
    typeof observation.error !== 'object'
  ) {
    return {
      eligible: false,
      notice:
        'Wasm engine observation is neither a valid result nor semantic failure.',
    }
  }
  const error = observation.error as Record<string, unknown>
  if (
    typeof error.code !== 'string' ||
    typeof error.message !== 'string' ||
    !WASM_ERROR_CODES.has(error.code) ||
    error.message.length > 128
  ) {
    return {
      eligible: false,
      notice: 'Wasm engine failure is missing its typed semantic reason.',
    }
  }
  const expectedExit: Record<string, number> = {
    InvalidConfig: 2,
    HashMismatch: 2,
    InputBounds: 2,
    ModuleReadError: 2,
    GuestTrap: 3,
    OutOfFuel: 4,
    ResourceLimit: 5,
    UnsupportedInterface: 6,
  }
  if (outcome.exitCode !== expectedExit[error.code]) {
    return {
      eligible: false,
      notice: 'Wasm engine exit and semantic failure observation disagree.',
    }
  }
  const details = {
    GuestTrap: 'guest-trap',
    OutOfFuel: 'out-of-fuel',
    ResourceLimit: 'resource-limit',
    UnsupportedInterface: 'unsupported-interface',
  } as const
  const status = details[error.code as keyof typeof details] ?? 'rejected'
  const eligible =
    status === 'guest-trap' ||
    status === 'out-of-fuel' ||
    status === 'resource-limit'
  return {
    eligible,
    guest: {
      interfaceVersion: QUALIFIED_WASM_INTERFACE,
      status,
      errorCode: error.code,
    },
    ...(eligible
      ? {}
      : {
          notice: `Wasm request was rejected by the registered engine: ${error.code}.`,
        }),
  }
}

/** Hash-gated, fuelled Wasm on top of the exact admitted native execution path. */
export async function executeQualifiedWasmVerification(
  request: QualifiedWasmExecutionRequest,
): Promise<QualifiedExecutionOutcome> {
  const rejected = validateWasm(request)
  if (rejected) return rejected
  let engine: QualifiedWasmEngine
  let sourceRoot: string
  let module: Buffer
  let input: Buffer | undefined
  try {
    engine = qualifiedWasmEngineRegistration(request.host)
    sourceRoot = request.inputRoot ?? request.cwd
    module = selectedBytes(
      sourceRoot,
      request.wasm.moduleFile,
      WASM_LIMITS.maxModuleBytes,
    )
    if (
      createHash('sha256').update(module).digest('hex') !==
      request.wasm.moduleSha256
    ) {
      return refusal(
        'INPUT_SNAPSHOT_FAILED',
        'Selected Wasm module differs from its declared identity',
      )
    }
    const expected = [
      request.wasm.moduleFile,
      ...(request.wasm.inputFile ? [request.wasm.inputFile] : []),
    ].sort()
    const actual = [...(request.includeFiles ?? [])].sort()
    if (
      actual.length !== expected.length ||
      actual.some((value, index) => value !== expected[index])
    ) {
      return refusal(
        'INPUT_SNAPSHOT_FAILED',
        'Wasm snapshots must include exactly the declared module and optional input',
      )
    }
    if (request.wasm.inputFile && request.wasm.inputSha256) {
      input = selectedBytes(
        sourceRoot,
        request.wasm.inputFile,
        WASM_LIMITS.maxInputBytes,
      )
      if (
        createHash('sha256').update(input).digest('hex') !==
        request.wasm.inputSha256
      ) {
        return refusal(
          'INPUT_SNAPSHOT_FAILED',
          'Selected Wasm input differs from its declared identity',
        )
      }
    }
  } catch (error) {
    return refusal(
      'NATIVE_ENFORCEMENT_UNAVAILABLE',
      error instanceof Error ? error.message : String(error),
    )
  }
  const outcome = await executeQualifiedVerification({
    ...request,
    executable: engine.executable,
    args: [
      '--module-file',
      request.wasm.moduleFile,
      '--module-sha256',
      request.wasm.moduleSha256,
      '--fuel',
      String(request.wasm.fuel),
      '--max-memory-bytes',
      String(request.wasm.maxMemoryBytes),
      '--interface-version',
      engine.interfaceVersion,
      ...(request.wasm.inputFile && request.wasm.inputSha256
        ? [
            '--input-file',
            request.wasm.inputFile,
            '--input-sha256',
            request.wasm.inputSha256,
          ]
        : []),
    ],
    host: request.host,
    requiredProfile: 'native-sandbox',
    supportedProfiles: ['native-sandbox'],
    toolchainIdentity: { executableDigest: engine.sha256 },
  })
  if (outcome.status === 'refused') return outcome
  const wasmIdentity = {
    interfaceVersion: engine.interfaceVersion,
    engine,
    module: {
      path: request.wasm.moduleFile,
      sha256: request.wasm.moduleSha256,
    },
    ...(request.wasm.inputFile && request.wasm.inputSha256
      ? {
          input: {
            path: request.wasm.inputFile,
            sha256: request.wasm.inputSha256,
          },
        }
      : {}),
    fuel: request.wasm.fuel,
    maxMemoryBytes: request.wasm.maxMemoryBytes,
  }
  const capabilities = new Set(outcome.enforcedCapabilities)
  capabilities.add('deterministic-fuel')
  capabilities.add('memory-limit')
  capabilities.add('capability-only-imports')
  const nativeEvidence = outcome.eligibleForPropertyAnalysis
  if (outcome.status !== 'completed' || !nativeEvidence) {
    return Object.freeze({
      ...outcome,
      profile: 'wasm-sandbox',
      backend: 'wasmtime/native-exec',
      identity: { ...outcome.identity, wasm: wasmIdentity },
      enforcedCapabilities: [...capabilities],
      eligibleForPropertyAnalysis: false,
    })
  }
  const decoded = guestObservation(outcome)
  return Object.freeze({
    ...outcome,
    profile: 'wasm-sandbox',
    backend: 'wasmtime/native-exec',
    identity: { ...outcome.identity, wasm: wasmIdentity },
    enforcedCapabilities: [...capabilities],
    eligibleForPropertyAnalysis: decoded.eligible,
    ...(decoded.guest ? { guest: decoded.guest } : {}),
    ...(decoded.notice ? { notice: decoded.notice } : {}),
  })
}
