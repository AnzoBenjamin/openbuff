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

/** Historical, bounded context for the opted-in root only; never gate credit. */
export type VerificationAdvisory = Readonly<{
  source: 'recorded' | 'imported'
  outcome: VerificationOutcome
  parserComplete: boolean
}>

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
  | 'investigate'

export type VerificationBudgets = Readonly<{
  maxCandidates?: number
  wallClockMs: number
  maxOutputBytes: number
  repeatConfirmations?: number
  maxConcurrentChecks?: number
  maxProcesses?: number
  maxArtifactBytes?: number
  maxFanout?: number
}>

export type VerificationArtifactBinding = Readonly<{
  slot: string
  producerStepId: string
  outputKey: string
  format: string
}>

export type VerificationArtifactOutput = Readonly<{
  outputKey: string
  format: string
  schemaId?: string
  required?: boolean
}>

export type VerificationCompositeStep = Readonly<{
  stepId: string
  adapterId: string
  targetRoot: string
  dependsOnStepIds?: readonly string[]
  /** Descriptor revision is distinct from an output produced by this step. */
  producerRevision?: string
  inputBindings?: readonly VerificationArtifactBinding[]
  outputs?: readonly VerificationArtifactOutput[]
  permittedEffects?: readonly VerificationEffectClass[]
  expectedConsumerStepIds?: readonly string[]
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
  /** Exact executable, configuration and protected-input identity used to freeze this recipe. */
  toolchainIdentity?: Readonly<{
    executableDigest?: string
    arguments: readonly string[]
    configurationDigest: string
    inputManifestHash: string
    policyProfile: string
  }>
}>

export type EvidenceRef = Readonly<{
  schemaVersion: typeof TOOLCHAIN_VERIFICATION_SCHEMA_VERSION
  evidenceId: string
  kind: 'log' | 'diagnostics' | 'trace' | 'diff' | 'report'
  sha256: string
  byteLength: number
  redacted: boolean
  artifactId?: string
  producerStepId?: string
  producerReceiptId?: string
  consumerInvocationId?: string
  path?: string
  availability?: 'available' | 'missing' | 'reconstructed'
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
      caseIds?: readonly string[]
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
  coverage?: Readonly<{
    requiredClaims: number
    satisfiedClaims: number
    blockedReasons: readonly string[]
    incompleteBranches: readonly string[]
  }>
}>

export type ValidationCheckResult =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; code: 'UNSUPPORTED_VERSION' | 'INVALID_SHAPE' | 'ILLEGAL_PASS_CLAIM'; reason: string }>

function payloadKind(input: { payload?: unknown }): string {
  const payload = input.payload
  return payload && typeof payload === 'object' && !Array.isArray(payload) &&
    typeof (payload as { kind?: unknown }).kind === 'string'
    ? (payload as { kind: string }).kind
    : ''
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function validateResultPayload(result: VerificationResult): string | undefined {
  const coverage = (result as unknown as { coverage?: unknown }).coverage
  if (coverage !== undefined && (!coverage || typeof coverage !== 'object' || Array.isArray(coverage) ||
    !Number.isSafeInteger((coverage as { requiredClaims?: unknown }).requiredClaims) ||
    !Number.isSafeInteger((coverage as { satisfiedClaims?: unknown }).satisfiedClaims) ||
    (coverage as { requiredClaims: number }).requiredClaims < 0 ||
    (coverage as { satisfiedClaims: number }).satisfiedClaims < 0 ||
    (coverage as { satisfiedClaims: number }).satisfiedClaims > (coverage as { requiredClaims: number }).requiredClaims ||
    !Array.isArray((coverage as { blockedReasons?: unknown }).blockedReasons) ||
    !(coverage as { blockedReasons: unknown[] }).blockedReasons.every((reason) => typeof reason === 'string' && reason.length > 0) ||
    !Array.isArray((coverage as { incompleteBranches?: unknown }).incompleteBranches) ||
    !(coverage as { incompleteBranches: unknown[] }).incompleteBranches.every((branch) => typeof branch === 'string' && branch.length > 0))) {
    return 'Verification coverage requires counts and branch reason lists.'
  }
  const payload = result.payload as unknown as Record<string, unknown>
  if (payload.kind === 'diagnostics') {
    if (typeof payload.truncated !== 'boolean' || !Array.isArray(payload.items)) return 'Diagnostics require items and truncation status.'
    for (const item of payload.items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return 'Every diagnostic must be an object.'
      const diagnostic = item as Record<string, unknown>
      if (typeof diagnostic.file !== 'string' || !diagnostic.file ||
        !Number.isSafeInteger(diagnostic.line) || (diagnostic.line as number) <= 0 ||
        (diagnostic.column !== undefined && (!Number.isSafeInteger(diagnostic.column) || (diagnostic.column as number) <= 0)) ||
        (diagnostic.code !== undefined && typeof diagnostic.code !== 'string') ||
        !['error', 'warning', 'info'].includes(String(diagnostic.severity)) ||
        typeof diagnostic.message !== 'string') return 'A diagnostic has an invalid file, range, severity, code, or message.'
    }
    if (result.outcome === 'pass' && payload.truncated) return 'A truncated diagnostic payload cannot pass.'
    if (result.outcome === 'pass' && (payload.items as unknown[]).some((item) =>
      (item as { severity?: unknown }).severity === 'error')) return 'Error-severity diagnostics cannot pass a verification check.'
    return undefined
  }
  if (payload.kind === 'executed-cases') {
    for (const key of ['requiredCases', 'executedCases', 'passedCases', 'failedCases', 'skippedCases'] as const) {
      if (!nonNegativeInteger(payload[key])) return `Executed cases require a nonnegative ${key}.`
    }
    if ((payload.passedCases as number) + (payload.failedCases as number) + (payload.skippedCases as number) !== payload.executedCases) {
      return 'Executed case counts are inconsistent.'
    }
    if (payload.caseIds !== undefined && (!Array.isArray(payload.caseIds) ||
      new Set(payload.caseIds).size !== payload.caseIds.length ||
      payload.caseIds.some((id) => typeof id !== 'string' || !id) ||
      payload.caseIds.length > payload.executedCases)) return 'Executed case IDs are invalid or exceed the observed case count.'
    if (result.outcome === 'pass' && (payload.failedCases as number) > 0) return 'Failed cases cannot pass a verification suite.'
    return undefined
  }
  if (payload.kind === 'compatibility') {
    if (!Array.isArray(payload.breakingChanges) || !nonNegativeInteger(payload.compatibleAdditions)) return 'Compatibility requires change records and an addition count.'
    if (payload.breakingChanges.some((change) => !change || typeof change !== 'object' ||
      typeof (change as { symbol?: unknown }).symbol !== 'string' ||
      typeof (change as { reason?: unknown }).reason !== 'string')) return 'Compatibility has a malformed breaking change.'
    if (result.outcome === 'pass' && payload.breakingChanges.length > 0) return 'Breaking compatibility changes cannot pass.'
    return undefined
  }
  if (payload.kind === 'measurements') {
    if (typeof payload.metric !== 'string' || !payload.metric || typeof payload.unit !== 'string' || !payload.unit ||
      !Number.isFinite(payload.baselineMedian) || !Number.isFinite(payload.candidateMedian) ||
      !nonNegativeInteger(payload.sampleCount) || typeof payload.comparable !== 'boolean') return 'Measurements require named units, finite medians, samples, and comparability.'
    if (result.outcome === 'pass' && (!payload.comparable || (payload.sampleCount as number) === 0)) return 'Uncomparable or empty measurements cannot pass.'
    return undefined
  }
  if (payload.kind === 'trace') {
    if (typeof payload.artifactFormat !== 'string' || !payload.artifactFormat) return 'A trace requires a declared artifact format.'
    if (payload.firstDivergence !== undefined && (!payload.firstDivergence || typeof payload.firstDivergence !== 'object' ||
      !nonNegativeInteger((payload.firstDivergence as { cycleOrStep?: unknown }).cycleOrStep) ||
      typeof (payload.firstDivergence as { signalOrLocation?: unknown }).signalOrLocation !== 'string' ||
      typeof (payload.firstDivergence as { detail?: unknown }).detail !== 'string')) return 'A trace divergence is malformed.'
    return undefined
  }
  if (payload.kind === 'preview') {
    if (!nonNegativeInteger(payload.destructiveCount) || !Array.isArray(payload.changes) ||
      payload.changes.some((change) => !change || typeof change !== 'object' ||
        typeof (change as { resource?: unknown }).resource !== 'string' ||
        !['create', 'update', 'replace', 'delete'].includes(String((change as { action?: unknown }).action))) ||
      payload.destructiveCount !== payload.changes.filter((change) =>
        change.action === 'replace' || change.action === 'delete').length) return 'Preview counts or changes are invalid.'
    return undefined
  }
  if (payload.kind === 'proof-obligations') {
    if (!nonNegativeInteger(payload.proved) || !nonNegativeInteger(payload.unproved) ||
      typeof payload.bounded !== 'boolean' || (payload.boundDescription !== undefined && typeof payload.boundDescription !== 'string')) return 'Proof obligations require counts and an explicit bound flag.'
    if (result.outcome === 'pass' && (payload.unproved as number) > 0) return 'Unproved obligations cannot pass.'
    return undefined
  }
  return 'Unknown verification payload kind.'
}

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
    !['check', 'compare', 'rank-candidates', 'inspect-artifact', 'investigate'].includes(plan.operation ?? '') ||
    !Array.isArray(plan.targets) ||
    plan.targets.some((target) => typeof target !== 'string' || !target) ||
    !Array.isArray(plan.selectedChecks) ||
    plan.selectedChecks.some((check) => typeof check !== 'string' || !check) ||
    !plan.budgets ||
    !Number.isSafeInteger(plan.budgets.wallClockMs) ||
    plan.budgets.wallClockMs <= 0 ||
    !Number.isSafeInteger(plan.budgets.maxOutputBytes) ||
    plan.budgets.maxOutputBytes <= 0 ||
    [plan.budgets.maxCandidates, plan.budgets.repeatConfirmations,
      plan.budgets.maxConcurrentChecks, plan.budgets.maxProcesses,
      plan.budgets.maxArtifactBytes, plan.budgets.maxFanout,
    ].some((value) => value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) ||
    (plan.toolchainIdentity !== undefined && (
      !Array.isArray(plan.toolchainIdentity.arguments) ||
      plan.toolchainIdentity.arguments.some((argument) => typeof argument !== 'string') ||
      typeof plan.toolchainIdentity.configurationDigest !== 'string' ||
      !plan.toolchainIdentity.configurationDigest ||
      typeof plan.toolchainIdentity.inputManifestHash !== 'string' ||
      !plan.toolchainIdentity.inputManifestHash ||
      typeof plan.toolchainIdentity.policyProfile !== 'string' ||
      !plan.toolchainIdentity.policyProfile
    ))
  ) {
    return { ok: false, code: 'INVALID_SHAPE', reason: 'VerificationPlan is missing required fields or valid budgets.' }
  }
  return { ok: true }
}

/**
 * Enforces TV-01/Rule 2 invariants:
 * - Unknown schema versions are rejected.
 * - An incomplete parse (`parserComplete: false`) cannot claim `outcome: 'pass'`.
 * - A pass requires complete declared branch and claim coverage and, for a suite, a positive count of passing required cases.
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
    typeof res.adapterVersion !== 'string' ||
    !res.adapterVersion ||
    typeof res.toolchainVersion !== 'string' ||
    !res.toolchainVersion ||
    typeof res.projectRoot !== 'string' ||
    !res.projectRoot ||
    typeof res.scope !== 'string' ||
    !res.scope ||
    typeof res.inputManifestHash !== 'string' ||
    !res.inputManifestHash ||
    !['pass', 'fail', 'skip', 'unavailable', 'refused', 'cancelled', 'timeout', 'inconclusive'].includes(res.outcome ?? '') ||
    !['fresh', 'stale', 'unknown'].includes(res.freshness ?? '') ||
    !['check', 'proof', 'measurement', 'observation', 'reconstruction'].includes(res.claimKind ?? '') ||
    typeof res.parserComplete !== 'boolean' ||
    !res.payload ||
    !['diagnostics', 'executed-cases', 'compatibility', 'measurements', 'trace', 'preview', 'proof-obligations'].includes(payloadKind(res))
  ) {
    return { ok: false, code: 'INVALID_SHAPE', reason: 'VerificationResult is missing required identity, status, or payload.' }
  }
  if (!Array.isArray(res.evidenceRefs)) {
    return { ok: false, code: 'INVALID_SHAPE', reason: 'VerificationResult evidenceRefs must be an array.' }
  }
  for (const reference of res.evidenceRefs) {
    const invalidReference = !reference || typeof reference !== 'object' ||
      !['log', 'diagnostics', 'trace', 'diff', 'report'].includes(reference.kind) ||
      !/^[a-f0-9]{64}$/.test(reference.sha256) ||
      !Number.isSafeInteger(reference.byteLength) || reference.byteLength < 0 ||
      typeof reference.redacted !== 'boolean' ||
      (reference.availability !== undefined && !['available', 'missing', 'reconstructed'].includes(reference.availability)) ||
      [reference.artifactId, reference.producerStepId, reference.producerReceiptId, reference.consumerInvocationId, reference.path]
        .some((value) => value !== undefined && (typeof value !== 'string' || !value))
    if (invalidReference) {
      return { ok: false, code: 'INVALID_SHAPE', reason: 'VerificationResult contains an invalid EvidenceRef.' }
    }
  }
  const shapeError = validateResultPayload(res as VerificationResult)
  if (shapeError) return { ok: false, code: 'INVALID_SHAPE', reason: shapeError }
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
    (res.payload.requiredCases === 0 || res.payload.passedCases < res.payload.requiredCases || res.payload.skippedCases > 0)
  ) {
    return {
      ok: false,
      code: 'ILLEGAL_PASS_CLAIM',
      reason: 'A passing suite requires positive, complete case coverage without skips.',
    }
  }
  if (res.outcome === 'pass' && res.coverage && (
    res.coverage.satisfiedClaims !== res.coverage.requiredClaims ||
    res.coverage.blockedReasons.length > 0 || res.coverage.incompleteBranches.length > 0
  )) {
    return {
      ok: false,
      code: 'ILLEGAL_PASS_CLAIM',
      reason: 'Blocked branches, incomplete branches, and unsatisfied claims cannot report outcome "pass".',
    }
  }
  return { ok: true }
}
