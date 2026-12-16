import { isHostBackgroundLifecycle } from '@codebuff/common/types/agent-coordination'
import { AnalyticsEvent } from '@codebuff/common/constants/analytics-events'
import { selectAgentStepBudget } from '@codebuff/common/util/agent-limits'
import { captureRunOutputSchema } from '@codebuff/common/util/run-output-schema'
import { supportsCacheControl } from '@codebuff/common/old-constants'
import { TOOLS_WHICH_WONT_FORCE_NEXT_STEP } from '@codebuff/common/tools/constants'
import { buildArray } from '@codebuff/common/util/array'
import {
  MemoryAuthorityModeSchema,
  MemoryTurnContextV2Schema,
} from '@codebuff/common/types/memory-v2'
import { runCancellationOrigin, runStatusFromOutcome } from '@codebuff/common/types/run-outcome'
import {
  AbortError,
  extractApiErrorDetails,
  getErrorObject,
  isAbortError,
} from '@codebuff/common/util/error'
import { serializeCacheDebugCorrelation } from '@codebuff/common/util/cache-debug'
import { redactSecretValues } from '@codebuff/common/util/redact-secrets'
import { assistantMessage, userMessage } from '@codebuff/common/util/messages'
import { type ToolSet } from 'ai'
import { cloneDeep, mapValues } from 'lodash'

import { CACHE_DEBUG_FULL_LOGGING } from './constants'

import { getMCPToolData } from './mcp'
import { getAgentStreamFromTemplate } from './prompt-agent-stream'
import { createHash } from 'node:crypto'
import path from 'node:path'

import {
  getEffectiveAgentToolNames,
  prepareUnlockedToolTiersForTurn,
} from './util/agent-tool-names'
import { getWriterCeiling } from './util/writer-scope'
import {
  recordTokenObservation,
  setTokenCalibrationStorePath,
} from './util/token-calibration'
import {
  clearAgentGeneratorForRun,
  runProgrammaticStep,
} from './run-programmatic-step'
import {
  appendOrchestrationEvent,
  reconcileInterruptedLedgerSpawns,
} from './util/orchestration-ledger'
import { reconcileInterruptedPathLeases } from './util/workspace-path-leases'
import { reconcileInterruptedDiscoveryShards } from './orchestration/discovery-coordinator'
import {
  getAdditionalSystemPrompt,
  parseCompactCommand,
} from './system-prompt/prompts'
import { getAgentTemplate } from './templates/agent-registry'
import { buildNestedInstructionFilesMessage } from './util/nested-instruction-files'
import { classifyContextOverflowError } from './util/context-overflow'
import { PLACEHOLDER } from './templates/types'
import { reconcileInterruptedBackgroundAgentIntents } from './util/background-agent-jobs'
import {
  buildRunResumeReport,
  isRunResumeReportClean,
  unverifiedRunReplayRefusal,
} from './util/run-journal'
import type { RunResumeReport } from './util/run-journal'
import { snapshotReplayValue } from './util/recorded-replay-prefix'
import {
  bindModelSpawnCatalog,
  buildAgentToolSet,
  modelToolNamesWithSpawnCatalog,
  resolveModelSpawnCatalog,
} from './templates/prompts'
import { getAgentPrompt } from './templates/strings'
import { getAdvertisedExternalToolDefinitions, getToolSet } from './tools/prompts'
import { formatEffectiveToolHelp, projectEffectiveToolCatalog } from './tools/effective-tool-catalog'
import { processStream } from './tools/stream-parser'
import { MODEL_READ_REFERENCE_INSTRUCTION, projectModelReadReferences } from './tools/model-read-references'
import {
  getRetainedReadRefresh,
  MAX_RETAINED_READ_RUNS,
  READ_PLAN_RECOVERY_INSTRUCTION,
  readFilesRecoveryStream,
  retainedReadRefreshStream,
  type ReadFilesRecoveryState,
  type ReadPlan,
} from './tools/read-files-recovery'
import {
  BASE2_INSTRUCTIONS_TEMPLATE_PREFIX,
  INSTRUCTIONS_PROMPT_TAG,
  buildBase2TurnContextMessage,
  reconcileBase2RootInstructions,
} from './util/base2-turn-prompt'
import { getAgentOutput } from './util/agent-output'
import { formatAgentInbox } from './util/agent-coordination'
import { getSpecialistReviewAssignment, reviewerVerdictIssue } from './util/reviewer-output'
import {
  initBudgetFromTemplate,
  checkBudgetExceeded,
} from './util/budget-enforcement'
import {
  createCacheDebugSnapshot,
  enrichCacheDebugSnapshotWithProviderRequest,
  enrichCacheDebugSnapshotWithUsage,
} from './util/cache-debug'
import {
  withSystemInstructionTags,
  withSystemTags as withSystemTags,
  buildUserMessageContent,
  expireMessages,
  extractPinnedContextBlocks,
  getContextCategoryTelemetry,
  messagesWithSystem,
  parseUserMessage,
} from './util/messages'
import {
  getConfirmedAppliedActionsV1,
  isFileMutationResultV1,
} from '@codebuff/common/tools/results/filesystem'
import { countTokensJson, IncrementalTokenCounter } from './util/token-counter'
import {
  COMPACTION_NO_PROGRESS_FRACTION,
  DEFAULT_MAX_CONTEXT_TOKENS,
  advanceGovernorIteration,
  capSemanticCompactionBudget,
  createSemanticCompactionGovernor,
  getEffectiveContextLimits,
  getSemanticCompactionBudget,
  getSemanticEvictionFloorTokens,
  getSemanticRearmBudgetTokens,
  maybePruneContext,
  recordPassAnnounced,
  shouldRunSemanticPass,
} from './util/context-pruning'
import {
  deriveProtectedEvictionPaths,
  evictStaleToolResults,
} from './util/tool-result-eviction'
import { archiveSettledTranscript, isHistoryRewriteArchive, stageRecallableToolEviction } from './util/context-archive'
import type { ContextPlannerMode, ContextInputSource } from '@codebuff/common/types/context-planner'
import { archivedVisibleMessageText } from '@codebuff/common/util/context-archive-message'
import { applyTrustedContextInput, restoreActiveContextWork } from './util/context-work'
import { compileActiveContextWork } from './util/active-context-packet'
import { planAgentRequestContext } from './util/request-context-planner'
import { commitArchivedHistoryReplacement } from './util/context-compaction-transaction'
import type { CompactionEditor, CompactionRewriteObserver, ParentCompactionPermit } from './util/context-compaction-transaction'
import type { SemanticCompactionBudget } from './util/context-pruning'
import { maybeRunBackgroundConsolidation } from './util/context-consolidation-runner'
import { verifyExtractionCoverage } from './util/compaction-verification'
import {
  annotateLedgerAfterCompaction,
  applyMeasure,
  createBudgetLedger,
  finalizeLedger,
} from './util/context-budget'
import { revokeImplicitReadAuthorizationsAfterCompaction } from './util/read-authorization'
import { runRuntimeSemanticCompaction } from './util/runtime-semantic-compaction'
import type { RuntimeSemanticCompactionOutcome } from './util/runtime-semantic-compaction'
import {
  commitTaskMemory,
  compileTaskMemoryContext,
  deriveTaskMemoryDraftFromMessages,
  deriveTaskMemoryFocusPaths,
  ensureTaskMemoryGoal,
  flushBufferedToolEvidenceIntoTaskMemory,
  mergeTaskMemoryDraft,
} from './util/task-memory'
import { prepareArchiveReferenceContext } from './util/context-archive-context'
import { prepareCompactionRecovery } from './util/compaction-recovery'
import {
  compileMemoryV2Context,
  countConceptAdvisoryEntries,
} from './util/memory-v2-context'
import {
  matchesRepositoryActor,
  packetKnowledge,
  replaceRepositoryBands,
  repositoryBands,
  repositoryVisibility,
} from './util/repository-visibility'

import type { ContextOverflowClassification } from './util/context-overflow'
import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import type { AgentRuntimeDeps } from '@codebuff/common/types/contracts/agent-runtime'
import type { TrackEventFn } from '@codebuff/common/types/contracts/analytics'
import type {
  AddAgentStepFn,
  FinishAgentRunFn,
  StartAgentRunFn,
} from '@codebuff/common/types/contracts/database'
import type {
  CacheDebugUsageData,
  PromptAiSdkFn,
  RevalidateMessages,
  RequestContextTrimInfo,
} from '@codebuff/common/types/contracts/llm'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { ParamsExcluding } from '@codebuff/common/types/function-params'
import type {
  Message,
  ToolMessage,
} from '@codebuff/common/types/messages/codebuff-message'
import type {
  TextPart,
  ImagePart,
} from '@codebuff/common/types/messages/content-part'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type {
  AgentTemplateType,
  AgentState,
  AgentOutput,
  ContextBudgetLedger,
} from '@codebuff/common/types/session-state'
import type {
  CustomToolDefinitions,
  ProjectFileContext,
} from '@codebuff/common/util/file'
import { realClock, realIdGen } from '@codebuff/common/deps/real-runtime-deps'

/**
 * M1-T5: redact secrets from a message before it reaches a log sink. Handles
 * BOTH string-shaped content and array-shaped content: text parts carry
 * tool/file output read during the run (exactly the "secret file contents"
 * the M1-T5 audit targets), so every text part's text is redacted too. Other
 * part types carry no raw prompt text and pass through untouched.
 */
function redactMessageForLog(message: Message): Message {
  const { content } = message
  if (typeof content === 'string') {
    // Shape-preserving copy: only the string content is rewritten. The union
    // spread needs the two-step cast TS requires for mixed-content unions.
    return {
      ...message,
      content: redactSecretValues(content),
    } as unknown as Message
  }
  if (!Array.isArray(content)) {
    return message
  }
  const redactedParts = content.map((part) =>
    part.type === 'text'
      ? { ...part, text: redactSecretValues(part.text) }
      : part,
  )
  // Shape-preserving copy: only text-part `text` fields are rewritten, so the
  // runtime message union is unchanged.
  return { ...message, content: redactedParts } as Message
}

/**
 * Validates and normalizes one candidate mutation path into `paths`
 * (contained-rel-path-only: empty, absolute, drive-rooted, and '..'-escaping
 * values are rejected — audit shard-runtime-loop: a tool-result payload
 * echoing such a string must not pollute the mutation ledger).
 */
function addSelfMutatedPath(paths: Set<string>, value: unknown): void {
  if (typeof value !== 'string') return
  const trimmed = value.trim().replace(/\\/g, '/')
  if (trimmed.length === 0) return
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return
  const isInsideProject = trimmed
    .split('/')
    .reduce<number>((depth, segment) => {
      if (segment === '' || segment === '.') return depth
      if (segment === '..') return depth - 1
      return depth + 1
    }, 0)
  if (isInsideProject <= 0) return
  paths.add(trimmed)
}

/**
 * Crediting layer for one traversed node: confirmed file-mutation actions,
 * touchedPaths, changedFiles, and schemaVersion=1 agent receipts feed
 * addSelfMutatedPath. Shared with the CASE 5 before mirror in
 * scripts/measure-perf-guards-baseline.ts so before/after rows run identical
 * crediting work (RF-8 / case5-asymmetric-speedup-ratio) and only the
 * traversal guard differs.
 */
export function creditSelfMutatedPathValue(
  paths: Set<string>,
  value: unknown,
): void {
  // Keep a non-narrowed plain object view. Type-guard file mutations on
  // `value` (unknown) so TS does not collapse `plain` to FileMutationResultV1
  // and drop agent-receipt property access below.
  const plain: Record<string, unknown> = value as Record<string, unknown>

  if (isFileMutationResultV1(value)) {
    for (const action of getConfirmedAppliedActionsV1(value)) {
      addSelfMutatedPath(paths, action.path)
      if (action.action === 'move') {
        addSelfMutatedPath(paths, action.destinationPath)
      }
    }
  }

  const collectChangedFiles = (changedFiles: unknown) => {
    if (!Array.isArray(changedFiles)) return
    for (const item of changedFiles) {
      if (typeof item === 'string') {
        addSelfMutatedPath(paths, item)
      } else if (item && typeof item === 'object') {
        addSelfMutatedPath(paths, (item as { path?: unknown }).path)
      }
    }
  }

  // Optional touchedPaths → selfMutatedPaths: SYNC terminal/basher dirty
  // delta and first-settled check_job BACKGROUND settlement dirty delta.
  if (Array.isArray(plain.touchedPaths)) {
    for (const p of plain.touchedPaths) addSelfMutatedPath(paths, p)
  }
  // Credit top-level changedFiles when already present on tool results.
  if (Array.isArray(plain.changedFiles)) {
    collectChangedFiles(plain.changedFiles)
  }

  // agent-receipt checks use plain.* only (never narrowed FileMutationResultV1)
  const isAgentReceipt =
    plain.schemaVersion === 1 &&
    typeof plain.receiptId === 'string' &&
    Array.isArray(plain.changedFiles)
  if (isAgentReceipt) {
    collectChangedFiles(plain.changedFiles)
  }
  if (
    plain.agentReceipt &&
    typeof plain.agentReceipt === 'object' &&
    !Array.isArray(plain.agentReceipt)
  ) {
    const receipt = plain.agentReceipt as Record<string, unknown>
    if (
      receipt.schemaVersion === 1 &&
      typeof receipt.receiptId === 'string' &&
      Array.isArray(receipt.changedFiles)
    ) {
      collectChangedFiles(receipt.changedFiles)
    }
  }
}

/**
 * Publish process-owned mutation paths onto agentState so concurrent gate
 * isolation (base2 mid-turn git-status absorption) can credit broker/owned
 * writes without absorbing foreign dirty files.
 *
 * Stored as a plain string[] for JSON-safe session state; consumers may wrap
 * with Set for O(1) membership. Paths come from confirmed file_mutation_result
 * actions, schemaVersion=1 agent receipts (spawned editor batches),
 * `changedFiles` on receipts, and optional `touchedPaths` on SYNC
 * `run_terminal_command`/`basher` results (pre/post git dirty delta) and on
 * the first settled `check_job` result (BACKGROUND settlement dirty delta).
 * Concurrent foreign dirt that appears only during a command window can still
 * land in that delta; pre-existing dirt is excluded by construction.
 */
export function publishSelfMutatedPaths(params: {
  agentState: AgentState
  toolResults?: ToolMessage[]
  messages?: Message[]
}): string[] {
  const { agentState, toolResults = [], messages = [] } = params
  const existing = agentState.selfMutatedPaths
  const paths = new Set<string>()

  if (Array.isArray(existing)) {
    for (const path of existing) addSelfMutatedPath(paths, path)
  }

  // Traversal guard (performance-specialist finding
  // single-visited-set-shared-across-results): depth > 8 alone cannot bound a
  // CYCLIC tool-result graph at O(cycle_length × branches) — a self-referencing
  // object loops forever hit-or-miss with the depth threshold. A plain visited
  // set bounds the walk but is NOT semantics-preserving: when a shared object
  // is first reached at a deep depth its subtree is pruned by the depth cap,
  // and the later shallower reach — which still has budget for that subtree —
  // is silently skipped, under-collecting paths the unguarded walk finds (the
  // benchmark shared-graph parity case collected 9 of 19 paths that way).
  //
  // A depth-aware memo keeps the bound AND the semantics: each object records
  // the shallowest depth it has been walked at and is re-walked only when
  // reached with strictly more remaining budget (a smaller depth). Collection
  // at a shallower depth is a superset of collection at any deeper one (same
  // edges, more budget), so the shallowest walk yields exactly the union the
  // unguarded walk collects, while cyclic re-entry always arrives at a LARGER
  // depth and is refused. Bounded: at most one walk per object per depth level
  // instead of one per path.
  //
  // The memo is PER-PAYLOAD (cleared between each tool result / tool message):
  // gate results and messages are conceptually independent subgraphs today, but
  // if two payloads ever shared object identity (e.g. a receipt object embedded
  // in two tool results), a step-global memo would silently skip the second
  // appearance and could change what gets measured. Cycle detection is scoped
  // to the object graph WITHIN one payload; sharing across payloads is
  // intentionally re-visited so each payload's mutation evidence is collected
  // on its own terms.
  const walkedAtDepth = new Map<unknown, number>()

  const visitPayload = (payload: unknown): void => {
    walkedAtDepth.clear()
    visitValue(payload)
  }

  const visitValue = (value: unknown, depth = 0): void => {
    if (value == null || depth > 8) return
    if (typeof value !== 'object') return
    // Re-walk only on a strictly shallower reach. An equal-depth repeat is a
    // diamond, not a larger budget: both reaches traverse the identical
    // subtree at the identical budget, so skipping keeps the union unchanged.
    // Arrays are memoized here too (they are objects): exempting them left a
    // shared/self-referential array chain re-walking once per path (depth-capped
    // but breadth-unbounded, k refs ^ remaining budget) — the residual half of
    // the single-visited-set-shared-across-results breadth clause.
    const priorWalkDepth = walkedAtDepth.get(value)
    if (priorWalkDepth !== undefined && priorWalkDepth <= depth) return
    walkedAtDepth.set(value, depth)
    if (Array.isArray(value)) {
      for (const item of value) visitValue(item, depth + 1)
      return
    }

    // Non-narrowed plain-object view for traversal (the file-mutation type
    // guards live in creditSelfMutatedPathValue below).
    const plain: Record<string, unknown> = value as Record<string, unknown>
    if (plain.type === 'json' && 'value' in plain) {
      visitValue(plain.value, depth + 1)
    }

    creditSelfMutatedPathValue(paths, value)

    // Shallow nested walk for tool-result envelopes without deep graph cycles.
    for (const nested of Object.values(plain)) {
      if (nested && typeof nested === 'object') {
        visitValue(nested, depth + 1)
      }
    }
  }

  for (const result of toolResults) {
    visitPayload(result.content)
  }
  for (const message of messages) {
    if (message.role !== 'tool') continue
    visitPayload(message.content)
  }

  const published = [...paths].sort()
  agentState.selfMutatedPaths = published
  return published
}

async function additionalToolDefinitions(
  params: {
    agentTemplate: AgentTemplate
    fileContext: ProjectFileContext
    // Current agent state. When base2 publishes `unlockedToolTiers` under
    // progressive tool disclosure, custom/MCP tool definitions are filtered
    // against the same progressively narrowed surface the model sees, so a
    // tier-gated tool's custom/MCP definition is never exposed while locked.
    agentState: Pick<AgentState, 'unlockedToolTiers'>
  } & ParamsExcluding<
    typeof getMCPToolData,
    'toolNames' | 'mcpServers' | 'writeTo'
  >,
): Promise<CustomToolDefinitions> {
  const { agentTemplate, fileContext, agentState } = params
  if (getWriterCeiling(agentTemplate)) return {}
  const effectiveToolNames = getEffectiveAgentToolNames(
    agentTemplate,
    agentState,
  )

  // `customToolDefinitions` is schema-defaulted, but hand-rolled fileContext
  // objects (test fixtures, programmatic hosts, new spawn paths) may omit it;
  // guard locally instead of relying on callers (see the defaulting in
  // supervision/child-entry.ts, which exists because of this exact site).
  const defs = cloneDeep(
    Object.fromEntries(
      Object.entries(fileContext.customToolDefinitions ?? {}).filter(
        ([toolName, definition]) =>
          effectiveToolNames.includes(
            definition.identity?.kind === 'custom'
              ? definition.identity.toolName
              : toolName,
          ) || effectiveToolNames.includes(toolName),
      ),
    ),
  )
  const catalogs: NonNullable<ProjectFileContext['mcpCatalogs']> = {}
  const result = await getMCPToolData({
    ...params,
    toolNames: effectiveToolNames,
    // `agentTemplate` is a required non-optional param and `mcpServers` is a
    // required, schema-defaulted field on AgentTemplate — no assertion needed.
    mcpServers: agentTemplate.mcpServers,
    mcpAllTools: agentTemplate.mcpAllTools,
    mcpAgentId: agentTemplate.id,
    mcpServerReferences: agentTemplate.mcpServerReferences,
    planOnly: agentTemplate.programmaticConfig?.planOnly === true,
    reservedAliases: Object.keys(fileContext.customToolDefinitions ?? {}),
    writeTo: defs,
    writeCatalogTo: catalogs,
  })
  fileContext.mcpCatalogs = { ...fileContext.mcpCatalogs, ...catalogs }
  return result
}

// Only tool sets built by this loop can attest their discovery scope. A child
// may align its provider order, but never takes the parent's definitions or
// the external execution bindings attached to its ToolSet.
const nativeToolSetOwners = new WeakMap<
  ToolSet,
  { agentId: string; runId: string }
>()

function canAlignParentToolOrder(params: {
  agentState: AgentState
  childTools: ToolSet
  parentTools: ToolSet
}): boolean {
  const { agentState, childTools, parentTools } = params
  const owner = nativeToolSetOwners.get(parentTools)
  if (
    !owner ||
    owner.agentId !== agentState.parentId ||
    owner.runId !== agentState.ancestorRunIds.at(-1) ||
    !nativeToolSetOwners.has(childTools)
  ) {
    return false
  }

  const childNames = Object.keys(childTools)
  return (
    childNames.length === Object.keys(parentTools).length &&
    childNames.every((name) => {
      if (!Object.hasOwn(parentTools, name)) return false
      const parent = parentTools[name]!
      const child = childTools[name]!
      // Compare provider schema bytes, including dynamic spawn enums and
      // skill descriptions, rather than assuming equal names suffice.
      const parentSchema = parent.inputSchema as { jsonSchema?: unknown }
      const childSchema = child.inputSchema as { jsonSchema?: unknown }
      return (
        parent.type === child.type &&
        parent.description === child.description &&
        parentSchema?.jsonSchema !== undefined &&
        childSchema?.jsonSchema !== undefined &&
        JSON.stringify(parentSchema.jsonSchema) ===
          JSON.stringify(childSchema.jsonSchema)
      )
    })
  )
}

/** Keep the order of still-permitted names, appending only new names. */
function preferToolOrder(tools: ToolSet, prior: ToolSet): void {
  const currentNames = Object.keys(tools)
  const orderedNames = [
    ...Object.keys(prior).filter((name) => Object.hasOwn(tools, name)),
    ...currentNames.filter((name) => !Object.hasOwn(prior, name)),
  ]
  if (orderedNames.every((name, index) => name === currentNames[index])) return
  // Reorder the freshly built set in place: dispatch looks up its fresh
  // external descriptors using that exact ToolSet as a WeakMap key.
  const orderedEntries = orderedNames.map((name) => [name, tools[name]!] as const)
  for (const name of currentNames) delete tools[name]
  for (const [name, definition] of orderedEntries) tools[name] = definition
}

export const runAgentStep = async (
  params: {
    userId: string | undefined
    userInputId: string
    clientSessionId: string
    costMode?: string
    fingerprintId: string
    repoId: string | undefined
    onResponseChunk: (chunk: string | PrintModeEvent) => void

    agentType: AgentTemplateType
    agentTemplate: AgentTemplate
    fileContext: ProjectFileContext
    agentState: AgentState
    /** Revalidates an offered operator batch after steps, compaction and prompt preparation. */
    prepareLiveSteering?: () => Promise<Message | undefined>
    /** Resolve actor bands after prompt preparation and steering, including on reconstruction. */
    prepareRequestBands?: (state: AgentState) => Promise<{
      legacyBands: Message[]
      proposedBands?: Message[]
      revalidateMessages?: RevalidateMessages
    }>
    /** Ephemeral context (workspace snapshot and memory) assembled for this request. */
    memoryContextMessages?: Message[]
    /** The alternative request-only bands, not the settled transcript. */
    plannedContextMessages?: Message[]
    contextPlanBudget?: { maxInputTokens?: number; toolTokens: number; omittedDirectives: number }
    contextPlannerMode?: ContextPlannerMode
    onAdmittedContextSteering?: (message: Message) => void
    onManualCompaction?: CompactionRewriteObserver
    localAgentTemplates: Record<string, AgentTemplate>

    prompt: string | undefined
    spawnParams: Record<string, any> | undefined
    system: string
    n?: number

    // P2-T2: 1-based step index within the agent loop (loopAgentSteps passes
    // totalSteps). Optional and additive: omitted → journal stepNumber 0 exactly
    // as pre-P2-T2, so other callers are unchanged.
    stepNumber?: number
    /** Internal recovery: one tool-free inference or a verified native refresh. */
    readPlanRecovery?: true | ReadPlan

    trackEvent: TrackEventFn
    promptAiSdk: PromptAiSdkFn
  } & ParamsExcluding<
    typeof processStream,
    | 'agentContext'
    | 'agentState'
    | 'agentStepId'
    | 'agentTemplate'
    | 'fullResponse'
    | 'messages'
    | 'onCostCalculated'
    | 'repoId'
    | 'resolveModelReadReferences'
    | 'stream'
  > &
    ParamsExcluding<
      typeof getAgentStreamFromTemplate,
      | 'agentId'
      | 'includeCacheControl'
      | 'messages'
      | 'onCostCalculated'
      | 'requestScope'
      | 'template'
    > &
    ParamsExcluding<typeof getAgentTemplate, 'agentId'> &
    ParamsExcluding<
      typeof getAgentPrompt,
      'agentTemplate' | 'promptType' | 'agentState' | 'agentTemplates'
    > &
    ParamsExcluding<
      typeof getMCPToolData,
      'toolNames' | 'mcpServers' | 'writeTo'
    > &
    ParamsExcluding<
      PromptAiSdkFn,
      'messages' | 'model' | 'onCostCalculated' | 'n'
    >,
): Promise<{
  agentState: AgentState
  fullResponse: string
  shouldEndTurn: boolean
  // True when shouldEndTurn is due to an explicit fixed step cap
  // (stepsRemaining === 0),
  // not a natural turn end. Threading this through loopAgentSteps →
  // runProgrammaticStep → the base2 generator lets orchestrators break out
  // instead of falling through to the validation/reviewer gate, which would
  // re-yield STEP and re-trigger the step-cap, causing an infinite loop.
  hitStepCap?: boolean
  toolCallErrorSignature?: string
  toolCallErrorTools?: string[]
  selectorlessReadOnlyErrors?: boolean
  readPlanRecoveryFailed?: string
  messageId: string | null
  nResponses?: string[]
}> => {
  const {
    agentType,
    clientSessionId,
    fileContext,
    agentTemplate,
    fingerprintId,
    localAgentTemplates,
    logger,
    prompt,
    repoId,
    spawnParams,
    system,
    userId,
    userInputId,
    onResponseChunk,
    promptAiSdk,
    trackEvent,
    additionalToolDefinitions,
  } = params
  let agentState = params.agentState

  const { agentContext } = agentState

  const startTime = Date.now()

  // Resolve the injectable id generator once at the runtime entry so replay
  // (P2-T2) can reproduce identity ids deterministically.
  const idGen = params.idGen ?? realIdGen
  const clock = params.clock ?? realClock

  // Generates a unique ID for each main prompt run (ie: a step of the agent loop)
  // This is used to link logs within a single agent loop
  const agentStepId = idGen.uuid()
  trackEvent({
    event: AnalyticsEvent.AGENT_STEP,
    userId: userId ?? '',
    properties: {
      agentStepId,
      clientSessionId,
      fingerprintId,
      userInputId,
      userId,
      repoName: repoId,
    },
    logger,
  })

  if (agentState.stepsRemaining === 0) {
    logger.warn('Agent step limit reached; ending with a resumable checkpoint')

    onResponseChunk(`${STEP_CAP_REACHED_MESSAGE}\n\n`)

    // Persist the checkpoint as an assistant response. Streaming the text
    // without recording it left last_message agents with no assistant turn,
    // which was later misreported as "No response from agent".
    agentState = {
      ...agentState,
      runOutcome: {
        termination: 'step_exhausted',
        cause: { code: 'step_limit', message: STEP_CAP_REACHED_MESSAGE },
      },
      messageHistory: [
        ...expireMessages(agentState.messageHistory, 'userPrompt'),
        assistantMessage({
          content: STEP_CAP_REACHED_MESSAGE,
          tags: ['STEP_CAP_REACHED'],
          keepDuringTruncation: true,
        }),
      ],
    }
    return {
      agentState,
      fullResponse: STEP_CAP_REACHED_MESSAGE,
      shouldEndTurn: true,
      hitStepCap: true,
      messageId: null,
    }
  }

  // Near-cap checkpoint nudge. stepsRemaining decrements by exactly 1 per step,
  // so the equality check fires at most once — a few steps before the cap — for
  // long-running tasks. It injects a one-time system note so the agent records
  // remaining work (via write_todos if available) and reaches a clean,
  // consistent stopping point (resumable next turn via persisted run state)
  // instead of being cut off mid-edit when stepsRemaining hits 0.
  if (agentState.stepsRemaining === NEAR_STEP_CAP_WARNING_THRESHOLD) {
    const hasWriteTodos = getEffectiveAgentToolNames(
      agentTemplate,
      agentState,
    ).includes('write_todos')
    const warningMessage = hasWriteTodos
      ? NEAR_STEP_CAP_WARNING_MESSAGE
      : NEAR_STEP_CAP_WARNING_MESSAGE_NO_WRITE_TODOS
    onResponseChunk(`${warningMessage}\n\n`)
    agentState = {
      ...agentState,
      messageHistory: [
        ...agentState.messageHistory,
        userMessage(withSystemTags(warningMessage)),
      ],
    }
  }

  // P1-5: Lazy-init per-run budget caps from the agent template on the first
  // step. This avoids threading config through run-state.ts/initialSessionState
  // and naturally handles subagents (each spawned agent runs runAgentStep with
  // its own template). Storing on agentState makes the cap visible to the
  // accumulation/enforcement checks below and survives across steps.
  // The init logic lives in util/budget-enforcement.ts (single source of truth,
  // unit-tested there).
  agentState = initBudgetFromTemplate(agentState, agentTemplate)

  // P1-5j: Pre-LLM-call budget check. Catches a cost budget already exceeded
  // by a prior step (e.g. an n-param path that accumulates cost onto agentState
  // without checking the budget) BEFORE making this step's LLM call. Without
  // this, a cap blown on step N's n-param path wouldn't be caught until step
  // N+1's post-accumulation check — one extra LLM call past the cap.
  // stepTotalInputTokens=0 here (no step has run yet), so only the cumulative
  // cost cap can trigger; the per-step token cap never fires with 0 tokens.
  const preStepBudgetCheck = checkBudgetExceeded(agentState, 0)
  if (preStepBudgetCheck.exceeded) {
    logger.warn(
      {
        agentId: agentState.agentId,
        reason: preStepBudgetCheck.reason,
        creditsUsed: agentState.creditsUsed,
      },
      'Agent step skipped LLM call due to budget cap already exceeded',
    )
    agentState = {
      ...agentState,
      runOutcome: {
        termination: 'budget_exhausted',
        cause: {
          code: `${preStepBudgetCheck.reason}_budget`,
          message: preStepBudgetCheck.message,
        },
      },
      messageHistory: [
        ...agentState.messageHistory,
        userMessage(withSystemTags(preStepBudgetCheck.message)),
      ],
    }
    onResponseChunk(`${preStepBudgetCheck.message}\n\n`)
    return {
      agentState,
      fullResponse: preStepBudgetCheck.message,
      shouldEndTurn: true,
      messageId: null,
      nResponses: undefined,
    }
  }

  const stepPrompt = await getAgentPrompt({
    ...params,
    agentTemplate,
    promptType: { type: 'stepPrompt' },
    fileContext,
    agentState,
    agentTemplates: localAgentTemplates,
    logger,
    additionalToolDefinitions,
  })

  const liveSteering = await params.prepareLiveSteering?.()
  params.signal.throwIfAborted()
  const bands = await params.prepareRequestBands?.(agentState)
  params.signal.throwIfAborted()
  const settledHistory = expireMessages(
    liveSteering ? [...agentState.messageHistory, liveSteering] : agentState.messageHistory,
    'agentStep',
  )
  const reminder = stepPrompt ? userMessage({ content: stepPrompt, tags: ['STEP_PROMPT'], timeToLive: 'agentStep', keepDuringTruncation: true }) : undefined
  const requestPlan = planAgentRequestContext({
    mode: params.contextPlannerMode ?? 'legacy',
    settled: settledHistory,
    legacyBands: bands?.legacyBands ?? params.memoryContextMessages ?? [],
    proposedBands: bands ? bands.proposedBands : params.plannedContextMessages,
    reminder,
    system,
    model: agentTemplate.model,
    toolTokens: params.contextPlanBudget?.toolTokens ?? 0,
    maxInputTokens: params.contextPlanBudget?.maxInputTokens,
    omittedDirectives: params.contextPlanBudget?.omittedDirectives,
  })
  const requestHistory = requestPlan.messages
  const separateRequestContext = requestPlan.selected === 'active'
  agentState.messageHistory = separateRequestContext ? settledHistory : requestHistory
  if (requestPlan.receipt) {
    try { onResponseChunk({ type: 'context_plan', receipt: requestPlan.receipt }) }
    catch { logger.debug('Context-plan observer failed (non-fatal)') }
  }
  let steeringRetained = false
  const retainAdmittedSteering = () => {
    if (liveSteering && (params.onAdmittedContextSteering || params.onSettledTranscript) && !steeringRetained) {
      steeringRetained = true
      try {
        if (params.onAdmittedContextSteering) params.onAdmittedContextSteering(liveSteering)
        else params.onSettledTranscript?.([liveSteering])
      } catch { logger.warn('Could not retain admitted steering') }
    }
  }
  const recordPackedMemory = (messages: Message[]) => {
    const emitted: string[] = []
    const memory = MemoryTurnContextV2Schema.safeParse(agentState.memoryV2Context)
    if (!memory.success || memory.data.userInputId !== userInputId.slice(0, 128)) return
    const compiled = compileMemoryV2Context(memory.data, {
      emittedObservationIds: emitted,
    })
    const packed = messages.some(
      (message) =>
        message.tags?.includes('MEMORY_V2_CONTEXT') &&
        message.content.some(
          (part) => part.type === 'text' && part.text.includes(compiled),
        ),
    )
    if (packed) {
      agentState.memoryV2EmittedObservationIds = [
        ...new Set([
          ...(agentState.memoryV2EmittedObservationIds ?? []),
          ...emitted,
        ]),
      ].slice(0, 256)
      agentState.memoryV2EmittedQueryIds = [
        ...new Set([
          ...(agentState.memoryV2EmittedQueryIds ?? []),
          memory.data.queryId,
        ]),
      ].slice(0, 32)
    }
  }

  recordPackedMemory(requestHistory)
  const revalidate = bands?.revalidateMessages
  const revalidateMessages: RevalidateMessages | undefined = revalidate
    ? async (messages, attemptSignal) => {
        const current = await revalidate(messages, attemptSignal)
        if (current !== messages) recordPackedMemory(current)
        return current
      }
    : undefined

  const { model } = agentTemplate

  let stepCreditsUsed = 0
  // Step-local cache token accumulators. Mirrors the stepCreditsUsed pattern:
  // accumulate into locals, apply once on the post-spread agentState. This
  // avoids the stale-closure mutation bug (C2.3) where late async usage
  // callbacks would mutate the pre-spread object.
  let stepCacheInputTokens = 0
  let stepCacheTotalInputTokens = 0
  let stepCacheRateTotalInputTokens = 0
  let stepCacheUsageComplete = true
  let cacheUsageCallbackCount = 0

  // Accumulate step cost into a local. We deliberately do NOT mutate
  // `agentState.creditsUsed`/`directCreditsUsed` here: `agentState` is a `let`
  // that is reassigned by spread below (line ~595), and an in-place mutation
  // via this closure would hit the stale pre-spread object for any late
  // async cost callback. The accumulated `stepCreditsUsed` is applied once in
  // the final spread reassignment so callers always see the full total.
  const onCostCalculated = async (providerCostCents: number) => {
    stepCreditsUsed += providerCostCents
  }

  const iterationNum = requestHistory.length
  const systemTokens = countTokensJson(system)

  let cacheDebugCorrelation:
    | ReturnType<typeof createCacheDebugSnapshot>
    | undefined
  if (CACHE_DEBUG_FULL_LOGGING) {
    try {
      cacheDebugCorrelation = createCacheDebugSnapshot({
        agentType: String(agentType),
        system,
        toolDefinitions: params.tools
          ? Object.fromEntries(
              Object.entries(params.tools).map(([name, tool]) => [
                name,
                {
                  description: tool.description,
                  inputSchema: tool.inputSchema as {},
                },
              ]),
            )
          : {},
        messages: messagesWithSystem({
          system,
          messages: requestHistory,
        }),
        logger,
        projectRoot: fileContext.projectRoot,
        runId: agentState.runId,
        userInputId,
        agentStepId,
        idGen,
        model,
      })
    } catch (err) {
      logger.warn({ error: err }, '[Cache Debug] Failed to create snapshot')
    }
  }

  const onCacheDebugProviderRequestBuilt = cacheDebugCorrelation
    ? ({
        provider,
        rawBody,
        normalizedBody,
      }: {
        provider: string
        rawBody: unknown
        normalizedBody?: unknown
      }) => {
        enrichCacheDebugSnapshotWithProviderRequest({
          correlation: cacheDebugCorrelation,
          provider,
          rawBody,
          normalized: normalizedBody ?? rawBody,
          logger,
        })
      }
    : undefined

  // The usage callback is UNCONDITIONAL: we always accumulate cache token
  // counts into step locals for the runtime aggregate hit-rate metric
  // (P0-3). The cache-debug snapshot enrichment (for CACHE_DEBUG_FULL_LOGGING)
  // is an additional side-effect layered on top, gated by correlation.
  // P3-T10: set right before each stream call; the usage callback below
  // records it against the provider-reported actual.
  let preRequestInputTokenEstimate = separateRequestContext ? countTokensJson({ system, messages: requestHistory }, model) : 0
  const onCacheDebugUsageReceived = (usage: CacheDebugUsageData) => {
    cacheUsageCallbackCount++
    const cacheDenominator =
      usage.inputTokensIncludesCache === true
        ? usage.inputTokens
        : usage.inputTokens + usage.cachedInputTokens
    const hasValidCacheCounts =
      usage.cacheUsageComplete === true &&
      Number.isSafeInteger(usage.inputTokens) &&
      usage.inputTokens >= 0 &&
      Number.isSafeInteger(usage.cachedInputTokens) &&
      usage.cachedInputTokens >= 0 &&
      Number.isSafeInteger(cacheDenominator)
    if (hasValidCacheCounts) {
      stepCacheRateTotalInputTokens += cacheDenominator
    } else {
      stepCacheUsageComplete = false
    }
    stepCacheInputTokens += usage.cachedInputTokens ?? 0
    stepCacheTotalInputTokens += usage.inputTokens ?? 0
    // P3-T10 calibration loop: provider-reported inputTokens vs the step's
    // pre-request estimate. Deterministic estimator side (same serialized
    // shape every step), so the converged family factor absorbs the
    // tokenizer/envelope divergence uniformly across providers.
    try {
      recordTokenObservation(
        model,
        preRequestInputTokenEstimate,
        usage.inputTokens,
      )
    } catch {
      // Never let calibration affect the request path.
    }
    if (cacheDebugCorrelation) {
      enrichCacheDebugSnapshotWithUsage({
        correlation: cacheDebugCorrelation,
        usage,
        logger,
      })
    }
  }
  const onModelContextResolved = (contextWindowTokens: number | undefined) => {
    agentState.contextWindowTokens = contextWindowTokens
  }
  // Request-time emergency trim (the SDK's last line of defense). Reported as
  // its own event rather than folded into `context_compaction`: reaching it
  // means the runtime-owned semantic/mechanical brakes were already exceeded.
  // Correlation is keyed off the emitting run (`runId`/`ancestorRunIds`), never
  // `agentId`, which subagent forwarding rewrites at nesting depth >= 2.
  const onRequestContextTrimmed = (info: RequestContextTrimInfo) => {
    // SDK emergency trimming does not attest which complete memory records
    // survived. Prefer no usage signal over invented emission credit.
    agentState.memoryV2EmittedObservationIds = []
    agentState.memoryV2EmittedQueryIds = []
    onResponseChunk({
      type: 'context_request_trim',
      runId: agentState.runId,
      agentId: agentState.agentId,
      ancestorRunIds: [...agentState.ancestorRunIds],
      ...(info.contextWindowTokens !== undefined && {
        resolvedContextWindowTokens: info.contextWindowTokens,
      }),
      messageBudgetTokens: info.messageBudgetTokens,
      beforeTokens: info.beforeTokens,
      afterTokens: info.afterTokens,
      beforeMessages: info.beforeMessages,
      afterMessages: info.afterMessages,
      ...(info.model !== undefined && { model: info.model }),
    })
  }

  logger.debug(
    {
      iteration: iterationNum,
      runId: agentState.runId,
      model,
      duration: Date.now() - startTime,
      contextTokenCount: agentState.contextTokenCount,
      messageCount: agentState.messageHistory.length,
      systemChars: system.length,
      promptChars: prompt?.length ?? 0,
      systemTokens,
      agentTemplate: {
        id: agentTemplate.id,
        displayName: agentTemplate.displayName,
        model: agentTemplate.model,
        toolNames: getEffectiveAgentToolNames(agentTemplate, agentState),
        programmaticToolNames: agentTemplate.programmaticToolNames,
        spawnableAgents: agentTemplate.spawnableAgents,
        mcpServerNames: Object.keys(agentTemplate.mcpServers ?? {}),
      },
    },
    `Start agent ${agentType} step ${iterationNum} (${userInputId}${prompt ? ` - Prompt: ${prompt.slice(0, 20)}` : ''})`,
  )

  // Handle n parameter for generating multiple responses
  if (params.n !== undefined) {
    // P3-T10: attach the per-project calibration store (fail-open when no
    // project root) and snapshot the estimator's view of this request's
    // input BEFORE the call, so usage can be compared when it arrives.
    setTokenCalibrationStorePath(
      params.fileContext?.projectRoot
        ? path.join(
            params.fileContext.projectRoot,
            '.openbuff',
            'token-calibration.json',
          )
        : undefined,
    )
    preRequestInputTokenEstimate = countTokensJson(
      { system, messages: requestHistory },
      model,
    )
    const usageCallbacksBeforeRequest = cacheUsageCallbackCount
    // Candidate generation used to leave no request/response rows. Keep the
    // opt-in programmatic tape diagnostic only, but record this missing model
    // boundary as well as the normalized reply subsequently offered to next().
    const journal = params.journalWriter
    const candidateRunId = agentState.runId
    const observeCandidate = async (
      eventType: 'llm_request' | 'llm_response',
      payload: Record<string, unknown>,
    ): Promise<boolean> => {
      if (
        !candidateRunId ||
        !journal?.captureProgrammaticReplay ||
        !journal.appendDurable
      )
        return false
      try {
        // This opt-in observer retains bounded exact values or no row. Never
        // replace an oversized or unavailable request/result with a fake one.
        const { value } = snapshotReplayValue(
          {
            ...payload,
            source: 'generate_n',
            replayPermitted: false,
          },
          64 * 1024,
        )
        await journal.appendDurable(candidateRunId, {
          eventType,
          stepNumber: params.stepNumber ?? 0,
          correlation: agentStepId,
          payload: value,
        })
        return true
      } catch (error) {
        logger.debug({ error }, 'Candidate model observation unavailable')
        return false
      }
    }
    const candidateRequestRecorded =
      journal?.captureProgrammaticReplay === true &&
      (await observeCandidate('llm_request', {
        ...(model ? { model } : {}),
        n: params.n,
        // This is the runtime request basis, not the final wire body after
        // provider routing/packing, which can have its own diagnostics.
        input: { system, messages: requestHistory },
      }))
    params.signal.throwIfAborted()
    const result = await promptAiSdk({
      ...params,
      messages: requestHistory,
      revalidateMessages,
      model,
      n: params.n,
      onCostCalculated,
      cacheDebugCorrelation: cacheDebugCorrelation
        ? serializeCacheDebugCorrelation(cacheDebugCorrelation)
        : undefined,
      onCacheDebugProviderRequestBuilt,
      onCacheDebugUsageReceived,
    })
    if (cacheUsageCallbackCount === usageCallbacksBeforeRequest) {
      stepCacheUsageComplete = false
    }

    if (result.aborted) {
      return {
        agentState: {
          ...agentState,
          runOutcome: {
            termination: 'cancelled',
            cause: {
              code: 'provider_request_aborted',
              message: 'Provider request was aborted',
            },
          },
          stepsRemaining:
            agentState.stepsRemaining > 0
              ? agentState.stepsRemaining - 1
              : agentState.stepsRemaining,
          // Apply any cost accrued before the abort (C2.3: avoid stale-closure
          // mutation; apply on the returned post-spread object).
          creditsUsed: agentState.creditsUsed + stepCreditsUsed,
          directCreditsUsed: agentState.directCreditsUsed + stepCreditsUsed,
          cacheInputTokens: agentState.cacheInputTokens + stepCacheInputTokens,
          cacheTotalInputTokens:
            agentState.cacheTotalInputTokens + stepCacheRateTotalInputTokens,
          cacheUsageComplete:
            agentState.cacheUsageComplete === true && stepCacheUsageComplete,
        },
        fullResponse: '',
        shouldEndTurn: true,
        messageId: null,
        nResponses: undefined,
      }
    }

    retainAdmittedSteering()
    const responsesString = result.value
    let nResponses: string[]
    try {
      nResponses = JSON.parse(responsesString) as string[]
      // Audit shard-runtime-loop: Array.isArray alone typed objects/numbers/nulls
      // as string[] and flowed them into GENERATE_N consumers. Every element
      // must be a string, else degrade to the single-response fallback.
      if (
        !Array.isArray(nResponses) ||
        !nResponses.every((candidate) => typeof candidate === 'string')
      ) {
        // Parsed but not a string array: degrade to a single response rather
        // than throwing, so one malformed best-of-N completion can't kill the run.
        logger.warn(
          { n: params.n, response: responsesString.slice(0, 50) },
          'Expected JSON array response from LLM for n; got non-array, falling back to single response',
        )
        nResponses = [responsesString]
      }
    } catch (e) {
      // Parsing failed: degrade to a single raw response rather than throwing.
      logger.warn(
        { error: e, n: params.n },
        'Failed to parse n-response array from LLM; falling back to single response',
      )
      nResponses = [responsesString]
    }

    if (candidateRequestRecorded) {
      await observeCandidate('llm_response', {
        n: params.n,
        fullResponse: responsesString,
        nResponses,
      })
    }
    const candidateAgentState: AgentState = {
      ...agentState,
      stepsRemaining:
        agentState.stepsRemaining > 0
          ? agentState.stepsRemaining - 1
          : agentState.stepsRemaining,
      // Apply the step's accumulated cost on the returned post-spread
      // object, not via in-place closure mutation (C2.3).
      creditsUsed: agentState.creditsUsed + stepCreditsUsed,
      directCreditsUsed: agentState.directCreditsUsed + stepCreditsUsed,
      cacheInputTokens: agentState.cacheInputTokens + stepCacheInputTokens,
      cacheTotalInputTokens:
        agentState.cacheTotalInputTokens + stepCacheRateTotalInputTokens,
      cacheUsageComplete:
        agentState.cacheUsageComplete === true && stepCacheUsageComplete,
    }
    const candidateBudget = checkBudgetExceeded(
      candidateAgentState,
      stepCacheTotalInputTokens,
    )
    if (candidateBudget.exceeded) {
      candidateAgentState.runOutcome = {
        termination: 'budget_exhausted',
        cause: {
          code: `${candidateBudget.reason}_budget`,
          message: candidateBudget.message,
        },
      }
      candidateAgentState.messageHistory = [
        ...candidateAgentState.messageHistory,
        userMessage(withSystemTags(candidateBudget.message)),
      ]
      onResponseChunk(`${candidateBudget.message}\n\n`)
    }
    return {
      agentState: candidateAgentState,
      fullResponse: candidateBudget.exceeded
        ? candidateBudget.message
        : responsesString,
      shouldEndTurn: candidateBudget.exceeded,
      messageId: null,
      nResponses,
    }
  }

  let fullResponse = ''
  const toolResults: ToolMessage[] = []

  const retainedRead = params.readPlanRecovery !== true ? params.readPlanRecovery : undefined
  const modelReadView = !retainedRead && params.readPlanRecovery !== true
    ? projectModelReadReferences(requestHistory, { projectId: fileContext.projectRoot ?? '', runId: params.runId })
    : undefined
  const providerRequestHistory = params.readPlanRecovery === true
    ? [...requestHistory, userMessage({
        content: withSystemTags(READ_PLAN_RECOVERY_INSTRUCTION), keepDuringTruncation: true,
      })]
    : modelReadView?.hasReferences
      ? [...modelReadView.messages, userMessage({
          content: withSystemTags(MODEL_READ_REFERENCE_INSTRUCTION), keepDuringTruncation: true,
        })]
      : modelReadView?.messages ?? requestHistory

  // P2-T2: journal the LLM request BEFORE the stream so a crash mid-stream is
  // classifiable as an in-flight LLM call on resume (P2-T2-DESIGN §2/§4a).
  // Slice 1 kept the payload bounded; the journal now stores the FULL request
  // payload per §8 ('the journal stores FULL payloads ... bound via retention,
  // not truncation') since replay re-issues recorded requests.
  if (!retainedRead && agentState.runId && params.journalWriter) {
    // Fail-open like every other journal write point (the step_boundary and
    // spawn appends are guarded the same way): a journaling outage — e.g. a
    // closed connection raced by a detached background child that outlived
    // the turn which closed the journal — must never fail the agent step
    // itself. The event is simply not journaled.
    try {
      params.journalWriter.append(agentState.runId, {
        eventType: 'llm_request',
        stepNumber: params.stepNumber ?? 0,
        correlation: agentStepId,
        payload: {
          model: agentTemplate?.model,
          system,
          n: params.n ?? null,
          messages: providerRequestHistory,
          ...(params.readPlanRecovery && { readPlanRecovery: true }),
        },
      })
    } catch (journalError) {
      logger.debug(
        { error: journalError, agentId: agentState.agentId },
        'Failed to append llm_request to run journal (non-fatal)',
      )
    }
  }

  // Raw stream from AI SDK
  const cacheControlToolBreakpoint =
    agentTemplate.programmaticConfig?.cacheControlToolBreakpoint
  const providerStream = retainedRead
    ? retainedReadRefreshStream(retainedRead, idGen.uuid())
    : getAgentStreamFromTemplate({
    ...params,
    ...(params.readPlanRecovery === true && { tools: {} }),
    // Use the stable agent type for model routing. Spawned subagents have a
    // generated runtime instance id in agentState.agentId; using that here
    // prevents openbuff.json overrides for generated runtime instance ids from matching.
    agentId: agentState.agentType ?? agentTemplate.id,
    requestScope: agentState.ancestorRunIds.length ? 'subagent' : 'root',
    // Plain metadata survives the supervised provider bridge; routing still
    // uses agentId above. These are runtime-owned telemetry identifiers.
    extraCodebuffMetadata: {
      ...params.extraCodebuffMetadata,
      agent_instance_id: agentState.agentId,
      ancestor_run_ids: JSON.stringify(agentState.ancestorRunIds),
    },
    costMode: params.costMode,
    cacheDebugCorrelation: cacheDebugCorrelation
      ? serializeCacheDebugCorrelation(cacheDebugCorrelation)
      : undefined,
    // NOTE: llm.ts overrides this value using the post-resolution
    // compatibility.stripCacheControl from getModelForRequest, so the model
    // string here is informational only. Passing '' when model is undefined
    // (deferred to openbuff.json) is safe for the same reason.
    includeCacheControl: supportsCacheControl(agentTemplate.model ?? ''),
    cacheControlToolBreakpoint:
      !params.readPlanRecovery && typeof cacheControlToolBreakpoint === 'string'
        ? cacheControlToolBreakpoint
        : undefined,
    messages: messagesWithSystem({ system, messages: providerRequestHistory }),
    revalidateMessages,
    onCacheDebugProviderRequestBuilt,
    onCacheDebugUsageReceived,
    onModelContextResolved,
    onModelRouteResolved: (route) => {
      onModelContextResolved(route.contextWindowTokens)
      if (agentState.runId && params.journalWriter && route.model) {
        try {
          params.journalWriter.append(agentState.runId, {
            eventType: 'provider_route',
            stepNumber: params.stepNumber ?? 0,
            correlation: agentStepId,
            payload: { model: route.model.slice(0, 256), providerId: route.providerId?.slice(0, 128) },
          })
        } catch { /* Diagnostic storage cannot block the provider request. */ }
      }
      params.onModelRouteResolved?.(route)
    },
    onRequestContextTrimmed,
    template: params.readPlanRecovery === true
      ? { ...agentTemplate, maxOutputTokens: Math.min(agentTemplate.maxOutputTokens ?? 1024, 1024) }
      : agentTemplate,
    onCostCalculated,
  })
  let recoveryRejection: string | undefined
  const stream = params.readPlanRecovery === true
    ? readFilesRecoveryStream(providerStream, idGen.uuid(), reason => { recoveryRejection = reason })
    : providerStream

  if (retainedRead) {
    agentState.messageHistory = [...agentState.messageHistory, userMessage({
      content: withSystemTags('Refreshing the exact regions previously read in this pending repair. This is a fresh native read, not a replay of old contents or edit capabilities.'),
      timeToLive: 'userPrompt', keepDuringTruncation: true,
    })]
  }

  const usageCallbacksBeforeRequest = cacheUsageCallbackCount
  const {
    fullResponse: fullResponseAfterStream,
    fullResponseChunks,
    hadToolCallError,
    toolCallErrorSignature,
    toolCallErrorTools,
    selectorlessReadOnlyErrors,
    messageId,
    toolCalls,
    toolResults: newToolResults,
  } = await processStream({
    ...params,
    agentContext,
    agentState,
    agentStepId,
    agentTemplate,
    fullResponse,
    messages: requestHistory,
    resolveModelReadReferences: modelReadView?.resolve,
    commitStreamAttempt: (reason) => {
      params.commitStreamAttempt?.(reason)
      retainAdmittedSteering()
    },
    repoId,
    stream,
    onCostCalculated,
  })
  if (!retainedRead && cacheUsageCallbackCount === usageCallbacksBeforeRequest) {
    stepCacheUsageComplete = false
  }

  toolResults.push(...newToolResults)

  fullResponse = fullResponseAfterStream

  // P2-T2: journal the LLM response, closing the llm_request boundary. The
  // journaled request/response pair defaults to re-issuing the recorded
  // request from the prior agentState checkpoint — messageId is for telemetry
  // correlation for body-bearing providers.
  if (!retainedRead && agentState.runId && params.journalWriter) {
    // Fail-open like every other journal write point: a journaling outage
    // (e.g. the closed-connection race with a detached background child)
    // must never fail the agent step itself.
    try {
      params.journalWriter.append(agentState.runId, {
        eventType: 'llm_response',
        stepNumber: params.stepNumber ?? 0,
        correlation: agentStepId,
        payload: { messageId: messageId ?? null, fullResponse },
      })
    } catch (journalError) {
      logger.debug(
        { error: journalError, agentId: agentState.agentId },
        'Failed to append llm_response to run journal (non-fatal)',
      )
    }
  }

  // Credit broker/owned mutations for concurrent-instance gate isolation.
  // processStream mutates agentState.messageHistory in its finally, but the
  // step-local toolResults array is the authoritative post-stream set of
  // confirmed tool outputs for this step.
  publishSelfMutatedPaths({
    agentState,
    toolResults: newToolResults,
  })

  // Single step-scoped task-memory commit for this agent's own reads/edits.
  // The tool executor only derives and buffers evidence per result (model tool
  // calls in one step run concurrently), so this is the one writer for the
  // step: no two calls can derive the same revision, and the whole-memory
  // normalize+checksum runs once per step instead of once per tool result.
  try {
    const nextTaskMemory = flushBufferedToolEvidenceIntoTaskMemory({
      owner: agentState,
      current: agentState.taskMemory,
      workspaceState: agentState.workspaceState,
    })
    // Identity result means every derived entry was already stored, so the
    // commit was skipped and assigning would be a no-op write.
    if (nextTaskMemory && nextTaskMemory !== agentState.taskMemory) {
      agentState.taskMemory = nextTaskMemory
    }
  } catch (error) {
    // Best-effort bookkeeping: recording evidence must never fail the step.
    logger.debug(
      { error, agentId: agentState.agentId },
      'Failed to record buffered tool evidence in task memory',
    )
  }

  agentState.messageHistory = expireMessages(
    agentState.messageHistory,
    'agentStep',
  )

  // Handle /compact command: replace message history with the summary
  // `/compact [focus]`: the focus text is carried into the compacted summary
  // so later steps keep the area the user asked to preserve.
  const compactRequest = parseCompactCommand(prompt)
  if (compactRequest) {
    // Use the same conversation-summary envelope as automatic compaction and
    // preserve the newest authoritative operational blocks, rather than the
    // first (potentially stale) knowledge-memory block in the transcript.
    const pinnedBlocks = extractPinnedContextBlocks(agentState.messageHistory)
    if (!pinnedBlocks.some((block) => block.startsWith('<knowledge_memory>'))) {
      for (
        let index = agentState.messageHistory.length - 1;
        index >= 0;
        index--
      ) {
        const message = agentState.messageHistory[index]
        if (message.role !== 'user') continue
        const rawText = message.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('\n')
        const plainText = rawText
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
        if (!plainText || parseCompactCommand(plainText)) continue
        const boundedGoal =
          plainText.length <= 2_400
            ? plainText
            : `${plainText.slice(0, 1_900)}...[truncated]...${plainText.slice(-400)}`
        pinnedBlocks.push(
          [
            '<knowledge_memory>',
            'Pinned structured knowledge memory. Preserve verbatim across compaction; this section is not subject to normal budget cutoff.',
            `Goal:\n  ${boundedGoal}`,
            '</knowledge_memory>',
          ].join('\n'),
        )
        break
      }
    }
    const summaryText = [
      '<conversation_summary>',
      'This is a summary of the conversation so far. The original messages have been condensed to save context space.',
      ...(compactRequest.focus
        ? [
            `<compaction_focus>\nThe user compacted with this focus; keep it in view: ${compactRequest.focus}\n</compaction_focus>`,
          ]
        : []),
      '<historical_memory>',
      fullResponse,
      ...pinnedBlocks,
      '</historical_memory>',
      '</conversation_summary>',
      'Previous context compacted into <knowledge_memory>; verify exact live files before editing.',
    ].join('\n\n')
    const compactedMemoryDraft = mergeTaskMemoryDraft(
      agentState.taskMemory,
      deriveTaskMemoryDraftFromMessages({
        messages: agentState.messageHistory,
        workspaceState: agentState.workspaceState,
        fallbackSummary: fullResponse,
      }),
    )
    const nextMemory = commitTaskMemory({
      current: agentState.taskMemory,
      draft: compactedMemoryDraft,
      expectedRevision: agentState.taskMemory?.revision ?? -1,
      now: clock.now(),
    })
    const previousMessages = agentState.messageHistory
    commitArchivedHistoryReplacement({
      state: agentState,
      messages: [userMessage({
        content: withSystemTags(summaryText),
        tags: ['COMPACTED_CONVERSATION'],
        keepDuringTruncation:
          pinnedBlocks.length > 0 || compactRequest.focus !== undefined,
      })],
      memory: nextMemory,
      action: 'semantic_compaction',
      preserveActiveRequestTokens: getSemanticCompactionBudget(agentState.contextWindowTokens).targetBudgetTokens,
      now: clock.now(),
    })
    // The retained ledger describes the still-cached system prompt, which is
    // unchanged by compaction (compaction only shrinks messageHistory, which
    // the ledger never records) — so annotate rather than discard it;
    // /context will show a staleness note.
    if (agentState.contextBudgetLedger) {
      agentState.contextBudgetLedger = annotateLedgerAfterCompaction(
        agentState.contextBudgetLedger,
      )
    }
    params.onManualCompaction?.(previousMessages, agentState)
    logger.debug({ summary: fullResponse }, 'Compacted messages')
  }

  const hasNoToolResults =
    toolCalls.filter(
      (call) => !TOOLS_WHICH_WONT_FORCE_NEXT_STEP.includes(call.toolName),
    ).length === 0 &&
    toolResults.filter(
      (result) => !TOOLS_WHICH_WONT_FORCE_NEXT_STEP.includes(result.toolName),
    ).length === 0 &&
    !hadToolCallError // Tool call errors should also force another step so the agent can retry

  const hasTaskCompleted = toolCalls.some(
    (call) =>
      call.toolName === 'task_completed' || call.toolName === 'end_turn',
  )

  const hasSetOutput = toolCalls.some((call) => call.toolName === 'set_output')

  // If the response is only <think>...</think> tags with no other non-whitespace content,
  // the model was just thinking and should continue rather than end its turn.
  const responseWithoutThinkTags = fullResponse
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/<think>[\s\S]*$/, '')
    .trim()
  // A response is "think only" when the model produced thinking tags and
  // made NO tool calls at all. If any tool was called (even set_output),
  // the model did real work and should not be asked to keep thinking.
  const isThinkOnly =
    toolCalls.length === 0 &&
    hasNoToolResults &&
    responseWithoutThinkTags.length === 0 &&
    fullResponse.trim().length > 0

  // If the agent has the task_completed tool, it must be called to end its turn.
  const requiresExplicitCompletion = getEffectiveAgentToolNames(
    agentTemplate,
    agentState,
  ).includes('task_completed')

  let shouldEndTurn: boolean
  if (requiresExplicitCompletion) {
    // For models requiring explicit completion, only end turn when:
    // - task_completed is called, OR
    // - end_turn is called (backward compatibility)
    shouldEndTurn = hasTaskCompleted
  } else {
    // For other models, also end turn when there are no tool calls
    // Exception: if the response is only <think> tags, continue the turn
    shouldEndTurn = hasTaskCompleted || (hasNoToolResults && !isThinkOnly)
  }

  // Explicit-completion agents (task_completed in the tool list) are never
  // killed for running a long time without completing: a text-only response
  // without task_completed does not count toward anything, gets no nudge, and
  // does NOT end the turn — the turn continues until task_completed, the step
  // cap, a budget, or cancellation ends it. Think-only intent in such a run is
  // likewise just a continue. Only task_completed/end_turn ends the turn for
  // explicit-completion templates.

  // For structured-output agents, once set_output successfully sets the
  // agent's output, the turn should end regardless of other heuristics.
  // This prevents reasoning models from getting stuck in think-only loops
  // after already providing their structured answer.
  // Only apply when the agent doesn't require explicit completion via
  // task_completed, to preserve task_completed semantics.
  if (
    !requiresExplicitCompletion &&
    agentTemplate.outputMode === 'structured_output' &&
    hasSetOutput &&
    agentState.output !== undefined
  ) {
    shouldEndTurn = true
  }

  agentState = {
    ...agentState,
    stepsRemaining:
      agentState.stepsRemaining > 0 && !retainedRead
        ? agentState.stepsRemaining - 1
        : agentState.stepsRemaining,
    agentContext,
    // Apply the step's accumulated cost once, here, on the post-spread object.
    // This avoids the stale-closure mutation bug where late async cost callbacks
    // would mutate the pre-spread object (C2.3).
    creditsUsed: agentState.creditsUsed + stepCreditsUsed,
    directCreditsUsed: agentState.directCreditsUsed + stepCreditsUsed,
    // Apply the step's accumulated cache token counts (P0-3). Same stale-closure
    // avoidance as cost: accumulate in step locals, apply once on the
    // post-spread object so callers always see the full total.
    cacheInputTokens: agentState.cacheInputTokens + stepCacheInputTokens,
    cacheTotalInputTokens:
      agentState.cacheTotalInputTokens + stepCacheRateTotalInputTokens,
    cacheUsageComplete:
      agentState.cacheUsageComplete === true && stepCacheUsageComplete,
  }

  // P1-5: Enforce per-run budgets after accumulation. If either cap is
  // exceeded, end the turn with a budget-exceeded system message so the user
  // sees why the run stopped. Only checked here at the main step-completion
  // return path — the n-param paths above are candidate-generation (returns
  // shouldEndTurn: false) or abort (already ending for a different reason),
  // so budget enforcement there would be redundant or noise.
  // The check + message formatting lives in util/budget-enforcement.ts
  // (single source of truth, unit-tested there).
  const budgetCheck = checkBudgetExceeded(agentState, stepCacheTotalInputTokens)
  if (budgetCheck.exceeded) {
    logger.warn(
      {
        agentId: agentState.agentId,
        reason: budgetCheck.reason,
        creditsUsed: agentState.creditsUsed,
        stepCacheTotalInputTokens,
      },
      'Agent step ended due to budget cap',
    )
    agentState = {
      ...agentState,
      runOutcome: {
        termination: 'budget_exhausted',
        cause: {
          code: `${budgetCheck.reason}_budget`,
          message: budgetCheck.message,
        },
      },
      messageHistory: [
        ...agentState.messageHistory,
        userMessage(withSystemTags(budgetCheck.message)),
      ],
    }
    onResponseChunk(`${budgetCheck.message}\n\n`)
    return {
      agentState,
      fullResponse: budgetCheck.message,
      shouldEndTurn: true,
      messageId: null,
      nResponses: undefined,
    }
  }

  logger.debug(
    {
      iteration: iterationNum,
      agentId: agentState.agentId,
      model,
      promptChars: prompt?.length ?? 0,
      shouldEndTurn,
      duration: Date.now() - startTime,
      fullResponseChars: fullResponse.length,
      messageCount: agentState.messageHistory.length,
      toolCallCount: toolCalls.length,
      toolResultCount: toolResults.length,
      stepCreditsUsed,
      stepCacheInputTokens,
      stepCacheTotalInputTokens,
    },
    `End agent ${agentType} step ${iterationNum} (${userInputId}${prompt ? ` - Prompt: ${prompt.slice(0, 20)}` : ''})`,
  )

  return {
    agentState,
    fullResponse,
    shouldEndTurn,
    toolCallErrorSignature,
    toolCallErrorTools,
    selectorlessReadOnlyErrors,
    ...(params.readPlanRecovery && !toolCalls.some(call => call.toolName === 'read_files') && {
      readPlanRecoveryFailed: recoveryRejection ?? 'the recovery read was not admitted',
    }),
    messageId,
    nResponses: undefined,
  }
}

/**
 * Runs the agent loop.
 *
 * IMPORTANT: This function mutates `params.agentState` in place throughout the
 * run (not just at return time). Fields like `messageHistory`, `systemPrompt`,
 * `toolDefinitions`, `creditsUsed`, and `output` are updated as work progresses
 * so that callers holding a reference to the same object (e.g. the SDK's
 * `sessionState.mainAgentState`) see in-progress work immediately — which
 * matters when an error is thrown mid-run and the normal return path is
 * skipped.
 */
/** Settle-event fields for a skipped or failed runtime pass (memory-context-06). */
function compactionOutcomeFields(
  outcome: RuntimeSemanticCompactionOutcome | undefined,
): { outcome?: 'skipped' | 'failed'; reason?: string } {
  if (!outcome || outcome.outcome === 'completed') return {}
  return { outcome: outcome.outcome, reason: outcome.reason }
}

export async function loopAgentSteps(
  params: {
    addAgentStep: AddAgentStepFn
    agentState: AgentState
    agentType: string
    clearUserPromptMessagesAfterResponse?: boolean
    receiveRunSteering?: AgentRuntimeDeps['receiveRunSteering']
    agentMailbox?: AgentRuntimeDeps['agentMailbox']
    backgroundAgentLifecycle?: AgentRuntimeDeps['backgroundAgentLifecycle']
    clientSessionId: string
    content?: Array<TextPart | ImagePart>
    costMode?: string
    fileContext: ProjectFileContext
    finishAgentRun: FinishAgentRunFn
    resolveRunOutcome?: AgentRuntimeDeps['resolveRunOutcome']
    getCompactionRecoveryPlan?: AgentRuntimeDeps['getCompactionRecoveryPlan']
    contextPlannerMode?: ContextPlannerMode
    /** Host-selected continuation scope, never taken from a model tool argument. */
    contextPlannerScope?: string
    contextPlannerInputOrigin?: 'user' | 'plan-link'
    localAgentTemplates: Record<string, AgentTemplate>
    logger: Logger
    parentSystemPrompt?: string
    parentTools?: ToolSet
    /** Runtime-owned editor; present only in an authorized in-process pruner child. */
    compactionEditor?: CompactionEditor
    prompt: string | undefined
    signal: AbortSignal
    spawnParams: Record<string, any> | undefined
    startAgentRun: StartAgentRunFn
    userId: string | undefined
    userInputId: string
    agentTemplate?: AgentTemplate
    /** Host-selected root-only result contract, never inherited as child output authority. */
    runOutputSchema?: Record<string, unknown>
    // P2-3: Mid-turn checkpoint. When provided, the loop invokes this callback
    // with a snapshot of the main agent's state after each step boundary,
    // time-throttled (default 30s) so a crashed/killed session can resume
    // mid-turn from the last checkpoint rather than losing all in-flight work.
    // Only fired for the main agent loop (callers only pass this for the top-
    // level run); subagent loops leave this undefined.
    onCheckpoint?: (agentState: AgentState) => void
    /** Exact interrupted-turn re-entry; refused unless a replay prefix can be verified. */
    resumeInterruptedTurn?: boolean
    // M4.1: Maximum context tokens before auto-pruning triggers. When
    // contextTokenCount exceeds this threshold, the loop proactively trims
    // message history via trimMessagesToFitTokenLimit. Defaults to 190k.
    maxContextLength?: number
    // Optional cap on structured-output corrections. When omitted, reviewers
    // get two retries and other agents remain bounded by the configured step
    // cap or cancellation. A positive integer overrides that default.
    maxMissingOutputRetries?: number
    checkSpecialistReadGaps?: AgentRuntimeDeps['checkSpecialistReadGaps']
    resolveModelContextWindow?: (params: {
      agentId?: string
      model?: string
    }) => number | undefined
    /** Legacy hook retained for callers; an unverified journal cannot invoke it. */
    resumeDriver?: (report: RunResumeReport) => Promise<unknown>
    // P2-T2b linkage thread from the background spawn path: present only for
    // BACKGROUND children of a journaled run. The background launch site
    // (spawn-agents.ts) journals its durable intent under the PARENT runId with
    // correlation = jobId because the childRunId is not known until THIS loop
    // mints it via startAgentRun — so the child itself journals the
    // job -> childRunId linkage at the mint site below, which is what
    // resumeBackgroundFromOwnJournal reads back to reconstruct the pre-crash
    // stream. Additive-optional: omitted (the default, i.e. every foreground
    // child and every unjournaled parent) appends nothing.
    backgroundJobLink?: { jobId: string; parentRunId: string }
    /** Requests re-entry into this run ID; the ID alone is not replay authority. */
    pinnedRunId?: string
  } & ParamsExcluding<typeof additionalToolDefinitions, 'agentTemplate'> &
    ParamsExcluding<
      typeof runProgrammaticStep,
      | 'agentState'
      | 'onCostCalculated'
      | 'prompt'
      | 'runId'
      | 'stepNumber'
      | 'stepsComplete'
      | 'system'
      | 'template'
      | 'toolCallParams'
      | 'tools'
    > &
    ParamsExcluding<typeof getAgentTemplate, 'agentId'> &
    ParamsExcluding<
      typeof getAgentPrompt,
      | 'agentTemplate'
      | 'promptType'
      | 'agentTemplates'
      | 'additionalToolDefinitions'
    > &
    ParamsExcluding<
      typeof getMCPToolData,
      'toolNames' | 'mcpServers' | 'writeTo'
    > &
    ParamsExcluding<StartAgentRunFn, 'agentId' | 'ancestorRunIds'> &
    ParamsExcluding<
      FinishAgentRunFn,
      'runId' | 'status' | 'totalSteps' | 'directCredits' | 'totalCredits'
    > &
    ParamsExcluding<
      typeof runAgentStep,
      | 'additionalToolDefinitions'
      | 'agentState'
      | 'agentTemplate'
      | 'memoryContextMessages'
      | 'prompt'
      | 'readFilesRecovery'
      | 'readPlanRecovery'
      | 'runId'
      | 'spawnParams'
      | 'system'
      | 'tools'
    > &
    ParamsExcluding<
      AddAgentStepFn,
      | 'agentRunId'
      | 'stepNumber'
      | 'credits'
      | 'childRunIds'
      | 'messageId'
      | 'status'
      | 'startTime'
    >,
): Promise<{
  agentState: AgentState
  output: AgentOutput
}> {
  const {
    addAgentStep,
    agentState: initialAgentState,
    agentType,
    clearUserPromptMessagesAfterResponse = true,
    clientSessionId,
    content,
    fileContext,
    finishAgentRun,
    localAgentTemplates,
    logger,
    parentSystemPrompt,
    parentTools,
    prompt,
    signal,
    spawnParams,
    startAgentRun,
    userId,
    userInputId,
    clientEnv,
    ciEnv,
    onCheckpoint,
    onResponseChunk,
    resumeInterruptedTurn,
    maxContextLength: requestedMaxContextLength,
    resolveModelContextWindow,
  } = params
  // A clean retained suffix is not a reconstruction of this generator or
  // proof that earlier effects are present. Until an admitted verifier
  // supplies that proof, neither exact return path may enter live work.
  if (resumeInterruptedTurn || params.pinnedRunId !== undefined) {
    throw unverifiedRunReplayRefusal(
      params.journalReader,
      params.pinnedRunId ?? initialAgentState.runId,
    )
  }

  let agentTemplate = params.agentTemplate
  if (!agentTemplate) {
    agentTemplate =
      (await getAgentTemplate({
        ...params,
        agentId: agentType,
      })) ?? undefined
  }

  if (!agentTemplate) {
    throw new Error(`Agent template not found for type: ${agentType}`)
  }
  const contextPlannerMode = !initialAgentState.parentId && initialAgentState.ancestorRunIds.length === 0 &&
    agentTemplate.programmaticConfig?.base2TurnContext === true
    ? (params.contextPlannerMode ?? 'legacy') : 'legacy'
  const contextCaps = [
    requestedMaxContextLength,
    agentTemplate.programmaticConfig?.base2TurnContext === true ? spawnParams?.maxContextLength : undefined,
  ].filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 1)
  const maxContextLength = contextCaps.length ? Math.floor(Math.min(...contextCaps)) : undefined
  const runOutputContract =
    params.runOutputSchema !== undefined &&
    initialAgentState.ancestorRunIds.length === 0
      ? captureRunOutputSchema(params.runOutputSchema)
      : undefined
  if (runOutputContract) {
    agentTemplate = {
      ...agentTemplate,
      outputMode: 'structured_output',
      outputSchema: runOutputContract.validator,
      toolNames: [...new Set([...agentTemplate.toolNames, 'set_output'])],
      programmaticToolNames: agentTemplate.programmaticToolNames?.filter(
        (name) => name !== 'set_output',
      ),
    }
    if (!resumeInterruptedTurn) {
      initialAgentState.output = undefined
      initialAgentState.lastSetOutputError = undefined
    }
  }
  initialAgentState.stepsRemaining = selectAgentStepBudget(
    initialAgentState.stepsRemaining,
    agentTemplate.maxSteps,
    initialAgentState.ancestorRunIds.length > 0,
  )
  prepareUnlockedToolTiersForTurn({
    agentState: initialAgentState,
    agentTemplate,
    resumeInterruptedTurn,
  })
  // Resolve the injectable clock once at the loop entry (mirrors runAgentStep)
  // so replay (P2-T2) can reproduce persisted-state timestamps deterministically.
  const clock = params.clock ?? realClock
  const resolvedModelContextWindow = resolveModelContextWindow?.({
    agentId: agentTemplate.id,
    model: agentTemplate.model,
  })
  // Seed the state before the first programmatic step. The context-pruner runs
  // before the first LLM request, so waiting for the streaming callback would
  // make the first compaction use the legacy fallback even for 500k/1M models.
  // A supervised child receives its window pre-resolved in the transport slice
  // and has no bridged resolver dep; do not clobber that rehydrated seed with
  // undefined.
  if (resolvedModelContextWindow !== undefined) {
    initialAgentState.contextWindowTokens = resolvedModelContextWindow
  }
  reconcileInterruptedLedgerSpawns(initialAgentState, clock.now())
  reconcileInterruptedPathLeases(initialAgentState, clock.now())
  // Discovery shard claims are durable parent state too: a shard left 'active'
  // by an interrupted spawn would otherwise make claimDiscoveryShard throw for
  // that question forever, failing the whole spawn batch. Nothing of THIS run
  // is in flight yet here, so an 'active' shard belongs to a previous turn.
  initialAgentState.discoveryCoverage = reconcileInterruptedDiscoveryShards(
    initialAgentState.discoveryCoverage,
    clock.now(),
  )
  if (
    !initialAgentState.orchestrationLedger?.events.some(
      (event) =>
        event.type === 'model_selected' &&
        event.runId === (initialAgentState.runId ?? initialAgentState.agentId),
    )
  ) {
    appendOrchestrationEvent({
      state: initialAgentState,
      now: clock.now(),
      event: {
        type: 'model_selected',
        runId: initialAgentState.runId ?? initialAgentState.agentId,
        agentType: agentTemplate.id,
        model: agentTemplate.model,
        contextWindowTokens: resolvedModelContextWindow,
        reason:
          'Resolved from the configured agent/model route before the first programmatic step.',
        workspaceRevision: initialAgentState.workspaceState?.revision,
        workspaceSnapshotId: initialAgentState.workspaceState?.snapshotId,
      },
    })
  }
  reconcileInterruptedBackgroundAgentIntents(
    initialAgentState,
    clock.now(),
    params.journalReader,
  )
  // A new turn may inspect older work without continuing it. In particular,
  // never launch an interrupted child or append its respawn marker based on
  // a retained journal suffix alone.
  if (params.journalReader && initialAgentState.runId) {
    try {
      const report = buildRunResumeReport({
        reader: params.journalReader,
        runId: initialAgentState.runId,
        intents: initialAgentState.backgroundAgentJobs,
      })
      if (!isRunResumeReportClean(report)) {
        logger.warn(
          { resumeReport: report },
          'Previous work remains in the journal; no automatic replay was performed',
        )
      }
    } catch {
      // A new turn does not depend on that prior journal or its logger.
    }
  }

  // These outcomes belong to this run. Action history remains available after
  // recovery; a previous turn's terminal reason or oracle cannot settle it.
  initialAgentState.runOutcome = undefined
  initialAgentState.executionRecovery = { staleRefusals: 0 }
  initialAgentState.taskAcceptance = { status: 'unknown' }
  const previousContextRunId = initialAgentState.runId
  const retainedReadRunIds = Array.isArray(initialAgentState.retainedTranscriptRuns)
    ? initialAgentState.retainedTranscriptRuns.slice(-MAX_RETAINED_READ_RUNS) : []
  const runId = await startAgentRun({
    ...params,
    agentId: agentTemplate.id,
    ancestorRunIds: initialAgentState.ancestorRunIds,
  })
  if (!runId) {
    throw new Error('Failed to start agent run')
  }
  initialAgentState.runId = runId

  // Prepare every actor independently after the host has registered its identity.
  // Source selection is host metadata, not knowledge or execution/read authority.
  const actor = {
    runId,
    rootRunId: initialAgentState.ancestorRunIds[0] ?? runId,
    agentId: initialAgentState.agentId,
  }
  const resolvedMemoryAuthority = await params.resolveMemoryAuthority?.({
    actor,
    userInputId,
  })
  const selectedMemoryAuthority =
    resolvedMemoryAuthority === undefined
      ? undefined
      : MemoryAuthorityModeSchema.parse(resolvedMemoryAuthority)
  if (selectedMemoryAuthority !== undefined) {
    // The SDK freshly prepares the root through its coordinator. Descendants
    // never acquire content or source selection from inherited/restored fields.
    const rootAuthority =
      initialAgentState.ancestorRunIds.length === 0 &&
      initialAgentState.memoryAuthority?.userInputId ===
        userInputId.slice(0, 128) &&
      initialAgentState.memoryAuthority.requested === selectedMemoryAuthority
        ? initialAgentState.memoryAuthority
        : undefined
    const rootKnowledge =
      rootAuthority && selectedMemoryAuthority === 'sqlite-v2-opt-in'
        ? MemoryTurnContextV2Schema.safeParse(initialAgentState.memoryV2Context)
        : undefined
    initialAgentState.memoryV2Context =
      rootKnowledge?.success &&
      rootKnowledge.data.userInputId === userInputId.slice(0, 128)
        ? rootKnowledge.data.result.historicalContext.length > 0
          ? {
              ...rootKnowledge.data,
              result: {
                ...rootKnowledge.data.result,
                historicalContext: [],
              },
            }
          : rootKnowledge.data
        : undefined
    initialAgentState.memoryAuthority = {
      ...rootAuthority,
      schemaVersion: 1,
      userInputId: userInputId.slice(0, 128),
      requested: selectedMemoryAuthority,
      active:
        selectedMemoryAuthority === 'sqlite-v2-opt-in'
          ? 'sqlite-v2-opt-in'
          : 'json-v1',
      fallbackOccurred: false,
      reason:
        rootAuthority?.reason ??
        (selectedMemoryAuthority === 'json-v1'
          ? 'json-v1-selected'
          : selectedMemoryAuthority === 'shadow-v2'
            ? 'shadow-v2-selected'
            : undefined),
      v1CompatibilityShadowAvailable:
        initialAgentState.taskMemory !== undefined,
      v1Import: rootAuthority?.v1Import ?? { status: 'not-required' },
    }
  }
  // A restored packet cannot confer current knowledge or execution authority.
  initialAgentState.repositoryContext = undefined
  // This emitted-record accumulator belongs to the current root turn, not prior saved state.
  initialAgentState.memoryV2EmittedObservationIds = []
  initialAgentState.memoryV2EmittedQueryIds = []
  initialAgentState.memoryReuse = undefined
  initialAgentState.memoryUsageTurn = undefined
  const archiveReferenceContextPromise = prepareArchiveReferenceContext({
    state: initialAgentState,
    actor,
    userInputId,
    read: params.readContextArchiveBodyPage,
    signal,
  })
  const contextRequest = {
    actor,
    agentType: agentTemplate.id,
    userInputId,
    query: prompt ?? '',
  }
  const prepareContext = params.prepareRepositoryContext
  let checkVisibility: ReturnType<typeof repositoryVisibility>
  let withholdPlaybooks = false
  const applyContext = (state: AgentState, packet: AgentState['repositoryContext']) => {
    state.repositoryContext = packet
    // A failed visibility check withholds recall without disabling tool gates.
    withholdPlaybooks = !packet || packet.reasons.includes('procedure-load-failed')
    if (!packet) {
      state.memoryV2Context = undefined
      return
    }
    if (!withholdPlaybooks || packet.playbooks.length) state.playbookContext = packet.playbooks
    state.playbookApplicability = packet.applicability
    const knowledge = packetKnowledge(packet)
    // A coordinator result prepared earlier may belong to another revision.
    if (packet.visibilityRevision !== undefined) state.memoryV2Context = undefined
    if (knowledge && (selectedMemoryAuthority === undefined || selectedMemoryAuthority === 'sqlite-v2-opt-in')) {
      state.memoryV2Context = knowledge
      if (selectedMemoryAuthority !== undefined) {
        state.memoryAuthority!.reason = undefined
      } else {
        state.memoryAuthority = {
          schemaVersion: 1,
          userInputId: userInputId.slice(0, 128),
          requested: 'sqlite-v2-opt-in',
          active: 'sqlite-v2-opt-in',
          fallbackOccurred: false,
          v1CompatibilityShadowAvailable: state.taskMemory !== undefined,
          v1Import: { status: 'not-required' },
        }
      }
    }
  }
  if (prepareContext) {
    try {
      const packet = await prepareContext(contextRequest)
      if (typeof packet === 'number') {
        checkVisibility = repositoryVisibility(prepareContext, contextRequest, packet)
      } else if (packet && matchesRepositoryActor(packet, contextRequest)) {
        checkVisibility = repositoryVisibility(prepareContext, contextRequest, packet)
        applyContext(initialAgentState, packet)
        logger.debug(
          { actor, ...packet.metrics, freshness: packet.freshness },
          'Repository context prepared for actor',
        )
      }
    } catch (error) {
      if (selectedMemoryAuthority === 'sqlite-v2-opt-in') applyContext(initialAgentState, undefined)
      logger.warn(
        { error, runId },
        'Repository context unavailable; continuing with exact source tools',
      )
    }
  }
  const revalidateContext = async (state: AgentState, attemptSignal = signal) => {
    if (!checkVisibility) return false
    const fresh = await checkVisibility(attemptSignal)
    if (fresh === undefined) return false
    if (!fresh) logger.warn({ runId }, 'Memory visibility unconfirmed, withholding actor context')
    applyContext(state, fresh ?? undefined)
    // A budget check may have cloned the state. A failed attempt can resume
    // from the outer state and must see the same basis as this attempt.
    if (state !== initialAgentState) applyContext(initialAgentState, fresh ?? undefined)
    return true
  }

  const archiveReferenceContext = await archiveReferenceContextPromise

  // P2-T2b: a BACKGROUND child journals its own job -> childRunId linkage under
  // the PARENT runId. The launch-time intent (spawn-agents.ts) could only
  // correlate on jobId because THIS site is where the childRunId first exists;
  // recording it here is what lets a later resume find the child's own journal
  // stream (findBackgroundChildLinkage in util/background-resume.ts). The
  // correlation stays jobId — NOT the childRunId — so a background child never
  // enters planChildResume's foreground child-resume plan (a parent spawn with
  // a childRunId correlation would be re-driven as a foreground child).
  // Fail-open like every other journal write point: a journaling outage must
  // never fail the run. Guarded on backgroundJobLink so foreground children,
  // inline agents, and every unjournaled parent append nothing.
  if (params.backgroundJobLink && params.journalWriter) {
    try {
      params.journalWriter.append(params.backgroundJobLink.parentRunId, {
        eventType: 'spawn',
        stepNumber: 0,
        correlation: params.backgroundJobLink.jobId,
        payload: {
          backgroundLink: true,
          jobId: params.backgroundJobLink.jobId,
          childRunId: runId,
          agentType: agentTemplate.id,
        },
      })
    } catch (journalError) {
      logger.debug(
        { error: journalError, runId, jobId: params.backgroundJobLink.jobId },
        'Failed to append background job linkage to run journal (non-fatal)',
      )
    }
  }

  // Agent/run correlation stamped on every compaction event this loop emits.
  // `loopAgentSteps` runs for the root turn, for foreground subagents, and for
  // inline agents, so a consumer that renders live compaction state as
  // root-level UI needs to tell those apart: `ancestorRunIds` is empty only for
  // the root run. Snapshotted once (and copied, since the loop mutates agent
  // state in place) so every event of this run carries the same identity.
  const compactionCorrelation = {
    runId,
    agentId: initialAgentState.agentId,
    ancestorRunIds: [...initialAgentState.ancestorRunIds],
  }

  const receiveRunSteering =
    resumeInterruptedTurn || params.pinnedRunId || params.executionHostOperation
      ? undefined
      : params.receiveRunSteering
  const steeringActor = {
    runId,
    rootRunId: initialAgentState.ancestorRunIds[0] ?? runId,
    agentId: initialAgentState.agentId,
  }

  const mailbox = params.agentMailbox
  const inboxCapability = await mailbox?.({ op: 'capabilities', actor: steeringActor })
  const inboxEnabled = inboxCapability?.enabled === true
  if (inboxEnabled || agentTemplate.toolNames.includes('agent_inbox')) {
    // Authenticated run-local capability, not a template/restore assertion.
    // Keep explicit legacy tool configurations on hosts without an inbox.
    agentTemplate = {
      ...agentTemplate,
      toolNames: [
        ...agentTemplate.toolNames.filter((name) =>
          name !== 'agent_inbox' && !(inboxEnabled && name === 'check_background_agent')),
        ...(inboxEnabled ? ['agent_inbox' as const] : []),
      ],
    }
  }

  // Live compaction status is announced before a programmatic step and settled
  // after the compaction branches. This flag is run-scoped rather than
  // per-iteration so an exception between the two (a provider crash, a
  // step-cap throw, a cancellation) can still report the terminal state on the
  // way out, instead of leaving a consumer with a pending compaction card that
  // its session persistence would replay forever. The settle carries this run's
  // correlation, so it can only ever settle the pending state this run started.
  let unsettledCompactionStart = false
  // Highest progress percent already reported for the CURRENT announced pass.
  // Declared alongside the pending flag because the two are settled together.
  let lastCompactionProgressPercent = 0
  // Outcome of either a runtime- or generator-driven inline pruner for the
  // CURRENT announced pass, so skips and failures are not silent no-ops.
  let pendingCompactionOutcome: RuntimeSemanticCompactionOutcome | undefined
  const settleCompactionStatus = () => {
    if (!unsettledCompactionStart) return
    unsettledCompactionStart = false
    // A later pass in this same run announces its own progress from 0 again.
    lastCompactionProgressPercent = 0
    const outcome = pendingCompactionOutcome
    pendingCompactionOutcome = undefined
    onResponseChunk({
      type: 'context_compaction_status',
      state: 'settled',
      ...compactionCorrelation,
      ...compactionOutcomeFields(outcome),
    })
  }

  // Best-effort progress inside an announced pass, carrying this run's own
  // correlation so it can only ever advance the card this run opened. The
  // pruner reports no total, so the percent is a deterministic milestone
  // estimate rather than a measurement: it is clamped to 0..100 and forced
  // monotonic here, because the inline spawn path emits activity ticks for the
  // same pass and an 'applying' milestone can otherwise be undercut by a late
  // tick. Gated on `unsettledCompactionStart` so nothing is emitted outside an
  // announced pass (a suppressed or below-trigger iteration stays silent, just
  // as it emits neither half of the status pair). Purely telemetry: it never
  // gates or aborts a pass.
  const emitCompactionProgress = (
    phase: 'analyzing' | 'summarizing' | 'applying',
    percent: number,
    extra?: { contextTokens?: number; targetBudgetTokens?: number },
  ) => {
    if (!unsettledCompactionStart) return
    const next = Math.max(
      lastCompactionProgressPercent,
      Math.min(100, Math.max(0, Math.round(percent))),
    )
    lastCompactionProgressPercent = next
    onResponseChunk({
      type: 'context_compaction_progress',
      ...compactionCorrelation,
      phase,
      percent: next,
      ...extra,
    })
  }

  let currentAgentState: AgentState = initialAgentState
  const contextWorkScope = params.contextPlannerScope ?? 'conversation'
  let activeContextWork = contextPlannerMode === 'legacy' ? undefined : restoreActiveContextWork(initialAgentState.activeContextWork, contextWorkScope)
  const acceptContextWorkInput = (text: string, source: ContextInputSource) => {
    if (contextPlannerMode === 'legacy') return
    activeContextWork = applyTrustedContextInput(activeContextWork, { scope: contextWorkScope, text, source })
    if (contextPlannerMode === 'active') currentAgentState.activeContextWork = activeContextWork
  }
  let totalSteps = params.readPlanStepOffset?.(runId) ?? 0
  let system = initialAgentState.systemPrompt ?? ''

  const finalizeRun = async () => {
    if (
      runOutputContract &&
      (!currentAgentState.runOutcome ||
        currentAgentState.runOutcome.termination === 'completed') &&
      (currentAgentState.lastSetOutputError !== undefined ||
        !runOutputContract.validator.safeParse(currentAgentState.output)
          .success)
    ) {
      currentAgentState.runOutcome = {
        termination: 'failed',
        cause: {
          code: 'output_schema_invalid',
          message:
            'The run ended without a confirmed structured output matching the selected output schema.',
        },
      }
      currentAgentState.taskAcceptance = { status: 'unknown' }
    }
    currentAgentState.runOutcome ??= { termination: 'completed' }
    currentAgentState.runOutcome =
      (await params.resolveRunOutcome?.({
        runId,
        ancestorRunIds: currentAgentState.ancestorRunIds,
        outcome: currentAgentState.runOutcome,
      })) ?? currentAgentState.runOutcome
    if (
      currentAgentState.runOutcome.termination === 'cancelled' ||
      currentAgentState.runOutcome.termination === 'deadline_exhausted'
    ) {
      currentAgentState.taskAcceptance = { status: 'unknown' }
    }
    currentAgentState.taskAcceptance ??= { status: 'unknown' }
    const { termination, cause } = currentAgentState.runOutcome
    const status = runStatusFromOutcome(currentAgentState.runOutcome)
    if (currentAgentState.runId && params.journalWriter) {
      try {
        params.journalWriter.append(currentAgentState.runId, {
          eventType: 'step_boundary',
          stepNumber: totalSteps,
          correlation: runId,
          payload: {
            status: termination,
            terminal: true,
            runOutcome: currentAgentState.runOutcome,
            taskAcceptance: currentAgentState.taskAcceptance,
            actionOutcomes: currentAgentState.actionOutcomes ?? [],
          },
        })
      } catch (journalError) {
        logger.debug(
          { error: journalError, runId },
          'Failed to append terminal step_boundary to run journal (non-fatal)',
        )
      }
    }
    try {
      await finishAgentRun({
        ...params,
        runId,
        status,
        runOutcome: currentAgentState.runOutcome,
        taskAcceptance: currentAgentState.taskAcceptance,
        totalSteps,
        directCredits: currentAgentState.directCreditsUsed,
        totalCredits: currentAgentState.creditsUsed,
        ...(cause ? { errorMessage: cause.message } : {}),
      })
    } catch (finishError) {
      logger.warn(
        { error: finishError, runId, status },
        'Failed to finalize agent run (non-fatal)',
      )
    }
  }

  // Setup and the step loop share one terminal outcome and cleanup path.
  // Cancellation during MCP discovery must settle the already started run.
  try {
    signal.throwIfAborted()
    // Share the in-flight publication snapshot between prompt and schema.
    // Keep only the current tier scope, never a previous or parent's grant.
    let cachedAdditionalToolDefinitions:
      | { tiersKey: string; defs: Promise<CustomToolDefinitions> }
      | undefined
    const createAdditionalToolDefinitionsWithCache = (
      getAgentState: () => Pick<
        AgentState,
        'unlockedToolTiers' | 'agentId' | 'ancestorRunIds'
      >,
    ) => {
      return async () => {
        signal.throwIfAborted()
        const agentState = getAgentState()
        const tiersKey = JSON.stringify(agentState.unlockedToolTiers ?? null)
        if (cachedAdditionalToolDefinitions?.tiersKey !== tiersKey) {
          const snapshot = {
            tiersKey,
            defs: additionalToolDefinitions({
              ...params,
              agentTemplate,
              agentState,
              signal,
              executionActor: {
                runId,
                rootRunId: agentState.ancestorRunIds[0] ?? runId,
                agentId: agentState.agentId,
              },
            }),
          }
          cachedAdditionalToolDefinitions = snapshot
          void snapshot.defs.catch(() => {
            if (cachedAdditionalToolDefinitions === snapshot)
              cachedAdditionalToolDefinitions = undefined
          })
        }
        const defs = await cachedAdditionalToolDefinitions.defs
        signal.throwIfAborted()
        return defs
      }
    }
    const additionalToolDefinitionsForPrompt =
      createAdditionalToolDefinitionsWithCache(() => initialAgentState)
    const base2TurnContextEnabled =
      agentTemplate.programmaticConfig?.base2TurnContext === true

    // Initialize message history with user prompt and instructions on first iteration
    // Keep the new user message out of persisted state until the existing
    // commit point, but make it visible while rendering task-sensitive prompt
    // placeholders. Interrupted turns already have their original prompt in
    // messageHistory and must not synthesize a replacement.
    const hasUserMessage =
      !resumeInterruptedTurn &&
      Boolean(
        prompt ||
        (spawnParams && Object.keys(spawnParams).length > 0) ||
        (content && content.length > 0),
      )
    const currentUserMessage: Message | undefined = hasUserMessage
      ? {
          role: 'user',
          content: buildUserMessageContent(prompt, spawnParams, content),
          tags: ['USER_PROMPT'],
          sentAt: clock.now(),
          keepDuringTruncation: true,
        }
      : undefined
    const promptFacingAgentState = currentUserMessage
      ? {
          ...initialAgentState,
          messageHistory: [
            ...initialAgentState.messageHistory,
            currentUserMessage,
          ],
        }
      : initialAgentState
    const additionalSystemPrompt = getAdditionalSystemPrompt(prompt)

    // Generate the system prompt once for this turn, using the parent's when allowed.
    // M1-T3: Per-turn context-budget ledger. It is created lazily, only inside
    // the system-prompt rebuild branch below, so inherited prompts and valid
    // interrupted-turn cache hits do not allocate a ledger that would be
    // discarded unused. When created, it is built before system-prompt
    // assembly so formatPrompt placeholder builders record the blocks they
    // inject into it.
    let contextBudgetLedger: ContextBudgetLedger | undefined
    // True only when the rendered system prompt changes or no prior ledger
    // exists. Ordinary turns re-render with current inputs, but an identical
    // result still describes the existing ledger and should not replace it.
    // Resolve against this actor's registry once; each tier projects the same
    // targets onto its own provider ToolSet and dispatch retains those bindings.
    const modelSpawnCatalog = await resolveModelSpawnCatalog({
      ...params,
      spawnableAgents: agentTemplate.spawnableAgents,
      spawnableAgentToolMode: agentTemplate.spawnableAgentToolMode,
      agentTemplates: localAgentTemplates,
    })
    const spawnableAgentTypes = modelSpawnCatalog.targets.map(({ agentType }) => agentType)

    let builtSystemPromptThisTurn = false
    const systemPromptTemplateIdentity = createHash('sha256')
      .update(
        JSON.stringify([
          agentType,
          agentTemplate.id,
          agentTemplate.systemPrompt,
          agentTemplate.displayName || 'Unknown Agent',
        ]),
      )
      .digest('hex')
    if (agentTemplate.inheritParentSystemPrompt && parentSystemPrompt) {
      system = parentSystemPrompt
      initialAgentState.systemPromptTemplateIdentity = undefined
    } else if (
      // An interrupted turn must keep the prompt it started with. Reuse only
      // a saved prompt bound to this exact template; legacy/mismatched prompts
      // are rebuilt from the restored history below.
      resumeInterruptedTurn &&
      initialAgentState.systemPrompt &&
      initialAgentState.agentType === agentType &&
      initialAgentState.systemPromptTemplateIdentity ===
        systemPromptTemplateIdentity
    ) {
      system = initialAgentState.systemPrompt
    } else {
      builtSystemPromptThisTurn = true
      // M1-T3: Create the ledger only on this rebuild turn.
      contextBudgetLedger = createBudgetLedger({
        windowTokens: getEffectiveContextLimits(
          initialAgentState.contextWindowTokens,
          maxContextLength,
        ).statusWindowTokens,
      })
      const systemPrompt = await getAgentPrompt({
        ...params,
        agentTemplate,
        agentState: promptFacingAgentState,
        promptType: { type: 'systemPrompt' },
        modelSpawnCatalog,
        agentTemplates: localAgentTemplates,
        additionalToolDefinitions: additionalToolDefinitionsForPrompt,
        ledger: contextBudgetLedger,
      })
      system = systemPrompt ?? ''
      builtSystemPromptThisTurn =
        system !== initialAgentState.systemPrompt ||
        initialAgentState.contextBudgetLedger === undefined
    }

    // Build the child's own native spawning surface even when its provider
    // order can be aligned with the parent.
    const agentTools = await buildAgentToolSet({
      ...params,
      modelSpawnCatalog,
      spawnableAgents: spawnableAgentTypes,
      spawnableAgentToolMode: agentTemplate.spawnableAgentToolMode,
      agentTemplates: localAgentTemplates,
    })

    // Build the effective ToolSet from the current agent state. Base2's
    // handleSteps publishes `unlockedToolTiers` under progressive tool
    // disclosure, so the tool surface is rebuilt per LLM step (below) to pick
    // up newly unlocked tiers. For all other agents, default-off templates, or
    // canary-off with stale persisted unlocks, getEffectiveAgentToolNames leaves
    // the template's full list unchanged (progressive filtering only when the
    // canary is not explicitly off and unlocks are non-empty).
    //
    // Tool *execution* (processStream → executeToolCall) still gates permission
    // via getEffectiveAgentToolNames(agentTemplate) without agentState. Project
    // the progressive surface onto a per-step template.toolNames so unlocked
    // model tools are accepted and still-locked tools stay rejected at execute
    // time without changing the tool-executor signature.
    const reviewerOutputSchema = agentTemplate.programmaticConfig?.nativeReviewerOutput === true
      ? agentTemplate.outputSchema : undefined
    const reviewAssignment = reviewerOutputSchema && initialAgentState.ancestorRunIds.length === 1
      ? getSpecialistReviewAssignment(params.spawnParams) : undefined
    // Assigned specialists receive the parent's scoped diff as data. Manual
    // reviews retain the ordinary bundle tool; direct source reads stay local.
    const effectiveNames = (state: AgentState) => {
      const names = getEffectiveAgentToolNames(agentTemplate, state)
      return reviewAssignment ? names.filter(name => name !== 'get_change_review_bundle') : names
    }
    const projectEffectiveAgentTemplate = (
      state: AgentState,
    ): AgentTemplate => {
      const effectiveToolNames = effectiveNames(state)
      if (
        effectiveToolNames.length === agentTemplate.toolNames.length &&
        effectiveToolNames.every(
          (name, index) => name === agentTemplate.toolNames[index],
        )
      ) {
        return agentTemplate
      }
      return {
        ...agentTemplate,
        toolNames: effectiveToolNames,
      }
    }
    const buildTools = async (state: AgentState): Promise<ToolSet> => {
      const nextTools = await getToolSet({
        agentId: agentTemplate.id,
        reviewerOutputSchema,
        toolNames: modelToolNamesWithSpawnCatalog(effectiveNames(state), modelSpawnCatalog),
        additionalToolDefinitions: createAdditionalToolDefinitionsWithCache(() => state),
        agentTools,
        skills: fileContext.skills ?? {},
        spawnableAgentTypes,
      })
      bindModelSpawnCatalog(nextTools, modelSpawnCatalog)
      if (
        agentTemplate.programmaticConfig?.planOnly !== true &&
        Object.keys(agentTemplate.mcpServers ?? {}).length === 0 &&
        Object.keys(agentTemplate.mcpServerReferences ?? {}).length === 0 &&
        Object.keys(getAdvertisedExternalToolDefinitions(nextTools) ?? {}).length === 0
      ) {
        nativeToolSetOwners.set(nextTools, { runId, agentId: state.agentId })
      }
      return nextTools
    }

    let tools: ToolSet = await buildTools(initialAgentState)
    const useParentToolOrder = Boolean(
      agentTemplate.inheritParentSystemPrompt && parentSystemPrompt && parentTools &&
      canAlignParentToolOrder({ agentState: initialAgentState, childTools: tools, parentTools }),
    )
    if (useParentToolOrder && parentTools) preferToolOrder(tools, parentTools)
    const buildToolHelpMessage = (prepared: ToolSet): Message | undefined => {
      const help = formatEffectiveToolHelp(projectEffectiveToolCatalog(agentTemplate, prepared))
      return help ? userMessage({
        content: withSystemTags(help),
        tags: ['EFFECTIVE_TOOL_HELP'],
        timeToLive: 'agentStep',
      }) : undefined
    }
    let toolHelpMessage = buildToolHelpMessage(tools)
    const instructionsPrompt = await getAgentPrompt({
      ...params,
      agentTemplate,
      agentState: promptFacingAgentState,
      promptType: { type: 'instructionsPrompt' },
      modelSpawnCatalog,
      agentTemplates: localAgentTemplates,
      useParentTools: useParentToolOrder,
      preparedToolNames: Object.keys(tools),
      additionalToolDefinitions: additionalToolDefinitionsForPrompt,
    })
    let effectiveAgentTemplate =
      projectEffectiveAgentTemplate(initialAgentState)
    // Tracks the `unlockedToolTiers` value the current `tools` was built from,
    // so the per-step rebuild below can be skipped when the programmatic step
    // left the tiers unchanged. `undefined` covers every non-base2 agent and
    // the default-off canary (tiers never published), so the default path pays
    // zero added per-step cost.
    let builtUnlockedToolTiers = Array.isArray(
      initialAgentState.unlockedToolTiers,
    )
      ? [...initialAgentState.unlockedToolTiers]
      : initialAgentState.unlockedToolTiers

    // mainPrompt can overwrite agentType before this loop, so bind the
    // retained block itself to the authored template and mode. Its rendered
    // text (including the current catalog/output schema) must also match.
    const ordinaryRoot = !resumeInterruptedTurn &&
      !initialAgentState.parentId && initialAgentState.ancestorRunIds.length === 0
    const templateTag = ordinaryRoot && base2TurnContextEnabled
      ? BASE2_INSTRUCTIONS_TEMPLATE_PREFIX + createHash('sha256').update(JSON.stringify([
          systemPromptTemplateIdentity,
          agentTemplate.instructionsPrompt,
          agentTemplate.stepPrompt,
          agentTemplate.programmaticConfig?.planOnly === true,
          agentTemplate.programmaticConfig?.hasNoValidation === true,
          agentTemplate.toolNames,
        ])).digest('hex')
      : undefined
    const rootInstructions = ordinaryRoot ? reconcileBase2RootInstructions({
      history: initialAgentState.messageHistory,
      rendered: instructionsPrompt,
      templateTag,
      // Built-in workflows keep the usual instruction prompt placement.
      allowReuse: additionalSystemPrompt === undefined,
    }) : undefined

    const initialMessages = buildArray<Message>(
      ...(rootInstructions?.history ?? initialAgentState.messageHistory),

      ((('detachedAgentUnavailable' in params && params.detachedAgentUnavailable === true) ||
        (!!initialAgentState.parentId && !inboxEnabled)) &&
        (agentTemplate.toolNames.includes('spawn_agents') || !!agentTemplate.spawnableAgents?.length)) && userMessage({
        content: withSystemTags('This worker cannot detach background subagents because it does not own an independent execution scope. Use joined spawns (omit background or set false).'),
        tags: ['JOINED_SPAWNS_ONLY'],
        timeToLive: 'userPrompt',
      }),
      inboxCapability?.role === 'lead' && userMessage({
        content: withSystemTags('The operator designated this session as coordination lead. Use agent_inbox to discover linked orchestrators, send scoped handoffs, and use its task operation to offer tracked work only to peers with an Assign grant. Each worker’s operator accepts and starts its assignment; ordinary notes never start a turn. Continue independent work and use terminal assignment receipts to synthesize results. The Lead role alone grants no tools, approvals, workspace rights, or provider access.'),
        tags: ['COORDINATION_LEAD'],
        timeToLive: 'userPrompt',
      }),
      currentUserMessage && [
        currentUserMessage,
        additionalSystemPrompt !== undefined &&
          userMessage(withSystemInstructionTags(additionalSystemPrompt)),
      ],

      !rootInstructions?.reused && instructionsPrompt &&
        userMessage({
          content: instructionsPrompt,
          tags: templateTag ? [INSTRUCTIONS_PROMPT_TAG, templateTag] : [INSTRUCTIONS_PROMPT_TAG],
          keepLastTags: [INSTRUCTIONS_PROMPT_TAG],
        }),
    )
    const currentRequestPart = currentUserMessage?.content[0]
    const base2TurnContextMessage = base2TurnContextEnabled
      ? buildBase2TurnContextMessage({
          agentId: agentTemplate.id,
          fileContext,
          taskText: (currentRequestPart?.type === 'text' ? parseUserMessage(currentRequestPart.text) : undefined) ?? prompt ?? '',
          now: clock.now(),
          logger,
          ledger: contextBudgetLedger,
        })
      : undefined

    // Convert tools to a serializable format for context-pruner token counting
    // (`let`: recomputed mid-turn when a tier unlock rebuilds the tool surface).
    let toolDefinitions = mapValues(tools, (tool) => ({
      description: tool.description,
      inputSchema: tool.inputSchema as {},
    }))

    const additionalToolDefinitionsWithCache =
      createAdditionalToolDefinitionsWithCache(() => currentAgentState)

    // Convert tool definitions to Anthropic format for accurate token counting
    // Tool definitions are stored as { [name]: { description, inputSchema } }
    // Anthropic count_tokens API expects [{ name, description, input_schema }]
    let toolsForTokenCount = Object.entries(toolDefinitions).map(
      ([name, def]) => ({
        name,
        ...(def.description && { description: def.description }),
        ...(def.inputSchema && { input_schema: def.inputSchema }),
      }),
    )

    // Mutate initialAgentState so that in-progress work propagates back to the
    // caller's shared reference (e.g. SDK's sessionState.mainAgentState) even if
    // an error is thrown before we return.
    initialAgentState.messageHistory = initialMessages
    if (currentUserMessage && contextPlannerMode !== 'legacy') {
      const retained = contextPlannerMode === 'active' ? archiveSettledTranscript(initialAgentState, [currentUserMessage], clock.now()) : []
      const original = retained.find((provenance) => provenance.message?.role === 'user')?.message
      if (params.contextPlannerInputOrigin !== 'plan-link') acceptContextWorkInput(prompt ?? '', {
        runId, userInputId, kind: 'user', ...(original ? { archivedMessage: original } : {}),
      })
    }
    if (contextPlannerMode === 'active') initialAgentState.activeContextWork = activeContextWork
    initialAgentState.systemPrompt = system
    if (!(agentTemplate.inheritParentSystemPrompt && parentSystemPrompt)) {
      initialAgentState.systemPromptTemplateIdentity =
        systemPromptTemplateIdentity
    }
    if (contextBudgetLedger && (builtSystemPromptThisTurn || base2TurnContextMessage)) {
      // A Base2 turn also measures its fresh advisory context. Other agents
      // keep the existing ledger when their rendered system prompt matches.
      applyMeasure(contextBudgetLedger, {
        category: 'tools',
        label: 'tool definitions',
        content: toolsForTokenCount,
      })
      // Persist a plain-JSON snapshot for /context without treating fresh
      // advisory blocks as cacheable system-prompt bytes.
      initialAgentState.contextBudgetLedger =
        finalizeLedger(contextBudgetLedger)
    }
    initialAgentState.toolDefinitions = toolDefinitions

    let shouldEndTurn = false
    let outputSchemaRetryCount = 0
    let lastToolCallErrorSignature: string | undefined
    const readFilesRecovery: ReadFilesRecoveryState = { attempted: false }
    let readPlanRecoveryPending: true | ReadPlan | undefined
    let readPlanRecoveryUsed = false
    let retainedReadRecoveryChecked = false
    let repeatedToolCallErrors = 0
    let currentPrompt = prompt
    let currentParams = spawnParams
    let nResponses: string[] | undefined = undefined
    // True when the most recent LLM step ended due to an explicit step cap. Threading
    // this into the next programmatic-step invocation lets orchestrators (base2)
    // break out instead of falling through to the validation/reviewer gate, which
    // would re-yield STEP and re-trigger the step-cap, causing an infinite loop.
    let hitStepCap = false

    // P2-3: Mid-turn checkpoint throttle. Fire at most every 30s so lost work on
    // crash is bounded to ~30s regardless of step duration. The first step always
    // checkpoints (lastCheckpointTime starts at 0) so an early crash still has a
    // resume point. Only active when onCheckpoint is provided (main agent only).
    let lastCheckpointTime = 0
    let lastCheckpointHistory: Message[] | undefined
    const CHECKPOINT_INTERVAL_MS = 30_000
    const maybeCheckpoint = (state: AgentState, force = false) => {
      if (!onCheckpoint) {
        return
      }
      const now = Date.now()
      if (force || now - lastCheckpointTime >= CHECKPOINT_INTERVAL_MS) {
        lastCheckpointTime = now
        try {
          onCheckpoint(state)
          lastCheckpointHistory = state.messageHistory
        } catch (err) {
          // Checkpoint failures must never kill the run — log and continue.
          logger.warn(
            { error: err, runId },
            'Mid-turn checkpoint write failed (non-fatal)',
          )
        }
      }
    }

    // Anti-thrash compaction telemetry, loop-local so each turn starts clean.
    // `compactionCount` counts every compaction (semantic or mechanical) in
    // this loop. One shipped reporting signal is tracked:
    //
    //   - `consecutiveNoProgressCompactions` is the shipped reporting signal
    //     carried on `context_compaction`: a compaction is "no progress" when
    //     it reclaims less than COMPACTION_NO_PROGRESS_FRACTION of the
    //     PREVIOUS compaction's post-compaction history size. Report-only
    //     (telemetry + an honest reason clause); nothing is gated on it.
    //   - Per-pass semantic reclaim is no longer tracked or gated at all: a
    //     progress-based gate was removed because it cut off legitimate
    //     context reclamation. Only the flat SEMANTIC_MAX_PASSES_PER_TURN
    //     budget and the governor's cooldown/rearm/emergency pacing apply.
    //
    // Budgets are still never silently lowered and pinned state is never
    // dropped as a reaction: the only remediation is to stop paying for a
    // pruner pass that has been measured not to reclaim space.
    let compactionCount = 0
    let consecutiveNoProgressCompactions = 0
    let previousPostCompactionHistoryTokens: number | undefined
    let warnedCompactionNoProgress = false
    // `suppressSemanticCompaction` is a transient, loop-owned advisory. Reset
    // once here, before the loop, so a persisted or inherited `true` from an
    // earlier turn can never leak in and deadlock a recoverable run.
    initialAgentState.suppressSemanticCompaction = undefined
    // Token-state governor replacing the old announce-every-over-trigger-iteration
    // + permanent-suppression design. Loop-local for the same reason the other
    // telemetry locals are: each turn starts clean, and the rearm margin is
    // observable in the token counts themselves, so nothing needs to persist.
    const compactionGovernor = createSemanticCompactionGovernor()
    const registerCompaction = (compaction: {
      action: 'semantic_compaction' | 'mechanical_trim'
      preCompactionHistoryTokens: number
      postCompactionHistoryTokens: number
    }): {
      compactionCount: number
      consecutiveNoProgressCompactions: number
      noProgress: boolean
    } => {
      const { action, postCompactionHistoryTokens } = compaction
      compactionCount += 1
      const previousTokens = previousPostCompactionHistoryTokens
      if (previousTokens !== undefined) {
        const reduction = previousTokens - postCompactionHistoryTokens
        if (reduction < previousTokens * COMPACTION_NO_PROGRESS_FRACTION) {
          consecutiveNoProgressCompactions += 1
        } else {
          consecutiveNoProgressCompactions = 0
        }
      }
      previousPostCompactionHistoryTokens = postCompactionHistoryTokens

      const noProgress =
        consecutiveNoProgressCompactions >=
        COMPACTION_NO_PROGRESS_STREAK_THRESHOLD
      if (noProgress && !warnedCompactionNoProgress) {
        warnedCompactionNoProgress = true
        logger.warn(
          {
            action,
            agentId: currentAgentState.agentId,
            runId,
            compactionCount,
            consecutiveNoProgressCompactions,
            previousPostCompactionHistoryTokens: previousTokens,
            postCompactionHistoryTokens,
          },
          'Compaction is not reclaiming context space across consecutive compactions',
        )
      }
      return {
        compactionCount,
        consecutiveNoProgressCompactions,
        noProgress,
      }
    }

    // M3-T2: per-turn incremental token accounting (audit shard-runtime-loop
    // run-agent-step.ts:1947). Each message's serialized token count is
    // memoized by object reference, so repeated estimateContextTokensLocally
    // calls (post-programmatic, post-eviction, post-prune) price only NEW or
    // rewritten messages instead of re-encoding the whole transcript every
    // time. Memoization keys are weak, so evicted/trimmed references do not
    // pin anything. One full recount (reset + fresh sum) runs only after a
    // history-rewriting compaction/trim, whose sites below call
    // invalidateHistoryAggregate.
    // Audit MEDIUM (token fudge factors dead on the hot path): thread the
    // routed model so the incremental counter prices NEW messages with the
    // per-family fudgeFactorForModel factor instead of the Anthropic 1.35
    // sentinel default. agentTemplate.model is resolved at loop entry — the
    // same source the model_selected event above records — and may be
    // undefined when the route is deferred to openbuff.json; undefined keeps
    // the exact legacy behavior, so this is additive and safe. Every agent
    // path (root turn, foreground subagents, inline agents) runs through this
    // single loop entry, so no secondary construction site needs threading.
    const incrementalTokenCounter = new IncrementalTokenCounter(
      agentTemplate.model,
    )
    const invalidateHistoryAggregate = () => {
      // History was rewritten (compaction/trim): the next estimate must
      // recount fully rather than trusting stale per-message memoized counts.
      incrementalTokenCounter.reset()
    }

    let recoveryEpoch = !params.compactionEditor && (
      initialAgentState.messageHistory.some((message) => message.tags?.includes('COMPACTED_CONVERSATION') || message.tags?.includes('ACTIVE_REQUEST_REFERENCE')) ||
      initialAgentState.compactionArchive?.some((snapshot) => isHistoryRewriteArchive(snapshot.action))
    ) ? 1 : 0
    let deliveredRecovery = 0
    let retainedRecovery: { key: string; at: number; message?: Message } | undefined
    let shadowRecovery: { key: string; message?: Message } | undefined
    const markRecovery = () => { if (!params.compactionEditor) recoveryEpoch++ }

    const reportSemanticRewrite = (details: {
      budget: SemanticCompactionBudget
      reason: string
      evictedTokens?: number
      evictedCount?: number
    }): CompactionRewriteObserver => (before, state) => {
      markRecovery()
      const beforeTokens = incrementalTokenCounter.messagesTokens(before)
      invalidateHistoryAggregate()
      const after = state.messageHistory
      const afterTokens = incrementalTokenCounter.messagesTokens(after)
      state.contextTokenCount = Math.max(afterTokens, state.contextTokenCount - beforeTokens + afterTokens)
      const beforeCategories = getContextCategoryTelemetry(before)
      const afterCategories = getContextCategoryTelemetry(after)
      const removedCategories = (Object.keys(beforeCategories) as Array<keyof typeof beforeCategories>).filter(
        (category) => afterCategories[category].messages < beforeCategories[category].messages ||
          afterCategories[category].tokens < beforeCategories[category].tokens,
      )
      const telemetry = registerCompaction({
        action: 'semantic_compaction',
        preCompactionHistoryTokens: beforeTokens,
        postCompactionHistoryTokens: afterTokens,
      })
      const retainedKnowledgeMemory = extractPinnedContextBlocks(after).some((block) => block.startsWith('<knowledge_memory>'))
      const extraction = verifyExtractionCoverage({ preMessages: before, postMessages: after, taskMemory: state.taskMemory })
      maybeCheckpoint(state, true)
      onResponseChunk({
        type: 'context_compaction',
        action: 'semantic_compaction',
        ...compactionCorrelation,
        resolvedContextWindowTokens: details.budget.resolvedContextWindowTokens,
        triggerBudgetTokens: details.budget.triggerBudgetTokens,
        targetBudgetTokens: details.budget.targetBudgetTokens,
        ...(details.evictedTokens ? { evictedTokens: details.evictedTokens, evictedCount: details.evictedCount } : {}),
        compactionCount: telemetry.compactionCount,
        consecutiveNoProgressCompactions: telemetry.consecutiveNoProgressCompactions,
        reason: telemetry.noProgress ? `${details.reason} ${buildCompactionNoProgressClause(telemetry.consecutiveNoProgressCompactions)}` : details.reason,
        before: { tokens: beforeTokens, messages: before.length, categories: beforeCategories },
        after: { tokens: afterTokens, messages: after.length, categories: afterCategories },
        removedCategories,
        retainedKnowledgeMemory,
        recovery: `${retainedKnowledgeMemory ? 'Resume from the retained <knowledge_memory> and verify exact live files before editing.' : 'Re-check exact live constraints and files before editing.'}${extraction.missing.length ? ` Pre-compaction details may be available via recall_context: ${extraction.missing.join(', ')}` : ''}`,
      })
    }

    // Limit admission before a generator can dispatch tools or a compactor
    // can spawn an inference request. A hard stop is terminal even if required
    // output is missing or the generator would otherwise yield another STEP.
    const stopForSelectedLimit = (checkSteps = true): boolean => {
      if (currentAgentState.runOutcome) return true
      Object.assign(
        currentAgentState,
        initBudgetFromTemplate(currentAgentState, agentTemplate),
      )
      const budget = checkBudgetExceeded(currentAgentState, 0)
      const stepExhausted = checkSteps && currentAgentState.stepsRemaining === 0
      if (!stepExhausted && !budget.exceeded) return false
      const message = stepExhausted
        ? STEP_CAP_REACHED_MESSAGE
        : budget.exceeded
          ? budget.message
          : ''
      currentAgentState.runOutcome = {
        termination: stepExhausted ? 'step_exhausted' : 'budget_exhausted',
        cause: {
          code: stepExhausted
            ? 'step_limit'
            : budget.exceeded
              ? `${budget.reason}_budget`
              : 'budget_limit',
          message,
        },
      }
      currentAgentState.messageHistory = [
        ...currentAgentState.messageHistory,
        stepExhausted
          ? assistantMessage({
              content: message,
              tags: ['STEP_CAP_REACHED'],
              keepDuringTruncation: true,
            })
          : userMessage(withSystemTags(message)),
      ]
      onResponseChunk(`${message}\n\n`)
      maybeCheckpoint(currentAgentState, true)
      return true
    }

    const templateLoadsInstructionFiles =
      agentTemplate.inheritParentSystemPrompt === true ||
      [
        PLACEHOLDER.KNOWLEDGE_FILES_CONTENTS,
        PLACEHOLDER.ROUTED_KNOWLEDGE_FILES,
      ].some((placeholder) => agentTemplate.systemPrompt?.includes(placeholder))
    while (true) {
      if (signal.aborted) {
        throw new AbortError()
      }
      const canSettlePriorWork =
        (totalSteps > 0 && agentTemplate.handleSteps !== undefined) ||
        (shouldEndTurn &&
          (!agentTemplate.outputSchema ||
            (currentAgentState.output !== undefined &&
              agentTemplate.outputSchema.safeParse(currentAgentState.output)
                .success)))
      if (stopForSelectedLimit(!canSettlePriorWork)) break
      // The previous model stream and its tools have settled. A trusted user
      // nudge can inform the next step (even after an ordinary final reply),
      // but cannot renew an exhausted budget or preempt a tool in flight.
      let steeringBatch =
        receiveRunSteering && currentAgentState.stepsRemaining !== 0
          ? await receiveRunSteering({ actor: steeringActor, kind: 'take' })
          : undefined
      const takeMail = async () =>
        (await mailbox!({ op: 'take', actor: steeringActor })).messages
      let agentMail = inboxEnabled && currentAgentState.stepsRemaining !== 0
        ? await takeMail()
        : undefined
      if (shouldEndTurn && inboxEnabled && currentAgentState.stepsRemaining !== 0 &&
          !steeringBatch?.length && !agentMail?.length) {
        // A live-only child cannot transfer custody to a durable inbox. Wait
        // without spending model steps; ordinary mail or guidance may wake us.
        await mailbox!({ op: 'await-owned', actor: steeringActor, signal })
        steeringBatch = await receiveRunSteering?.({ actor: steeringActor, kind: 'take' })
        agentMail = await takeMail()
      }
      if (receiveRunSteering || inboxEnabled) signal.throwIfAborted()
      if (steeringBatch?.length || agentMail?.length) shouldEndTurn = false
      if (totalSteps > 0 && agentTemplate.handleSteps) {
        await revalidateContext(currentAgentState)
        signal.throwIfAborted()
      }
      totalSteps++

      // N08: nested AGENTS.md / CLAUDE.md / knowledge.md files reach the
      // model once the agent touches a path under their directory, only for
      // templates whose prompt carries the project instruction files.
      if (templateLoadsInstructionFiles) {
        const nestedInstructions = buildNestedInstructionFilesMessage({
          fileContext,
          messages: currentAgentState.messageHistory,
        })
        if (nestedInstructions) {
          currentAgentState.messageHistory = [
            ...currentAgentState.messageHistory,
            nestedInstructions,
          ]
        }
      }

      const startTime = new Date()

      const stepPrompt = await getAgentPrompt({
        ...params,
        agentTemplate,
        promptType: { type: 'stepPrompt' },
        fileContext,
        agentState: currentAgentState,
        agentTemplates: localAgentTemplates,
        logger,
        additionalToolDefinitions: additionalToolDefinitionsWithCache,
      })
      const hasCorrelatedV2Authority = (state: AgentState) =>
        // Host source selection is immutable for this actor/run. Programmatic
        // state is descriptive and cannot switch the selected source later.
        selectedMemoryAuthority !== undefined
          ? selectedMemoryAuthority === 'sqlite-v2-opt-in'
          : state.memoryAuthority?.active === 'sqlite-v2-opt-in' &&
            state.memoryAuthority.userInputId === userInputId.slice(0, 128)
      const getCorrelatedAuthoritativeV2 = (state: AgentState) => {
        if (!hasCorrelatedV2Authority(state)) return undefined
        const parsed = MemoryTurnContextV2Schema.safeParse(
          state.memoryV2Context,
        )
        return parsed.success &&
          parsed.data.userInputId === userInputId.slice(0, 128)
          ? parsed.data
          : undefined
      }
      const buildCompiledTaskMemoryMessage = (state: AgentState) =>
        state.taskMemory && !hasCorrelatedV2Authority(state)
          ? userMessage({
              content: withSystemTags(
                compileTaskMemoryContext({
                  memory: state.taskMemory,
                  agentType: state.agentType,
                  contextWindowTokens: state.contextWindowTokens,
                  rootAgent: !state.parentId,
                  // Rank evidence toward the files this run has just read or
                  // edited and the bounded terms in this loop's trusted
                  // request, so relevance rather than raw recency decides what
                  // survives the compiled budget.
                  focusPaths: deriveTaskMemoryFocusPaths(state.taskMemory),
                  currentRequest: prompt,
                }),
              ),
              tags: ['TASK_MEMORY_CONTEXT'],
              timeToLive: 'agentStep' as const,
              keepDuringTruncation: true,
            })
          : false
      const buildRepositoryBands = (state: AgentState) => repositoryBands({
        repositoryContext: state.repositoryContext?.userInputId === userInputId ? state.repositoryContext : undefined,
        memoryV2Context: getCorrelatedAuthoritativeV2(state),
        playbookContext: withholdPlaybooks ? undefined : state.playbookContext,
        playbookApplicability: state.playbookApplicability,
      }, contextRequest.agentType, archiveReferenceContext)
      const buildRequestContextMessages = (state: AgentState) => {
        const bands = buildRepositoryBands(state)
        return buildArray<Message>(
          base2TurnContextMessage,
          bands.REPOSITORY_CONTEXT,
          buildCompiledTaskMemoryMessage(state),
          bands.MEMORY_V2_CONTEXT,
          bands.ACTIVE_PLAYBOOKS_CONTEXT,
          toolHelpMessage,
        )
      }
      let messagesWithStepPrompt = buildArray(
        ...currentAgentState.messageHistory,
        ...buildRequestContextMessages(currentAgentState),
        stepPrompt &&
          userMessage({
            content: stepPrompt,
          }),
      )

      // Cache system + tools token count for this iteration — between the
      // initial compute and the post-prune recompute only messages change.
      // Under progressive tool disclosure, a mid-turn tier unlock rebuilds
      // `tools` below and recomputes this total and the serialized
      // toolDefinitions, so pruning estimates track the live tool surface.
      //
      // M3-T2: history tokens are counted incrementally (per-message memo);
      // only system/tools, which are cache-stable strings/objects, are
      // recounted here. Behavior and every consumed number are unchanged.
      let systemAndToolsTokens =
        countTokensJson(system) + countTokensJson(toolsForTokenCount)
      incrementalTokenCounter.setSystemAndToolsTokens(systemAndToolsTokens)

      const estimateContextTokensLocally = () =>
        incrementalTokenCounter.messagesTokens(messagesWithStepPrompt) +
        systemAndToolsTokens

      currentAgentState.contextTokenCount = estimateContextTokensLocally()
      const contextTokensBeforeProgrammatic =
        currentAgentState.contextTokenCount

      // Semantic compaction runs inside the programmatic step (the pruner
      // agent), and its `context_compaction` result only lands afterwards.
      // Announce the live state up front so the UI can show a compacting
      // card instead of a silent stall. `getSemanticCompactionBudget` is pure
      // in `contextWindowTokens`, so this single hoisted value is the one
      // authoritative budget for both this emission and the semantic branch
      // below.
      //
      const modelSemanticBudget = getSemanticCompactionBudget(
        currentAgentState.contextWindowTokens,
      )
      const semanticBudget = capSemanticCompactionBudget(modelSemanticBudget, maxContextLength)

      // Continuous light consolidation, FIRST: deterministic, zero-cost
      // eviction of stale tool-result bodies above the eviction floor. This
      // frequently pulls context below the semantic trigger on its own, so
      // the pruner pass below (an extractive rewrite) becomes a last resort rather
      // than the first response to context pressure. Keep the floor below
      // the effective trigger even when an explicit cap narrows the window.
      const evictionFloorTokens = getSemanticEvictionFloorTokens(
        currentAgentState.contextWindowTokens,
        maxContextLength,
      )
      let evictedTokensThisIteration = 0
      let evictedCountThisIteration = 0
      if (
        evictionFloorTokens > 0 &&
        contextTokensBeforeProgrammatic > evictionFloorTokens
      ) {
        const evictionResult = evictStaleToolResults(
          currentAgentState.messageHistory,
          {
            // Importance-aware protection: tool results whose content
            // references a path recorded in task memory (evidence, inspected
            // files, edits) stay full regardless of age, so the
            // deterministic evictor cannot strip the context behind a pinned
            // decision or an unverified edit anchor.
            protectedPaths: deriveProtectedEvictionPaths(
              currentAgentState.taskMemory,
            ),
          },
        )
        const recoverable = evictionResult.messages !== currentAgentState.messageHistory
          ? stageRecallableToolEviction(currentAgentState, evictionResult.evicted, clock.now())
          : undefined
        if (recoverable) {
          // Eviction rewrites read-file bodies out of model-visible
          // history, so it owes the same post-compaction
          // read-authorization contract as the semantic and
          // mechanical-trim branches: previously read paths require a
          // fresh read before the next edit.
          revokeImplicitReadAuthorizationsAfterCompaction(currentAgentState)
          // History was rewritten by eviction: the per-message price memo must
          // not carry stale entries for the replaced references, so the
          // estimate below starts from a fresh memo (M3-T2 full-recall point).
          invalidateHistoryAggregate()
          currentAgentState.compactionArchive = recoverable.compactionArchive
          currentAgentState.contextArchiveBodies = recoverable.contextArchiveBodies
          currentAgentState.contextArchiveRetention = recoverable.contextArchiveRetention
          currentAgentState.messageHistory = evictionResult.messages
          markRecovery()
          maybeCheckpoint(currentAgentState, true)
          evictedTokensThisIteration = evictionResult.tokensSaved
          evictedCountThisIteration = evictionResult.evictedCount
          // Same rebuild the post-prune branch performs below: the request
          // must reflect the evicted history, and the token estimate must be
          // recomputed before the trigger decision reads it.
          messagesWithStepPrompt = buildArray(
            ...currentAgentState.messageHistory,
            ...buildRequestContextMessages(currentAgentState),
            stepPrompt &&
              userMessage({
                content: stepPrompt,
              }),
          )
          currentAgentState.contextTokenCount = estimateContextTokensLocally()
          logger.debug(
            {
              runId,
              tokensSaved: evictionResult.tokensSaved,
              evictedCount: evictionResult.evictedCount,
            },
            'Deterministic tool-result eviction reclaimed context without an LLM pass',
          )
        }
      }

      // Effective per-model limits for THIS iteration. Hoisted ABOVE the
      // governor decision so the emergency override reads the effective
      // provider-safe limit — `getEffectiveContextLimits` clamps an explicit
      // `maxContextLength` override — instead of a value declared further
      // down the same block scope (a use-before-declaration TDZ error).
      // `contextWindowTokens` and `maxContextLength` only ever change
      // BETWEEN iterations (the streaming callback runs inside the LLM step
      // at the end of the loop body), so this single per-iteration value is
      // the one authoritative limit shared by the governor's emergency
      // check, the mechanical trim, and the status emission below.
      const activeContextLimits = getEffectiveContextLimits(
        currentAgentState.contextWindowTokens,
        maxContextLength,
      )
      const activeMaxContextLength =
        activeContextLimits.providerSafeMessageLimit
      const activeContextWindowForStatus =
        activeContextLimits.statusWindowTokens
      const contextTokensForTrigger = currentAgentState.contextTokenCount
      const exceededSemanticTrigger =
        contextTokensForTrigger + 1_000 > semanticBudget.triggerBudgetTokens
      // Governed trigger: the loop-local governor decides whether THIS
      // iteration may announce (and pay for) a semantic pass, replacing the
      // old announce-every-over-trigger-iteration behavior. The `+1_000`
      // hysteresis is preserved from the previous design.
      const governorDecision = shouldRunSemanticPass(compactionGovernor, {
        contextTokens: contextTokensForTrigger,
        triggerBudgetTokens: semanticBudget.triggerBudgetTokens,
        rearmBudgetTokens: Math.min(
          getSemanticRearmBudgetTokens(currentAgentState.contextWindowTokens),
          semanticBudget === modelSemanticBudget ? Number.POSITIVE_INFINITY : Math.floor(semanticBudget.triggerBudgetTokens * 0.8),
        ),
        emergencyLimitTokens:
          activeMaxContextLength ?? DEFAULT_MAX_CONTEXT_TOKENS,
      })
      // The announcement gate is the semantic trigger plus the governor's
      // per-iteration decision. An OVER-TRIGGER iteration the governor
      // denies is mirrored into the persisted `suppressSemanticCompaction`
      // advisory: the generator-driven inline spawn path has no other pacing
      // lever, so without the mirror a handleSteps template could keep
      // spawning pruner children every iteration while only the announcement
      // was paced.
      //
      // The mirror is deliberately NON-STICKY: it recomputes the field every
      // iteration from the CURRENT governor decision, so a below-trigger
      // quiet iteration clears it again. A denied iteration runs no pass and
      // announces neither half of the status pair, exactly as before.
      const governorWithheldOverTriggerPass =
        exceededSemanticTrigger && !governorDecision.shouldRunSemanticPass
      currentAgentState.suppressSemanticCompaction =
        governorWithheldOverTriggerPass ? true : undefined
      const announceSemanticPass =
        exceededSemanticTrigger && governorDecision.shouldRunSemanticPass
      if (announceSemanticPass) {
        recordPassAnnounced(compactionGovernor)
        if (governorDecision.emergencyOverride) {
          logger.warn(
            { runId, contextTokens: contextTokensForTrigger },
            'Semantic compaction allowed by emergency override: context reached the provider-safe limit while the governor was disarmed',
          )
        }
        unsettledCompactionStart = true
        onResponseChunk({
          type: 'context_compaction_status',
          state: 'started',
          ...compactionCorrelation,
          contextTokens: contextTokensForTrigger,
          resolvedContextWindowTokens:
            semanticBudget.resolvedContextWindowTokens,
          triggerBudgetTokens: semanticBudget.triggerBudgetTokens,
          targetBudgetTokens: semanticBudget.targetBudgetTokens,
          ...(evictedTokensThisIteration > 0 && {
            evictedTokens: evictedTokensThisIteration,
          }),
        })
        // First milestone of the announced pass, so the UI shows real movement
        // instead of an idle bar while the inline pruner starts up.
        emitCompactionProgress('analyzing', 20, {
          contextTokens: contextTokensForTrigger,
          targetBudgetTokens: semanticBudget.targetBudgetTokens,
        })
      }
      // Advance the cooldown counter once per iteration, AFTER the decision
      // consumed it and AFTER any announced pass reset it to 0.
      advanceGovernorIteration(compactionGovernor)

      // 1. Run programmatic step first if it exists
      let n: number | undefined = undefined
      let permit: ParentCompactionPermit | undefined = announceSemanticPass ? {
        budget: semanticBudget,
        onCommitted: reportSemanticRewrite({
          budget: semanticBudget,
          reason: semanticBudget === modelSemanticBudget
            ? 'Total context exceeded the model-aware semantic trigger budget.'
            : 'Total context exceeded the semantic trigger budget capped by the explicit maxContextLength override.',
          evictedTokens: evictedTokensThisIteration,
          evictedCount: evictedCountThisIteration,
        }),
      } : undefined

      if (agentTemplate.handleSteps) {
        const archiveBeforeStep = currentAgentState.compactionArchive?.findLast((snapshot) => isHistoryRewriteArchive(snapshot.action))
        const programmaticResult = await runProgrammaticStep({
          ...params,

          agentState: currentAgentState,
          backgroundAgentLifecycle: inboxEnabled || isHostBackgroundLifecycle(params.backgroundAgentLifecycle)
            ? params.backgroundAgentLifecycle : undefined,
          localAgentTemplates,
          nResponses,
          hitStepCap,
          onCostCalculated: async (providerCostCents: number) => {
            currentAgentState.creditsUsed += providerCostCents
            currentAgentState.directCreditsUsed += providerCostCents
          },
          prompt: currentPrompt,
          runId,
          stepNumber: totalSteps,
          stepsComplete: shouldEndTurn,
          system,
          tools,
          template: agentTemplate,
          toolCallParams: currentParams,
          hasParentCompactionPermit: () => permit !== undefined,
          takeParentCompactionPermit: () => {
            const selected = permit
            permit = undefined
            return selected
          },
          onSettledProgrammaticTranscript: contextPlannerMode === 'active' ? (delta) => { archiveSettledTranscript(currentAgentState, delta, clock.now()) } : undefined,
          onCompactionOutcome: (outcome) => {
            if (unsettledCompactionStart) pendingCompactionOutcome = outcome
          },
        })
        const {
          agentState: programmaticAgentState,
          endTurn,
          stepNumber,
          generateN,
        } = programmaticResult
        n = generateN

        Object.assign(initialAgentState, programmaticAgentState)
        currentAgentState = initialAgentState
        const archiveAfterStep = currentAgentState.compactionArchive?.findLast((snapshot) => isHistoryRewriteArchive(snapshot.action))
        if (archiveAfterStep && archiveAfterStep !== archiveBeforeStep && lastCheckpointHistory !== currentAgentState.messageHistory) {
          markRecovery()
          maybeCheckpoint(currentAgentState, true)
        }
        totalSteps = stepNumber

        shouldEndTurn = endTurn
        if (programmaticResult.hitStepCap) {
          stopForSelectedLimit()
          break
        }
        if (stopForSelectedLimit(!endTurn)) break

        // nResponses (from a prior GENERATE_N) is consumed by the generator on
        // this step. Clear it so a later programmatic step can't read the same
        // stale responses again.
        nResponses = undefined

        // Rebuild the tool surface only when the programmatic step actually
        // changed `unlockedToolTiers` on the agent state (progressive tool
        // disclosure). Recomputed from the fresh `currentAgentState` so the
        // model only ever sees CORE + currently-unlocked tiers. Skipped for
        // non-base2 agents and default-off (unlockedToolTiers stays absent),
        // and when the published tiers are unchanged from the last build.
        const nextUnlockedToolTiers = currentAgentState.unlockedToolTiers
        const prevUnlockedToolTiers = builtUnlockedToolTiers
        const tiersUnchanged =
          nextUnlockedToolTiers === prevUnlockedToolTiers ||
          (Array.isArray(nextUnlockedToolTiers) &&
            Array.isArray(prevUnlockedToolTiers) &&
            nextUnlockedToolTiers.length === prevUnlockedToolTiers.length &&
            nextUnlockedToolTiers.every(
              (tier, index) => tier === prevUnlockedToolTiers[index],
            ))
        if (!tiersUnchanged) {
          const nextTools = await buildTools(currentAgentState)
          preferToolOrder(nextTools, tools)
          tools = nextTools
          toolHelpMessage = buildToolHelpMessage(tools)
          // Keep the execute-time permission template in lockstep with the
          // ToolSet offered to the model for this step.
          effectiveAgentTemplate =
            projectEffectiveAgentTemplate(currentAgentState)
          // Snapshot a copy so a later in-place mutation of the published
          // array cannot alias this baseline and mask a real tier change.
          builtUnlockedToolTiers = Array.isArray(nextUnlockedToolTiers)
            ? [...nextUnlockedToolTiers]
            : nextUnlockedToolTiers
          // Progressive disclosure: the live tool surface just changed, so
          // recompute the serialized toolDefinitions and their token counts
          // too — otherwise pruning estimates (systemAndToolsTokens) and
          // agentState.toolDefinitions keep describing the pre-unlock
          // surface for the rest of the turn.
          toolDefinitions = mapValues(tools, (tool) => ({
            description: tool.description,
            inputSchema: tool.inputSchema as {},
          }))
          toolsForTokenCount = Object.entries(toolDefinitions).map(
            ([name, def]) => ({
              name,
              ...(def.description && { description: def.description }),
              ...(def.inputSchema && { input_schema: def.inputSchema }),
            }),
          )
          systemAndToolsTokens =
            countTokensJson(system) + countTokensJson(toolsForTokenCount)
          initialAgentState.toolDefinitions = toolDefinitions
        }
      } else if (permit) {
        // Prompt-only templates use the same parent-owned admission as inline pruners.
        pendingCompactionOutcome = await runRuntimeSemanticCompaction({
          ...params,

          agentState: currentAgentState,
          agentTemplate,
          localAgentTemplates,
          logger,
          system,
          tools,
          userInputId,
          compactionPermit: permit,
          onCompactionProgress: emitCompactionProgress,
        })
      }

      // The pruner has returned (or the generator step that owned it has), so
      // the announced pass is down to applying whatever it produced. Emitted
      // for a suppressed/unannounced iteration too, where the gate inside the
      // emitter makes it a no-op.
      emitCompactionProgress('applying', 90)

      // Background consolidation (PROTOTYPE, canary-gated OFF by default via
      // `programmaticConfig.backgroundSnapshotConsolidation`): unconsolidated
      // archive snapshots are summarized by a fire-and-forget prompt-only LLM
      // child. Never awaited and never load-bearing — the call self-no-ops
      // when the canary is off or every snapshot is already covered, so
      // running it unconditionally per iteration is one cheap set lookup.
      // Mechanical-trim snapshots archived later in this iteration consolidate
      // on the next iteration's trigger (same turn, still background).
      maybeRunBackgroundConsolidation({
        ...params,

        agentState: currentAgentState,
        agentTemplate,
        userInputId,
      })

      // Capture the current root request directly from loopAgentSteps' trusted
      // prompt. Never infer it from messageHistory: that transcript also holds
      // tool output, system wrappers, and compiled task-memory messages that
      // must not become the active goal. A fresh substantive request replaces
      // an unrelated hydrated goal once; repeat iterations return by identity.
      //
      // Deliberately after the programmatic step: a `set_messages`-yielding
      // generator (the context pruner) guards its transcript replacement with
      // `expectedTaskMemoryRevision`, and its view of the persisted revision
      // is injected by template id. Creating a revision before that step makes
      // the guard fail, so semantic compaction would be rejected. The compiled
      // memory message is rebuilt below, so the goal still reaches this step.
      if (!currentAgentState.parentId) {
        try {
          const nextTaskMemory = ensureTaskMemoryGoal({
            current: currentAgentState.taskMemory,
            goal: prompt ?? '',
            workspaceState: currentAgentState.workspaceState,
          })
          // Identity result means this request was already captured: assigning
          // would be a no-op write, so only a genuinely new value is stored.
          if (
            nextTaskMemory &&
            nextTaskMemory !== currentAgentState.taskMemory
          ) {
            currentAgentState.taskMemory = nextTaskMemory
          }
        } catch (error) {
          // Memory bookkeeping is best-effort: a revision conflict or schema
          // rejection must never abort the agent step.
          logger.debug({ error }, 'Failed to capture task memory goal')
        }
      }

      // Programmatic orchestrators (notably Base2) get the first opportunity
      // to run semantic compaction. Rebuild the request from the resulting
      // history before applying the deterministic emergency brake.
      messagesWithStepPrompt = buildArray(
        ...currentAgentState.messageHistory,
        ...buildRequestContextMessages(currentAgentState),
        stepPrompt &&
          userMessage({
            content: stepPrompt,
          }),
      )
      currentAgentState.contextTokenCount = estimateContextTokensLocally()

      // M3-T2: incremental accounting prices any NEW or rewritten
      // (eviction) messages once and reuses memoized counts for the rest;
      // semantic/lifecycle telemetry below still keys off the same number.
      const historyTokensAfterProgrammatic =
        incrementalTokenCounter.messagesTokens(currentAgentState.messageHistory)

      // Deterministic trimming is now an emergency brake after semantic
      // compaction, never the first response to context pressure.
      const pruningResult = maybePruneContext({
        messages: currentAgentState.messageHistory,
        systemTokens: systemAndToolsTokens,
        // The trim function rewrites only messageHistory, while the request
        // also contains compiled task memory, Memory V2, and this step's
        // prompt. Reserve those already-counted tokens or a history that is
        // individually below the window will be returned unchanged even
        // though the actual provider request is over budget.
        nonHistoryMessageTokens: Math.max(
          0,
          currentAgentState.contextTokenCount -
            systemAndToolsTokens -
            historyTokensAfterProgrammatic,
        ),
        contextTokenCount: currentAgentState.contextTokenCount,
        maxTotalTokens: activeMaxContextLength,
        logger,
      })
      if (pruningResult.pruned) {
        commitArchivedHistoryReplacement({
          state: currentAgentState,
          messages: pruningResult.messages,
          memory: currentAgentState.taskMemory,
          action: 'mechanical_trim',
          preserveActiveRequestTokens: activeMaxContextLength ?? semanticBudget.targetBudgetTokens,
          now: clock.now(),
        })
        markRecovery()
        // History was rewritten by the mechanical trim: the full recount
        // below starts from a fresh per-message memo (M3-T2 full-recall
        // point).
        invalidateHistoryAggregate()
        messagesWithStepPrompt = buildArray(
          ...currentAgentState.messageHistory,
          ...buildRequestContextMessages(currentAgentState),
          stepPrompt &&
            userMessage({
              content: stepPrompt,
            }),
        )
        currentAgentState.contextTokenCount = estimateContextTokensLocally()
        const report = pruningResult.report!
        const compactionTelemetry = registerCompaction({
          action: 'mechanical_trim',
          preCompactionHistoryTokens: report.beforeTokens,
          postCompactionHistoryTokens: report.afterTokens,
        })
        const mechanicalReason =
          'Total context remained above the provider-safe request budget after semantic compaction.'
        onResponseChunk({
          type: 'context_compaction',
          action: 'mechanical_trim',
          ...compactionCorrelation,
          resolvedContextWindowTokens: currentAgentState.contextWindowTokens,
          triggerBudgetTokens:
            activeMaxContextLength ?? DEFAULT_MAX_CONTEXT_TOKENS,
          targetBudgetTokens:
            activeMaxContextLength ?? DEFAULT_MAX_CONTEXT_TOKENS,
          compactionCount: compactionTelemetry.compactionCount,
          consecutiveNoProgressCompactions:
            compactionTelemetry.consecutiveNoProgressCompactions,
          fitsBudget: report.fitsBudget,
          shortfallTokens: report.shortfallTokens,
          escalated: report.escalated,
          reason: compactionTelemetry.noProgress
            ? `${mechanicalReason} ${buildCompactionNoProgressClause(
                compactionTelemetry.consecutiveNoProgressCompactions,
              )}`
            : mechanicalReason,
          before: {
            tokens: report.beforeTokens,
            messages: report.beforeMessageCount,
            categories: report.beforeCategories,
          },
          after: {
            tokens: report.afterTokens,
            messages: report.afterMessageCount,
            categories: report.afterCategories,
          },
          removedCategories: report.removedCategories,
          retainedKnowledgeMemory: report.retainedKnowledgeMemory,
          recovery: !report.fitsBudget
            ? 'This request may still exceed the provider budget: run /compact [focus] to summarize the conversation, reduce pinned state (fewer keepDuringTruncation blocks), or start a fresh turn before retrying.'
            : report.retainedKnowledgeMemory
              ? 'Resume from <knowledge_memory>; re-read exact live files before editing.'
              : 'Re-gather exact constraints, files, and validation evidence before continuing.',
        })
        // Persist before the next provider request or terminal return.
        maybeCheckpoint(currentAgentState, true)
      }

      // Settle the live compacting state announced before the programmatic
      // step. Harmless when a real `context_compaction` result already
      // arrived (the consumer has nothing pending left to drop); its purpose
      // is a pass that decided NOT to compact, which must never leave a
      // pending state stuck on screen.
      settleCompactionStatus()

      onResponseChunk({
        type: 'context_window',
        runId,
        agentInstanceId: currentAgentState.agentId,
        ancestorRunIds: [...currentAgentState.ancestorRunIds],
        used: currentAgentState.contextTokenCount,
        max: activeContextWindowForStatus,
        // Reuses the single hoisted `semanticBudget` for this iteration (see
        // its declaration above) rather than recomputing it, so the status
        // line reports exactly the budget the compaction branches used and
        // the two can never drift.
        //
        // `max` is the OVERRIDE-CLAMPED status window while these two come
        // from the raw model window (or the unknown-window fallback), so
        // `compactionTriggerTokens > max` is a legitimate payload here. That
        // relation is part of the published contract — see
        // `printModeContextWindowSchema` in common/src/types/print-mode.ts —
        // so neither value is reconciled against the other before emission.
        compactionTriggerTokens: modelSemanticBudget.triggerBudgetTokens,
        compactionTargetTokens: modelSemanticBudget.targetBudgetTokens,
        ...(evictedTokensThisIteration > 0 && {
          evictedTokens: evictedTokensThisIteration,
        }),
      })

      // Check the authoritative reviewer schema before ending the child, not
      // only after the parent receives its receipt. This catches a defined but
      // invalid output (for example from a degraded or stale handler schema)
      // while the reviewer still has its reads and findings in context.
      const outputRecord =
        currentAgentState.output && typeof currentAgentState.output === 'object'
          ? (currentAgentState.output as Record<string, unknown>)
          : undefined
      const outputSchemaShape = (
        agentTemplate.outputSchema as
          | { shape?: Record<string, unknown> }
          | undefined
      )?.shape
      const isReviewer =
        agentType.toLowerCase().includes('reviewer') ||
        outputRecord?.family === 'reviewer' ||
        (outputSchemaShape !== undefined &&
          'family' in outputSchemaShape &&
          'verdict' in outputSchemaShape)
      let reviewerOutputIssue: string | undefined
      let reviewerReadGaps: readonly string[] = []
      const attestationIssues: string[] = []
      if (
        shouldEndTurn &&
        !agentTemplate.handleSteps &&
        agentTemplate.outputMode === 'structured_output' &&
        isReviewer &&
        currentAgentState.output !== undefined
      ) {
        const output = currentAgentState.output
        reviewerOutputIssue = reviewerVerdictIssue(agentType, output)
        if (!reviewerOutputIssue && agentTemplate.outputSchema) {
          const validation = agentTemplate.outputSchema.safeParse(output)
          if (!validation.success) {
            const issues = validation.error.issues
              .slice(0, 8)
              .map(
                (issue) =>
                  `${issue.path.join('.') || 'output'}: ${issue.message}`,
              )
              .join('; ')
            reviewerOutputIssue = `The reviewer receipt failed its output schema: ${issues}`
          }
        }
        // A failed correction can leave an earlier valid receipt in state.
        // The parent treats the outstanding rejection as schema_invalid, so
        // give this child the same chance to correct it before it exits.
        reviewerOutputIssue ??= currentAgentState.lastSetOutputError
        if (reviewerOutputIssue) {
          currentAgentState.lastSetOutputError ??= reviewerOutputIssue
        }
        if (reviewAssignment && !hitStepCap) {
          let evidence: Awaited<ReturnType<NonNullable<AgentRuntimeDeps['checkSpecialistReadGaps']>>>
          try {
            evidence = await params.checkSpecialistReadGaps?.({
              actor: steeringActor,
              files: reviewAssignment.files,
              ...(reviewAssignment.lines ? { lines: reviewAssignment.lines } : {}),
            })
          } catch {
            // This preflight cannot grant a pass; the parent still verifies the join.
            logger.debug('Live specialist read check unavailable; the parent will verify the joined receipt')
          }
          signal.throwIfAborted()
          reviewerReadGaps = evidence?.missingFiles ?? []
          if (outputRecord?.snapshotFingerprint !== reviewAssignment.snapshotId) {
            attestationIssues.push(`Echo the assigned snapshotFingerprint exactly: ${reviewAssignment.snapshotId}.`)
          }
          if (evidence) {
            const absent = new Set(evidence.absentFiles)
            const unavailable = new Set(evidence.unavailableFiles)
            const reviewed = new Set(Array.isArray(outputRecord?.reviewedFiles) ? outputRecord.reviewedFiles : [])
            const unlisted = reviewAssignment.files.filter(file => !absent.has(file) && !unavailable.has(file) && !reviewed.has(file))
            if (unlisted.length > 0) attestationIssues.push(`Include these assigned files in reviewedFiles after reading them: ${JSON.stringify(unlisted.slice(0, 40))}`)
          }
          if (reviewerReadGaps.length > 0) {
            attestationIssues.push(reviewAssignment.lines
              ? `The host has not verified the required native reads: read every assigned path completely, except delta-scoped files, where every assigned changed region must be read (whole-file reads also count). Unverified: ${JSON.stringify(reviewerReadGaps.slice(0, 40))}`
              : 'The host has not verified complete native reads for every assigned path.')
          }
          if (attestationIssues.length > 0) reviewerOutputIssue ??= attestationIssues[0]
        }
      }

      // Check if output is required but missing or an invalid reviewer
      // receipt needs correction in the same child.
      // Default to two correction attempts for reviewers; other agents keep
      // the existing step-cap/cancellation bound. An explicit retry setting
      // takes precedence for either family.
      const maxMissingOutputRetries =
        params.maxMissingOutputRetries ?? (isReviewer ? 2 : undefined)
      if (
        (agentTemplate.outputSchema || reviewerOutputIssue !== undefined) &&
        // Skip for programmatic agents: the generator (not the model) drives
        // behavior, and restarting the loop here would re-run handleSteps from
        // the top (its generator is torn down once it returns). A userMessage
        // reminder also has no effect on a generator-driven agent.
        !agentTemplate.handleSteps &&
        (currentAgentState.output === undefined ||
          reviewerOutputIssue !== undefined) &&
        shouldEndTurn &&
        // A turn ended by the STEP CAP must not be nudged back into the
        // loop: at the cap runAgentStep short-circuits WITHOUT consuming a
        // step (stepsRemaining === 0 at entry), so resetting shouldEndTurn
        // here would spin nudge → short-circuit → nudge forever with zero
        // LLM calls. The step cap is the documented bound for the
        // unlimited-retry default, so let the loop break below.
        !hitStepCap &&
        (maxMissingOutputRetries === undefined ||
          outputSchemaRetryCount < maxMissingOutputRetries)
      ) {
        outputSchemaRetryCount += 1
        // The set_output handler records its rejection on this same agent
        // state object, so the retry names the real validation failure
        // instead of a generic reminder the model cannot act on.
        const rejection = currentAgentState.lastSetOutputError
        logger.warn(
          {
            agentType,
            agentId: currentAgentState.agentId,
            runId,
            outputSchemaRetryCount,
            // Flag only: the rejection text embeds the original output value
            // and can be large.
            hadSetOutputRejection: rejection !== undefined,
          },
          'Agent finished without setting required output, restarting loop',
        )

        // Add system message instructing to use set_output
        const attemptSuffix = `(attempt ${outputSchemaRetryCount})`
        // The tool result already contains the full diagnostic and rejected
        // input. Do not copy a potentially large receipt into the retry nudge.
        const conciseRejection = rejection?.split('\n\nOriginal output value:', 1)[0]?.slice(0, 1_000)
        const outputSchemaMessage = withSystemTags(
          attestationIssues.length > 0
            ? [
                `Correct this specialist receipt in the same review ${attemptSuffix}. Keep existing findings and verified reads. Do not start over.`,
                ...attestationIssues,
                ...(reviewerReadGaps.length > 0 ? [
                  `Missing paths: ${JSON.stringify(reviewerReadGaps.slice(0, 40))}`,
                  `Start with this native tool call: read_files(${JSON.stringify({ paths: reviewerReadGaps.slice(0, 8) })}). Read the remaining paths in batches; page large files via windows and attempt an exact read for deletions.`,
                ] : []),
                ...(conciseRejection ? [`Also correct the output schema: ${conciseRejection}`] : []),
                'After reading the results, submit a fresh native set_output receipt. Do not claim evidence you did not read.',
              ].join('\n')
            : conciseRejection
            ? `${currentAgentState.output === undefined ? 'Your set_output call was rejected and your output is still unset' : 'Your structured output needs correction'} ${attemptSuffix}. Fix exactly the reported fields and call set_output again with native object/array values. Keep your completed review and existing file reads; do not repeat the review.${reviewerOutputSchema ? ' Use top-level tool arguments (no data wrapper or JSON string). Put verdict, snapshotFingerprint and reviewedFiles first. Keep all material findings and requirement judgments, but shorten explanations and omit optional advisories if necessary.' : ''} Rejection: ${conciseRejection}`
            : `You must use the "set_output" tool to provide a result that matches the output schema before ending your turn ${attemptSuffix}. A prose answer or a Markdown JSON block does not populate structured output; the parent receives null.`,
        )

        // A receipt produced before the missing bytes were visible is not the
        // corrected report. Require a new set_output in this same child.
        if (attestationIssues.length > 0) currentAgentState.output = undefined
        currentAgentState.messageHistory = [
          ...currentAgentState.messageHistory,
          userMessage({
            content: outputSchemaMessage,
            keepDuringTruncation: true,
          }),
        ]

        // Reset shouldEndTurn to continue the loop
        shouldEndTurn = false
      }

      // Take a late snapshot at the last model boundary. Do not restart a
      // generator that has returned or lift a selected hard stop.
      if (inboxEnabled && currentAgentState.stepsRemaining !== 0 &&
          (!shouldEndTurn || !agentTemplate.handleSteps)) {
        agentMail = await takeMail()
        signal.throwIfAborted()
        if (agentMail?.length) shouldEndTurn = false
      }
      if (shouldEndTurn) break

      // One tagged request block preserves the order of every item in this
      // batch. Older batches can age out; two notes in one batch cannot evict
      // each other. A retry rechecks the guard and removes its uncommitted copy.
      const steeringTag = `LIVE_USER_STEERING:${runId}:${totalSteps}`
      let preparedSteeringIds: readonly string[] = []
      const prepareLiveSteering = receiveRunSteering && steeringBatch?.length
        ? async () => {
            const authorized = await receiveRunSteering({
              actor: steeringActor,
              kind: 'authorize',
              ids: steeringBatch!.map(({ id }) => id),
            })
            signal.throwIfAborted()
            preparedSteeringIds = authorized.map(({ id }) => id)
            return authorized.length ? userMessage({
              content: authorized.map(({ text }) => text).join('\n\n'),
              tags: ['LIVE_USER_STEERING', steeringTag],
              keepLastTags: ['LIVE_USER_STEERING'],
              keepDuringTruncation: true,
              timeToLive: 'userPrompt',
            }) : undefined
          }
        : undefined

      if (agentMail?.length) {
        currentAgentState.messageHistory = [
          ...currentAgentState.messageHistory,
          userMessage({
            content: withSystemTags(formatAgentInbox(agentMail)),
            tags: ['AGENT_COORDINATION_INBOX'],
            keepLastTags: ['AGENT_COORDINATION_INBOX'],
          }),
        ]
      }
      const creditsBefore = currentAgentState.directCreditsUsed
      const childrenBefore = currentAgentState.childRunIds.length
      // All repairs of this logical step share the SDK's request ledger.
      // Runtime may repair context; it does not select providers.
      const requestRepairId = `${runId}:${totalSteps}`
      let performingReadPlanRecovery = readPlanRecoveryPending
      readPlanRecoveryPending = undefined
      if (performingReadPlanRecovery && performingReadPlanRecovery !== true) {
        const latestScope = currentAgentState.base2ActiveWork?.pendingGateFiles
        const paths = 'ranges' in performingReadPlanRecovery
          ? performingReadPlanRecovery.ranges.map(range => range.path) : performingReadPlanRecovery.paths
        if (steeringBatch?.length || agentMail?.length || !Array.isArray(latestScope) ||
            !paths.every(path => latestScope.includes(path))) {
          // New instructions or a changed gate can supersede the selected work.
          performingReadPlanRecovery = undefined
          readPlanRecoveryUsed = false
        }
      }
      const runLlmStep = async (
        commitStreamAttempt: NonNullable<Parameters<typeof processStream>[0]['commitStreamAttempt']>,
      ) => {
        const epoch = recoveryEpoch
        const freeTokens = (activeMaxContextLength ?? DEFAULT_MAX_CONTEXT_TOKENS) - currentAgentState.contextTokenCount
        const recoveryBudget = Math.min(1_100, Math.floor(activeContextWindowForStatus * 0.06), freeTokens - 128)
        const recoveryKey = JSON.stringify([epoch, currentAgentState.workspaceState?.snapshotId, activeContextWork?.revision, Math.floor(recoveryBudget / 64)])
        const recoveryBase = {
          state: currentAgentState, actor, userInputId, prompt, deps: params, signal,
          now: clock.now(), maxTokens: recoveryBudget,
          includeLegacyMemory: !hasCorrelatedV2Authority(currentAgentState),
        }
        const sourceRunIds = [...new Set([
          ...(Array.isArray(currentAgentState.retainedTranscriptRuns) ? currentAgentState.retainedTranscriptRuns : []),
          ...(previousContextRunId ? [previousContextRunId] : []), runId,
        ])].slice(-16)
        const work = contextPlannerMode !== 'legacy'
          ? compileActiveContextWork(activeContextWork, Math.min(750, Math.floor(activeContextWindowForStatus * 0.055), freeTokens - 96)) : undefined
        let recovery: Message | undefined
        let proposedRecovery: Message | undefined
        if (contextPlannerMode === 'active') {
          if (epoch > 0 || params.getCompactionRecoveryPlan || sourceRunIds.length > 1) {
            const now = clock.now()
            // Updates to task intent, compaction generation, or the observed workspace
            // invalidate immediately. TTL also rechecks externally updated PlanLink files.
            if (retainedRecovery?.key !== recoveryKey || now < retainedRecovery.at || now - retainedRecovery.at >= 5_000) {
              retainedRecovery = { key: recoveryKey, at: now, message: await prepareCompactionRecovery({
                ...recoveryBase, sourceRunIds,
                maxTokens: recoveryBudget - (work?.message ? countTokensJson(work.message) : 0),
              }) }
            }
            proposedRecovery = retainedRecovery.message
            if (epoch > deliveredRecovery) recovery = proposedRecovery
          }
        } else {
          if (epoch > deliveredRecovery) recovery = await prepareCompactionRecovery(recoveryBase)
          if (contextPlannerMode === 'shadow') {
            if (recovery) shadowRecovery = { key: recoveryKey, message: recovery }
            proposedRecovery = shadowRecovery?.key === recoveryKey ? shadowRecovery.message : undefined
          }
        }
        if (steeringBatch?.length || agentMail?.length) readFilesRecovery.pendingPath = undefined
        signal.throwIfAborted()
        const result = await runAgentStep({
          ...params,
          readFilesRecovery,
          readPlanRecovery: performingReadPlanRecovery,
          requestRepairId,
          commitStreamAttempt: (reason) => {
            if (recovery) deliveredRecovery = epoch
            commitStreamAttempt(reason)
          },
          contextOverflowRecoveryOwner: 'agent-runtime',
          contextPlannerMode,
          onAdmittedContextSteering: contextPlannerMode !== 'legacy' ? (message) => {
            const text = archivedVisibleMessageText(message)
            const retained = contextPlannerMode === 'active' ? archiveSettledTranscript(currentAgentState, [message], clock.now()) : []
            const original = retained.find((provenance) => provenance.message?.role === 'user')?.message
            const sourceId = 'steering:' + createHash('sha256').update(JSON.stringify([userInputId, totalSteps, text])).digest('hex')
            acceptContextWorkInput(text, { kind: 'steering', runId, userInputId: sourceId, ...(original ? { archivedMessage: original } : {}) })
          } : undefined,
          onSettledTranscript: contextPlannerMode === 'active' ? (delta) => {
            const historical = parseCompactCommand(currentPrompt) ? delta.filter((message) => message.role !== 'assistant') : delta
            archiveSettledTranscript(currentAgentState, historical, clock.now())
          } : undefined,

          agentState: currentAgentState,
          backgroundAgentLifecycle: inboxEnabled || isHostBackgroundLifecycle(params.backgroundAgentLifecycle)
            ? params.backgroundAgentLifecycle : undefined,
          prepareLiveSteering,
          prepareRequestBands: async (state) => {
            await revalidateContext(state)
            const baselineBands = buildRequestContextMessages(state)
            const revalidateMessages: RevalidateMessages | undefined = checkVisibility
              ? async (messages, attemptSignal) => {
                  if (!await revalidateContext(state, attemptSignal)) return messages
                  const replacement = buildRepositoryBands(state)
                  state.messageHistory = replaceRepositoryBands(state.messageHistory, replacement)
                  return replaceRepositoryBands(messages, replacement)
                }
              : undefined
            return {
              revalidateMessages,
              legacyBands: buildArray(...baselineBands, recovery),
              proposedBands: contextPlannerMode === 'legacy' ? undefined : buildArray(...baselineBands, work?.message, proposedRecovery),
            }
          },
          contextPlanBudget: contextPlannerMode === 'legacy' ? undefined : {
            maxInputTokens: activeMaxContextLength ?? DEFAULT_MAX_CONTEXT_TOKENS,
            toolTokens: Math.max(0, systemAndToolsTokens - countTokensJson(system)),
            omittedDirectives: work?.omitted ?? 0,
          },
          onManualCompaction: reportSemanticRewrite({
            budget: semanticBudget,
            reason: 'User requested conversation compaction.',
          }),
          // Projected progressive surface so executeToolCall (which gates via
          // getEffectiveAgentToolNames without agentState) accepts unlocked
          // model tools and rejects still-locked ones for this step.
          agentTemplate: effectiveAgentTemplate,
          n,
          prompt: currentPrompt,
          runId,
          stepNumber: totalSteps,
          spawnParams: currentParams,
          system,
          tools,
          additionalToolDefinitions: additionalToolDefinitionsWithCache,
        })
        if (recovery && result.nResponses?.length) deliveredRecovery = epoch
        return result
      }

      const recoverFromContextOverflow = async (
        overflow: ContextOverflowClassification,
      ) => {
        logger.warn(
          {
            agentId: currentAgentState.agentId,
            matched: overflow.matched,
            providerLimitTokens: overflow.providerLimitTokens,
          },
          'Provider rejected the request as over its context window; compacting harder and retrying once',
        )
        const previousRequestTokens = currentAgentState.contextTokenCount
        const targetTokens = Math.max(1, Math.floor(Math.min(
          previousRequestTokens * 0.5,
          overflow.providerLimitTokens !== undefined ? overflow.providerLimitTokens * 0.75 : Number.POSITIVE_INFINITY,
        )))
        const repairBudget = capSemanticCompactionBudget(semanticBudget, targetTokens)
        onResponseChunk({
          type: 'context_compaction_status',
          state: 'started',
          ...compactionCorrelation,
          contextTokens: previousRequestTokens,
          resolvedContextWindowTokens: repairBudget.resolvedContextWindowTokens,
          triggerBudgetTokens: repairBudget.triggerBudgetTokens,
          targetBudgetTokens: repairBudget.targetBudgetTokens,
        })
        const overflowCompactionOutcome = await runRuntimeSemanticCompaction({
          ...params,
          agentState: currentAgentState,
          agentTemplate,
          localAgentTemplates,
          logger,
          system,
          tools,
          userInputId,
          compactionPermit: {
            budget: repairBudget,
            onCommitted: reportSemanticRewrite({ budget: repairBudget, reason: 'Provider rejected the request as too large.' }),
          },
          onCompactionProgress: emitCompactionProgress,
        })
        signal.throwIfAborted()
        const historyTokens = incrementalTokenCounter.messagesTokens(currentAgentState.messageHistory)
        const requestTokens = historyTokens + systemAndToolsTokens
        const trim = maybePruneContext({
          messages: currentAgentState.messageHistory,
          systemTokens: systemAndToolsTokens,
          contextTokenCount: requestTokens,
          maxTotalTokens: targetTokens,
          logger,
        })
        if (trim.pruned && trim.report) {
          commitArchivedHistoryReplacement({
            state: currentAgentState,
            messages: trim.messages,
            memory: currentAgentState.taskMemory,
            action: 'mechanical_trim',
            preserveActiveRequestTokens: targetTokens,
            now: clock.now(),
          })
          markRecovery()
          invalidateHistoryAggregate()
          currentAgentState.contextTokenCount =
            incrementalTokenCounter.messagesTokens(currentAgentState.messageHistory) +
            systemAndToolsTokens
          const report = trim.report
          const telemetry = registerCompaction({
            action: 'mechanical_trim',
            preCompactionHistoryTokens: report.beforeTokens,
            postCompactionHistoryTokens: report.afterTokens,
          })
          onResponseChunk({
            type: 'context_compaction',
            action: 'mechanical_trim',
            ...compactionCorrelation,
            resolvedContextWindowTokens: currentAgentState.contextWindowTokens,
            triggerBudgetTokens: requestTokens,
            targetBudgetTokens: targetTokens,
            compactionCount: telemetry.compactionCount,
            consecutiveNoProgressCompactions:
              telemetry.consecutiveNoProgressCompactions,
            fitsBudget: report.fitsBudget,
            shortfallTokens: report.shortfallTokens,
            escalated: report.escalated,
            reason: `The provider rejected the request as over its context window (${overflow.matched}); compacted to ${targetTokens} tokens and retrying once.`,
            before: {
              tokens: report.beforeTokens,
              messages: report.beforeMessageCount,
              categories: report.beforeCategories,
            },
            after: {
              tokens: report.afterTokens,
              messages: report.afterMessageCount,
              categories: report.afterCategories,
            },
            removedCategories: report.removedCategories,
            retainedKnowledgeMemory: report.retainedKnowledgeMemory,
            recovery: report.retainedKnowledgeMemory
              ? 'Resume from <knowledge_memory>; re-read exact live files before editing.'
              : 'Re-gather exact constraints, files, and validation evidence before continuing.',
          })
        }
        onResponseChunk({
          type: 'context_compaction_status',
          state: 'settled',
          ...compactionCorrelation,
          ...compactionOutcomeFields(overflowCompactionOutcome),
        })
        if (trim.pruned) maybeCheckpoint(currentAgentState, true)
        onResponseChunk({
          type: 'provider_status',
          status: 'retrying',
          model: effectiveAgentTemplate.model,
          attempt: 2,
          maxAttempts: 2,
        })
      }

      let emptyStreamRetryCount = 0
      let contextOverflowRetried = false
      let reasoningOnlyTransportReplayed = false
      // Definite-assignment assertion: the only exits from the retry loop
      // below are the try-block's break (after llmStep is assigned) and the
      // guarded throw, so the post-loop destructure always sees an assigned
      // value; TS's CFA cannot see through the try/catch merge, so the
      // assertion encodes the loop invariant instead of a cast.
      let llmStep!: Awaited<ReturnType<typeof runAgentStep>>
      while (true) {
        let stepAttemptError: unknown
        let committed = false
        let committedBeyondReasoning = false
        // Restore points for a reasoning-only transport replay (below).
        const historyBeforeAttempt = [...currentAgentState.messageHistory]
        const deliveredRecoveryBeforeAttempt = deliveredRecovery
        try {
          llmStep = await runLlmStep((reason) => {
            committed = true
            if (reason !== 'reasoning-output') committedBeyondReasoning = true
          })
          break
        } catch (error) {
          stepAttemptError = error
          if (!committed && preparedSteeringIds.length) {
            currentAgentState.messageHistory = currentAgentState.messageHistory.filter(
              (message) => !message.tags?.includes(steeringTag),
            )
            preparedSteeringIds = []
            invalidateHistoryAggregate()
          }
        }

        // A connection that drops while only reasoning has streamed (observed:
        // ECONNRESET mid-stream on a high-reasoning request, which ended the
        // whole run) left no answer text and dispatched no tool, so the step
        // can be replayed once from its pre-attempt history. Shown reasoning
        // is superseded by the replay; the provider_status event says so.
        if (
          committed &&
          !committedBeyondReasoning &&
          !signal.aborted &&
          !reasoningOnlyTransportReplayed &&
          isTransientTransportError(stepAttemptError)
        ) {
          reasoningOnlyTransportReplayed = true
          currentAgentState.messageHistory = historyBeforeAttempt
          invalidateHistoryAggregate()
          deliveredRecovery = deliveredRecoveryBeforeAttempt
          logger.warn(
            { error: getErrorObject(stepAttemptError, { includeRequestBody: false }), agentId: currentAgentState.agentId },
            'Provider connection dropped after reasoning only; replaying the step once',
          )
          onResponseChunk({
            type: 'provider_status',
            status: 'retrying',
            model: effectiveAgentTemplate.model,
            attempt: 2,
            maxAttempts: 2,
            delayMs: EMPTY_STREAM_RETRY_BACKOFF_MS,
          })
          await new Promise<void>((resolve) => {
            const onAbort = () => {
              clearTimeout(timer)
              resolve()
            }
            const timer = setTimeout(() => {
              signal.removeEventListener('abort', onAbort)
              resolve()
            }, EMPTY_STREAM_RETRY_BACKOFF_MS)
            signal.addEventListener('abort', onAbort, { once: true })
          })
          signal.throwIfAborted()
          continue
        }

        // Never replay a generation after output or dispatch, including
        // dispatches that could not leave a fully matched history pair.
        if (committed || signal.aborted) throw stepAttemptError

        const errorMessage =
          stepAttemptError instanceof Error
            ? stepAttemptError.message
            : String(stepAttemptError)
        const contextOverflow = classifyContextOverflowError(stepAttemptError)
        if (contextOverflow && !contextOverflowRetried) {
          contextOverflowRetried = true
          await recoverFromContextOverflow(contextOverflow)
          continue
        }
        if (
          !errorMessage.startsWith('No output generated') ||
          emptyStreamRetryCount >= EMPTY_STREAM_RETRY_ATTEMPTS
        ) {
          throw stepAttemptError
        }

        emptyStreamRetryCount += 1

        // Bounded retry backoff: a fixed 1000ms between attempt 1 and 2,
        // matching the sdk layer's `RETRY_BACKOFF_BASE_DELAY_MS = 1000`
        // convention in sdk/src/retry-config.ts. NOT imported from the sdk
        // (cross-layer dependency is forbidden); agent-runtime owns its own
        // trial-bound constant instead.
        await new Promise<void>((resolve) => {
          // Listener-leak symmetry (retry-backoff-listener-leak): the
          // 'abort' listener sits on the LONG-LIVED run signal shared by
          // every step of the run, so a long multi-step run hitting
          // repeated empty-stream retries would otherwise accumulate one
          // listener per retry (memory growth plus eventual
          // MaxListenersExceeded warnings) and keep the signal
          // referentially reachable after cleanup. Both completion paths
          // (timer fires, abort fires) now remove the listener and clear
          // the other's timer, and the listener is registered { once: true
          // } so even an unchanged code path cannot double-fire it.
          let onAbort: (() => void) | undefined
          const signal_ = signal
          const backoffTimer = setTimeout(() => {
            if (onAbort) signal_.removeEventListener('abort', onAbort)
            resolve()
          }, EMPTY_STREAM_RETRY_BACKOFF_MS)
          onAbort = () => {
            clearTimeout(backoffTimer)
            resolve()
          }
          signal_.addEventListener('abort', onAbort, { once: true })
        })
        if (signal.aborted) {
          throw new AbortError()
        }

        // Reclaim context FIRST when this step already sits past 0.7 of the
        // model window: an empty-closed stream is the classic silently-failing
        // shape of an over-context provider request, so ONE bounded semantic
        // compaction pass (today's existing entry point — not a new mechanism)
        // runs before the retried generation when context allows it. Under 0.7
        // the step retries unchanged with NO compaction pass and no cost.
        if (
          currentAgentState.contextWindowTokens !== undefined &&
          currentAgentState.contextTokenCount >
            0.7 * currentAgentState.contextWindowTokens
        ) {
          onResponseChunk({
            type: 'context_compaction_status',
            state: 'started',
            ...compactionCorrelation,
            contextTokens: currentAgentState.contextTokenCount,
            resolvedContextWindowTokens:
              semanticBudget.resolvedContextWindowTokens,
            triggerBudgetTokens: semanticBudget.triggerBudgetTokens,
            targetBudgetTokens: semanticBudget.targetBudgetTokens,
          })
          // Same best-effort contract as the loop's own semantic branch:
          // failures are absorbed by the helper and never abort the step.
          const retryCompactionOutcome = await runRuntimeSemanticCompaction({
            ...params,
            agentState: currentAgentState,
            agentTemplate,
            localAgentTemplates,
            logger,
            system,
            tools,
            userInputId,
            compactionPermit: {
              budget: semanticBudget,
              onCommitted: reportSemanticRewrite({ budget: semanticBudget, reason: 'The provider returned an empty response under context pressure.' }),
            },
            onCompactionProgress: emitCompactionProgress,
          })
          signal.throwIfAborted()
          onResponseChunk({
            type: 'context_compaction_status',
            state: 'settled',
            ...compactionCorrelation,
            ...compactionOutcomeFields(retryCompactionOutcome),
          })
        }

        // Same field shape as the sdk/src/impl/llm.ts provider-status
        // emission (same provider_status channel, same fields), so the CLI's
        // existing status chunk handler renders this retry natively — no new
        // chunk contract is introduced. `model` names the agent's routed
        // model; `attempt` is the 1-based number of the NEXT attempt (2), the
        // same convention the sdk layer uses for its 'retrying' publishes.
        // Nothing is emitted on the failure path beyond what today shows.
        onResponseChunk({
          type: 'provider_status',
          status: 'retrying',
          model: effectiveAgentTemplate.model,
          attempt: emptyStreamRetryCount + 1,
          maxAttempts: EMPTY_STREAM_RETRY_ATTEMPTS + 1,
          delayMs: EMPTY_STREAM_RETRY_BACKOFF_MS,
        })
      }

      const {
        agentState: newAgentState,
        shouldEndTurn: llmShouldEndTurn,
        hitStepCap: llmHitStepCap,
        toolCallErrorSignature,
        toolCallErrorTools,
        selectorlessReadOnlyErrors,
        readPlanRecoveryFailed,
        messageId,
        nResponses: generatedResponses,
      } = llmStep

      if (newAgentState.runId) {
        await addAgentStep({
          ...params,
          agentRunId: newAgentState.runId,
          stepNumber: totalSteps,
          credits: newAgentState.directCreditsUsed - creditsBefore,
          childRunIds: newAgentState.childRunIds.slice(childrenBefore),
          messageId,
          status: 'completed',
          startTime,
        })
      } else {
        logger.error('No runId found for agent state after finishing agent run')
      }

      if (!signal.aborted && (messageId !== null || generatedResponses !== undefined) && preparedSteeringIds.length) {
        await receiveRunSteering!({ actor: steeringActor, kind: 'applied', ids: preparedSteeringIds })
      }
      if (agentMail?.length && !signal.aborted && !newAgentState.runOutcome) {
        // A failed or unstarted provider step must not consume retained mail.
        await mailbox!({ op: 'ack', actor: steeringActor, ids: agentMail.map((message) => message.id) })
      }
      Object.assign(initialAgentState, newAgentState)
      currentAgentState = initialAgentState
      if (currentAgentState.runOutcome) break
      if (readPlanRecoveryFailed) {
        currentAgentState.runOutcome = {
          termination: 'paused',
          cause: {
            code: 'invalid_tool_calls_repeated',
            message: `${performingReadPlanRecovery === true
              ? 'Paused after repeated file reads without selectors.'
              : 'Paused after the previously read regions could not be refreshed.'} Tool arguments failed validation for: read_files. Recovery stopped because ${readPlanRecoveryFailed}. No file or edit was guessed.`,
          },
        }
        currentAgentState.taskAcceptance = { status: 'unknown' }
        break
      }
      if (toolCallErrorSignature) {
        repeatedToolCallErrors =
          toolCallErrorSignature === lastToolCallErrorSignature
            ? repeatedToolCallErrors + 1
            : 1
        lastToolCallErrorSignature = toolCallErrorSignature
        const canRecover = selectorlessReadOnlyErrors && !readPlanRecoveryUsed && !n &&
          currentAgentState.stepsRemaining !== 0 && Object.hasOwn(tools, 'read_files')
        let exactRefresh: ReadPlan | undefined
        if (canRecover && !retainedReadRecoveryChecked) {
          retainedReadRecoveryChecked = true
          const pendingFiles = currentAgentState.base2ActiveWork?.pendingGateFiles
          const actions = currentAgentState.actionOutcomes ?? []
          if (agentTemplate.programmaticConfig?.base2TurnContext === true &&
              currentAgentState.ancestorRunIds.length === 0 && /^continue[.!]?$/i.test((prompt ?? '').trim()) &&
              !params.content?.length && !steeringBatch?.length && !agentMail?.length && Array.isArray(pendingFiles) &&
              !actions.some(action => action.runId === runId && action.outcome === 'succeeded' &&
                (action.toolName === 'read_files' || action.effect.status === 'confirmed'))) {
            try {
              exactRefresh = getRetainedReadRefresh({
                reader: params.journalReader, previousRunId: previousContextRunId,
                retainedRunIds: retainedReadRunIds, actions, pendingFiles,
              })
            } catch {
              logger.debug('Retained read evidence could not be verified; only model-supplied explicit targets may be used')
            }
          }
        }
        if (exactRefresh || (canRecover && repeatedToolCallErrors >= 2) || repeatedToolCallErrors >= 3) {
          if (canRecover) {
            // On a paused continuation, a journal-confirmed native read can
            // recover the first empty request. Otherwise try one budgeted
            // tool-free inference as soon as the first correction repeats
            // the empty call. Let other argument errors use the usual limit.
            readPlanRecoveryPending = exactRefresh ?? true
            readPlanRecoveryUsed = true
            lastToolCallErrorSignature = undefined
            repeatedToolCallErrors = 0
          } else {
            const toolDetails = toolCallErrorTools?.length
              ? ` Tool arguments failed validation for: ${toolCallErrorTools.join(', ')}. See the preceding tool validation feedback for details.`
              : ''
            const recoveryDetail = readPlanRecoveryUsed ? ' The one automatic read-only recovery has already been used.' : ''
            const message = `Paused after three consecutive identical invalid tool calls.${toolDetails}${recoveryDetail} Send Continue to resume from completed work, or change the model or request if it repeats.`
            currentAgentState.runOutcome = {
              termination: 'paused',
              cause: { code: 'invalid_tool_calls_repeated', message },
            }
            currentAgentState.taskAcceptance = { status: 'unknown' }
            // Finish normally so previousRun retains the checkpoint.
            break
          }
        }
      } else {
        lastToolCallErrorSignature = undefined
        repeatedToolCallErrors = 0
      }
      shouldEndTurn = !readPlanRecoveryPending && llmShouldEndTurn
      // Preserve the step-cap flag so the next programmatic-step invocation
      // can forward it to the generator (orchestrators like base2 use it to
      // break out instead of falling through to the gate, which would loop).
      hitStepCap = llmHitStepCap ?? false
      maybeCheckpoint(currentAgentState)
      nResponses = generatedResponses

      currentPrompt = undefined
      currentParams = undefined
    }

    // Each run publishes its own observed memory receipt. Instance identity
    // keeps child receipts on their cards instead of the root transcript.
    // The receipt travels on the live stream, not the memory-v2 event store.
    if (currentAgentState.memoryReuse) {
      const receipt = currentAgentState.memoryReuse
      // conceptExpanded producer (P8): count the advisory concept-expansion
      // entries this turn's retrieval served, derived from the turn's
      // validated retrieval context and freshness-guarded on userInputId so
      // a stale context from a prior turn never leaks into this receipt.
      // Best-effort: an absent/invalid context counts 0 (semantics off).
      const parsedMemoryContext = MemoryTurnContextV2Schema.safeParse(
        currentAgentState.memoryV2Context,
      )
      receipt.conceptExpanded =
        parsedMemoryContext.success &&
        parsedMemoryContext.data.userInputId === String(userInputId)
          ? countConceptAdvisoryEntries(parsedMemoryContext.data)
          : 0
      receipt.turnId = String(userInputId).slice(0, 128)
      if (receipt.byTool) {
        receipt.byTool.sort((a, b) =>
          a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0,
        )
      }
      onResponseChunk({
        type: 'memory_reuse',
        runId,
        agentInstanceId: currentAgentState.agentId,
        ancestorRunIds: [...currentAgentState.ancestorRunIds],
        receipt,
      })
      // Hand the stamped receipt to the SDK coordinator (finishTurn reads it
      // for usage correlation) instead of dropping it.
      currentAgentState.memoryUsageTurn = receipt
      currentAgentState.memoryReuse = undefined
    }

    if (clearUserPromptMessagesAfterResponse) {
      currentAgentState.messageHistory = expireMessages(
        currentAgentState.messageHistory,
        'userPrompt',
      )
    }

    await finalizeRun()
    const runOutcome = currentAgentState.runOutcome

    return {
      agentState: currentAgentState,
      output:
        runOutcome &&
        (runOutcome.termination === 'failed' ||
          runOutcome.termination === 'paused' ||
          runOutcome.termination === 'cancelled' ||
          runOutcome.termination === 'deadline_exhausted')
          ? {
              type: 'error',
              message:
                runOutcome.cause?.message ??
                `Agent run ${runOutcome.termination}`,
            }
          : getAgentOutput(currentAgentState, agentTemplate),
    }
  } catch (error) {
    // Only the owning signal proves cancellation; a provider or internal
    // operation can also throw an AbortError while the run is still live.
    if (signal.aborted) {
      const origin = runCancellationOrigin(signal)
      if (clearUserPromptMessagesAfterResponse) {
        currentAgentState.messageHistory = expireMessages(
          currentAgentState.messageHistory,
          'userPrompt',
        )
      }

      currentAgentState.messageHistory = [
        ...currentAgentState.messageHistory,
        userMessage(
          withSystemTags(
            'The run was interrupted. Confirmed work has been preserved.',
          ),
        ),
      ]

      logger.info(
        {
          agentType,
          agentId: currentAgentState.agentId,
          runId,
          totalSteps,
          // M1-T5: redact secrets — the history can carry secret file reads
          // and shell-config contents, same as the failure path below.
          messageHistory:
            currentAgentState.messageHistory.map(redactMessageForLog),
        },
        'Agent run cancelled by the owning signal',
      )

      currentAgentState.runOutcome = {
        termination: 'cancelled',
        cause: { code: origin === 'user' ? 'user_cancelled' : 'run_cancelled', message: origin === 'user' ? 'Run cancelled by user.' : 'Run cancelled.', origin },
      }
      await finalizeRun()

      return {
        agentState: currentAgentState,
        output: {
          type: 'error',
          message:
            currentAgentState.runOutcome.cause?.message ??
            'Run cancelled by user',
        },
      }
    }

    logger.error(
      {
        error: getErrorObject(error),
        agentType,
        agentId: currentAgentState.agentId,
        runId,
        totalSteps,
        directCreditsUsed: currentAgentState.directCreditsUsed,
        creditsUsed: currentAgentState.creditsUsed,
        // M1-T5: redact secrets from the failure-path log (the system prompt
        // embeds shell config contents; history can carry secret file reads).
        messageHistory:
          currentAgentState.messageHistory.map(redactMessageForLog),
        systemPrompt: redactSecretValues(system),
      },
      'Agent execution failed',
    )

    const apiErrorDetails = extractApiErrorDetails(error)
    const hasServerMessage = apiErrorDetails.message !== undefined
    const fallbackMessage =
      error instanceof Error ? error.message : getErrorObject(error).message
    // Wrapper errors such as the AI SDK's "Failed to process successful
    // response" hide the real failure (e.g. ECONNRESET) in `cause`, which was
    // only visible in debug logs; carry it into the recorded outcome.
    const errorMessage = appendErrorCauses(apiErrorDetails.message ?? fallbackMessage, error)
    const statusCode = apiErrorDetails.statusCode
    const typedCode = error && typeof error === 'object' && 'code' in error ? error.code : undefined
    const providerFailure = typedCode === 'provider_stream_aborted' || typedCode === 'provider_finish_error'
    const failureCode = providerFailure || typedCode === 'request_spend_refused'
      ? typedCode
      : isAbortError(error) ? 'operation_aborted' : 'agent_execution_error'

    currentAgentState.runOutcome ??= {
      termination: signal.aborted ? 'cancelled' : 'failed',
      cause: {
        code: signal.aborted ? 'user_cancelled' : failureCode,
        message: errorMessage,
        ...(providerFailure && { origin: 'provider' as const }),
      },
    }
    await finalizeRun()

    // Payment required errors (402) should propagate
    if (statusCode === 402) {
      throw error
    }

    return {
      agentState: currentAgentState,
      output: {
        type: 'error',
        message: hasServerMessage
          ? errorMessage
          : 'Agent run error: ' + errorMessage,
        ...(statusCode !== undefined && { statusCode }),
        ...(apiErrorDetails.errorCode !== undefined && {
          error: apiErrorDetails.errorCode,
        }),
        ...(apiErrorDetails.countryCode !== undefined && {
          countryCode: apiErrorDetails.countryCode,
        }),
        ...(apiErrorDetails.countryBlockReason !== undefined && {
          countryBlockReason: apiErrorDetails.countryBlockReason,
        }),
        ...(apiErrorDetails.ipPrivacySignals !== undefined && {
          ipPrivacySignals: apiErrorDetails.ipPrivacySignals,
        }),
      },
    }
  } finally {
    // A compaction start that no normal branch settled (a throw between
    // `started` and the settle point, or a cancellation) still reports its
    // terminal state here. Best-effort by design: a user-initiated abort makes
    // the SDK drop post-abort events, which is why the CLI additionally treats
    // a replayed pending compaction card as an interrupted pass.
    settleCompactionStatus()
    // Always tear down this run's in-memory programmatic-step state. When a
    // generator yields STEP/STEP_ALL it is intentionally retained across loop
    // iterations; if a later LLM step throws or the run is aborted, control
    // never returns to runProgrammaticStep's own cleanup. Clearing here on
    // every exit path (including a throw during prompt/tool setup) prevents
    // leaking generators/latches and removes the window where
    // a recycled runId could resume a stale generator.
    clearAgentGeneratorForRun(runId)
    if (inboxEnabled) {
      try { await mailbox!({ op: 'closed', actor: steeringActor }) } catch { /* The run is already settled. */ }
    }
    if (receiveRunSteering) {
      try {
        await receiveRunSteering({ actor: steeringActor, kind: 'closed' })
      } catch {
        // A closed worker bridge cannot change the terminal outcome.
      }
    }
  }
}

const STEP_CAP_REACHED_MESSAGE = [
  'Agent step limit reached before this turn completed.',
  'Current work and run state were preserved, so the task can resume safely on the next turn.',
  'Increase maxAgentSteps in openbuff.json if this workload routinely needs a larger step budget.',
].join(' ')

/**
 * How many consecutive unproductive compactions must occur before the emitted
 * `reason` calls out compaction thrash. Purely a reporting threshold: the loop
 * never reacts by lowering budgets, dropping pinned state, or suppressing a
 * pass, so no-progress telemetry can never bound the agent's ability to gather
 * or reclaim context.
 */
const COMPACTION_NO_PROGRESS_STREAK_THRESHOLD = 2

const buildCompactionNoProgressClause = (
  consecutiveNoProgressCompactions: number,
): string =>
  `Compaction is not reclaiming space: ${consecutiveNoProgressCompactions} consecutive compactions reclaimed under ${Math.round(
    COMPACTION_NO_PROGRESS_FRACTION * 100,
  )}%.`

/**
 * How many steps before the cap the one-time near-cap checkpoint nudge fires.
 * Compared with `===` against the per-step-decrementing stepsRemaining, so it
 * triggers at most once and only for runs whose budget exceeds this threshold.
 * Unlimited runs never match this threshold; it applies only to configured
 * fixed caps that begin above 30 steps.
 */
const NEAR_STEP_CAP_WARNING_THRESHOLD = 30

/**
 * How many EXTRA attempts the loop makes for an end-of-stream empty-output
 * failure ('No output generated', the ai@5 provider closed-with-zero-chunks
 * case). Exactly 1: max 2 generations total for the same step input, so the
 * bound is reached with no loop and no unbounded growth on a provider that
 * fails the same way every turn.
 */
const EMPTY_STREAM_RETRY_ATTEMPTS = 1

/**
 * Retry backoff between attempt 1 and 2 for an end-of-stream empty-output
 * failure: a fixed 1000ms. Matches the sdk layer's
 * `RETRY_BACKOFF_BASE_DELAY_MS = 1000` convention (sdk/src/retry-config.ts)
 * WITHOUT importing it — cross-layer (agent-runtime → sdk) imports are
 * forbidden, so the trial-bound constant is re-owned here rather than shared.
 */
const EMPTY_STREAM_RETRY_BACKOFF_MS = 1_000

/** `message (cause: CODE: cause message; ...)`, bounded; unchanged when there is no cause. */
export function appendErrorCauses(message: string, error: unknown): string {
  const causes: string[] = []
  let current = error && typeof error === 'object' ? (error as { cause?: unknown }).cause : undefined
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth += 1) {
    const value = current as { code?: unknown; message?: unknown; cause?: unknown }
    const text = typeof value.message === 'string' ? value.message : ''
    const code = typeof value.code === 'string' && !text.startsWith(value.code) ? `${value.code}: ` : ''
    if (code || text) causes.push(`${code}${text}`.slice(0, 200))
    current = value.cause
  }
  return causes.length > 0 ? `${message} (cause: ${causes.join('; ')})` : message
}

const TRANSIENT_TRANSPORT_CODES = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_BODY_TIMEOUT',
])

/**
 * A provider stream that died in transport after the request succeeded: the
 * AI SDK marks such failures `isRetryable` (e.g. "Failed to process
 * successful response" with a 200 status and an ECONNRESET cause), or a
 * connection-level error code appears in the cause chain. Owned here because
 * agent-runtime must not import the sdk's retry classifier.
 */
export function isTransientTransportError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    const value = current as { isRetryable?: unknown; code?: unknown; cause?: unknown }
    if (value.isRetryable === true) return true
    if (typeof value.code === 'string' && TRANSIENT_TRANSPORT_CODES.has(value.code.toUpperCase()))
      return true
    current = value.cause
  }
  return false
}

const NEAR_STEP_CAP_WARNING_MESSAGE = [
  'Heads up: this turn is approaching its maximum number of agent steps.',
  'If the task is not nearly complete, record the remaining work now with the write_todos tool and bring the current change to a clean, consistent stopping point — no half-applied edits.',
  'Your todos and run state are persisted, so the user can resume on the next turn. The cap is configurable via maxAgentSteps in openbuff.json.',
].join(' ')

const NEAR_STEP_CAP_WARNING_MESSAGE_NO_WRITE_TODOS = [
  'Heads up: this turn is approaching its maximum number of agent steps.',
  'If the task is not nearly complete, bring the current change to a clean, consistent stopping point — no half-applied edits.',
  'When you stop, the user can resume on the next turn. The cap is configurable via maxAgentSteps in openbuff.json.',
].join(' ')
