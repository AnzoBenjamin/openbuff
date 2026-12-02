import type { ChatMessage, ContentBlock, TextContentBlock } from '../types/chat'

// Small wrapper to avoid repeating the ai-message map/update pattern.
export type SetMessagesFn = (
  updater: (messages: ChatMessage[]) => ChatMessage[],
) => void

export type MessageUpdater = {
  /** Apply an ordered, read-side observation to the current turn's transcript. */
  updateTranscript: (update: (messages: ChatMessage[]) => ChatMessage[]) => void
  updateAiMessage: (updater: (msg: ChatMessage) => ChatMessage) => void
  updateAiMessageBlocks: (
    blockUpdater: (blocks: ContentBlock[]) => ContentBlock[],
  ) => void
  markComplete: (metadata?: Partial<ChatMessage>) => void
  setError: (message: string) => void
  /** Clears the userError field (e.g., when a new message is sent successfully) */
  clearUserError: () => void
  addBlock: (block: ContentBlock) => void
}

/** Extended updater with batching control methods */
export type BatchedMessageUpdater = MessageUpdater & {
  /** Immediately flush all pending updates to state */
  flush: () => void
  /** Stop the flush interval and clean up. Called automatically by markComplete/setError */
  dispose: () => void
}

/** Default interval for batched updates in milliseconds */
export const DEFAULT_FLUSH_INTERVAL_MS = 100

const updateOwnedTranscript = (
  messages: ChatMessage[],
  aiMessageId: string,
  update: (messages: ChatMessage[]) => ChatMessage[],
): ChatMessage[] =>
  messages.some((message) => message.id === aiMessageId && message.variant === 'ai')
    ? update(messages)
    : messages

export const createMessageUpdater = (
  aiMessageId: string,
  setMessages: SetMessagesFn,
): MessageUpdater => {
  const updateAiMessage = (updater: (msg: ChatMessage) => ChatMessage) => {
    setMessages((prev) =>
      prev.map((msg) => (msg.id === aiMessageId ? updater(msg) : msg)),
    )
  }

  const updateAiMessageBlocks = (
    blockUpdater: (blocks: ContentBlock[]) => ContentBlock[],
  ) => {
    updateAiMessage((msg) => ({
      ...msg,
      blocks: blockUpdater(msg.blocks ?? []),
    }))
  }

  const addBlock = (block: ContentBlock) => {
    updateAiMessage((msg) => ({
      ...msg,
      blocks: [...(msg.blocks ?? []), block],
    }))
  }

  const markComplete = (metadata?: Partial<ChatMessage>) => {
    updateAiMessage((msg) => {
      const { metadata: messageMetadata, ...rest } = metadata ?? {}

      // Mark native reasoning blocks as complete by setting thinkingOpen = false
      // This ensures thinking blocks auto-collapse when the message finishes
      // Check for thinkingOpen !== false to handle both true (native) and undefined (legacy)
      const updatedBlocks = msg.blocks?.map((block) => {
        if (
          block.type === 'text' &&
          (block as TextContentBlock).textType === 'reasoning' &&
          (block as TextContentBlock).thinkingOpen !== false
        ) {
          return { ...block, thinkingOpen: false } as ContentBlock
        }
        return block
      })

      const nextMessage: ChatMessage = {
        ...msg,
        isComplete: true,
        ...(updatedBlocks && { blocks: updatedBlocks }),
        ...rest,
      }

      if (messageMetadata) {
        nextMessage.metadata = {
          ...(msg.metadata ?? {}),
          ...messageMetadata,
        }
      }

      return nextMessage
    })
  }

  const setError = (message: string) => {
    updateAiMessage((msg) => ({
      ...msg,
      userError: message,
      isComplete: true,
    }))
  }

  /**
   * Clears the userError field from the message.
   * Call this when starting a new successful interaction to dismiss any previous error banners.
   */
  const clearUserError = () => {
    updateAiMessage((msg) => {
      if (!msg.userError) return msg
      const { userError: _, ...rest } = msg
      return rest as ChatMessage
    })
  }

  return {
    updateTranscript: (update) => setMessages((messages) => updateOwnedTranscript(messages, aiMessageId, update)),
    updateAiMessage,
    updateAiMessageBlocks,
    markComplete,
    setError,
    clearUserError,
    addBlock,
  }
}

/** Batched updater that queues updates and flushes at a regular interval. */
export const createBatchedMessageUpdater = (
  aiMessageId: string,
  setMessages: SetMessagesFn,
  flushIntervalMs: number = DEFAULT_FLUSH_INTERVAL_MS,
): BatchedMessageUpdater => {
  // Keep transcript observations ordered with card creation in this same batch.
  // Group ordinary updates so text streams still scan the message list only once.
  const pendingUpdaters: Array<
    | { kind: 'message'; updates: Array<(msg: ChatMessage) => ChatMessage> }
    | { kind: 'transcript'; update: (messages: ChatMessage[]) => ChatMessage[] }
  > = []
  let intervalId: ReturnType<typeof setInterval> | null = null
  let isDisposed = false

  const flush = () => {
    if (pendingUpdaters.length === 0) return

    // Capture and clear the queue atomically
    const updaters = pendingUpdaters.splice(0, pendingUpdaters.length)

    setMessages((prev) => updaters.reduce((messages, entry) =>
      entry.kind === 'transcript'
        ? updateOwnedTranscript(messages, aiMessageId, entry.update)
        : messages.map((msg) => msg.id === aiMessageId
          ? entry.updates.reduce((message, apply) => apply(message), msg)
          : msg), prev))
  }

  const dispose = () => {
    if (isDisposed) return
    // Flush any pending updates before disposing to prevent data loss
    flush()
    isDisposed = true
    if (intervalId !== null) {
      clearInterval(intervalId)
      intervalId = null
    }
  }

  // Start the periodic flush interval
  intervalId = setInterval(flush, flushIntervalMs)

  const updateAiMessage = (updater: (msg: ChatMessage) => ChatMessage) => {
    if (isDisposed) {
      // If disposed, apply immediately as fallback
      setMessages((prev) =>
        prev.map((msg) => (msg.id === aiMessageId ? updater(msg) : msg)),
      )
      return
    }
    const last = pendingUpdaters.at(-1)
    if (last?.kind === 'message') last.updates.push(updater)
    else pendingUpdaters.push({ kind: 'message', updates: [updater] })
  }

  const updateTranscript: MessageUpdater['updateTranscript'] = (update) => {
    if (isDisposed) setMessages((messages) => updateOwnedTranscript(messages, aiMessageId, update))
    else pendingUpdaters.push({ kind: 'transcript', update })
  }

  const updateAiMessageBlocks = (
    blockUpdater: (blocks: ContentBlock[]) => ContentBlock[],
  ) => {
    updateAiMessage((msg) => ({
      ...msg,
      blocks: blockUpdater(msg.blocks ?? []),
    }))
  }

  const addBlock = (block: ContentBlock) => {
    updateAiMessage((msg) => ({
      ...msg,
      blocks: [...(msg.blocks ?? []), block],
    }))
  }

  const markComplete = (metadata?: Partial<ChatMessage>) => {
    // Flush any pending updates first
    flush()
    // Stop the interval
    dispose()

    // Apply completion immediately
    setMessages((prev) =>
      prev.map((msg) => {
        if (msg.id !== aiMessageId) return msg
        const { metadata: messageMetadata, ...rest } = metadata ?? {}

        // Mark native reasoning blocks as complete by setting thinkingOpen = false
        // This ensures thinking blocks auto-collapse when the message finishes
        // Check for thinkingOpen !== false to handle both true (native) and undefined (legacy)
        const updatedBlocks = msg.blocks?.map((block) => {
          if (
            block.type === 'text' &&
            (block as TextContentBlock).textType === 'reasoning' &&
            (block as TextContentBlock).thinkingOpen !== false
          ) {
            return { ...block, thinkingOpen: false } as ContentBlock
          }
          return block
        })

        const nextMessage: ChatMessage = {
          ...msg,
          isComplete: true,
          ...(updatedBlocks && { blocks: updatedBlocks }),
          ...rest,
        }
        if (messageMetadata) {
          nextMessage.metadata = {
            ...(msg.metadata ?? {}),
            ...messageMetadata,
          }
        }
        return nextMessage
      }),
    )
  }

  const setError = (message: string) => {
    // Flush any pending updates first so we don't lose streamed content
    flush()
    // Stop the interval
    dispose()

    // Apply error immediately while preserving existing content and blocks.
    // A message an abort listener already terminalized (markComplete) is
    // terminal: a late setError write that can follow the same run rejecting
    // must NOT land after that terminal write (single-final-writer
    // invariant; reliability finding
    // post-abort-error-write-lands-after-terminal-mark-complete).
    setMessages((prev) =>
      prev.map((msg) => {
        if (msg.id !== aiMessageId) return msg
        // Idempotent against an already-marked-complete message: skip the
        // write entirely instead of overwriting the terminal state.
        if (msg.isComplete) return msg
        return {
          ...msg,
          userError: message,
          isComplete: true,
        }
      }),
    )
  }

  /**
   * Clears the userError field from the message immediately (bypasses batch queue).
   * Call this when starting a new successful interaction to dismiss any previous error banners.
   */
  const clearUserError = () => {
    // Apply immediately (bypass batch queue) so error banners are dismissed instantly
    setMessages((prev) =>
      prev.map((msg) => {
        if (msg.id !== aiMessageId || !msg.userError) return msg
        const { userError: _, ...rest } = msg
        return rest as ChatMessage
      }),
    )
  }

  return {
    updateTranscript,
    updateAiMessage,
    updateAiMessageBlocks,
    markComplete,
    setError,
    clearUserError,
    addBlock,
    flush,
    dispose,
  }
}
