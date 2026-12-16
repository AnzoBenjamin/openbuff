import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import { getCurrentChatId, getProjectRoot } from '../project-files'
import { useChatStore } from '../state/chat-store'
import { getConfigDir } from '../utils/auth'
import { getAttachTarget } from '../utils/codebuff-client'
import { hasWorkspaceReview, openWorkspaceReviewQueue } from '../workspace/workspace-review-queue'
import { parseWorkspaceAttachments } from '../workspace/workspace-attachment-codec'

import { logger } from '../utils/logger'
import {
  getPendingAttachmentId,
  getPromptAttachmentBlockReason,
} from '../utils/pending-attachments'
import { isTurnBisectionRunning } from '../utils/turn-snapshots'

import type { PendingAttachment } from '../types/store'
import type { PromptAdmissionResult, QueuedPromptAdmission } from '../types/contracts/send-message'
import type { AgentMode } from '../utils/constants'
import type { MutableRefObject } from 'react'

export type StreamStatus = 'idle' | 'waiting' | 'streaming' | 'cancelling'

export type QueuedMessage = {
  id?: string
  content: string
  attachments: PendingAttachment[]
  agentMode: AgentMode
  compactionPlanSession?: string
  reviewOnly?: true
}

export const createQueueProcessingOwnership = (
  activeQueueProcessingOwnerRef: MutableRefObject<symbol | null>,
): {
  isCurrentQueueProcessingOwner: () => boolean
  releaseQueueProcessingOwner: () => void
} => {
  const queueProcessingOwner = Symbol('queue-processing-owner')
  activeQueueProcessingOwnerRef.current = queueProcessingOwner

  const isCurrentQueueProcessingOwner = () =>
    activeQueueProcessingOwnerRef.current === queueProcessingOwner

  const releaseQueueProcessingOwner = () => {
    if (isCurrentQueueProcessingOwner()) {
      activeQueueProcessingOwnerRef.current = null
    }
  }

  return { isCurrentQueueProcessingOwner, releaseQueueProcessingOwner }
}

export type QueueProcessingRun = {
  isCurrentQueueProcessingOwner: () => boolean
  releaseQueueProcessingOwner: () => void
}

export type BeginQueuedMessageProcessingParams = {
  isProcessingQueueRef: MutableRefObject<boolean>
  isQueuePausedRef: MutableRefObject<boolean>
  queueProcessingOwnerRef: MutableRefObject<symbol | null>
  setCanProcessQueue: (can: boolean) => void
}

export const beginQueuedMessageProcessing = (
  params: BeginQueuedMessageProcessingParams,
): QueueProcessingRun => {
  const {
    isProcessingQueueRef,
    isQueuePausedRef,
    queueProcessingOwnerRef,
    setCanProcessQueue,
  } = params

  isProcessingQueueRef.current = true
  const { isCurrentQueueProcessingOwner, releaseQueueProcessingOwner } =
    createQueueProcessingOwnership(queueProcessingOwnerRef)

  return {
    isCurrentQueueProcessingOwner,
    releaseQueueProcessingOwner,
  }
}

export type CompleteQueuedMessageProcessingParams = {
  messageToProcess: QueuedMessage
  sendMessage: (message: QueuedMessage) => Promise<PromptAdmissionResult>
  onAccepted?: (
    message: QueuedMessage,
    result: Extract<PromptAdmissionResult, { status: 'accepted' }>,
  ) => void
  onRejected?: (message: QueuedMessage, error: unknown) => void
  onNotAccepted?: (
    message: QueuedMessage,
    result: Exclude<PromptAdmissionResult, { status: 'accepted' }>,
  ) => void
  onSettled?: () => void
  isProcessingQueueRef: MutableRefObject<boolean>
  queueProcessingRun: QueueProcessingRun
}

export const completeQueuedMessageProcessing = (
  params: CompleteQueuedMessageProcessingParams,
): void => {
  const {
    messageToProcess,
    sendMessage,
    onAccepted,
    onRejected,
    onNotAccepted,
    onSettled,
    isProcessingQueueRef,
    queueProcessingRun,
  } = params
  const release = () => {
    if (!queueProcessingRun.isCurrentQueueProcessingOwner()) return
    isProcessingQueueRef.current = false
    queueProcessingRun.releaseQueueProcessingOwner()
    onSettled?.()
  }
  const reportError = (error: unknown) => {
    logger.warn({ error }, '[message-queue] Queued admission failed')
    if (queueProcessingRun.isCurrentQueueProcessingOwner()) {
      onRejected?.(messageToProcess, error)
    }
  }

  // Call synchronously: entering send claims the chain before another input
  // handler can observe an idle turn. Route both kinds of throw through release.
  let sendPromise: Promise<PromptAdmissionResult>
  try {
    sendPromise = sendMessage(messageToProcess)
  } catch (error) {
    try {
      reportError(error)
    } finally {
      release()
    }
    return
  }
  void sendPromise
    .then((result) => {
      if (!queueProcessingRun.isCurrentQueueProcessingOwner()) return
      if (result.status !== 'accepted') {
        onNotAccepted?.(messageToProcess, result)
      } else if (result.disposition === 'started') {
        onAccepted?.(messageToProcess, result)
      } else {
        onNotAccepted?.(messageToProcess, {
          status: 'not-started',
          reason: 'The queued prompt did not start. Review it and resume to retry.',
        })
      }
    })
    .catch(reportError)
    .finally(release)
}

export type RunQueuedMessageParams = BeginQueuedMessageProcessingParams & {
  messageToProcess: QueuedMessage
  sendMessage: (message: QueuedMessage) => Promise<PromptAdmissionResult>
  onAccepted?: CompleteQueuedMessageProcessingParams['onAccepted']
  onRejected?: (message: QueuedMessage, error: unknown) => void
  onNotAccepted?: CompleteQueuedMessageProcessingParams['onNotAccepted']
}

export const runQueuedMessage = (params: RunQueuedMessageParams): void => {
  const queueProcessingRun = beginQueuedMessageProcessing(params)

  completeQueuedMessageProcessing({
    messageToProcess: params.messageToProcess,
    sendMessage: params.sendMessage,
    onAccepted: params.onAccepted,
    onRejected: params.onRejected,
    onNotAccepted: params.onNotAccepted,
    isProcessingQueueRef: params.isProcessingQueueRef,
    queueProcessingRun,
  })
}

function localReviewScope(chatId = getCurrentChatId()) {
  try {
    if (getAttachTarget()) return undefined
    return { root: getProjectRoot(), profile: getConfigDir(), chatId }
  } catch { return undefined }
}

const reviewStorageError = 'Review queue could not be saved. Check private storage, capture size and sensitive content.'

export const useMessageQueue = (
  sendMessage: (
    message: QueuedMessage,
    admission: QueuedPromptAdmission,
  ) => Promise<PromptAdmissionResult>,
  isChainInProgressRef: MutableRefObject<boolean>,
  activeAgentStreamsRef: MutableRefObject<number>,
) => {
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([])
  const [streamStatus, setRenderedStreamStatus] = useState<StreamStatus>('idle')
  const streamStatusRef = useRef<StreamStatus>('idle')
  const setStreamStatus = useCallback((status: StreamStatus) => {
    streamStatusRef.current = status
    setRenderedStreamStatus(status)
  }, [])
  const [canProcessQueue, setCanProcessQueue] = useState<boolean>(true)
  // Separate state for user-initiated pause to ensure re-renders when pause status changes
  const [queuePausedState, setQueuePausedState] = useState<boolean>(false)
  const [queueError, setQueueError] = useState<string | null>(null)
  const [admissionEpoch, setAdmissionEpoch] = useState(0)
  const [queueRemovalCount, setQueueRemovalCount] = useState(0)
  const [attachmentRemovalCount, setAttachmentRemovalCount] = useState(0)
  const [queueAttachmentNotice, setQueueAttachmentNotice] = useState<
    string | null
  >(null)
  const attachmentRevisions = useRef(new Map<string, number>())
  const activeAttachmentReads = useRef(new Map<string, PendingAttachment>())
  const removedAttachment = useRef<{
    messageId: string
    index: number
    attachment: PendingAttachment
  } | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      activeAttachmentReads.current.clear()
    }
  }, [])
  const removedMessagesRef = useRef<
    Array<{ message: QueuedMessage; index: number }>
  >([])

  // Keep a ref so clearQueue can return the current queue synchronously.
  const queuedMessagesRef = useRef<QueuedMessage[]>([])
  const hasQueuedReview = useCallback(() => queuedMessagesRef.current.some(hasWorkspaceReview), [])
  const reviewStore = useRef<ReturnType<typeof openWorkspaceReviewQueue> | undefined>(undefined)
  // setCurrentChatId is followed by a chat store update during --continue.
  // Observe that handoff even when this host renders only the queue.
  const chatId = useChatStore(() => getCurrentChatId())
  const scopeKey = JSON.stringify(localReviewScope(chatId))
  const loadedScope = useRef<string | undefined>(undefined)
  const isQueuePausedRef = useRef(false)
  const pauseQueue = useCallback(() => {
    isQueuePausedRef.current = true
    setQueuePausedState(true)
    setCanProcessQueue(false)
  }, [])
  const checkReviewScope = useCallback(() => {
    if (!reviewStore.current || loadedScope.current !== JSON.stringify(localReviewScope())) return false
    try { reviewStore.current.checkScope(); return true } catch { return false }
  }, [])
  const attachmentKey = (messageId: string, attachmentId: string) =>
    `${messageId}\0${attachmentId}`
  const hasQueuedAttachmentReads = useCallback(
    () => activeAttachmentReads.current.size > 0,
    [],
  )
  const getQueuedAttachmentRevision = useCallback(
    (messageId: string, attachmentId: string) =>
      attachmentRevisions.current.get(attachmentKey(messageId, attachmentId)) ??
      0,
    [],
  )
  // Restore captured snapshots before archiving a removal. An Undo never revives an old read owner.
  const invalidateQueuedAttachmentReads = useCallback(
    (messages: QueuedMessage[]) =>
      messages.map((message) => {
        if (!message.id) return message
        let changed = false
        const attachments = message.attachments.map((attachment) => {
          const key = attachmentKey(
            message.id!,
            getPendingAttachmentId(attachment),
          )
          attachmentRevisions.current.set(
            key,
            (attachmentRevisions.current.get(key) ?? 0) + 1,
          )
          const original = activeAttachmentReads.current.get(key)
          activeAttachmentReads.current.delete(key)
          if (!activeAttachmentReads.current.size)
            setQueueAttachmentNotice(null)
          if (original) {
            changed = true
            return original
          }
          return attachment
        })
        return changed ? { ...message, attachments } : message
      }),
    [],
  )
  // Persist before publishing a mutation. A retry owns a transient processing
  // row, so its last settled snapshot remains recoverable until it finishes.
  const publishQueue = useCallback((next: QueuedMessage[]) => {
    const previous = queuedMessagesRef.current.filter(hasWorkspaceReview)
    const reviews = next.filter(hasWorkspaceReview)
    if (previous.length !== reviews.length || reviews.some((item, i) => item !== previous[i])) {
      try {
        if (!checkReviewScope()) throw new Error()
        reviewStore.current!.replace(reviews.map(message => ({
          ...message,
          attachments: message.attachments.map(item => item.kind !== 'text' && item.status === 'processing'
            ? activeAttachmentReads.current.get(attachmentKey(message.id!, getPendingAttachmentId(item))) ?? item
            : item),
        })))
      } catch {
        setQueueError(reviewStorageError)
        pauseQueue()
        return false
      }
    }
    queuedMessagesRef.current = next
    setQueuedMessages(next)
    return true
  }, [checkReviewScope, pauseQueue])
  const updateQueuedAttachment = useCallback(
    (
      messageId: string,
      attachmentId: string,
      replacement: PendingAttachment,
      expected?: PendingAttachment,
      expectedRevision?: number,
    ) => {
      if (
        !mounted.current ||
        getPendingAttachmentId(replacement) !== attachmentId
      )
        return false
      const message = queuedMessagesRef.current.find(
        (item) => item.id === messageId,
      )
      const attachment = message?.attachments.find(
        (item) => getPendingAttachmentId(item) === attachmentId,
      )
      const key = attachmentKey(messageId, attachmentId)
      if (
        !attachment ||
        (expected && attachment !== expected) ||
        (expectedRevision !== undefined &&
          getQueuedAttachmentRevision(messageId, attachmentId) !==
            expectedRevision)
      )
        return false
      const original = activeAttachmentReads.current.get(key)
      if (replacement.kind !== 'text' && replacement.status === 'processing' && !original)
        activeAttachmentReads.current.set(key, attachment)
      const next = queuedMessagesRef.current.map((item) =>
        item.id === messageId
          ? {
              ...item,
              attachments: item.attachments.map((value) =>
                getPendingAttachmentId(value) === attachmentId
                  ? replacement
                  : value,
              ),
            }
          : item,
      )
      if (!publishQueue(next)) {
        if (original && message) {
          // A refused retry has no active reader left. Restore the last
          // settled snapshot just as an explicit retry cancellation would.
          const [settled] = invalidateQueuedAttachmentReads([message])
          const restored = queuedMessagesRef.current.map(item => item === message ? settled : item)
          queuedMessagesRef.current = restored
          setQueuedMessages(restored)
        } else activeAttachmentReads.current.delete(key)
        return false
      }
      if (replacement.kind === 'text' || replacement.status !== 'processing') activeAttachmentReads.current.delete(key)
      setQueueAttachmentNotice(activeAttachmentReads.current.size ? 'Queued attachment is reading · queue paused' : null)
      attachmentRevisions.current.set(key, getQueuedAttachmentRevision(messageId, attachmentId) + 1)
      return true
    },
    [getQueuedAttachmentRevision, publishQueue, invalidateQueuedAttachmentReads],
  )
  const cancelQueuedAttachmentRetry = useCallback(
    (messageId: string, attachmentId: string, expectedRevision: number) => {
      const key = attachmentKey(messageId, attachmentId)
      const original = activeAttachmentReads.current.get(key)
      if (
        !mounted.current ||
        !original ||
        getQueuedAttachmentRevision(messageId, attachmentId) !==
          expectedRevision
      )
        return false
      activeAttachmentReads.current.delete(key)
      attachmentRevisions.current.set(key, expectedRevision + 1)
      if (!activeAttachmentReads.current.size) setQueueAttachmentNotice(null)
      const next = queuedMessagesRef.current.map((message) =>
        message.id === messageId
          ? {
              ...message,
              attachments: message.attachments.map((item) =>
                getPendingAttachmentId(item) === attachmentId ? original : item,
              ),
            }
          : message,
      )
      queuedMessagesRef.current = next
      setQueuedMessages(next)
      return true
    },
    [getQueuedAttachmentRevision],
  )
  const removeQueuedAttachment = useCallback(
    (messageId: string, attachmentId: string) => {
      const current = queuedMessagesRef.current
      const index = current.findIndex((item) => item.id === messageId)
      if (index < 0) return false
      if (
        !current[index].attachments.some(
          (attachment) => getPendingAttachmentId(attachment) === attachmentId,
        )
      )
        return false
      const message = invalidateQueuedAttachmentReads([current[index]])[0]
      const attachmentIndex = message.attachments.findIndex(
        (item) => getPendingAttachmentId(item) === attachmentId,
      )
      if (attachmentIndex < 0) return false
      const next = current.map((item, itemIndex) =>
        itemIndex === index
          ? {
              ...message,
              attachments: message.attachments.filter(
                (_, position) => position !== attachmentIndex,
              ),
            }
          : item,
      )
      if (!publishQueue(next)) {
        if (message !== current[index]) {
          const restored = current.map((item, i) => i === index ? message : item)
          queuedMessagesRef.current = restored
          setQueuedMessages(restored)
        }
        return false
      }
      removedAttachment.current = {
        messageId,
        index: attachmentIndex,
        attachment: message.attachments[attachmentIndex],
      }
      setAttachmentRemovalCount(1)
      return true
    },
    [invalidateQueuedAttachmentReads, publishQueue],
  )
  const undoQueuedAttachmentRemoval = useCallback(() => {
    const removed = removedAttachment.current
    if (!removed) return 0
    const index = queuedMessagesRef.current.findIndex(
      (item) => item.id === removed.messageId,
    )
    if (index < 0) return 0
    const message = queuedMessagesRef.current[index]
    const id = getPendingAttachmentId(removed.attachment)
    if (message.attachments.some((item) => getPendingAttachmentId(item) === id))
      return 0
    const key = attachmentKey(removed.messageId, id)
    attachmentRevisions.current.set(
      key,
      getQueuedAttachmentRevision(removed.messageId, id) + 1,
    )
    const attachments = [...message.attachments]
    attachments.splice(
      Math.min(removed.index, attachments.length),
      0,
      removed.attachment,
    )
    const next = queuedMessagesRef.current.map((item, itemIndex) =>
      itemIndex === index ? { ...message, attachments } : item,
    )
    if (!publishQueue(next)) return 0
    removedAttachment.current = null
    setAttachmentRemovalCount(0)
    pauseQueue()
    return 1
  }, [getQueuedAttachmentRevision, publishQueue, pauseQueue])
  const streamTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const streamIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const streamMessageIdRef = useRef<string | null>(null)
  const isProcessingQueueRef = useRef<boolean>(false)
  const queueProcessingOwnerRef = useRef<symbol | null>(null)
  const pendingAdmissionRef = useRef<{ message: QueuedMessage } | null>(null)
  const revokeRemovedAdmission = useCallback((removed: readonly QueuedMessage[]) => {
    const pending = pendingAdmissionRef.current
    // An edit keeps the logical item but has its own payload object. Removing
    // the item revokes its pending attempt even if Undo restores that same ID.
    if (pending && removed.some((item) => item.id === pending.message.id))
      pendingAdmissionRef.current = null
  }, [])

  // A --continue handoff can change the chat ID after mount. Remove only the
  // previous scope's private work, including Undo, before showing this scope.
  useLayoutEffect(() => {
    if (loadedScope.current === scopeKey) return
    loadedScope.current = scopeKey
    reviewStore.current = undefined
    const previous = queuedMessagesRef.current.filter(hasWorkspaceReview)
    revokeRemovedAdmission(previous)
    invalidateQueuedAttachmentReads(previous)
    removedMessagesRef.current = removedMessagesRef.current.filter(({ message }) => !hasWorkspaceReview(message))
    setQueueRemovalCount(removedMessagesRef.current.length)
    if (removedAttachment.current) {
      const { attachment, messageId } = removedAttachment.current
      if ((attachment.kind === 'text' && attachment.reviewProvenance) || previous.some(item => item.id === messageId)) {
        removedAttachment.current = null
        setAttachmentRemovalCount(0)
      }
    }
    const current = localReviewScope()
    if (current && JSON.stringify(current) === scopeKey) {
      try { reviewStore.current = openWorkspaceReviewQueue(current) }
      catch { setQueueError('Private review queue unavailable. Existing data was preserved.') }
    }
    const recovered = reviewStore.current?.entries ?? []
    if (recovered.length) {
      pauseQueue()
      setQueueAttachmentNotice('Recovered reviews · Inspect attachments, then P Resume')
    }
    if (previous.length || recovered.length) {
      const next = [...recovered, ...queuedMessagesRef.current.filter(item => !hasWorkspaceReview(item))]
      queuedMessagesRef.current = next
      setQueuedMessages(next)
    }
  }, [scopeKey, invalidateQueuedAttachmentReads, revokeRemovedAdmission, pauseQueue])

  const hasActiveTurn = useCallback(
    () =>
      isChainInProgressRef.current ||
      streamStatusRef.current !== 'idle' ||
      !!streamMessageIdRef.current ||
      activeAgentStreamsRef.current > 0,
    [isChainInProgressRef, activeAgentStreamsRef],
  )
  // React's last render can still say idle after a same-batch enqueue (or
  // streaming after settlement). Read the live owners and list for admission.
  const getPromptTurnState = useCallback((): 'busy' | 'backlog' | 'idle' => {
    if (hasActiveTurn() || isProcessingQueueRef.current) return 'busy'
    if (!isQueuePausedRef.current && queuedMessagesRef.current.length > 0)
      return 'backlog'
    return 'idle'
  }, [hasActiveTurn])

  // queuePaused reflects whether the user has explicitly paused the queue
  // (not whether the system is temporarily busy processing)
  // Use state instead of ref to ensure components re-render when pause status changes
  const queuePaused = queuePausedState

  const clearStreaming = useCallback(() => {
    if (streamTimeoutRef.current) {
      clearTimeout(streamTimeoutRef.current)
      streamTimeoutRef.current = null
    }
    if (streamIntervalRef.current) {
      clearInterval(streamIntervalRef.current)
      streamIntervalRef.current = null
    }
    streamMessageIdRef.current = null
    activeAgentStreamsRef.current = 0
    setStreamStatus('idle')
  }, [activeAgentStreamsRef, setStreamStatus])

  useEffect(() => {
    return () => {
      clearStreaming()
    }
  }, [clearStreaming])

  const processNextMessage = useCallback(() => {
    const queuedList = queuedMessagesRef.current
    const queueLength = queuedList.length

    if (queueLength === 0) {
      return
    }
    if (
      !queuedList[0].content.trim() &&
      queuedList[0].attachments.length === 0
    ) {
      isQueuePausedRef.current = true
      setQueuePausedState(true)
      setCanProcessQueue(false)
      setQueueAttachmentNotice(
        'The next queued item has no prompt or attachment. Edit, restore or remove it before resuming.',
      )
      return
    }

    // Check if user has explicitly paused the queue
    if (isQueuePausedRef.current) {
      logger.debug(
        { queueLength },
        '[message-queue] Queue blocked: user paused',
      )
      return
    }

    if (!canProcessQueue) {
      return
    }
    if (hasActiveTurn()) {
      logger.debug(
        { queueLength },
        '[message-queue] Queue blocked: active turn',
      )
      return
    }

    if (isProcessingQueueRef.current) {
      logger.debug(
        { queueLength },
        '[message-queue] Queue blocked: already processing',
      )
      return
    }

    logger.info(
      { queueLength },
      '[message-queue] Processing next message from queue',
    )

    // Read the message to process from the ref BEFORE calling setState.
    // We must NOT assign to outer variables inside functional setState callbacks
    // because React can call those callbacks multiple times in concurrent mode,
    // which would cause messages to be skipped.
    const messageToProcess = queuedMessagesRef.current[0]

    if (!messageToProcess) {
      return
    }

    const preflightBlock =
      (hasWorkspaceReview(messageToProcess) && !checkReviewScope()
        ? 'Review destination changed. Reopen the original workspace and chat.' : null) ??
      getPromptAttachmentBlockReason(messageToProcess.attachments) ??
      (isTurnBisectionRunning()
        ? 'A turn bisection is active. Stop it before resuming the queue.'
        : null)
    if (preflightBlock) {
      setQueueError(preflightBlock)
      setQueueAttachmentNotice(preflightBlock)
      isQueuePausedRef.current = true
      setQueuePausedState(true)
      setCanProcessQueue(false)
      return
    }

    const queueProcessingRun = beginQueuedMessageProcessing({
      isProcessingQueueRef,
      isQueuePausedRef,
      queueProcessingOwnerRef,
      setCanProcessQueue,
    })

    const pendingAdmission = { message: messageToProcess }
    pendingAdmissionRef.current = pendingAdmission
    const isPending = () =>
      mounted.current &&
      queueProcessingRun.isCurrentQueueProcessingOwner() &&
      pendingAdmissionRef.current === pendingAdmission &&
      (!hasWorkspaceReview(messageToProcess) || checkReviewScope())
    const pauseRefusedMessage = (reason: string) => {
      setQueueError(reason)
      isQueuePausedRef.current = true
      setQueuePausedState(true)
      setCanProcessQueue(false)
    }
    const tryCommit = () => {
      if (!isPending()) return false
      const index = queuedMessagesRef.current.findIndex(
        (item) => item.id === messageToProcess.id,
      )
      if (index < 0) return false
      pendingAdmissionRef.current = null
      if (queuedMessagesRef.current[index] === messageToProcess) {
        const remaining = [
          ...queuedMessagesRef.current.slice(0, index),
          ...queuedMessagesRef.current.slice(index + 1),
        ]
        if (!publishQueue(remaining)) return false
      } else {
        pauseRefusedMessage(
          'The accepted revision was sent, but its newer edit remains queued. Resume explicitly to send it.',
        )
      }
      return true
    }

    completeQueuedMessageProcessing({
      messageToProcess,
      sendMessage: (message) => sendMessage(message, { isPending, tryCommit }),
      // Production claims admission before committing the transcript. Keep
      // result-based consumption for send adapters without the commit hook.
      onAccepted: tryCommit,
      onRejected: (_message, error) => {
        if (isPending())
          pauseRefusedMessage(
            error instanceof Error
              ? error.message
              : 'The queued prompt could not be sent',
          )
      },
      onNotAccepted: (_message, result) => {
        if (isPending()) pauseRefusedMessage(result.reason)
      },
      onSettled: () => {
        if (pendingAdmissionRef.current === pendingAdmission)
          pendingAdmissionRef.current = null
        // If the attempted item was removed while admission was pending,
        // there may be no state change left to wake the next queued item.
        if (mounted.current) setAdmissionEpoch((value) => value + 1)
      },
      isProcessingQueueRef,
      queueProcessingRun,
    })
  }, [canProcessQueue, sendMessage, hasActiveTurn, checkReviewScope, publishQueue])

  useEffect(() => {
    processNextMessage()
  }, [admissionEpoch, streamStatus, queuedMessages.length, processNextMessage])

  const addToQueue = useCallback(
    (
      message: string,
      attachments: PendingAttachment[],
      agentMode: AgentMode,
      compactionPlanSession?: string,
      reviewOnly?: true,
    ) => {
      const queuedMessage: QueuedMessage = {
        id: crypto.randomUUID(),
        content: message,
        attachments: [...attachments],
        agentMode,
        ...(compactionPlanSession !== undefined && { compactionPlanSession }),
        ...(reviewOnly && { reviewOnly }),
      }
      if (hasWorkspaceReview(queuedMessage)) {
        const current = localReviewScope()
        if (!current || !checkReviewScope()) throw new Error(reviewStorageError)
        queuedMessage.attachments = parseWorkspaceAttachments(attachments, current.root)
      }
      if (!publishQueue([...queuedMessagesRef.current, queuedMessage])) throw new Error(reviewStorageError)
    },
    [publishQueue, checkReviewScope],
  )

  const parkRejectedPrompt = useCallback(
    (...args: Parameters<typeof addToQueue>) => {
      if (!mounted.current) return
      const wasPaused = isQueuePausedRef.current
      const hadQueued = queuedMessagesRef.current.length > 0
      // Publish the pause before inserting the refused payload so no effect
      // can process it without an explicit Resume.
      pauseQueue()
      try {
        addToQueue(...args)
      } catch (error) {
        if (!wasPaused && !hadQueued) {
          isQueuePausedRef.current = false
          setQueuePausedState(false)
          setCanProcessQueue(true)
        }
        throw error
      }
    },
    [pauseQueue, addToQueue],
  )

  const resumeQueue = useCallback(() => {
    const next = queuedMessagesRef.current[0]
    if (next && !next.content.trim() && next.attachments.length === 0) {
      setQueueAttachmentNotice(
        'The next queued item has no prompt or attachment. Edit, restore or remove it before resuming.',
      )
      return
    }
    if (activeAttachmentReads.current.size) {
      setQueueAttachmentNotice(
        'A queued attachment is still being read. Wait or cancel its retry before resuming.',
      )
      return
    }
    setQueueError(null)
    setQueueAttachmentNotice(null)
    isQueuePausedRef.current = false
    setQueuePausedState(false)
    setCanProcessQueue(true)
  }, [])

  const updateQueuedMessage = useCallback(
    (
      id: string,
      update: Partial<Pick<QueuedMessage, 'content' | 'agentMode'>>,
    ) => {
      if (!queuedMessagesRef.current.some((message) => message.id === id)) {
        return false
      }
      const next = queuedMessagesRef.current.map((message) =>
        message.id === id ? { ...message, ...update } : message,
      )
      return publishQueue(next)
    },
    [publishQueue],
  )
  const removeQueuedMessage = useCallback(
    (id: string): QueuedMessage | undefined => {
      const current = queuedMessagesRef.current
      const index = current.findIndex((message) => message.id === id)
      if (index < 0) return
      const next = current.filter((item) => item.id !== id)
      if (!publishQueue(next)) return
      const message = invalidateQueuedAttachmentReads([current[index]])[0]
      revokeRemovedAdmission([message])
      removedMessagesRef.current = [{ message, index }]
      setQueueRemovalCount(1)
      return message
    },
    [invalidateQueuedAttachmentReads, revokeRemovedAdmission, publishQueue],
  )
  const undoQueueRemoval = useCallback(() => {
    const removed = removedMessagesRef.current
    if (!removed.length) return 0
    // Restoration is a reading/recovery action. Wait for an explicit Resume
    // instead of dispatching the recovered work as soon as it reappears.
    isQueuePausedRef.current = true
    setQueuePausedState(true)
    setCanProcessQueue(false)
    const next = [...queuedMessagesRef.current]
    let restoredCount = 0
    for (const { message: captured, index } of removed) {
      const message = invalidateQueuedAttachmentReads([captured])[0]
      if (message.id && next.some((item) => item.id === message.id)) continue
      next.splice(Math.min(index, next.length), 0, message)
      restoredCount++
    }
    if (!publishQueue(next)) return 0
    // Consume synchronously: repeated Undo in one input batch cannot duplicate
    // prompts while React is still committing the state update.
    removedMessagesRef.current = []
    setQueueRemovalCount(0)
    return restoredCount
  }, [invalidateQueuedAttachmentReads, publishQueue])

  const cancelQueuedMessages = useCallback(
    (ids?: readonly string[]) => {
      const scope = ids ? new Set(ids) : null
      const current = queuedMessagesRef.current
      const removed = current.flatMap((message, index) =>
        !scope || (message.id && scope.has(message.id))
          ? [{ message, index }]
          : [],
      )
      if (!removed.length) return []
      const removedSet = new Set(removed.map(({ message }) => message))
      const remaining = current.filter((message) => !removedSet.has(message))
      if (!publishQueue(remaining)) return []
      revokeRemovedAdmission([...removedSet])
      removedMessagesRef.current = removed.map(({ message, index }) => ({
        message: invalidateQueuedAttachmentReads([message])[0],
        index,
      }))
      setQueueRemovalCount(removed.length)
      return removedMessagesRef.current.map(({ message }) => message)
    },
    [invalidateQueuedAttachmentReads, revokeRemovedAdmission, publishQueue],
  )
  const moveQueuedMessage = useCallback((id: string, direction: -1 | 1) => {
    const current = queuedMessagesRef.current
    const index = current.findIndex((message) => message.id === id)
    const destination = index + direction
    if (index < 0 || destination < 0 || destination >= current.length) return
    const next = [...current]
    ;[next[index], next[destination]] = [next[destination], next[index]]
    publishQueue(next)
  }, [publishQueue])

  // Exit releases the in-memory owners only. Persisted reviews remain paused on restart.
  // Partial-failure-aware drain (reliability finding
  // exit-drain-partial-failure-drops-queue): the exit path drains one entry
  // at a time so a persist failure leaves the remaining prompts queued
  // instead of having been removed from the queue up front.
  const clearQueue = useCallback(
    (count?: number) => {
      const current = queuedMessagesRef.current
      const drained =
        count === undefined ? current : current.slice(0, Math.max(0, count))
      const remaining =
        count === undefined ? [] : current.slice(Math.max(0, count))
      revokeRemovedAdmission(drained)
      queuedMessagesRef.current = remaining
      setQueuedMessages(remaining)
      return invalidateQueuedAttachmentReads(drained)
    },
    [invalidateQueuedAttachmentReads, revokeRemovedAdmission],
  )

  const startStreaming = useCallback(() => {
    setStreamStatus('streaming')
    setCanProcessQueue(false)
  }, [setStreamStatus])

  const stopStreaming = useCallback(() => {
    setStreamStatus('idle')
    setCanProcessQueue(!isQueuePausedRef.current)
  }, [setStreamStatus])

  return {
    queuedMessages,
    queueError,
    queueRemovalCount,
    queueAttachmentNotice,
    hasQueuedReview,
    hasQueuedAttachmentReads,
    attachmentRemovalCount,
    getQueuedAttachmentRevision,
    updateQueuedAttachment,
    cancelQueuedAttachmentRetry,
    removeQueuedAttachment,
    undoQueuedAttachmentRemoval,
    cancelQueuedMessages,
    updateQueuedMessage,
    removeQueuedMessage,
    moveQueuedMessage,
    undoQueueRemoval,
    streamStatus,
    canProcessQueue,
    queuePaused,
    streamMessageIdRef,
    getPromptTurnState,
    addToQueue,
    parkRejectedPrompt,
    startStreaming,
    stopStreaming,
    setStreamStatus,
    clearStreaming,
    setCanProcessQueue,
    pauseQueue,
    resumeQueue,
    clearQueue,
    isQueuePausedRef,
    isProcessingQueueRef,
  }
}
