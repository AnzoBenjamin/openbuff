import { realClock } from '@codebuff/common/deps/real-runtime-deps'
import { commitTaskMemory } from '../../../util/task-memory'
import { commitArchivedHistoryReplacement, isDestructiveHistoryReplacement, synchronizeCompactedReads } from '../../../util/context-compaction-transaction'
import { isContextPrunerAgentId } from '../../../util/context-pruner-identity'

import type { CompactionEditor, ParentCompactionPermit } from '../../../util/context-compaction-transaction'
import type { Clock } from '@codebuff/common/types/contracts/agent-runtime'
import type { ExecuteToolCallParams } from '../../tool-executor'
import type { CodebuffToolHandlerFunction } from '../handler-function-type'
import type {
  CodebuffToolCall,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'
import type { AgentState } from '@codebuff/common/types/session-state'

export const handleSetMessages = (async (params: {
  previousToolCallFinished: Promise<void>
  toolCall: CodebuffToolCall<'set_messages'>

  agentState: AgentState
  compactionEditor?: CompactionEditor
  takeParentCompactionPermit?: () => ParentCompactionPermit | undefined
  fileProcessingState?: ExecuteToolCallParams['fileProcessingState']
  clock?: Clock
  signal?: AbortSignal
}): Promise<{ output: CodebuffToolOutput<'set_messages'> }> => {
  const { previousToolCallFinished, toolCall, agentState } = params

  await previousToolCallFinished
  // Validate/prepare both replacements before mutating either field. This makes
  // semantic compaction transactional: a malformed or stale memory candidate
  // cannot replace the transcript while leaving durable operational memory old.
  const nextTaskMemory = toolCall.input.taskMemory
    ? commitTaskMemory({
        current: agentState.taskMemory,
        draft: toolCall.input.taskMemory,
        expectedRevision: toolCall.input.expectedTaskMemoryRevision,
      })
    : agentState.taskMemory
  const nextMessages = toolCall.input.messages
  const before = agentState.messageHistory
  params.signal?.throwIfAborted()
  if (params.compactionEditor) {
    // An isolated pruner owns only a candidate. The parent will archive and
    // publish the proposal after successful child settlement.
    agentState.messageHistory = nextMessages
    agentState.taskMemory = nextTaskMemory
    params.compactionEditor.propose(nextMessages, nextTaskMemory)
  } else if (isDestructiveHistoryReplacement(before, nextMessages)) {
    // Custom programmatic editors can explicitly change their own history;
    // only a governed pass is reported as automatic semantic compaction.
    commitArchivedHistoryReplacement({
      state: agentState,
      messages: nextMessages,
      memory: nextTaskMemory,
      action: 'semantic_compaction',
      now: (params.clock ?? realClock).now(),
    })
    synchronizeCompactedReads(agentState, params.fileProcessingState)
    params.takeParentCompactionPermit?.()?.onCommitted?.(before, agentState)
  } else {
    agentState.messageHistory = nextMessages
    agentState.taskMemory = nextTaskMemory
  }

  // A pruner has no assistant reply: its completed transaction is its output.
  // Set this only after both replacements succeed so a rejected memory revision
  // cannot be mistaken for a successful compaction.
  if (isContextPrunerAgentId(agentState.agentType)) {
    agentState.output = { message: 'Context update applied.' }
  }

  return { output: [{ type: 'json', value: { message: 'Messages set.' } }] }
}) satisfies CodebuffToolHandlerFunction<'set_messages'>
