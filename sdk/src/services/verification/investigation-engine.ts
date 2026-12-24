import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { validatePatchProposal, type PatchProposal } from '@codebuff/common/types/patch-proposal'
import { validateVerificationResult, type VerificationDiagnostic, type VerificationResult } from '@codebuff/common/types/toolchain-verification'
import {
  INVESTIGATION_SCHEMA_VERSION, type FailureGroup, type FrozenInvestigationBasis,
  type HypothesisProposal, type InvestigationAttemptRecord, type InvestigationBudgets,
  type InvestigationSelection, type InvestigationSnapshot, type InvestigationStopReason,
  type InvestigationTerminalStatus,
} from '@codebuff/common/types/verification-investigation'

export type RoundProposalContext = Readonly<{
  round: number
  basis: FrozenInvestigationBasis
  comparisonRevision: number
  baselineResult: VerificationResult
  priorAttempts: readonly InvestigationAttemptRecord[]
  failureGroups: readonly FailureGroup[]
  newDiagnosticsFromLastRound: readonly VerificationDiagnostic[]
  remainingBudgets: Readonly<{
    rounds: number; candidates: number; delegations: number; processes: number; wallClockMs: number
  }>
}>

export type CandidateCheckResponse = Readonly<{
  result: VerificationResult
  newlyDiscoveredRegression?: boolean
  storageBytesDelta?: number
}>

type Check = (input: {
  proposal: PatchProposal; hypothesis: HypothesisProposal; comparisonRevision: number
  attempt: number; signal: AbortSignal
}) => Promise<CandidateCheckResponse>

export type RunInvestigationInput = Readonly<{
  investigationId?: string
  basis: FrozenInvestigationBasis
  budgets: InvestigationBudgets
  /** Private durable state path for this investigation. */
  stateFilePath?: string
  /** Resume only when the saved basis and complete budget object exactly match. */
  resumeExistingState?: boolean
  observeCurrentBasisId?: () => string
  reproduceBaseline: (basis: FrozenInvestigationBasis, signal: AbortSignal) => Promise<VerificationResult>
  proposeRound: (context: RoundProposalContext, signal: AbortSignal) => Promise<readonly HypothesisProposal[]>
  runCheapCheck: Check
  runExpensiveCheck?: Check
  signal?: AbortSignal
  clock?: () => number
}>

export type FinalizeInvestigationInput = Readonly<{
  snapshot: InvestigationSnapshot
  stateFilePath?: string
  userApproved: boolean
  approvalUnavailable?: boolean
  applySelected?: (attempt: InvestigationAttemptRecord) => Promise<{ ok: boolean; reason?: string }>
  runLiveValidation?: (attempt: InvestigationAttemptRecord) => Promise<{ ok: boolean; reason?: string }>
  runIndependentReview?: (attempt: InvestigationAttemptRecord) => Promise<{ approved: boolean; reason?: string }>
  clock?: () => number
}>

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
const diagKey = (d: VerificationDiagnostic) => JSON.stringify([d.file, d.line, d.column, d.code, d.message])
const diagnostics = (result: VerificationResult) => result.payload.kind === 'diagnostics' ? result.payload.items : []

function predicate(result: VerificationResult): string {
  if (result.outcome === 'refused') return 'refused-effect'
  if (result.outcome === 'unavailable') return 'unavailable-oracle'
  if (result.outcome === 'timeout' || result.outcome === 'cancelled') return result.outcome
  const payload = result.payload
  if (payload.kind === 'diagnostics') {
    const errors = payload.items.filter(d => d.severity === 'error')
    if (errors.length) return `diagnostics:${[...new Set(errors.map(d => d.code ?? `${d.file}:${d.line}`))].sort().join(',')}`
  }
  if (payload.kind === 'executed-cases') return `tests:failed=${payload.failedCases}`
  if (payload.kind === 'compatibility') return `compat:${[...new Set(payload.breakingChanges.map(b => b.symbol))].sort().join(',')}`
  return `${payload.kind}:${result.outcome}`
}

export function computeCanonicalPostimageHash(proposal: PatchProposal): string {
  return sha256([...proposal.edits].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    .map(e => `${e.path}\0${e.expectedPostimageSha256}`).join('\n'))
}

function persist(file: string | undefined, snapshot: InvestigationSnapshot, initial = false): void {
  if (!file) return
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(snapshot) + '\n', { mode: 0o600, flag: 'wx' })
    if (initial) fs.linkSync(tmp, file)
    else fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

// Disk snapshots are history, not capabilities to perform a new publication.
const currentSelections = new WeakSet<InvestigationSnapshot>()
export function loadInvestigationSnapshot(filePath: string): { ok: true; snapshot: InvestigationSnapshot } | { ok: false; reason: string } {
  try {
    const value = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (value?.schemaVersion !== INVESTIGATION_SCHEMA_VERSION || !value.investigationId || !value.basis?.basisId ||
        !value.budgets || !value.selection || !Array.isArray(value.attempts) || !value.usage || !value.stopReason) {
      return { ok: false, reason: 'Invalid or unsupported investigation snapshot schema.' }
    }
    return { ok: true, snapshot: Object.freeze(value) }
  } catch (error) {
    return { ok: false, reason: String(error) }
  }
}

function rank(attempts: readonly InvestigationAttemptRecord[], comparisonRevision: number,
  basis: FrozenInvestigationBasis, incomplete: boolean): InvestigationSelection {
  const limitations: string[] = []
  if (attempts.some(a => a.status === 'stale-revision')) limitations.push('Prior comparisons invalidated by a regression.')
  if (attempts.some(a => a.flakyDisagreement)) limitations.push('Flaky candidates excluded.')
  const rules = basis.objective.tieBreakers ?? ['lowest-uncertainty', 'lowest-risk', 'smallest-diff']
  const compare = (a: InvestigationAttemptRecord, b: InvestigationAttemptRecord) => {
    if (basis.objective.primary === 'minimize-scope' && a.changedBytes !== b.changedBytes) return a.changedBytes - b.changedBytes
    for (const key of rules) {
      const delta = key === 'lowest-uncertainty' ? a.uncertaintyScore - b.uncertaintyScore
        : key === 'lowest-risk' ? a.riskScore - b.riskScore : a.changedBytes - b.changedBytes
      if (delta) return delta
    }
    return 0
  }
  if (basis.objective.primary === 'optimize-metric') {
    incomplete = true
    limitations.push('No comparable metric was supplied.')
  }
  const eligible = attempts.filter(a => a.status === 'passed' && !a.flakyDisagreement && a.comparisonRevision === comparisonRevision)
    .sort((a, b) => compare(a, b) || a.attemptId.localeCompare(b.attemptId))
  const top = eligible[0]
  const tied = top ? eligible.filter(entry => compare(top, entry) === 0) : []
  const common = { comparisonRevision, limitations: Object.freeze(limitations),
    rankedAttemptIds: Object.freeze(incomplete ? [] : eligible.map(a => a.attemptId)), tiedAttemptIds: Object.freeze([]) }
  if (incomplete) return Object.freeze({ ...common, status: 'abstained', reason: 'Comparison incomplete on the active revision.' })
  if (!top) return Object.freeze({ ...common, status: 'none', reason: 'No candidate satisfied all required checks on the frozen basis.' })
  if (tied.length > 1 && basis.objective.surfaceTies !== false) return Object.freeze({ ...common, status: 'tie',
    tiedAttemptIds: Object.freeze(tied.map(a => a.attemptId)), reason: `Exact tie among ${tied.length} eligible candidates.` })
  return Object.freeze({ ...common, status: 'selected', winnerAttemptId: top.attemptId,
    reason: `Selected ${top.attemptId} (${top.hypothesisId}) after passing all required checks.` })
}

function invalidObservation(result: VerificationResult, basis: FrozenInvestigationBasis): InvestigationStopReason | undefined {
  if (!validateVerificationResult(result).ok) return 'unavailable-oracle'
  if (result.outcome === 'refused') return 'missing-authority'
  if (result.outcome === 'cancelled') return 'cancelled'
  if (result.outcome === 'timeout') return 'budget-exhausted'
  if (!['pass', 'fail'].includes(result.outcome) || !result.parserComplete ||
      (result.payload.kind === 'diagnostics' && result.payload.truncated) || result.claimKind === 'reconstruction' ||
      (result.outcome === 'pass' && result.claimKind === 'observation')) return 'unavailable-oracle'
  if (result.freshness !== 'fresh' || result.projectRoot !== basis.projectRoot || result.inputManifestHash !== basis.manifestHash) return 'stale-basis'
  return undefined
}

/** Persist reservations before invoking host effects. Only a completed comparison can select. */
export async function runBoundedInvestigation(input: RunInvestigationInput): Promise<InvestigationSnapshot> {
  const clock = input.clock ?? Date.now
  const startedAt = clock()
  let investigationId = input.investigationId ?? `inv-${randomUUID()}`
  const basis = Object.freeze({ ...input.basis,
    objective: Object.freeze({ ...input.basis.objective, tieBreakers: input.basis.objective.tieBreakers && Object.freeze([...input.basis.objective.tieBreakers]) }),
    requiredChecks: Object.freeze([...input.basis.requiredChecks]), protectedOraclePaths: Object.freeze([...input.basis.protectedOraclePaths]),
    authorizedPaths: Object.freeze([...input.basis.authorizedPaths]), assumptions: Object.freeze([...input.basis.assumptions]),
  })
  const budgets = Object.freeze({ ...input.budgets })
  const repeats = budgets.repeatConfirmations ?? 1
  let resumed: InvestigationSnapshot | undefined
  if (input.resumeExistingState && input.stateFilePath && fs.existsSync(input.stateFilePath)) {
    const loaded = loadInvestigationSnapshot(input.stateFilePath)
    if (!loaded.ok || JSON.stringify(loaded.snapshot.basis) !== JSON.stringify(basis) ||
        JSON.stringify(loaded.snapshot.budgets) !== JSON.stringify(budgets) || loaded.snapshot.terminalEvent) {
      throw new Error('Investigation resume refused: saved state is invalid, terminal, or bound to a different basis/budget.')
    }
    resumed = loaded.snapshot
    investigationId = resumed.investigationId
  }
  const priorElapsedMs = resumed?.usage.elapsedMs ?? 0
  const usage = { ...(resumed?.usage ?? { rounds: 0, candidatesEvaluated: 0, delegations: 0, processes: 0, elapsedMs: 0, tokens: 0, costUsd: 0, storageBytes: 0 }) }
  const attempts: InvestigationAttemptRecord[] = (resumed?.attempts ?? []).map(attempt => attempt.status === 'passed'
    ? Object.freeze({ ...attempt, status: 'stale-revision', rejectedReason: 'Prior process ended before terminal publication; candidate must be rechecked.' })
    : attempt)
  const failureGroups: FailureGroup[] = [...(resumed?.failureGroups ?? [])]
  const unknownPremises: string[] = [...(resumed?.unknownPremises ?? []), ...(resumed ? ['Resumed from durable reservations; prior candidate passes require fresh comparison.'] : [])]
  let comparisonRevision = resumed ? resumed.comparisonRevision + 1 : 1
  let baselineResult: VerificationResult | undefined
  let baselineReproduced = false
  const save = (stopReason: InvestigationStopReason, incomplete: boolean, initial = false): InvestigationSnapshot => {
    usage.elapsedMs = priorElapsedMs + Math.max(0, clock() - startedAt)
    const snapshot: InvestigationSnapshot = Object.freeze({ schemaVersion: INVESTIGATION_SCHEMA_VERSION, investigationId, basis,
      budgets, usage: Object.freeze({ ...usage }), comparisonRevision, baselineReproduced, baselineResult,
      unknownPremises: Object.freeze([...unknownPremises]), attempts: Object.freeze([...attempts]),
      failureGroups: Object.freeze([...failureGroups]), selection: rank(attempts, comparisonRevision, basis, incomplete),
      stopReason, updatedAt: new Date(clock()).toISOString(),
    })
    persist(input.stateFilePath, snapshot, initial)
    return snapshot
  }
  const stop = (reason: InvestigationStopReason, detail?: string) => {
    if (detail) unknownPremises.push(detail)
    const snapshot = save(reason, !['success', 'no-new-information'].includes(reason))
    if (reason === 'success' && snapshot.selection.status === 'selected') currentSelections.add(snapshot)
    return snapshot
  }
  const reserve = () => { if (input.stateFilePath) save('budget-exhausted', true) }
  if (!resumed) save('budget-exhausted', true, true)
  if (![budgets.maxRounds, budgets.maxCandidates, budgets.maxDelegations, budgets.maxProcesses, budgets.wallClockMs, repeats]
    .every(n => Number.isSafeInteger(n) && n > 0) || budgets.wallClockMs > 2147483647 ||
    [budgets.maxTokens, budgets.maxStorageBytes].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 0)) ||
    (budgets.maxCostUsd !== undefined && (!Number.isFinite(budgets.maxCostUsd) || budgets.maxCostUsd < 0))) {
    return stop('budget-exhausted', 'Invalid or empty investigation budget.')
  }
  const deadline = AbortSignal.timeout(budgets.wallClockMs)
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline
  const interrupted = (): InvestigationStopReason | undefined => {
    if (input.signal?.aborted) return 'cancelled'
    if (deadline.aborted || priorElapsedMs + clock() - startedAt >= budgets.wallClockMs ||
        usage.tokens > (budgets.maxTokens ?? Infinity) || usage.costUsd > (budgets.maxCostUsd ?? Infinity) ||
        usage.storageBytes > (budgets.maxStorageBytes ?? Infinity)) return 'budget-exhausted'
    if (input.observeCurrentBasisId && input.observeCurrentBasisId() !== basis.basisId) return 'stale-basis'
    return undefined
  }
  const before = interrupted()
  if (before) return stop(before, 'Baseline was not attempted.')
  usage.processes++
  reserve()
  try { baselineResult = await input.reproduceBaseline(basis, signal) }
  catch { return stop(interrupted() ?? 'unavailable-oracle', 'Baseline oracle did not return a result.') }
  const invalid = interrupted() ?? invalidObservation(baselineResult, basis)
  if (invalid) return stop(invalid, `No complete current baseline failure (${baselineResult?.outcome ?? 'invalid'}).`)
  const signature = basis.baselineFailureSignature
  if (baselineResult.outcome !== 'fail' || (signature && signature !== predicate(baselineResult) &&
      !diagnostics(baselineResult).some(d => d.severity === 'error' && d.code === signature))) {
    return stop('baseline-not-reproduced', 'Baseline did not reproduce the frozen failure signature.')
  }
  baselineReproduced = true
  const seen = new Set(diagnostics(baselineResult).map(diagKey))
  const seenFailures = new Set([predicate(baselineResult)])
  const postimages = new Map<string, number>()
  const survivors = new Map<string, HypothesisProposal>()
  let newDiagnostics: VerificationDiagnostic[] = []
  const reruns: HypothesisProposal[] = []
  for (let round = usage.rounds + 1; round <= budgets.maxRounds; round++) {
    const pause = interrupted()
    if (pause) return stop(pause, 'Cannot continue investigation on this basis.')
    if (usage.delegations >= budgets.maxDelegations || usage.processes >= budgets.maxProcesses || usage.candidatesEvaluated >= budgets.maxCandidates) {
      return stop('budget-exhausted', 'Insufficient budget for another proposal round.')
    }
    usage.rounds++
    usage.delegations++
    reserve()
    let proposed: readonly HypothesisProposal[]
    try {
      proposed = await input.proposeRound(structuredClone({ round, basis, comparisonRevision, baselineResult,
        priorAttempts: attempts, failureGroups, newDiagnosticsFromLastRound: newDiagnostics,
        remainingBudgets: { rounds: budgets.maxRounds - round, candidates: budgets.maxCandidates - usage.candidatesEvaluated,
          delegations: budgets.maxDelegations - usage.delegations, processes: budgets.maxProcesses - usage.processes,
          wallClockMs: Math.max(0, budgets.wallClockMs - priorElapsedMs - (clock() - startedAt)) },
      }), signal)
    } catch { return stop(interrupted() ?? 'missing-authority', 'Proposal dispatch failed or was refused.') }
    const afterProposal = interrupted()
    if (afterProposal) return stop(afterProposal, 'Proposal round interrupted.')
    if (proposed.length > 256) return stop('budget-exhausted', 'Proposal stream exceeded the bounded round size.')
    const queue = [...reruns.splice(0), ...proposed]
    newDiagnostics = []
    let learned = false
    const groups = new Map<string, { attemptIds: string[]; newDiagnostics: VerificationDiagnostic[] }>()
    let hardStop: InvestigationStopReason | undefined
    for (const hyp of queue) {
      hardStop = interrupted()
      if (hardStop) break
      const tokens = hyp.tokensUsed ?? 0
      const cost = hyp.costUsd ?? 0
      if (!Number.isSafeInteger(tokens) || tokens < 0 || !Number.isFinite(cost) || cost < 0) { hardStop = 'budget-exhausted'; break }
      usage.tokens += tokens
      usage.costUsd += cost
      hardStop = interrupted()
      if (hardStop) break
      const attemptId = `att-r${round}-${attempts.length + 1}`
      const base = { attemptId, round, hypothesisId: hyp.hypothesisId, parentHypothesisIds: Object.freeze([...(hyp.parentHypothesisIds ?? [])]),
        rationale: hyp.rationale, predictedObservation: hyp.predictedObservation, basisId: basis.basisId, comparisonRevision,
        riskScore: hyp.riskScore ?? 0.5, uncertaintyScore: hyp.uncertaintyScore ?? 0.5, newDiagnostics: Object.freeze([]),
        passedConfirmations: 0, failedConfirmations: 0, flakyDisagreement: false }
      const valid = validatePatchProposal(hyp.proposal, { expectedBasisId: basis.basisId, authorizedPaths: basis.authorizedPaths,
        protectedPaths: basis.protectedOraclePaths })
      if (!valid.ok || valid.proposal.edits.some(e => sha256(e.replacement) !== e.expectedPostimageSha256)) {
        const tamper = !valid.ok && valid.code === 'PROTECTED_PATH'
        attempts.push(Object.freeze({ ...base, status: tamper ? 'rejected-oracle-tamper' : 'rejected-validation',
          canonicalPostimageHash: '', changedBytes: 0, failurePredicate: tamper ? 'oracle-tamper' : 'validation',
          rejectedReason: valid.ok ? 'Postimage mismatch.' : valid.reason }))
        continue
      }
      const proposal = valid.proposal
      const canonicalPostimageHash = computeCanonicalPostimageHash(proposal)
      const key = `${comparisonRevision}:${canonicalPostimageHash}`
      const existing = postimages.get(key)
      if (existing !== undefined) {
        const prior = attempts[existing]!
        attempts[existing] = Object.freeze({ ...prior, deduplicatedRationales: Object.freeze([...new Set([
          ...(prior.deduplicatedRationales ?? [prior.rationale]), hyp.rationale])]) })
        attempts.push(Object.freeze({ ...base, status: 'deduplicated', canonicalPostimageHash, changedBytes: prior.changedBytes,
          duplicateOfAttemptId: prior.attemptId, rejectedReason: `Equivalent postimage already evaluated in ${prior.attemptId}.` }))
        continue
      }
      if (usage.candidatesEvaluated >= budgets.maxCandidates || usage.processes >= budgets.maxProcesses) { hardStop = 'budget-exhausted'; break }
      usage.candidatesEvaluated++
      const changedBytes = proposal.edits.reduce((sum, e) => sum + Buffer.byteLength(e.replacement), 0)
      let cheapResult: VerificationResult | undefined
      let expensiveResult: VerificationResult | undefined
      let passed = 0
      let failed = 0
      let regression = false
      const fresh: VerificationDiagnostic[] = []
      // With a separate expensive oracle the cheap pass is elimination only, not confirmation #1.
      for (let rep = input.runExpensiveCheck ? 0 : 1; rep <= repeats; rep++) {
        hardStop = interrupted() ?? (usage.processes >= budgets.maxProcesses ? 'budget-exhausted' : undefined)
        if (hardStop) break
        usage.processes++
        reserve()
        const expensive = !!input.runExpensiveCheck && rep > 0
        const runner = expensive ? input.runExpensiveCheck! : input.runCheapCheck
        let observation: CandidateCheckResponse
        try { observation = await runner({ proposal, hypothesis: hyp, comparisonRevision, attempt: rep || 1, signal }) }
        catch { hardStop = interrupted() ?? 'unavailable-oracle'; break }
        const result = observation.result
        const delta = observation.storageBytesDelta ?? 0
        if (!Number.isSafeInteger(delta) || delta < 0) { hardStop = 'budget-exhausted'; break }
        usage.storageBytes += delta
        if (!validateVerificationResult(result).ok) { hardStop = 'unavailable-oracle'; break }
        if (!cheapResult) cheapResult = result
        else expensiveResult = result
        hardStop = interrupted() ?? invalidObservation(result, basis)
        if (hardStop) break
        for (const d of diagnostics(result)) {
          if (!seen.has(diagKey(d))) { seen.add(diagKey(d)); fresh.push(d); newDiagnostics.push(d) }
        }
        regression = observation.newlyDiscoveredRegression === true
        if (result.outcome !== 'pass') { failed++; break }
        if (regression) break
        if (rep > 0) passed++
      }
      const last = expensiveResult ?? cheapResult
      const flakyDisagreement = passed > 0 && failed > 0
      const status: InvestigationAttemptRecord['status'] = hardStop === 'missing-authority' ? 'refused'
        : flakyDisagreement ? 'rejected-flaky' : !hardStop && !regression && passed === repeats ? 'passed'
        : cheapResult?.outcome === 'pass' ? 'failed-expensive' : 'failed-cheap'
      const failurePredicate = hardStop ?? (flakyDisagreement ? 'flaky-disagreement' : last && predicate(last))
      if (status !== 'passed' && failurePredicate) {
        if (!flakyDisagreement && !seenFailures.has(failurePredicate)) learned = true
        seenFailures.add(failurePredicate)
        const group = groups.get(failurePredicate) ?? { attemptIds: [], newDiagnostics: [] }
        group.attemptIds.push(attemptId)
        group.newDiagnostics.push(...fresh)
        groups.set(failurePredicate, group)
      }
      postimages.set(key, attempts.length)
      attempts.push(Object.freeze({ ...base, canonicalPostimageHash, changedBytes, status, cheapResult, expensiveResult,
        passedConfirmations: passed, failedConfirmations: failed, flakyDisagreement, newDiagnostics: Object.freeze(fresh),
        ...(status !== 'passed' && { failurePredicate, rejectedReason: last?.notice ?? `Check failed: ${failurePredicate}.` }) }))
      if (hardStop) break
      if (status === 'passed') survivors.set(attemptId, { ...hyp, proposal, tokensUsed: 0, costUsd: 0 })
      if (regression) {
        comparisonRevision++
        learned = true
        for (const [index, prior] of attempts.entries()) {
          if (prior.status !== 'passed') continue
          attempts[index] = Object.freeze({ ...prior, status: 'stale-revision' })
          reruns.push(survivors.get(prior.attemptId)!)
        }
        if (last?.outcome === 'pass') reruns.push({ ...hyp, proposal, tokensUsed: 0, costUsd: 0 })
      }
    }
    for (const [predicate, group] of groups) failureGroups.push(Object.freeze({ predicate,
      attemptIds: Object.freeze(group.attemptIds), newDiagnostics: Object.freeze(group.newDiagnostics),
      summary: `${group.attemptIds.length} attempt(s) failed under ${predicate} (${group.newDiagnostics.length} new diagnostic(s)).` }))
    hardStop ??= interrupted()
    if (hardStop) return stop(hardStop, `Comparison interrupted: ${hardStop}.`)
    if (reruns.length) continue
    if (attempts.some(a => a.status === 'passed' && a.comparisonRevision === comparisonRevision)) return stop('success')
    if (!newDiagnostics.length && !learned) return stop('no-new-information')
  }
  return stop('budget-exhausted', 'No further investigation rounds available.')
}

/** Only a current selection followed by all three independent host stages can succeed. */
export async function finalizeInvestigationOutcome(input: FinalizeInvestigationInput): Promise<InvestigationSnapshot> {
  const { snapshot } = input
  if (snapshot.terminalEvent) return snapshot
  const winner = snapshot.stopReason === 'success' && snapshot.selection.status === 'selected' && currentSelections.has(snapshot)
    ? snapshot.attempts.find(a => a.attemptId === snapshot.selection.winnerAttemptId && a.status === 'passed' && a.comparisonRevision === snapshot.comparisonRevision)
    : undefined
  let liveValidationPassed: boolean | undefined
  let independentReviewApproved: boolean | undefined
  const finish = (status: InvestigationTerminalStatus, reason?: string) => {
    const recordedAt = new Date((input.clock ?? Date.now)()).toISOString()
    const terminalEvent = Object.freeze({ schemaVersion: INVESTIGATION_SCHEMA_VERSION, eventId: `inv-term-${randomUUID()}`,
      taskId: snapshot.basis.taskId, basisId: snapshot.basis.basisId, status, stopReason: snapshot.stopReason,
      comparisonRevision: snapshot.comparisonRevision, selectedAttemptId: winner?.attemptId,
      rejectedAttemptIds: Object.freeze(snapshot.attempts.filter(a => a !== winner).map(a => a.attemptId)),
      liveValidationPassed, independentReviewApproved, budgetUsage: snapshot.usage, assumptions: snapshot.basis.assumptions,
      limitations: Object.freeze([...snapshot.selection.limitations, ...snapshot.unknownPremises, ...(reason ? [reason] : [])]), recordedAt })
    const updated = Object.freeze({ ...snapshot, terminalEvent, updatedAt: recordedAt })
    persist(input.stateFilePath, updated)
    return updated
  }
  if (!winner) return finish(['tie', 'abstained'].includes(snapshot.selection.status) ? 'abstained' : 'stopped', snapshot.selection.reason)
  if (input.approvalUnavailable) return finish('stopped', 'Fresh approval is unavailable.')
  if (!input.userApproved) return finish('rejected-by-user', 'Operator rejected applying the selected candidate.')
  if (!input.applySelected || !input.runLiveValidation) return finish('stopped', 'Missing guarded apply or live validation.')
  const applied = await input.applySelected(winner).catch(() => ({ ok: false, reason: 'Guarded publication was not confirmed.' }))
  if (applied.ok !== true) return finish('stopped', applied.reason ?? 'Guarded apply failed.')
  const live = await input.runLiveValidation(winner).catch(() => ({ ok: false, reason: 'Fresh validation was not confirmed.' }))
  liveValidationPassed = live.ok === true
  if (!liveValidationPassed) return finish('live-validation-failed', live.reason ?? 'Fresh live validation failed.')
  if (!input.runIndependentReview) return finish('stopped', 'Missing independent review.')
  const review = await input.runIndependentReview(winner).catch(() => ({ approved: false, reason: 'Review was not confirmed.' }))
  independentReviewApproved = review.approved === true
  return independentReviewApproved ? finish('succeeded') : finish('review-rejected', review.reason ?? 'Independent review rejected the live snapshot.')
}
