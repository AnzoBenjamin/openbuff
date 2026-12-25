import type { VerificationEffectClass } from '../types/toolchain-verification'

export const VERIFICATION_SUPPORT_MATRIX_VERSION = 1 as const

export type VerificationQualificationStatus =
  | 'qualified'
  | 'schema-only'
  | 'unqualified-missing-host-tool'

export type VerificationSupportRow = Readonly<{
  profileId: string
  pilotId: string
  displayName: string
  /** The 4 language-selection answers required by TV-20a. */
  languageSelection: Readonly<{
    toolchainAndOracle: string
    failureSurface: string
    isolationAndSafety: string
    whyThisProfile: string
  }>
  packageName: string
  owner: string
  platforms: readonly ('linux' | 'macos' | 'windows')[]
  supportedVersions: string
  hostRequirements: readonly string[]
  effectClass: VerificationEffectClass
  isolationCoverage: string
  claimSupported: string
  requiredPredicates: readonly string[]
  expectedUnits: readonly string[]
  resourceBudgets: Readonly<{
    wallClockMs: number
    maxProcesses: number
    maxArtifactBytes: number
  }>
  ciInvocation: string
  receiptLocation: string
  exclusions: readonly string[]
  rollbackCommand: string
  knownLimitations: readonly string[]
}>

export const VERIFICATION_SUPPORT_MATRIX: readonly VerificationSupportRow[] = Object.freeze([
  Object.freeze({
    profileId: 'rust-borrow-pilot',
    pilotId: 'TV-06',
    displayName: 'Rust Borrow Repair Pilot',
    languageSelection: Object.freeze({
      toolchainAndOracle: 'Offline cargo check --message-format=json + cargo test --offline',
      failureSurface: 'Rust borrow-checker diagnostics (e.g. E0502) and named behavior tests',
      isolationAndSafety: 'Private scratch candidate staging from immutable InputManifest; live checkout untouched until TV-03 apply',
      whyThisProfile: 'Validates multi-round bounded investigation (TV-22) with cheap compile elimination before expensive test execution',
    }),
    packageName: '@openbuff/sdk',
    owner: 'verification-core',
    platforms: Object.freeze(['linux', 'macos'] as const),
    supportedVersions: 'rustc/cargo >= 1.75 (edition 2021)',
    hostRequirements: Object.freeze(['cargo', 'rustc']),
    effectClass: 'isolated-local',
    isolationCoverage: 'Private scratch tree per candidate; offline mode; protected test oracle paths outside candidate write scope',
    claimSupported: 'Bounded compile + named executed-test verification for one resolved Cargo package/feature configuration',
    requiredPredicates: Object.freeze(['cargo-check-json-complete', 'cargo-test-named-cases-observed']),
    expectedUnits: Object.freeze(['src/lib.rs', 'tests/behavior.rs']),
    resourceBudgets: Object.freeze({
      wallClockMs: 120_000,
      maxProcesses: 16,
      maxArtifactBytes: 16 * 1024 * 1024,
    }),
    ciInvocation: 'bun run verify:integration --profile rust-borrow-pilot',
    receiptLocation: '.openbuff/verification/receipts/rust-borrow-pilot.json',
    exclusions: Object.freeze(['Networked crates.io fetches', 'Multi-workspace cross-compilation']),
    rollbackCommand: 'OPENBUFF_VERIFY_DISABLE_PROFILES=rust-borrow-pilot',
    knownLimitations: Object.freeze(['Limited to 3 distinct candidates across 2 rounds', 'Full borrow explanations deferred to TV-19']),
  }),
  Object.freeze({
    profileId: 'ts-public-api-pilot',
    pilotId: 'TV-07',
    displayName: 'TypeScript Public API Compatibility Pilot',
    languageSelection: Object.freeze({
      toolchainAndOracle: 'Pinned TypeScript Compiler API (typescript 5.5.4) declaration extraction + named consumer compilation',
      failureSurface: 'Removed/narrowed exported symbols and broken downstream consumer fixtures',
      isolationAndSafety: 'Read-only AST/type extraction and ephemeral scratch consumer compilation with zero code execution',
      whyThisProfile: 'Proves policy-driven semver advice and named-consumer compatibility without universal compatibility overclaims',
    }),
    packageName: '@openbuff/sdk',
    owner: 'verification-core',
    platforms: Object.freeze(['linux', 'macos', 'windows'] as const),
    supportedVersions: 'TypeScript 5.5.x',
    hostRequirements: Object.freeze(['bun', 'typescript (bundled in sdk)']),
    effectClass: 'isolated-local',
    isolationCoverage: 'Pure compiler-host extraction with pinned CompilerOptions; isolated scratch consumer files',
    claimSupported: 'Declaration diff and compilation compatibility for declared named consumer fixtures under configured semver policy',
    requiredPredicates: Object.freeze(['baseline-extraction-complete', 'candidate-extraction-complete', 'named-consumers-compiled']),
    expectedUnits: Object.freeze(['baseline-entry', 'candidate-entry', 'named-consumers']),
    resourceBudgets: Object.freeze({
      wallClockMs: 30_000,
      maxProcesses: 2,
      maxArtifactBytes: 8 * 1024 * 1024,
    }),
    ciInvocation: 'bun run verify:integration --profile ts-public-api-pilot',
    receiptLocation: '.openbuff/verification/receipts/ts-public-api-pilot.json',
    exclusions: Object.freeze(['Runtime-only behavioral changes', 'Universal third-party consumer compatibility']),
    rollbackCommand: 'OPENBUFF_VERIFY_DISABLE_PROFILES=ts-public-api-pilot',
    knownLimitations: Object.freeze(['Checks only explicitly registered consumer fixtures']),
  }),
  Object.freeze({
    profileId: 'hdl-vcd-pilot',
    pilotId: 'TV-08',
    displayName: 'HDL VCD First-Divergence Debugging Pilot',
    languageSelection: Object.freeze({
      toolchainAndOracle: 'Read-only VCD parser with clock/reset/unknown-value policy + TV-04 bounded artifact navigation',
      failureSurface: 'First cycle and signal divergence between baseline and candidate waveform captures',
      isolationAndSafety: 'Zero code execution on VCD open/navigation; optional simulator invocation fails closed as unavailable when absent',
      whyThisProfile: 'Demonstrates bounded trace artifact navigation and non-executable observation claims',
    }),
    packageName: '@openbuff/sdk',
    owner: 'verification-core',
    platforms: Object.freeze(['linux', 'macos', 'windows'] as const),
    supportedVersions: 'IEEE 1364 VCD (optional Verilator/Icarus when installed)',
    hostRequirements: Object.freeze(['none for VCD inspection', 'optional: verilator or iverilog for live simulation']),
    effectClass: 'artifact-read',
    isolationCoverage: 'Pure read-only VCD parsing and TV-04 SHA-256-verified bounded byte-window reads',
    claimSupported: 'Observation of first cycle/signal divergence under declared clock/reset/timescale/X-Z policy (not formal proof)',
    requiredPredicates: Object.freeze(['vcd-complete', 'timescale-aligned', 'required-signals-present']),
    expectedUnits: Object.freeze(['baseline.vcd', 'candidate.vcd']),
    resourceBudgets: Object.freeze({
      wallClockMs: 15_000,
      maxProcesses: 1,
      maxArtifactBytes: 32 * 1024 * 1024,
    }),
    ciInvocation: 'bun run verify:integration --profile hdl-vcd-pilot',
    receiptLocation: '.openbuff/verification/receipts/hdl-vcd-pilot.json',
    exclusions: Object.freeze(['Formal equivalence proofs', 'Auto-installing HDL simulators']),
    rollbackCommand: 'OPENBUFF_VERIFY_DISABLE_PROFILES=hdl-vcd-pilot',
    knownLimitations: Object.freeze(['Live RTL simulation requires host-installed Verilator or Icarus Verilog']),
  }),
  Object.freeze({
    profileId: 'polyglot-contract-pilot',
    pilotId: 'TV-08B',
    displayName: 'Cross-Language Polyglot Contract & C/Python ABI Pilot',
    languageSelection: Object.freeze({
      toolchainAndOracle: 'Python unittest + offline Rust cargo + generated TS client + cc/ctypes ABI verifier with host-observed SHA-256 digests',
      failureSurface: 'Schema v1->v2 contract breaks across 8-cell matrix, stale generators, missing binding consumers, and C/Python struct ABI drift',
      isolationAndSafety: 'Separate producer/consumer scratch roots; C sources and compilers denied to Python ABI consumer; host-observed boundary digests',
      whyThisProfile: 'Proves real multi-language handoff attestation and coordinated repair with versioned ingress adapters',
    }),
    packageName: '@openbuff/sdk',
    owner: 'verification-core',
    platforms: Object.freeze(['linux', 'macos'] as const),
    supportedVersions: 'python3 >= 3.10, cargo/rustc >= 1.75, node >= 20, cc (gcc/clang)',
    hostRequirements: Object.freeze(['python3', 'cargo', 'rustc', 'node', 'cc']),
    effectClass: 'isolated-local',
    isolationCoverage: 'Separate scratch roots per stage; consumer PATH stripped of compilers; SHA-256 digest binding at every edge',
    claimSupported: 'Host-attested 8-cell contract matrix + ingress adapter compatibility + C->Python ctypes binary identity and ABI layout',
    requiredPredicates: Object.freeze(['ownership-discovery-complete', 'generator-in-sync', 'boundary-digests-matched', 'truth-table-matched']),
    expectedUnits: Object.freeze(['order-contract (8 cells + adapter)', 'c-python-abi (v1/v2 + negative controls)']),
    resourceBudgets: Object.freeze({
      wallClockMs: 120_000,
      maxProcesses: 32,
      maxArtifactBytes: 16 * 1024 * 1024,
    }),
    ciInvocation: 'bun run verify:integration --profile polyglot-contract-pilot',
    receiptLocation: '.openbuff/verification/receipts/polyglot-contract-pilot.json',
    exclusions: Object.freeze(['Networked package installation', 'Consumer self-rebuild of C binaries']),
    rollbackCommand: 'OPENBUFF_VERIFY_DISABLE_PROFILES=polyglot-contract-pilot',
    knownLimitations: Object.freeze(['C shared library extension assumes POSIX .so on Linux']),
  }),
])

export function getVerificationSupportRow(
  profileId: string,
): VerificationSupportRow | undefined {
  return VERIFICATION_SUPPORT_MATRIX.find((r) => r.profileId === profileId)
}
