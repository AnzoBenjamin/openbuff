import {
  validateVerificationResult,
  type VerificationDiagnostic,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

export type RevisionIdentity = Readonly<{
  revisionId: string
  manifestHash: string
  configurationDigest?: string
  environmentDigest?: string
  platformId?: string
}>

export type TwoRevisionRunInput<TContext = unknown> = Readonly<{
  adapterId: string
  adapterVersion: string
  scope: string
  baseline: RevisionIdentity
  candidate: RevisionIdentity
  context?: TContext
  /** Isolated executor invoked independently for each revision under identical settings. */
  executeRevision: (
    role: 'baseline' | 'candidate',
    revision: RevisionIdentity,
    context?: TContext,
  ) => Promise<VerificationResult>
  signal?: AbortSignal
}>

export type TwoRevisionComparisonSummary = Readonly<{
  comparable: boolean
  reason?: string
  baselineOutcome: VerificationResult['outcome']
  candidateOutcome: VerificationResult['outcome']
  payloadKind: VerificationResult['payload']['kind']
  /** Diagnostics comparison (when payload kind is 'diagnostics'). */
  preExistingErrors: readonly VerificationDiagnostic[]
  newRegressions: readonly VerificationDiagnostic[]
  fixedErrors: readonly VerificationDiagnostic[]
  /** Executed-cases comparison (when payload kind is 'executed-cases'). */
  caseDelta?: Readonly<{
    baselinePassed: number
    candidatePassed: number
    baselineFailed: number
    candidateFailed: number
    baselineSkipped: number
    candidateSkipped: number
    newlyFailing: boolean
  }>
  /** Compatibility comparison (when payload kind is 'compatibility'). */
  compatibilityDelta?: Readonly<{
    baselineBreaking: number
    candidateBreaking: number
    newBreakingChanges: readonly Readonly<{
      symbol: string
      consumer?: string
      reason: string
    }>[]
  }>
}>

export type TwoRevisionRunOutcome = Readonly<{
  comparable: boolean
  reason?: string
  baseline: VerificationResult
  candidate: VerificationResult
  comparison: TwoRevisionComparisonSummary
}>

const diagKey = (d: VerificationDiagnostic) =>
  `${d.file}:${d.line}:${d.code ?? ''}:${d.message}`

const compatKey = (c: { symbol: string; consumer?: string; reason: string }) =>
  `${c.symbol}\0${c.consumer ?? ''}\0${c.reason}`

/**
 * Compare two VerificationResults across baseline and candidate revisions.
 * Enforces TV-04 comparability invariants: adapter, version, scope, toolchain,
 * configuration, environment, platform, and parser completeness must hold.
 */
export function compareTwoRevisionResults(input: {
  baseline: VerificationResult
  candidate: VerificationResult
  baselineIdentity?: RevisionIdentity
  candidateIdentity?: RevisionIdentity
}): TwoRevisionComparisonSummary {
  const { baseline, candidate, baselineIdentity, candidateIdentity } = input

  const incomparable = (reason: string): TwoRevisionComparisonSummary =>
    Object.freeze({
      comparable: false,
      reason,
      baselineOutcome: baseline?.outcome ?? 'inconclusive',
      candidateOutcome: candidate?.outcome ?? 'inconclusive',
      payloadKind: candidate?.payload?.kind ?? 'diagnostics',
      preExistingErrors: Object.freeze([]),
      newRegressions: Object.freeze([]),
      fixedErrors: Object.freeze([]),
    })

  const baseValid = validateVerificationResult(baseline)
  if (!baseValid.ok) return incomparable(`Baseline result invalid: ${baseValid.reason}`)
  const candValid = validateVerificationResult(candidate)
  if (!candValid.ok) return incomparable(`Candidate result invalid: ${candValid.reason}`)

  if (baseline.freshness !== 'fresh' || candidate.freshness !== 'fresh') {
    return incomparable('Both revisions require fresh evidence for comparison.')
  }
  if (![baseline.outcome, candidate.outcome].every(outcome => outcome === 'pass' || outcome === 'fail')) {
    return incomparable('Both revisions must have completed with an observed pass or failure.')
  }
  if (baseline.projectRoot !== candidate.projectRoot) {
    return incomparable('Baseline and candidate belong to different projects.')
  }
  if (baseline.claimKind !== candidate.claimKind) {
    return incomparable('Baseline and candidate produced different evidence kinds.')
  }
  if (!baseline.parserComplete || !candidate.parserComplete) {
    return incomparable('Cannot compare revisions when either parser output is incomplete.')
  }
  if (baseline.adapterId !== candidate.adapterId || baseline.adapterVersion !== candidate.adapterVersion) {
    return incomparable('Baseline and candidate used different adapters or adapter versions.')
  }
  if (baseline.scope !== candidate.scope) {
    return incomparable('Baseline and candidate evaluated different scopes.')
  }
  if (baseline.toolchainVersion !== candidate.toolchainVersion) {
    return incomparable('Baseline and candidate used different toolchain versions.')
  }
  if (baseline.payload.kind !== candidate.payload.kind) {
    return incomparable('Baseline and candidate produced different payload kinds.')
  }

  if (!baselineIdentity || !candidateIdentity) {
    return incomparable('Both revision identities are required; omitted settings are not known-equal settings.')
  }
  const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
  for (const [role, result, identity] of [
    ['Baseline', baseline, baselineIdentity], ['Candidate', candidate, candidateIdentity],
  ] as const) {
    if (!nonempty(identity.revisionId) || !nonempty(identity.manifestHash) || identity.manifestHash !== result.inputManifestHash) {
      return incomparable(`${role} result is not bound to its declared revision input manifest.`)
    }
  }
  for (const field of ['configurationDigest', 'environmentDigest', 'platformId'] as const) {
    if (!nonempty(baselineIdentity[field]) || !nonempty(candidateIdentity[field])) {
      return incomparable(`Both revisions require an explicit ${field} for comparison.`)
    }
    if (baselineIdentity[field] !== candidateIdentity[field]) {
      return incomparable(`Baseline and candidate ${field} values differ.`)
    }
  }

  if (baseline.payload.kind === 'diagnostics' && candidate.payload.kind === 'diagnostics') {
    if (baseline.payload.truncated || candidate.payload.truncated) {
      return incomparable('Truncated diagnostics cannot produce a comparable diff.')
    }
    const baseErrors = baseline.payload.items.filter((d) => d.severity === 'error')
    const candErrors = candidate.payload.items.filter((d) => d.severity === 'error')
    const baseKeys = new Set(baseErrors.map(diagKey))
    const candKeys = new Set(candErrors.map(diagKey))

    return Object.freeze({
      comparable: true,
      baselineOutcome: baseline.outcome,
      candidateOutcome: candidate.outcome,
      payloadKind: 'diagnostics',
      preExistingErrors: Object.freeze(candErrors.filter((d) => baseKeys.has(diagKey(d)))),
      newRegressions: Object.freeze(candErrors.filter((d) => !baseKeys.has(diagKey(d)))),
      fixedErrors: Object.freeze(baseErrors.filter((d) => !candKeys.has(diagKey(d)))),
    })
  }

  if (baseline.payload.kind === 'executed-cases' && candidate.payload.kind === 'executed-cases') {
    if (baseline.payload.requiredCases !== candidate.payload.requiredCases) {
      return incomparable('Required test case counts differ between baseline and candidate.')
    }
    return Object.freeze({
      comparable: true,
      baselineOutcome: baseline.outcome,
      candidateOutcome: candidate.outcome,
      payloadKind: 'executed-cases',
      preExistingErrors: Object.freeze([]),
      newRegressions: Object.freeze([]),
      fixedErrors: Object.freeze([]),
      caseDelta: Object.freeze({
        baselinePassed: baseline.payload.passedCases,
        candidatePassed: candidate.payload.passedCases,
        baselineFailed: baseline.payload.failedCases,
        candidateFailed: candidate.payload.failedCases,
        baselineSkipped: baseline.payload.skippedCases,
        candidateSkipped: candidate.payload.skippedCases,
        newlyFailing: candidate.payload.failedCases > baseline.payload.failedCases,
      }),
    })
  }

  if (baseline.payload.kind === 'compatibility' && candidate.payload.kind === 'compatibility') {
    const baseBreaking = new Set(baseline.payload.breakingChanges.map(compatKey))
    const newBreakingChanges = candidate.payload.breakingChanges
      .filter((c) => !baseBreaking.has(compatKey(c)))
      .map((c) => Object.freeze({ ...c }))
    return Object.freeze({
      comparable: true,
      baselineOutcome: baseline.outcome,
      candidateOutcome: candidate.outcome,
      payloadKind: 'compatibility',
      preExistingErrors: Object.freeze([]),
      newRegressions: Object.freeze([]),
      fixedErrors: Object.freeze([]),
      compatibilityDelta: Object.freeze({
        baselineBreaking: baseline.payload.breakingChanges.length,
        candidateBreaking: candidate.payload.breakingChanges.length,
        newBreakingChanges: Object.freeze(newBreakingChanges),
      }),
    })
  }

  return Object.freeze({
    comparable: true,
    baselineOutcome: baseline.outcome,
    candidateOutcome: candidate.outcome,
    payloadKind: candidate.payload.kind,
    preExistingErrors: Object.freeze([]),
    newRegressions: Object.freeze([]),
    fixedErrors: Object.freeze([]),
  })
}

/**
 * TV-04 shared two-revision runner.
 * Executes baseline and candidate sequentially on isolated inputs so neither competes for
 * resources or leaks state, then validates comparability before returning a diff.
 */
export async function runTwoRevisionComparison<TContext = unknown>(
  input: TwoRevisionRunInput<TContext>,
): Promise<TwoRevisionRunOutcome> {
  // Capture the declared basis before any callback can mutate caller-owned
  // descriptors. Each independently returned result is copied before running
  // the other revision, so candidate code cannot rewrite baseline evidence.
  const adapterId = input.adapterId
  const adapterVersion = input.adapterVersion
  const scope = input.scope
  const baselineIdentity = Object.freeze({ ...input.baseline })
  const candidateIdentity = Object.freeze({ ...input.candidate })
  const executeRevision = input.executeRevision
  const context = input.context
  const signal = input.signal
  const nonempty = (value: unknown) => typeof value === 'string' && value.trim().length > 0
  if (![adapterId, adapterVersion, scope].every(nonempty) ||
      ![baselineIdentity, candidateIdentity].every(identity =>
        [identity.revisionId, identity.manifestHash, identity.configurationDigest,
          identity.environmentDigest, identity.platformId].every(nonempty))) {
    throw new Error('Two-revision execution requires a complete declared recipe and both revision identities.')
  }
  const captureResult = (value: VerificationResult, role: string): VerificationResult => {
    let captured: VerificationResult
    try { captured = structuredClone(value) } catch {
      throw new Error(`${role} result is not a serializable verification result.`)
    }
    const valid = validateVerificationResult(captured)
    if (!valid.ok) throw new Error(`${role} result invalid: ${valid.reason}`)
    return captured
  }
  if (signal?.aborted) {
    throw new Error('Two-revision comparison cancelled before baseline execution.')
  }
  const baseline = captureResult(await executeRevision('baseline', baselineIdentity, context), 'Baseline')
  if (signal?.aborted) {
    throw new Error('Two-revision comparison cancelled before candidate execution.')
  }
  const candidate = captureResult(await executeRevision('candidate', candidateIdentity, context), 'Candidate')

  if (signal?.aborted) {
    throw new Error('Two-revision comparison cancelled during candidate execution.')
  }
  const declaredRecipeMatches = [baseline, candidate].every(result =>
    result.adapterId === adapterId && result.adapterVersion === adapterVersion && result.scope === scope)
  const compared = compareTwoRevisionResults({
    baseline,
    candidate,
    baselineIdentity,
    candidateIdentity,
  })
  const comparison: TwoRevisionComparisonSummary = declaredRecipeMatches ? compared : Object.freeze({
    ...compared, comparable: false,
    reason: 'A revision result does not match the declared adapter, adapter version or scope.',
    preExistingErrors: Object.freeze([]), newRegressions: Object.freeze([]), fixedErrors: Object.freeze([]),
    caseDelta: undefined, compatibilityDelta: undefined,
  })

  return Object.freeze({
    comparable: comparison.comparable,
    ...(comparison.reason ? { reason: comparison.reason } : {}),
    baseline,
    candidate,
    comparison,
  })
}
