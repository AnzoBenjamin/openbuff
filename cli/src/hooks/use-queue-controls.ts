import { useCallback } from 'react'

import type { QueuedMessage } from './use-message-queue'

interface UseQueueControlsParams {
  queuePaused: boolean
  queuedCount: number
  hasQueuedReview?: () => boolean
  clearQueue: () => QueuedMessage[]
  resumeQueue: () => void
  inputHasText: boolean
  baseHandleCtrlC: () => true
}

type QueueCtrlCHandlerOptions = UseQueueControlsParams

export const createQueueCtrlCHandler =
  ({
    queuePaused,
    queuedCount,
    hasQueuedReview,
    clearQueue,
    resumeQueue,
    inputHasText,
    baseHandleCtrlC,
  }: QueueCtrlCHandlerOptions) =>
  () => {
    if (queuePaused && queuedCount > 0 && !inputHasText && !hasQueuedReview?.()) {
      clearQueue()
      resumeQueue()
      return true
    }
    return baseHandleCtrlC()
  }

export const useQueueControls = ({
  queuePaused,
  queuedCount,
  hasQueuedReview,
  clearQueue,
  resumeQueue,
  inputHasText,
  baseHandleCtrlC,
}: UseQueueControlsParams) => {
  const handleCtrlC = useCallback(
    createQueueCtrlCHandler({
      queuePaused,
      queuedCount,
      hasQueuedReview,
      clearQueue,
      resumeQueue,
      inputHasText,
      baseHandleCtrlC,
    }),
    [
      baseHandleCtrlC,
      hasQueuedReview,
      clearQueue,
      inputHasText,
      queuePaused,
      queuedCount,
      resumeQueue,
    ],
  )

  return { handleCtrlC }
}
