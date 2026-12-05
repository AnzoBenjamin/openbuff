import { generateCompactId } from '@codebuff/common/util/string'
import { resolveProjectRootOrEmpty } from '@codebuff/common/util/file'
import { mapValues } from 'lodash'

import {
  validateAndGetAgentTemplate,
  validateAgentInput,
  executeSubagent,
  createAgentState,
  extractSubagentContextParams,
  buildSpawnParamsWithHandoff,
  deriveSpawnTemplateCapabilities,
  validateVersionedAgentHandoff,
  buildRuntimeAgentReceiptWithArtifacts,
  reconcileAgentReceiptIntoParent,
  mergeChildEvidenceIntoParent,
} from './spawn-agent-utils'
import { appendOrchestrationEvent } from '../../../util/orchestration-ledger'
import { selectAgentAttempt } from '../../../orchestration/select-agent-attempt'
import { isContextPrunerAgentId } from '../../../util/context-pruner-identity'
import { beginParentCompaction, commitArchivedHistoryReplacement, isDestructiveHistoryReplacement, synchronizeCompactedReads } from '../../../util/context-compaction-transaction'
import { realClock } from '@codebuff/common/deps/real-runtime-deps'
import {
  acquireWorkspacePathLease,
  afterSubagentCleanup,
  releaseWorkspacePathLease,
} from '../../../util/workspace-path-leases'

import type { ParentCompactionPermit } from '../../../util/context-compaction-transaction'
import type { ResolvedSpawnTarget } from './spawn-agent-utils'
import type { ExecuteToolCallParams } from '../../tool-executor'
import type { CodebuffToolHandlerFunction } from '../handler-function-type'
import type {
  CodebuffToolCall,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'
import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import type { Clock } from '@codebuff/common/types/contracts/agent-runtime'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { ParamsExcluding } from '@codebuff/common/types/function-params'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { AgentState } from '@codebuff/common/types/session-state'
import type { ProjectFileContext } from '@codebuff/common/util/file'
import type { ToolSet } from 'ai'

type ToolName = 'spawn_agent_inline'
export const handleSpawnAgentInline = (async (
  params: {
    previousToolCallFinished: Promise<void>
    toolCall: CodebuffToolCall<ToolName>

    agentState: AgentState
    agentTemplate: AgentTemplate
    clientSessionId: string
    fileContext: ProjectFileContext
    fingerprintId: string
    localAgentTemplates: Record<string, AgentTemplate>
    logger: Logger
    system: string
    tools: ToolSet
    userId: string | undefined
    userInputId: string
    writeToClient: (chunk: string | PrintModeEvent) => void
    clock?: Clock
    takeParentCompactionPermit?: () => ParentCompactionPermit | undefined
    resolvedInlineSpawnTarget?: ResolvedSpawnTarget
    fileProcessingState?: ExecuteToolCallParams['fileProcessingState']
  } & ParamsExcluding<
    typeof executeSubagent,
    | 'userInputId'
    | 'prompt'
    | 'spawnParams'
    | 'agentTemplate'
    | 'parentAgentState'
    | 'agentState'
    | 'parentSystemPrompt'
    | 'parentTools'
    | 'onResponseChunk'
    | 'clearUserPromptMessagesAfterResponse'
    | 'fingerprintId'
  >,
): Promise<{ output: CodebuffToolOutput<ToolName> }> => {
  const {
    previousToolCallFinished,
    toolCall,

    agentState: parentAgentState,
    agentTemplate: parentAgentTemplate,
    fingerprintId,
    system,
    tools: parentTools,
    userInputId,
    writeToClient,
    logger,
  } = params
  const {
    agent_type: agentTypeStr,
    prompt,
    params: spawnParams,
    handoff,
  } = toolCall.input

  await previousToolCallFinished

  const { agentTemplate, agentType } = params.resolvedInlineSpawnTarget ?? await validateAndGetAgentTemplate({
    agentTypeStr,
    parentAgentTemplate,
    localAgentTemplates: params.localAgentTemplates,
    logger,
    fetchAgentFromDatabase: params.fetchAgentFromDatabase,
    databaseAgentCache: params.databaseAgentCache,
    apiKey: params.apiKey,
  })

  const isContextPruner = isContextPrunerAgentId(agentTemplate.id)
  if (!isContextPruner && (isContextPrunerAgentId(agentType) || isContextPrunerAgentId(agentTypeStr))) {
    throw new Error('The context-pruner selector did not resolve to a compaction agent.')
  }

  if (!params.resolvedInlineSpawnTarget) validateAgentInput(agentTemplate, agentType, prompt, spawnParams)
  validateVersionedAgentHandoff({ agentType, handoff })

  // Validate first, then consume the parent loop's admission exactly once.
  // Even a forced/aliased pruner spawn cannot substitute its route or tool
  // inputs for the parent's decision.
  const permit = isContextPruner && parentAgentState.suppressSemanticCompaction !== true
    ? params.takeParentCompactionPermit?.()
    : undefined
  if (isContextPruner && !permit) {
    logger.debug(
      {
        agentType,
        runId: parentAgentState.runId ?? parentAgentState.agentId,
      },
      'Skipped context-pruner spawn: no parent compaction permit for this step',
    )
    // Uniform envelope: every other return path of this handler returns
    // `{ result, agentReceipt }`. The receipt is built through the single
    // construction site because `agentReceiptSchema` is `.strict()`. A spawn the
    // runtime declined to execute is a cancellation, not a completion, and the
    // skip message travels in the receipt output so the reason survives.
    const skipMessage =
      'Semantic compaction skipped: the parent did not authorize a pass at this step.'
    // `receipt.agentId` names the spawn, never the parent: a parent agentId here
    // makes the receipt read as if it described the parent run. Unlike the
    // executed path below, this id correlates with nothing persisted — the skip
    // returns before any `appendOrchestrationEvent` call and never reaches
    // `reconcileAgentReceiptIntoParent`, so no `spawn_started`/`spawn_finished`
    // ledger pair and no task-memory receipt record ever mention it. It exists
    // only so this envelope is shaped like the others; treat it as an opaque
    // per-skip marker, not a spawn id that can be looked up.
    const receipt = await buildRuntimeAgentReceiptWithArtifacts({
      agentType,
      agentId: generateCompactId(),
      handoff,
      spawnParams,
      output: { message: skipMessage },
      status: 'cancelled',
    })
    return {
      output: [
        {
          type: 'json',
          value: {
            result: receipt.output ?? { message: skipMessage },
            agentReceipt: receipt,
          },
        },
      ],
    }
  }

  // Tolerate an absent fileContext/projectRoot: '' keeps lease and capability
  // scope checks failing closed instead of throwing.
  const effectiveAgentTemplate = deriveSpawnTemplateCapabilities({
    agentTemplate,
    parentAgentTemplate,
    handoff,
    projectRoot: resolveProjectRootOrEmpty(params.fileContext),
  })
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
    requiredTools: handoff?.permissions.allowedTools ?? [],
    requiredWritablePaths: handoff?.permissions.writablePaths ?? [],
    minimumContextTokens:
      contextWindowTokens === undefined
        ? undefined
        : Math.max(
            2_048,
            Math.ceil(
              ((handoff ? JSON.stringify(handoff).length : 0) +
                (prompt?.length ?? 0)) /
                2,
            ),
          ),
    // Inline work is foreground and does not consume a background-agent slot.
    runningForRoot: 0,
    maxRunningForRoot: 8,
  })
  const runtimeSpawnParams = buildSpawnParamsWithHandoff({
    agentType,
    handoff,
    spawnParams,
  })
  const compaction = permit && beginParentCompaction(parentAgentState, permit, (params.clock ?? realClock).now())
  // Pruner control values (including recall pointers) are injected out of band
  // into the generator, not sent as a synthetic user prompt.
  const effectiveSpawnParams = isContextPruner ? undefined : runtimeSpawnParams

  // Inline context editors need the full parent transcript, but ordinary inline
  // specialists receive only bounded pinned operational memory by default.
  // This keeps each child's model window independent and avoids duplicating the
  // parent's system/tool baseline unless the child explicitly opts in.
  const editsParentMessageHistory =
    isContextPruner ||
    effectiveAgentTemplate.propagateMessageHistoryChanges === true
  const inlineMessageHistoryMode = editsParentMessageHistory
    ? 'full'
    : (effectiveAgentTemplate.messageHistoryMode ?? 'pinned')
  const inlineTemplate = {
    ...selection.candidate.template,
    includeMessageHistory: inlineMessageHistoryMode !== 'none',
    messageHistoryMode: inlineMessageHistoryMode,
    inheritParentSystemPrompt: isContextPruner
      ? true
      : effectiveAgentTemplate.inheritParentSystemPrompt,
  }

  // Create an isolated child state with the selected bounded transfer mode.
  const childAgentState: AgentState = {
    ...createAgentState(agentType, inlineTemplate, parentAgentState, {}),
    ...(inlineTemplate.inheritParentSystemPrompt
      ? {
          systemPrompt: system,
          toolDefinitions: mapValues(parentTools, (tool) => ({
            description: tool.description,
            inputSchema: tool.inputSchema as {},
          })),
        }
      : {}),
  }
  // Lease BEFORE the `spawn_started` ledger event: a failed acquisition (a
  // lease conflict on overlapping writablePaths) must escape with no
  // `spawn_started` at all rather than a dangling one, so the event is
  // emitted only after the lease is held — inside the try below, whose catch
  // closes the ledger pair and whose finally releases the lease on every path.
  const leaseId = acquireWorkspacePathLease({
    state: parentAgentState,
    projectRoot: resolveProjectRootOrEmpty(params.fileContext),
    ownerAgentId: childAgentState.agentId,
    taskId: handoff?.taskId,
    paths: handoff?.permissions.writablePaths ?? [],
    clock: params.clock,
  })

  // Observed pruner chunks, counted only so the parent's announced compaction
  // pass can report live movement. The chunks themselves are still dropped: see
  // the `else` branch of `onResponseChunk` below.
  let prunerChunks = 0

  // Exception-safe settle bookkeeping: `receiptReconciled` flips only after
  // `reconcileAgentReceiptIntoParent` returns, and `spawnStartedEmitted` only
  // after the `spawn_started` ledger event lands, so the catch below can tell
  // an execute throw from a settle throw and never closes a ledger pair that
  // was never opened (a `spawn_started` emission that throws must not leave a
  // dangling `interrupted` event behind), and the lease release in the finally
  // below runs on every path.
  let receiptReconciled = false
  let spawnStartedEmitted = false
  let result: Awaited<ReturnType<typeof executeSubagent>>
  try {
    // Emitted only once the lease is held: any throw after this point —
    // including context-param extraction below — is closed by the
    // `interrupted` event in the catch and the lease release in the finally.
    appendOrchestrationEvent({
      state: parentAgentState,
      event: {
        type: 'spawn_started',
        runId: parentAgentState.runId ?? parentAgentState.agentId,
        spawnId: childAgentState.agentId,
        taskId: handoff?.taskId,
        agentType,
        parentRunId: parentAgentState.runId ?? parentAgentState.agentId,
        capabilityId: selection.capabilityId,
        workspaceRevision: parentAgentState.workspaceState?.revision,
        workspaceSnapshotId: parentAgentState.workspaceState?.snapshotId,
      },
    })
    spawnStartedEmitted = true
    // Extract common context params to avoid bugs from spreading all params
    const contextParams = extractSubagentContextParams(params)

    result = await executeSubagent({
      ...contextParams,

      // Spawn-specific params
      ancestorRunIds: parentAgentState.ancestorRunIds,
      userInputId: `${userInputId}-inline-${agentType}${childAgentState.agentId}`,
      prompt: isContextPruner ? '' : prompt || '',
      spawnParams: effectiveSpawnParams,
      compactionEditor: compaction?.editor,
      agentTemplate: inlineTemplate,
      parentAgentState,
      agentState: childAgentState,
      fingerprintId,
      spawnToolCallId: toolCall.toolCallId,
      spawnIndex: 0,
      parentSystemPrompt: system,
      parentTools,
      onResponseChunk: (chunk: string | PrintModeEvent) => {
        // Inherits parent's onResponseChunk, except for context-pruner (keeps
        // progress tick only — see the `else` branch below).
        if (!isContextPruner) {
          if (typeof chunk === 'string') {
            writeToClient(chunk)
            return
          }

          // Tag child text events with the child's agentId so prose attributes to
          // the child block in the TUI (matches spawn_agents' text branch).
          // Preserve a pre-existing agentId (set by run-programmatic-step for
          // grandchild spawns) so deep inline nesting keeps correct text
          // attribution; fall back to the child's agentId for direct inline children.
          if (chunk.type === 'text') {
            if (chunk.text) {
              writeToClient({
                ...chunk,
                agentId: chunk.agentId ?? childAgentState.agentId,
              })
            }
            return
          }

          // Add parentAgentId for proper nesting in UI
          const ensureParentAgentId = (): string | undefined => {
            if (
              chunk.type === 'subagent_start' ||
              chunk.type === 'subagent_finish' ||
              chunk.type === 'subagent_result'
            ) {
              return chunk.parentAgentId ?? parentAgentState.agentId
            }
            if (chunk.type === 'tool_call' || chunk.type === 'tool_result') {
              // Tool events nest inside the child's own agent block. Preserve a
              // pre-existing parentAgentId (set by run-programmatic-step for
              // grandchild spawns) so deep inline nesting keeps correct lineage;
              // fall back to the child's agentId for direct inline children.
              return chunk.parentAgentId ?? childAgentState.agentId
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

          writeToClient(chunk)
        } else {
          // pruner output stays invisible; only a bounded activity tick is
          // surfaced so the UI can show real progress instead of a silent stall.
          // Stamped with the PARENT run's correlation, because the announced
          // compaction pass this progress belongs to is the parent's, not the
          // pruner child's. Nothing is emitted without a parent runId: there
          // would be no announced pass to correlate the tick to.
          prunerChunks += 1
          const parentRunId = parentAgentState.runId
          if (parentRunId) {
            writeToClient({
              type: 'context_compaction_progress',
              runId: parentRunId,
              ancestorRunIds: [...parentAgentState.ancestorRunIds],
              agentId: parentAgentState.agentId,
              phase: 'summarizing',
              percent: Math.min(85, 45 + prunerChunks * 5),
            })
          }
        }
      },
      clearUserPromptMessagesAfterResponse: false,
    })
    const compactionResult = compaction?.commit(result.agentState, params.signal, () => {
      synchronizeCompactedReads(parentAgentState, params.fileProcessingState)
    })
    // Ordinary inline agents keep their private transcript. Explicit custom
    // editors keep their existing write-back contract; the pruner publishes
    // only the confirmed set_messages transaction above.
    if (!isContextPruner && editsParentMessageHistory && result.agentState.runOutcome?.termination !== 'failed' && !params.signal.aborted) {
      const messages = result.agentState.messageHistory
      if (isDestructiveHistoryReplacement(parentAgentState.messageHistory, messages)) {
        commitArchivedHistoryReplacement({
          state: parentAgentState,
          messages,
          memory: parentAgentState.taskMemory,
          action: 'semantic_compaction',
          now: (params.clock ?? realClock).now(),
        })
        synchronizeCompactedReads(parentAgentState, params.fileProcessingState)
      } else {
        parentAgentState.messageHistory = messages
      }
    }
    // P2-T8: prefer a supervised spawn's own validated receipt verbatim;
    // the in-process path keeps building the receipt here exactly as before.
    const receipt =
      result.supervisedReceipt ??
      (await buildRuntimeAgentReceiptWithArtifacts({
        agentType,
        agentId: result.agentState.agentId,
        handoff,
        spawnParams: effectiveSpawnParams,
        output: result.output,
        agentState: result.agentState,
        ...(isContextPruner && result.agentState.runOutcome?.termination === 'completed' && compactionResult !== 'committed'
          ? {
              status: 'cancelled' as const,
              output: { message: compactionResult === 'stale'
                ? 'Semantic compaction skipped: the parent transcript or memory changed during the pass.'
                : 'Semantic compaction skipped: no smaller replacement transcript was confirmed.' },
            }
          : {}),
      }))
    // Fold the child's in-process playbook-gate evidence into the parent's
    // ledger before reconciling, so delegated work (e.g. CI run inside
    // basher) satisfies the parent's rules. No-op for a supervised settle:
    // result.agentState is the parent-built state carrying no ledger.
    mergeChildEvidenceIntoParent({
      parentAgentState,
      childAgentState: result.agentState,
    })
    reconcileAgentReceiptIntoParent({
      parentAgentState,
      receipt,
      agentType,
      objective: handoff?.objective,
      // The ledger pairing keys on the PARENT-side spawn id recorded by the
      // `spawn_started` event. A supervised receipt carries the child's own
      // self-declared agentId, so pass the parent-side id explicitly (the
      // in-process path's receipt.agentId is this same value, so the flag-off
      // path is unchanged).
      spawnId: childAgentState.agentId,
    })
    receiptReconciled = true

    if (!isContextPruner) {
      writeToClient({
        type: 'subagent_result',
        agentId: childAgentState.agentId,
        agentType,
        displayName: agentTemplate.displayName,
        parentAgentId: parentAgentState.agentId,
        spawnToolCallId: toolCall.toolCallId,
        spawnIndex: 0,
        agentReceipt: receipt,
      })
    }

    return {
      output: [
        {
          type: 'json',
          value: {
            result: receipt.output ?? {
              message: 'Agent completed without structured output.',
            },
            agentReceipt: receipt,
          },
        },
      ],
    }
  } catch (error) {
    // Same best-effort evidence fold as the spawn-agents rejected branches:
    // an in-process child may have recorded gate evidence before it threw,
    // and the handler-local childAgentState is the object it recorded onto.
    // The helper never throws, so this cannot mask the re-throw below.
    mergeChildEvidenceIntoParent({
      parentAgentState,
      childAgentState,
    })
    // A settle throw (receipt build or receipt reconcile) must not leave the
    // `spawn_started` ledger event dangling: close the pair with an
    // `interrupted` event unless the terminal receipt was already reconciled.
    // A `spawn_started` emission that itself threw opened no pair, so no
    // `interrupted` closure is emitted for it either.
    if (spawnStartedEmitted && !receiptReconciled) {
      appendOrchestrationEvent({
        state: parentAgentState,
        event: {
          type: 'interrupted',
          runId: parentAgentState.runId ?? parentAgentState.agentId,
          subjectType: 'spawn',
          subjectId: childAgentState.agentId,
          reason:
            error instanceof Error
              ? `Inline spawn failed before reaching its terminal receipt: ${error.message}`
              : `Inline spawn failed before reaching its terminal receipt: ${String(error)}`,
          workspaceRevision: parentAgentState.workspaceState?.revision,
          workspaceSnapshotId: parentAgentState.workspaceState?.snapshotId,
        },
      })
    }
    throw error
  } finally {
    afterSubagentCleanup(childAgentState, () => {
      releaseWorkspacePathLease(
        parentAgentState,
        leaseId,
        (params.clock ?? realClock).now(),
      )
    })
  }
}) satisfies CodebuffToolHandlerFunction<ToolName>
