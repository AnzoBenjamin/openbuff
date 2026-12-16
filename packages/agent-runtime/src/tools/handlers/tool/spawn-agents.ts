import { resolveProjectRootOrEmpty } from '@codebuff/common/util/file'
import { jsonToolResult } from '@codebuff/common/util/messages'
import { realClock } from '@codebuff/common/deps/real-runtime-deps'
import { MAX_SPAWN_BATCH_SIZE } from '@codebuff/common/constants/agents'

import {
  abandonPreLaunchBackgroundAgentJob,
  allocateBackgroundAgentJobBatch,
  appendBackgroundAgentChunk,
  attachBackgroundAgentPromise,
  BACKGROUND_AGENT_CANCEL_REASON,
  beginBackgroundAgentSettlement,
  cancelBackgroundAgentJob,
  emitBackgroundAgentStatus,
  isCurrentBackgroundAgentJob,
  reconcileInterruptedBackgroundAgentIntents,
} from '../../../util/background-agent-jobs'
import {
  retainBackgroundSettlement,
  withDetachedSettlementDeadline,
} from '../../../util/background-settlement'

import type { ResolvedSpawnTarget } from './spawn-agent-utils'
import { isContextPrunerAgentId } from '../../../util/context-pruner-identity'
import {
  validateAndGetAgentTemplate,
  validateAgentInput,
  createAgentState,
  executeSubagent,
  extractSubagentContextParams,
  buildSpawnParamsWithHandoff,
  deriveSpawnTemplateCapabilities,
  validateVersionedAgentHandoff,
  buildRuntimeAgentReceipt,
  buildRuntimeAgentReceiptWithArtifacts,
  reconcileAgentReceiptIntoParent,
  mergeChildEvidenceIntoParent,
  createCombinedAbortSignal,
} from './spawn-agent-utils'
import { appendOrchestrationEvent } from '../../../util/orchestration-ledger'
import {
  createBackgroundCompletion,
  isPartialExhaustion,
  SUPERVISED_CLEANUP_UNCONFIRMED,
} from '../../../util/agent-coordination'
import { selectAgentAttempt } from '../../../orchestration/select-agent-attempt'
import { retainJournalForChild } from '../../../util/run-journal'
import {
  acquireRenewingWorkspacePathLease,
  afterSubagentCleanup,
} from '../../../util/workspace-path-leases'
import {
  buildDiscoveryQuestion,
  completeDiscoveryShard,
  getVerifiedMemoryExcerpts,
  getVerifiedMemoryPaths,
  recordDiscoveryResult,
  tryClaimDiscoveryShard,
} from '../../../orchestration/discovery-coordinator'

import type { VerifiedExcerpt } from '../../../orchestration/discovery-coordinator'

import type { BackgroundAgentJob } from '../../../util/background-agent-jobs'
import type { WorkspacePathLeaseOptions } from '../../../util/workspace-path-leases'
import type { CodebuffToolHandlerFunction } from '../handler-function-type'
import type {
  CodebuffToolCall,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'
import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import type { AgentHandoff, AgentReceipt } from '@codebuff/common/types/agent-handoff'
import type { BackgroundAgentLifecycle } from '@codebuff/common/types/agent-coordination'
import type { Clock } from '@codebuff/common/types/contracts/agent-runtime'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { ParamsExcluding } from '@codebuff/common/types/function-params'
import type { JSONObject, JSONValue } from '@codebuff/common/types/json'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { RunOutcome } from '@codebuff/common/types/run-outcome'
import type { AgentState } from '@codebuff/common/types/session-state'
import type { SharedSpawnCloneCache } from './spawn-agent-utils'
import type { ToolSet } from 'ai'

export type SendSubagentChunk = (data: {
  userInputId: string
  agentId: string
  agentType: string
  chunk: string
  prompt?: string
  forwardToPrompt?: boolean
}) => void

type ToolName = 'spawn_agents'
export type SpawnAgentReport = { agentType: string } & JSONObject
type SpawnAgentInput = CodebuffToolCall<ToolName>['input']['agents'][number]
type ValidatedSpawnAgent = {
  spawnIndex: number
  input: SpawnAgentInput
  agentTemplate: AgentTemplate
  agentType: string
  runtimeSpawnParams: Record<string, unknown> | undefined
  subAgentState: AgentState
  capabilityId: string
  schedulingReasons: string[]
  releasePathLease?: () => void
  discoveryShardKey?: string
  handoff?: AgentHandoff
}

/**
 * Derive a small status milestone enum for a background chunk. String chunks
 * carry no milestone. `tool_call` maps to `tool:<toolName>`, `tool_result`
 * to `tool_result`, `subagent_start` to `started:<agentType>`, and
 * `subagent_finish` to `finished:<agentType>` with an `:error` suffix when
 * the finish carries an error. Returns undefined when no milestone applies.
 */
function backgroundAgentStatusForChunk(
  chunk: PrintModeEvent,
): string | undefined {
  try {
    switch (chunk.type) {
      case 'tool_call': {
        const record = chunk as unknown as Record<string, unknown>
        const nested =
          (record['toolCall'] as Record<string, unknown> | undefined)?.[
            'toolName'
          ] ?? (record['tool'] as Record<string, unknown> | undefined)?.['name']
        const raw =
          record['toolName'] ?? record['tool_name'] ?? record['name'] ?? nested
        const name = typeof raw === 'string' && raw.length > 0 ? raw : 'unknown'
        return `tool:${name.slice(0, 100)}`
      }
      case 'tool_result':
        return 'tool_result'
      case 'subagent_start': {
        const record = chunk as unknown as Record<string, unknown>
        const raw =
          record['agentType'] ?? record['agent_type'] ?? record['agentName']
        const agentType =
          typeof raw === 'string' && raw.length > 0 ? raw : 'unknown'
        return `started:${agentType.slice(0, 100)}`
      }
      case 'subagent_finish': {
        const record = chunk as unknown as Record<string, unknown>
        const raw =
          record['agentType'] ?? record['agent_type'] ?? record['agentName']
        const agentType =
          typeof raw === 'string' && raw.length > 0 ? raw : 'unknown'
        const base = `finished:${agentType.slice(0, 100)}`
        return record['error'] ? `${base}:error` : base
      }
      default:
        return undefined
    }
  } catch {
    return undefined
  }
}

export const handleSpawnAgents = (async (
  params: {
    previousToolCallFinished: Promise<void>
    toolCall: CodebuffToolCall<ToolName>

    agentState: AgentState
    agentTemplate: AgentTemplate
    fingerprintId: string
    localAgentTemplates: Record<string, AgentTemplate>
    logger: Logger
    system: string
    tools?: ToolSet
    userId: string | undefined
    userInputId: string
    sendSubagentChunk: SendSubagentChunk
    writeToClient: (chunk: string | PrintModeEvent) => void
    clock?: Clock
    /** Executor-owned refusals, keyed by position in the original batch. */
    spawnPreflightRejections?: ReadonlyMap<number, SpawnAgentReport>
    /** Executor-owned validated targets, indexed by position in the original batch. */
    resolvedSpawnTargets?: ReadonlyMap<number, ResolvedSpawnTarget>
    /** Host-only lease timing; tool inputs cannot set it. */
    workspacePathLeaseOptions?: WorkspacePathLeaseOptions
  } & ParamsExcluding<
    typeof validateAndGetAgentTemplate,
    'agentTypeStr' | 'parentAgentTemplate'
  > &
    ParamsExcluding<
      typeof executeSubagent,
      | 'userInputId'
      | 'prompt'
      | 'spawnParams'
      | 'agentTemplate'
      | 'parentAgentState'
      | 'agentState'
      | 'fingerprintId'
      | 'isOnlyChild'
      | 'parentSystemPrompt'
      | 'parentTools'
      | 'onResponseChunk'
    >,
): Promise<{ output: CodebuffToolOutput<ToolName> }> => {
  const {
    previousToolCallFinished,
    toolCall,

    agentState: parentAgentState,
    agentTemplate: parentAgentTemplate,
    fingerprintId,
    system: parentSystemPrompt,
    tools: parentTools = {},
    userInputId,
    sendSubagentChunk,
    writeToClient,
  } = params
  const { agents } = toolCall.input
  const { logger } = params
  const leaseClock = params.clock ?? realClock

  await previousToolCallFinished

  const reports: Array<SpawnAgentReport | undefined> = Array.from(
    { length: agents.length },
    (_, index) => params.spawnPreflightRejections?.get(index),
  )
  const nestedWithoutCustody = !!parentAgentState.parentId && !params.backgroundAgentLifecycle
  const eligibleAgents = agents.flatMap((input, spawnIndex) => {
    if (reports[spawnIndex]) return []
    // Refuse only entries that cannot transfer custody. Independently valid
    // joined siblings can run, including in unmanaged nested runtimes.
    if ((params.detachedAgentUnavailable || nestedWithoutCustody) && input.background) {
      reports[spawnIndex] = {
        agentType: input.agent_type,
        agentName: input.agent_type,
        value: { status: 'rejected', errorCode: 'spawn_detached_unavailable', errorMessage: params.detachedAgentUnavailable
          ? 'Detached background agents are unavailable in a supervised worker. Use a joined spawn.'
          : 'This nested worker has no background custody. Use a joined spawn.' },
      }
      return []
    }
    return [{ input, spawnIndex }]
  })

  if (agents.length > MAX_SPAWN_BATCH_SIZE) {
    throw new Error(
      `spawn_agents accepts at most ${MAX_SPAWN_BATCH_SIZE} agents per call; received ${agents.length}. Split the work into bounded waves.`,
    )
  }

  // The parent's durable background-job intents double as the background
  // concurrency budget (`runningForRoot` below), so reconcile them against the
  // live registry HERE too — not only at loopAgentSteps entry. Otherwise a job
  // that vanished mid-turn keeps a 'running' intent for the rest of the turn
  // and can reject a later legitimate background spawn. Same field writes as
  // the turn-entry pass and idempotent, so a retried spawn behaves identically.
  reconcileInterruptedBackgroundAgentIntents(
    parentAgentState,
    (params.clock ?? realClock).now(),
    params.journalReader,
  )

  // One clone cache per handler invocation: every child in THIS batch shares
  // the same memoized clones of the parent's taskMemory/playbookContext/
  // workspaceState (1 deep clone per field instead of N children). The object
  // is re-created on the next spawn_agents call, so nothing is ever reused
  // across batches. Safe to share because every runtime writer of these fields
  // is copy-on-write (fresh revisions are assigned, never mutated in place).
  const spawnBatchCloneCache: SharedSpawnCloneCache = {}

  // Validate the complete batch before launching any detached work. Without
  // this preflight, an invalid later entry could throw after earlier
  // background agents had started but before their job ids were returned.
  const preflight = await Promise.allSettled(
    eligibleAgents.map(async ({ input, spawnIndex }): Promise<ValidatedSpawnAgent> => {
      const {
        agent_type: agentTypeStr,
        prompt,
        params: spawnParams,
        handoff,
      } = input
      const resolved = params.resolvedSpawnTargets
        ? params.resolvedSpawnTargets.get(spawnIndex)
        : await validateAndGetAgentTemplate({ ...params, agentTypeStr, parentAgentTemplate })
      if (!resolved || isContextPrunerAgentId(agentTypeStr) ||
        isContextPrunerAgentId(resolved.agentType) || isContextPrunerAgentId(resolved.agentTemplate.id)) {
        throw new Error('Agent is unavailable through this spawn route')
      }
      const { agentTemplate, agentType } = resolved
      if (!params.resolvedSpawnTargets) validateAgentInput(agentTemplate, agentType, prompt, spawnParams)
      validateVersionedAgentHandoff({ agentType, handoff })
      const canonicalHandoff =
        handoff && typeof handoff === 'object' && handoff.schemaVersion === 1
          ? (handoff as AgentHandoff)
          : undefined
      // Tolerate an absent fileContext/projectRoot: '' keeps lease and
      // capability scope checks failing closed instead of throwing.
      const effectiveAgentTemplate = deriveSpawnTemplateCapabilities({
        agentTemplate,
        parentAgentTemplate,
        handoff: canonicalHandoff,
        projectRoot: resolveProjectRootOrEmpty(params.fileContext),
      })
      const serializedHandoff = handoff ? JSON.stringify(handoff) : ''
      const contextWindowTokens = params.resolveModelContextWindow?.({
        agentId: effectiveAgentTemplate.id,
        model: effectiveAgentTemplate.model,
      })
      const selection = selectAgentAttempt({
        candidates: [
          {
            template: effectiveAgentTemplate,
            contextWindowTokens,
            explicitRoute: true,
          },
        ],
        requiredTools: canonicalHandoff?.permissions.allowedTools ?? [],
        requiredWritablePaths:
          canonicalHandoff?.permissions.writablePaths ?? [],
        minimumContextTokens:
          contextWindowTokens === undefined
            ? undefined
            : Math.max(
                2_048,
                Math.ceil(
                  (serializedHandoff.length + (prompt?.length ?? 0)) / 2,
                ),
              ),
        runningForRoot: input.background
          ? (parentAgentState.backgroundAgentJobs?.filter(
              (job) => job.status === 'running',
            ).length ?? 0)
          : 0,
        maxRunningForRoot: 8,
      })
      const runtimeSpawnParams = buildSpawnParamsWithHandoff({
        agentType,
        handoff,
        spawnParams,
      }) as Record<string, unknown> | undefined
      return {
        spawnIndex,
        input,
        agentTemplate: selection.candidate.template,
        agentType,
        runtimeSpawnParams,
        capabilityId: selection.capabilityId,
        schedulingReasons: selection.reasons,
        handoff: canonicalHandoff,
        subAgentState: createAgentState(
          agentType,
          selection.candidate.template,
          parentAgentState,
          {},
          spawnBatchCloneCache,
        ),
      }
    }),
  )

  params.signal.throwIfAborted()
  const validatedAgents: ValidatedSpawnAgent[] = []
  for (const [index, result] of preflight.entries()) {
    if (result.status === 'fulfilled') {
      validatedAgents.push(result.value)
      continue
    }
    const { input, spawnIndex } = eligibleAgents[index]
    logger.warn(
      { error: result.reason, toolName: toolCall.toolName, toolCallId: toolCall.toolCallId, spawnIndex },
      'Agent rejected during spawn preflight',
    )
    const routeUnavailable = result.reason !== null && typeof result.reason === 'object' &&
      result.reason.code === 'provider_configuration'
    reports[spawnIndex] = {
      agentType: input.agent_type,
      agentName: input.agent_type,
      value: {
        status: 'rejected',
        errorCode: routeUnavailable ? 'child_route_unavailable' : 'spawn_preflight_failed',
        errorMessage: routeUnavailable
          ? 'The selected child model/provider route is unavailable. Configure a supported route for this agent.'
          : 'Agent failed preflight. Check its handoff, permissions, and scheduling requirements.',
      },
    }
  }

  // Background agents are launched detached: their executeSubagent promise is
  // not awaited, the coroutine runs as a fire-and-forget same-process job, and
  // spawn_agents returns immediately with a per-agent jobId report. The parent
  // polls progress via check_background_agent. Only foreground (blocking)
  // agents go through the Promise.allSettled aggregation path.
  const backgroundAgents = validatedAgents.filter(
    (validated) => validated.input.background,
  )
  let verifiedExcerptsForSpawn: VerifiedExcerpt[] = []
  try {
    verifiedExcerptsForSpawn = getVerifiedMemoryExcerpts(parentAgentState, {
      limit: 5,
      maxCharsPerExcerpt: 2_000,
    }).slice(0, 5)
  } catch {
    verifiedExcerptsForSpawn = []
  }
  const forwardVerifiedExcerpts = (
    subAgentState: AgentState,
    excerpts: VerifiedExcerpt[],
  ) => {
    try {
      if (!excerpts || excerpts.length === 0) return
      if (!subAgentState || typeof subAgentState !== 'object') return
      const bounded = excerpts.slice(0, 5).map((entry) => ({
        path: entry.path,
        ...(entry.excerpt ? { excerpt: entry.excerpt.slice(0, 500) } : {}),
      }))
      const record = subAgentState as unknown as Record<string, unknown>
      if (Array.isArray(record['verifiedMemoryExcerpts'])) {
        record['verifiedMemoryExcerpts'] = [
          ...((record['verifiedMemoryExcerpts'] as unknown[]) ?? []),
          ...bounded,
        ].slice(0, 5)
        return
      }
      if (
        'verifiedMemoryExcerpts' in record &&
        record['verifiedMemoryExcerpts'] === undefined
      ) {
        record['verifiedMemoryExcerpts'] = bounded
        return
      }
      // Fallback: bounded prompt-prefix injection via a system-tagged context
      // message so the child can consume verified memory without schema changes.
      const lines = bounded.map((entry) =>
        entry.excerpt ? `- ${entry.path}: ${entry.excerpt}` : `- ${entry.path}`,
      )
      const text = `<system>Verified memory excerpts (bounded, ${bounded.length} paths):\n${lines.join('\n').slice(0, 2500)}</system>`
      const history = (subAgentState as AgentState).messageHistory
      if (Array.isArray(history)) {
        history.unshift({
          role: 'user',
          content: [{ type: 'text', text }],
          tags: ['SUBAGENT_CONTEXT'],
          keepDuringTruncation: true,
        } as unknown as AgentState['messageHistory'][number])
      }
    } catch {
      // Best-effort forwarding only.
    }
  }
  const isDiscoveryAgentType = (agentType: string): boolean => {
    // query_index/code_search are TOOLS, not spawnable agent templates.
    // Only file-picker/file-lister remain discovery agent types for shard claim.
    return agentType === 'file-picker' || agentType === 'file-lister'
  }
  let nextDiscoveryCoverage = parentAgentState.discoveryCoverage
  for (const validated of validatedAgents) {
    if (isDiscoveryAgentType(validated.agentType)) {
      const question = buildDiscoveryQuestion({
        agentType: validated.agentType,
        prompt: validated.input.prompt,
        objective: validated.handoff?.objective,
        spawnParams: validated.runtimeSpawnParams,
      })
      const taskId =
        validated.handoff?.taskId ??
        parentAgentState.runId ??
        parentAgentState.agentId
      const claimed = tryClaimDiscoveryShard({
        existing: nextDiscoveryCoverage,
        agentType: validated.agentType,
        question,
        workspaceRevision: parentAgentState.workspaceState?.revision,
        taskId,
        workspaceSnapshotId: parentAgentState.workspaceState?.snapshotId,
        now: (params.clock ?? realClock).now(),
      })
      nextDiscoveryCoverage = claimed.state
      // A duplicate claim serves the existing receipt: leave the shard key
      // unset so later completeDiscoveryShard is a no-op for this spawn.
      // This preserves file-picker/file-lister dedup without throwing the
      // whole spawn batch on a duplicate claim.
      if (!claimed.duplicate) {
        validated.discoveryShardKey = claimed.shardKey
      }
      // Host-backed children receive their own revocable context. A copy in
      // pinned history would survive both actor isolation and a later forget.
      if (!params.resolveMemoryAuthority && !params.prepareRepositoryContext)
        forwardVerifiedExcerpts(validated.subAgentState, verifiedExcerptsForSpawn)
    }
  }
  // Commit the whole batch of claims at once. If any claim is rejected, the
  // parent state remains unchanged instead of retaining an active shard for an
  // agent that was never launched.
  parentAgentState.discoveryCoverage = nextDiscoveryCoverage
  // Spawns whose `spawn_started` ledger event has already been emitted. A
  // rejected batch must terminate them, or the control-plane ledger keeps
  // reporting spawns that were never launched as in-flight for the rest of the
  // turn.
  const startedSpawnIds = new Set<string>()
  // Agent ids whose background coroutine WAS launched (mirrors
  // `wiredBackgroundJobIds`, which is declared in the launch loop below): a
  // live coroutine owns its own terminal transitions — the lease release,
  // shard completion, and ledger closure in its settle handlers — so rollback
  // must neither free its lease (opening an overlap-conflict window for a
  // subsequent spawn) nor emit an `interrupted` event that pairs with the
  // `spawn_finished` it settles with.
  const wiredBackgroundAgentIds = new Set<string>()
  const releaseUnlaunchedPathLeases = () => {
    for (const validated of validatedAgents) {
      if (!wiredBackgroundAgentIds.has(validated.subAgentState.agentId)) {
        validated.releasePathLease?.()
      }
    }
  }
  // Release everything the batch already claimed when a whole-batch step
  // fails, so a rejected batch never leaves an active workspace path lease, an
  // active discovery shard, or an unterminated `spawn_started` behind for an
  // agent that was never launched. Agents whose coroutines already launched
  // (see `wiredBackgroundAgentIds`) are skipped: their settle handlers own
  // every terminal transition.
  const rollbackValidatedClaims = (reason: string, entries = validatedAgents) => {
    for (const validated of entries) {
      if (wiredBackgroundAgentIds.has(validated.subAgentState.agentId)) {
        continue
      }
      validated.releasePathLease?.()
      parentAgentState.discoveryCoverage = completeDiscoveryShard({
        existing: parentAgentState.discoveryCoverage,
        shardKey: validated.discoveryShardKey,
        status: 'interrupted',
        now: (params.clock ?? realClock).now(),
      })
      // `interrupted` is the terminal marker reconcileInterruptedLedgerSpawns
      // recognizes, so a spawn that never launched settles in the ledger
      // instead of staying pending. Emitted at most once per started spawn.
      if (startedSpawnIds.delete(validated.subAgentState.agentId)) {
        appendOrchestrationEvent({
          state: parentAgentState,
          event: {
            type: 'interrupted',
            runId: parentAgentState.runId ?? parentAgentState.agentId,
            subjectType: 'spawn',
            subjectId: validated.subAgentState.agentId,
            reason,
            workspaceRevision: parentAgentState.workspaceState?.revision,
            workspaceSnapshotId: parentAgentState.workspaceState?.snapshotId,
          },
        })
      }
    }
  }
  try {
    for (const validated of validatedAgents) {
      const ownerAgentId = validated.subAgentState.agentId
      validated.releasePathLease = acquireRenewingWorkspacePathLease({
        ...params.workspacePathLeaseOptions,
        state: parentAgentState,
        projectRoot: resolveProjectRootOrEmpty(params.fileContext),
        ownerAgentId,
        taskId: validated.handoff?.taskId,
        paths: validated.handoff?.permissions.writablePaths ?? [],
        clock: leaseClock,
        onHeartbeatError: (error) =>
          logger.warn(
            { agentId: ownerAgentId, error: String(error) },
            'Workspace path lease heartbeat failed; retaining scope until settlement',
          ),
      })
    }
  } catch (error) {
    rollbackValidatedClaims(
      'Workspace path lease acquisition failed before the spawn was launched.',
    )
    throw error
  }
  try {
    for (const validated of validatedAgents) {
      appendOrchestrationEvent({
        state: parentAgentState,
        event: {
          type: 'spawn_started',
          runId: parentAgentState.runId ?? parentAgentState.agentId,
          spawnId: validated.subAgentState.agentId,
          taskId: validated.handoff?.taskId,
          agentType: validated.agentType,
          parentRunId: parentAgentState.runId ?? parentAgentState.agentId,
          capabilityId: validated.capabilityId,
          workspaceRevision: parentAgentState.workspaceState?.revision,
          workspaceSnapshotId: parentAgentState.workspaceState?.snapshotId,
        },
      })
      startedSpawnIds.add(validated.subAgentState.agentId)
    }
  } catch (error) {
    // No child has launched. Release even if the start bookkeeping failed.
    releaseUnlaunchedPathLeases()
    throw error
  }
  // Claim the whole background batch's capacity in ONE atomic check that also
  // pre-allocates every job id: a concurrent spawn can no longer land between
  // a batch preflight and a per-job allocation and reject mid-batch after
  // earlier coroutines were already launched. Either every id exists (and
  // every coroutine below is launched), or nothing is launched and the leases
  // and discovery shards taken for the validated batch are rolled back.
  // Pre-allocation is also required because executeSubagent fires
  // onResponseChunk(startEvent) synchronously — before it returns the
  // coroutine promise — so each chunk handler needs a valid jobId already.
  let backgroundJobs: BackgroundAgentJob[] = []
  if (backgroundAgents.length > 0) {
    try {
      backgroundJobs = allocateBackgroundAgentJobBatch({
        agents: backgroundAgents.map((validated) => ({
          agentType: validated.agentType,
          agentName: validated.agentTemplate.displayName,
        })),
        owner: {
          clientSessionId: params.clientSessionId,
          rootRunId:
            parentAgentState.ancestorRunIds[0] ??
            parentAgentState.runId ??
            parentAgentState.agentId,
          parentRunId: parentAgentState.runId ?? parentAgentState.agentId,
          parentAgentId: parentAgentState.agentId,
          userInputId,
        },
      })
    } catch (error) {
      rollbackValidatedClaims(
        'Background agent job allocation failed before the spawn was launched.',
      )
      throw error
    }
  }
  // Every job allocated above is already 'running' in the registry while still
  // holding only the allocation placeholder promise: no settle handler is wired
  // until attachBackgroundAgentPromise below, and nothing reaps background
  // agent jobs. A throw inside this loop (extractSubagentContextParams,
  // createCombinedAbortSignal, or a synchronous executeSubagent throw) would
  // therefore strand the not-yet-launched jobs 'running' forever, permanently
  // consuming the process-wide (32) and per-root (8) background budget. Track
  // the jobs whose coroutine WAS launched — those keep normal settle handling
  // and must never be abandoned — and terminally abandon only the rest.
  const wiredBackgroundJobIds = new Set<string>()
  const releaseJournal = new Map<string, () => void>()
  try {
    // Acquire every admitted connection interest before starting a coroutine.
    // A failing retain cannot leave part of the batch untracked.
    for (const job of backgroundJobs) {
      const release = retainJournalForChild(
        params.journalWriter,
        job.jobId,
        parentAgentState.runId,
      )
      if (release) releaseJournal.set(job.jobId, release)
    }
    for (const [backgroundIndex, validated] of backgroundAgents.entries()) {
      const {
        agentTemplate,
        agentType,
        runtimeSpawnParams,
        subAgentState,
        spawnIndex,
      } = validated
      const { prompt } = validated.input

      const contextParams = extractSubagentContextParams(params)

      // jobId pre-allocated with the rest of the batch above.
      const job = backgroundJobs[backgroundIndex]
      job.managedCancellation = true
      // Keep the combined signal in its own binding: it installs an abort
      // listener on BOTH inputs, and neither fires when the job settles
      // normally, so its cleanup() must run on settle or that listener (plus a
      // closure over this job's AbortController) stays attached to the
      // long-lived parent signal for the rest of the run.
      const combinedSignal = contextParams.signal
        ? createCombinedAbortSignal(
            contextParams.signal,
            job.abortController.signal,
          )
        : undefined
      const backgroundSignal = combinedSignal ?? job.abortController.signal
      parentAgentState.backgroundAgentJobs ??= []
      parentAgentState.backgroundAgentJobs.push({
        jobId: job.jobId,
        agentType,
        status: 'running',
        startedAt: job.startedAt,
        ...(parentAgentState.runId
          ? { parentRunId: parentAgentState.runId }
          : {}),
      })

      // P2-T2: durable parent spawn intent for the background child, appended
      // AT LAUNCH TIME. The loop-level spawn append (run-programmatic-step)
      // only fires at the parent's NEXT step_boundary from childRunIds, which
      // the detached settle chain fills asynchronously — so a parent turn
      // that ends first left NO durable intent in the journal. childRunId is
      // not yet known while the coroutine is detached (it is minted inside
      // the child's own loopAgentSteps call), so correlate on the allocated
      // jobId and keep the payload minimal. Fail-open: a journal failure
      // must never fail the background job.
      const backgroundWriter = params.journalWriter
      const parentRunId = parentAgentState.runId
      const journalInterest = releaseJournal.get(job.jobId)
      const releaseInterest = () => {
        if (journalInterest && releaseJournal.get(job.jobId) === journalInterest) {
          releaseJournal.delete(job.jobId)
          journalInterest()
        }
      }
      const recordLaunch = async () => {
        if (!parentRunId || !backgroundWriter) return
        const event = {
          eventType: 'spawn' as const,
          stepNumber: 0,
          correlation: job.jobId,
          payload: { agentType, background: true, jobId: job.jobId },
        }
        if (releaseJournal.has(job.jobId) && backgroundWriter.appendDurable) {
          // Built-in admission must not run a child with a lost launch record.
          await backgroundWriter.appendDurable(parentRunId, event)
        } else {
          // Preserve compatibility for embedders that supply observation-only journals.
          try {
            backgroundWriter.append(parentRunId, event)
          } catch (error) {
            logger.warn(
              { jobId: job.jobId, agentType, error: String(error) },
              'Background spawn observation unavailable',
            )
          }
        }
      }
      const lifecycle = {
        parent: {
          agentId: parentAgentState.agentId,
          runId: job.owner.parentRunId,
          rootRunId: job.owner.rootRunId,
        },
        jobId: job.jobId,
        agentId: subAgentState.agentId,
        agentType,
      }
      const publishLifecycle = async (event: BackgroundAgentLifecycle) => {
        if (event.state === 'launched') return await params.backgroundAgentLifecycle?.(event)
        try { return await params.backgroundAgentLifecycle?.(event) } catch {
          logger.warn({ jobId: job.jobId }, 'Background agent notice could not be retained')
        }
      }
      let retainedByMailbox: boolean | void
      try {
        await recordLaunch()
        retainedByMailbox = await publishLifecycle({
          ...lifecycle,
          state: 'launched',
          cancel: () => {
            const result = cancelBackgroundAgentJob(job.jobId, leaseClock.now())
            return 'errorMessage' in result ? 'unavailable' : result.cancelled ? 'requested' : 'too-late'
          },
        })
      } catch (error) {
        // Admission is per entry once a prior worker may be live. Never hide
        // an accepted ID or suppress joined siblings behind a later refusal.
        combinedSignal?.cleanup()
        releaseInterest()
        const reason = error instanceof Error ? error.message : String(error)
        abandonPreLaunchBackgroundAgentJob(job, reason, leaseClock.now())
        const intent = parentAgentState.backgroundAgentJobs!.find((entry) => entry.jobId === job.jobId)!
        intent.status = 'error'
        intent.completedAt = leaseClock.now()
        intent.error = reason
        rollbackValidatedClaims(reason, [validated])
        reports[spawnIndex] = {
          agentType,
          agentName: agentTemplate.displayName,
          value: { status: 'rejected', errorMessage: reason },
        }
        continue
      }
      job.delivery = retainedByMailbox === true && parentAgentState.ancestorRunIds.length === 0
        ? 'durable'
        : retainedByMailbox !== undefined ? 'live-only' : 'unmanaged'

      // Detached coroutine: do NOT await. The unified job-registry core (via
      // the background-agent adapter) is the source of truth for lifecycle
      // and the buffered chunk stream that check_background_agent polls; the
      // adapter owns only this job's AbortController and capacity limits.
      const detachedPromise = executeSubagent({
        ...contextParams,
        detached: true,
        signal: backgroundSignal,
        ancestorRunIds: parentAgentState.ancestorRunIds,
        userInputId: `${userInputId}-${agentType}${subAgentState.agentId}`,
        prompt: prompt || '',
        spawnParams: runtimeSpawnParams,
        agentTemplate,
        parentAgentState,
        agentState: subAgentState,
        fingerprintId,
        spawnToolCallId: toolCall.toolCallId,
        spawnIndex,
        // P2-T2b: thread the job -> parent-run linkage so the child itself can
        // journal its backgroundLink spawn event at its runId-mint site inside
        // loopAgentSteps — the launch-time intent above could only correlate on
        // jobId because the childRunId did not exist yet, and this link is what
        // a later resume (resumeBackgroundFromOwnJournal) reads back to find
        // the child's own journal stream. Guarded: a background spawn of a
        // non-journaled parent passes no link, and the append inside
        // loopAgentSteps is separately guarded on journalWriter, so an
        // unjournaled run appends nothing (byte-identical default path). The
        // executeSubagent options type derives from loopAgentSteps' params, so
        // the new optional field flows through without touching
        // spawn-agent-utils.
        ...(parentAgentState.runId
          ? {
              backgroundJobLink: {
                jobId: job.jobId,
                parentRunId: parentAgentState.runId,
              },
            }
          : {}),
        // Background agents are detached; the parent never waits for them, so
        // the "only child" step-count semantics (tuned for blocking spawns the
        // parent blocks on) never apply. Force false regardless of how many
        // agents are in the batch.
        isOnlyChild: false,
        excludeToolFromMessageHistory: false,
        fromHandleSteps: false,
        parentSystemPrompt,
        parentTools: agentTemplate.inheritParentSystemPrompt
          ? parentTools
          : undefined,
        onResponseChunk: (chunk: string | PrintModeEvent) => {
          // Buffer the chunk for polling. We do NOT forward background agent
          // chunks to writeToClient/sendSubagentChunk because the parent has
          // already moved past this tool call — surfacing interleaved output
          // would confuse the active turn.
          if (typeof chunk === 'string') {
            appendBackgroundAgentChunk(job.jobId, {
              type: 'text',
              payload: chunk,
              timestamp: Date.now(),
            })
            return
          }
          appendBackgroundAgentChunk(job.jobId, {
            type: chunk.type,
            payload: chunk,
            timestamp: Date.now(),
          })
          try {
            const milestone = backgroundAgentStatusForChunk(chunk)
            if (milestone !== undefined) {
              emitBackgroundAgentStatus(job.jobId, milestone)
            }
          } catch {
            // Best-effort milestone only; chunk buffering above already succeeded.
          }
        },
      })

      // The coroutine is now live even before its promise reaches the job
      // registry. Rollback must leave its scope with the settle chain.
      wiredBackgroundJobIds.add(job.jobId)
      wiredBackgroundAgentIds.add(subAgentState.agentId)
      const scopeClosed = Promise.withResolvers<void>()
      let terminalReceipt: AgentReceipt | undefined
      let terminalOutcome: RunOutcome | undefined
      let childState = subAgentState
      let terminalError: string | undefined
      const settle = async (result?: Awaited<typeof detachedPromise>, error?: unknown) => {
        const cancelRequested = beginBackgroundAgentSettlement(job)
        combinedSignal?.cleanup()
        childState = result?.agentState ?? subAgentState
        const cleanupUnconfirmed = childState.runOutcome?.cause?.code === SUPERVISED_CLEANUP_UNCONFIRMED
        const cancelled = cancelRequested && !cleanupUnconfirmed
        const receiptState: AgentState = cancelled ? {
          ...childState,
          runOutcome: {
            termination: 'cancelled',
            cause: { code: 'background_agent_cancelled', message: BACKGROUND_AGENT_CANCEL_REASON },
          },
          taskAcceptance: { status: 'unknown' },
        } : childState
        terminalOutcome = receiptState.runOutcome
        terminalError = cancelled ? BACKGROUND_AGENT_CANCEL_REASON
          : error !== undefined ? (error instanceof Error ? error.message : String(error))
          : undefined
        const receiptInput = {
          agentType,
          agentId: childState.agentId,
          handoff: validated.handoff,
          spawnParams: runtimeSpawnParams,
          output: result?.output,
          agentState: receiptState,
          status: cancelled ? 'cancelled' as const : result ? undefined : 'failed' as const,
          error: cancelled ? undefined : error,
        }
        let childSucceeded = false
        let receiptReconciled = false
        try {
          const supervised = result?.supervisedReceipt
          let receipt: AgentReceipt
          if (supervised) {
            receipt = cancelled
              ? { ...supervised, status: 'cancelled', runOutcome: receiptState.runOutcome, taskAcceptance: receiptState.taskAcceptance }
              : supervised
          } else {
            try {
              receipt = await buildRuntimeAgentReceiptWithArtifacts(receiptInput)
            } catch (receiptError) {
              const message = receiptError instanceof Error ? receiptError.message : String(receiptError)
              logger.warn({ jobId: job.jobId, error: message }, 'Could not build background receipt with artifacts')
              if (!cancelled && !cleanupUnconfirmed) {
                terminalError = message
                terminalOutcome = { termination: 'failed', cause: { code: 'background_receipt_unavailable', message } }
              }
              receipt = buildRuntimeAgentReceipt({
                ...receiptInput,
                output: undefined,
                status: cancelled ? 'cancelled' : 'failed',
                error: cancelled ? undefined : receiptError,
                agentState: { ...receiptState, runOutcome: terminalOutcome },
              })
            }
          }
          if (isPartialExhaustion(receipt.runOutcome?.termination) && receipt.status !== 'partial') {
            receipt = { ...receipt, status: 'partial' }
          }
          terminalReceipt = receipt
          const childCancelled = receipt.runOutcome?.termination === 'cancelled' || receipt.status === 'cancelled'
          childSucceeded = receipt.runOutcome
            ? receipt.runOutcome.termination === 'completed'
            : receipt.status === 'completed'
          const intent = parentAgentState.backgroundAgentJobs?.find((entry) => entry.jobId === job.jobId)
          if (intent) {
            intent.status = childCancelled ? 'cancelled' : childSucceeded ? 'completed' : 'error'
            intent.completedAt = leaseClock.now()
            intent.childRunId = childState.runId
            intent.receipt = receipt
            intent.error = terminalError ?? receipt.runOutcome?.cause?.message
          }
          // Receipt retention and execution status are independent of parent
          // ledger/projection failures. Never reclassify a decided receipt.
          try {
            mergeChildEvidenceIntoParent({ parentAgentState, childAgentState: childState })
            reconcileAgentReceiptIntoParent({
              parentAgentState,
              receipt,
              agentType,
              objective: validated.handoff?.objective,
              spawnId: subAgentState.agentId,
            })
            receiptReconciled = true
            if (childSucceeded) {
              parentAgentState.discoveryCoverage = recordDiscoveryResult({
                existing: parentAgentState.discoveryCoverage,
                agentType,
                question: buildDiscoveryQuestion({
                  agentType,
                  prompt: validated.input.prompt,
                  objective: validated.handoff?.objective,
                  spawnParams: runtimeSpawnParams,
                }),
                result: result?.output,
                workspaceRevision: parentAgentState.workspaceState?.revision,
                workspaceSnapshotId: parentAgentState.workspaceState?.snapshotId,
                verifiedPaths: getVerifiedMemoryPaths(parentAgentState),
              })
            }
          } catch (projectionError) {
            logger.warn({ jobId: job.jobId, error: String(projectionError) }, 'Background receipt could not be reconciled into the parent')
          }
          return {
            agentId: childState.agentId,
            agentName: agentTemplate.displayName,
            agentType,
            output: receipt.output,
            agentReceipt: receipt,
            creditsUsed: childState.creditsUsed || 0,
          }
        } finally {
          parentAgentState.creditsUsed += childState.creditsUsed || 0
          parentAgentState.discoveryCoverage = completeDiscoveryShard({
            existing: parentAgentState.discoveryCoverage,
            shardKey: validated.discoveryShardKey,
            status: receiptReconciled ? childSucceeded ? 'completed' : 'failed' : 'interrupted',
            now: leaseClock.now(),
          })
        }
      }
      attachBackgroundAgentPromise(job, detachedPromise.then(
        (result) => settle(result),
        (error) => settle(undefined, error),
      ).finally(() => {
        afterSubagentCleanup(subAgentState, () => {
          try {
            validated.releasePathLease?.()
          } finally {
            scopeClosed.resolve()
          }
        })
      }))
      const executed = job.promise.then(() => undefined, (error: unknown) =>
        error instanceof Error ? error.message : String(error),
      )
      const custody = executed.then(async (error) => {
        const append = backgroundWriter?.appendDurable?.bind(backgroundWriter)
        let settlementPersistence: Awaited<ReturnType<typeof retainBackgroundSettlement>> | undefined
        try {
          if (parentRunId && journalInterest) {
            settlementPersistence = append ? await retainBackgroundSettlement({
              append,
              reader: params.journalReader,
              parentRunId,
              jobId: job.jobId,
              agentType,
              childRunId: childState.runId,
              receipt: terminalReceipt,
              ownsInterest: () => releaseJournal.get(job.jobId) === journalInterest &&
                isCurrentBackgroundAgentJob(job),
            }) : { status: 'unconfirmed', reason: 'write-failed' }
            const intent = parentAgentState.backgroundAgentJobs?.find((entry) => entry.jobId === job.jobId)
            if (intent) intent.settlementPersistence = settlementPersistence
            if (settlementPersistence.status === 'unconfirmed') {
              logger.warn({ jobId: job.jobId, reason: settlementPersistence.reason }, 'Background settlement retention unconfirmed')
              emitBackgroundAgentStatus(job.jobId, `Settlement retention unconfirmed: ${settlementPersistence.reason}`)
            }
          }
        } finally {
          // Retention and the cleanup recovery scope have different owners.
          // Disk loss or absent cleanup proof must not pin this connection.
          releaseInterest()
        }
        const outcome = createBackgroundCompletion({
          jobId: job.jobId,
          agentId: subAgentState.agentId,
          label: agentTemplate.displayName,
          receipt: terminalReceipt,
          runOutcome: terminalReceipt?.runOutcome ?? terminalOutcome,
          error: terminalError ?? error,
          settlementPersistence,
          childRunId: childState.runId,
          now: leaseClock.now(),
        })
        if (outcome.completion?.status !== 'cleanup-unconfirmed') {
          await scopeClosed.promise
        }
        // For uncertain cleanup the original scope remains quarantined. Only
        // afterSubagentCleanup's positive confirmation can release that lease.
        const notice = await withDetachedSettlementDeadline(() => publishLifecycle({
          ...lifecycle, state: 'settled', outcome,
        }))
        if (notice.kind === 'timeout') {
          logger.warn({ jobId: job.jobId }, 'Background completion notice acknowledgement timed out')
        }
      })
      if (job.delivery === 'durable' || journalInterest) {
        try {
          params.retainDetachedAgent?.(custody, {
            agentId: subAgentState.agentId,
            agentType,
            parentAgentId: parentAgentState.agentId,
            jobId: job.jobId,
            label: agentTemplate.displayName,
          })
        } catch (error) {
          logger.warn({ jobId: job.jobId, error: String(error) }, 'Background host custody could not be registered')
        }
      }
      void custody.catch(() => logger.warn({ jobId: job.jobId }, 'Background scope release failed'))

      reports[spawnIndex] = {
        agentId: subAgentState.agentId,
        agentName: agentTemplate.displayName,
        agentType,
        value: {
          background: true,
          jobId: job.jobId,
          delivery: job.delivery,
          message: job.delivery === 'durable'
            ? 'Agent launched with a durable inbox reservation. Use agent_inbox wait only when blocked on an event.'
            : job.delivery === 'live-only'
              ? 'Agent launched in this actor’s live inbox. Join the outcome before exiting; it is not delivered to a successor actor.'
              : `Agent launched without managed inbox delivery. If available, use check_background_agent({ jobId: "${job.jobId}" }) while this run is active.`,
        } as JSONValue,
      }
    }
  } catch (error) {
    const abandonReason = error instanceof Error ? error.message : String(error)
    const abandonedAt = leaseClock.now()
    const abandoned = backgroundAgents.filter((_, index) => !wiredBackgroundJobIds.has(backgroundJobs[index].jobId))
    for (const [index, job] of backgroundJobs.entries()) {
      if (wiredBackgroundJobIds.has(job.jobId)) continue
      releaseJournal.get(job.jobId)?.()
      abandonPreLaunchBackgroundAgentJob(job, abandonReason, abandonedAt)
      const intent = parentAgentState.backgroundAgentJobs?.find((entry) => entry.jobId === job.jobId)
      if (intent && intent.status === 'running') {
        intent.status = 'error'
        intent.completedAt = abandonedAt
        intent.error = abandonReason
      }
      const { spawnIndex, agentType, agentTemplate } = backgroundAgents[index]
      reports[spawnIndex] ??= {
        agentType,
        agentName: agentTemplate.displayName,
        value: { status: 'rejected', errorMessage: abandonReason },
      }
    }
    if (wiredBackgroundJobIds.size === 0) {
      rollbackValidatedClaims(abandonReason)
      throw error
    }
    rollbackValidatedClaims(abandonReason, abandoned)
  }

  const foregroundAgents = validatedAgents.filter(
    (entry) => !entry.input.background,
  )
  // Normalize each execution independently so its receipt can settle while
  // siblings are still running, including when this execution rejects.
  const executionPromises = foregroundAgents.map(
      async ({
        input,
        agentTemplate,
        agentType,
        runtimeSpawnParams,
        subAgentState,
        spawnIndex,
      }) => {
        const { prompt } = input

        // Extract common context params to avoid bugs from spreading all params
        const contextParams = extractSubagentContextParams(params)

        const result = await executeSubagent({
          ...contextParams,

          // Spawn-specific params
          ancestorRunIds: parentAgentState.ancestorRunIds,
          userInputId: `${userInputId}-${agentType}${subAgentState.agentId}`,
          prompt: prompt || '',
          spawnParams: runtimeSpawnParams,
          agentTemplate,
          parentAgentState,
          agentState: subAgentState,
          fingerprintId,
          spawnToolCallId: toolCall.toolCallId,
          spawnIndex,
          isOnlyChild: foregroundAgents.length === 1,
          excludeToolFromMessageHistory: false,
          fromHandleSteps: false,
          parentSystemPrompt,
          parentTools: agentTemplate.inheritParentSystemPrompt
            ? parentTools
            : undefined,
          onResponseChunk: (chunk: string | PrintModeEvent) => {
            if (typeof chunk === 'string') {
              sendSubagentChunk({
                userInputId,
                agentId: subAgentState.agentId,
                agentType,
                chunk,
                prompt,
              })
              return
            }

            if (chunk.type === 'text') {
              if (chunk.text) {
                writeToClient({
                  ...chunk,
                  agentId: chunk.agentId ?? subAgentState.agentId,
                })
              }
              return
            }

            // Add parentAgentId for proper nesting in UI
            const ensureParentAgentId = () => {
              if (
                chunk.type === 'subagent_start' ||
                chunk.type === 'subagent_finish' ||
                chunk.type === 'subagent_result'
              ) {
                return (
                  chunk.parentAgentId ??
                  subAgentState.parentId ??
                  parentAgentState?.agentId
                )
              }
              if (chunk.type === 'tool_call' || chunk.type === 'tool_result') {
                return (chunk as any).parentAgentId ?? subAgentState.agentId
              }
              return undefined
            }

            const parentAgentId = ensureParentAgentId()
            if (
              parentAgentId !== undefined &&
              (chunk.type === 'subagent_start' ||
                chunk.type === 'subagent_finish' ||
                chunk.type === 'subagent_result' ||
                chunk.type === 'tool_call' ||
                chunk.type === 'tool_result')
            ) {
              writeToClient({ ...chunk, parentAgentId })
              return
            }

            const eventWithAgent = {
              ...chunk,
              agentId: ('agentId' in chunk ? chunk.agentId : undefined) ?? subAgentState.agentId,
            }
            writeToClient(eventWithAgent)
          },
        })
        return { ...result, agentType, agentName: agentTemplate.displayName }
      },
    ).map((execution): Promise<PromiseSettledResult<Awaited<typeof execution>>> =>
      execution.then(
        (value) => ({ status: 'fulfilled', value }),
        (reason) => ({ status: 'rejected', reason }),
      ),
    )
  const results: Awaited<(typeof executionPromises)[number]>[] = []

  const foregroundSettlements = await Promise.allSettled(
    executionPromises.map(async (execution, index): Promise<void> => {
      const result = await execution
      results[index] = result
      // Exception-safe foreground settle chain (mirrors the background settle
      // handlers and the inline handler): every settle step runs inside one
      // try whose finally guarantees the lease release and the discovery-shard
      // completion, so a fault in a settle step can neither leak the
      // workspace path lease nor strand the claimed shard. The
      // catch additionally closes the spawn's `spawn_started` ledger pair
      // with `interrupted` unless the terminal receipt was already
      // reconciled, then rethrows to the collector for this position.
      const validated = foregroundAgents[index]
      const spawnIndex = validated.spawnIndex
      let receiptReconciled = false
      let settleSucceeded = false
      let childSucceeded = false
      try {
        let receipt: AgentReceipt
        if (result.status === 'fulfilled') {
          const { output, agentType, agentName, agentState } = result.value
          const handoff = validated.handoff
          // P2-T8: prefer a supervised spawn's own validated receipt
          // verbatim (see the background settle comment); the in-process
          // path keeps building the receipt here exactly as before.
          receipt =
            result.value.supervisedReceipt ??
            (await buildRuntimeAgentReceiptWithArtifacts({
              agentType,
              agentId: agentState.agentId,
              handoff,
              spawnParams: validated.runtimeSpawnParams,
              output,
              agentState,
            }))
          childSucceeded = receipt.runOutcome
            ? receipt.runOutcome.termination === 'completed'
            : receipt.status !== 'failed' && receipt.status !== 'cancelled'
          // Fold the child's in-process playbook-gate evidence into the
          // parent's ledger before reconciling, so delegated work (e.g. CI
          // run inside basher) satisfies the parent's rules. No-op for a
          // supervised settle: agentState is the parent-built state.
          mergeChildEvidenceIntoParent({
            parentAgentState,
            childAgentState: agentState,
          })
          reconcileAgentReceiptIntoParent({
            parentAgentState,
            receipt,
            agentType,
            objective: handoff?.objective,
            // Ledger pairing keys on the parent-side spawn id (see
            // reconcileAgentReceiptIntoParent's spawnId doc).
            spawnId: agentState.agentId,
          })
          receiptReconciled = true
          reports[spawnIndex] = {
            agentId: agentState.agentId,
            agentName,
            agentType,
            value: receipt.output as JSONValue,
            agentReceipt: receipt as unknown as JSONValue,
            // P2-T2: why the runtime scheduled this spawn (capability tier,
            // context window, handoff constraints). Structured so surfaces can
            // render WHY an agent ran instead of guessing from the type.
            schedulingReasons: validated.schedulingReasons,
          }
        } else {
          const agentTypeStr = validated.input.agent_type
          const handoff = validated.handoff
          receipt = await buildRuntimeAgentReceiptWithArtifacts({
            agentType: agentTypeStr,
            agentId: validated.subAgentState.agentId,
            handoff,
            spawnParams: validated.runtimeSpawnParams,
            output: undefined,
            agentState: validated.subAgentState,
            status: 'failed',
            error: result.reason,
          })
          // Same best-effort evidence fold as the fulfilled branch: an
          // in-process child may have recorded gate evidence before it threw.
          mergeChildEvidenceIntoParent({
            parentAgentState,
            childAgentState: validated.subAgentState,
          })
          reconcileAgentReceiptIntoParent({
            parentAgentState,
            receipt,
            agentType: agentTypeStr,
            objective: handoff?.objective,
            // Ledger pairing keys on the parent-side spawn id (see
            // reconcileAgentReceiptIntoParent's spawnId doc).
            spawnId: validated.subAgentState.agentId,
          })
          receiptReconciled = true
          reports[spawnIndex] = {
            agentType: agentTypeStr,
            agentName: agentTypeStr,
            value: { errorMessage: `Error spawning agent: ${result.reason}` },
            agentReceipt: receipt as unknown as JSONValue,
            schedulingReasons: validated.schedulingReasons,
          }
        }
        // Publish only the reconciled, artifact-settled receipt. The event
        // uses the parent's child identity even if a supervised receipt names
        // the worker's own id; the joined report reuses this same receipt.
        writeToClient({
          type: 'subagent_result',
          agentId: validated.subAgentState.agentId,
          agentType: validated.agentType,
          displayName: validated.agentTemplate.displayName,
          parentAgentId: parentAgentState.agentId,
          spawnToolCallId: toolCall.toolCallId,
          spawnIndex,
          agentReceipt: receipt,
        })
        if (result.status === 'fulfilled' && childSucceeded) {
          parentAgentState.discoveryCoverage = recordDiscoveryResult({
            existing: parentAgentState.discoveryCoverage,
            agentType: validated.agentType,
            question: buildDiscoveryQuestion({
              agentType: validated.agentType,
              prompt: validated.input.prompt,
              objective: validated.handoff?.objective,
              spawnParams: validated.runtimeSpawnParams,
            }),
            result: result.value.output,
            workspaceRevision: parentAgentState.workspaceState?.revision,
            workspaceSnapshotId: parentAgentState.workspaceState?.snapshotId,
            verifiedPaths: getVerifiedMemoryPaths(parentAgentState),
          })
        }
        settleSucceeded = true
      } catch (error) {
        if (!receiptReconciled) {
          appendOrchestrationEvent({
            state: parentAgentState,
            event: {
              type: 'interrupted',
              runId: parentAgentState.runId ?? parentAgentState.agentId,
              subjectType: 'spawn',
              subjectId: validated.subAgentState.agentId,
              reason:
                error instanceof Error
                  ? `Foreground spawn settle failed before reaching its terminal receipt: ${error.message}`
                  : `Foreground spawn settle failed before reaching its terminal receipt: ${String(error)}`,
              workspaceRevision: parentAgentState.workspaceState?.revision,
              workspaceSnapshotId: parentAgentState.workspaceState?.snapshotId,
            },
          })
        }
        throw error
      } finally {
        if (validated.releasePathLease)
          afterSubagentCleanup(validated.subAgentState, validated.releasePathLease)
        parentAgentState.discoveryCoverage = completeDiscoveryShard({
          existing: parentAgentState.discoveryCoverage,
          shardKey: validated.discoveryShardKey,
          status:
            result.status === 'fulfilled'
              ? settleSucceeded
                ? childSucceeded
                  ? 'completed'
                  : 'failed'
                : 'interrupted'
              : 'failed',
          now: (params.clock ?? realClock).now(),
        })
      }
    }),
  )

  for (const [index, settlement] of foregroundSettlements.entries()) {
    if (settlement.status !== 'rejected') continue
    if (agents.length === 1) throw settlement.reason
    const { spawnIndex, agentType, agentTemplate } = foregroundAgents[index]
    logger.warn({ error: settlement.reason, toolCallId: toolCall.toolCallId, spawnIndex }, 'Could not reconcile joined spawn receipt')
    // An unconfirmed receipt at one position must not erase the confirmed
    // results of siblings that already ran or the job IDs that were issued.
    reports[spawnIndex] ??= {
      agentType,
      agentName: agentTemplate.displayName,
      value: { status: 'failed', errorCode: 'spawn_receipt_unconfirmed', errorMessage: 'Joined agent receipt could not be reconciled.' },
    }
  }

  // Aggregate costs from subagents (foreground only; background agent costs
  // are accumulated into their own AgentState and surfaced on poll).
  results.forEach((result, index) => {
    const agentInfo = foregroundAgents[index].input
    let subAgentCredits = 0

    if (result.status === 'fulfilled') {
      subAgentCredits = result.value.agentState.creditsUsed || 0
      // Note (James): Try not to include frequent logs with narrow debugging value.
      // logger.debug(
      //   {
      //     parentAgentId: validatedState.agentState.agentId,
      //     subAgentType: agentInfo.agent_type,
      //     subAgentCredits,
      //   },
      //   'Aggregating successful subagent cost',
      // )
    } else if (result.reason?.agentState?.creditsUsed) {
      // Even failed agents may have incurred partial costs
      subAgentCredits = result.reason.agentState.creditsUsed || 0
      logger.debug(
        {
          parentAgentId: parentAgentState.agentId,
          subAgentType: agentInfo.agent_type,
          subAgentCredits,
        },
        'Aggregating failed subagent partial cost',
      )
    }

    if (subAgentCredits > 0) {
      parentAgentState.creditsUsed += subAgentCredits
      // Note (James): Try not to include frequent logs with narrow debugging value.
      // logger.debug(
      //   {
      //     parentAgentId: validatedState.agentState.agentId,
      //     addedCredits: subAgentCredits,
      //     totalCredits: validatedState.agentState.creditsUsed,
      //   },
      //   'Updated parent agent total cost',
      // )
    }
  })

  return {
    output: jsonToolResult(
      reports.map((report, spawnIndex) => ({
        ...(report ?? {
          agentType: agents[spawnIndex].agent_type,
          agentName: agents[spawnIndex].agent_type,
          value: { status: 'failed', errorCode: 'spawn_report_missing', errorMessage: 'Agent did not produce a spawn report.' },
        }),
        spawnIndex,
      })),
    ),
  }
}) satisfies CodebuffToolHandlerFunction<ToolName>
