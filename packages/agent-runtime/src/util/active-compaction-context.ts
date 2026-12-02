import {
  archivedVisibleMessageText,
  conversationArchiveKey,
  identifyArchivedConversation,
} from '@codebuff/common/util/context-archive-message'
import { createContextArchiveBody } from '@codebuff/common/util/context-archive-body'
import { userMessage } from '@codebuff/common/util/messages'
import { redactSecretValues } from '@codebuff/common/util/redact-secrets'

import {
  selectArchiveOriginal,
  type ArchiveState,
} from './context-archive-bodies'
import { countTokensJson } from './token-counter'

import type {
  Message,
  UserMessage,
} from '@codebuff/common/types/messages/codebuff-message'

export const ACTIVE_REQUEST_REFERENCE = 'ACTIVE_REQUEST_REFERENCE'

export function findActiveRequest(
  messages: Message[],
): UserMessage | undefined {
  let continuation: UserMessage | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'user' || !message.tags?.includes('USER_PROMPT'))
      continue
    const text = archivedVisibleMessageText(message)
      .trim()
      .replace(/^<user_message>\s*/, '')
      .replace(/\s*<\/user_message>$/, '')
      .trim()
    if (/^\/compact(?:\s|$)|^compact$/i.test(text)) continue
    if (
      /^(?:continue|resume|proceed|go on|keep going|next)(?:[.! ]*)$/i.test(
        text,
      )
    ) {
      continuation ??= message
      continue
    }
    return message
  }
  return continuation
}

/** Exact request when affordable; otherwise keep directive lines and a scoped, hash-checked locator. */
export function protectActiveRequest(
  message: UserMessage | undefined,
  archive: ArchiveState,
  targetTokens: number,
): UserMessage | undefined {
  if (!message || message.tags?.includes(ACTIVE_REQUEST_REFERENCE))
    return message
  if (countTokensJson(message) <= Math.max(160, Math.floor(targetTokens * 0.6)))
    return { ...message, keepDuringTruncation: true }
  const text = redactSecretValues(archivedVisibleMessageText(message))
  const body = createContextArchiveBody(text)
  const selector = identifyArchivedConversation(
    'user',
    message.sentAt,
    body.sha256,
  )
  const key = conversationArchiveKey(selector)
  const original = selectArchiveOriginal(archive.compactionArchive ?? [], key, {
    bodies: archive.contextArchiveBodies,
  })
  const sourceRunId =
    original && 'body' in original
      ? (original.provenance.sourceRunId ?? original.snapshot.runId)
      : undefined
  // Archive refusal/expiry must not destroy the only copy of the request.
  if (!sourceRunId) return { ...message, keepDuringTruncation: true }

  const limit = Math.max(100, Math.min(1_600, Math.floor(targetTokens * 0.48)))
  const directives: string[] = []
  let used = 0
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line
      .trim()
      .replace(/^<user_message>\s*/, '')
      .replace(/<\/user_message>$/, '')
    if (
      trimmed.length > 460 ||
      !/\b(?:must|never|do not|don't|required?|requirements?|only if|shall|prohibited|without)\b/i.test(
        trimmed,
      )
    )
      continue
    if (used + trimmed.length > limit || directives.length >= 12) continue
    directives.push(trimmed)
    used += trimmed.length
  }
  const reference = {
    message: selector,
    sourceRunId,
    expectedSha256: body.sha256,
  }
  const content = [
    'The current user request is too large to keep verbatim in this compacted context.',
    'Selected constraints below are verbatim excerpts, not a complete task. Before editing or finalizing, use recall_context with this exact selector to check missing requirements. If unavailable, ask the user rather than guessing.',
    'Use page.nextOffset with the same expectedSha256 when you need more of the text. Attachments are not included in the original-text archive.',
    `recall_context: ${JSON.stringify(reference)}`,
    ...directives,
  ].join('\n')
  return userMessage({
    content,
    tags: ['USER_PROMPT', ACTIVE_REQUEST_REFERENCE],
    keepDuringTruncation: true,
  })
}

export function restoreProtectedRequest(
  messages: Message[],
  active: UserMessage | undefined,
  source?: UserMessage,
): Message[] {
  if (!active) return messages
  const activeText = archivedVisibleMessageText(active)
  const index = messages.findLastIndex(
    (message) =>
      message.role === 'user' &&
      message.tags?.includes('USER_PROMPT') &&
      (archivedVisibleMessageText(message) === activeText ||
        (source?.sentAt !== undefined && message.sentAt === source.sentAt) ||
        (source !== undefined &&
          archivedVisibleMessageText(message) ===
            archivedVisibleMessageText(source))),
  )
  if (index < 0) return [...messages, active]
  if (messages[index] === active) return messages
  return messages.map((message, i) => (i === index ? active : message))
}
