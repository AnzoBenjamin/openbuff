import type { SpecialistReviewerAgent } from '@codebuff/common/agents/specialist-risk-router'

export type Base2ActiveWorkPhase =
  | 'idle'
  | 'awaiting_validation'
  | 'repair_loop'
  | 'awaiting_review'
  | 'blocked'
  | 'final_response_allowed'

export type Base2WorkflowTodo = {
  content: string
  status: string
  completed: boolean
}

export type Base2WorkflowTodoProgress = {
  todos: Base2WorkflowTodo[]
  completedCount: number
  totalCount: number
  nextWorkflowAction: string
}

export type Base2RepairAttempt = {
  /** Repair handoff/session identity, retained across fresh reviewer spawns. */
  sessionId: string
  /** Reviewer family whose findings this attempt addressed. */
  reviewer: string
  agentType: 'repair-editor' | 'test-writer'
  /** Reviewer-specific repair round when the owning loop maintains one. */
  round?: number
  /** Agent-receipt status, or `missing` when no receipt could be extracted. */
  status: string
  /** Addressed IDs relevant to this reviewer family; bounded, with the total retained. */
  findingIds: string[]
  findingCount: number
  /** Runtime-confirmed mutation paths, never merely editor-claimed paths. */
  changedFiles: string[]
  changedFileCount: number
  /** Requested checks are claims for the next reviewer, not executed evidence. */
  requestedValidation: string[]
  requestedValidationCount: number
  recordedAt: string
  /** True when any retained list or string was compacted. */
  truncated?: boolean
}

export type Base2ReviewReceipt = {
  gateId: string
  reviewer: string
  /** Joined native byte coverage, rechecked before committing this receipt. */
  readEvidence?: 'native-v1'
  verdict: 'LOOKS_GOOD' | 'NON_BLOCKING'
  snapshotFingerprint: string
  reviewedFiles: string[]
  reviewedFileCount?: number
  /**
   * PR-T5 (D23) Slice 1 — per-file content bindings for the reviewed files.
   * One entry per reviewed file whose `readGateFileContentMarker` is a
   * creditable content marker (`sha256:<hex>:<length>` for a present file,
   * `missing` for a stable deletion); files whose marker is not creditable
   * (`unreadable:*`, ...) are skipped entirely rather than storing error
   * strings. `hash` is the full content marker captured at receipt time, so a
   * downstream consumer (e.g. the memory-drift-guard review receipt) can
   * verify the exact reviewed bytes. ADDITIVE and optional: legacy receipts
   * without this field stay valid, and `fitReceiptToStorageBound` bounds the
   * list (slices to 4 entries on compaction, clean-drops it at the extreme
   * bound) so a wide review cannot break the serialized-size invariant.
   */
  reviewedFileHashes?: Array<{ path: string; hash: string }>
  coverage?: 'covered' | 'missing' | 'n/a'
  dimensions: Record<string, string>
  findings: Array<{
    id: string
    text: string
    severity?: string
    dimension?: string
    evidence: string[]
    evidenceCount?: number
    evidenceTruncated?: boolean
    correction?: string
    correctionTruncated?: boolean
  }>
  findingCount?: number
  /**
   * Non-blocking observations: recorded and displayed, never repair targets.
   * Stored verbatim; the `<gate-state>` emitter escapes `</` as `<\/` (a legal
   * JSON string escape) so advisory text containing the literal closing
   * delimiter cannot truncate that tag-delimited block for its readers.
   */
  advisories?: string[]
  advisoryCount?: number
  requirementCoverage: Array<{
    requirement: string
    status: string
    evidence: string[]
    evidenceCount?: number
    evidenceTruncated?: boolean
  }>
  requirementCoverageCount?: number
  receiptTruncated?: boolean
  recordedAt: string
}

/**
 * Gate-issued per-task validation receipt for one EXECUTE_PLAN plan task.
 *
 * This is the evidence `update_plan_status` verifies a `checkpoint.receiptIds`
 * entry against before a PLAN.md task may move to `done`. The runtime's
 * `validatePlanTransition` already refused a `done` transition without a passed
 * validation checkpoint carrying at least one receipt ID, but those IDs were
 * entirely model-supplied, so an invented string satisfied the rule. A receipt
 * here is minted ONLY by base2's own fresh validation/reviewer gate pass, which
 * is what ties task completion to real gate evidence.
 *
 * EVIDENCE KINDS. A plan task whose gate cycle produced no reviewable diff must
 * still be completable, and its receipt must not claim content evidence it does
 * not have, so `evidence` records exactly what the cycle covered:
 *   - `'reviewed-diff'`: the reviewable subset the reviewer attested; `files` is
 *     that subset.
 *   - `'unreviewed-scope'`: pending files existed but NONE of them were
 *     reviewable (docs-only / `.md` / `.agents/`), so the reviewer was skipped.
 *     `files` is the VALIDATED pending set and the receipt claims no content
 *     review. Without this kind the mint produced a receipt whose fingerprint
 *     was the hash of an EMPTY file list — a constant — while presenting as
 *     reviewed-diff evidence.
 *   - `'no-diff'`: the cycle had no pending files at all (work that is pure
 *     verification, or whose only output is a non-reviewable artifact). `files`
 *     is empty, so this fingerprint is a CONSTANT by construction.
 *   - `'committed-surface'`: an OPT-IN reviewer-family review of a fully
 *     committed CLEAN worktree, requested through a successful
 *     `update_plan_status` call carrying `requestCommittedSurfaceReview: true`
 *     while a task is claimed. `files` is a bounded, gate-derived set of the
 *     task's runtime-observed files (each reviewable, each with a verifiable
 *     64-hex sha256 content marker), and every routed reviewer-family
 *     specialist attested the set. Like `'reviewed-diff'` the fingerprint
 *     covers real file bytes, so the receipt survives turn-start content
 *     verification while the covered bytes stay identical.
 *
 * `files` is the gate-covered set this receipt attests — for
 * `'unreviewed-scope'` that is the validated pending set, not a reviewed subset.
 * The invariant that makes verification uniform across all four kinds is
 * `snapshotFingerprint === hashGateSnapshotDetails(buildGateSnapshotDetails(files, ''))`:
 * content only, with an EMPTY summary component. For `'reviewed-diff'` that is
 * exactly the reviewable-set fingerprint base2 computed for the review.
 *
 * Why `receiptId` is GATE-COMPUTED rather than reviewer-reported: it embeds the
 * prefix of the fingerprint base2 hashed itself, the same provenance rule that
 * makes `Base2ReviewReceipt.gateId` trustworthy. A reviewer-REPORTED
 * `snapshotFingerprint` is deliberately drift-tolerated by the attestation path,
 * so deriving the receipt from it would let a reviewer (or a model quoting one)
 * choose its own receipt ID and forge completion evidence. A non-attestable
 * fingerprint (a stable `unreadable:*` marker) is an error string rather than
 * content evidence and never mints a receipt, for any kind.
 *
 * LIFETIME. At most ONE receipt is live per `taskId`: a newly minted receipt
 * REPLACES the task's previous one instead of appending, so the printed ID is
 * unambiguous. Two complementary mechanisms retire a receipt that has stopped
 * being true, keeping the published ledger to receipts that hold right now:
 *   1. Content verification (`prunePlanTaskGateReceipts` in base2.ts, at turn
 *      start and immediately before the mint): recompute
 *      `hashGateSnapshotDetails(buildGateSnapshotDetails(files, ''))` and drop
 *      the receipt unless the recomputation is attestable AND equal to
 *      `snapshotFingerprint`. Structurally invalid entries are dropped too.
 *   2. Change supersession (`supersedePlanTaskGateReceiptsForChangedFiles` in
 *      base2.ts, called from `recordChangedFiles` and from the credited-file
 *      eviction ledger): drop every receipt whose `files` intersect the changed
 *      paths, plus EVERY receipt whose `evidence` is neither `'reviewed-diff'`
 *      nor `'committed-surface'` — those have no verifiable content identity (a
 *      `'no-diff'` fingerprint is a constant and can never fail verification,
 *      and an `'unreviewed-scope'` fingerprint covers a non-reviewable pending
 *      set), so only supersession can retire them. The two verifiable kinds
 *      hash real file bytes: a change to paths they do not cover leaves them
 *      true, and only an intersecting change retires them. Legacy receipts
 *      serialized before `evidence` existed are retired the same way (fail
 *      closed).
 *
 * BOUND ON THE GUARANTEE: the runtime handler reads the LIVE
 * `agentState.base2ActiveWork` during a step, so the ledger it sees is whatever
 * base2 wrote at the last gate pass. A model that edits files and marks the task
 * done inside the SAME step is therefore still outside supersession's reach.
 * The property is "this receipt was true as of the last gate pass", not an
 * airtight proof at the moment of the transition.
 *
 * PRODUCTION READERS (no field here is documented-but-unread):
 *   - base2.ts `prunePlanTaskGateReceipts` reads `receiptId`, `taskId`, `files`,
 *     and `snapshotFingerprint`;
 *   - base2.ts `supersedePlanTaskGateReceiptsForChangedFiles` reads `evidence`
 *     and `files`;
 * - base2.ts's gate-pass mint site reads `taskId` (one live receipt per task)
 *     and `receiptId` (an identical ID is the idempotent repeat pass and is left
 *     untouched rather than churning `recordedAt`); the opt-in committed-
 *     surface mint reuses the same one-live-receipt-per-task REPLACE semantics
 *     with `receiptId` derived by `committedSurfaceReceiptId`;
 *   - base2.ts's gate-pass `add_message` reads `taskId`, `receiptId`,
 *     `evidence`, and `files.length` for the printed evidence sentence;
 *   - base2.ts `buildPinnedActiveWorkMessage` reads `receiptId`, `taskId`, and
 *     `evidence` for the durable recovery line (pinned state survives context
 *     compaction, which is what makes a superseded ID recoverable);
 *   - the runtime `update_plan_status` handler's
 *     `readGateIssuedPlanTaskReceipts` reads `receiptId` and `taskId`, and
 *     `validatePlanTransition` matches them against `checkpoint.receiptIds` and
 *     lists the live IDs for the task when it rejects.
 * `validationSummary`, `reviewerVerdict`, and `recordedAt` are durable audit
 * fields surfaced through gate state itself; no decision branches on them.
 */
export type Base2PlanTaskGateReceipt = {
  /**
   * Gate-issued receipt id, derived from the fingerprint base2 computed itself:
   * `plan-gate:<taskId>:<fp16>` for `'reviewed-diff'`,
   * `plan-gate:<taskId>:unreviewed-scope:<fp16>`,
   * `plan-gate:<taskId>:no-diff:<fp16>`, or
   * `plan-gate:<taskId>:committed-surface:<fp16>`, where `<fp16>` is the first
   * 16 chars of `snapshotFingerprint`. The kind is part of the id for the
   * non-reviewed kinds so a receipt that claims no content review can never be
   * mistaken for one that does.
   */
  receiptId: string
  /** Stable PLAN.md task ID this gate cycle covered. */
  taskId: string
  /** What the gate cycle actually covered; see the docblock above. */
  evidence:
    | 'reviewed-diff'
    | 'unreviewed-scope'
    | 'no-diff'
    | 'committed-surface'
  /** Always `hashGateSnapshotDetails(buildGateSnapshotDetails(files, ''))`. */
  snapshotFingerprint: string
  /** The gate-covered set this receipt attests (empty for `'no-diff'`). */
  files: string[]
  validationSummary: string
  reviewerVerdict: string
  recordedAt: string
}

// Typed runtime-owned gate state. Field names are kept identical to the
// historical Base2ActiveWorkState shape so existing serialized
// base2ActiveWork objects keep round-tripping. The new
// gatePassedFingerprint is required for durable gate-pass reuse. States
// that lack a fingerprint (older serialized state, or any pass that did
// not capture working-tree content hashes) fail closed and rerun the
// validation/reviewer gate instead of reusing the stored pass.
export type Base2GateState = {
  pendingGateFiles: string[]
  gatePassedFiles: string[]
  gatePassedPendingFiles: string[]
  gatePassedReviewerVerdict: string
  gatePassedValidationSummary: string
  gatePassedFingerprint: string
  /**
   * Per-file content markers for every file currently credited into
   * gatePassedFiles. Maps a normalized project-relative file path to the
   * content marker (see readGateFileContentMarker) captured at the moment the
   * file was credited. Used by the generalized per-file eviction guard to
   * detect that a credited file drifted after crediting and reopen the gate
   * for exactly that file. Backward-compatible: older serialized state lacks
   * this field, so it is treated as `{}`; a credited file with no stored
   * marker is treated as drifted (fail closed). MUST stay a plain
   * JSON-serializable record (never a Map/Set).
   */
  gatePassedFileMarkers?: Record<string, string>
  gatePassedFileModes?: Record<string, import('@codebuff/common/util/gate-workspace').GateGitMode>
  lastReviewerGateSkipReason: string
  /**
   * Durable one-line mid-turn gate-progress note (e.g. "gate: validation
   * passed; reviewer code-reviewer running"). Written through the inline
   * setGateProgress helper in base2.ts, except on the gate-pass path, which
   * resets the field directly. Rendered by buildPinnedActiveWorkMessage as a
   * "Gate progress:" line in the pinned active-work message; when it is the
   * only change since the last emitted pinned block, base2.ts yields a
   * delta-only add_message carrying just that line instead of the full block.
   * Reset to '' when the gate passes so the next edit cycle starts fresh.
   * Backward-compatible: older serialized state lacks this field (treated as
   * unset).
   */
  gateProgressLine?: string
}

export type Base2ActiveWorkState = Base2GateState & {
  /** Worktree/requirements that gave the live per-file credit its authority. */
  gateWorkspaceBasis?: string
  /** Request-independent checkout and policy context for reusing a completed pass on delivery-only turns. */
  gateDeliveryContext?: string
  touchedFiles: string[]
  changedFiles: string[]
  currentPhase: Base2ActiveWorkPhase
  latestWorkSummary: string
  openReviewerBlockers: string[]
  openReviewerFindings?: Array<{
    id: string
    gateId: string
    text: string
    status: 'open' | 'resolved' | 'condoned'
    taskId?: string
    files: string[]
    snapshotFingerprint: string
    /** Reviewer family that produced this blocking finding. */
    reviewer?: 'code-reviewer' | 'security-reviewer' | SpecialistReviewerAgent
    // Repair-payload carrier: the reviewer's structured finding fields so
    // repair handoffs carry the actual finding payload, not just id/text.
    severity?: string
    dimension?: string
    evidence?: string[]
    correction?: string
    createdAt: string
  }>
  /**
   * Finding texts that a repair-editor has already reported as addressed via
   * findingsAddressed, but a fresh reviewer re-returned with identical text.
   * These are 'condoned' — no longer re-elevated as blockers — so the
   * reviewer → repair → re-review loop converges instead of looping forever
   * on the same NON_BLOCKING architectural commentary. Reset when the gate
   * passes. Backward-compatible: older serialized state lacks this field
   * (treated as empty). Bounded to the most recent 200 entries at every write
   * site (like `reviewReceipts`) so durable state cannot grow without bound
   * across default-unlimited repair rounds. MUST stay a plain
   * JSON-serializable array.
   */
  condonedFindingTexts?: string[]
  /**
   * T1.5: condone keys of the form `<verdictClass>::text:<strippedText>` and
   * `<verdictClass>::id:<reviewerSuppliedId>`, where verdictClass is
   * `NON_BLOCKING`, `BLOCKING`, or `*` for a text that carries no verdict
   * prefix (legacy serialized state only — every reviewer path now stores the
   * prefixed blocker string). Matching is per class with ONE-DIRECTIONAL
   * de-escalation: a `*` entry condones only another `*` finding, a `BLOCKING`
   * entry ALSO condones a `NON_BLOCKING` re-raise of the same identity (a
   * de-escalated re-raise carries no new information, so the reviewer → repair
   * → re-review loop still converges instead of spawning a repair round whose
   * already-applied repair trips the no-progress guard), and a `NON_BLOCKING`
   * entry NEVER condones a `BLOCKING` re-raise. `condonedFindingTexts` alone
   * strips the prefix before comparing, so a nit condoned as NON_BLOCKING was
   * silently swallowed when a later review re-raised the SAME text as BLOCKING;
   * an escalation is new information and must reopen the gate. Reset when the
   * gate passes. Backward-compatible: older serialized state lacks this field,
   * and the legacy text path is consulted only while this list is empty (fail
   * closed). Bounded to the most recent 200 entries at every write site (like
   * `reviewReceipts`). MUST stay a plain JSON-serializable array.
   */
  condonedFindingKeys?: string[]
  /**
   * Reviewer family that must re-attest after a runtime-attested repair changes
   * the workspace and validation passes. Missing legacy provenance fails closed
   * into the code-reviewer path rather than permitting finalization.
   */
  requiredReviewerRevalidation?:
    | 'code-reviewer'
    | 'security-reviewer'
    | SpecialistReviewerAgent
  validationEvidence?: Array<{
    /** Run that actually executed these checks, distinct from later reuse. */
    runId?: string
    gateId: string
    files: string[]
    snapshotFingerprint: string
    summary: string
    assurance: 'full' | 'reduced' | 'none'
    recordedAt: string
    /**
     * Phase 4: per-file content markers (readGateFileContentMarker) captured
     * at the hook pass, keyed by covered file path. Enables receipt reuse:
     * when the NEWEST entry has full assurance, covers exactly the current
     * gate-scope file set, and every marker still matches the live bytes, the
     * hook run is skipped and this entry is kept verbatim (summary and
     * assurance included). Legacy entries without this field, any marker
     * mismatch or absence, an `unreadable:*` marker, and any
     * REDUCED_ASSURANCE / reduced / none entry are NEVER reusable (fail
     * closed). MUST stay a plain JSON-serializable record (never a Map/Set).
     * Backward-compatible: older serialized entries lack this field.
     */
    fileMarkers?: Record<string, string>
  }>
  lastValidationSummary: string
  /**
   * Bounded source citations retained when validation repair made no correlated
   * mutation. Historical navigation only: these never authorize reads/writes,
   * clear a finding, certify freshness or replace a new hook result.
   */
  unresolvedValidationFindings?: Array<{
    id: string
    file: string
    line?: number
    column?: number
    hook: string
    code?: string | null
    message: string
    sourceVersion?: string
    snapshotFingerprint: string
    repairReceiptId?: string
    disposition: 'no-confirmed-mutation' | 'uncorrelated-mutation'
  }>
  nextRequiredAction: string
  lastPinnedStateMessage: string
  workflowTodoProgress?: Base2WorkflowTodoProgress
  /**
   * Number of automated repair-editor rounds that have run for the current
   * batch of pending gate files. Reset to 0 whenever the gate passes or a
   * fresh set of edits is recorded. Telemetry/counter only by default:
   * repair loops are progress-gated and unlimited unless an optional cap is
   * set (option maxRepairRounds / env OPENBUFF_MAX_REPAIR_ROUNDS, max 20).
   * Backward-compatible: older serialized state without this field is
   * treated as 0.
   */
  repairRoundCount?: number
  /**
   * Durable token of the active repair session. Set when the repair loop
   * begins (first round) and cleared only when the gate passes. While a
   * session is active, recordChangedFiles does NOT reset repairRoundCount,
   * preventing reset-on-edit circumvention where a spurious non-repair edit
   * to a failing file would silently reset the repair budget. Backward-
   * compatible: older serialized state lacks this field (treated as no
   * active session).
   */
  repairSessionId?: string
  /**
   * Bounded, reviewer-family-scoped repair handoffs for fresh re-reviews.
   * These records preserve what a repair claimed, which paths the runtime
   * confirmed it changed, and which validation it requested. They are
   * navigational context only: they never clear findings or mint gate credit.
   * Reset when the gate passes. Older serialized state lacks this field and
   * is treated as an empty history.
   */
  repairAttempts?: Base2RepairAttempt[]
  /**
   * Legacy flag from the removed post-budget escalation editor path. Kept for
   * serialized-state compatibility; the default unlimited repair loop no
   * longer sets or depends on this. Backward-compatible.
   */
  repairEscalationDone?: boolean
  /**
   * Legacy alias for securityReviewGateDone retained for serialized-state
   * compatibility. The automated security gate is post-edit.
   */
  preEditSecurityReviewDone?: boolean
  /**
   * True after the automated post-edit security-reviewer gate has
   * fired for the current pending gate file set. Reset to false whenever the
   * pending gate file set changes (detected via auxGatesLastPendingFiles vs
   * gateFileSetsEqual). Backward-compatible: older serialized state lacks
   * this field (treated as false).
   */
  securityReviewGateDone?: boolean
  /** Number of consecutive final-reviewer crashes for the pending file set. */
  reviewerCrashCount?: number
  /** Number of automatic reviewer retries caused by protocol/attestation errors. */
  reviewerProtocolRetryCount?: number
  /**
   * Dedicated durable latch for the reviewer-protocol retry policy
   * (reliability: specialist-exit-overwrites-reviewer-protocol-guard-token).
   * `lastReviewerGateSkipReason` is PUBLISHED telemetry — specialist
   * no-progress / repair-cycle / no-verdict-budget / terminal / rate-limited
   * exits assign it unconditionally so the published block always matches its
   * own details — which makes it unsafe as a policy guard: a specialist exit
   * on the pass after a protocol-blocked turn would overwrite the armed
   * 'reviewer-protocol-attestation-failed' token and silently disarm the
   * protocol guards. This latch is armed ONLY at the twice-attestation-failure
   * site, cleared exactly wherever reviewerProtocolRetryCount resets, and
   * read by reviewerProtocolBlocked / skipReviewerForReviewableScope / the
   * reviewer-spawn gate. Backward-compatible: pre-split serialized state
   * lacks the field; rehydration derives it one-time from the token (`??=`),
   * so an in-flight protocol-blocked turn keeps its guard armed. On a later
   * turn the gate checks for bypass authorization before resetting the latch
   * and retry budget for a fresh bounded reviewer attempt.
   */
  reviewerProtocolAttestationFailed?: boolean
  /**
   * Number of reviewer-finding repair rounds for the current snapshot family.
   * Telemetry/counter only by default (unlimited / progress-gated). Optional
   * hard cap via maxReviewerRepairRounds / OPENBUFF_MAX_REVIEWER_REPAIR_ROUNDS
   * (max 20). NON_BLOCKING findings also burn rounds under LOOKS_GOOD-only
   * finalization.
   */
  reviewerRepairRoundCount?: number
  /** Number of consecutive schema-valid agent runs that produced no verdict. */
  reviewerNoVerdictCount?: number
  /**
   * Wave 3 (A8) STATE-BASED convergence for the no-verdict reviewer loop: maps
   * a `${agentType}\n${snapshotFingerprint}` key to the diagnostic `code` of the
   * LAST rejection recorded for that (family, snapshot) pair. When a fresh
   * rejection for the same pair carries the SAME code, the reviewer is not
   * re-spawned at all — the gate transitions straight to the existing
   * bypass-offer flow (ensureReviewerBypassChallenge + nextRequiredAction), the
   * same shape as the exhausted-retry path. This is deliberately STATE-based,
   * never budget-based: MAX_REVIEWER_NO_VERDICT_RETRIES /
   * MAX_SPECIALIST_NO_VERDICT_RETRIES stay exactly as configured (unlimited /
   * Infinity by default) and no budget constant is read or changed here. The
   * fingerprint component means a fresh edit re-arms a full retry cycle (the
   * pair changed), while an identical rejection over unchanged bytes converges
   * without another spawn. BOUNDED at every write site
   * (`boundNoVerdictDiagnosticCodes`, most recent 128 keys) so this durable
   * record cannot grow without bound across a long session: the convergence key
   * embeds the snapshot fingerprint, so every fresh edit of the reviewed bytes
   * mints NEW keys rather than replacing old ones. Pruning is order-preserving
   * and drops the OLDEST entries, so the pair recorded by the pass that just
   * rejected is retained for the next convergence comparison. MUST stay a plain
   * JSON-serializable record (never a Map/Set). Backward-compatible: older
   * serialized state lacks this field (defaulted to `{}` during hydration).
   */
  noVerdictDiagnosticCodes?: Record<string, string>
  /**
   * Wave 3 (A8) windowed review credit for changes whose pending reviewable set
   * exceeds the 40-file wave cap. Maps a `waveKey(fingerprint, waveIndex,
   * waveFiles)` string to the completion record for that wave. Per-FILE credit
   * still lives ONLY in the path-keyed marker ledgers
   * (specialistReviewFileMarkers / securityReviewFileMarkers /
   * reviewedFileHashes) — this map records WHICH waves finished so finalization
   * can require every planned wave present with live markers, surviving the
   * bounded `reviewReceipts` eviction. BOUNDED at every write site
   * (`boundWaveCompletions`, most recent 256 keys) so the durable record cannot
   * grow without bound: the wave key embeds the snapshot fingerprint, so every
   * fresh edit of a wide change mints NEW keys rather than replacing old ones.
   * Pruning is order-preserving and drops the OLDEST entries, so the current
   * snapshot's waves (written last, during the pass that just completed) are
   * retained. MUST stay a plain JSON-serializable record (never a Map/Set).
   * Backward-compatible: older serialized state lacks this field (defaulted to
   * `{}` during hydration).
   */
  waveCompletions?: Record<
    string,
    {
      fingerprint: string
      waveIndex: number
      files: string[]
      /**
       * Union of every file any pass has credited toward this wave under the
       * CURRENT fingerprint. Credit accumulates per wave across passes so a
       * cross-specialist wave can complete. Optional for backward-compat with
       * older serialized state; hydrated to `[]` when absent.
       */
      creditedFiles?: string[]
      /**
       * Per-file LIVE content marker recorded at the moment each file in
       * `creditedFiles` was credited, keyed by path. DRIFT-INVALIDATION: a file
       * edited and later reverted to its original bytes yields the SAME content
       * marker, so a presence-only `creditedFiles` set would honor stale credit.
       * The finalization check re-reads each file's live marker and re-opens the
       * wave when it no longer equals the recorded one. Optional for
       * backward-compat with older serialized state; treated as `{}` when absent.
       */
      creditedFileMarkers?: Record<string, string>
      /**
       * Set only once the wave is FULLY covered (`creditedFiles` ⊇ `files`).
       * A partially-credited entry keeps this undefined so the finalization
       * check still reports the wave missing (fail closed).
       */
      completedAt?: string
      /**
       * Wall-clock stamp refreshed on EVERY write of this wave entry, including
       * a re-write of an existing key. Object insertion order does NOT move an
       * existing key to the end when it is re-written, so `boundWaveCompletions`
       * ranks fingerprints by their bucket's NEWEST `lastTouchedAt` (falling
       * back to first-seen position for legacy entries that lack it) instead of
       * by first-seen order — otherwise a stale fingerprint's waves re-touched
       * by a later pass kept their early position and could be evicted even
       * though they were the most recently touched, defeating the
       * revert-invalidation promise for a reverted >40-file change. Optional
       * for backward-compat with older serialized state.
       */
      lastTouchedAt?: string
    }
  >
  /**
   * Wave-universe per-file credit ledger, keyed by specialist agentType then by
   * normalized REVIEWABLE file path. This is the ONLY source the post-spawn
   * wave finalization check reads for its live-marker requirement, and it is
   * populated exclusively by `recordWaveCompletionsForFiles` over the SAME
   * (reviewable) universe the activation threshold and the planner use — NOT
   * the raw R4-widened `specialistReviewFileMarkers` set, which also carries
   * NON-reviewable manifest/lockfile/CI paths. Keying completion on the widened
   * set could desynchronize credit accounting (a manifest path credited into
   * markers but excluded from the wave universe). Absent in older serialized
   * state → `{}`, which fails closed (no wave credit validated) exactly like an
   * empty wave ledger. MUST stay a plain JSON-serializable record of plain
   * records (never a Map/Set). Backward-compatible: older serialized state
   * lacks this field (treated as no wave credit).
   */
  specialistWaveCreditMarkers?: Record<string, Record<string, string>>
  /** One-use, snapshot-bound reviewer bypass challenge. */
  reviewerBypassChallenge?: {
    id: string
    fingerprint: string
    issuedAfterMessageIndex: number
    consumed: boolean
  }
  /** Durable reason when the user explicitly authorizes a reviewer bypass. */
  reviewerGateBypassReason?: string
  /** Durable audit record for an explicitly authorized gate bypass. */
  reviewerGateBypassRecord?: {
    reason: string
    authorizedAt: string
    pendingFiles: string[]
    fingerprint: string
    validationSummary: string
  }
  /** Assurance level from configured validation evidence. */
  validationAssurance?: 'full' | 'reduced' | 'none'
  /** Snapshot whose validation failed for infrastructure/policy reasons rather than source diagnostics. */
  validationInfrastructureBypassFingerprint?: string
  /**
   * M3 (R1b) — true after the automated post-edit test-writer gate has fired
   * for the current pending gate file set. Reset on pending-file-set change.
   * Backward-compatible.
   */
  testWriterGateDone?: boolean
  /** Exact cases introduced by the reviewer repair flow. A new turn must
   * verify them again before using them as gate evidence. */
  reviewerCoverageChecks?: Array<{
    packageRoot: string
    files: string[]
    cases: import('@codebuff/common/util/gate-workspace').GateSelectedTestCase[]
  }>
  /**
   * M3 (R1c) — true after the automated post-edit doc-writer gate has fired
   * for the current pending gate file set. Reset on pending-file-set change.
   * Backward-compatible.
   */
  docWriterGateDone?: boolean
  /** Explicit deliverables retained across turns until the edit gate settles. */
  auxWriterRequests?: { tests?: string; docs?: string }
  auxWriterRequestFingerprints?: Partial<Record<'tests' | 'docs', string>>
  /** Writer obligations outlive a failed auxiliary batch. Only a complete,
   * current byte basis can skip an already-fulfilled group on continuation. */
  auxWriterGroupProgress?: Partial<Record<'tests' | 'docs', {
    version: 1
    requestKey: string
    groups: Record<string, {
      status: 'pending' | 'failed' | 'complete'
      sourcePaths: string[]
      proof?: { files: string[]; fingerprint: string }
      testEvidence?: Extract<import('@codebuff/common/util/gate-workspace').GateSelectedTestsResult, { status: 'passed' }>
    }>
  }>>
  /** Bounded checkpoint of one joined specialist cohort. Triage is routing only.
   * A cached result was checked (including native reads when managed) before
   * storage; it is not validation or final gate credit and still needs live
   * scope checks on continuation. */
  specialistContinuation?: {
    version: 1
    workspace: string
    requirements: string
    snapshot: string
    routing?: {
      reviewableFiles: string[]
      result: import('@codebuff/common/agents/review-impact').ReviewImpact
    }
    results: Record<string, {
      fingerprint: string
      output: unknown
      /** A clean source verdict may cross cohort changes only with these complete native inputs. */
      dependencyMarkers?: Readonly<Record<string, string>>
    }>
  }
  /** Reviewer-family specialist gates completed for the current pending set. */
  specialistReviewGatesDone?: string[]
  specialistRuntimeEvidence?: Array<{
    id: string
    reviewer: string
    snapshot: string
    workspaceSnapshot: string
    /** Durable requirement identity; a changed snapshot invalidates only the measurement. */
    taskBasis?: string
    criterion?: string
    files: string[]
    description: string
    run?: {
      receiptId: string
      command: string
      stdout: string
      stderr: string
      fullLogPath?: string
    }
    attemptedReviewReceiptId?: string
  }>
  /**
   * Every reviewer family that still owes a fresh re-attestation. Superset of
   * requiredReviewerRevalidation, which is retained as the first entry for
   * serialized-state compatibility. Missing/legacy state is rehydrated from
   * openReviewerFindings, so an owed reviewer can never be silently dropped.
   * MUST stay a plain array (never a Set) so the state round-trips as JSON.
   */
  owedReviewerRevalidations?: Array<
    'code-reviewer' | 'security-reviewer' | SpecialistReviewerAgent
  >
  /**
   * Content fingerprint of the reviewable pending subset at the moment each
   * specialist in specialistReviewGatesDone was credited. A credited
   * specialist with no stored fingerprint (legacy state) or a mismatched
   * fingerprint is treated as uncredited (fail closed), so a path-scoped
   * legacy receipt can never attest bytes it did not review. MUST stay a plain
   * JSON-serializable record (never a Map).
   */
  specialistReviewGateFingerprints?: Record<string, string>
  /**
   * Same snapshot binding for the security aux gate credit. Missing or
   * mismatched (including a non-attestable sentinel) reopens the security
   * gate rather than reusing unearned credit.
   */
  securityReviewGateFingerprint?: string
  /**
   * Phase 4 per-file specialist credit: maps each credited specialist agent
   * type to a record of normalized reviewable file path → content marker
   * (readGateFileContentMarker) captured when that file's specialist credit
   * was stored. When a map exists for a specialist it is AUTHORITATIVE over
   * specialistReviewGateFingerprints: the specialist stays fresh only while
   * every currently aux-relevant reviewable file carries a stored marker
   * equal to its current content marker. A missing entry, a mismatch, or an
   * unreadable file (`unreadable:*`) reopens that specialist's gate for a
   * SCOPED re-review of exactly the drifted files instead of the whole set,
   * and previously stored markers for the other files survive the pass. When
   * the map is ABSENT for a specialist (legacy serialized state, including
   * fixtures that seed only the scalar fingerprint), the gate falls back to
   * the scalar specialistReviewGateFingerprints comparison and a not-fresh
   * specialist re-reviews the full aux-relevant set (today's behavior). A
   * state with neither record re-reviews (fail closed). Bounded: the
   * per-specialist entry (and the scalar entry) are deleted wherever
   * specialist credit is evicted. MUST stay a plain JSON-serializable
   * record of plain records (never a Map/Set). Backward-compatible: older
   * serialized state lacks this field (treated as no per-file credit).
   */
  specialistReviewFileMarkers?: Record<string, Record<string, string>>
  /**
   * Phase 4 per-file security credit: maps each security-sensitive reviewable
   * file to the content marker (readGateFileContentMarker) captured when its
   * security credit was stored. When the map is PRESENT it is authoritative
   * over securityReviewGateFingerprint: the security gate stays fresh only
   * while every currently security-sensitive reviewable file carries a
   * stored marker equal to its current content marker, so a scoped re-review
   * of exactly the drifted files is spawned instead of the whole set (the
   * stored scalar is still updated for legacy readers). When the map is
   * ABSENT, the EXACT legacy scalar semantics apply
   * (`undefined || === securitySnapshotFingerprint`), so seeded/legacy state
   * that stores only the scalar keeps round-tripping unchanged. Fail closed
   * on missing entries, mismatches, and `unreadable:*` markers. Deleted
   * wherever the scalar security credit is cleared. MUST stay a plain
   * JSON-serializable record (never a Map/Set). Backward-compatible: older
   * serialized state lacks this field.
   */
  securityReviewFileMarkers?: Record<string, string>
  /**
   * Repair rounds for the specialist -> repair -> re-review loop. Telemetry
   * only by default (unlimited / progress-gated via no-progress and incomplete
   * receipt exits). Optional hard cap via maxSpecialistRepairRounds /
   * OPENBUFF_MAX_SPECIALIST_REPAIR_ROUNDS (max 20). Absent legacy state is
   * treated as 0.
   */
  specialistRepairRoundCount?: number
  /**
   * Per-specialist consecutive no-verdict runs. Bounded by
   * MAX_SPECIALIST_NO_VERDICT_RETRIES when explicitly configured (default
   * unlimited: retry without crediting until a verdict or a crash detector
   * interrupts the gate). While under a configured cap the specialist is
   * NOT credited (fail closed) and re-runs, and once over the cap it is
   * credited with reduced assurance so the gate cannot spin forever. MUST stay
   * a plain JSON-serializable record.
   */
  specialistNoVerdictCounts?: Record<string, number>
  /** Compact source-backed receipts from successful reviewer passes. */
  reviewReceipts?: Base2ReviewReceipt[]
  /**
   * Stable PLAN.md task ID currently claimed by the model, extracted from
   * successful `update_plan_status` tool calls in message history (the
   * `currentTask` pointer, else the last `updates` entry moved to
   * `in_progress`). Normalized to its leading stable-ID token, so
   * `"P2-T3 Implement the thing"` is stored as `"P2-T3"` — the same form
   * `validatePlanTransition` matches a `currentTask` pointer against a task id.
   * Cleared when a successful call empties `currentTask` or moves the claimed
   * task to `done`/`cancelled`. "Successful" includes the handler's POINTER-only
   * messages (`Current task -> "<task>".` / `Current task pointer cleared.`),
   * which carry none of the shared success verbs and are opted in explicitly at
   * the extraction site. Execution-tracking state, NOT gate credit,
   * which is why it lives here and not on `Base2GateState`.
   * Backward-compatible: older serialized state lacks it (treated as no claim).
   */
  activePlanTaskId?: string
  /**
   * Opt-in committed-surface review request (see `Base2PlanTaskGateReceipt`'s
   * `'committed-surface'` evidence kind). Extracted from a SUCCESSFUL
   * `update_plan_status` tool call whose raw input carried
   * `requestCommittedSurfaceReview: true` and claimed a task. `pending` is the
   * live request the main loop consumes on its FIRST attempt whatever the
   * outcome (minted, or rejected with a durable reason), so a stale request can
   * never auto-mint on a later clean turn the model did not intend;
   * `consumed` / `rejected` are terminal audit records. Execution-tracking
   * state, NOT gate credit — like `activePlanTaskId`, it lives here and not on
   * `Base2GateState`. Backward-compatible: older serialized state lacks it
   * (treated as no request).
   */
  committedSurfaceReviewRequest?:
    | { taskId: string; requestedAt: string; status: 'pending' }
    | { taskId: string; status: 'consumed' }
    | { taskId: string; status: 'rejected'; reason: string }
  /**
   * Replay watermark for `committedSurfaceReviewRequest`: the message-history
   * length recorded when the gate branch consumed the pending request.
   * Extraction ignores a requesting `update_plan_status` call whose history
   * index is below this watermark, so re-walking the full history at turn
   * start / post-STEP can never resurrect an already-resolved request as
   * pending. A watermark GREATER THAN the CURRENT history length is impossible
   * (it was recorded as a past length; context compaction shrank the history)
   * and is ignored rather than trusted, so post-compaction requests are never
   * wrongly blocked; a watermark EQUAL to the current length is the normal
   * post-resolution state (nothing new appended yet) and yields an empty walk.
   * Backward-compatible: older serialized state lacks it
   * (treated as no watermark).
   */
  committedSurfaceReviewResolvedFromMessageIndex?: number
  /**
   * Gate-issued per-task validation receipts (see `Base2PlanTaskGateReceipt`),
   * written only on base2's FRESH validation/reviewer gate-pass path while a
   * plan task is claimed. MUST stay a plain JSON-serializable array (never a
   * Map/Set) and is bounded to the most recent 24 entries at every write site,
   * the same convention as `reviewReceipts`, so durable state cannot grow
   * without bound across a long plan run. base2's hydration ENFORCES that
   * shape: a present-but-non-array value (corrupt or hand-edited serialized
   * state) is normalized to an EMPTY array instead of being left intact, so
   * every reader fails closed instead of throwing a TypeError mid-turn while
   * the key stays PRESENT and gate-issued verification stays active (see
   * below).
   *
   * This is a ledger of receipts that are TRUE RIGHT NOW, not an append-only
   * history: at most one receipt is live per task (a new mint replaces that
   * task's previous one over the remaining entries), content verification drops
   * any receipt whose covered bytes no longer hash to its `snapshotFingerprint`,
   * and change supersession drops receipts a recorded change invalidated. Both
   * mechanisms PRUNE the array; neither ever deletes the key, because presence
   * is what keeps verification active (see below).
   *
   * Its PRESENCE is the signal that gate-issued verification is active: the
   * `update_plan_status` handler forwards this array to
   * `validatePlanTransition`, which then requires the checkpoint to cite a
   * gate-issued receipt ID for the task being completed. A PRESENT array —
   * including an EMPTY one — rejects (the gate is active but has issued no
   * evidence yet). When the key is ABSENT the handler falls back to the
   * pre-existing "any non-empty receiptIds" rule, which is what keeps non-base2
   * agents and a base2 run with the validation gate disabled
   * (`hasNoValidation` / plan-only, where no receipt could ever be minted) able
   * to complete plan tasks. base2 therefore initializes this key only when the
   * gate actually runs, and DELETES an inherited key on a gate-disabled turn:
   * the invariant is "present ⇔ the gate is active for THIS run", not "present ⇔
   * the gate ran at some point in this session". Without that deletion a session
   * that published the key under EXECUTE_PLAN/base2 and later resumed through a
   * gate-disabled variant would restore verification with no way to mint
   * evidence, making every new plan task impossible to move to `done`. Dropping
   * the stale ledger is safe: the next fresh gate pass re-mints a receipt for
   * whatever task is claimed then.
   */
  planTaskGateReceipts?: Base2PlanTaskGateReceipt[]
  /**
   * M3 (R1d) — snapshot of the pendingGateFiles used to detect that the
   * pending gate file set has changed, so the three aux-gate done-flags above
   * can be reset via gateFileSetsEqual. Backward-compatible: older serialized
   * state lacks this field (treated as empty).
   */
  auxGatesLastPendingFiles?: string[]
  /**
   * Pin/lag UX: count of task-related dirty reviewable files in the latest
   * dirty snapshot (gate-passed and unreviewed). Optional for round-trip.
   */
  dirtyReviewableCount?: number
  /**
   * Pin/lag UX: task-related dirty reviewable files not yet in gatePassedFiles.
   * When non-empty the gate must not present as clean PASSED.
   */
  unreviewedDirtyReviewableFiles?: string[]
  /**
   * Pin/lag UX: task-related dirty non-reviewable paths (docs/session/jsonl).
   * Surfaced as excluded from the gate, not as validated or blocking commit.
   */
  nonReviewableDirtyTaskFiles?: string[]
}
