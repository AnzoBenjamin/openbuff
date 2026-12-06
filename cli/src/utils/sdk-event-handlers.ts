import { useChatStore } from '../state/chat-store'
import { recordUsageObservation } from './usage-observations'
import { createAgentTelemetryStore, isChildTelemetry } from './agent-telemetry'
import type { AgentTelemetryStore } from './agent-telemetry'
import {
  applyBackgroundAgentObservation,
  backgroundAgentPoll,
  backgroundAgentUpdate,
  isTerminal as isTerminalAgentStatus,
  setAgentEvidence,
  updateBackgroundAgentTranscript,
} from './background-agent-observation'
import { match } from 'ts-pattern'
import {
  runFailureMessage,
  runOutcomeSchema,
  taskAcceptanceSchema,
} from '@codebuff/common/types/run-outcome'
import type {
  RunOutcome,
  TaskAcceptance,
} from '@codebuff/common/types/run-outcome'

import {
  appendTextToAgentBlock,
  appendTextToRootStream,
  appendToolToAgentBlock,
  closeNativeReasoningBlock,
  closeNativeReasoningInAgent,
  markAgentComplete,
  markAgentFailed,
} from './block-operations'
import {
  getCanonicalMutationResult,
  hasMultipartError,
  isTerminalToolBlock,
  getMutationOutcome,
} from './tool-result-normalizer'
import { shouldHideAgent } from './constants'
import {
  adoptRootAgentBlocks,
  appendBlocksToCaller,
  createAgentBlock,
  dropTransientCompactionBlocks,
  extractPlanFromBuffer,
  extractSpawnAgentResultContent,
  findSpawnSlot,
  findUniqueAgentBlock,
  getAgentBaseName,
  getBackgroundShellJobIdFromToolOutput,
  insertPlanBlock,
  markPendingCompactionInterrupted,
  spawnSlotId,
  transformAskUserBlocks,
  updateBlocksRecursively,
  updateToolBlockWithOutput,
} from './message-block-helpers'
import {
  extractDiff,
  extractFilePath,
  getImplementorDisplayName,
  isEditToolBlock,
  isImplementorAgent,
} from './implementor-helpers'
import {
  destinationFromChunkEvent,
  processTextChunk,
} from './stream-chunk-processor'
import { CLI_LIVE_SESSION_ID, LIVE_RENDER_UI_COMMIT, LIVE_TERMINAL_IDLE_MS } from '../types/chat'
import type { RenderUIDelivery } from '@codebuff/common/types/contracts/agent-runtime'

import type { AgentMode } from './constants'
import type { MessageUpdater } from './message-updater'
import type { StatusBarContextUsage } from './status-bar-chips'
import type { StreamController } from '../hooks/stream-state'
import type { StreamStatus } from '../hooks/use-message-queue'
import type {
  AgentContentBlock,
  CompactionCategoryDelta,
  CompactionContentBlock,
  CompactionNotice,
  ContentBlock,
  ToolContentBlock,
} from '../types/chat'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type {
  PrintModeContextWindow,
  PrintModeContextCompaction,
  PrintModeContextCompactionProgress,
  PrintModeContextCompactionStatus,
  PrintModeContextRequestTrim,
  PrintModeEvent as SDKEvent,
  PrintModeJobUpdate,
  PrintModeMemoryReuse,
  PrintModeFinish,
  PrintModePhase,
  PrintModeSubagentFinish,
  PrintModeSubagentResult,
  PrintModeSubagentStart,
  PrintModeToolCall,
  PrintModeToolResult,
  PrintModeToolStart,
} from '@codebuff/common/types/print-mode'
import type { ToolName } from '@openbuff/sdk'
import type { MutableRefObject } from 'react'
import { hasAgentBlock } from './message-block-helpers'

export type SetStreamingAgentsFn = (
  updater: (prev: Set<string>) => Set<string>,
) => void

export type SetStreamStatusFn = (status: StreamStatus) => void

/**
 * Forwards the `context_window` event's usage to the status bar. The payload is
 * the canonical {@link StatusBarContextUsage} the chip selector consumes, so a
 * later additive field cannot go silently missing from one hop.
 *
 * `compactionTriggerTokens` — the runtime's model-aware semantic-compaction
 * trigger budget — is forwarded only when the event supplies it: persisted or
 * replayed events emitted before the field existed omit it, and the chip then
 * renders exactly as it did before. It is forwarded verbatim and therefore NOT
 * bounded by `max` — see `printModeContextWindowSchema`; the status-bar chip
 * suppresses a trigger that reaches `max`.
 */
export type SetContextWindowUsageFn = (
  usage: StatusBarContextUsage | null,
) => void

// Re-exported from its canonical declaration in ../types/chat so existing
// importers of this module keep working while there is only one shape.
export type { CompactionNotice }

// Same reason, for the canonical context-usage shape declared in
// ./status-bar-chips: consumers of this module's setter get the shape from the
// same place rather than restating it.
export type { StatusBarContextUsage }

/**
 * Accumulating setter for the status-bar compaction chip: receives an updater so
 * repeated compactions within one turn can keep counting from the previous
 * notice, and null to clear it when a new turn starts.
 */
export type SetCompactionNoticeFn = (
  update: (previous: CompactionNotice | null) => CompactionNotice | null,
) => void

export type StreamChunkEvent =
  | string
  | {
      type: 'subagent_chunk'
      agentId: string
      agentType: string
      chunk: string
    }
  | {
      type: 'reasoning_chunk'
      agentId: string
      ancestorRunIds: string[]
      chunk: string
    }

export type StreamingState = {
  streamRefs: StreamController
  setStreamingAgents: SetStreamingAgentsFn
  setStreamStatus: SetStreamStatusFn
  setContextWindowUsage: SetContextWindowUsageFn
  setCompactionNotice: SetCompactionNoticeFn
}

export type MessageState = {
  aiMessageId: string
  updater: MessageUpdater
  hasReceivedContentRef: MutableRefObject<boolean>
}

export type SubagentState = {
  addActiveSubagent: (id: string, agentType?: string) => void
  removeActiveSubagent: (id: string) => void
}

export type ModeState = {
  agentMode: AgentMode
  setHasReceivedPlanResponse: (value: boolean) => void
}

export type EventHandlerState = {
  streaming: StreamingState
  message: MessageState
  subagents: SubagentState
  mode: ModeState
  logger: Logger
  setIsRetrying: (retrying: boolean) => void
  onTotalCost?: (cost: number) => void
  /** Hydrate pending telemetry after lifecycle handlers create the instance card. */
  agentTelemetry?: AgentTelemetryStore
}

type TextDelta = { type: 'text' | 'reasoning'; text: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const hiddenToolNames = new Set<ToolName | 'spawn_agent_inline'>([
  'spawn_agent_inline',
  'end_turn',
])

const isHiddenToolName = (
  toolName: string,
): toolName is ToolName | 'spawn_agent_inline' =>
  hiddenToolNames.has(toolName as ToolName | 'spawn_agent_inline')

const ensureStreaming = (state: EventHandlerState) => {
  if (!state.message.hasReceivedContentRef.current) {
    state.message.hasReceivedContentRef.current = true
    state.streaming.setStreamStatus('streaming')
    state.setIsRetrying(false)
  }
}

const appendRootChunk = (state: EventHandlerState, delta: TextDelta) => {
  if (!delta.text) {
    return
  }

  state.message.updater.updateAiMessageBlocks((blocks) =>
    appendTextToRootStream(blocks, delta),
  )

  if (
    state.mode.agentMode === 'PLAN' &&
    delta.type === 'text' &&
    !state.streaming.streamRefs.state.planExtracted
  ) {
    const currentBuffer = `${state.streaming.streamRefs.state.rootStreamBuffer}${delta.text}`
    const rawPlan = extractPlanFromBuffer(currentBuffer)
    if (rawPlan !== null) {
      state.streaming.streamRefs.setters.setPlanExtracted(true)
      state.mode.setHasReceivedPlanResponse(true)
      state.message.updater.updateAiMessageBlocks((blocks) =>
        insertPlanBlock(blocks, rawPlan),
      )
    }
  }
}

const updateStreamingAgents = (
  state: EventHandlerState,
  op: { add?: string; remove?: string },
) => {
  state.streaming.setStreamingAgents((prev) => {
    const next = new Set(prev)
    if (op.remove) {
      next.delete(op.remove)
    }
    if (op.add) {
      next.add(op.add)
    }
    return next
  })
}

type SpawnObservations = {
  called: Map<string, number>
  settled: Set<string>
  started: Set<string>
  reported: Set<string>
  finished: Map<string, PrintModeSubagentFinish>
}

const spawnCallKey = (event: { toolCallId: string; agentId?: string }) =>
  JSON.stringify([event.agentId, event.toolCallId])

const handleSubagentStart = (
  state: EventHandlerState,
  event: PrintModeSubagentStart,
  spawns: SpawnObservations,
) => {
  const { agentId, agentType, parentAgentId, spawnToolCallId, spawnIndex } = event
  if (shouldHideAgent(agentType) || spawns.started.has(agentId)) return
  spawns.started.add(agentId)
  const correlated = spawnToolCallId !== undefined && spawnIndex !== undefined
  const tempId = correlated ? spawnSlotId(spawnToolCallId, spawnIndex) : undefined
  const finished = spawns.finished.get(agentId)
  const alreadyReported = spawns.reported.has(agentId)
  if (!finished && !alreadyReported) state.subagents.addActiveSubagent(agentId, agentType)

  state.message.updater.updateAiMessageBlocks((blocks) => {
    const slot = correlated ? findSpawnSlot(blocks, spawnToolCallId, spawnIndex, parentAgentId) : undefined
    const actual = findUniqueAgentBlock(blocks, (block) => block.agentId === agentId)
    if (slot && slot.agentId !== tempId && slot.agentId !== agentId) return blocks
    if (slot && actual && slot !== actual) return blocks
    const existing = slot ?? actual
    const caller = parentAgentId ?? existing?.parentAgentId
    const agent: AgentContentBlock = {
      ...(existing ?? createAgentBlock({ agentId, agentType })),
      agentId, agentType,
      agentName: event.displayName || existing?.agentName || agentType,
      parentAgentId: caller,
      ...(correlated && { spawnToolCallId, spawnIndex }),
      ...(event.params && { params: event.params }),
      ...(event.prompt && !existing?.initialPrompt && { initialPrompt: event.prompt }),
      ...(existing?.status === 'queued' && { status: 'running' as const }),
    }
    let next = existing
      ? updateBlocksRecursively(blocks, existing.agentId, (block) => block === existing ? agent : block)
      : appendBlocksToCaller(blocks, caller, [agent])
    next = adoptRootAgentBlocks(next, agentId)

    // Triage's prompt is Git evidence, not a captured thought. Its task card
    // has a separate scope preview and an exact evidence inspector.
    const spawnPromptText = getAgentBaseName(event.agentType) === 'review-triage'
      ? undefined
      : event.prompt?.trim()
    if (!finished && !alreadyReported && spawnPromptText) {
      const snippet = spawnPromptText.length > 200
        ? spawnPromptText.slice(0, 200) + '\u2026' : spawnPromptText
      next = appendTextToAgentBlock(next, agentId, snippet, correlated ? 'reasoning' : 'text')
    }
    const finalized = finished ? applySubagentFinish(next, finished, new Set()) : next
    return state.agentTelemetry?.hydrate(finalized) ?? finalized
  })

  if (tempId) state.streaming.streamRefs.setters.removeSpawnAgentInfo(tempId)
  updateStreamingAgents(state, { remove: tempId, add: finished || alreadyReported ? undefined : agentId })
}

const handleSubagentResult = (
  state: EventHandlerState,
  event: PrintModeSubagentResult,
  spawns: SpawnObservations,
) => {
  if (shouldHideAgent(event.agentType) || spawns.reported.has(event.agentId)) return
  const { agentId, agentType, parentAgentId, spawnToolCallId, spawnIndex } = event
  const correlated = spawnToolCallId !== undefined && spawnIndex !== undefined
  state.message.updater.updateAiMessageBlocks((blocks) => {
    const slot = correlated ? findSpawnSlot(blocks, spawnToolCallId, spawnIndex, parentAgentId) : undefined
    const actual = findUniqueAgentBlock(blocks, (block) => block.agentId === agentId)
    if (slot && slot.agentId !== spawnSlotId(spawnToolCallId!, spawnIndex!) && slot.agentId !== agentId) return blocks
    if (slot && actual && slot !== actual) return blocks
    if (actual?.parentAgentId && parentAgentId && actual.parentAgentId !== parentAgentId) return blocks
    if (actual?.spawnToolCallId && correlated &&
        (actual.spawnToolCallId !== spawnToolCallId || actual.spawnIndex !== spawnIndex)) return blocks
    const existing = slot ?? actual
    const caller = parentAgentId ?? existing?.parentAgentId
    const agent = applySpawnAgentResultToBlock({
      ...(existing ?? createAgentBlock({ agentId, agentType })),
      agentId, agentType, agentName: event.displayName,
      parentAgentId: caller,
      ...(correlated ? { spawnToolCallId, spawnIndex } : {}),
    }, { value: event.agentReceipt.output, agentReceipt: event.agentReceipt })
    spawns.reported.add(agentId)
    const next = existing
      ? updateBlocksRecursively(blocks, existing.agentId, (block) => block === existing ? agent : block)
      : appendBlocksToCaller(blocks, caller, [agent])
    const adopted = adoptRootAgentBlocks(next, agentId)
    return state.agentTelemetry?.hydrate(adopted) ?? adopted
  })
  state.subagents.removeActiveSubagent(agentId)
  state.streaming.streamRefs.setters.removeAgentAccumulator(agentId)
  updateStreamingAgents(state, { remove: agentId })
  if (correlated) updateStreamingAgents(state, { remove: spawnSlotId(spawnToolCallId, spawnIndex) })
}

const handleSubagentFinish = (
  state: EventHandlerState,
  event: PrintModeSubagentFinish,
  spawns: SpawnObservations,
) => {
  if (shouldHideAgent(event.agentType) || spawns.finished.has(event.agentId)) return
  spawns.finished.set(event.agentId, event)

  state.streaming.streamRefs.setters.removeAgentAccumulator(event.agentId)
  state.subagents.removeActiveSubagent(event.agentId)

  const unresolvedToolIds = new Set<string>()
  state.message.updater.updateAiMessageBlocks((blocks) => applySubagentFinish(blocks, event, unresolvedToolIds))

  updateStreamingAgents(state, { remove: event.agentId })
  for (const toolCallId of unresolvedToolIds) {
    updateStreamingAgents(state, { remove: toolCallId })
  }
}

const applySubagentFinish = (
  blocks: ContentBlock[], event: PrintModeSubagentFinish, unresolvedToolIds: Set<string>,
): ContentBlock[] => {
  const agent = findUniqueAgentBlock(blocks, (block) => block.agentId === event.agentId)
  if (!agent || agent.backgroundJobId || isTerminalAgentStatus(agent.status)) return blocks
  const failure = runFailureMessage(event) ?? event.error
  const cancelled = event.runOutcome?.termination === 'cancelled'
  if (failure) collectUnresolvedToolIdsForAgent(blocks, event.agentId, unresolvedToolIds)
  const updated = failure ? markAgentFailed(blocks, event.agentId, failure) : markAgentComplete(blocks, event.agentId)
  return updateBlocksRecursively(updated, event.agentId, (block) => block.type === 'agent'
    ? {
        ...block,
        ...(cancelled ? { status: 'cancelled' as const } : {}),
        runOutcome: event.runOutcome,
        taskAcceptance: event.taskAcceptance,
      }
    : block)
}

const collectUnresolvedToolIds = (
  blocks: ContentBlock[],
  out: Set<string>,
): void => {
  for (const block of blocks) {
    if (block.type === 'tool') {
      if (!isTerminalToolBlock(block) && block.outputRaw === undefined) {
        out.add(block.toolCallId)
      }
    } else if (block.type === 'agent' && block.blocks) {
      collectUnresolvedToolIds(block.blocks, out)
    }
  }
}

const collectUnresolvedToolIdsForAgent = (
  blocks: ContentBlock[],
  agentId: string,
  out: Set<string>,
): void => {
  for (const block of blocks) {
    if (block.type !== 'agent') continue
    if (block.agentId === agentId) {
      collectUnresolvedToolIds(block.blocks ?? [], out)
      return
    }
    if (block.blocks) {
      collectUnresolvedToolIdsForAgent(block.blocks, agentId, out)
    }
  }
}

const handleSpawnAgentsToolCall = (
  state: EventHandlerState,
  event: PrintModeToolCall,
  spawns: SpawnObservations,
) => {
  const key = spawnCallKey(event)
  if (spawns.called.has(key) || spawns.settled.has(key)) return
  const { agentId, toolCallId } = event
  const requests: unknown[] = Array.isArray(event.input.agents) ? event.input.agents : []
  spawns.called.set(key, requests.length)
  const placeholders = requests.flatMap((request, spawnIndex) => {
    const entry = isRecord(request) ? request : {}
    const agentType = typeof entry.agent_type === 'string' ? entry.agent_type : 'unknown'
    if (shouldHideAgent(agentType)) return []
    return [{
      ...createAgentBlock({
        agentId: spawnSlotId(toolCallId, spawnIndex), agentType,
        prompt: typeof entry.prompt === 'string' ? entry.prompt : undefined,
        params: isRecord(entry.params) ? entry.params : undefined,
        spawnToolCallId: toolCallId, spawnIndex,
      }),
      parentAgentId: agentId,
      status: 'queued' as const,
    }]
  })
  const batch: ToolContentBlock = {
    type: 'tool', toolName: 'spawn_agents', toolCallId, agentId,
    input: { agents: requests.map((request) => ({
      agent_type: isRecord(request) && typeof request.agent_type === 'string' ? request.agent_type : 'unknown',
    })) },
    lifecycle: 'running',
  }
  state.message.updater.updateAiMessageBlocks((blocks) => {
    const additions = placeholders.filter((placeholder) => !findSpawnSlot(blocks, toolCallId, placeholder.spawnIndex!, agentId))
    return appendBlocksToCaller(blocks, agentId, [...additions, batch])
  })
  if (placeholders.length) state.streaming.setStreamingAgents((prev) =>
    new Set([...prev, ...placeholders.map((block) => block.agentId)]),
  )
}

const handleRegularToolCall = (
  state: EventHandlerState,
  event: PrintModeToolCall,
  onCommitted?: () => void,
) => {
  const newToolBlock: ToolContentBlock = {
    type: 'tool',
    ...(onCommitted && { [LIVE_RENDER_UI_COMMIT]: onCommitted }),
    toolCallId: event.toolCallId,
    toolName: event.toolName as ToolName,
    input: event.input,
    agentId: event.agentId,
    ...(event.includeToolCall !== undefined && {
      includeToolCall: event.includeToolCall,
    }),
    // Carry the `queued` signal so the UI can distinguish a write that is
    // waiting on a prior same-path write (queued) from one that is actively
    // running but has no result yet (pending). Omitted when not queued.
    ...(event.queued !== undefined && { queued: event.queued }),
    // Correlate a run_terminal_command BACKGROUND card with its detached job so
    // live `job_update` events (M5) can update its lifecycle/output in place.
    ...(event.backgroundJobId !== undefined && {
      backgroundJobId: event.backgroundJobId,
    }),
    lifecycle: event.queued === true ? 'queued' : 'running',
  }

  // Nest under the child's agent block whenever the event carries an agentId
  // (keyed by the child's OWN id), NOT only when parentAgentId is also set. A
  // supervised/direct-child tool event can carry the child's agentId with no
  // parentAgentId, and gating on parentAgentId appended the block at ROOT
  // instead of nesting it under the child. Root-append when there is no
  // agentId at all, AND when the referenced agent block does not (yet) exist:
  // appendToolToAgentBlock is a no-op with no matching target, so nesting
  // unconditionally would silently drop the tool card for an event whose
  // agent block was never created, was already completed, or was hidden.
  //
  // RACE SAFETY: the production message updater is
  // `createBatchedMessageUpdater`, which QUEUES the updater and runs it at the
  // next 100ms flush (or on dispose). A decision hoisted into a closure flag
  // read after the updater returns would still be false at the synchronous
  // check. The decision is therefore made INSIDE the single updater that
  // appends the block — it reads the real, current block tree atomically with
  // the append — and the append is IDEMPOTENT by toolCallId: when a queued
  // flush runs after a `tool_result` already materialized the card, or a
  // second flush runs for the same id, the block is not appended again. When
  // the agent block genuinely does not exist yet, the block is appended at
  // ROOT (never dropped) and `adoptOrphanedToolBlock` moves it under the agent
  // once that block appears, so there is never a duplicate or an orphan.
  const agentId = event.agentId
  state.message.updater.updateAiMessageBlocks((blocks) => {
    if (hasToolBlockById(blocks, newToolBlock.toolCallId)) return blocks
    if (agentId && hasAgentBlock(blocks, agentId)) {
      return appendToolToAgentBlock(blocks, agentId, newToolBlock)
    }
    return [...blocks, newToolBlock]
  })
}

// Depth bound for the tool-block tree walk below, mirroring
// MAX_BLOCK_UPDATE_DEPTH in message-block-helpers.ts (the sibling tree walks
// `hasAgentBlock`/`updateBlocksRecursively`/`findAgentTypeById` all cap at the
// same value). hasToolBlockById runs on the hot path of every queued tool_call
// updater flush, so a pathologically deep (or cyclic) block tree must degrade
// instead of overflowing the stack and aborting the message-update flush.
const MAX_TOOL_BLOCK_WALK_DEPTH = 200

/**
 * Recursively detects an existing tool block with `toolCallId` anywhere in the
 * tree (root or nested), so a queued updater that runs more than once — or a
 * result updater that ran before its tool_call's flush — cannot append a second
 * copy of the same card.
 *
 * Depth-capped like the sibling tree walks in message-block-helpers.ts: past
 * the cap the walk stops descending and reports "not found". A tool block that
 * deep is beyond any legitimate agent nesting depth, and returning false there
 * at worst appends at root (the pre-existing orphan path that
 * `adoptOrphanedToolBlock` repairs) instead of crashing the flush.
 */
const hasToolBlockById = (
  blocks: ContentBlock[],
  toolCallId: string,
  _depth = 0,
): boolean =>
  blocks.some((block) =>
    block.type === 'tool'
      ? block.toolCallId === toolCallId
      : block.type === 'agent' &&
          block.blocks &&
          _depth < MAX_TOOL_BLOCK_WALK_DEPTH
        ? hasToolBlockById(block.blocks, toolCallId, _depth + 1)
        : false,
  )

/**
 * Moves any ROOT-level tool blocks whose `toolCallId` is in `toolCallIds` under
 * the agent block identified by `agentId`, returning the original array when
 * nothing moved.
 *
 * This is the counterpart to the race-safe root fallback in
 * `handleRegularToolCall`: under the batched message updater a tool card can be
 * appended at ROOT before its owning agent block exists (the agent's own
 * updater is queued behind it). Once the agent block appears, this re-parents
 * the already-rendered card instead of leaving an orphaned duplicate at root.
 */
const adoptOrphanedToolBlock = (
  blocks: ContentBlock[],
  agentId: string,
  toolCallIds: Set<string>,
): ContentBlock[] => {
  if (toolCallIds.size === 0) return blocks
  const adoptable = blocks.filter(
    (block): block is ToolContentBlock =>
      block.type === 'tool' && toolCallIds.has(block.toolCallId),
  )
  if (adoptable.length === 0) return blocks
  const remaining = blocks.filter(
    (block) => !(block.type === 'tool' && toolCallIds.has(block.toolCallId)),
  )
  let adopted = remaining
  for (const toolBlock of adoptable) {
    adopted = appendToolToAgentBlock(adopted, agentId, toolBlock)
  }
  return adopted
}

const handleToolCall = (
  state: EventHandlerState,
  event: PrintModeToolCall,
  spawns: SpawnObservations,
  onCommitted?: () => void,
) => {
  // Close any open native reasoning blocks when a tool call happens
  // (agent may go directly from thinking to tool calls without emitting text)
  // This must happen BEFORE any early returns (spawn_agents, hidden tools).
  // An agentId means the tool call belongs to that agent's block, so its
  // reasoning closes there regardless of whether parentAgentId is present; a
  // root tool call (no agentId) closes root-level reasoning instead.
  if (event.agentId) {
    // For agent tool calls, close reasoning in that specific agent
    state.message.updater.updateAiMessageBlocks((blocks) =>
      closeNativeReasoningInAgent(blocks, event.agentId as string),
    )
  } else {
    // For root tool calls, close reasoning at root level
    state.message.updater.updateAiMessageBlocks(closeNativeReasoningBlock)
  }

  if (event.toolName === 'spawn_agents') {
    handleSpawnAgentsToolCall(state, event, spawns)
    return
  }

  if (isHiddenToolName(event.toolName)) {
    return
  }

  // REGISTRATION ORDER INVARIANT (race-safe nest-vs-root): register the id in
  // the synchronously-updated streaming registry BEFORE `handleRegularToolCall`
  // queues its block append. The queued updater may flush after a later
  // `tool_result` for the same id; that result's updater consults the registry
  // (already populated here) to recognize the agent block is inbound instead of
  // appending an orphaned ROOT copy. Registering after the call left the
  // registry empty at result time under the batched updater.
  updateStreamingAgents(state, { add: event.toolCallId })
  handleRegularToolCall(state, event, onCommitted)
}

/**
 * Flips a queued tool block back to not-queued (pending) once its per-path
 * write barrier has resolved. The runtime emits a `tool_start` event via a
 * non-blocking `.then` on the barrier promise once the prior same-path write
 * settles, so this always precedes the matching `tool_result`. Uses the same
 * recursive block-lookup style as `updateToolBlockWithOutput` so nested agent
 * tool blocks (when `parentAgentId` is set) are handled.
 */
const handleToolStart = (
  state: EventHandlerState,
  event: PrintModeToolStart,
) => {
  const flipQueued = (blocks: ContentBlock[], depth = 0): ContentBlock[] =>
    blocks.map((block) => {
      if (block.type === 'tool' && block.toolCallId === event.toolCallId) {
        if (isTerminalToolBlock(block)) return block
        return { ...block, queued: false, lifecycle: 'running' as const }
      } else if (
        block.type === 'agent' &&
        block.blocks &&
        depth < MAX_TOOL_BLOCK_WALK_DEPTH
      ) {
        const updatedBlocks = flipQueued(block.blocks, depth + 1)
        // Avoid creating a new agent block ref when nothing changed (shallow reference check to avoid node:util and O(N^2)).
        if (
          updatedBlocks.length === block.blocks.length &&
          updatedBlocks.every(
            (updated, index) => updated === block.blocks![index],
          )
        ) {
          return block
        }
        return { ...block, blocks: updatedBlocks }
      }
      return block
    })

  state.message.updater.updateAiMessageBlocks((blocks) => flipQueued(blocks))
}

const handleTerminalOutputStatus = (
  state: EventHandlerState,
  { toolCallId, idleMs }: Extract<SDKEvent, { type: 'terminal_output_status' }>,
) => {
  const update = (blocks: ContentBlock[], depth = 0): ContentBlock[] => {
    const next = blocks.map((block) => {
      if (block.type === 'agent' && block.blocks && depth < MAX_TOOL_BLOCK_WALK_DEPTH) {
        const children = update(block.blocks, depth + 1)
        return children === block.blocks ? block : { ...block, blocks: children }
      }
      if (
        block.type !== 'tool' || block.toolName !== 'run_terminal_command' ||
        block.toolCallId !== toolCallId || block.lifecycle !== 'running' ||
        block.interrupted || block.backgroundJobId || block.outputRaw !== undefined ||
        block[LIVE_TERMINAL_IDLE_MS] === (idleMs ?? undefined)
      ) return block

      if (idleMs !== null) return { ...block, [LIVE_TERMINAL_IDLE_MS]: idleMs }
      const { [LIVE_TERMINAL_IDLE_MS]: _idle, ...resumed } = block
      return resumed
    })
    return next.every((block, index) => block === blocks[index]) ? blocks : next
  }
  state.message.updater.updateAiMessageBlocks(update)
}

/**
 * Extracts the exact runtime child agent id from a spawn_agents report when
 * available. Older reports only had spawn index metadata; current reports carry
 * this id so out-of-order subagent_start blocks can still receive final output.
 */
const getSpawnResultAgentId = (result: unknown): string | undefined =>
  isRecord(result) &&
  typeof result.agentId === 'string' &&
  result.agentId.trim()
    ? result.agentId
    : undefined

function spawnReportSlots(value: unknown): Map<number, Record<string, unknown>> {
  const slots = new Map<number, Record<string, unknown>>()
  const ambiguous = new Set<number>()
  if (!Array.isArray(value)) return slots
  value.slice(0, 128).forEach((row, position) => {
    if (!isRecord(row) || (typeof row.agentType !== 'string' && typeof row.agentName !== 'string')) return
    const slot = row.spawnIndex ?? position
    if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 0 || slot >= 128 || ambiguous.has(slot)) return
    if (slots.has(slot)) { slots.delete(slot); ambiguous.add(slot) }
    else slots.set(slot, row)
  })
  return slots
}

const compactText = (value: unknown, limit = 600) =>
  typeof value === 'string' ? value.slice(0, limit) : undefined

function compactSpawnReport(row: Record<string, unknown>, spawnIndex: number, agentId?: string) {
  const receipt = readSpawnAgentReceipt(row)
  const raw = isRecord(row.value) && row.value.type === 'structuredOutput' ? row.value.value : row.value
  const value = isRecord(raw) ? Object.fromEntries(
    ['verdict', 'status', 'outcome', 'summary', 'message', 'reason', 'errorMessage', 'error', 'errorCode', 'jobId', 'delivery']
      .flatMap((key) => typeof raw[key] === 'string' ? [[key, compactText(raw[key], key === 'jobId' ? 1024 : 600)]] : []),
  ) : undefined
  const detached = isRecord(raw) && raw.background === true
  return {
    agentId,
    spawnIndex,
    agentName: compactText(row.agentName, 160),
    agentType: compactText(row.agentType, 160),
    ...(detached ? { value: { ...value, background: true } } : value ? { value } : typeof raw === 'string' ? { value: compactText(raw) } : {}),
    ...(isRecord(row.agentReceipt) ? { agentReceipt: {
      status: compactText(receipt.status, 80),
      outcome: receipt.outcome,
      ...(receipt.errorMessage ? { errors: [{ message: compactText(receipt.errorMessage) }] } : {}),
      ...(receipt.runOutcome ? { termination: receipt.runOutcome.termination } : {}),
      ...(receipt.taskAcceptance ? { taskAcceptance: receipt.taskAcceptance.status } : {}),
    } } : {}),
    ...(Array.isArray(row.schedulingReasons) ? {
      schedulingReasons: row.schedulingReasons.filter((reason) => typeof reason === 'string').slice(0, 8).map((reason) => reason.slice(0, 240)),
    } : {}),
  }
}

/** Narrow spawn_agents result.agentReceipt without using any. */
const readSpawnAgentReceipt = (
  result: unknown,
): {
  status?: string
  outcome?: 'schema_invalid' | 'missing_output'
  errorMessage?: string
  runOutcome?: RunOutcome
  taskAcceptance?: TaskAcceptance
} => {
  if (!result || typeof result !== 'object') return {}
  const receipt = (result as { agentReceipt?: unknown }).agentReceipt
  if (!receipt || typeof receipt !== 'object') return {}
  const status =
    typeof (receipt as { status?: unknown }).status === 'string'
      ? (receipt as { status: string }).status
      : undefined
  const errors = (receipt as { errors?: unknown }).errors
  const receiptOutcome = (receipt as { outcome?: unknown }).outcome
  let errorMessage: string | undefined
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errors[0]
    if (
      first &&
      typeof first === 'object' &&
      typeof (first as { message?: unknown }).message === 'string'
    ) {
      errorMessage = (first as { message: string }).message
    }
  }
  const outcome = runOutcomeSchema.safeParse(
    (receipt as { runOutcome?: unknown }).runOutcome,
  )
  const acceptance = taskAcceptanceSchema.safeParse(
    (receipt as { taskAcceptance?: unknown }).taskAcceptance,
  )
  return {
    status,
    outcome: receiptOutcome === 'schema_invalid' || receiptOutcome === 'missing_output'
      ? receiptOutcome : undefined,
    errorMessage,
    ...(outcome.success ? { runOutcome: outcome.data } : {}),
    ...(acceptance.success ? { taskAcceptance: acceptance.data } : {}),
  }
}

const mapReceiptStatusToAgentStatus = (
  receiptStatus: string | undefined,
  hasError: boolean,
  backgroundJobId: string | undefined,
): AgentContentBlock['status'] => {
  // Prefer value-level errors over receipt status.
  if (hasError) return 'failed'
  if (backgroundJobId) return 'running'

  switch (receiptStatus) {
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    case 'partial':
    case 'blocked':
      return 'partial'
    case 'completed':
    case undefined:
      return 'complete'
    default:
      return 'unknown'
  }
}

type EarlyBackgroundUpdates = Map<string, NonNullable<ReturnType<typeof backgroundAgentUpdate>>[]>

const getDetachedJobId = (value: unknown): string | undefined =>
  isRecord(value) && value.background === true && typeof value.jobId === 'string' && value.jobId
    ? value.jobId : undefined

const applySpawnAgentResultToBlock = (
  block: AgentContentBlock,
  result: unknown,
): AgentContentBlock => {
  const receipt = readSpawnAgentReceipt(result)
  const record = isRecord(result) ? result : null
  const hasValue = record?.value != null
  const hasReceipt =
    record?.agentReceipt != null && typeof record.agentReceipt === 'object'

  // Receipt-only results still need status applied (e.g. partial with empty value).
  if (!hasValue && !hasReceipt) {
    return block
  }

  const backgroundJobId = getDetachedJobId(record?.value)

  const existingBlocks = block.blocks ?? []
  const triageRejected = getAgentBaseName(block.agentType) === 'review-triage' && receipt.outcome
  const { content, hasError } = hasValue && !triageRejected && !backgroundJobId
    ? extractSpawnAgentResultContent(record.value)
    : { content: '', hasError: false }
  let finalBlocks = content
    ? setAgentEvidence(existingBlocks, 'final-result', content)
    : existingBlocks

  const nextStatus =
    receipt.runOutcome?.termination === 'cancelled'
      ? 'cancelled'
      : runFailureMessage(receipt)
        ? 'failed'
        : mapReceiptStatusToAgentStatus(
            receipt.status,
            hasError,
            backgroundJobId,
          )

  // Keep the complete validation diagnostic in the set_output tool inspector.
  // The child body should not show a null answer or the beginning of an AJV dump.
  if (triageRejected) {
    const field = receipt.errorMessage?.slice(0, 2_000)
      .match(/should have required property '([a-zA-Z][a-zA-Z0-9_]{0,40})'/)?.[1]
    const summary = triageRejected === 'missing_output'
      ? 'Triage returned no structured result. Fallback routing applies.'
      : `Triage output rejected${field ? ` — missing required field: ${field}` : ' by schema validation'}. Fallback routing applies.`
    if (!finalBlocks.some((entry) => entry.type === 'text' && entry.content === summary)) {
      finalBlocks = setAgentEvidence(finalBlocks, 'final-result', summary)
    }
  } else if ((nextStatus === 'partial' || nextStatus === 'failed' || nextStatus === 'cancelled') &&
      (receipt.errorMessage || runFailureMessage(receipt))) {
    const diagnostic = (receipt.errorMessage ?? runFailureMessage(receipt)!).split('\n').slice(0, 6).join('\n')
    // Keep the failure beside the retained answer in the folded Result too.
    // Reapplying the joined receipt replaces this same semantic slot.
    finalBlocks = setAgentEvidence(finalBlocks, 'final-result',
      content && !content.includes(diagnostic) ? `${content}\n\n${diagnostic}` : content || diagnostic)
  }

  const hasTerminalResult =
    !backgroundJobId &&
    (nextStatus === 'complete' || nextStatus === 'partial' ||
      nextStatus === 'failed' || nextStatus === 'cancelled')

  // The inline Result panel is shown on folded cards. Fold newly settled
  // children immediately unless the user explicitly opened the card, rather
  // than waiting until a later turn collapses previous messages.
  if (hasError || finalBlocks.length > 0 || hasReceipt || backgroundJobId) {
    return {
      ...block,
      ...(hasTerminalResult && !block.userOpened ? { isCollapsed: true } : {}),
      blocks: finalBlocks,
      ...(backgroundJobId ? { backgroundJobId } : {}),
      status: block.backgroundJobId ? block.status
        : block.status === 'cancelled' || (block.status === 'failed' && nextStatus === 'complete') ? block.status
          : nextStatus,
      ...(receipt.runOutcome ? { runOutcome: receipt.runOutcome } : {}),
      ...(receipt.taskAcceptance
        ? { taskAcceptance: receipt.taskAcceptance }
        : {}),
    }
  }

  return block
}

const handleSpawnAgentsResult = (
  state: EventHandlerState,
  event: PrintModeToolResult,
  value: unknown,
  earlyUpdates: EarlyBackgroundUpdates,
  spawns: SpawnObservations,
) => {
  const { toolCallId, agentId: caller } = event
  const key = spawnCallKey(event)
  if (spawns.settled.has(key)) return
  spawns.settled.add(key)
  const reports = spawnReportSlots(value)
  const early: EarlyBackgroundUpdates = new Map()
  const done = new Set<string>()
  for (let index = 0; index < (spawns.called.get(key) ?? 0); index++) done.add(spawnSlotId(toolCallId, index))
  for (const [index, row] of reports) {
    done.add(spawnSlotId(toolCallId, index))
    const realId = getSpawnResultAgentId(row)
    if (realId) {
      spawns.reported.add(realId)
      done.add(realId)
      if (spawns.started.has(realId)) state.subagents.removeActiveSubagent(realId)
    }
    const jobId = getDetachedJobId(row.value)
    if (!jobId) continue
    const samples = earlyUpdates.get(jobId)
    if (samples) early.set(jobId, samples)
    earlyUpdates.delete(jobId)
  }
  state.streaming.setStreamingAgents((prev) => new Set([...prev].filter((id) => !done.has(id))))

  state.message.updater.updateAiMessageBlocks((blocks) => {
    let next = blocks
    const rows: ReturnType<typeof compactSpawnReport>[] = []
    for (const [index, report] of [...reports].sort(([a], [b]) => a - b)) {
      const reportId = getSpawnResultAgentId(report)
      const slot = findSpawnSlot(next, toolCallId, index, caller)
      const optimisticId = spawnSlotId(toolCallId, index)
      const actual = reportId ? findUniqueAgentBlock(next, (block) => block.agentId === reportId) : undefined
      if (slot && reportId && slot.agentId !== optimisticId && slot.agentId !== reportId) continue
      if (slot && actual && slot !== actual) continue
      if (actual?.spawnToolCallId && (actual.spawnToolCallId !== toolCallId || actual.spawnIndex !== index)) continue
      if (caller && actual?.parentAgentId && caller !== actual.parentAgentId) continue
      const existing = slot ?? actual
      const realId = reportId ?? (existing && existing.agentId !== optimisticId ? existing.agentId : undefined)
      const agentType = typeof report.agentType === 'string' ? report.agentType : existing?.agentType ?? 'unknown'
      if (shouldHideAgent(agentType)) continue
      rows.push(compactSpawnReport(report, index, realId))
      const parentAgentId = caller ?? existing?.parentAgentId
      const agentId = realId ?? optimisticId
      const target = applySpawnAgentResultToBlock({
        ...(existing ?? createAgentBlock({ agentId, agentType })),
        agentId, agentType, parentAgentId, spawnToolCallId: toolCallId, spawnIndex: index,
        agentName: typeof report.agentName === 'string' ? report.agentName : existing?.agentName ?? agentType,
      }, report)
      const samples = target.backgroundJobId ? early.get(target.backgroundJobId) : undefined
      const observed = samples?.reduce((card, sample) =>
        applyBackgroundAgentObservation(card, sample, state.message.aiMessageId), target) ?? target
      next = existing
        ? updateBlocksRecursively(next, existing.agentId, (block) => block === existing ? observed : block)
        : appendBlocksToCaller(next, parentAgentId, [observed])
      if (realId) next = adoptRootAgentBlocks(next, realId)
    }
    const failure = hasMultipartError(event.output) || rows.length === 0
    const checked: Partial<ToolContentBlock> = {
      lifecycle: event.actionOutcome?.outcome === 'cancelled' ? 'cancelled'
        : failure || (event.actionOutcome && event.actionOutcome.outcome !== 'succeeded') ? 'failed' : 'succeeded',
      outputRaw: [{ type: 'json', value: rows.length ? rows : {
        errorMessage: compactText(isRecord(value) ? value.errorMessage : undefined) ?? 'No child receipts were reported.',
      } }],
      ...(event.actionOutcome && { actionOutcome: event.actionOutcome }),
    }
    let patched = false
    const settle = (entries: ContentBlock[], depth = 0): ContentBlock[] => entries.map((block) => {
      if (block.type === 'tool' && block.toolName === 'spawn_agents' &&
          block.toolCallId === toolCallId && block.agentId === caller) {
        patched = true
        return { ...block, ...checked, type: 'tool' }
      }
      if (block.type !== 'agent') return block
      const branch = depth < MAX_TOOL_BLOCK_WALK_DEPTH && block.blocks ? settle(block.blocks, depth + 1) : block.blocks
      const unreported = block.spawnToolCallId === toolCallId && block.parentAgentId === caller && block.status === 'queued'
      return unreported || (branch && branch.some((entry, index) => entry !== block.blocks?.[index]))
        ? { ...block, blocks: branch, ...(unreported && { status: 'unknown' as const }) } : block
    })
    next = settle(next)
    if (patched) return next
    return appendBlocksToCaller(next, caller, [{
      ...checked, type: 'tool', toolName: 'spawn_agents', toolCallId, agentId: caller,
      input: { agents: [] },
    }])
  })
}

const appendResultOnlyToolBlockToAgent = (
  blocks: ContentBlock[],
  event: PrintModeToolResult,
): ContentBlock[] => {
  if (!event.agentId) return blocks

  return updateBlocksRecursively(blocks, event.agentId, (block) => {
    if (block.type !== 'agent') return block
    const existingBlocks = block.blocks ?? []
    if (
      existingBlocks.some(
        (child) =>
          child.type === 'tool' && child.toolCallId === event.toolCallId,
      )
    ) {
      return block
    }

    const hasError = event.actionOutcome
      ? event.actionOutcome.outcome !== 'succeeded'
      : hasMultipartError(event.output)
    const backgroundJobId =
      !hasError && event.toolName === 'run_terminal_command'
        ? getBackgroundShellJobIdFromToolOutput(event.output)
        : undefined
    // BACKGROUND shell start is fire-and-forget: keep the card running until
    // live job_update settles it. A successful BACKGROUND start is not terminal.
    const lifecycle: ToolContentBlock['lifecycle'] =
      event.actionOutcome?.outcome === 'cancelled'
        ? 'cancelled'
        : hasError
          ? 'failed'
          : backgroundJobId
            ? 'running'
            : 'succeeded'

    const resultOnlyToolBlock: ToolContentBlock = {
      type: 'tool',
      toolCallId: event.toolCallId,
      toolName: event.toolName as ToolName,
      input: {},
      agentId: event.agentId,
      lifecycle,
      ...(event.actionOutcome ? { actionOutcome: event.actionOutcome } : {}),
      ...(backgroundJobId !== undefined ? { backgroundJobId } : {}),
    }

    return {
      ...block,
      blocks: updateToolBlockWithOutput(
        [...existingBlocks, resultOnlyToolBlock],
        {
          toolCallId: event.toolCallId,
          toolOutput: event.output,
          browserEvidence: event.browserEvidence?.map(({ data: _data, ...metadata }) => metadata),
        },
      ),
    }
  })
}

const handleToolResult = (
  state: EventHandlerState,
  event: PrintModeToolResult,
  earlyUpdates: EarlyBackgroundUpdates,
  spawns: SpawnObservations,
) => {
  if (event.actionOutcome) {
    state.message.updater.updateAiMessage((message) => ({
      ...message,
      actionOutcomes: [
        ...(message.actionOutcomes ?? []).filter(
          (action) => action.attemptId !== event.actionOutcome!.attemptId,
        ),
        event.actionOutcome!,
      ],
    }))
  }
  const askUserResult =
    event.output?.[0]?.type === 'json'
      ? (event.output[0] as { type: 'json'; value: unknown }).value
      : undefined
  state.message.updater.updateAiMessageBlocks((blocks) =>
    transformAskUserBlocks(blocks, {
      toolCallId: event.toolCallId,
      resultValue: askUserResult,
    }),
  )

  const firstOutput = event.output?.[0]
  const firstOutputValue =
    firstOutput?.type === 'json' ? firstOutput.value : undefined
  if (event.toolName === 'spawn_agents') {
    handleSpawnAgentsResult(state, event, firstOutputValue, earlyUpdates, spawns)
    return
  }

  if (event.toolName === 'check_background_agent') {
    const observation = backgroundAgentPoll(firstOutputValue, readSpawnAgentReceipt)
    if (observation) state.message.updater.updateTranscript((messages) =>
      updateBackgroundAgentTranscript(messages, observation, state.message.aiMessageId),
    )
  }

  state.message.updater.updateAiMessageBlocks((blocks) => {
    const updatedBlocks = updateToolBlockWithOutput(blocks, {
      toolCallId: event.toolCallId,
      toolOutput: event.output,
      browserEvidence: event.browserEvidence?.map(({ data: _data, ...metadata }) => metadata),
    })
    const backgroundShellJobId =
      event.toolName === 'run_terminal_command'
        ? getBackgroundShellJobIdFromToolOutput(event.output)
        : undefined
    const withLifecycle = updatedBlocks.map(
      function markResult(block): ContentBlock {
        if (block.type === 'tool' && block.toolCallId === event.toolCallId) {
          if (event.actionOutcome) {
            const outcome = event.actionOutcome.outcome
            const jobId = block.backgroundJobId ?? backgroundShellJobId
            return {
              ...block,
              actionOutcome: event.actionOutcome,
              ...(block.lifecycle === 'cancelled' ? { interrupted: true } : {}),
              ...(jobId ? { backgroundJobId: jobId } : {}),
              lifecycle:
                outcome === 'cancelled'
                  ? 'cancelled'
                  : outcome !== 'succeeded'
                    ? 'failed'
                    : jobId
                      ? 'running'
                      : 'succeeded',
            }
          }
          if (block.lifecycle === 'cancelled') {
            const mutation = getCanonicalMutationResult(event.output)
            if (!mutation) return block
            return {
              ...block,
              interrupted: true,
              lifecycle:
                getMutationOutcome(event.output) === 'applied'
                  ? 'succeeded'
                  : 'failed',
            }
          }
          if (hasMultipartError(event.output)) {
            return { ...block, lifecycle: 'failed' }
          }
          // Successful BACKGROUND shell start: keep lifecycle running and ensure
          // backgroundJobId is set so job_update can settle the card later.
          // Do NOT mark succeeded merely because the tool call returned.
          const jobId = block.backgroundJobId ?? backgroundShellJobId
          if (jobId) {
            return {
              ...block,
              backgroundJobId: jobId,
              lifecycle: 'running',
            }
          }
          return {
            ...block,
            lifecycle: 'succeeded',
          }
        }
        if (block.type === 'agent' && block.blocks) {
          return { ...block, blocks: block.blocks.map(markResult) }
        }
        return block
      },
    )
    return appendResultOnlyToolBlockToAgent(withLifecycle, event)
  })

  updateStreamingAgents(state, { remove: event.toolCallId })
}

/** Max accumulated live output kept on a background tool card (tail-bounded). */
const JOB_OUTPUT_CHAR_CAP = 50_000

/** Tail-slice without cutting surrogate pairs (e.g. emoji). */
const safeTailSlice = (str: string, cap: number): string => {
  if (str.length <= cap) return str
  let start = str.length - cap
  // If start lands on a low surrogate, advance to avoid splitting a pair.
  if (start > 0 && start < str.length) {
    const cu = str.charCodeAt(start)
    if (cu >= 0xdc00 && cu <= 0xdfff) {
      const prev = str.charCodeAt(start - 1)
      if (prev >= 0xd800 && prev <= 0xdbff) start += 1
    }
  }
  return str.slice(start)
}

/**
 * Maps a job-registry lifecycle state to the tool block's lifecycle vocabulary
 * (`'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'`).
 *
 * Forward-compat: the `printModeJobUpdateSchema` JSDoc says consumers should
 * treat unknown variants as no-ops. `handleJobUpdate` runs in the streaming
 * UI render path, so the `default` branch fails safe by mapping any unknown
 * state to `'running'` (the least-surprising non-terminal state) and logging
 * a warning, instead of throwing and aborting the whole event handler.
 */
const jobStateToToolLifecycle = (
  state: PrintModeJobUpdate['state'],
  logger: Logger,
): ToolContentBlock['lifecycle'] => {
  switch (state) {
    case 'queued':
      return 'queued'
    case 'running':
    case 'stopping':
      return 'running'
    case 'completed':
      return 'succeeded'
    case 'error':
    case 'lost':
      return 'failed'
    case 'stopped':
    case 'cancelled':
      return 'cancelled'
    // Exhaustiveness guard: if `state` is a declared enum value this branch is
    // unreachable and `never` keeps the switch exhaustive at compile time. If a
    // newer runtime ever emits an unlisted state, this branch fails safe
    // (log + `'running'`) rather than throwing on the render path.
    default: {
      const exhaustive: never = state
      logger.warn(
        { jobState: String(exhaustive) },
        'Unknown job state for tool lifecycle; mapping to running (fail-safe)',
      )
      return 'running'
    }
  }
}

const handleJobUpdate = (
  state: EventHandlerState,
  event: Extract<SDKEvent, { type: 'job_update' }>,
  earlyUpdates: EarlyBackgroundUpdates,
) => {
  if (event.kind === 'agent') {
    const observation = backgroundAgentUpdate(event)
    if (!observation) return
    // Bounded bridge for a job whose spawn result has yet to name its card.
    const samples = earlyUpdates.get(event.jobId) ?? []
    earlyUpdates.delete(event.jobId)
    earlyUpdates.set(event.jobId, [...samples.slice(-127), observation])
    if (earlyUpdates.size > 32) earlyUpdates.delete(earlyUpdates.keys().next().value!)
    state.message.updater.updateTranscript((messages) =>
      updateBackgroundAgentTranscript(messages, observation, state.message.aiMessageId),
    )
    return
  }
  // A failed background job carries a human-readable `error` (mirrors
  // markAgentFailed). Surface it on the correlated card; lifecycle error/lost
  // transitions fire once, so appending is idempotent-friendly.
  const errorText =
    typeof event.error === 'string' && event.error.length > 0
      ? event.error
      : undefined
  const updateBlock = (block: ContentBlock): ContentBlock => {
    if (block.type === 'tool' && block.backgroundJobId === event.jobId) {
      const nextLifecycle = jobStateToToolLifecycle(event.state, state.logger)
      // A non-terminal transition (running/queued, e.g. a restart that
      // recovers from an earlier error/lost) resets the append flag so a
      // genuinely new error reported after recovery is still surfaced —
      // otherwise the first error append would permanently suppress all
      // later errors for the same job. Terminal error/lost appends keep the
      // flag set so a repeated identical error is not duplicated.
      const isRecovery =
        nextLifecycle === 'queued' || nextLifecycle === 'running'
      const base = block.output ?? ''
      const withDelta =
        event.outputDelta !== undefined ? base + event.outputDelta : base
      // Track whether the error text has already been appended via an explicit
      // flag on the block, rather than string-suffix matching. This avoids the
      // edge case where legitimate streamed output happens to end with the same
      // error string, which would suppress a genuinely new error append.
      const errorAlreadyAppended =
        errorText !== undefined && block.jobErrorAppended === true
      const combined =
        errorText !== undefined && !errorAlreadyAppended
          ? `${withDelta}\n${errorText}`
          : withDelta
      const nextOutput =
        event.outputDelta !== undefined || errorText !== undefined
          ? safeTailSlice(combined, JOB_OUTPUT_CHAR_CAP)
          : block.output
      // Prefer flag true when this update appends error text, even if the
      // lifecycle is running/queued. Never clear the flag while event.error is
      // still present: a running/queued+error ternary fallthrough would reset
      // on each already-appended update and re-append on the next one.
      // Mirrors the agent branch, which keeps jobErrorAppended while errorText
      // is set and only resets on recovery transitions without error text.
      return {
        ...block,
        lifecycle: nextLifecycle,
        ...(nextOutput !== undefined ? { output: nextOutput } : {}),
        ...(errorText !== undefined
          ? errorAlreadyAppended
            ? {}
            : { jobErrorAppended: true }
          : isRecovery
            ? { jobErrorAppended: false }
            : {}),
      }
    }
    if (block.type === 'agent' && block.blocks) {
      return { ...block, blocks: block.blocks.map(updateBlock) }
    }
    return block
  }

  state.message.updater.updateAiMessageBlocks((blocks) =>
    blocks.map(updateBlock),
  )
}

const handlePhase = (state: EventHandlerState, event: PrintModePhase) => {
  // Phase events provide structured progress info for the status bar.
  // The detail field carries a human-readable description (e.g. "reading 5 files").
  // These are stored on the stream refs so the status bar can read them.
  state.streaming.streamRefs.setters.setPhase({
    phase: event.phase,
    detail: event.detail,
  })
}

const handleContextWindow = (
  state: EventHandlerState,
  event: PrintModeContextWindow,
) => {
  // Correlated children update their own card, never the root status/eviction rail.
  if (isChildTelemetry(event)) return
  // Context-window events carry the current token usage and max so the
  // CLI status bar can display how full the context window is, plus the
  // model-aware compaction budget so the chip can also show where compaction
  // will fire. `compactionTargetTokens` is deliberately NOT forwarded: the
  // post-compaction target is not user-actionable at a glance, and it stays
  // available on the event for other consumers.
  state.streaming.setContextWindowUsage({
    used: event.used,
    max: event.max,
    ...(event.compactionTriggerTokens !== undefined && {
      compactionTriggerTokens: event.compactionTriggerTokens,
    }),
  })
  // Eviction telemetry. The deterministic evictor's per-iteration reclaim is
  // stamped on three events of the same iteration (status `started`,
  // `context_compaction`, and this one), so THIS handler is the single
  // accumulation point: `context_window` is emitted exactly once per
  // iteration and is often the only event an eviction iteration produces,
  // because the free reclaim frequently prevents an LLM pass entirely. A
  // notice is created here even at count 0 when eviction has freed tokens —
  // that reclaim is real, user-visible work, and the settled-clear condition
  // in {@link handleContextCompactionStatus} is amended to keep it.
  if (event.evictedTokens === undefined) return
  state.streaming.setCompactionNotice((previous) => {
    const freed =
      typeof event.evictedTokens === 'number' &&
      Number.isFinite(event.evictedTokens) &&
      event.evictedTokens > 0
        ? Math.round(event.evictedTokens)
        : 0
    if (freed === 0) return previous
    return {
      count: previous?.count ?? 0,
      action: previous?.action ?? 'semantic_compaction',
      degraded: previous?.degraded ?? false,
      ...(previous?.progressPercent !== undefined && {
        progressPercent: previous.progressPercent,
      }),
      ...pendingNoticeFields(
        previous?.pendingRunIds ?? [],
        hasUncorrelatedPending(previous),
      ),
      evictedTokens: (previous?.evictedTokens ?? 0) + freed,
    }
  })
}

/**
 * Tokens recorded for one category of a compaction snapshot, or 0 when the
 * payload omits that category map entry. A cross-version or replayed
 * `context_compaction` event may carry a removed category with no matching
 * entry in `before`/`after.categories`; degrading to 0 keeps the block
 * renderable instead of throwing a TypeError inside the SDK event handler.
 */
const compactionCategoryTokens = (
  categories:
    | Partial<Record<CompactionCategoryDelta['category'], { tokens?: unknown }>>
    | undefined,
  category: CompactionCategoryDelta['category'],
): number => {
  const tokens = categories?.[category]?.tokens
  return typeof tokens === 'number' && Number.isFinite(tokens) ? tokens : 0
}

/**
 * True when a compaction event belongs to the ROOT agent run rather than a
 * subagent or inline one. `ancestorRunIds` is empty exactly for the root run
 * (the same convention as `reasoning_delta`), so a non-empty lineage describes
 * another agent's context and must not drive root-level state. The
 * `context_compaction` result carries the correlation optionally for
 * persisted/replayed events emitted before it existed; an absent field keeps
 * the previous root-attributed behavior.
 */
const isRootCompactionEvent = (event: { ancestorRunIds?: string[] }): boolean =>
  (event.ancestorRunIds?.length ?? 0) === 0

/**
 * Index of the newest still-running compaction block produced by `runId`, or
 * -1. Only the newest one is consumed by an arriving semantic result. A
 * mechanical trim may report a separate result while that pass is still live.
 * Matched on the producing run so a
 * result from one agent loop cannot settle another loop's live card; a legacy
 * uncorrelated result (`undefined`) still pairs with an equally uncorrelated
 * block.
 */
const findLastPendingCompactionIndex = (
  blocks: ContentBlock[],
  runId: string | undefined,
): number => {
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]
    if (
      block.type === 'compaction' &&
      block.status === 'pending' &&
      block.runId === runId
    ) {
      return index
    }
  }
  return -1
}

/**
 * Rewrites the still-running compaction blocks produced by `runId` to the
 * terminal `status: 'declined'` state, returning the ORIGINAL array reference
 * when there was nothing to rewrite so React skips a re-render. Used by the
 * `settled` path only: such a pass RAN and reclaimed nothing, so the transcript
 * keeps an honest trace of it instead of deleting the card. That is distinct
 * from {@link markPendingCompactionInterrupted}, which reports a pass whose run
 * ended (abort/teardown) before it could report anything at all.
 *
 * Consecutive over-trigger iterations can each announce and decline a pass, so
 * a rewritten card that is immediately preceded by an identical declined card
 * of the same run collapses into it rather than accumulating a column of
 * duplicates. Only the immediately preceding block is considered, so an
 * unrelated block or another run's card between them keeps both.
 *
 * Only that run's blocks are rewritten, so one agent loop's `settled` cannot
 * touch another loop's live card. `runId` is required on
 * `printModeContextCompactionStatusSchema`, so unlike
 * {@link findLastPendingCompactionIndex} — reached from the `context_compaction`
 * result path, where the correlation fields are optional — there is no
 * uncorrelated case to pair here. Root-level only: compaction blocks are never
 * nested under an agent block.
 */
const declinePendingCompactionBlocks = (
  blocks: ContentBlock[],
  runId: string,
  outcome?: { passOutcome: 'skipped' | 'failed'; reason?: string },
): ContentBlock[] => {
  let changed = false
  const next: ContentBlock[] = []
  for (const block of blocks) {
    if (
      !(
        block.type === 'compaction' &&
        block.status === 'pending' &&
        block.runId === runId
      )
    ) {
      next.push(block)
      continue
    }
    changed = true
    // The live stamp is meaningless once the pass is terminal.
    const { liveSessionId: _liveSessionId, ...rest } = block
    const declined: CompactionContentBlock = {
      ...rest,
      status: 'declined',
      // A skipped or failed pass says so, with the runtime's reason, instead
      // of reading as "nothing reclaimed" (memory-context-06).
      ...(outcome && {
        passOutcome: outcome.passOutcome,
        ...(outcome.reason && { reason: outcome.reason }),
      }),
    }
    const previous = next[next.length - 1]
    if (
      previous &&
      previous.type === 'compaction' &&
      previous.status === 'declined' &&
      previous.runId === runId
    ) {
      next[next.length - 1] = declined
      continue
    }
    next.push(declined)
  }
  return changed ? next : blocks
}

/**
 * Live-pass bookkeeping for {@link CompactionNotice}, keyed by the emitting
 * `runId` so nested or concurrent agent loops cannot cross-settle each other.
 */
const addPendingRunId = (
  pendingRunIds: string[] | undefined,
  runId: string,
): string[] =>
  pendingRunIds?.includes(runId)
    ? pendingRunIds
    : [...(pendingRunIds ?? []), runId]

/** Tolerates a `settled` for a run that was never recorded (a post-reset event). */
const removePendingRunId = (
  pendingRunIds: string[] | undefined,
  runId: string,
): string[] => (pendingRunIds ?? []).filter((id) => id !== runId)

/**
 * True for the compatibility case {@link CompactionNotice.pendingRunIds}
 * documents: a notice produced before per-run tracking existed carries
 * `pending: true` with no `pendingRunIds` at all. Its live pass belongs to an
 * unknown run, so it cannot be matched per run — but dropping it would silently
 * lose a live flag the type promises to tolerate, so it is carried forward until
 * a settling event for it arrives.
 */
const hasUncorrelatedPending = (
  previous: CompactionNotice | null | undefined,
): boolean => previous?.pending === true && previous.pendingRunIds === undefined

/**
 * `pending` is kept as the DERIVED value of `pendingRunIds` so the status-bar
 * chip needs no logic change. Both are omitted once nothing is live, so a
 * settled notice has the exact shape it had before per-run tracking existed and
 * cannot outlive the turn as a stale `pending: true`.
 *
 * `legacyPending` covers the tolerated uncorrelated case (see
 * {@link hasUncorrelatedPending}): a live flag with no run set stays a bare
 * `pending: true`, since inventing a run id for it would let an unrelated
 * `settled` clear it.
 */
const pendingNoticeFields = (
  pendingRunIds: string[],
  legacyPending = false,
): { pending?: true; pendingRunIds?: string[] } =>
  pendingRunIds.length > 0
    ? { pending: true, pendingRunIds }
    : legacyPending
      ? { pending: true }
      : {}

/**
 * Live compaction state. The pruner agent runs inline and is hidden from the
 * CLI, so `started` marks the status-bar chip live and — for the ROOT run only
 * — appends a pending compaction card that a semantic `context_compaction`
 * result settles in place. A non-root run gets no card: its pass is short-lived
 * and a live nested card would only flicker, but its live state is still
 * reported on the chip. `settled` is the runtime's guarantee that a pass which
 * decided not to compact cannot leave that pending state on screen; the card is
 * rewritten as a declined pass rather than deleted, so the transcript keeps an
 * honest trace of a pass that reclaimed nothing.
 *
 * Every agent loop emits this event, so live state is paired by run:
 * `pendingRunIds` records each run with an unsettled `started`, and a `settled`
 * only clears its own `runId`. Without that a subagent's compaction would
 * cross-settle the root run's live pass.
 *
 * Neither cleanup path is reachable when the user aborts mid-compaction: the
 * SDK drops every post-abort event, and the blocks of the turn are persisted to
 * chat-messages.json afterwards. The pending block is therefore stamped with
 * {@link CLI_LIVE_SESSION_ID} so a replayed copy renders as an interrupted
 * pass rather than a permanent "Compacting context…" card, and the status chip
 * stops reporting a live pass once the run is no longer active.
 */
const handleContextCompactionStatus = (
  state: EventHandlerState,
  event: PrintModeContextCompactionStatus,
) => {
  const rootScoped = isRootCompactionEvent(event)

  if (event.state === 'started') {
    if (rootScoped) {
      const pendingBlock: CompactionContentBlock = {
        type: 'compaction',
        status: 'pending',
        // Stamped so a persisted/replayed copy of this transient block (the user
        // aborted the turn before `settled` or `context_compaction` arrived)
        // renders as an interrupted pass instead of a permanently live card.
        liveSessionId: CLI_LIVE_SESSION_ID,
        // Correlated so only this run's own `settled`/result can consume the card.
        runId: event.runId,
        action: 'semantic_compaction',
        beforeTokens: event.contextTokens ?? 0,
        afterTokens: 0,
        beforeMessages: 0,
        afterMessages: 0,
        reductionPercent: 0,
        retainedKnowledgeMemory: false,
        recovery: '',
        categoryDeltas: [],
        // A freshly announced pass starts its bar at 0; only
        // `context_compaction_progress` moves it, and only upwards.
        progressPercent: 0,
        ...(event.resolvedContextWindowTokens !== undefined && {
          resolvedContextWindowTokens: event.resolvedContextWindowTokens,
        }),
        ...(event.triggerBudgetTokens !== undefined && {
          triggerBudgetTokens: event.triggerBudgetTokens,
        }),
        ...(event.targetBudgetTokens !== undefined && {
          targetBudgetTokens: event.targetBudgetTokens,
        }),
      }
      state.message.updater.updateAiMessageBlocks((blocks) => [
        // A previous pass's self-dismissing card is dropped rather than left to
        // stack under the new live one: it is a transient progress affordance,
        // and its renderer may still be inside its hold timer.
        ...dropTransientCompactionBlocks(blocks),
        pendingBlock,
      ])
    }
    state.streaming.setCompactionNotice((previous) => ({
      count: previous?.count ?? 0,
      // The live chip label does not read `action`, and a pass that has only
      // started has not decided its own action yet, so the accumulated action
      // of the last COMPLETED pass is carried forward. Overwriting it would
      // mislead the settled chip after an abort mid-compaction: a turn whose
      // only completed pass was a mechanical trim would read '⇲ compacted ×N'.
      action: previous?.action ?? 'semantic_compaction',
      degraded: previous?.degraded ?? false,
      // The eviction total is turn-cumulative and owned by the context_window
      // handler; every other notice writer carries it forward unchanged.
      ...(previous?.evictedTokens !== undefined && {
        evictedTokens: previous.evictedTokens,
      }),
      ...pendingNoticeFields(
        addPendingRunId(previous?.pendingRunIds, event.runId),
      ),
    }))
    return
  }

  const settledOutcome =
    event.outcome === 'skipped' || event.outcome === 'failed'
      ? {
          passOutcome: event.outcome,
          ...(typeof event.reason === 'string' && event.reason.trim()
            ? { reason: event.reason.trim().slice(0, 400) }
            : {}),
        }
      : undefined
  state.message.updater.updateAiMessageBlocks((blocks) =>
    declinePendingCompactionBlocks(blocks, event.runId, settledOutcome),
  )
  state.streaming.setCompactionNotice((previous) => {
    if (!previous) return null
    const pendingRunIds = removePendingRunId(
      previous.pendingRunIds,
      event.runId,
    )
    // A pass that was announced and settled without a result RAN and reclaimed
    // nothing; its honest trace is the terminal `declined` card rewritten
    // above, not the notice. `selectStatusBarChips` renders nothing for a
    // notice that is neither pending nor `count > 0`, so once no pass is live
    // and none has completed the notice is cleared rather than retained as
    // state no consumer can observe (which also keeps a '⇲ compacted ×0' chip
    // unreachable). An uncorrelated legacy `pending: true` is settled here
    // rather than carried: a `settled` is the only event that can ever clear a
    // live flag whose run is unknown, so keeping it would strand the chip.
    // EXCEPTION: a notice that accumulated eviction-only reclaim stays
    // observable — the freed tokens are real work the chip reports even with
    // no completed pass.
    if (
      previous.count === 0 &&
      (previous.evictedTokens ?? 0) === 0 &&
      pendingRunIds.length === 0
    ) {
      return null
    }
    return {
      count: previous.count,
      action: previous.action,
      degraded: previous.degraded,
      ...(previous.evictedTokens !== undefined && {
        evictedTokens: previous.evictedTokens,
      }),
      ...pendingNoticeFields(pendingRunIds),
    }
  })
}

/**
 * Bounds a producer-supplied percent to the renderable 0..100 whole range. The
 * event contract calls `percent` a best-effort estimate, so a replayed or
 * cross-version payload carrying a non-finite or out-of-range value degrades to
 * a usable number here instead of reaching the renderer.
 */
const clampCompactionPercent = (percent: number): number =>
  Number.isFinite(percent) ? Math.min(100, Math.max(0, Math.round(percent))) : 0

/**
 * Live progress inside an announced pass (`context_compaction_progress`). The
 * pruner runs inline and is hidden, so without this the pending card would sit
 * at a silent 0 for the whole pass.
 *
 * Two producers emit for one pass (the agent loop's milestones and the inline
 * spawn path's activity ticks), so an out-of-order or duplicated percent is
 * expected: every write takes the MAXIMUM of what is already recorded, which is
 * what makes the bar monotonic no matter what order the events arrive in. The
 * original array is returned when nothing changed so React skips a re-render.
 *
 * Card updates are root-scoped exactly like {@link handleContextCompactionStatus}
 * (a nested run renders no root-level card, so it has none to advance), while
 * the shared status-bar chip tracks progress for root and nested passes alike —
 * but only while a pass is actually live, so a progress event can never create a
 * notice or revive a settled one.
 */
const handleContextCompactionProgress = (
  state: EventHandlerState,
  event: PrintModeContextCompactionProgress,
) => {
  const percent = clampCompactionPercent(event.percent)

  if (isRootCompactionEvent(event)) {
    state.message.updater.updateAiMessageBlocks((blocks) => {
      const pendingIndex = findLastPendingCompactionIndex(blocks, event.runId)
      if (pendingIndex === -1) return blocks
      const block = blocks[pendingIndex]
      if (block.type !== 'compaction') return blocks
      const nextPercent = Math.max(block.progressPercent ?? 0, percent)
      if (nextPercent === block.progressPercent) return blocks
      const next = [...blocks]
      next[pendingIndex] = { ...block, progressPercent: nextPercent }
      return next
    })
  }

  state.streaming.setCompactionNotice((previous) => {
    if (!previous || previous.pending !== true) return previous
    const nextPercent = Math.max(previous.progressPercent ?? 0, percent)
    if (nextPercent === previous.progressPercent) return previous
    return { ...previous, progressPercent: nextPercent }
  })
}

/**
 * Request-time emergency trim (`context_request_trim`): the SDK dropped
 * messages at dispatch time because the request still exceeded the
 * provider-safe budget after every runtime brake ran. A DIFFERENT brake from
 * the runtime's own `mechanical_trim` result, so the block is marked
 * `trimSource: 'request'` and never consumes a pending card — it is an
 * additional pass, not the settlement of an announced one — and it always
 * degrades the notice, because reaching it means the earlier brakes failed.
 */
const handleContextRequestTrim = (
  state: EventHandlerState,
  event: PrintModeContextRequestTrim,
) => {
  // Same clamp as handleContextCompaction: a trim that somehow grew the request
  // (or reported a zero baseline) renders 0% rather than an out-of-range value.
  const reductionPercent =
    event.beforeTokens > 0
      ? Math.min(
          100,
          Math.max(
            0,
            Math.round(
              ((event.beforeTokens - event.afterTokens) / event.beforeTokens) *
                100,
            ),
          ),
        )
      : 0

  const trimBlock: CompactionContentBlock = {
    type: 'compaction',
    status: 'complete',
    action: 'mechanical_trim',
    trimSource: 'request',
    ...(event.runId !== undefined && { runId: event.runId }),
    ...(isRootCompactionEvent(event) ? {} : { subagent: true }),
    beforeTokens: event.beforeTokens,
    afterTokens: event.afterTokens,
    beforeMessages: event.beforeMessages,
    afterMessages: event.afterMessages,
    reductionPercent,
    retainedKnowledgeMemory: false,
    recovery:
      'The runtime compaction brakes were exceeded: run /compact [focus] to summarize the conversation, reduce pinned state (fewer keepDuringTruncation blocks), or start a fresh turn.',
    categoryDeltas: [],
    reason:
      'Request-time emergency brake: messages still exceeded the provider-safe request budget at dispatch time.',
    triggerBudgetTokens: event.messageBudgetTokens,
    targetBudgetTokens: event.messageBudgetTokens,
    ...(event.resolvedContextWindowTokens !== undefined && {
      resolvedContextWindowTokens: event.resolvedContextWindowTokens,
    }),
  }

  // Always appended: this trim settles no announced pass, so a live root card
  // stays live until its own result or `settled` arrives.
  state.message.updater.updateAiMessageBlocks((blocks) => [
    ...blocks,
    trimBlock,
  ])

  state.streaming.setCompactionNotice((previous) => ({
    count: (previous?.count ?? 0) + 1,
    action: 'mechanical_trim',
    // A request-time trim means the runtime brakes failed, so the turn is
    // degraded regardless of how the earlier passes reported.
    degraded: true,
    // The eviction total is turn-cumulative and owned by the context_window
    // handler; every other notice writer carries it forward unchanged.
    ...(previous?.evictedTokens !== undefined && {
      evictedTokens: previous.evictedTokens,
    }),
    // This trim settles no announced pass, so every live pass is carried
    // forward — including a legacy notice's uncorrelated `pending: true`,
    // which would otherwise silently lose its live flag here.
    ...pendingNoticeFields(
      previous?.pendingRunIds ?? [],
      hasUncorrelatedPending(previous),
    ),
  }))
}

/**
 * A pass worth keeping in scrollback: anything the user may need to act on. The
 * single decision site for {@link CompactionContentBlock.transient}, so a
 * degraded outcome can never be dismissed as a transient progress affordance.
 */
const compactionResultIsDegraded = (block: CompactionContentBlock): boolean =>
  block.action === 'mechanical_trim' ||
  block.trimSource === 'request' ||
  block.fitsBudget === false ||
  block.escalated === true ||
  (block.consecutiveNoProgressCompactions ?? 0) >= 2

const handleContextCompaction = (
  state: EventHandlerState,
  event: PrintModeContextCompaction,
) => {
  // Whole-percent reduction, clamped so a compaction that somehow grew the
  // context (or reported a zero baseline) renders 0% instead of a negative or
  // out-of-range percent.
  const reductionPercent =
    event.before.tokens > 0
      ? Math.min(
          100,
          Math.max(
            0,
            Math.round(
              ((event.before.tokens - event.after.tokens) /
                event.before.tokens) *
                100,
            ),
          ),
        )
      : 0

  // `removedCategories` is required by the current event contract, but a
  // cross-version or replayed `context_compaction` payload emitted before the
  // field existed can omit it. Degrading to an empty delta list keeps the card
  // renderable instead of throwing a TypeError inside the SDK event handler.
  const removedCategories = Array.isArray(event.removedCategories)
    ? event.removedCategories
    : []

  const categoryDeltas: CompactionCategoryDelta[] = removedCategories.map(
    (category) => ({
      category,
      beforeTokens: compactionCategoryTokens(event.before.categories, category),
      afterTokens: compactionCategoryTokens(event.after.categories, category),
    }),
  )

  const degraded =
    event.fitsBudget === false ||
    (event.consecutiveNoProgressCompactions ?? 0) >= 2

  const resultBlock: CompactionContentBlock = {
    type: 'compaction',
    status: 'complete',
    action: event.action,
    ...(event.runId !== undefined && { runId: event.runId }),
    // A nested run's pass is labelled as such: it reports another agent's
    // context, not the root turn's.
    ...(isRootCompactionEvent(event) ? {} : { subagent: true }),
    beforeTokens: event.before.tokens,
    afterTokens: event.after.tokens,
    beforeMessages: event.before.messages,
    afterMessages: event.after.messages,
    reductionPercent,
    retainedKnowledgeMemory: event.retainedKnowledgeMemory,
    recovery: event.recovery,
    categoryDeltas,
    ...(event.reason !== undefined && { reason: event.reason }),
    ...(event.resolvedContextWindowTokens !== undefined && {
      resolvedContextWindowTokens: event.resolvedContextWindowTokens,
    }),
    ...(event.triggerBudgetTokens !== undefined && {
      triggerBudgetTokens: event.triggerBudgetTokens,
    }),
    ...(event.targetBudgetTokens !== undefined && {
      targetBudgetTokens: event.targetBudgetTokens,
    }),
    ...(event.compactionCount !== undefined && {
      compactionCount: event.compactionCount,
    }),
    ...(event.consecutiveNoProgressCompactions !== undefined && {
      consecutiveNoProgressCompactions: event.consecutiveNoProgressCompactions,
    }),
    ...(event.fitsBudget !== undefined && { fitsBudget: event.fitsBudget }),
    ...(event.shortfallTokens !== undefined && {
      shortfallTokens: event.shortfallTokens,
    }),
    ...(event.escalated !== undefined && { escalated: event.escalated }),
  }

  // A healthy pass has nothing the user must act on, so its card is a purely
  // transient progress affordance: stamped complete at 100% so the bar visibly
  // finishes, then self-dismissed by the renderer and dropped from the blocks at
  // turn end so it never persists. A degraded pass gets neither field and stays
  // in scrollback as a permanent warning card.
  const settledBlock: CompactionContentBlock = compactionResultIsDegraded(
    resultBlock,
  )
    ? resultBlock
    : { ...resultBlock, progressPercent: 100, transient: true }

  // A trim is independent of the semantic pass. The runtime can report an
  // emergency trim before settling a skipped or failed pruner. Keep the live
  // pruner card so that settlement can record its own outcome and reason.
  const completesPrunerPass = event.action === 'semantic_compaction'
  state.message.updater.updateAiMessageBlocks((blocks) => {
    const pendingIndex = completesPrunerPass
      ? findLastPendingCompactionIndex(blocks, event.runId)
      : -1
    if (pendingIndex === -1) return [...blocks, settledBlock]
    const next = [...blocks]
    next[pendingIndex] = settledBlock
    return next
  })

  // The notice accumulates across compactions within a turn. `compactionCount`
  // counts the EMITTING run's own passes, so only the root run's count may
  // replace the turn total; a subagent/inline result contributes one pass
  // instead of overwriting it, and never settles the root run's live pass.
  const rootScoped = isRootCompactionEvent(event)
  const settlesRootPending = rootScoped && completesPrunerPass
  state.streaming.setCompactionNotice((previous) => {
    // Only a corresponding root semantic result consumes an announced pass.
    // A legacy uncorrelated semantic result clears the live set as before.
    const pendingRunIds = !settlesRootPending
      ? (previous?.pendingRunIds ?? [])
      : event.runId === undefined
        ? []
        : removePendingRunId(previous?.pendingRunIds, event.runId)
    const legacyPending = !settlesRootPending && hasUncorrelatedPending(previous)
    return {
      count: rootScoped
        ? (event.compactionCount ?? (previous?.count ?? 0) + 1)
        : (previous?.count ?? 0) + 1,
      action: event.action,
      degraded,
      // The eviction total is turn-cumulative and owned by the context_window
      // handler, which also emits the SAME iteration's per-iteration amount
      // after this result — adding it here too would double-count. Carry the
      // accumulated total forward unchanged.
      ...(previous?.evictedTokens !== undefined && {
        evictedTokens: previous.evictedTokens,
      }),
      ...pendingNoticeFields(pendingRunIds, legacyPending),
    }
  })
}

const handleMemoryReuse = (
  state: EventHandlerState,
  event: PrintModeMemoryReuse,
) => {
  if (isChildTelemetry(event)) return
  const r = event.receipt
  const line = `memory: ${r.skip} skip / ${r.narrow} narrow / ${r.full} full · reused ${r.recordsServed} evidence · gaps ${r.gapsRemaining} · recorded ${r.recordedDecisions} decisions${r.conceptExpanded ? ` · concept +${r.conceptExpanded}` : ''}`
  const explanations = [
    ...new Set(
      (r.byTool ?? [])
        .filter((entry) => entry.decision === 'full')
        .map((entry) => {
          switch (entry.reason) {
            case 'missing-cover':
              return 'no fresh verified evidence covers the requested paths'
            case 'no-scope':
              return 'open-ended searches need fresh discovery'
            case 'no-cover':
              return 'requested paths are outside verified coverage'
            case 'stale-index-snapshot':
              return 'the index snapshot changed'
            case 'error':
              return 'coverage could not be checked'
            default:
              return undefined
          }
        })
        .filter((reason) => reason !== undefined),
    ),
  ]
  const block: ContentBlock = {
    type: 'memory',
    state: 'reuse',
    lines: [
      line,
      ...(explanations.length
        ? [`Full discovery: ${explanations.join('; ')}.`]
        : []),
    ],
  }
  state.message.updater.updateAiMessageBlocks((blocks) => [...blocks, block])
}

const handleFinish = (state: EventHandlerState, event: PrintModeFinish) => {
  if (typeof event.totalCost === 'number' && state.onTotalCost) {
    state.onTotalCost(event.totalCost)
  }
  state.message.updater.updateAiMessage((message) => ({
    ...message,
    ...(event.runOutcome ? { runOutcome: event.runOutcome } : {}),
    ...(event.taskAcceptance ? { taskAcceptance: event.taskAcceptance } : {}),
    ...(event.actionOutcomes ? { actionOutcomes: event.actionOutcomes } : {}),
  }))

  const settledIds = new Set<string>()
  state.message.updater.updateAiMessageBlocks((blocks) => {
    // Defensive turn-boundary cleanup: an abnormal end between `started` and
    // `settled` must not leave a live compacting card on screen. The pass is
    // rewritten to its terminal interrupted state rather than deleted, so the
    // transcript keeps an honest record of a compaction that never reported a
    // result. Kept separate from the recursive agent/tool settling below, which
    // walks nested blocks. A user abort never reaches this handler: the abort
    // listener in hooks/helpers/send-message.ts applies the same rewrite.
    //
    // Transient cards are dropped in the same composed update: the renderer only
    // HIDES a self-dismissing card, so this is what keeps it out of the turn's
    // persisted transcript.
    const rootBlocks = dropTransientCompactionBlocks(
      markPendingCompactionInterrupted(blocks),
    )
    // The final answer closes the turn. Keep lifecycle cleanup here; pending
    // validation/review notices are added separately when the run settles.
    return settleOrphanedForegroundAgents(rootBlocks, settledIds)
  })
  for (const id of settledIds) {
    updateStreamingAgents(state, { remove: id })
  }
}

const settleOrphanedForegroundAgents = (
  blocks: ContentBlock[],
  settledIds: Set<string>,
): ContentBlock[] =>
  blocks.map((block) => {
    if (block.type === 'tool') {
      if (isTerminalToolBlock(block) || block.outputRaw !== undefined) {
        return block
      }
      settledIds.add(block.toolCallId)
      return { ...block, queued: false, lifecycle: 'failed' as const }
    }
    if (block.type !== 'agent') return block
    // A turn ending is not an observation of a detached job's lifecycle.
    if (block.backgroundJobId) return block
    const nestedBlocks = block.blocks
      ? settleOrphanedForegroundAgents(block.blocks, settledIds)
      : block.blocks
    if (block.status === 'queued') {
      settledIds.add(block.agentId)
      return { ...block, blocks: nestedBlocks, status: 'unknown' as const }
    }
    if (block.status === 'running') {
      settledIds.add(block.agentId)
      return { ...block, blocks: nestedBlocks, status: 'failed' as const }
    }
    return nestedBlocks === block.blocks
      ? block
      : { ...block, blocks: nestedBlocks }
  })

const handleRuntimeError = (
  state: EventHandlerState,
  event: Extract<SDKEvent, { type: 'error' }>,
) => {
  // Auto-recoverable model errors (e.g. a malformed tool call the model is
  // already correcting, or a runtime-enforced tool-ordering rejection) are
  // agent-facing control-flow diagnostics, not user-facing errors: skip the
  // visible error banner entirely, and log at debug rather than error so the
  // log level matches their non-failure nature.
  if (event.autoRecovering === true) {
    state.logger.debug({ event }, 'SDK auto-recovering runtime notice')
    return
  }
  state.logger.error({ event }, 'SDK runtime error event')
  const showNotice = (userError: string) => {
    // A stream notice is not a terminal outcome. The SDK may still recover
    // or publish a different terminal cause after this step.
    state.message.updater.updateAiMessage(message =>
      message.isComplete ? message : { ...message, userError },
    )
  }
  const concise = event.userMessage?.trim()
  if (concise) {
    showNotice(concise)
    return
  }
  const message = event.message
    .split('\n')
    .filter((line, index) => index === 0 || !/^\s*at\s/.test(line))
    .join('\n')
    .trim()
  showNotice(message || 'The agent runtime reported an error.')
}

const PROVIDER_FAILOVER_COLOR = 'yellow'

const providerLabel = (provider?: string, account?: string) =>
  provider || account ? ` (${[provider, account].filter(Boolean).join(' · ')})` : ''

const providerFailureText = {
  authentication: ' could not authenticate',
  unavailable: ' is unavailable',
  'model-not-found': ' no longer serves that model',
  quota: ' exhausted its quota',
  'rate-limit': ' is rate limited',
  transport: ' could not connect',
  'legacy-failover': ' failed',
  'retry-only': ' failed',
} as const

const describeProviderFailover = (
  event: Extract<SDKEvent, { type: 'provider_status' }>,
): string => {
  const from = event.model ?? 'primary model'
  const to = event.nextModel ?? 'backup model'
  const issue = event.failureKind ? providerFailureText[event.failureKind] : event.statusCode !== undefined ? ` returned ${event.statusCode}` : ' failed'
  const key = event.apiKeyEnv ? `; check ${event.apiKeyEnv}` : ''
  const scope = event.degraded ? ' The failed route is deprioritized until credentials change or Openbuff restarts.' : ''
  return `Provider failover: ${from}${providerLabel(event.providerId, event.accountId)}${issue}${key}. Trying ${to}${providerLabel(event.nextProviderId, event.nextAccountId)}.${scope}`
}

const handleProviderStatus = (
  state: EventHandlerState,
  event: Extract<SDKEvent, { type: 'provider_status' }>,
) => {
  state.setIsRetrying(event.status !== 'recovered')
  const failover = event.status === 'failover'
  const delay = event.remainingDelayMs ?? event.delayMs
  const waitLabel = delay !== undefined && delay > 0 ? ` in ${(delay / 1000).toFixed(1)}s` : event.remainingDelayMs === 0 ? ' now' : ''
  const content =
    event.status === 'retrying'
      ? `Provider request failed; retrying${event.attempt ? ` (attempt ${event.attempt}/${event.maxAttempts})` : ''}${waitLabel}.`
      : failover
        ? describeProviderFailover(event)
        : `Provider connection recovered${event.model ? ` on ${event.model}` : ''}${providerLabel(event.providerId, event.accountId)}${event.apiProtocol ? ` via ${event.apiProtocol}` : ''}.`
  // Transient connection status is NOT assistant prose: it renders as a muted
  // status line (textType 'status', color honored by the text renderers) and
  // COALESCES — each event replaces the previous transient status block, so a
  // retry storm shows one line instead of one per attempt. The final line
  // stays as a quiet record that a retry happened at all. A failover notice
  // is different (N07): traffic and billing moved to another model, so it is
  // a persistent warning line that later status events never replace.
  state.message.updater.updateAiMessageBlocks((blocks) => [
    ...blocks.filter(
      (block) =>
        !(
          block.type === 'text' &&
          (block as { textType?: string }).textType === 'status' &&
          (block as { color?: string }).color !== PROVIDER_FAILOVER_COLOR
        ),
    ),
    {
      type: 'text' as const,
      textType: 'status' as const,
      color: failover ? PROVIDER_FAILOVER_COLOR : 'muted',
      content,
    },
  ])
}

export const createStreamChunkHandler =
  (state: EventHandlerState) => (event: StreamChunkEvent) => {
    const destination = destinationFromChunkEvent(event)
    let text: string | undefined
    if (typeof event === 'string') {
      text = event
    } else {
      text = event.chunk
    }

    if (!destination) {
      state.logger.warn({ event }, 'Unhandled stream chunk event')
      return
    }

    if (!text) {
      return
    }

    ensureStreaming(state)

    if (destination.type === 'root') {
      if (destination.textType === 'text') {
        state.streaming.streamRefs.setters.appendRootStreamBuffer(text)
      }
      state.streaming.streamRefs.setters.setRootStreamSeen(true)
      appendRootChunk(state, { type: destination.textType, text })
      return
    }

    state.message.updater.updateAiMessageBlocks((blocks) =>
      processTextChunk(blocks, destination, text),
    )
  }

export const createEventHandler = (
  state: EventHandlerState,
  renderUICommits?: WeakMap<Readonly<PrintModeToolCall>, () => void>,
) => {
    const usageSessionId = useChatStore.getState().chatSessionId
    const telemetry = createAgentTelemetryStore()
    state.agentTelemetry = telemetry
    const projectTelemetry = (event: import('./agent-telemetry').AgentTelemetryEvent) => {
      if (telemetry.observe(event)) {
        state.message.updater.updateAiMessageBlocks(telemetry.hydrate)
      }
    }
    const earlyUpdates: EarlyBackgroundUpdates = new Map()
    const spawns: SpawnObservations = {
      called: new Map(), settled: new Set(), started: new Set(), reported: new Set(), finished: new Map(),
    }
    return (event: SDKEvent) => match(event)
      .with({ type: 'usage' }, event => {
        recordUsageObservation(usageSessionId, state.message.aiMessageId, event)
        projectTelemetry(event)
      })
      .with({ type: 'subagent_start' }, (e) => handleSubagentStart(state, e, spawns))
      .with({ type: 'subagent_finish' }, (e) => handleSubagentFinish(state, e, spawns))
      .with({ type: 'subagent_result' }, (e) => handleSubagentResult(state, e, spawns))
      .with({ type: 'tool_call' }, (e) => {
        const onCommitted = renderUICommits?.get(e)
        renderUICommits?.delete(e)
        return handleToolCall(state, e, spawns, onCommitted)
      })
      .with({ type: 'tool_start' }, (e) => handleToolStart(state, e))
      .with({ type: 'terminal_output_status' }, (e) => handleTerminalOutputStatus(state, e))
      .with({ type: 'tool_result' }, (e) => handleToolResult(state, e, earlyUpdates, spawns))
      .with({ type: 'finish' }, (e) => handleFinish(state, e))
      .with({ type: 'error' }, (e) => handleRuntimeError(state, e))
      .with({ type: 'provider_status' }, (e) => handleProviderStatus(state, e))
      .with({ type: 'phase' }, (e) => handlePhase(state, e))
      .with({ type: 'context_window' }, (e) => {
        projectTelemetry(e)
        handleContextWindow(state, e)
      })
      .with({ type: 'context_compaction' }, (e) =>
        handleContextCompaction(state, e),
      )
      .with({ type: 'context_compaction_progress' }, (e) =>
        handleContextCompactionProgress(state, e),
      )
      .with({ type: 'context_compaction_status' }, (e) =>
        handleContextCompactionStatus(state, e),
      )
      .with({ type: 'context_request_trim' }, (e) =>
        handleContextRequestTrim(state, e),
      )
      .with({ type: 'job_update' }, (e) => handleJobUpdate(state, e, earlyUpdates))
      .with({ type: 'memory_reuse' }, (e) => {
        projectTelemetry(e)
        handleMemoryReuse(state, e)
      })
      .otherwise(() => undefined)
}

/** The trusted presenter pairs with one exact event object, never a replayable call id. */
export function createRunEventHandlers(
  state: EventHandlerState,
  isRenderUIActive?: () => boolean,
) {
  if (!isRenderUIActive) return { handleEvent: createEventHandler(state) }

  const commits = new WeakMap<Readonly<PrintModeToolCall>, () => void>()
  return {
    handleEvent: createEventHandler(state, commits),
    presentRenderUI({ call, acknowledge }: RenderUIDelivery) {
      if (call.toolName !== 'render_ui' || !isRenderUIActive()) return
      let pending: (() => boolean) | undefined = acknowledge
      commits.set(call, () => {
        const commit = pending
        pending = undefined
        if (commit && isRenderUIActive()) commit()
      })
    },
  }
}
