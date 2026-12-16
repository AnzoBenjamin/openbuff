import type { TrackEventFn } from './analytics'
import type { ConsumeCreditsWithFallbackFn } from './billing'
import type {
  HandleStepsLogChunkFn,
  RequestFilesFn,
  RequestMcpToolDataFn,
  RequestOptionalFileFn,
  RequestToolCallFn,
  SendActionFn,
  SendSubagentChunkFn,
  OnExecutionActionStart,
  ExecutionActor,
  ToolExecutionIdentity,
  ExecutionHostOperationOrigin,
} from './client'
import type {
  AddAgentStepFn,
  DatabaseAgentCache,
  FetchAgentFromDatabaseFn,
  FinishAgentRunFn,
  GetUserInfoFromApiKeyFn,
  StartAgentRunFn,
} from './database'
import type { ClientEnv, CiEnv } from './env'
import type {
  PromptAiSdkFn,
  PromptAiSdkStreamFn,
  PromptAiSdkStructuredFn,
} from './llm'
import type { Logger } from './logger'
import type { CodebuffFileSystem } from '../filesystem'
import type { MemoryAuthorityMode } from '../memory-v2'
import type {
  PlaybookGateOutcomeEvent,
  PlaybookShadowObservationEvent,
} from '../memory-playbook'
import type { PrintModeToolCall } from '../print-mode'
import type { ProcessSupervisionSetting, SupervisionUnavailableReason } from '../process-supervision'
import type { RunOutcome } from '../run-outcome'

/** Deterministic id generation (P2-T1). */
export interface IdGen {
  /** replaces crypto.randomUUID() */
  uuid(): string
  /** prefixed id, e.g. prefixedId('xml') -> 'xml-<uuid>' */
  prefixedId(prefix: string, separator?: string): string
}

/** Deterministic wall-clock (P2-T1). */
export interface Clock {
  /** replaces Date.now() for persisted state-timestamps */
  now(): number
}

/** One append-only run-journal event (P2-T2). JSON-serializable payload. */
export interface JournalEvent {
  eventType:
    | 'llm_request'
    | 'llm_response'
    | 'provider_route'
    | 'llm_replay_boundary'
    | 'tool_call'
    | 'tool_result'
    | 'programmatic_observation'
    | 'read_plan_basis'
    | 'spawn'
    | 'step_boundary'
    | 'error'
  stepNumber: number
  correlation?: string | null
  payload: unknown
}

/** Append-only journal writer (P2-T2). Mints `seq` monotonically per runId. */
export interface JournalWriter {
  append(runId: string, event: JournalEvent): void
  /** Optional acknowledgement for an effect boundary. Refuses closed or unavailable storage. */
  appendDurable?(runId: string, event: JournalEvent): void | Promise<void>
  /** Retain bounded programmatic observations, not permission to replay them. */
  readonly captureProgrammaticReplay?: true
  /**
   * P2-T2 slice 4 (optional): drain any hot-path-batched events so every
   * event appended so far is durably committed. Optional so existing
   * implementors that flush per append are unaffected (a per-append writer
   * flushes eagerly and flush() is a no-op).
   */
  flush?(): Promise<void>
  /**
   * P2-T2 slice 4 (optional): flush any batched events, then close the
   * underlying storage. Optional so existing implementors that close
   * synchronously are unaffected (a sync writer closes eagerly and close()
   * is a no-op).
   */
  close?(): Promise<void>
  /**
   * P2-T2 slice-4 hardening (optional): force-drain any hot-path-batched
   * events so everything appended so far is durably committed. The
   * tool-execution path probes for it structurally (`typeof
   * writer.forceFlush === 'function'`) and calls it BEFORE a side-effecting
   * tool executes, so a batching writer's deferred tool_call completion
   * marker cannot lag the side effect (a kill-9 in that window would replay
   * the tool — double execution). Optional so existing implementors are
   * never broken by an added member: a per-append writer flushes eagerly and
   * has nothing buffered, so its drain is a no-op.
   */
  forceFlush?(): Promise<void>
}

/**
 * A journaled event row as a reader surfaces it: the event plus its gap-free
 * per-run sequence number, and OPTIONALLY the wall-clock timestamp (epoch
 * milliseconds) its storage recorded for it (the built-in sqlite journal
 * persists `created_at`). Optional so existing implementors that carry no
 * timestamp are never broken by an added member; consumers must treat an
 * absent createdAt as unknown, never as a synthetic ordering label.
 */
export type JournalEventRow = JournalEvent & {
  seq: number
  createdAt?: number
}

/**
 * Journal reader used for crash classification and replay (P2-T2).
 *
 * Optional non-contract extension (P2-T7 dash): an implementor MAY also
 * expose `runIds(): string[]` enumerating the DISTINCT runIds present in
 * the journal, NEWEST FIRST — ordered by each run's FIRST event
 * (MIN(created_at)), descending. MIN (not MAX) is the dash contract, the
 * same one the built-in sqlite journal (agent-runtime RunJournal /
 * CreatedRunJournal) documents and implements: a later append to an OLD
 * run must not promote it above runs whose first events are newer.
 * Consumers that must list runs (the `openbuff dash` provider) probe for it
 * structurally (`typeof reader.runIds === 'function'`) and surface no runs
 * when it is absent; it is deliberately NOT a required interface member so
 * existing implementors are never broken by an added one.
 */
export interface JournalReader {
  lastEvent(runId: string): JournalEventRow | undefined
  events(runId: string): JournalEventRow[]
  /** tool_result payload for a toolCallId, if journaled (replay short-circuit). */
  toolResultFor(runId: string, toolCallId: string): unknown | undefined
  /**
   * Deterministic replay short-circuit key (P2-T2-DESIGN §5: replay requires
   * reproducible ids). Matches the Nth (zero-based `occurrence`) journaled
   * `tool_call` whose payload carries this `toolName` and a structurally-equal
   * `input`, in gap-free `seq` order, and returns that attempt's completing
   * `tool_result` payload (or undefined when the call is journaled but its
   * result is not — an in-flight attempt the caller must re-execute under live
   * control). A fresh `toolCallId` minted by `idGen.uuid()` is NOT
   * reproducible across a process restart, so the short-circuit keys on the
   * journaled payload (toolName + input) instead: the programmatic loop
   * re-derives the same toolName/input on resume, and the caller consumes
   * occurrences in order (0, 1, ...) so the same tool called twice with an
   * identical input in one run resolves deterministically to distinct results.
   */
  toolResultForInput(
    runId: string,
    toolName: string,
    input: unknown,
    occurrence: number,
  ): unknown | undefined
}

/**
 * P2-T8: the request the parent hands to the supervised-spawn seam when the
 * `processSupervision` flag is on. JSON-serializable by design — the default
 * seam (packages/agent-runtime supervision/supervised-spawn.ts) persists it
 * to a temp file the child entrypoint reads from argv.
 */
export type SupervisedSpawnRequest = {
  /** Descendants retain the host's policy even when the child has no launcher. */
  processSupervision?: 'prefer' | 'require'
  /** Host-owned detached work must not retry an attempt with unknown effects. */
  detached?: true
  /** Host-captured filesystem policy; survives the separate child process. */
  filesystemSandbox?: {
    policy: import('../../util/filesystem-sandbox').FilesystemSandboxPolicy
    projectRoot: string
    readableRoots: readonly string[]
  }
  /** Original parent B02 attempt, captured before supervised setup starts. */
  executionIdentity?: ToolExecutionIdentity
  executionHostOperation?: ExecutionHostOperationOrigin
  agentType: string
  prompt: string | undefined
  spawnParams: Record<string, unknown> | undefined
  /**
   * Optional wall-clock deadline for the supervised child. Omitted adds no
   * local duration; authenticated parent deadlines and cancellation still apply.
   */
  timeoutMs?: number
  /**
   * Serializable slice of the pre-allocated child AgentState. Must be
   * JSON-native: the default seam persists it via JSON.stringify and the
   * child rehydrates it with structural validation — a field that fails
   * validation (e.g. a Date timestamp coerced to an ISO string by the round
   * trip) is DROPPED child-side (the fresh initial-state default stands in)
   * instead of blindly cast to the live shape.
   */
  child?: {
    agentId: string
    /** Captured remaining inference-step budget; 0 remains exhausted across transport. */
    stepsRemaining?: number
    messageHistory?: unknown
    systemPrompt?: string
    taskMemory?: unknown
    workspaceState?: unknown
    /**
     * Active procedural playbooks for the child's own gate/band; rehydrated
     * and schema-validated child-side. Additive-optional so requests serialized
     * before this field existed stay valid. (OPENBUFF_PLAYBOOK_GATE is
     * deliberately not threaded through the supervised-child env allowlist,
     * so a supervised child resolves the default warn mode.)
     */
    playbookContext?: unknown
    contextTokenCount?: number
    /**
     * The parent-resolved BYOK context window for the child's agent route,
     * computed by runSupervisedSubagent via the parent's
     * resolveModelContextWindow dep. JSON-native (a number); optional so
     * requests serialized before this field existed stay valid.
     */
    contextWindowTokens?: number
  }
  fileContext?: unknown
  localAgentTemplates?: unknown
  userId?: string | undefined
  clientSessionId?: string
  userInputId?: string
  playbookGateMode?: 'off' | 'warn' | 'block'
  fingerprintId?: string
  ancestorRunIds?: string[]
  parentSystemPrompt?: string
  /**
   * P2-T8b: path of the parent-side RPC bridge's Unix socket INSIDE the spawn
   * sandbox (the 0700 mkdtemp dir). Present only when the parent seam started
   * a bridge server; the child then supplies the bridged callback deps over
   * newline-delimited JSON on that socket and runs the REAL agent loop. The
   * bridge has landed for the bridged dep set (promptAiSdkStream, promptAiSdk,
   * promptAiSdkStructured, sendAction, requestToolCall, requestFiles,
   * requestOptionalFile, requestMcpToolData, handleStepsLogChunk,
   * sendSubagentChunk, trackEvent, fetch, startAgentRun, finishAgentRun,
   * addAgentStep, fetchAgentFromDatabase, consumeCreditsWithFallback) — live
   * function values still never cross the temp-file transport itself; only
   * this serializable socket path does.
   *
   * Typed-dep-contract note (serialization repair): the wire is JSON, so
   * non-JSON-native param members cross as nonce-stamped wire markers
   * rehydrated parent-side — notably `addAgentStep`'s required
   * `startTime: Date`, which crosses as a `{ __openbuffBridge: 'date',
   * nonce, iso }` marker and is delivered to the parent's real dep as a
   * live `new Date(iso)` (never the `{}` a plain-object walk alone would
   * produce); see bridge-protocol.ts `createBridgeDateWireMarker`. Results
   * are validated ROUND-TRIP-SAFE fail-closed before crossing the wire:
   * `fetchAgentFromDatabase`'s AgentTemplate result is rejected with a
   * structured error naming any live `z.ZodSchema` / programmatic
   * `handleSteps` members rather than silently degraded
   * (bridge-protocol.ts `findNonRoundTripSafeResultPaths`). Absent ⇒ the child entrypoint still
   * returns the structured 'unsupported-deps' failed receipt instead of
   * half-running.
   *
   * Capability note: `requestFiles`' `capabilityIssuer`
   * ({ projectId, runId }) is JSON-serializable and crosses the bridge
   * VERBATIM, so the parent's real dep mints cap.v3 editAnchors (contentHash
   * + line range) for complete reads; the child's read_files handler then
   * re-mints that anchor with the CHILD's own in-process HMAC key — a cap.v3
   * token is verifiable only in the process that minted it, so
   * capability-bearing edits (str_replace / replace_range / rewrite_symbol /
   * edit_transaction) work in a flag-on supervised child without ever
   * replaying a parent-signed token across the wire.
   */
  rpcSocketPath?: string
  /**
   * P2-T8b (collision-proof bridge sentinel): the per-table bridge marker
   * nonce minted by `buildSupervisedBridgeHandlers` and stamped into the
   * request by the default supervised-spawn seam. The child sanitizer emits
   * nonce-stamped wire markers (`{ __openbuffBridge, nonce }`) and the parent
   * substitutes live Logger/AbortSignal values ONLY on an exact nonce match
   * — agent-authored params that happen to carry the `__openbuffBridge` key
   * cross the bridge verbatim. Absent ⇒ the child emits the legacy
   * content-only marker shape, which no parent recognizes (data-only).
   */
  rpcBridgeNonce?: string
  /** Parent bridge has an authenticated durable journal sink for this attempt. */
  rpcJournal?: true
  /** Parent bridge exposes the actor-scoped steering inbox. */
  rpcRunSteering?: true
  /** Parent bridge supports authenticated agent inbox requests. */
  rpcAgentMailbox?: true
  /** Parent can settle this authenticated actor's host-owned resources. */
  rpcResolveRunOutcome?: true
  /** Parent can check this assigned specialist's native read evidence while it is still running. */
  rpcSpecialistReadEvidence?: true
}

/**
 * P2-T8: the settled result the supervised-spawn seam resolves with — the
 * structurally-identical transport outcome the supervisor's
 * `spawnSettledSubagent` produces. Declared structurally here so common (and
 * the seam contract) never depends on the agent-runtime package; the
 * supervisor module keeps its full concrete type and re-exports this one.
 */
export type SettledSubagentResult = {
  outcome: 'ok' | 'missing_output' | 'schema_invalid' | 'truncated' | 'crashed'
  crashReason?: string
  /** Host admission refusal is distinct from a child process crash. */
  executionRefusal?: import('./execution-context').Refusal
  /** Physical scope cleanup evidence, independent of the receipt outcome. */
  cleanup?: import('./process-scope').CleanupResult
  /** Host-issued first child run, not a peer-supplied receipt field. */
  childRunId?: string
  /** Host-only join; resolves only after later physical cleanup is verified. */
  whenCleanupConfirmed?: Promise<void>
  /** A validated `AgentReceipt` envelope; present for ok/truncated. */
  receipt?: unknown
  schemaError?: string
  exitCode: number | null
  durationMs: number
  stdoutBytes: number
  killed: boolean
  stderrTail: string
}

/**
 * P2-T8c: opt-in, parent-decided restart policy for the supervised-spawn
 * seam (packages/agent-runtime supervision/supervised-spawn.ts, passed via
 * that builder's additive third `options` parameter). When supplied, a
 * RESTARTABLE crash — `outcome === 'crashed'` whose `crashReason` is a
 * transport-level failure ('spawn_failed', 'internal_error', or
 * 'nonzero_exit' WITHOUT a valid receipt envelope) — re-runs the WHOLE seam
 * (fresh mkdtemp sandbox, fresh bridge socket, fresh request file) after an
 * exponential backoff, at most `maxAttempts` times; the LAST settled result
 * is returned unchanged once the budget is exhausted. Everything else
 * settles as-is: `timeout` (the wall-clock deadline is authoritative —
 * restarting would double the budget), every non-crashed outcome
 * (ok / missing_output / schema_invalid / truncated), a free-form
 * `crashReason` (a deterministic input bug retrying cannot help), and
 * `nonzero_exit` WITH a receipt envelope (an agent-level failure, not a
 * transport crash — `result.receipt !== undefined`). Declared structurally
 * here, like {@link SettledSubagentResult}, so the contracts stay
 * dependency-free; agent-runtime re-exports the type.
 */
export interface SupervisedRestartPolicy {
  /**
   * REQUIRED, deliberately with NO default: the maximum number of RESTARTS
   * (not total spawns — `maxAttempts: 2` allows up to 3 spawns) permitted
   * after restartable crashes. Callers must opt into the bound explicitly so
   * no caller ever gets silent unbounded retries. Must be a finite number
   * >= 0; 0 makes the policy inert (a single spawn, zero restarts), and an
   * invalid value (missing/NaN/Infinity/negative) degrades to 0 — never to
   * unbounded retries.
   */
  maxAttempts: number
  /**
   * Base wall-clock delay (ms) before the FIRST restart; restart #N waits
   * `backoffMs * backoffMultiplier ** (N - 1)`. Default 250. A non-finite or
   * negative value clamps to the default; 0 is honored (no backoff wait).
   */
  backoffMs?: number
  /**
   * Exponential growth factor applied per restart. Default 2. A non-finite
   * or negative value clamps to the default.
   */
  backoffMultiplier?: number
  /**
   * P2-T8c: optional observability hook, invoked once per ACTUAL restart
   * (between the backoff sleep and the respawn — never for the initial
   * spawn) with the 1-based restart number (`1` = the first restart, i.e.
   * the second spawn) and the PREVIOUS attempt's `crashReason`.
   */
  onRestart?: (info: { attempt: number; crashReason: string }) => void
}

/** Completed runtime-local metadata, not an execution or mutation capability. */
export type NativeToolObservation = Readonly<{
  actor: ExecutionActor
  executionIdentity: ToolExecutionIdentity
  toolName: 'record_decision'
  callId: string
  /** Captured by the runtime before setup/preflight awaits. */
  userInputId: string
  input: import('../../tools/list').CodebuffToolCall<'record_decision'>['input']
  output: import('../../tools/list').CodebuffToolOutput<'record_decision'>
  /** The actual caller lifetime, including an already-aborted signal. */
  signal: AbortSignal
}>

export type RunSteeringMessage = Readonly<{ id: string; text: string }>

/** Host-only runtime channel. Revalidate a taken batch at request assembly, then acknowledge it after inference. */
export type ReceiveRunSteering = (
  request: Readonly<{ actor: ExecutionActor }> &
    ({ kind: 'take' | 'closed' } | { kind: 'authorize' | 'applied'; ids: readonly string[] }),
) => readonly RunSteeringMessage[] | Promise<readonly RunSteeringMessage[]>

/** In-process only. Acknowledges a committed button, not a click or browser effect. */
export type RenderUIDelivery = Readonly<{
  /** The exact event subsequently given to the local event observer. */
  call: Readonly<PrintModeToolCall>
  /** Returns true only for the first acknowledgement before expiry or cancellation. */
  acknowledge(): boolean
}>

export type PresentRenderUI = (delivery: RenderUIDelivery) => void | Promise<void>

/** Shared dependencies */
export type SpecialistReviewReadEvidence = {
  missingFiles: readonly string[]
  absentFiles: readonly string[]
  unavailableFiles: readonly string[]
}

export type AgentRuntimeDeps = {
  /** Opt in to attaching one-shot delivery to live in-process render_ui calls. */
  awaitRenderUIDelivery?: true
  receiveRunSteering?: ReceiveRunSteering
  agentMailbox?: import('../agent-coordination').AgentMailboxFn
  /** A true launch result means a durable host has accepted custody. */
  backgroundAgentLifecycle?: (event: import('../agent-coordination').BackgroundAgentLifecycle) => boolean | void | Promise<boolean | void>
  /**
   * Host-selected memory source metadata, independent of retrieval success.
   * Authenticate the exact registered actor and full task input before returning
   * the admission-captured mode. This grants no execution/read/edit authority.
   * Omitted (or undefined for an unwired host) preserves standalone legacy behavior.
   */
  resolveMemoryAuthority?: (
    request: Readonly<{
      actor: ExecutionActor
      userInputId: string
    }>,
  ) =>
    | MemoryAuthorityMode
    | undefined
    | Promise<MemoryAuthorityMode | undefined>
  /** The same authenticated actor scope supports a cheap visibility check between requests.
   * A host with discovery disabled can also return just the coordinator's revision. */
  prepareRepositoryContext?: (
    request: import('./repository-intelligence').PrepareRepositoryContextRequest & {
      visibilityOnly?: boolean
    },
  ) => Promise<import('./repository-intelligence').RepositoryContextPacket | number | undefined>
  /** Read current, explicitly linked plan evidence for the registered root actor. */
  getCompactionRecoveryPlan?: (request: { actor: ExecutionActor; userInputId: string }) => Promise<unknown> | unknown
  /** Host-bound archive read; the actor/task is authenticated separately from model selectors. */
  readContextArchiveBodyPage?: (
    request: import('../context-archive').ContextArchiveBodyPageRequest & {
      actor: ExecutionActor
      userInputId: string
    },
  ) => Promise<import('../context-archive').ContextArchiveBodyPageOutcome>
  searchContextArchive?: (request: {
    actor: ExecutionActor
    userInputId: string
    query: string
    limit?: number
    /** When supplied, search only these exact retained source runs. */
    sourceRunIds?: readonly string[]
  }) => Promise<import('../context-archive-search').ContextArchiveSearchOutcome>
  classifyPlaybookTerminalActions?: (
    command: string,
  ) => Promise<readonly ('git-commit' | 'git-push' | 'git-stage')[]>
  getPlaybookValidationEvidence?: (
    actor: import('./client').ExecutionActor,
  ) => Promise<
    import('../memory-playbook').ValidationEvidenceContext | undefined
  >
  synchronizeWorkspace?: import('./client').SynchronizeWorkspace
  /** Observe source for a registered root gate in its captured physical workspace. */
  resolveGateWorkspace?: (request: {
    actor: ExecutionActor
    userInputId: string
  }) => import('../../util/gate-workspace').GateWorkspace | null
  /**
   * Diagnostic only: never grants specialist credit or replaces the joined read verifier.
   * `lines` lists, per delta-scoped file, the changed regions (with context) the
   * specialist must read; other files still require a complete read.
   */
  checkSpecialistReadGaps?: (input: {
    actor: ExecutionActor
    files: readonly string[]
    lines?: Readonly<Record<string, readonly import('../../util/gate-line-spans').GateLineRange[]>>
  }) =>
    SpecialistReviewReadEvidence | undefined | Promise<SpecialistReviewReadEvidence | undefined>
  /** Before native/cache/process dispatch, consult the captured actor read boundary. */
  authorizeToolRead?: import('./client').AuthorizeToolRead
  /** Host-captured procedural mode, preserved across process boundaries. */
  playbookGateMode?: 'off' | 'warn' | 'block'
  onExecutionActionStart?: OnExecutionActionStart
  /**
   * Host-owned observation of a validated successful LOCAL record_decision.
   * Awaited with a bounded metadata-only budget before result publication.
   * An optional receipt confirms storage, never verification of the claim.
   * Absence, failure or timeout must not change the completed local outcome.
   * Cancellation is retained on the signal, not used to reauthorize metadata.
   */
  onNativeToolObservation?: (
    observation: NativeToolObservation,
  ) =>
    | import('../../tools/params/tool/record-decision').RecordDecisionDurability
    | void
    | Promise<import('../../tools/params/tool/record-decision').RecordDecisionDurability | void>
  /** Select the host's canonical terminal outcome before journal publication. */
  /** Host-owned cursor for the selected read-only replay adapter. */
  readPlanStepOffset?: (runId: string) => number
  resolveRunOutcome?: (params: {
    runId: string
    ancestorRunIds: readonly string[]
    outcome: RunOutcome
  }) => RunOutcome | Promise<RunOutcome>
  // Environment
  clientEnv: ClientEnv
  ciEnv: CiEnv

  // Database
  getUserInfoFromApiKey: GetUserInfoFromApiKeyFn
  fetchAgentFromDatabase: FetchAgentFromDatabaseFn
  startAgentRun: StartAgentRunFn
  finishAgentRun: FinishAgentRunFn
  addAgentStep: AddAgentStepFn

  // Billing
  consumeCreditsWithFallback: ConsumeCreditsWithFallbackFn

  // LLM
  promptAiSdkStream: PromptAiSdkStreamFn
  promptAiSdk: PromptAiSdkFn
  promptAiSdkStructured: PromptAiSdkStructuredFn
  /** Resolve the smallest declared context window across the agent's primary
   * BYOK route and configured failovers before a run. */
  resolveModelContextWindow?: (params: {
    agentId?: string
    model?: string
  }) => number | undefined

  // Mutable State
  databaseAgentCache: DatabaseAgentCache

  // Analytics
  trackEvent: TrackEventFn

  // Other
  logger: Logger
  fetch: typeof globalThis.fetch

  // Determinism (P2-T1)
  /** Injectable id generator; resolves to realIdGen when omitted. */
  idGen?: IdGen
  /** Injectable wall-clock; resolves to realClock when omitted. */
  clock?: Clock

  // Durable run journal (P2-T2)
  /** Append-only run-journal writer; when omitted, no journaling occurs. */
  journalWriter?: JournalWriter
  /** Run-journal reader for crash classification + replay short-circuit. */
  journalReader?: JournalReader
  /** Host retains resources for a journal-owned background child until physical settlement. */
  retainDetachedAgent?: (
    settled: Promise<unknown>,
    worker?: import('../agent-coordination').DetachedWorkerIdentity,
  ) => void
  /** Worker lifetime has no independent owner for a detached grandchild. */
  detachedAgentUnavailable?: true

  // Procedural memory (playbooks)
  /**
   * Playbook-gate verdict producer (memory playbook Phase 4 seam):
   * fire-and-forget notification so effectiveness counters can be persisted.
   * Optional + additive: absent means no reporting (exactly today's behavior).
   * Implementations must never throw and never reject; a failed report must
   * not affect the gated tool call. The event is the canonical
   * {@link PlaybookGateOutcomeEvent} (../memory-playbook), the single source
   * of truth for the gate-outcome union: widening PlaybookGateOutcome reaches
   * this contract without a hand-edit.
   */
  onPlaybookGateOutcome?: (
    event: PlaybookGateOutcomeEvent,
  ) => void | Promise<void>
  /**
   * Non-enforcing shadow observation sink for inject-only playbooks (M2).
   * Separate from onPlaybookGateOutcome so enforcement counters remain untouched.
   */
  onPlaybookShadowObservation?: (
    event: PlaybookShadowObservationEvent,
  ) => void | Promise<void>

  /** Direct runtime consumers default off. Legacy true is preference, not a guarantee. */
  processSupervision?: ProcessSupervisionSetting
  supervisionUnavailableReason?: SupervisionUnavailableReason
  /** Host-injected supervision seam. An unverified adapter is only used in preferred mode. */
  spawnSupervised?: (
    request: SupervisedSpawnRequest,
  ) => Promise<SettledSubagentResult>
}

/** Per-run dependencies */
export type AgentRuntimeScopedDeps = {
  /** Current runtime-owned attempt; never constructed from a model tool payload. */
  executionIdentity?: ToolExecutionIdentity
  /** Explicit infrastructure child origin; ordinary tool attempts clear it. */
  executionHostOperation?: ExecutionHostOperationOrigin
  // Client (WebSocket)
  handleStepsLogChunk: HandleStepsLogChunkFn
  requestToolCall: RequestToolCallFn
  requestMcpToolData: RequestMcpToolDataFn
  requestFiles: RequestFilesFn
  requestOptionalFile: RequestOptionalFileFn
  /** Filesystem view used by runtime-native discovery tools such as read_subtree. */
  fileSystem?: CodebuffFileSystem
  /** Host-local actor lookup; no filesystem or policy token crosses JSON transport. */
  getFileSystemForActor?: (actor: ExecutionActor) => CodebuffFileSystem
  /** Shared path policy classifier; blocked paths are omitted from discovery. */
  fileFilter?: (path: string) => {
    status: 'blocked' | 'allow-example' | 'allow'
  }
  sendAction: SendActionFn
  sendSubagentChunk: SendSubagentChunkFn

  apiKey: string
}
