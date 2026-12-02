import type { PendingAttachment } from '../store'
import type { AgentMode } from '../../utils/constants'
import type { ChatMessage } from '../chat'

export type PostUserMessageFn = (prev: ChatMessage[]) => ChatMessage[]

export type PromptAdmissionResult =
  | { status: 'accepted'; disposition: 'queued' }
  | {
      status: 'accepted'
      disposition: 'started'
      /** Execution settles independently after started admission. */
      completion: Promise<void>
    }
  | { status: 'rejected'; reason: string; retryable: boolean }
  | { status: 'not-started'; reason: string }

export type QueuedPromptAdmission = {
  isPending: () => boolean
  /** Authorize and dequeue only the admitted revision at transcript commit. */
  tryCommit: () => boolean
}

export type SendMessageFn = (params: {
  content: string
  agentMode: AgentMode
  postUserMessage?: PostUserMessageFn
  attachments?: PendingAttachment[]
  /** Explicit /resume-plan link metadata; never inferred from the prompt. */
  compactionPlanSession?: string
  /** Host-admitted /review intent; survives queuing and queue edits. */
  reviewOnly?: true
  /** An accepted assignment; this text is only the local display label. */
  coordinationTaskId?: string
  /** Compatibility projection fired exactly once for an accepted admission. */
  onAccepted?: () => void
}, queuedAdmission?: QueuedPromptAdmission) => Promise<PromptAdmissionResult>
