import { pluralize } from '@codebuff/common/util/string'
import { useMemo } from 'react'

import { formatQueuedPreview } from '../utils/helpers'
import { hasWorkspaceReview } from '../workspace/workspace-review-queue'

import type { QueuedMessage } from './use-message-queue'

interface UseQueueUiParams {
  queuePaused: boolean
  queuedMessages: QueuedMessage[]
  queueRemovalCount: number
  separatorWidth: number
  terminalWidth: number
}

export const useQueueUi = ({
  queuePaused,
  queuedMessages,
  queueRemovalCount,
  separatorWidth,
  terminalWidth,
}: UseQueueUiParams) => {
  const queuedCount = queuedMessages.length
  const reviewPaused = queuePaused && queuedMessages.some(hasWorkspaceReview)
  const shouldShowQueuePreview = queuedCount > 0 && !queuePaused

  const queuePreviewTitle = useMemo(() => {
    if (!shouldShowQueuePreview) return undefined
    const previewWidth = Math.max(30, separatorWidth - 20)
    return formatQueuedPreview(queuedMessages, previewWidth)
  }, [shouldShowQueuePreview, queuedMessages, separatorWidth])

  const pausedQueueText = useMemo(() => {
    if (queuedCount === 0 && queueRemovalCount > 0) {
      return `${pluralize(queueRemovalCount, 'prompt')} removed · Ctrl+P → Work queue → U to undo`
    }
    if (!queuePaused || queuedCount === 0) return undefined
    if (reviewPaused) return `${queuedCount} queued · Paused · Work queue → P Resume`
    return `${queuedCount} queued · Paused · next input sends first`
  }, [queuePaused, queuedCount, queueRemovalCount, reviewPaused])

  const inputPlaceholder = useMemo(() => {
    const base =
      terminalWidth < 65
        ? 'Enter a coding task'
        : 'Enter a coding task or / for commands'

    if (reviewPaused) return 'Ctrl+P → Work queue to inspect or Resume'
    if (queuePaused && queuedCount > 0) {
      return 'Ctrl-C clears queue · Ctrl+P → Work queue to undo'
    }

    return base
  }, [queuePaused, queuedCount, terminalWidth, reviewPaused])

  return {
    queuedCount,
    shouldShowQueuePreview,
    queuePreviewTitle,
    pausedQueueText,
    inputPlaceholder,
  }
}
