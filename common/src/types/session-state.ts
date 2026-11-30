import { z } from 'zod/v4'

import { MAX_AGENT_STEPS_DEFAULT } from '../constants/agents'
import { rawReadBasisV1Schema } from '../util/raw-read-basis'
import type { RawReadBasisV1 } from '../util/raw-read-basis'

import type { Message } from './messages/codebuff-message'
import type {
  ContextArchiveSnapshot,
  ContextArchiveBody,
  ContextArchiveRetentionReceipt,
} from './context-archive'
import type { ContextConsolidation } from './context-consolidation'
import type { ProjectFileContext } from '../util/file'
import type { TaskMemoryV1 } from './task-memory'
import type { OrchestrationLedgerV1 } from './orchestration-ledger'
import type { DiscoveryCoverageV1 } from './discovery-coverage'
import type { AgentReceipt } from './agent-handoff'
import type { ActionOutcome, Base2GateVerification, RunOutcome, TaskAcceptance } from './run-outcome'
import type { PlanExecutionClaim, PlanExecutionProof } from './plan-execution-proof'
import type { WorkspaceStateV1 } from './workspace-state'
import { createInitialWorkspaceState } from './workspace-state'
import type {
  MemoryAuthorityMode,
  MemoryEventId,
  MemoryReuseReceiptV1,
  MemorySessionId,
  MemoryTurnContextV2,
  ProjectId,
  QueryCategoryCounts,
  QueryDegradationSummary,
  QueryId,
  TaskId,
  TaskStatus,
} from './memory-v2'
import type { MemoryPlaybook } from './memory-playbook'
import type { RequestAdmissionReference } from './request-admission'

export const toolCallSchema = z.object({
  toolName: z.string(),
  toolCallId: z.string(),
  input: z.record(z.string(), z.any()),
})
export type ToolCall = z.infer<typeof toolCallSchema>

export const subgoalSchema = z.object({
  objective: z.string().optional(),
  status: z
    .enum(['NOT_STARTED', 'IN_PROGRESS', 'COMPLETE', 'ABORTED'])
    .optional(),
  plan: z.string().optional(),
  logs: z.string().array(),
})
export type Subgoal = z.infer<typeof subgoalSchema>

export type EditRereadReason =
  | 'preflight_failed'
  | 'stale_snapshot'
  | 'stale_capability'
  | 'application_rejected'
  | 'application_unconfirmed'
  | 'application_threw'
  | 'context_compacted'

export type EditRereadRequirement = {
  reason: EditRereadReason
  sourceTool?: string
}

/**
 * Whole-file post-edit anchor: hashes, raw basis and bounds are durable; cap.v4 is reminted only
 * when the stored issuer matches the current project+run or the stored token
 * still authenticates for that scope. Optional projectId/runId stamp the minting
 * issuer so process restart can remint without a live HMAC (legacy anchors
 * without these fields still parse).
 */
export type ConfirmedPostEditAnchor = {
  startLine: number
  endLine: number
  contentHash: string
  readCapability: string
  /** Original authenticated exact-byte authority; missing on legacy anchors. */
  rawBasis?: RawReadBasisV1
  /** Issuing project identity; optional for legacy session parse. */
  projectId?: string
  /** Issuing run identity; optional for legacy session parse. */
  runId?: string
}

/** Canonical sha256 content-hash shape minted by read_files (M2-T3). */
const SHA256_CONTENT_HASH_PATTERN = /^sha256:[a-f0-9]{64}$/i

/**
 * Runtime validation shape for {@link ConfirmedPostEditAnchor} (M2-T3): used
 * by the restore-boundary sanitizer below so a JSON.parse-and-cast cannot
 * smuggle a forged anchor into `confirmedPostEditAnchorsByPath`. The hash and
 * capability patterns mirror what read_files mints (canonical sha256 content
 * hash, cap.v3-prefixed capability token).
 */
export const confirmedPostEditAnchorSchema = z
  .object({
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    contentHash: z.string().regex(SHA256_CONTENT_HASH_PATTERN),
    readCapability: z
      .string()
      .min(1)
      .max(4096)
      .regex(/^cap\.v[34]\./),
    rawBasis: rawReadBasisV1Schema.optional(),
    projectId: z.string().optional(),
    runId: z.string().optional(),
  })
  .strict()
  .refine((anchor) => anchor.endLine >= anchor.startLine, {
    message: 'endLine must be >= startLine',
  })

/**
 * Untrusted field view used only inside the sanitizer: restored sessions
 * arrive via JSON.parse-and-cast, so the static map types on
 * {@link AgentState} are unverified claims that must be re-validated.
 */
type AgentStateSecurityMapsView = {
  readAuthorizationsByPath?: unknown
  readAuthorizationHashesByPath?: unknown
  rawReadAuthorizationHashesByPath?: unknown
  confirmedPostEditAnchorsByPath?: unknown
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Keep entries whose key is a non-empty string and whose value passes
 * `isValidValue`; drop every other entry. Returns undefined when the whole
 * map is not a plain object (forged/corrupt shape).
 */
function sanitizeSecurityMapEntries<V>(
  map: unknown,
  isValidValue: (value: unknown) => value is V,
): Record<string, V> | undefined {
  if (!isPlainObject(map)) return undefined
  const sanitized: Record<string, V> = {}
  for (const [key, value] of Object.entries(map)) {
    if (key.length === 0 || !isValidValue(value)) continue
    sanitized[key] = value
  }
  return sanitized
}

/**
 * Restore-boundary sanitizer for the persisted AgentState security maps
 * (M2-T3).
 *
 * WHY: persisted AgentState is restored via JSON.parse-and-cast (see
 * `applyOverridesToSessionState` in sdk/src/run-state.ts), so a forged or
 * corrupt session could plant sticky read-before-edit authority
 * (`readAuthorizationsByPath`), authoritative whole-file content hashes
 * (`readAuthorizationHashesByPath`), or remintable cap.v3 anchors
 * (`confirmedPostEditAnchorsByPath`) for files that were never read in this
 * run. Shape-validate and strip at the restore boundary; staleness
 * re-verification and token authentication remain use-time concerns handled
 * by the existing revocation/auth code.
 *
 * Pure: never mutates the input — returns a shallow-cloned state whose three
 * maps are sanitized independently. A non-object map is dropped (undefined);
 * entries with empty-string keys or values failing the per-map check are
 * dropped individually.
 */
export function sanitizeAgentStateSecurityMaps<
  T extends Pick<
    AgentState,
    | 'readAuthorizationsByPath'
    | 'readAuthorizationHashesByPath'
    | 'rawReadAuthorizationHashesByPath'
    | 'confirmedPostEditAnchorsByPath'
  >,
>(state: T): T {
  const maps: AgentStateSecurityMapsView = state
  return {
    ...state,
    readAuthorizationsByPath: sanitizeSecurityMapEntries(
      maps.readAuthorizationsByPath,
      (value): value is true => value === true,
    ),
    readAuthorizationHashesByPath: sanitizeSecurityMapEntries(
      maps.readAuthorizationHashesByPath,
      (value): value is string =>
        typeof value === 'string' && SHA256_CONTENT_HASH_PATTERN.test(value),
    ),
    rawReadAuthorizationHashesByPath: sanitizeSecurityMapEntries(
      maps.rawReadAuthorizationHashesByPath,
      (value): value is string =>
        typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value),
    ),
    confirmedPostEditAnchorsByPath: sanitizeSecurityMapEntries(
      maps.confirmedPostEditAnchorsByPath,
      (value): value is ConfirmedPostEditAnchor =>
        confirmedPostEditAnchorSchema.safeParse(value).success,
    ),
  }
}

/**
 * One recorded injected-block measurement in the per-turn context budget.
 * Canonical declaration: `packages/agent-runtime/src/util/context-budget.ts`
 * imports and re-exports these types from here (common must not import from
 * agent-runtime), so the shapes are aligned at compile time.
 *
 * The category union remains a type alias because its primitive string values
 * are part of the existing consumer contract; unlike object declarations, a
 * string-literal union cannot be represented by an interface without making
 * those existing values unassignable.
 */
export type BudgetCategory =
  | 'systemPrompt'
  | 'fileTree'
  | 'knowledge'
  | 'systemInfo'
  | 'gitChanges'
  | 'proactiveRetrieval'
  | 'gitObservation'
  | 'patterns'
  | 'languageProfile'
  | 'tools'
  | 'conversation'
  | 'other'

export interface BudgetLine {
  category: BudgetCategory
  label: string
  tokens: number
  cacheable: boolean
}

/**
 * Plain-JSON per-turn context-budget ledger stored on {@link AgentState}.
 * Canonical declaration; re-exported by
 * `packages/agent-runtime/src/util/context-budget.ts` (see the note on
 * {@link BudgetLine}).
 *
 * This remains an interface for declaration-merging compatibility with
 * existing consumers. The export path and field contract are unchanged, so
 * no deprecation or consumer migration is required.
 */
export interface ContextBudgetLedger {
  lines: BudgetLine[]
  totalTokens: number
  byCategory: Record<string, number>
  windowTokens: number
  /**
   * Set when the conversation was compacted after this ledger was recorded.
   * The breakdown still describes the last full prompt-build turn:
   * compaction only shrinks messageHistory (which the ledger never
   * records), so the system-prompt composition it measures is unchanged and
   * stays byte-accurate. The CLI's /context command surfaces a staleness
   * note when this flag is set.
   */
  compactedAtTurn?: boolean
}

export type MemoryAuthorityReasonCode =
  | 'invalid-authority'
  | 'json-v1-selected'
  | 'shadow-v2-selected'
  | 'migration-checksum-mismatch'
  | 'migration-rejected'
  | 'migration-failed'
  | 'lifecycle-append-rejected'
  | 'lifecycle-append-failed'
  | 'query-rejected'
  | 'query-failed'
  | 'query-threw'
  | 'query-invalid-result'
  /** Shared decision S4: repository/storage could not be reached this turn. */
  | 'backend-unavailable'

export type MemoryV1ImportWarningCode =
  | 'goal-excluded'
  | 'observation-cap-reached'
  | 'legacy-evidence-unverified'
  | 'stale-evidence-omitted'
  | 'unsafe-path-omitted'
  | 'empty-field-omitted'
  | 'text-truncated'

export type MemoryV1ImportState =
  | { status: 'not-required' | 'no-record' }
  | {
      status: 'imported' | 'no-op'
      revision: number
      checksum: string
      identity: string
      importedObservations: number
      omittedFields: number
      warningCodes: MemoryV1ImportWarningCode[]
    }
  | {
      status: 'failed'
      revision?: number
      checksum?: string
      reason: Extract<
        MemoryAuthorityReasonCode,
        | 'migration-checksum-mismatch'
        | 'migration-rejected'
        | 'migration-failed'
      >
    }

export interface MemoryParityCountsV2 {
  v1: {
    requirements: number
    decisions: number
    filesInspected: number
    editsMade: number
    validationResults: number
    reviewReceipts: number
    blockers: number
    nextActions: number
    historicalSummary: number
    evidenceFresh: number
    evidenceStale: number
  }
  v2: {
    matched: number
    verified: number
    reusable: number
    reread: number
    historical: number
    importedCoverage: number
  }
}

export interface MemoryParityStateV2 {
  revision: number
  checksum: string
  classification: 'match' | 'v1-ahead' | 'v2-ahead' | 'diverged' | 'unavailable'
  reasonCodes: Array<
    | 'coverage-equivalent'
    | 'v1-counts-greater'
    | 'v2-counts-greater'
    | 'mixed-count-difference'
    | 'import-unavailable'
  >
  counts: MemoryParityCountsV2
}

/** Plain-JSON authority and parity state for the current trusted turn. */
export interface MemoryAuthorityStateV2 {
  schemaVersion: 1
  userInputId: string
  requested: MemoryAuthorityMode
  active: MemoryAuthorityMode
  fallbackOccurred: boolean
  reason?: MemoryAuthorityReasonCode
  v1CompatibilityShadowAvailable: boolean
  v1Import: MemoryV1ImportState
  parity?: MemoryParityStateV2
}

/** Plain-JSON Memory V2 correlation state persisted with checkpoints. */
export interface MemoryRuntimeStateV2 {
  schemaVersion: 2
  projectId: ProjectId
  sessionId: MemorySessionId
  sessionStartedAt: string
  lastEventId?: MemoryEventId
  activeTask: {
    taskId: TaskId
    status: TaskStatus
  }
  turn: {
    userInputId: string
    queryId: QueryId
    startedAt: string
    /** 'finishing' = terminal decision parked; terminal batch not yet committed. */
    status: 'active' | 'finishing' | 'completed' | 'failed' | 'cancelled'
  }
  /**
   * Terminal decision whose lifecycle batch has not been confirmed appended
   * yet (reliability:terminal-state-precedes-terminal-append). Set when the
   * turn enters 'finishing' and cleared once the terminal batch commits (or is
   * confirmed idempotent on replay), so a later finishTurn can replay the same
   * deterministic batch after a storage failure. Optional, so existing
   * serialized states keep parsing unchanged.
   */
  pendingTerminal?: {
    status: 'completed' | 'failed' | 'cancelled'
    endedAt: string
    /** Exact bounded query terminal decision used to rebuild the parked batch. */
    query:
      | {
          outcome: 'completed'
          counts: QueryCategoryCounts
          degradation: QueryDegradationSummary
        }
      | {
          outcome: 'failed'
          error: string
          retryable: boolean
        }
  }
}

export type AgentState = {
  /** Runtime terminal reason for this run; never inferred from task output. */
  runOutcome?: RunOutcome
  /** A named task oracle may accept a recovered task or reject a completed run. */
  taskAcceptance?: TaskAcceptance
  /** Run-scoped Base2 validation and independent-review evidence. */
  base2GateVerification?: Base2GateVerification
  /** Runtime-only authority minted under the adopted session's mutation lock. */
  planExecutionClaim?: PlanExecutionClaim
  planExecutionProof?: PlanExecutionProof
  /** Earlier failed/refused attempts survive subsequent recovery. */
  actionOutcomes?: ActionOutcome[]
  /**
   * @deprecated agentId is replaced by runId
   */
  agentId: string
  agentType: AgentTemplateType | null
  agentContext: Record<string, Subgoal>
  ancestorRunIds: string[]
  runId?: string
  subagents: AgentState[]
  childRunIds: string[]
  messageHistory: Message[]
  stepsRemaining: number
  /** Message from the most recent rejected set_output call, cleared once output is successfully set. Used to make the missing-structured-output retry name the real failure. */
  lastSetOutputError?: string
  creditsUsed: number
  directCreditsUsed: number
  /**
   * Cumulative count of input tokens served from the provider's prompt cache
   * (cache hits) across all steps in this run. Accumulated from per-call usage
   * metadata via the onCacheDebugUsageReceived callback (made unconditional
   * for runtime aggregation, not just CACHE_DEBUG_FULL_LOGGING). Used together
   * with cacheTotalInputTokens to compute a live cache-hit rate.
   */
  cacheInputTokens: number
  /**
   * Cumulative input-token count across all steps in this turn, including
   * cached input tokens. This is the denominator for the cache-hit rate
   * (cacheInputTokens / cacheTotalInputTokens). The separate per-step count
   * passed to token-budget enforcement retains its existing provider-reported
   * input-token semantics.
   */
  cacheTotalInputTokens: number
  /**
   * Whether every provider request contributing to this turn's cache ratio
   * reported valid input and cached-input counts. Optional for legacy states;
   * only `true` permits the CLI to display a cache-hit rate.
   */
  cacheUsageComplete?: boolean
  /**
   * Legacy per-agent cost cap in US cents. A root template maps this to the
   * durable strict-capped request authority when no newer policy is selected;
   * this field remains a secondary post-step stop signal for compatibility.
   * Undefined = no legacy cap.
   */
  maxCostCents?: number
  /**
   * Optional per-turn input token cap. Lazy-initialized from the agent
   * template's maxTokensPerTurn on the first step, then enforced after each
   * step's token accumulation: if the step's total input tokens exceed this
   * cap, the turn ends. Undefined = no cap.
   */
  maxTokensPerTurn?: number
  /** Root-only durable admission reference; checkpoints carry no ledger bytes. */
  requestAdmission?: RequestAdmissionReference
  output?: Record<string, any>
  parentId?: string
  systemPrompt: string
  /** Template identity for the cached system prompt; absent on legacy states. */
  systemPromptTemplateIdentity?: string
  toolDefinitions: Record<
    string,
    { description: string | undefined; inputSchema: {} }
  >
  /**
   * The accurate token count from the Anthropic API.
   * This is updated on every agent step via the /api/v1/token-count endpoint.
   */
  contextTokenCount: number
  /**
   * Context window resolved from the active provider/model configuration.
   * The SDK reports this after routing so semantic compaction can scale with
   * 500k/1M models instead of assuming the legacy 200k-class window.
   */
  contextWindowTokens?: number
  /**
   * Finalized per-turn context-budget ledger recorded while assembling the
   * system prompt (M1-T3). Updated only on turns that rebuild the system
   * prompt; turns that reuse the session-cached prompt keep the prior
   * ledger, whose blocks still describe the byte-identical cached prompt.
   * Read by the CLI's /context command. Optional and plain JSON, so
   * existing serialized states parse fine without it.
   */
  contextBudgetLedger?: ContextBudgetLedger
  /**
   * Cross-turn read authorization registry for the strict read-before-edit
   * gate. Each entry is a path that the agent has read (or successfully
   * written) at least once during this run, granting a sticky read auth
   * that lets subsequent edits on the same path proceed without a redundant
   * read_files round-trip. Survives across LLM turns because it lives on
   * agentState rather than on the per-turn fileProcessingState, which is
   * recreated on every processStream / runProgrammaticStep invocation.
   *
   * Entries are revoked when their paired content hash is stale or an edit
   * application fails. The registry is otherwise bounded by the distinct
   * paths touched during a run; no separate eviction policy is implemented.
   */
  readAuthorizationsByPath?: Record<string, true>
  /**
   * Content hash paired with each whole-file read authorization. The Boolean
   * registry above remains as the compatibility/presence map, but an entry is
   * authoritative only when this map contains the hash of the exact whole-file
   * content the agent read or most recently wrote successfully.
   */
  readAuthorizationHashesByPath?: Record<string, string>
  /** Exact whole-file byte hash granted only from verified raw basis or a confirmed write. */
  rawReadAuthorizationHashesByPath?: Record<string, string>
  /**
   * Durable confirmed whole-file post-edit anchors (hash + bounds + remintable
   * capabilities). Hydrated into per-turn FileProcessingState the same way sticky
   * hashes are; tokens are reminted only when the stored issuer matches the
   * current project+run or the stored token authenticates for that scope.
   * Cross-project/run restore drops anchors. Optional so old sessions parse
   * cleanly.
   */
  confirmedPostEditAnchorsByPath?: Record<string, ConfirmedPostEditAnchor>
  /** Why a path must be read again after a failed edit, persisted across turns. */
  editRereadRequirementsByPath?: Record<string, EditRereadRequirement>
  /**
   * Capped in-memory archive of pre-compaction transcripts (the recall leg of
   * the compaction fidelity pipeline). Written by the runtime when a semantic
   * pass or mechanical trim rewrites history; read only by `recall_context`
   * results, which are budgeted per call — the archive itself never enters
   * the model context. Optional so persisted sessions from before the field
   * existed parse cleanly; the runtime caps snapshot count and size (see
   * `packages/agent-runtime/src/util/context-archive.ts`).
   */
  compactionArchive?: Array<ContextArchiveSnapshot>
  /** Root runs that contributed admitted settled text to this conversation (bounded). */
  retainedTranscriptRuns?: string[]
  /** Runtime-owned positional watermark; no raw message copies are kept here. */
  retainedTranscriptCursor?: { runId: string; nextOrdinal: number }
  /** Versioned operator-authored task facts; independent of transcript recaps and V2 repository knowledge. */
  activeContextWork?: import('./context-planner').ActiveContextWork
  /** Bounded single-copy originals, referenced by snapshot provenance rather than prompt text. */
  contextArchiveBodies?: Record<string, ContextArchiveBody>
  /** Storage/memory cutoff disclosure; not a source/edit/execution capability. */
  contextArchiveRetention?: ContextArchiveRetentionReceipt
  /** Persisted originals may be inline fallback data or confirmed host-only references. */
  contextArchiveStorage?: 'inline' | 'references'
  /** Edited conversation branches must not hydrate later project-wide transcripts. */
  contextArchiveHydration?: 'project' | 'in-memory-only'
  /**
   * Capped list of background LLM consolidations of archived snapshots (the
   * canary-gated prototype leg of the compaction fidelity pipeline). Written
   * only by the runtime consolidator behind
   * `programmaticConfig.backgroundSnapshotConsolidation === true`; read by
   * `recall_context` results (budgeted per call). Optional so persisted
   * sessions from before the field existed parse cleanly; the runtime caps
   * count and summary size (see
   * `packages/agent-runtime/src/util/context-consolidation.ts`).
   */
  contextConsolidations?: ContextConsolidation[]
  /** Runtime-owned orchestrator state that must survive message compaction. */
  base2ActiveWork?: Record<string, unknown>
  /** Durable intents/terminal receipts for detached subagent work. */
  backgroundAgentJobs?: Array<{
    jobId: string
    agentType: string
    status: 'running' | 'completed' | 'error' | 'cancelled' | 'interrupted'
    startedAt: number
    completedAt?: number
    error?: string
    /** Original stream holding the durable settlement, when available. */
    parentRunId?: string
    settlementPersistence?: import('./background-settlement').BackgroundSettlementPersistence
    childRunId?: string
    receipt?: AgentReceipt
  }>
  /**
   * Typed operational memory compiled into each model request independently of chat summaries.
   *
   * @deprecated Memory V1 compatibility surface; use Memory V2. Removal will occur only after the documented compatibility window and migration audit.
   */
  taskMemory?: TaskMemoryV1
  /** Opt-in runtime-neutral Memory V2 lifecycle state. */
  memoryV2?: MemoryRuntimeStateV2
  /** Requested and effective memory authority for the current trusted turn. */
  memoryAuthority?: MemoryAuthorityStateV2
  /** Validated retrieval context for the current trusted turn only. */
  memoryV2Context?: MemoryTurnContextV2
  /** Active procedural playbooks for the turn: loaded by the coordinator, consumed by the runtime playbook gate. */
  playbookContext?: MemoryPlaybook[]
  /** Host-prepared actor-specific discovery and knowledge, independent of transcript inheritance. */
  repositoryContext?: import('./contracts/repository-intelligence').RepositoryContextPacket
  playbookApplicability?: import('../util/playbook-applicability').PlaybookApplicabilityContext
  /** Per-turn memory-cover reuse accumulator (S2 reuse receipt). Reset each turn. */
  memoryReuse?: MemoryReuseReceiptV1
  /** Snapshot of the completed turn's reuse receipt handed to the SDK coordinator for usage correlation; cleared by coordinator finishTurn. */
  memoryUsageTurn?: MemoryReuseReceiptV1
  /** Host/runtime compiler receipt: only complete records actually packed in model requests. */
  memoryV2EmittedObservationIds?: string[]
  /** Query identities actually packed by this actor; source compiler and coordinator may issue separate queries. */
  memoryV2EmittedQueryIds?: string[]
  /** Monotonic workspace state shared by reads, mutations, indexing, validation, and review. */
  workspaceState?: WorkspaceStateV1
  /** Per-run recovery budget; reset at loop entry, independent of model retries. */
  executionRecovery?: { staleRefusals: number }
  /**
   * Process-owned mutation paths for concurrent gate isolation; published by
   * runtime after confirmed mutations / terminal touchedPaths.
   */
  selfMutatedPaths?: string[]
  /**
   * Progressive tool-disclosure tiers beyond CORE that are currently unlocked
   * (published by base2's handleSteps under the progressive canary).
   *
   * Serialization / resume contract (do not change lightly):
   *   - When the live template has progressive disclosure **off**
   *     (`programmaticConfig.progressiveToolDisclosure === false`), this field
   *     is ignored even if non-empty. Stale unlocks from a prior canary-on run
   *     must not re-activate CORE+tiers filtering on resume/canary-off (that
   *     would permanently shrink a full-surface template). base2's
   *     publishUnlockedToolTiers also clears non-empty values when the canary
   *     is off so later checkpoints drop the stale list.
   *   - absent or `[]` → do **not** apply progressive filtering; the effective
   *     surface is the template's own `toolNames` (full mode-resolved surface
   *     for default-off agents; CORE-only static template for progressive
   *     base2 before any unlock). Empty is therefore equivalent to absent for
   *     checkpoint/resume consumers.
   *   - non-empty + progressive on/unspecified → runtime narrows/expands to
   *     CORE plus these tiers, still capped by the template's mode-resolved
   *     fullToolSurface when present.
   */
  unlockedToolTiers?: string[]
  /**
   * Transient, loop-owned advisory set by `loopAgentSteps` when consecutive
   * semantic compaction passes measurably failed to reclaim context space in
   * the current turn. While true, BOTH pruner spawn paths — the runtime-driven
   * pass and `spawn_agent_inline` — skip spawning the `context-pruner` instead
   * of paying for another pass that thrashes. Pruner identity is matched by
   * agent id, so a bare `context-pruner`, a publisher-qualified
   * (`acme/context-pruner`) and a version-pinned (`acme/context-pruner@1.2.3`)
   * declaration are all skipped alike.
   *
   * NEVER authoritative across turns: `loopAgentSteps` resets it to
   * `undefined` at loop entry, so a persisted or inherited `true` can never
   * disable semantic compaction for a later, recoverable run. Budgets are not
   * lowered and pinned state is not dropped by this advisory.
   */
  suppressSemanticCompaction?: boolean
  /** Ordered, resumable control-plane events that survive transcript compaction. */
  orchestrationLedger?: OrchestrationLedgerV1
  /** Spawn-bound writable path ownership used to prevent overlapping writers. */
  workspacePathLeases?: Array<{
    leaseId: string
    ownerAgentId: string
    taskId?: string
    paths: string[]
    status: 'active' | 'released' | 'interrupted'
    acquiredAt: number
    expiresAt: number
    releasedAt?: number
  }>
  /** Snapshot-bound discovery candidates and non-overlapping shard claims. */
  discoveryCoverage?: DiscoveryCoverageV1
  /** Declarative workflow state for deterministic orchestration subflows. */
  workflowStates?: Record<
    string,
    {
      schemaVersion: 1
      workflowId: string
      state: string
      revision: number
      updatedAt: number
      lastEvent?: string
    }
  >
}

export const AgentOutputSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('structuredOutput'),
    value: z.record(z.string(), z.any()).or(z.null()),
  }),
  z.object({
    type: z.literal('lastMessage'),
    value: z.array(z.any()), // Array of assistant and tool messages from the last turn, including tool results
  }),
  z.object({
    type: z.literal('allMessages'),
    value: z.array(z.any()),
  }),
  z.object({
    type: z.literal('error'),
    message: z.string(),
    statusCode: z.number().optional(),
    error: z.string().optional(),
    countryCode: z.string().optional(),
    countryBlockReason: z.string().optional(),
    ipPrivacySignals: z.array(z.string()).optional(),
  }),
])
export type AgentOutput = z.infer<typeof AgentOutputSchema>

export const AgentTemplateTypeList = [
  // Base agents
  'base',
  'base_free',
  'base_max',
  'base_experimental',
  'claude4_gemini_thinking',
  'superagent',
  'base_agent_builder',

  // Ask mode
  'ask',

  // Planning / Thinking
  'planner',
  'dry_run',
  'thinker',

  // Other agents
  'file_picker',
  'file_explorer',
  'researcher',
  'reviewer',
  'agent_builder',
  'test_writer',
  'security_reviewer',
  'debugger',
  'doc_writer',
  'git_committer',
  'architect',
  'product_reviewer',
  'integration_agent',
  'performance_specialist',
  'reliability_reviewer',
  'migration_reviewer',
  'accessibility_reviewer',
  'ux_visual_reviewer',
  'compatibility_reviewer',
  'dependency_reviewer',
  'dependency_manager',
  'incident_coordinator',
  'release_manager',
  'docs_architect',
  'evaluator',
  'example_programmatic',
] as const
type UnderscoreToDash<S extends string> = S extends `${infer L}_${infer R}`
  ? `${L}-${UnderscoreToDash<R>}` // recurse on the remainder
  : S
export const AgentTemplateTypes = Object.fromEntries(
  AgentTemplateTypeList.map((name) => [name, name.replaceAll('_', '-')]),
) as { [K in (typeof AgentTemplateTypeList)[number]]: UnderscoreToDash<K> }
const agentTemplateTypeSchema = z.enum(AgentTemplateTypeList)
// Allow dynamic agent types by extending the base enum with string
export type AgentTemplateType =
  | z.infer<typeof agentTemplateTypeSchema>
  | (string & {})

export type SessionState = {
  fileContext: ProjectFileContext
  mainAgentState: AgentState
  /** Opaque conversation-local affinity seed, never a credential or policy grant. */
  promptCacheSessionId?: string
  /** CLI/SDK host-selected plan association, scoped to the same workspace on continuation. */
  compactionPlan?: { workspace: string; session: string }
  /** Durable root-shared provider-request admission authority for interrupted resume. */
  requestAdmission?: RequestAdmissionReference
}

export function getInitialAgentState(): AgentState {
  return {
    agentId: 'main-agent',
    agentType: null,
    agentContext: {},
    ancestorRunIds: [],
    runId: undefined,
    subagents: [],
    childRunIds: [],
    messageHistory: [],
    stepsRemaining: MAX_AGENT_STEPS_DEFAULT,
    creditsUsed: 0,
    directCreditsUsed: 0,
    cacheInputTokens: 0,
    cacheTotalInputTokens: 0,
    cacheUsageComplete: true,
    requestAdmission: undefined,
    output: undefined,
    parentId: undefined,
    systemPrompt: '',
    toolDefinitions: {},
    contextTokenCount: 0,
    contextWindowTokens: undefined,
    readAuthorizationsByPath: {},
    readAuthorizationHashesByPath: {},
    rawReadAuthorizationHashesByPath: {},
    confirmedPostEditAnchorsByPath: {},
    editRereadRequirementsByPath: {},
    taskMemory: undefined,
    memoryV2: undefined,
    memoryAuthority: undefined,
    memoryV2Context: undefined,
    memoryReuse: undefined,
    memoryUsageTurn: undefined,
    workspaceState: createInitialWorkspaceState(),
    backgroundAgentJobs: [],
  }
}
export function getInitialSessionState(
  fileContext: ProjectFileContext,
): SessionState {
  return {
    mainAgentState: getInitialAgentState(),
    fileContext,
  }
}
