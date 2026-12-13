import {
  ACTIVITY_MAX_ACTORS,
  ACTIVITY_MAX_TASK,
  ACTIVITY_MAX_THINKING,
  ACTIVITY_MAX_RECENT_TURNS,
} from '@codebuff/common/types/served-activity'
import {
  createRunSteering,
  readDetachedWorkers,
  watchRunSteering,
} from '@openbuff/sdk'
import path from 'node:path'
import { useCallback, useEffect, useRef, useState } from 'react'

import { getCurrentChatId, getProjectRoot, setCurrentChatId } from '../project-files'
import { createStreamController } from './stream-state'
import { useChatStore } from '../state/chat-store'
import { getConfigDir } from '../utils/auth'
import { reconcileDetachedWorkerMessages } from '../utils/background-agent-observation'
import { stampRunPromptBoundary } from '../utils/conversation-fork'
import { getCodebuffClient, getAttachTarget } from '../utils/codebuff-client'
import { getLocalCoordination } from '../utils/coordination'
import { captureManagedWorkerLead } from '../utils/managed-workspace-workers'
import { localAgentWorkspaceJobs } from '../utils/agent-workspace-jobs'
import { AGENT_MODE_TO_COST_MODE, AGENT_MODE_TO_ID, ATTACHED_MODE_UNAVAILABLE } from '../utils/constants'
import { createEventHandlerState } from '../utils/create-event-handler-state'
import { createRunConfig } from '../utils/create-run-config'
import { parseReviewCommand } from '../commands/prompt-builders'
import { loadAgentDefinitions, resolveLocalRunAdmission, selectLocalAdvisoryReviewer } from '../utils/local-agent-registry'
import { logger } from '../utils/logger'
import { getPromptAttachmentBlockReason } from '../utils/pending-attachments'
import { getOpenbuffProviderReadiness } from '../utils/openbuff-provider'
import {
  clearCheckpoint,
  loadCheckpoint,
  loadMostRecentChatStateAsync,
  saveChatState,
  saveCheckpoint,
  type TurnCheckpoint,
} from '../utils/run-state-storage'
import {
  autoCollapsePreviousMessages,
  createAiMessageShell,
  createErrorMessage as createErrorChatMessage,
  generateAiMessageId,
} from '../utils/send-message-helpers'
import { createSendMessageTimerController } from '../utils/send-message-timer'
import {
  createRunOwnership,
  finalizeQueueState,
  handleRunCompletion,
  handleRunError,
  prepareUserMessage as prepareUserMessageHelper,
  PromptPreparationBlocked,
  resetEarlyReturnState,
  setupStreamingContext,
} from './helpers/send-message'
import { whenRegistriesReady } from '../services/deferred-registries'
import { hydrateContextArchiveSnapshots } from '../services/memory-v2/context-archive-sync'
import { yieldToEventLoop } from '../utils/yield-to-event-loop'
import { isTurnBisectionRunning } from '../utils/turn-snapshots'
import { bindWorkspaceReviewRun, workspaceReviewRunStateDir } from '../workspace/workspace-review-run-links'

import type { ElapsedTimeTracker } from './use-elapsed-time'
import type { StreamStatus } from './use-message-queue'
import type { PendingAttachment } from '../types/store'
import type { ChatMessage } from '../types/chat'
import type {
  PromptAdmissionResult,
  SendMessageFn,
} from '../types/contracts/send-message'
import type { ActivityThinking, LocalActivityTurn } from '../utils/agent-activity'
import type { AgentMode } from '../utils/constants'
import type { SendMessageTimerEvent } from '../utils/send-message-timer'
import type {
  SetCompactionNoticeFn,
  SetContextWindowUsageFn,
} from '../utils/sdk-event-handlers'
import type {
  AgentDefinition,
  DetachedWorkerActivity,
  MessageContent,
  RunState,
  RunSteering,
  RunSteeringReceipt,
} from '@openbuff/sdk'
import {
  openRunJournalForRun,
  resolveRunJournalPath,
} from '../utils/run-journal-path'
import { describeRunConfigForLog } from '../utils/run-config-digest'

async function dispatchAdvisoryReview({ content, attached, signal, isCurrent }: {
  content: string
  attached: boolean
  signal: AbortSignal
  isCurrent: () => boolean
}): Promise<Pick<RunState, 'advisoryReview' | 'runOutcome'> | undefined> {
  const scope = parseReviewCommand(content)
  const gap = (reason: string, code: string, termination: 'failed' | 'cancelled' = 'failed') => ({
    advisoryReview: { scope, status: 'evidence_gap' as const, reason },
    runOutcome: { termination, cause: { code, message: reason } },
  })
  const unavailable = () => gap(
    'The attached peer cannot attest a read-only advisory review. No prompt was sent; run /review in a local session.',
    'remote_advisory_review_unavailable',
  )
  const cancelled = () => gap('Advisory review cancelled before dispatch.', 'run_cancelled', 'cancelled')
  // ACP has no negotiated read-only review lane. Don't even prepare a remote
  // session, and don't let a cached local client stand in for the attached one.
  if (attached || getAttachTarget()) return unavailable()
  try {
    await whenRegistriesReady()
    if (!isCurrent()) return
    if (signal.aborted) return cancelled()
    if (getAttachTarget()) return unavailable()
    const selection = selectLocalAdvisoryReviewer()
    const client = await getCodebuffClient()
    if (!isCurrent()) return
    if (signal.aborted) return cancelled()
    if (getAttachTarget() || client?.options.backend) return unavailable()
    if (!client) return gap('No local provider client is available for advisory review.', 'advisory_review_dispatch_failed')
    return await client.run({
      agent: 'scoped-advisory-review',
      prompt: content,
      advisoryReview: scope,
      advisoryReviewerSource: selection.source,
      agentDefinitions: selection.definition ? [selection.definition] : [],
      signal,
      handleEvent: () => {},
    })
  } catch (error) {
    if (signal.aborted) return cancelled()
    logger.warn({ error }, '[review] Isolated advisory dispatch failed')
    return gap('The isolated reviewer could not be dispatched. No independent verdict is available.', 'advisory_review_dispatch_failed')
  }
}

type TrackedSteering = {
  chatId: string
  handle: RunSteering
  running: boolean
  task: string
  taskTruncated: boolean
  thinking: Map<string | undefined, ActivityThinking>
  thinkingChars: number
  thinkingTimer?: ReturnType<typeof setTimeout>
  stopWatching: () => void
}

type ArchivedActivityTurn = LocalActivityTurn & { chatId: string }

function captureRestoreScope() {
  return {
    cwd: getProjectRoot(),
    profile: getConfigDir(),
    chatId: getCurrentChatId(),
    chatSessionId: useChatStore.getState().chatSessionId,
    attachment: getAttachTarget(),
  }
}

type RestoreScope = ReturnType<typeof captureRestoreScope>

function restoreScopeIsCurrent(scope: RestoreScope): boolean {
  return scope.cwd === getProjectRoot() && scope.profile === getConfigDir() &&
    scope.chatId === getCurrentChatId() &&
    scope.chatSessionId === useChatStore.getState().chatSessionId &&
    scope.attachment === getAttachTarget()
}

interface UseSendMessageOptions {
  inputRef: React.MutableRefObject<any>
  activeSubagentsRef: React.MutableRefObject<Set<string>>
  isChainInProgressRef: React.MutableRefObject<boolean>
  setStreamStatus: (status: StreamStatus) => void
  setContextWindowUsage: SetContextWindowUsageFn
  setCompactionNotice: SetCompactionNoticeFn
  setCanProcessQueue: (can: boolean) => void
  abortControllerRef: React.MutableRefObject<AbortController | null>
  agentId?: string
  onBeforeMessageSend: () => Promise<{
    success: boolean
    errors: Array<{ id: string; message: string }>
  }>
  /** Optional callback fired with the per-turn cost in cents (USD * 100). */
  onTotalCost?: (costCents: number) => void
  mainAgentTimer: ElapsedTimeTracker
  scrollToLatest: (options?: { immediate?: boolean }) => void
  onTimerEvent?: (event: SendMessageTimerEvent) => void
  isQueuePausedRef?: React.MutableRefObject<boolean>
  isProcessingQueueRef?: React.MutableRefObject<boolean>
  resumeQueue?: () => void
  pauseQueue?: () => void
  continueChat: boolean
  continueChatId?: string
  claimRecentChat?(): boolean
}

// Respect bash context, but avoid sending empty prompts when only images are attached.
const buildPromptWithContext = (
  promptWithBashContext: string,
  messageContent: MessageContent[] | undefined,
) => {
  const trimmedPrompt = promptWithBashContext.trim()
  if (trimmedPrompt.length > 0) {
    return promptWithBashContext
  }

  if (messageContent && messageContent.length > 0) {
    return 'See attached image(s)'
  }

  return ''
}

const USER_MESSAGE_OPEN = '<user_message>'
const USER_MESSAGE_CLOSE = '</user_message>'
const isWrappedUserText = (text: string) =>
  text.startsWith(USER_MESSAGE_OPEN) && text.endsWith(USER_MESSAGE_CLOSE)
const unwrapUserText = (text: string) =>
  isWrappedUserText(text)
    ? text.slice(USER_MESSAGE_OPEN.length, -USER_MESSAGE_CLOSE.length)
    : text

function isSeparateCheckpointPrompt(
  checkpoint: TurnCheckpoint,
  effectivePrompt: string,
  content: MessageContent[] | undefined,
): boolean {
  const history = checkpoint.mainAgentState.messageHistory
  if (!Array.isArray(history)) return false
  const tagged = history.findLast(
    (message) => message.role === 'user' && message.tags?.includes('USER_PROMPT'),
  )
  const lastUser = tagged ?? history.findLast((message) => message.role === 'user')
  let savedText: string | undefined
  if (typeof lastUser?.content === 'string') {
    savedText = unwrapUserText(lastUser.content)
  } else if (tagged && Array.isArray(tagged.content)) {
    const text = tagged.content.find((part) => part.type === 'text')
    if (text?.type === 'text' && isWrappedUserText(text.text)) {
      savedText = unwrapUserText(text.text)
    }
  }
  const textPart = content?.find((part) => part.type === 'text')
  const suppliedText = textPart?.type === 'text' && textPart.text.trim()
    ? unwrapUserText(textPart.text)
    : effectivePrompt
  // An undecodable checkpoint or the same text with different attachments
  // is not evidence of an explicit separate turn.
  return savedText !== undefined && savedText !== suppliedText &&
    !(typeof lastUser?.content === 'string' && lastUser.content === suppliedText)
}

export const useSendMessage = ({
  inputRef,
  activeSubagentsRef,
  isChainInProgressRef,
  setStreamStatus,
  setContextWindowUsage,
  setCompactionNotice,
  setCanProcessQueue,
  abortControllerRef,
  agentId,
  onBeforeMessageSend,
  mainAgentTimer,
  scrollToLatest,
  onTimerEvent = () => {},
  onTotalCost,
  isQueuePausedRef,
  isProcessingQueueRef,
  resumeQueue,
  pauseQueue,
  continueChat,
  continueChatId,
  claimRecentChat,
}: UseSendMessageOptions): {
  sendMessage: SendMessageFn
  clearMessages: (runState?: RunState | null) => void
  retryRestore: () => void
  cancelRestore: () => void
  /** Probe at launch dispatch, including the gap before the restore UI commits. */
  isInitialPromptReady: () => boolean
  getSteeringTurnId: () => string | null
  getDetachedTurns: () => LocalActivityTurn[]
  activityRevision: number
  canSteerRun: (turnId: string, agentId?: string) => boolean
  steerRun: (
    turnId: string,
    agentId: string | undefined,
    text: string,
  ) => RunSteeringReceipt
} => {
  // Read store setters fresh on each callback invocation via useChatStore.getState()
  // rather than capturing them once at component scope. If the zustand store is ever
  // recreated (test isolation, HMR, store swap), a captured setter would be stale,
  // bound to a dead store. Calling getState() inside each callback guarantees the
  // setter always references the live store. These setters have stable identity within
  // a given store instance and don't need to trigger re-renders, so they are excluded
  // from useCallback/useEffect dependency arrays.
  const previousRunStateRef = useRef<RunState | null>(
    useChatStore.getState().runState,
  )
  // An interrupted checkpoint remains available for inspection if exact
  // replay is refused. Only a clearly different prompt takes the new-turn path.
  const resumableCheckpointRef = useRef<TurnCheckpoint | null>(null)
  // Memoize stream controller to maintain referential stability across renders
  const streamRefsRef = useRef<ReturnType<
    typeof createStreamController
  > | null>(null)
  if (!streamRefsRef.current) {
    streamRefsRef.current = createStreamController()
  }
  const streamRefs = streamRefsRef.current
  const activeRunOwnerRef = useRef<symbol | null>(null)
  const sdkExecutionRef = useRef<symbol | null>(null)
  // The foreground turn and only those completed turns that still retain a live
  // worker. Entries never migrate between chats or get rebound to a newer run.
  const steeringTurnsRef = useRef(new Map<string, TrackedSteering>())
  const activityHistoryRef = useRef(new Map<string, ArchivedActivityTurn>())
  const trackingSteeringRef = useRef(true)
  const [activityRevision, setSteeringRevision] = useState(0)
  const chatId = getCurrentChatId()
  const discardSteering = useCallback((keepChatId?: string) => {
    const turns = steeringTurnsRef.current
    for (const [turnId, turn] of turns) {
      if (turn.chatId === keepChatId) continue
      turns.delete(turnId)
      turn.stopWatching()
    }
    for (const [turnId, turn] of activityHistoryRef.current)
      if (turn.chatId !== keepChatId) activityHistoryRef.current.delete(turnId)
  }, [])
  useEffect(() => {
    trackingSteeringRef.current = true
    return () => {
      trackingSteeringRef.current = false
      discardSteering()
    }
  }, [discardSteering])
  useEffect(() => discardSteering(getCurrentChatId()), [chatId, discardSteering])

  const refreshSteering = useCallback((turnId: string, turn: TrackedSteering) => {
    const turns = steeringTurnsRef.current
    if (turns.get(turnId) !== turn) return
    const currentChat = turn.chatId === getCurrentChatId()
    const workers = readDetachedWorkers(turn.handle)
    if (currentChat && workers.some((worker) => !worker.active && worker.outcome)) {
      const state = useChatStore.getState()
      const messages = reconcileDetachedWorkerMessages(state.messages, turnId, workers)
      if (messages !== state.messages) state.setMessages(messages)
    }
    if (!currentChat || (!turn.running && !workers.some((worker) => worker.active))) {
      turns.delete(turnId)
      turn.stopWatching()
      if (currentChat) {
        // Evidence is data only. Neither the handle, observer nor turn-owned
        // callbacks survive the last detached worker's settlement.
        const history = activityHistoryRef.current
        history.set(turnId, {
          chatId: turn.chatId, turnId, workers, task: turn.task,
          taskTruncated: turn.taskTruncated, thinking: turn.thinking,
        })
        if (history.size > ACTIVITY_MAX_RECENT_TURNS)
          history.delete(history.keys().next().value!)
      }
    }
    if (currentChat) setSteeringRevision((revision) => revision + 1)
  }, [])
  const getSteeringTurnId = useCallback(() => {
    const owner = getCurrentChatId()
    for (const [turnId, turn] of steeringTurnsRef.current)
      if (turn.chatId === owner && turn.running) return turnId
    return null
  }, [])
  const getDetachedTurns = useCallback(() => {
    const owner = getCurrentChatId()
    const activity: LocalActivityTurn[] = []
    for (const turn of activityHistoryRef.current.values())
      if (turn.chatId === owner) activity.push(turn)
    for (const [turnId, turn] of steeringTurnsRef.current) {
      if (turn.chatId !== owner) continue
      activity.push({ turnId, workers: readDetachedWorkers(turn.handle), task: turn.task,
        taskTruncated: turn.taskTruncated, thinking: turn.thinking })
    }
    return activity
  }, [])
  const steerableHandle = useCallback((turnId: string, agentId?: string) => {
    const turn = steeringTurnsRef.current.get(turnId)
    if (turn?.chatId !== getCurrentChatId() || !turn.handle.canSend(agentId))
      return undefined
    if (
      turn.running ||
      readDetachedWorkers(turn.handle).some((worker) =>
        worker.agentId === agentId && worker.active && worker.steerable,
      )
    ) return turn.handle
    return undefined
  }, [])
  const canSteerRun = useCallback(
    (turnId: string, agentId?: string) => steerableHandle(turnId, agentId) !== undefined,
    [steerableHandle],
  )
  const steerRun = useCallback(
    (turnId: string, agentId: string | undefined, text: string): RunSteeringReceipt =>
      steerableHandle(turnId, agentId)?.send({ agentId, text }) ??
      { status: 'rejected', reason: 'unavailable' },
    [steerableHandle],
  )
  const snapshotCompletionRef = useRef<Promise<void> | null>(null)
  const restorePromiseRef = useRef<Promise<void> | null>(null)
  const restoreAbortRef = useRef<AbortController | null>(null)
  const recentClaim = useRef<boolean | undefined>(undefined)
  const restoreBlockedRef = useRef((continueChat || Boolean(claimRecentChat)) && !previousRunStateRef.current)
  const restoreRetryRef = useRef<(() => void) | null>(null)
  const restoreOwnerRef = useRef(Symbol('selected-session-restore'))
  // Undefined before mount; null once the launch owner has been invalidated.
  const launchScopeRef = useRef<RestoreScope | null | undefined>(undefined)
  const restoreEffectLiveRef = useRef(false)
  const isInitialPromptReady = useCallback(() => {
    const scope = launchScopeRef.current
    return !!scope && restoreEffectLiveRef.current && !restoreBlockedRef.current &&
      useChatStore.getState().sessionRestore === null && restoreScopeIsCurrent(scope)
  }, [])

  // Scroll intent changes must not restart an in-flight restore.
  const scrollToLatestRef = useRef(scrollToLatest)
  useEffect(() => {
    scrollToLatestRef.current = scrollToLatest
  })

  useEffect(() => {
    const scope = captureRestoreScope()
    if (launchScopeRef.current === undefined) launchScopeRef.current = scope
    restoreEffectLiveRef.current = true
    const cleanupScope = () => { restoreEffectLiveRef.current = false }
    // An attached seat is resolved by its remote owner, never by local captures.
    const startup = !scope.attachment && !continueChat &&
      (recentClaim.current ??= claimRecentChat?.() === true)
    if (scope.attachment || (!continueChat && !startup) || previousRunStateRef.current) {
      restoreBlockedRef.current = false
      return cleanupScope
    }
    let cancelled = false
    let activeRestoreController: AbortController | null = null
    const ownsRestoreState = () =>
      useChatStore.getState().sessionRestore?.owner === restoreOwnerRef.current
    const abandonReplacedScope = () => {
      if (restoreScopeIsCurrent(scope)) return false
      activeRestoreController?.abort()
      launchScopeRef.current = null
      restoreBlockedRef.current = false
      if (ownsRestoreState()) useChatStore.getState().setSessionRestore(null)
      return true
    }
    const restore = async () => {
      activeRestoreController?.abort()
      const controller = new AbortController()
      activeRestoreController = controller
      restoreAbortRef.current = controller
      restoreBlockedRef.current = true
      useChatStore.getState().setSessionRestore({
        status: 'loading',
        chatId: continueChatId,
        owner: restoreOwnerRef.current,
      })
      const loadedState = continueChatId === undefined
        ? await loadMostRecentChatStateAsync(undefined, controller.signal, 'startup')
        : await loadMostRecentChatStateAsync(continueChatId, controller.signal)
      if (cancelled || controller.signal.aborted || abandonReplacedScope() || !ownsRestoreState()) return
      if (!loadedState) {
        if (startup) {
          restoreBlockedRef.current = false
          useChatStore.getState().setSessionRestore(null)
          return
        }
        useChatStore.getState().setSessionRestore({
          status: 'error',
          chatId: continueChatId,
          owner: restoreOwnerRef.current,
          message: continueChatId === undefined
            ? 'No usable local saved session was found. Retry or cancel to start a new session; your draft is preserved.'
            : 'The selected saved session is missing, corrupt, or unreadable. Retry restoration or cancel to start a new session; your draft is preserved.',
        })
        return
      }
      // Only this successful handoff can move the pending launch from the
      // boot-time chat ID to the restored chat. Advancing the scope keeps
      // delayed scroll/archive work bound to the restored owner, too.
      const { setRunState, setMessages } = useChatStore.getState()
      if (loadedState.chatId) {
        if (launchScopeRef.current && restoreScopeIsCurrent(launchScopeRef.current)) {
          launchScopeRef.current = { ...scope, chatId: loadedState.chatId }
        }
        scope.chatId = loadedState.chatId
        setCurrentChatId(loadedState.chatId)
      }
      const restoreIsLive = () => !cancelled && !controller.signal.aborted && restoreScopeIsCurrent(scope)
      previousRunStateRef.current = loadedState.runState
      setRunState(loadedState.runState)
      setMessages(loadedState.messages)
      // The scroll controller follows the next laid-out transcript, even if
      // the restore screen still owns the viewport at this point.
      if (restoreIsLive()) scrollToLatestRef.current({ immediate: true })
      // Cross-session context-archive hydration (SEAM: this restore effect —
      // the place where loadMostRecentChatState's result is applied to the
      // live session via setRunState, so it is where durable memory-v2
      // archive snapshots are merged back into the restored agentState so
      // recall_context covers prior sessions). The restore path itself is
      // synchronous, so hydration runs as a fire-and-forget merge applied
      // through the same setRunState path used for live state updates. The
      // identity guards keep the merge from clobbering a run started in
      // between (any run replaces the store's runState object), and
      // previousRunStateRef is kept in lockstep so the next send forks from
      // the hydrated archive. The helper is no-throw; the .catch is a
      // double-guard so an unexpected rejection can only ever log.
      const restoredRunState = loadedState.runState
      const restoredSessionState = restoredRunState.sessionState
      // restore-hydration-unchecked-mainagentstate: loadChatStateFromDirectory
      // validates runState presence and the messages array but never that
      // sessionState.mainAgentState exists, so a persisted envelope shaped
      // that way would throw an uncaught TypeError on the render thread —
      // both HERE (unconditional deref) and in the .then merge below (which
      // re-reads mainAgentState). Guard with a falsy check, warn, and skip
      // the merge when the field is absent.
      const restoredMainAgentState = restoredSessionState?.mainAgentState
      if (!restoredMainAgentState) {
        if (restoredSessionState) {
          logger.warn(
            { chatId: loadedState.chatId },
            '[send-message] Restored session state has no mainAgentState; skipping context archive hydration merge',
          )
        }
      } else {
        void hydrateContextArchiveSnapshots(
          restoredMainAgentState.compactionArchive,
          {
            includeProjectArchive:
              restoredMainAgentState.contextArchiveHydration !==
              'in-memory-only',
          },
        )
          .then((mergedArchive) => {
            if (!restoreIsLive()) return
            const { runState: latestRunState, setRunState: setLatestRunState } =
              useChatStore.getState()
            const latestSessionState = latestRunState?.sessionState
            // Re-verify before deref: the store could have been replaced
            // between scheduling and settle (identity guards below), and a
            // runState legitimately without mainAgentState must not throw
            // here either.
            const latestMainAgentState = latestSessionState?.mainAgentState
            if (
              !latestRunState ||
              !latestSessionState ||
              !latestMainAgentState ||
              latestRunState !== restoredRunState ||
              latestSessionState !== restoredSessionState ||
              latestMainAgentState !== restoredMainAgentState
            ) {
              return
            }
            const hydratedRunState: RunState = {
              ...latestRunState,
              sessionState: {
                ...latestSessionState,
                mainAgentState: {
                  ...latestSessionState.mainAgentState,
                  compactionArchive: mergedArchive,
                },
              },
            }
            previousRunStateRef.current = hydratedRunState
            setLatestRunState(hydratedRunState)
          })
          .catch((error) => {
            logger.warn(
              { error },
              '[send-message] Context archive hydration merge failed (non-fatal)',
            )
          })
      }
      // Only an explicit continuation considers an interrupted checkpoint;
      // idle startup never prepares replay. Make the composer ready only once
      // the restore has decided which checkpoint belongs to this conversation.
      const checkpoint = startup ? null : loadCheckpoint()
      if (checkpoint) {
        const matchesMessage = loadedState.messages.some(
          (msg) => msg.id === checkpoint.checkpointTurnId,
        )
        if (matchesMessage) {
          resumableCheckpointRef.current = checkpoint
          logger.info(
            { checkpointTurnId: checkpoint.checkpointTurnId },
            '[send-message] Loaded mid-turn checkpoint for interrupted turn',
          )
        } else {
          logger.debug(
            { checkpointTurnId: checkpoint.checkpointTurnId },
            '[send-message] Mid-turn checkpoint is stale (no matching message), discarding',
          )
          // Fire-and-forget clear (cancel + drain + unlink is serialized
          // inside clearCheckpoint itself; nothing here needs to wait on it).
          void clearCheckpoint()
        }
      }
      restoreBlockedRef.current = false
      useChatStore.getState().setSessionRestore(null)
    }
    let latestRestorePromise: Promise<void> | null = null
    const launchRestore = () => {
      if (cancelled || abandonReplacedScope()) return
      const pending = restore().catch(() => {
        if (
          cancelled ||
          restorePromiseRef.current !== pending ||
          abandonReplacedScope() ||
          !ownsRestoreState()
        )
          return
        restoreBlockedRef.current = true
        useChatStore.getState().setSessionRestore({
          status: 'error',
          chatId: continueChatId,
          owner: restoreOwnerRef.current,
          message:
            'Saved-session restoration failed. Retry or cancel to start a new session; your draft is preserved.',
        })
      })
      latestRestorePromise = pending
      restorePromiseRef.current = pending
    }
    restoreRetryRef.current = launchRestore
    launchRestore()
    return () => {
      cleanupScope()
      cancelled = true
      activeRestoreController?.abort()
      if (restoreRetryRef.current === launchRestore)
        restoreRetryRef.current = null
      if (restoreAbortRef.current === activeRestoreController)
        restoreAbortRef.current = null
      if (restorePromiseRef.current === latestRestorePromise)
        restorePromiseRef.current = null
      if (ownsRestoreState()) useChatStore.getState().setSessionRestore(null)
    }
    // Deps intentionally exclude scrollToLatest (reached through
    // scrollToLatestRef above): this is a one-shot restore per
    // continueChat/continueChatId and must never be aborted or restarted by
    // scroll or UI-state identity changes.
  }, [continueChat, continueChatId, claimRecentChat])

  const updateChainInProgress = useCallback(
    (value: boolean) => {
      isChainInProgressRef.current = value
      useChatStore.getState().setIsChainInProgress(value)
    },
    [isChainInProgressRef],
  )

  const updateActiveSubagents = useCallback(
    (mutate: (next: Set<string>) => void) => {
      useChatStore.getState().setActiveSubagents((prev) => {
        const next = new Set(prev)
        mutate(next)
        activeSubagentsRef.current = next
        return next
      })
    },
    [activeSubagentsRef],
  )

  const addActiveSubagent = useCallback(
    (subagentId: string, agentType?: string) => {
      updateActiveSubagents((next) => next.add(subagentId))
      if (agentType) {
        useChatStore.getState().setActiveAgentTypes((prev) => {
          const next = new Map(prev)
          next.set(subagentId, agentType)
          return next
        })
      }
    },
    [updateActiveSubagents],
  )

  const removeActiveSubagent = useCallback(
    (subagentId: string) => {
      updateActiveSubagents((next) => next.delete(subagentId))
      useChatStore.getState().setActiveAgentTypes((prev) => {
        const next = new Map(prev)
        next.delete(subagentId)
        return next
      })
    },
    [updateActiveSubagents],
  )

  function clearMessages(runState: RunState | null = null) {
    activeRunOwnerRef.current = null
    discardSteering()
    setSteeringRevision((revision) => revision + 1)
    abortControllerRef.current?.abort()
    const stillCancelling =
      sdkExecutionRef.current !== null && snapshotCompletionRef.current === null
    setStreamStatus(stillCancelling ? 'cancelling' : 'idle')
    setCanProcessQueue(!stillCancelling && !isQueuePausedRef?.current)
    updateChainInProgress(stillCancelling)
    restoreAbortRef.current?.abort()
    // Do not make a fresh conversation await the discarded read; late
    // results are independently rejected by the restore controller.
    restoreAbortRef.current = null
    restorePromiseRef.current = null
    restoreBlockedRef.current = false
    if (
      useChatStore.getState().sessionRestore?.owner === restoreOwnerRef.current
    )
      useChatStore.getState().setSessionRestore(null)
    previousRunStateRef.current = runState
    resumableCheckpointRef.current = null
    useChatStore.getState().setRunState(runState)
  }

  const retryRestore = useCallback(() => {
    if (restoreBlockedRef.current && sdkExecutionRef.current === null)
      restoreRetryRef.current?.()
  }, [])
  const cancelRestore = useCallback(() => {
    if (useChatStore.getState().sessionRestore?.owner !== restoreOwnerRef.current) return
    launchScopeRef.current = null
    restoreRetryRef.current = null
    clearMessages()
    setCurrentChatId(crypto.randomUUID())
    useChatStore.getState().setMessages([])
    pauseQueue?.()
    if (isQueuePausedRef) isQueuePausedRef.current = true
    setCanProcessQueue(false)
  }, [clearMessages, pauseQueue, isQueuePausedRef, setCanProcessQueue])

  const prepareUserMessage = useCallback(
    (params: {
      content: string
      agentMode: AgentMode
      postUserMessage?: (prev: ChatMessage[]) => ChatMessage[]
      attachments: PendingAttachment[]
      consumeComposerAttachments: boolean
      reviewOnly?: true
      isCurrent: () => boolean
      beforeCommit: (prompt: string, content: MessageContent[] | undefined) => void
    }) => {
      // Access store fresh each call so setters bind to the live store instance.
      const {
        lastMessageMode,
        setMessages,
        setLastMessageMode,
        setHasReceivedPlanResponse,
      } = useChatStore.getState()
      return prepareUserMessageHelper({
        ...params,
        deps: {
          setMessages,
          lastMessageMode,
          setLastMessageMode,
          scrollToLatest,
          setHasReceivedPlanResponse,
        },
      })
    },
    [scrollToLatest],
  )

  const sendMessage = useCallback<SendMessageFn>(
    async (
      { content, agentMode: selectedMode, postUserMessage, attachments, onAccepted, coordinationTaskId, compactionPlanSession, reviewOnly },
      queuedAdmission,
    ) => {
      const removedFromQueue = {
        status: 'not-started',
        reason: 'queued-item-removed',
      } as const
      if (queuedAdmission?.isPending() === false) return removedFromQueue
      const reviewSubmittedWhileAttached = reviewOnly && getAttachTarget() !== undefined
      if (isTurnBisectionRunning()) {
        return { status: 'not-started', reason: 'bisection-active' }
      }
      if (
        activeRunOwnerRef.current !== null ||
        isChainInProgressRef.current ||
        (sdkExecutionRef.current !== null &&
          snapshotCompletionRef.current === null)
      ) {
        return { status: 'not-started', reason: 'turn-in-progress' }
      }
      // A direct caller owns only the composer revision it submitted. An
      // explicit capture (queue or action) never reads from the composer.
      const attachmentCandidates = coordinationTaskId || reviewOnly ? [] : [
        ...(attachments ?? useChatStore.getState().pendingAttachments),
      ]
      // Read setters fresh from the live store on each invocation so they always
      // bind to the current store instance (see note above about store recreation).
      const {
        setMessages,
        setFocusedAgentId,
        setInputFocused,
        setStreamingAgents,
        setHasReceivedPlanResponse,
        setRunState,
        setIsRetrying,
      } = useChatStore.getState()
      // CRITICAL: Set chain in progress immediately (synchronously) before any async work.
      // This ensures the router can detect that we're busy and queue subsequent messages.
      // Set the ref directly first to guarantee immediate visibility to other code paths,
      // then call updateChainInProgress to also update React state for re-renders.
      const { isCurrentRunOwner, isCurrentRunActive, releaseRunOwner } =
        createRunOwnership(activeRunOwnerRef)
      isChainInProgressRef.current = true
      setCanProcessQueue(false)
      updateChainInProgress(true)

      // Initialize timer for elapsed time tracking
      const timerController = createSendMessageTimerController({
        mainAgentTimer,
        onTimerEvent,
        agentId,
      })
      setIsRetrying(false)
      // A new turn starts with no compaction notice: the status-bar chip only
      // reports compactions that happened during the turn in progress.
      setCompactionNotice(() => null)

      // No transcript/context is committed until validation, client creation,
      // provider readiness and attachment preflight have all succeeded.
      let userMessageId: string
      let messageContent: MessageContent[] | undefined
      let bashContextForPrompt: string | undefined
      let finalContent: string

      const releaseUnstartedAdmission = (allowQueue = true) => {
        if (!isCurrentRunOwner()) return
        releaseRunOwner()
        resetEarlyReturnState({
          setCanProcessQueue: (can) => setCanProcessQueue(allowQueue && can),
          updateChainInProgress,
          isQueuePausedRef,
        })
      }
      let queuedAdmissionCommitted = false
      const checkPendingAdmission = (): PromptAdmissionResult | undefined => {
        if (!isCurrentRunOwner())
          return { status: 'not-started', reason: 'superseded-owner' }
        if (!queuedAdmissionCommitted && queuedAdmission?.isPending() === false) {
          releaseUnstartedAdmission()
          return removedFromQueue
        }
        return undefined
      }
      const rejectAdmission = (
        reason: string,
        visibleMessage: string,
      ): PromptAdmissionResult => {
        const blocked = checkPendingAdmission()
        if (blocked) return blocked
        setMessages((prev) => [...prev, createErrorChatMessage(visibleMessage)])
        releaseUnstartedAdmission()
        return { status: 'rejected', reason, retryable: true }
      }

      const restoring = restoreBlockedRef.current ? restoreAbortRef.current : null
      try {
        await restorePromiseRef.current
      } catch (error) {
        const blocked = checkPendingAdmission()
        if (blocked) return blocked
        logger.error(
          { error },
          '[send-message] Session restore failed before admission',
        )
        return rejectAdmission(
          error instanceof Error ? error.message : String(error),
          '⚠️ Unable to restore the conversation before sending. Please retry.',
        )
      }
      let blocked = checkPendingAdmission()
      if (blocked) return blocked
      if (restoreBlockedRef.current || restoring?.signal.aborted) {
        releaseUnstartedAdmission(false)
        return { status: 'not-started', reason: 'restore-blocked' }
      }
      await snapshotCompletionRef.current
      blocked = checkPendingAdmission()
      if (blocked) return blocked

      const ownerChatId = getCurrentChatId()
      const ownerChatSessionId = useChatStore.getState().chatSessionId
      const attachmentBlock = getPromptAttachmentBlockReason(attachmentCandidates)
      if (attachmentBlock) {
        releaseUnstartedAdmission()
        return { status: 'not-started', reason: attachmentBlock }
      }

      const attached = getAttachTarget() !== undefined
      const reviewScope = !attached && attachmentCandidates.some(attachment =>
        attachment.kind === 'text' && attachment.reviewProvenance !== undefined)
        ? captureRestoreScope() : undefined
      if (attached && !reviewOnly && (selectedMode !== 'DEFAULT' || agentId !== undefined)) {
        return rejectAdmission(ATTACHED_MODE_UNAVAILABLE, ATTACHED_MODE_UNAVAILABLE)
      }
      let agentDefinitions: AgentDefinition[] = []
      let resolvedAgent: AgentDefinition | string = AGENT_MODE_TO_ID.DEFAULT
      let agentMode: AgentMode = 'DEFAULT'
      let client: Awaited<ReturnType<typeof getCodebuffClient>> | undefined
      if (!reviewOnly) {
        try {
          await whenRegistriesReady()
          blocked = checkPendingAdmission()
          if (blocked) return blocked
          if (!attached) {
            agentDefinitions = loadAgentDefinitions()
            const admission = resolveLocalRunAdmission(selectedMode, agentId, agentDefinitions)
            if (!admission.ok) return rejectAdmission(admission.reason, admission.reason)
            resolvedAgent = admission.agent
            agentMode = admission.mode
            const validationResult = await onBeforeMessageSend()
            blocked = checkPendingAdmission()
            if (blocked) return blocked
            if (!validationResult.success) {
              const reason =
                validationResult.errors.map((error) => error.message).join('; ') ||
                'Agent validation could not be completed.'
              logger.warn(
                { errors: validationResult.errors },
                '[send-message] Validation failed',
              )
              return rejectAdmission(
                reason,
                `⚠️ ${reason} Fix the agent configuration or retry validation.`,
              )
            }
          }
        } catch (error) {
          blocked = checkPendingAdmission()
          if (blocked) return blocked
          logger.error(
            { error },
            '[send-message] Validation before message send failed with exception',
          )
          // Yield before settlement so a conversation replacement/new owner can
          // supersede this failed attempt; it must not clear newer occupancy.
          await yieldToEventLoop()
          return rejectAdmission(
            error instanceof Error ? error.message : String(error),
            '⚠️ Agent validation failed unexpectedly. Please try again.',
          )
        }

        try {
          client = await getCodebuffClient()
        } catch (error) {
          blocked = checkPendingAdmission()
          if (blocked) return blocked
          logger.error({ error }, '[send-message] SDK client factory failed')
          return rejectAdmission(
            error instanceof Error ? error.message : String(error),
            '⚠️ Unable to initialize the provider client. Check provider configuration and retry.',
          )
        }
        blocked = checkPendingAdmission()
        if (blocked) return blocked
        if (!client) {
          return rejectAdmission(
            'No provider client is available.',
            '⚠️ Unable to initialize the provider client. Check provider configuration and retry.',
          )
        }

        try {
          if (attached) {
            const backend = client.backend
            if (!backend?.prepareSession)
              throw new Error('The attached client cannot prepare an ACP session.')
            await backend.prepareSession({ cwd: client.options.cwd })
            blocked = checkPendingAdmission()
            if (blocked) return blocked
          } else {
            const providerReadiness = getOpenbuffProviderReadiness({
              agent: resolvedAgent,
              agentMode,
            })
            if (!providerReadiness.ok) {
              return rejectAdmission(
                providerReadiness.message,
                providerReadiness.message,
              )
            }
          }
        } catch (error) {
          blocked = checkPendingAdmission()
          if (blocked) return blocked
          const reason = error instanceof Error ? error.message : String(error)
          logger.error({ error }, '[send-message] Provider readiness failed')
          return rejectAdmission(
            reason,
            attached
              ? `⚠️ Unable to prepare the attached server: ${reason}`
              : '⚠️ Unable to resolve provider readiness. Check provider configuration and retry.',
          )
        }

        if (agentMode !== 'PLAN') setHasReceivedPlanResponse(false)
      }

      const assertNoBisection = () => {
        if (isTurnBisectionRunning())
          throw new PromptPreparationBlocked('bisection-active')
      }
      try {
        assertNoBisection()
        const prepared = await prepareUserMessage({
          content,
          agentMode,
          postUserMessage,
          attachments: attachmentCandidates,
          consumeComposerAttachments: !reviewOnly && attachments === undefined,
          reviewOnly,
          isCurrent: isCurrentRunOwner,
          beforeCommit: (prompt, parts) => {
            assertNoBisection()
            if (queuedAdmission) {
              // Resume in the queue authorizes only the captured review. An
              // ambiguous match cannot authorize replay or discard a checkpoint.
              const checkpoint = resumableCheckpointRef.current
              if (reviewScope && checkpoint && !isSeparateCheckpointPrompt(checkpoint, prompt, parts)) {
                throw new PromptPreparationBlocked(
                  'Resolve the interrupted turn or edit this review to make a distinct request before resuming.',
                )
              }
              if (!queuedAdmission.tryCommit())
                throw new PromptPreparationBlocked(removedFromQueue.reason)
              queuedAdmissionCommitted = true
            }
          },
        })
        if (!isCurrentRunOwner())
          return { status: 'not-started', reason: 'superseded-owner' }
        userMessageId = prepared.userMessageId
        messageContent = prepared.messageContent
        bashContextForPrompt = prepared.bashContextForPrompt
        finalContent = prepared.finalContent
      } catch (error) {
        blocked = checkPendingAdmission()
        if (blocked) return blocked
        if (error instanceof PromptPreparationBlocked) {
          if (error.message === removedFromQueue.reason) {
            releaseUnstartedAdmission()
            return removedFromQueue
          }
          const message =
            error.message === 'bisection-active'
              ? 'A turn bisection is active. Stop it before sending another prompt.'
              : error.message
          setMessages((prev) => [...prev, createErrorChatMessage(message)])
          releaseUnstartedAdmission()
          return { status: 'not-started', reason: error.message }
        }
        logger.error(
          { error },
          '[send-message] prepareUserMessage failed with exception',
        )
        return rejectAdmission(
          error instanceof Error ? error.message : String(error),
          '⚠️ Failed to prepare message. Please try again.',
        )
      }

      setFocusedAgentId(null)
      setInputFocused(true)
      inputRef.current?.focus()

      // Create AI message shell and setup streaming context
      const aiMessageId = generateAiMessageId()
      // This is exactly the array prepareUserMessage committed (and, for a
      // queued send, only after tryCommit). Never bind the live composer again.
      const isReviewRunOwner = () => reviewScope !== undefined && isCurrentRunOwner() && restoreScopeIsCurrent(reviewScope)
      const clientRoot = client?.options?.cwd
      const reviewRun = reviewScope && !client?.options?.backend && clientRoot &&
        path.resolve(clientRoot) === path.resolve(reviewScope.cwd) && isReviewRunOwner()
        ? bindWorkspaceReviewRun({
          attachments: attachmentCandidates,
          root: reviewScope.cwd,
          stateDir: workspaceReviewRunStateDir(reviewScope.profile),
          chatId: ownerChatId,
          chatSessionId: ownerChatSessionId,
          userMessageId,
          aiMessageId,
          isCurrent: isReviewRunOwner,
          onUnavailable: () => logger.warn({}, '[send-message] Private review run links unavailable'),
        }) : undefined
      const aiMessage = createAiMessageShell(aiMessageId)
      const steering = createRunSteering()
      const steeringTurn: TrackedSteering = {
        chatId: ownerChatId,
        handle: steering,
        running: true,
        task: finalContent.slice(0, ACTIVITY_MAX_TASK),
        taskTruncated: finalContent.length > ACTIVITY_MAX_TASK,
        thinking: new Map(),
        thinkingChars: 0,
        stopWatching: () => {},
      }
      if (trackingSteeringRef.current && ownerChatId === getCurrentChatId()) {
        discardSteering(ownerChatId)
        const unsubscribe = watchRunSteering(steering, () =>
          refreshSteering(aiMessageId, steeringTurn),
        )
        steeringTurn.stopWatching = () => {
          unsubscribe()
          clearTimeout(steeringTurn.thinkingTimer)
        }
        steeringTurnsRef.current.set(aiMessageId, steeringTurn)
      }
      const finishSteeringTurn = () => {
        if (!steeringTurn.running) return
        steeringTurn.running = false
        refreshSteering(aiMessageId, steeringTurn)
      }

      const { updater, hasReceivedContentRef, abortController } =
        setupStreamingContext({
          aiMessageId,
          timerController,
          setMessages,
          streamRefs,
          abortControllerRef,
          setStreamStatus,
          setCanProcessQueue,
          isQueuePausedRef,
          isProcessingQueueRef,
          updateChainInProgress,
          setIsRetrying,
          setStreamingAgents,
        })
      setStreamStatus('waiting')
      // Combine auto-collapse and AI message addition into single atomic update
      // to prevent flicker from intermediate render states
      setMessages((prev) => [
        ...autoCollapsePreviousMessages(prev, aiMessageId),
        aiMessage,
      ])
      // Note: updateChainInProgress(true) and setCanProcessQueue(false) are already
      // called at the start of sendMessage to ensure they happen synchronously
      // before any async work, so the router can correctly detect busy state.
      let actualCredits: number | undefined

      // P2-T7: opened LAZILY below — only after the provider-readiness gate
      // inside the run try-block, so a send that never starts a run (a
      // validation failure, a providerReadiness failure early-return) never
      // creates the journal db. The SAME object serves writer and reader (one
      // connection, one file), and it is closed in the finally below (the
      // run's promise-chain end).
      // Fail-open: an unopenable journal warns once and the turn proceeds
      // WITHOUT journaling — a journaling outage can never break a user turn.
      let runJournal: ReturnType<typeof openRunJournalForRun> = undefined
      let executionToken: symbol | undefined
      const releaseExecutionOccupancy = () => {
        if (!isCurrentRunOwner()) return
        if (executionToken && sdkExecutionRef.current === executionToken)
          sdkExecutionRef.current = null
        if (abortControllerRef.current === abortController)
          abortControllerRef.current = null
        releaseRunOwner()
        // Publish idle only after dropping every owner that can refuse the
        // next send. Store observers can submit synchronously on this edge.
        updateChainInProgress(false)
      }

      // Admission is now settled. Execution continues on its own lifecycle
      // promise so router/queue callers can distinguish acceptance from run
      // completion without weakening run ownership or cleanup.
      const completion = (async (): Promise<void> => {
        let reviewRunDispatched = false
        try {
          if (reviewRun) await reviewRun.recordSubmission()
          if (reviewOnly) {
            executionToken = Symbol('sdk-advisory-review')
            sdkExecutionRef.current = executionToken
            const runState = await dispatchAdvisoryReview({
              content,
              attached: reviewSubmittedWhileAttached || attached,
              signal: abortController.signal,
              isCurrent: isCurrentRunOwner,
            })
            finishSteeringTurn()
            if (!isCurrentRunOwner() || !runState) return
            setIsRetrying(false)
            const review = runState.advisoryReview
            const lines = [
              review?.status === 'reviewed' ? `Static advisory review: ${review.verdict}` : 'Static advisory review: evidence gap',
              ...(review?.reviewer ? [`Reviewer: ${review.reviewer.id} (${review.reviewer.source}: ${review.reviewer.displayName})`] : []),
              ...(review?.comparison ? [
                `Comparison: ${review.comparison.base} (${review.comparison.baseCommit}) → ${review.comparison.head} (${review.comparison.headCommit})`,
                `Scope: ${review.comparison.files.map((file) => JSON.stringify(file)).join(', ')}`,
              ] : []),
              ...(review?.status === 'reviewed' ? review.findings.map((finding) => `- ${finding}`) : [review?.reason ?? 'No independent reviewer receipt is available.']),
              '',
              'No checks were run; no edit, delivery, or write-gate approval was granted.',
            ]
            updater.addBlock({ type: 'text', content: lines.join('\n') })
            timerController.stop(review?.status === 'reviewed' ? 'success' : 'error')
            updater.markComplete({ runOutcome: runState.runOutcome })
            // The visible transcript may be retained, but active work and its
            // checkpoint stay exactly as they were. Do not snapshot the worktree.
            const activeState = useChatStore.getState().runState
            if (activeState) saveChatState(activeState, useChatStore.getState().messages)
            return
          }
          if (!client) return // Only an admitted non-review turn reaches the conversation client.
          // P2-T7: open the run journal ONLY now that the run is actually
          // starting (never at TUI startup, never on a validation failure, and
          // never on a providerReadiness failure early-return above).
          runJournal = openRunJournalForRun({
            path: resolveRunJournalPath(),
            warn: (message) => {
              logger.warn({ message }, '[send-message] Run journal unavailable')
            },
          })

          const promptWithBashContext = bashContextForPrompt
            ? bashContextForPrompt + finalContent
            : finalContent
          const effectivePrompt = buildPromptWithContext(
            promptWithBashContext,
            messageContent,
          )

          const checkpoint = resumableCheckpointRef.current
          let resumeInterruptedTurn = false
          let previousRunState = useChatStore.getState().runState
          if (checkpoint) {
            if (isSeparateCheckpointPrompt(checkpoint, effectivePrompt, messageContent)) {
              resumableCheckpointRef.current = null
              await clearCheckpoint()
              if (!isCurrentRunOwner()) return
            } else {
              // Ask for exact replay even when the old session is incomplete:
              // the SDK must refuse an unverified prefix, never start it afresh.
              if (previousRunState?.sessionState) {
                previousRunState = {
                  ...previousRunState,
                  sessionState: {
                    ...previousRunState.sessionState,
                    mainAgentState: checkpoint.mainAgentState,
                  },
                }
              }
              resumeInterruptedTurn = true
              logger.info('[send-message] Checking interrupted-turn replay eligibility')
            }
          }

          const eventHandlerState = createEventHandlerState({
            streamRefs,
            setStreamingAgents,
            setStreamStatus,
            setContextWindowUsage,
            setCompactionNotice,
            aiMessageId,
            updater,
            hasReceivedContentRef,
            addActiveSubagent,
            removeActiveSubagent,
            agentMode,
            setHasReceivedPlanResponse,
            logger,
            setIsRetrying,
            onTotalCost: (cost: number) => {
              actualCredits = cost
              onTotalCost?.(cost)
            },
          })

          const runConfig = createRunConfig({
            logger,
            agent: resolvedAgent,
            runAuthority: agentMode === 'PLAN' ? 'plan' : undefined,
            prompt: effectivePrompt,
            content: messageContent,
            previousRunState,
            compactionPlanSession,
            agentDefinitions,
            eventHandlerState,
            isRenderUIActive: !getAttachTarget() && !resumeInterruptedTurn
              ? () => !getAttachTarget() &&
                  isCurrentRunActive(abortController.signal) &&
                  getCurrentChatId() === ownerChatId &&
                  useChatStore.getState().chatSessionId === ownerChatSessionId
              : undefined,
            signal: abortController.signal,
            costMode: AGENT_MODE_TO_COST_MODE[agentMode],
            ...(!resumeInterruptedTurn && reviewRun && isReviewRunOwner() && {
              onRootRunRegistered: reviewRun.onRootRunRegistered,
              onFilesystemMutation: reviewRun.onFilesystemMutation,
            }),
            onCheckpoint: (agentState) => {
              if (isCurrentRunActive(abortController.signal)) {
                saveCheckpoint(userMessageId, agentState)
              }
            },
            resumeInterruptedTurn,
          })

          // Size digest only: most fields of the run config carry per-run
          // transcript state, so the config is never stringified into the log
          // — top-level fields are measured, not logged, and the
          // [send-message] prefix is kept for grep-ability.
          logger.info(
            describeRunConfigForLog(runConfig),
            '[send-message] Sending message with sdk run config',
          )
          executionToken = Symbol('sdk-execution')
          sdkExecutionRef.current = executionToken
          let coordination: import('@openbuff/sdk').CoordinationPort | undefined
          if (!getAttachTarget() && !resumeInterruptedTurn) {
            try { coordination = await getLocalCoordination() } catch {
              logger.warn({}, '[send-message] Private coordination inbox unavailable')
            }
          }
          if (!isCurrentRunOwner() || abortController.signal.aborted) return
          const workspaceManagedWorkers = coordination && !attached && !coordinationTaskId && client.options?.cwd
            ? captureManagedWorkerLead(client.options.cwd, coordination, () => isCurrentRunOwner() && !abortController.signal.aborted && getCurrentChatId() === ownerChatId && !getAttachTarget())
            : undefined
          reviewRunDispatched = !!reviewRun && !resumeInterruptedTurn && isReviewRunOwner()
          let runState = await client.run({
            ...runConfig,
            ...(workspaceManagedWorkers && { workspaceManagedWorkers }),
            workspaceSessionId: ownerChatId,
            ...(!attached && !resumeInterruptedTurn && { workspaceAgentJobs: localAgentWorkspaceJobs(client.options?.cwd ?? process.cwd()) }),
            // Capture only native reasoning events. The transcript also has
            // prompt hints and <think> tags in its reasoning block type.
            ...(!attached && { handleStreamChunk: (chunk: Parameters<ReturnType<typeof createRunConfig>['handleStreamChunk']>[0]) => {
              if (typeof chunk !== 'string' && chunk.type === 'reasoning_chunk' &&
                  chunk.chunk && isCurrentRunActive(abortController.signal) &&
                  steeringTurnsRef.current.get(aiMessageId) === steeringTurn) {
                const id = chunk.agentId === 'main-agent' ? undefined : chunk.agentId
                const depth = chunk.ancestorRunIds.length
                const previous = steeringTurn.thinking.get(id)
                if ((!previous || previous.depth === depth) &&
                    (previous || steeringTurn.thinking.size < ACTIVITY_MAX_ACTORS)) {
                  const previousText = previous?.text ?? ''
                  const limit = Math.min(ACTIVITY_MAX_THINKING,
                    32 * 1024 - steeringTurn.thinkingChars + previousText.length)
                  if (limit > 0) {
                    const text = (previousText + chunk.chunk.slice(-limit)).slice(-limit)
                    steeringTurn.thinkingChars += text.length - previousText.length
                    steeringTurn.thinking.set(id, { text, depth,
                      truncated: previous?.truncated || previousText.length + chunk.chunk.length > limit })
                    steeringTurn.thinkingTimer ??= setTimeout(() => {
                      steeringTurn.thinkingTimer = undefined
                      refreshSteering(aiMessageId, steeringTurn)
                    }, 60)
                  }
                }
              }
              return runConfig.handleStreamChunk?.(chunk)
            } }),
            steering,
            ...(coordination ? { coordination } : {}),
            ...(coordinationTaskId ? { coordinationTaskId } : {}),
            // P2-T7: thread the live run journal into the SDK run so tool
            // calls/results, spawns, and step boundaries are journaled for
            // crash-safe resume + `openbuff dash`/replay. Conditional spread:
            // an unjournalable run carries no journal fields at all (the
            // additive-optional contract).
            ...(runJournal
              ? { journalWriter: runJournal, journalReader: runJournal }
              : {}),
          })

          if (reviewRunDispatched) await reviewRun?.finish(runState)
          finishSteeringTurn()

          // Accept an aborted run's preserved state while it still owns the send.
          // This serializes cancel-A/send-B and prevents continuation from forking
          // from what the user sees in the TUI.
          if (!isCurrentRunOwner()) {
            logger.debug(
              {
                aborted: abortController.signal.aborted,
                isCurrentRunOwner: isCurrentRunOwner(),
              },
              '[send-message] Ignoring run completion from superseded send',
            )
            return
          }

          setIsRetrying(false)
          const replayRefused = resumeInterruptedTurn && runState.runOutcome?.cause?.code === 'replay_unavailable'
          if (!replayRefused) {
            runState = stampRunPromptBoundary(runState, userMessageId)
            previousRunStateRef.current = runState
            setRunState(runState)
          }
          // A replay refusal is visible to the user, but it isn't a new
          // completed turn and must not overwrite the saved checkpoint.
          await handleRunCompletion({
            runState,
            actualCredits,
            agentMode,
            timerController,
            updater,
            aiMessageId,
            wasAbortedByUser: abortController.signal.aborted,
            setStreamStatus,
            setCanProcessQueue,
            updateChainInProgress: releaseExecutionOccupancy,
            setHasReceivedPlanResponse,
            resumeQueue,
            isProcessingQueueRef,
            isQueuePausedRef,
            isCurrentRunOwner,
            onMessageSettled: replayRefused ? undefined : async () => {
              if (!isCurrentRunOwner()) return
              // Save the terminal message alongside its RunState before clearing
              // the interrupted checkpoint or releasing the follow-up queue.
              setMessages((currentMessages) => {
                saveChatState(runState, currentMessages)
                return currentMessages
              })
              await clearCheckpoint()
              if (isCurrentRunOwner()) resumableCheckpointRef.current = null
            },
            onSnapshotStarted: (completion) => {
              snapshotCompletionRef.current = completion
              void completion.then(() => {
                if (snapshotCompletionRef.current === completion)
                  snapshotCompletionRef.current = null
              })
            },
          })
        } catch (error) {
          if (reviewRunDispatched) await reviewRun?.failed(abortController.signal.aborted)
          finishSteeringTurn()
          if (isCurrentRunOwner() && !abortController.signal.aborted) {
            handleRunError({
              error,
              timerController,
              updater,
              setIsRetrying,
              setStreamStatus,
              setCanProcessQueue,
              updateChainInProgress: releaseExecutionOccupancy,
              isProcessingQueueRef,
              isQueuePausedRef,
            })
          } else {
            logger.debug({ error }, '[send-message] Run rejected after abort')
            if (isCurrentRunOwner()) {
              finalizeQueueState({
                setStreamStatus,
                setCanProcessQueue,
                updateChainInProgress: releaseExecutionOccupancy,
                isProcessingQueueRef,
                isQueuePausedRef,
                resumeQueue,
              })
            }
          }
        } finally {
          finishSteeringTurn()
          updater.dispose()
          if (isCurrentRunOwner()) {
            // Unexpected early return: settle this owner without touching
            // another attempt's queue admission or abort controller.
            finalizeQueueState({
              setStreamStatus,
              setCanProcessQueue,
              updateChainInProgress: releaseExecutionOccupancy,
              isQueuePausedRef,
              isProcessingQueueRef,
            })
          }
          if (executionToken && sdkExecutionRef.current === executionToken) {
            sdkExecutionRef.current = null
            if (abortControllerRef.current === abortController)
              abortControllerRef.current = null
            if (activeRunOwnerRef.current === null) {
              setStreamStatus('idle')
              setCanProcessQueue(!isQueuePausedRef?.current)
              updateChainInProgress(false)
            }
          }
          if (runJournal) {
            // P2-T7: the run's promise-chain end is the journal's cleanup seam.
            // Best-effort (the turn's outcome is already decided): a close
            // failure logs and must never break the TUI.
            void runJournal.close().catch((closeError) => {
              logger.warn(
                { error: closeError },
                '[send-message] Run journal close failed',
              )
            })
          }
        }
      })()
      try {
        onAccepted?.()
      } catch (error) {
        // Compatibility notification only: callback failures cannot revoke an
        // accepted run, leak its occupancy, or hide its completion handle.
        logger.warn({ error }, '[send-message] onAccepted callback failed')
      }
      return { status: 'accepted', disposition: 'started', completion }
    },
    [
      abortControllerRef,
      addActiveSubagent,
      agentId,
      discardSteering,
      inputRef,
      isChainInProgressRef,
      isProcessingQueueRef,
      isQueuePausedRef,
      mainAgentTimer,
      onBeforeMessageSend,
      onTimerEvent,
      prepareUserMessage,
      refreshSteering,
      removeActiveSubagent,
      resumeQueue,
      scrollToLatest,
      setCanProcessQueue,
      setCompactionNotice,
      setContextWindowUsage,
      setStreamStatus,
      streamRefs,
      updateChainInProgress,
    ],
  )

  return {
    sendMessage,
    clearMessages,
    retryRestore,
    cancelRestore,
    isInitialPromptReady,
    getSteeringTurnId,
    getDetachedTurns,
    activityRevision,
    canSteerRun,
    steerRun,
  }
}
