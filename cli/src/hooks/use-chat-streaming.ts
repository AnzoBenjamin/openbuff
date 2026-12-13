/**
 * Chat streaming hook - connection status, timer, queue management, and exit handling.
 */

import { userRunAbortReason } from '@codebuff/common/types/run-outcome'
import { RECONNECTION_MESSAGE_DURATION_MS } from '@openbuff/sdk'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useState, useTransition } from 'react'

import { logger } from '../utils/logger'
import { useConnectionStatus } from './use-connection-status'
import { useElapsedTime } from './use-elapsed-time'
import { useExitHandler } from './use-exit-handler'
import {
  useMessageQueue,
  type QueuedMessage,
  type StreamStatus,
} from './use-message-queue'
import { useQueueControls } from './use-queue-controls'
import { useQueueUi } from './use-queue-ui'
import { useTimeout } from './use-timeout'
import { useChatStore } from '../state/chat-store'

import type { ElapsedTimeTracker } from './use-elapsed-time'
import type { SendMessageFn } from '../types/contracts/send-message'
import type { AgentMode } from '../utils/constants'
import type { MutableRefObject } from 'react'

export interface UseChatStreamingOptions {
  agentMode: AgentMode
  inputValue: string
  setInputValue: (value: {
    text: string
    cursorPosition: number
    lastEditDueToNav: boolean
  }) => void
  terminalWidth: number
  separatorWidth: number
  isChainInProgressRef: MutableRefObject<boolean>
  activeAgentStreamsRef: MutableRefObject<number>
  sendMessageRef: MutableRefObject<SendMessageFn | undefined>
}

export interface UseChatStreamingReturn {
  // Connection state
  isConnected: boolean
  showReconnectionMessage: boolean

  // Timer
  mainAgentTimer: ElapsedTimeTracker
  timerStartTime: number | null

  // Stream status
  streamStatus: StreamStatus
  isWaitingForResponse: boolean
  isStreaming: boolean
  setStreamStatus: (status: StreamStatus) => void

  // Queue management
  interruptStreaming: (controller: AbortController | null | undefined) => void
  queuedMessages: QueuedMessage[]
  queueError: string | null
  attachmentRemovalCount: number
  queueAttachmentNotice: string | null
  hasQueuedAttachmentReads: ReturnType<
    typeof useMessageQueue
  >['hasQueuedAttachmentReads']
  getQueuedAttachmentRevision: ReturnType<
    typeof useMessageQueue
  >['getQueuedAttachmentRevision']
  updateQueuedAttachment: ReturnType<
    typeof useMessageQueue
  >['updateQueuedAttachment']
  cancelQueuedAttachmentRetry: ReturnType<
    typeof useMessageQueue
  >['cancelQueuedAttachmentRetry']
  removeQueuedAttachment: ReturnType<
    typeof useMessageQueue
  >['removeQueuedAttachment']
  undoQueuedAttachmentRemoval: ReturnType<
    typeof useMessageQueue
  >['undoQueuedAttachmentRemoval']
  updateQueuedMessage: (
    id: string,
    update: Partial<Pick<QueuedMessage, 'content' | 'agentMode'>>,
  ) => boolean
  removeQueuedMessage: (id: string) => QueuedMessage | undefined
  moveQueuedMessage: (id: string, direction: -1 | 1) => void
  undoQueueRemoval: () => number
  queueRemovalCount: number
  hasQueuedReview: () => boolean
  cancelQueuedMessages: (ids?: readonly string[]) => QueuedMessage[]
  queuePaused: boolean
  streamMessageIdRef: MutableRefObject<string | null>
  getPromptTurnState: ReturnType<typeof useMessageQueue>['getPromptTurnState']
  addToQueue: ReturnType<typeof useMessageQueue>['addToQueue']
  parkRejectedPrompt: ReturnType<typeof useMessageQueue>['parkRejectedPrompt']
  stopStreaming: () => void
  setCanProcessQueue: (value: boolean | ((prev: boolean) => boolean)) => void
  pauseQueue: () => void
  resumeQueue: () => void
  /**
   * Drains up to `count` prompts (all of them when `count` is omitted) and
   * returns them. The exit path drains one at a time so a partial persist
   * failure leaves the remaining prompts queued (reliability finding
   * exit-drain-partial-failure-drops-queue).
   */
  clearQueue: (count?: number) => QueuedMessage[]
  isQueuePausedRef: MutableRefObject<boolean>
  isProcessingQueueRef: MutableRefObject<boolean>

  // Queue UI
  queuedCount: number
  shouldShowQueuePreview: boolean
  queuePreviewTitle: string | undefined
  pausedQueueText: string | undefined
  inputPlaceholder: string

  // Exit handling
  handleCtrlC: () => true
  nextCtrlCWillExit: boolean
}

export function useChatStreaming({
  agentMode,
  inputValue,
  setInputValue,
  terminalWidth,
  separatorWidth,
  isChainInProgressRef,
  activeAgentStreamsRef,
  sendMessageRef,
}: UseChatStreamingOptions): UseChatStreamingReturn {
  const queryClient = useQueryClient()
  const [, startUiTransition] = useTransition()

  // Reconnection state
  const [showReconnectionMessage, setShowReconnectionMessage] = useState(false)
  const reconnectionTimeout = useTimeout()

  // Reconnection handler — no cloud auth to invalidate in Openbuff
  const handleReconnection = useCallback(
    (_isInitialConnection: boolean) => {
      startUiTransition(() => {
        setShowReconnectionMessage(true)
        reconnectionTimeout.setTimeout(
          'reconnection-message',
          () => {
            startUiTransition(() => {
              setShowReconnectionMessage(false)
            })
          },
          RECONNECTION_MESSAGE_DURATION_MS,
        )
      })
    },
    [reconnectionTimeout, startUiTransition],
  )

  // Connection status
  const isConnected = useConnectionStatus(handleReconnection)

  // Timer
  const mainAgentTimer = useElapsedTime()
  const timerStartTime = mainAgentTimer.startTime

  // Pause/resume timer when ask_user tool becomes active/inactive
  const askUserState = useChatStore((state) => state.askUserState)
  useEffect(() => {
    if (askUserState !== null) {
      mainAgentTimer.pause()
    } else if (mainAgentTimer.isPaused) {
      mainAgentTimer.resume()
    }
  }, [askUserState, mainAgentTimer])

  // Message queue
  const {
    queuedMessages,
    queueError,
    attachmentRemovalCount,
    queueAttachmentNotice,
    hasQueuedAttachmentReads,
    getQueuedAttachmentRevision,
    updateQueuedAttachment,
    cancelQueuedAttachmentRetry,
    removeQueuedAttachment,
    undoQueuedAttachmentRemoval,
    queueRemovalCount,
    hasQueuedReview,
    cancelQueuedMessages,
    updateQueuedMessage,
    removeQueuedMessage,
    moveQueuedMessage,
    undoQueueRemoval,
    streamStatus,
    queuePaused,
    streamMessageIdRef,
    getPromptTurnState,
    addToQueue,
    parkRejectedPrompt,
    stopStreaming,
    setStreamStatus,
    setCanProcessQueue,
    pauseQueue,
    resumeQueue,
    clearQueue,
    isQueuePausedRef,
    isProcessingQueueRef,
  } = useMessageQueue(
    (message: QueuedMessage, admission) => {
      const send = sendMessageRef.current
      if (!send) {
        // The send handler ref is not yet wired up (e.g. before the chat
        // provider finishes initializing). Previously this silently resolved as
        // an empty promise, dropping the queued message with no user feedback.
        // Log and reject so the queue layer surfaces the failure instead of
        // pretending the send succeeded.
        logger.warn(
          '[chat-streaming] Send handler is not initialized; retaining the queued prompt.',
        )
        return Promise.reject(
          new Error(
            'Send handler is not initialized yet. Please retry shortly.',
          ),
        )
      }
      return send(
        {
          content: message.content,
          agentMode: message.agentMode,
          attachments: message.attachments,
          ...(message.reviewOnly && { reviewOnly: true as const }),
          ...(message.compactionPlanSession !== undefined && {
            compactionPlanSession: message.compactionPlanSession,
          }),
        },
        admission,
      )
    },
    isChainInProgressRef,
    activeAgentStreamsRef,
  )

  const interruptStreaming = useCallback(
    (controller: AbortController | null | undefined) => {
      // Pause before abort listeners can synchronously settle a turn and release
      // its queue gate. Do not rely on the last render's queue length: an enqueue
      // may already have updated the queue ref in this same input batch.
      pauseQueue()
      controller?.abort(userRunAbortReason())
    },
    [pauseQueue],
  )

  // Queue UI
  const {
    queuedCount,
    shouldShowQueuePreview,
    queuePreviewTitle,
    pausedQueueText,
    inputPlaceholder,
  } = useQueueUi({
    queuePaused,
    queuedMessages,
    queueRemovalCount,
    separatorWidth,
    terminalWidth,
  })

  // Exit handling
  const { handleCtrlC: baseHandleCtrlC, nextCtrlCWillExit } = useExitHandler({
    inputValue,
    setInputValue,
  })

  // Queue controls
  const { handleCtrlC } = useQueueControls({
    queuePaused,
    queuedCount,
    hasQueuedReview,
    clearQueue: cancelQueuedMessages,
    resumeQueue,
    inputHasText: Boolean(inputValue),
    baseHandleCtrlC,
  })

  // Derived flags
  const isWaitingForResponse = streamStatus === 'waiting'
  const isStreaming = streamStatus !== 'idle'

  return {
    // Connection state
    isConnected,
    showReconnectionMessage,

    // Timer
    mainAgentTimer,
    timerStartTime,

    // Stream status
    streamStatus,
    isWaitingForResponse,
    isStreaming,
    setStreamStatus,

    // Queue management
    interruptStreaming,
    queuedMessages,
    queueError,
    attachmentRemovalCount,
    queueAttachmentNotice,
    hasQueuedAttachmentReads,
    getQueuedAttachmentRevision,
    updateQueuedAttachment,
    cancelQueuedAttachmentRetry,
    removeQueuedAttachment,
    undoQueuedAttachmentRemoval,
    queueRemovalCount,
    hasQueuedReview,
    cancelQueuedMessages,
    updateQueuedMessage,
    removeQueuedMessage,
    moveQueuedMessage,
    undoQueueRemoval,
    queuePaused,
    streamMessageIdRef,
    getPromptTurnState,
    addToQueue,
    parkRejectedPrompt,
    stopStreaming,
    setCanProcessQueue,
    pauseQueue,
    resumeQueue,
    clearQueue,
    isQueuePausedRef,
    isProcessingQueueRef,

    // Queue UI
    queuedCount,
    shouldShowQueuePreview,
    queuePreviewTitle,
    pausedQueueText,
    inputPlaceholder,

    // Exit handling
    handleCtrlC,
    nextCtrlCWillExit,
  }
}
