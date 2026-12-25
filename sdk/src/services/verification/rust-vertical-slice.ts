import { createHash, randomUUID } from 'node:crypto'
import type { PatchProposal } from '@codebuff/common/types/patch-proposal'
import type { InvestigationSnapshot, HypothesisProposal } from '@codebuff/common/types/verification-investigation'
import type { VerificationPlanningPacket } from '@codebuff/common/types/verification-learning'
import { finalizeInvestigationOutcome, runBoundedInvestigation } from './investigation-engine'
import { prepareRustLearning, type RustLearningOptions } from './rust-learning'
import fs from 'node:fs'
import path from 'node:path'

import type {
  VerificationDiagnostic,
  VerificationPlan,
  VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

import { createVerificationAdapterRegistry } from './adapter-registry'
import type { CandidateClaimDecision } from './candidate-claim'
import type {
  CandidatePublication,
  CandidatePublicationHost,
  CandidatePublicationOutcome,
} from './candidate-publication'
import {
  assertPreparedCargoClosure,
  prepareQualifiedCargoRecipe,
  runQualifiedCargoTests,
  type QualifiedCargoRecipePreparationInput,
} from './cargo-recipe'
import {
  createHostProposalDispatchInterceptor,
  createProposalProfileGuard,
  verifyAndMaterializePatchProposal,
  type VerifiedPatchProposal,
} from './patch-proposal'
import {
  captureCandidateInput,
  createToolchainVerificationService,
} from './verification-service'

export type ProposalProfileGuard = ReturnType<typeof createProposalProfileGuard>
export type HostProposalDispatchInterceptor = ReturnType<
  typeof createHostProposalDispatchInterceptor
>

export type RustVerticalSliceProposalRequest = Readonly<{
  basisId: string
  projectRoot: string
  editablePaths: readonly string[]
  protectedPaths: readonly string[]
  baselineDiagnostics: readonly VerificationDiagnostic[]
  /** Host-enforced read-only guard that must gate every proposal-phase tool call. */
  proposalGuard: ProposalProfileGuard
  /** Host-enforced spawn-roster filter and dispatch-time interceptor for editor delegations. */
  proposalInterceptor: HostProposalDispatchInterceptor
  baselineResultId: string
  readFile(path: string): Readonly<{ text: string; sha256: string }> | undefined
  readVerificationResult(id: string): readonly VerificationDiagnostic[] | undefined
  newDiagnostics: readonly VerificationDiagnostic[]
  failedPredicates: readonly string[]
  planning?: VerificationPlanningPacket
  signal: AbortSignal
  round: number
}>

export type RustVerticalSliceLiveReviewInput = Readonly<{
  projectRoot: string
  publishedPaths: readonly string[]
  transactionId: string
  liveResultId: string
  liveResult: VerificationResult
  liveDecision: CandidateClaimDecision
  claimBoundary: 'compile-only' | 'compile-and-test'
  liveExecutedTests?: readonly string[]
}>

export type RustVerticalSliceLiveReviewOutcome =
  | Readonly<{ verdict: 'LOOKS_GOOD'; summary: string }>
  | Readonly<{ verdict: 'BLOCKING'; reason: string }>

export type QualifiedRustVerticalSliceInput = Readonly<{
  cargo: QualifiedCargoRecipePreparationInput
  evidenceDir: string
  worktreeScope: string
  sessionId: string
  publicationHost: CandidatePublicationHost
  /** Bounded proposal generator; receives the host-enforced read-only ProposalProfileGuard. */
  generateProposals: (
    request: RustVerticalSliceProposalRequest,
  ) => Promise<readonly unknown[]> | readonly unknown[]
  /** Independent reviewer of the exact post-apply live snapshot. */
  reviewLiveResult: (
    input: RustVerticalSliceLiveReviewInput,
  ) => Promise<RustVerticalSliceLiveReviewOutcome> | RustVerticalSliceLiveReviewOutcome
  /**
   * Default false (`compile-only`). When true, execute compiled Rust tests inside
   * the qualified native sandbox on every compiling scratch candidate and the
   * fresh post-apply live checkout, reconciling named test cases before granting
   * `compile-and-test`.
   */
  verifyRuntimeTests?: boolean
  requiredTests?: readonly string[]
  learning?: RustLearningOptions
  repeatConfirmations?: number
  maxRounds?: number
  /** Stable host-owned key for resuming an interrupted investigation on the same admitted request. */
  investigationKey?: string
  maxCandidates?: number
  maxDelegations?: number
  maxTokens?: number
  maxCostUsd?: number
  maxProposalToolCalls?: number
  maxProposalReadBytes?: number
  wallClockMs?: number
  maxOutputBytes?: number
  signal?: AbortSignal
}>

export type RejectedProposalRecord = Readonly<{
  index: number
  code: string
  reason: string
}>

export type QualifiedRustVerticalSliceOutcome = Readonly<{
  status:
    | 'verified-and-reviewed'
    | 'baseline-not-failing'
    | 'preparation-failed'
    | 'no-passing-candidate'
    | 'approval-rejected'
    | 'publication-refused'
    | 'live-check-failed'
    | 'review-blocked'
  /** Explicit boundary: compile-only unless qualified runtime tests also pass. */
  claimBoundary: 'compile-only' | 'compile-and-test'
  candidateExecutedTests?: readonly string[]
  liveExecutedTests?: readonly string[]
  reason?: string
  baselineManifestHash?: string
  baselineDiagnostics: readonly VerificationDiagnostic[]
  rejectedProposals: readonly RejectedProposalRecord[]
  verifiedProposalCount: number
  deduplicatedProposalCount: number
  winningCandidateId?: string
  winningResultId?: string
  winningDecision?: CandidateClaimDecision
  publication?: CandidatePublicationOutcome
  liveManifestHash?: string
  liveResultId?: string
  liveDecision?: CandidateClaimDecision
  review?: RustVerticalSliceLiveReviewOutcome
  investigation?: InvestigationSnapshot
  stateFilePath?: string
  roundsExecuted: number
  proposalGuardStats?: Readonly<{
    toolCalls: number
    bytesRead: number
    maxToolCalls: number
    maxReadBytes: number
  }>
}>

function makePlan(
  planId: string,
  recipe: {
    adapterId: string
    adapterVersion: string
    projectRoot: string
    target: string
    check: string
  },
  wallClockMs: number,
  maxOutputBytes: number,
): VerificationPlan {
  return {
    schemaVersion: 1,
    planId,
    operation: 'rank-candidates',
    adapterId: recipe.adapterId,
    adapterVersion: recipe.adapterVersion,
    projectRoot: recipe.projectRoot,
    targets: [recipe.target],
    selectedChecks: [recipe.check],
    effectClass: 'isolated-local',
    budgets: {
      wallClockMs,
      maxOutputBytes,
    },
  }
}

/**
 * Qualified Rust vertical slice (TV-01/21/02/03/04/05b/22):
 * real baseline failure -> host-enforced proposal profile -> isolated qualified
 * Cargo candidate verification -> canonical TV-21 decision -> fresh operator
 * approval -> guarded TV-03 publication -> fresh independent live check & review.
 *
 * Compile-only by default. Opt-in tests require matching candidate and live
 * compiler input digests, reconciled suites and independent live review.
 */
export async function runQualifiedRustVerticalSlice(
  input: QualifiedRustVerticalSliceInput,
): Promise<QualifiedRustVerticalSliceOutcome> {
  const rejectedProposals: RejectedProposalRecord[] = []
  const initial = { claimBoundary: 'compile-only' as const, baselineDiagnostics: [], rejectedProposals,
    verifiedProposalCount: 0, deduplicatedProposalCount: 0, roundsExecuted: 0 }
  const fail = (reason: string): QualifiedRustVerticalSliceOutcome => ({ ...initial, status: 'preparation-failed', reason })
  const wallClockMs = input.wallClockMs ?? 60_000
  const maxRounds = Math.min(input.maxRounds ?? 1, 4)
  const maxCandidates = Math.min(input.maxCandidates ?? 8, 16)
  const repeats = input.repeatConfirmations ?? 1
  const maxOutputBytes = input.maxOutputBytes ?? 1024 * 1024
  if (![wallClockMs, maxRounds, maxCandidates, repeats, maxOutputBytes].every(n => Number.isSafeInteger(n) && n > 0) ||
      wallClockMs > 2147483647 || repeats > 8) return fail('Invalid investigation budget.')
  // A private store may not be an indexed source or be reached through an alias.
  try {
    const root = fs.realpathSync(input.cargo.projectRoot)
    const store = path.resolve(input.evidenceDir)
    let parent = store
    while (!fs.existsSync(parent)) parent = path.dirname(parent)
    if (store === root || store.startsWith(root + path.sep) || fs.realpathSync(parent) !== parent) {
      return fail('Evidence storage must be outside the project and alias-free.')
    }
  } catch { return fail('Could not admit the project and evidence roots.') }
  const requiredTests = Object.freeze([...(input.requiredTests ?? [])])
  const runtime = input.verifyRuntimeTests === true || requiredTests.length > 0
  const deadline = performance.now() + wallClockMs
  const remaining = () => Math.max(1, Math.floor(deadline - performance.now()))
  const signal = AbortSignal.any([AbortSignal.timeout(wallClockMs), ...[input.signal, input.cargo.signal,
    input.publicationHost.signal].filter((s): s is AbortSignal => !!s)])
  const cargo = { ...input.cargo, signal, editablePaths: [...input.cargo.editablePaths],
    features: input.cargo.features && [...input.cargo.features], runtimeFiles: structuredClone(input.cargo.runtimeFiles) }
  const scope = { worktreeScope: input.worktreeScope, sessionId: input.sessionId }
  const { evidenceDir, reviewLiveResult, generateProposals } = input
  const prepare = () => prepareQualifiedCargoRecipe({ ...cargo, timeoutMs: Math.min(cargo.timeoutMs, remaining()) })
  const prepared = await prepare()
  if (!prepared.ok) return fail(prepared.reason)
  const { recipe } = prepared
  const { projectRoot, protectedInputs } = recipe
  const { scratchRoot } = cargo
  const protectedPaths = Object.freeze(Object.keys(protectedInputs))
  const editablePaths = Object.freeze(recipe.inputs.filter(file => !Object.hasOwn(protectedInputs, file)))
  const publicationHost = { ...input.publicationHost, signal }
  const createService = (config: typeof prepared & { ok: true }, allowPublication: boolean) => {
    const registry = createVerificationAdapterRegistry()
    const registered = registry.register(config.adapter)
    if (!registered.ok) throw new Error(registered.reason)
    return createToolchainVerificationService({ registry, evidenceDir, scratchRoot, supportedProfiles: ['native-sandbox'],
      qualifiedHost: cargo.host, candidateCompilerRecipe: config.recipe,
      ...(allowPublication ? { candidatePublication: publicationHost, allowCargoCompilerPublication: true } : {}) })
  }
  const service = createService(prepared, true)
  const check = (s: typeof service, r: typeof recipe, id: string, candidateId: string, patches: VerifiedPatchProposal['patches'] = []) =>
    s.verifyCandidates({ ...scope, plan: makePlan(id, r, remaining(), maxOutputBytes), declaredInputs: r.inputs,
      requiredProfile: 'native-sandbox', signal, candidates: [{ candidateId, patches }] })
  const baselineRun = await check(service, recipe, 'rust-vertical-slice-baseline', 'baseline')
  if (!baselineRun.ok) return fail(baselineRun.reason)
  const baseline = baselineRun.observations.baseline
  const basisId = baselineRun.manifestHash
  if (baselineRun.ranking.winner) return { ...initial, status: 'baseline-not-failing', baselineManifestHash: basisId,
    reason: 'Baseline already passed qualified compilation.' }
  if (baseline?.payload.kind !== 'diagnostics' || baseline.outcome !== 'fail' || !baseline.parserComplete ||
      !baseline.payload.items.some(d => d.severity === 'error')) return fail('Missing complete current baseline compiler failure.')
  const baselineDiagnostics = baseline.payload.items
  let manifest: ReturnType<typeof captureCandidateInput>['manifest']
  try { manifest = captureCandidateInput(projectRoot, recipe.inputs, scratchRoot, false).manifest }
  catch { return fail('Unable to capture the current Cargo inputs.') }
  if (manifest.manifestHash !== basisId) return fail('Baseline changed before proposal generation.')
  const proposalGuard = createProposalProfileGuard({ approvedReadPaths: editablePaths,
    maxToolCalls: input.maxProposalToolCalls ?? 24, maxReadBytes: input.maxProposalReadBytes ?? 2 * 1024 * 1024 })
  const proposalInterceptor = createHostProposalDispatchInterceptor({ approvedReadPaths: editablePaths,
    maxToolCalls: input.maxProposalToolCalls ?? 24, maxReadBytes: input.maxProposalReadBytes ?? 2 * 1024 * 1024 })
  const investigationKey = input.investigationKey ?? randomUUID()
  const investigationId = `inv-${createHash('sha256').update(JSON.stringify([scope.worktreeScope, scope.sessionId, investigationKey, basisId])).digest('hex').slice(0, 32)}`
  const stateFilePath = path.join(evidenceDir, 'investigations', `${createHash('sha256').update(investigationId).digest('hex')}.json`)
  const requiredChecks = [recipe.check, ...(runtime ? ['cargo-test', ...requiredTests] : [])]
  const learning = await prepareRustLearning({ learning: input.learning, evidenceDir, recipe, manifest,
    worktreeScope: scope.worktreeScope, editablePaths, baselineDiagnostics, requiredChecks, signal })
  const proposals = new Map<string, VerifiedPatchProposal>()
  const handles = new Map<string, { publication: CandidatePublication; result: VerificationResult;
    decision: CandidateClaimDecision; executedTests?: readonly string[] }>()
  const tests = (r: typeof recipe, checkedInputDigest: string, inputRoot: string) => runQualifiedCargoTests({
    recipe: r, checkedInputDigest, inputRoot, scratchRoot, requiredTests, timeoutMs: remaining(), maxOutputBytes, signal })
  const describeFailure = (notice: string, refused = false): VerificationResult => ({ ...baseline,
    resultId: `unknown-${randomUUID()}`, outcome: refused ? 'refused' : 'unavailable', parserComplete: false,
    claimKind: 'observation', payload: { kind: 'diagnostics', items: [], truncated: false }, notice })
  const investigationWallClockMs = input.wallClockMs ?? 60_000
  const snapshot = await runBoundedInvestigation({ stateFilePath, investigationId, resumeExistingState: true, signal,
    basis: { taskId: investigationId, projectRoot, basisId, manifestHash: basisId, requiredChecks,
      protectedOraclePaths: protectedPaths, authorizedPaths: editablePaths,
      baselineFailureSignature: baselineDiagnostics.find(d => d.severity === 'error')?.code,
      objective: { primary: 'pass-required-checks', surfaceTies: true }, assumptions: [recipe.toolchainVersion, 'offline locked Cargo'] },
    budgets: { maxRounds, maxCandidates, maxDelegations: input.maxDelegations ?? maxRounds, wallClockMs: investigationWallClockMs,
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.maxCostUsd !== undefined ? { maxCostUsd: input.maxCostUsd } : {}),
      maxProcesses: 1 + maxCandidates * (repeats + Number(runtime)), repeatConfirmations: repeats },
    observeCurrentBasisId() {
      try { assertPreparedCargoClosure(recipe, scratchRoot); return basisId } catch { return '' }
    },
    // The invocation above is the sole baseline launch. Never replay a historical result by plan ID.
    reproduceBaseline: async () => baseline,
    async proposeRound(context, roundSignal) {
      let active = true
      const allowed = (toolName: string, estimatedReadBytes: number, requestedPaths?: string[]) => active && !roundSignal.aborted &&
        proposalGuard.admitToolCall({ toolName, estimatedReadBytes, requestedPaths }).allowed
      let raw: readonly unknown[]
      try {
        raw = await generateProposals({ basisId, projectRoot, editablePaths, protectedPaths, proposalGuard, proposalInterceptor,
          round: context.round, signal: roundSignal, baselineResultId: baseline.resultId,
          baselineDiagnostics: structuredClone(baselineDiagnostics.slice(0, 64)),
          newDiagnostics: context.newDiagnosticsFromLastRound.slice(0, 64),
          failedPredicates: context.failureGroups.map(g => g.predicate).slice(-32), planning: learning?.packet,
          readFile(name) {
            const file = manifest.files.find(f => f.relativePath === name)
            if (!file || !allowed('read_files', file.bytes.length, [name])) return undefined
            return Object.freeze({ text: file.bytes.toString('utf8'), sha256: file.sha256 })
          },
          readVerificationResult(id) {
            if (id !== baseline.resultId || !allowed('read_verification_result', Buffer.byteLength(JSON.stringify(baselineDiagnostics)))) return undefined
            return structuredClone(baselineDiagnostics)
          },
        })
      } finally { active = false }
      if (!Array.isArray(raw) || raw.length > 64) throw new Error('Proposal batch exceeds limit.')
      const hypotheses: HypothesisProposal[] = []
      for (const [index, value] of raw.entries()) {
        const checked = verifyAndMaterializePatchProposal({ proposal: value, manifest, expectedBasisId: basisId,
          authorizedPaths: editablePaths, protectedPaths, scratchRoot })
        if (!checked.ok) { rejectedProposals.push({ index, code: checked.code, reason: checked.reason }); continue }
        const verified = checked.verified
        const id = verified.proposalId
        if (proposals.has(id) || !/^[a-zA-Z0-9_.-]{1,128}$/.test(id) || !verified.diagnosticIds.length ||
            !verified.diagnosticIds.every(code => [...baselineDiagnostics, ...context.newDiagnosticsFromLastRound].some(d => d.code === code))) {
          rejectedProposals.push({ index, code: 'VALIDATION_FAILED', reason: 'Invalid or duplicate identity or unrelated diagnostic.' }); continue
        }
        proposals.set(id, verified)
        hypotheses.push({ hypothesisId: id, strategySource: 'compiler-constraint', rationale: verified.hypothesis,
          diagnosticIds: verified.diagnosticIds, proposal: structuredClone(value) as PatchProposal,
          parentHypothesisIds: context.priorAttempts.filter(a => a.newDiagnostics.length).map(a => a.hypothesisId),
          predictedObservation: `Resolve ${verified.diagnosticIds.join(', ')} and pass ${requiredChecks.join(', ')}.` })
      }
      return hypotheses
    },
    async runCheapCheck({ hypothesis }) {
      const id = hypothesis.hypothesisId
      const run = await check(service, recipe, `rust-candidate-${randomUUID()}`, id, proposals.get(id)!.patches)
      if (!run.ok) return { result: describeFailure(run.reason, run.refused) }
      const result = run.observations[id]
      const winner = run.ranking.winner
      if (!result) return { result: describeFailure(run.ranking.rejected[0]?.reason ?? 'Missing compiler result.') }
      if (result.outcome === 'pass') {
        const decision = run.claimDecisions[result.resultId]
        if (!decision || winner?.resultId !== result.resultId || !run.publication) return { result: describeFailure('Missing canonical claim or publication authority.') }
        handles.set(id, { publication: run.publication, result, decision })
      }
      return { result, storageBytesDelta: Buffer.byteLength(JSON.stringify(result)) }
    },
    runExpensiveCheck: runtime ? async ({ hypothesis }) => {
      const id = hypothesis.hypothesisId
      const handle = handles.get(id)!
      const stage = fs.mkdtempSync(path.join(scratchRoot, 'slice-cand-test-'))
      let cleanup = true
      try {
        for (const file of manifest.files) {
          const dest = path.join(stage, file.relativePath)
          fs.mkdirSync(path.dirname(dest), { recursive: true })
          const patch = proposals.get(id)!.patches.find(p => p.relativePath === file.relativePath)
          fs.writeFileSync(dest, patch?.content ?? file.bytes)
        }
        const suite = await tests(recipe, handle.decision.checkedInputDigest, stage)
        cleanup = suite.cleanupConfirmed
        if (!cleanup || (!suite.ok && !suite.confirmedFailure)) return { result: describeFailure(suite.reason ?? 'Incomplete execution.', suite.refused) }
        if (suite.ok && handle.executedTests && JSON.stringify([...handle.executedTests].sort()) !== JSON.stringify([...suite.executedPassed].sort())) {
          return { result: describeFailure('Runtime case set changed between confirmations.') }
        }
        if (suite.ok) handle.executedTests = suite.executedPassed
        const passedCases = suite.executedPassed.length, failedCases = suite.executedFailed.length, skippedCases = suite.executedIgnored.length
        const result: VerificationResult = { ...handle.result, resultId: `suite-${randomUUID()}`, planId: 'cargo-test',
          outcome: suite.ok ? 'pass' : 'fail', notice: suite.reason, evidenceRefs: [],
          // Never carry the compiler's coverage into the runtime observation.
          coverage: undefined,
          payload: { kind: 'executed-cases', requiredCases: Math.max(1, requiredTests.length), passedCases, failedCases, skippedCases,
            executedCases: passedCases + failedCases + skippedCases, caseIds: [...new Set([...suite.executedPassed, ...suite.executedFailed])] } }
        return { result, storageBytesDelta: Buffer.byteLength(JSON.stringify(result)) }
      } finally { if (cleanup) fs.rmSync(stage, { recursive: true, force: true }) }
    } : undefined,
  })
  const selected = snapshot.attempts.find(a => a.attemptId === snapshot.selection.winnerAttemptId)
  const handle = selected && handles.get(selected.hypothesisId)
  let reason = snapshot.attempts.findLast(a => a.expensiveResult?.notice)?.expensiveResult?.notice ?? snapshot.selection.reason
  let status: QualifiedRustVerticalSliceOutcome['status'] = 'no-passing-candidate'
  let publication: CandidatePublicationOutcome | undefined
  let live: RustVerticalSliceLiveReviewInput | undefined
  let review: RustVerticalSliceLiveReviewOutcome | undefined
  let liveManifestHash: string | undefined
  let liveRecipe: typeof recipe | undefined
  const approval = handle && !signal.aborted ? await handle.publication.requestApproval().catch(() => ({
    status: 'unavailable' as const, reason: 'Operator approval unavailable.',
  })) : undefined
  if (approval && approval.status !== 'approved') {
    status = approval.status === 'refused' ? 'approval-rejected' : 'publication-refused'
    reason = approval.reason
  }
  // Preserve a nonterminal reservation after interruption or exhausted per-invocation
  // budget. A later identical host request can resume it, rerun the baseline, and
  // spend only the remaining investigation budget.
  if (snapshot.stopReason === 'budget-exhausted' || snapshot.stopReason === 'cancelled') {
    return { status: 'no-passing-candidate', reason: reason ?? snapshot.selection.reason,
      claimBoundary: 'compile-only', baselineManifestHash: basisId, baselineDiagnostics, rejectedProposals,
      verifiedProposalCount: snapshot.usage.candidatesEvaluated, deduplicatedProposalCount: snapshot.attempts.filter(a => a.status === 'deduplicated').length,
      winningCandidateId: undefined, winningResultId: undefined, publication: undefined, investigation: snapshot,
      roundsExecuted: snapshot.usage.rounds, proposalGuardStats: proposalGuard.stats(), stateFilePath }
  }
  const investigation = await finalizeInvestigationOutcome({ snapshot, stateFilePath,
    userApproved: approval?.status === 'approved',
    approvalUnavailable: !!handle && (!approval || (approval.status !== 'approved' && approval.status !== 'refused')),
    async applySelected() {
      if (!handle || approval?.status !== 'approved' || signal.aborted) return { ok: false, reason: 'Publication unavailable.' }
      publication = await handle.publication.apply(approval.reference)
      if (publication.status === 'published') return { ok: true }
      status = 'publication-refused'; reason = publication.reason
      return { ok: false, reason }
    },
    async runLiveValidation() {
      const blocked = (message: string) => { status = 'live-check-failed'; reason = message; return { ok: false, reason } }
      if (!handle || publication?.status !== 'published') return blocked('Missing confirmed publication.')
      const fresh = await prepare()
      if (!fresh.ok) return blocked(fresh.reason)
      liveRecipe = fresh.recipe
      const reader = createService(fresh, false)
      const run = await check(reader, fresh.recipe, 'rust-vertical-slice-live-check', 'live-post-apply')
      if (!run.ok) return blocked(run.reason)
      liveManifestHash = run.manifestHash
      const liveResultId = run.ranking.winner?.resultId
      if (!liveResultId) return blocked('Missing live compiler claim.')
      const liveDecision = run.claimDecisions[liveResultId]
      const stored = reader.readVerificationResult({ ...scope, resultId: liveResultId })
      if (!stored.ok || !liveDecision || liveDecision.checkedInputDigest !== handle.decision.checkedInputDigest) return blocked('Live compiler inputs differ from the selected candidate.')
      const suite = runtime ? await tests(fresh.recipe, liveDecision.checkedInputDigest, projectRoot) : undefined
      if (suite && (!suite.ok || !suite.cleanupConfirmed || JSON.stringify([...suite.executedPassed].sort()) !== JSON.stringify([...(handle.executedTests ?? [])].sort()))) {
        return blocked(suite.reason ?? 'Live and scratch runtime suites differ.')
      }
      live = { projectRoot, publishedPaths: publication.files?.map(f => f.path) ?? [publication.path!], transactionId: publication.transactionId,
        liveResultId, liveResult: stored.record.result, liveDecision, claimBoundary: suite ? 'compile-and-test' : 'compile-only', liveExecutedTests: suite?.executedPassed }
      return { ok: true }
    },
    async runIndependentReview() {
      try {
        review = await reviewLiveResult(structuredClone(live!))
        assertPreparedCargoClosure(liveRecipe!, scratchRoot)
        signal.throwIfAborted()
      } catch { status = 'live-check-failed'; reason = 'Live snapshot or independent review could not be confirmed.'; return { approved: false, reason } }
      if (review?.verdict !== 'LOOKS_GOOD') { status = 'review-blocked'; reason = review?.reason ?? 'Missing review.'; return { approved: false, reason } }
      return { approved: true }
    },
  })
  const success = investigation.terminalEvent?.status === 'succeeded'
  learning?.settle(investigation, live, proposals)
  return { status: success ? 'verified-and-reviewed' : status, reason: success ? undefined : reason,
    claimBoundary: live?.claimBoundary ?? 'compile-only', baselineManifestHash: basisId, baselineDiagnostics, rejectedProposals,
    verifiedProposalCount: snapshot.usage.candidatesEvaluated, deduplicatedProposalCount: snapshot.attempts.filter(a => a.status === 'deduplicated').length,
    winningCandidateId: selected?.hypothesisId, winningResultId: handle?.result.resultId, winningDecision: handle?.decision,
    publication, liveManifestHash, liveResultId: live?.liveResultId, liveDecision: live?.liveDecision, review,
    candidateExecutedTests: handle?.executedTests, liveExecutedTests: live?.liveExecutedTests, roundsExecuted: snapshot.usage.rounds,
    proposalGuardStats: proposalGuard.stats(), investigation, stateFilePath }
}
