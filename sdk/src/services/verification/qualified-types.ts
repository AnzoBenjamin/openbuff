import type { CleanupResult } from '@codebuff/common/types/contracts/process-scope'
import type { VerificationEffectClass } from '@codebuff/common/types/toolchain-verification'

import type { ToolchainExecutionContext } from '../toolchain-execution'

export type IsolationProfileKind =
  'native-sandbox' | 'wasm-sandbox' | 'external-preview' | 'attach-session'

export type QualifiedExecutionCapability =
  | 'exact-env'
  | 'cooperative-cancellation'
  | 'filesystem-isolation'
  | 'network-isolation'
  | 'process-tree-containment'
  | 'deadline-termination'
  | 'bounded-output'
  | 'sealed-executable'
  | 'memory-limit'
  | 'deterministic-fuel'
  | 'capability-only-imports'

export type QualifiedCargoSupportingFile = Readonly<{ path: string; sha256: string }>

/** Internal host-selected observations only, not discovery or runtime-closure certification. */
export type QualifiedCargoResources = Readonly<{
  rustc: string
  rustcSha256: string
  supportingFiles: readonly QualifiedCargoSupportingFile[]
}>

export type QualifiedExecutionRequest = Readonly<{
  executable: string
  args: readonly string[]
  /** Source directory to pin. For compatibility, defaults to cwd. */
  inputRoot?: string
  /** Optional canonical source-relative allowlist of individual non-secret files. */
  includeFiles?: readonly string[]
  /** Requested directory within inputRoot, not an external writable workspace. */
  workingDirectory?: string
  /** Original cwd remains accepted, used with inputRoot/snapshot materialization. */
  cwd: string
  /** Existing private parent for unique per-attempt input/output allocations. */
  scratchDir: string
  readOnlyCacheDir?: string
  /** Literal compiler/resources selected by the host; mounts remain native-registry authority. */
  cargoResources?: QualifiedCargoResources
  effectClass: VerificationEffectClass
  requiredProfile: IsolationProfileKind
  /** Advisory selected roster only. An actual host profile is independently required. */
  supportedProfiles: readonly IsolationProfileKind[]
  /** Legacy false no longer disables a required confinement profile. */
  useOsConfinement?: boolean
  approvedTarget?: string
  /** Explicit non-secret environment input, not arbitrary model environment JSON. */
  extraEnv?: Readonly<Record<string, string>>
  /** Captured host snapshot; defaults to an empty snapshot rather than ambient env. */
  ambientEnvironment?: Readonly<Record<string, string | undefined>>
  timeoutMs: number
  maxOutputBytes: number
  signal?: AbortSignal
  host?: QualifiedNativeExecutionHost
  /** A host-reviewed executable expectation, never a boolean trust flag. */
  toolchainIdentity?: Readonly<{ executableDigest?: string; inputDigest?: string }>
}>

export type QualifiedOutput = Readonly<{
  text: string
  retainedBytes: number
  seenBytes: number
  truncated: boolean
  complete: boolean
  /** Actual observed bytes and bounded SHA-256 observation, not a substitute string digest. */
  bytes?: Uint8Array
  sha256?: string
}>

export type QualifiedExecutionIdentity = Readonly<{
  executable: string
  executableSha256: string
  argumentDigest: string
  environmentDigest: string
  inputDigest: string
  cacheDigest?: string
  postRunCacheDigest?: string
  /** Observed private allocation paths, retained for interpreting literal paths after cleanup. */
  paths?: Readonly<{ inputRoot: string; workingDirectory: string; scratchDir: string }>
  /** Child runtime observations, not a sealed child executable or certified closure. */
  cargo?: Readonly<{
    rustc: string
    rustcSha256: string
    supportingFilesDigest: string
    postRunSupportingFilesDigest?: string
    postRunRustcSha256?: string
  }>
  /** Host-registered Wasm execution metadata; absent for ordinary native execution. */
  wasm?: Readonly<{
    interfaceVersion: string
    engine: QualifiedWasmEngine
    module: Readonly<{ path: string; sha256: string }>
    input?: Readonly<{ path: string; sha256: string }>
    fuel: number
    maxMemoryBytes: number
  }>
  postRunInputDigest?: string
  postRunExecutableSha256?: string
}>

export type QualifiedExecutionRefusal = Readonly<{
  status: 'refused'
  code:
    | 'UNSUPPORTED_ISOLATION_PROFILE'
    | 'MISSING_EXTERNAL_APPROVAL'
    | 'INVALID_EXECUTABLE_OR_ARGS'
    | 'INVALID_CARGO_RESOURCES'
    | 'INVALID_BUDGET'
    | 'CACHE_SCRATCH_COLLISION'
    | 'INPUT_SNAPSHOT_FAILED'
    | 'NATIVE_PROFILE_REQUIRED'
    | 'NATIVE_ENFORCEMENT_UNAVAILABLE'
    | 'NATIVE_ENFORCEMENT_MISMATCH'
    | 'EXTERNAL_PROFILE_NOT_REGISTERED'
  reason: string
  cleanupConfirmed: boolean
}>

export type QualifiedExecutionOutcome =
  | QualifiedExecutionRefusal
  | Readonly<{
      status:
        'completed' | 'timeout' | 'cancelled' | 'unavailable' | 'inconclusive'
      exitCode: number | null
      stdout: string
      stderr: string
      truncated: boolean
      cleanupConfirmed: boolean
      durationMs: number
      output: Readonly<{
        stdout: QualifiedOutput
        stderr: QualifiedOutput
      }>
      identity: QualifiedExecutionIdentity
      profile: IsolationProfileKind
      backend: string
      enforcedCapabilities: readonly QualifiedExecutionCapability[]
      cleanup: Readonly<{
        processScope?: CleanupResult
        privateScratch: boolean
        observationsComplete: boolean
      }>
      resourceUsage?: Readonly<{
        cpuMicros: number
        maxRssKiB: number
        scope: string
      }>
      /** Structured guest observation, never a native exit-code approximation. */
      guest?: QualifiedGuestObservation
      /** Execution is eligible for property analysis even if its exit was nonzero. */
      eligibleForPropertyAnalysis: boolean
      notice?: string
    }>

export type QualifiedNativeExecutionHost = Readonly<{
  kind: 'verified-native-sandbox'
  backend: 'native-exec'
  context: ToolchainExecutionContext
  /** Host instances are registered only by createVerifiedNativeExecutionHost. */
}>

export type ScopedExecutionEnvironment = Readonly<Record<string, string>>

export const QUALIFIED_WASM_INTERFACE = 'openbuff.wasm.core.v1' as const
export type QualifiedWasmEngine = Readonly<{
  executable: string
  /** Independently host-selected digest of the pinned Wasmtime 40.0.0 CLI. */
  sha256: string
  implementation: 'wasmtime'
  version: '40.0.0'
  interfaceVersion: typeof QUALIFIED_WASM_INTERFACE
}>

export type QualifiedWasmSelection = Readonly<{
  /** Canonical source-relative regular files, included in the immutable snapshot. */
  moduleFile: string
  moduleSha256: string
  inputFile?: string
  inputSha256?: string
  fuel: number
  maxMemoryBytes: number
}>

/** Wasm does not accept an executable from the request. Its engine is host-owned. */
export type QualifiedWasmExecutionRequest = Readonly<
  Omit<
    QualifiedExecutionRequest,
    | 'executable'
    | 'args'
    | 'requiredProfile'
    | 'host'
    | 'supportedProfiles'
    | 'toolchainIdentity'
  > & {
    requiredProfile: 'wasm-sandbox'
    supportedProfiles: readonly IsolationProfileKind[]
    host: QualifiedNativeExecutionHost
    wasm: QualifiedWasmSelection
  }
>

export type QualifiedGuestObservation = Readonly<{
  interfaceVersion: typeof QUALIFIED_WASM_INTERFACE
  status:
    | 'returned'
    | 'guest-trap'
    | 'out-of-fuel'
    | 'resource-limit'
    | 'unsupported-interface'
    | 'rejected'
  returnValue?: string
  errorCode?: string
}>
export type ScrubbedEnvironment = Readonly<{
  env: ScopedExecutionEnvironment
  ambientExcluded: readonly string[]
  explicitExcluded: readonly string[]
  digest: string
}>
