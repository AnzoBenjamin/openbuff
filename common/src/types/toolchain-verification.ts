export const TOOLCHAIN_VERIFICATION_SCHEMA_VERSION = 1

export type VerificationOutcome =
  | 'pass'
  | 'fail'
  | 'skip'
  | 'unavailable'
  | 'refused'
  | 'cancelled'
  | 'timeout'
  | 'inconclusive'

export type VerificationFreshness = 'fresh' | 'stale' | 'unknown'

export type VerificationClaimKind =
  | 'check'
  | 'proof'
  | 'measurement'
  | 'observation'
  | 'reconstruction'

export type VerificationEffectClass =
  | 'artifact-read'
  | 'isolated-local'
  | 'external-preview'
  | 'live-inspection'
  | 'live-mutation'

export type VerificationTier = 'tier-1' | 'tier-2'

export type VerificationOperation =
  | 'check'
  | 'compare'
  | 'rank-candidates'
  | 'inspect-artifact'

export type VerificationBudgets = Readonly<{
  maxCandidates?: number
  wallClockMs: number
  maxOutputBytes: number
  repeatConfirmations?: number
}>

export type VerificationCompositeStep = Readonly<{
  stepId: string
  adapterId: string
  targetRoot: string
  dependsOnStepIds?: readonly string[]
}>

export type VerificationPlan = Readonly<{
  schemaVersion: typeof TOOLCHAIN_VERIFICATION_SCHEMA_VERSION
  planId: string
  operation: VerificationOperation
  adapterId: string
  adapterVersion: string
  projectRoot: string
  targets: readonly string[]
  baselineRef?: string
  candidateRefs?: readonly string[]
  selectedChecks: readonly string[]
  effectClass: VerificationEffectClass
  budgets: VerificationBudgets
  compositeSteps?: readonly VerificationCompositeStep[]
}>

export type EvidenceRef = Readonly<{
  schemaVersion: typeof TOOLCHAIN_VERIFICATION_SCHEMA_VERSION
  evidenceId: string
  kind: 'log' | 'diagnostics' | 'trace' | 'diff' | 'report'
  sha256: string
  byteLength: number
  redacted: boolean
}>

export type VerificationDiagnostic = Readonly<{
  file: string
  line: number
  column?: number
  code?: string
  severity: 'error' | 'warning' | 'info'
  message: string
}>

export type VerificationPayload =
  | Readonly<{ kind: 'diagnostics'; items: readonly VerificationDiagnostic[]; truncated: boolean }>
  | Readonly<{
      kind: 'executed-cases'
      requiredCases: number
      executedCases: number
      passedCases: number
      failedCases: number
      skippedCases: number
    }>
  | Readonly<{
      kind: 'compatibility'
      breakingChanges: readonly { symbol: string; consumer?: string; reason: string }[]
      compatibleAdditions: number
    }>
  | Readonly<{
      kind: 'measurements'
      metric: string
      unit: string
      baselineMedian: number
      candidateMedian: number
      sampleCount: number
      comparable: boolean
    }>
  | Readonly<{
      kind: 'trace'
      artifactFormat: string
      firstDivergence?: { cycleOrStep: number; signalOrLocation: string; detail: string }
    }>
  | Readonly<{
      kind: 'preview'
      destructiveCount: number
      changes: readonly { resource: string; action: 'create' | 'update' | 'replace' | 'delete' }[]
    }>
  | Readonly<{
      kind: 'proof-obligations'
      proved: number
      unproved: number
      bounded: boolean
      boundDescription?: string
    }>

export type VerificationResult = Readonly<{
  schemaVersion: typeof TOOLCHAIN_VERIFICATION_SCHEMA_VERSION
  resultId: string
  planId: string
  adapterId: string
  adapterVersion: string
  toolchainVersion: string
  projectRoot: string
  scope: string
  inputManifestHash: string
  outcome: VerificationOutcome
  freshness: VerificationFreshness
  claimKind: VerificationClaimKind
  parserComplete: boolean
  payload: VerificationPayload
  evidenceRefs: readonly EvidenceRef[]
  notice?: string
}>

export type ValidationCheckResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; code: 'UNSUPPORTED_VERSION' | 'INVALID_SHAPE' | 'ILLEGAL_PASS_CLAIM'; reason: string }>

export function validateVerificationPlan(input: unknown): ValidationCheckResult {
  if (!input || typeof input !== 'object') {
    return { ok: false, code: 'INVALID_SHAPE', reason: 'VerificationPlan must be an object.' }
  }
  const plan = input as Partial<VerificationPlan>
  if (plan.schemaVersion !== TOOLCHAIN_VERIFICATION_SCHEMA_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_VERSION',
      reason: `Unsupported VerificationPlan schemaVersion: ${String(plan.schemaVersion)}.`,
    }
  }
  if (
    typeof plan.planId !== 'string' ||
    !plan.planId ||
    typeof plan.adapterId !== 'string' ||
    !plan.adapterId ||
    typeof plan.adapterVersion !== 'string' ||
    !plan.adapterVersion ||
    typeof plan.projectRoot !== 'string' ||
    !plan.projectRoot ||
    !Array.isArray(plan.targets) ||
    !Array.isArray(plan.selectedChecks) ||
    !plan.budgets ||
    typeof plan.budgets.wallClockMs !== 'number' ||
    plan.budgets.wallClockMs <= 0 ||
    typeof plan.budgets.maxOutputBytes !== 'number' ||
    plan.budgets.maxOutputBytes <= 0
  ) {
    return { ok: false, code: 'INVALID_SHAPE', reason: 'VerificationPlan is missing required fields or valid budgets.' }
  }
  return { ok: true }
}

/**
 * Enforces TV-01/Rule 2 invariants:
 * - Unknown schema versions are rejected.
 * - An incomplete parse (`parserComplete: false`) cannot claim `outcome: 'pass'`.
 * - An `executed-cases` payload with `requiredCases > 0` and `executedCases === 0` cannot claim `outcome: 'pass'`.
 */
export function validateVerificationResult(input: unknown): ValidationCheckResult {
  if (!input || typeof input !== 'object') {
    return { ok: false, code: 'INVALID_SHAPE', reason: 'VerificationResult must be an object.' }
  }
  const res = input as Partial<VerificationResult>
  if (res.schemaVersion !== TOOLCHAIN_VERIFICATION_SCHEMA_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_VERSION',
      reason: `Unsupported VerificationResult schemaVersion: ${String(res.schemaVersion)}.`,
    }
  }
  if (
    typeof res.resultId !== 'string' ||
    !res.resultId ||
    typeof res.planId !== 'string' ||
    !res.planId ||
    typeof res.adapterId !== 'string' ||
    !res.adapterId ||
    typeof res.inputManifestHash !== 'string' ||
    !res.inputManifestHash ||
    !res.payload ||
    typeof res.payload.kind !== 'string'
  ) {
    return { ok: false, code: 'INVALID_SHAPE', reason: 'VerificationResult is missing required identity or payload.' }
  }
  if (res.outcome === 'pass' && res.parserComplete !== true) {
    return {
      ok: false,
      code: 'ILLEGAL_PASS_CLAIM',
      reason: 'An incomplete parse cannot report outcome "pass".',
    }
  }
  if (
    res.outcome === 'pass' &&
    res.payload.kind === 'executed-cases' &&
    res.payload.requiredCases > 0 &&
    res.payload.executedCases === 0
  ) {
    return {
      ok: false,
      code: 'ILLEGAL_PASS_CLAIM',
      reason: 'Zero executed cases cannot report outcome "pass" when required cases exist.',
    }
  }
  return { ok: true }
}
