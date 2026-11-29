import { isEqual } from 'lodash'

import {
  archivePreCompaction,
  buildCompactionArchivePointers,
} from './context-archive'
import {
  findActiveRequest,
  protectActiveRequest,
  restoreProtectedRequest,
} from './active-compaction-context'
import { revokeImplicitReadAuthorizationsAfterCompaction } from './read-authorization'
import { countTokensJson } from './token-counter'
import { EVICTION_KEEP_RECENT_STEPS } from './tool-result-eviction'

import type { ArchiveState } from './context-archive-bodies'
import type { SemanticCompactionBudget } from './context-pruning'
import type {
  Message,
  UserMessage,
} from '@codebuff/common/types/messages/codebuff-message'
import type { AgentState } from '@codebuff/common/types/session-state'
import type { ExecuteToolCallParams } from '../tools/tool-executor'

type RewriteAction = 'semantic_compaction' | 'mechanical_trim'
export type CompactionRewriteObserver = (
  before: Message[],
  state: AgentState,
) => void

/** Runtime-only, single-use permission. Never serialized or read from spawn inputs. */
export type ParentCompactionPermit = {
  budget: SemanticCompactionBudget
  onCommitted?: CompactionRewriteObserver
}

/** A pruner can propose a replacement only by completing set_messages. */
export type CompactionEditor = {
  budget: SemanticCompactionBudget
  archivePointers?: string[]
  activeRequest?: UserMessage
  propose: (messages: Message[], memory: AgentState['taskMemory']) => void
}

function prepareArchive(
  state: AgentState,
  action: RewriteAction,
  now: number,
): ArchiveState {
  const archive: ArchiveState = {
    runId: state.runId,
    compactionArchive: state.compactionArchive,
    contextArchiveBodies: state.contextArchiveBodies,
    contextArchiveRetention: state.contextArchiveRetention,
  }
  archivePreCompaction(
    archive,
    state.messageHistory,
    action,
    EVICTION_KEEP_RECENT_STEPS,
    now,
  )
  return archive
}

export function isDestructiveHistoryReplacement(
  before: Message[],
  after: Message[],
): boolean {
  return (
    before.length > after.length ||
    before.some((message, index) => !isEqual(message, after[index]))
  )
}

export function commitArchivedHistoryReplacement(params: {
  state: AgentState
  messages: Message[]
  memory: AgentState['taskMemory']
  action: RewriteAction
  now: number
  archive?: ArchiveState
  preserveActiveRequestTokens?: number
}): void {
  const { state, messages, memory, action, now } = params
  const archive = params.archive ?? prepareArchive(state, action, now)
  const source =
    params.preserveActiveRequestTokens !== undefined
      ? findActiveRequest(state.messageHistory)
      : undefined
  const retained = restoreProtectedRequest(
    messages,
    source
      ? protectActiveRequest(
          source,
          archive,
          params.preserveActiveRequestTokens!,
        )
      : undefined,
    source,
  )
  state.compactionArchive = archive.compactionArchive
  state.contextArchiveBodies = archive.contextArchiveBodies
  state.contextArchiveRetention = archive.contextArchiveRetention
  revokeImplicitReadAuthorizationsAfterCompaction(state)
  state.messageHistory = retained
  state.taskMemory = memory
}

export function synchronizeCompactedReads(
  state: AgentState,
  processing: ExecuteToolCallParams['fileProcessingState'] | undefined,
): void {
  if (!processing) return
  const reread = {
    ...processing.editRereadRequirementsByPath,
    ...state.editRereadRequirementsByPath,
  }
  for (const path of new Set([
    ...Object.keys(processing.readAuthorizationsByPath ?? {}),
    ...Object.keys(processing.readAuthorizationHashesByPath ?? {}),
    ...Object.keys(processing.rawReadAuthorizationHashesByPath ?? {}),
  ])) {
    reread[path] = {
      reason: 'context_compacted',
      sourceTool: 'context compaction',
    }
  }
  processing.editRereadRequirementsByPath = reread
  state.editRereadRequirementsByPath = reread
}

/** Stages original evidence for the pruner, but publishes it only with its accepted replacement. */
export function beginParentCompaction(
  state: AgentState,
  permit: ParentCompactionPermit,
  now: number,
) {
  const before = state.messageHistory
  const memoryBefore = state.taskMemory
  const archiveBefore = state.compactionArchive
  const archive = prepareArchive(state, 'semantic_compaction', now)
  const source = findActiveRequest(before)
  const activeRequest = protectActiveRequest(
    source,
    archive,
    permit.budget.targetBudgetTokens,
  )
  let proposal:
    | { messages: Message[]; memory: AgentState['taskMemory'] }
    | undefined
  const editor: CompactionEditor = {
    budget: { ...permit.budget },
    activeRequest,
    archivePointers: buildCompactionArchivePointers(archive.compactionArchive),
    propose(messages, memory) {
      proposal = { messages: messages.slice(), memory }
    },
  }
  return {
    editor,
    commit(
      child: AgentState,
      signal: AbortSignal,
      beforeNotify?: () => void,
    ): 'committed' | 'no_change' | 'stale' {
      signal.throwIfAborted()
      if (child.runOutcome?.termination !== 'completed' || !proposal)
        return 'no_change'
      if (
        state.messageHistory !== before ||
        state.taskMemory !== memoryBefore ||
        state.compactionArchive !== archiveBefore
      )
        return 'stale'
      const messages = restoreProtectedRequest(
        proposal.messages,
        activeRequest,
        source,
      )
      if (countTokensJson(messages) >= countTokensJson(before))
        return 'no_change'
      commitArchivedHistoryReplacement({
        state,
        ...proposal,
        messages,
        action: 'semantic_compaction',
        now,
        archive,
      })
      beforeNotify?.()
      permit.onCommitted?.(before, state)
      return 'committed'
    },
  }
}
