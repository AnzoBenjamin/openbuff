import { createHash } from 'node:crypto'

import type {
  ContextArchiveConversationSelector,
  ContextArchiveMessageProvenance,
} from '../types/context-archive'
import type { Message } from '../types/messages/codebuff-message'

const keyPrefix = 'ob-transcript:'
const namePrefix = '@openbuff/transcript:'
const messageKey = /^ob-transcript:(user|assistant):([a-f0-9]{64})$/

export const isReservedConversationArchiveKey = (id: string) =>
  id.startsWith(keyPrefix)
export const conversationArchiveKey = (
  selector: ContextArchiveConversationSelector,
) => `${keyPrefix}${selector.role}:${selector.messageId}`
export const conversationArchiveName = (
  role: ContextArchiveConversationSelector['role'],
) => `${namePrefix}${role}`

export function parseConversationArchiveKey(
  id: string,
  name?: string,
): ContextArchiveConversationSelector | undefined {
  const match = messageKey.exec(id)
  if (!match) return undefined
  const role = match[1] === 'user' ? 'user' : 'assistant'
  if (name !== undefined && name !== conversationArchiveName(role))
    return undefined
  return { role, messageId: match[2]! }
}

/** Exact visible text as stored; internal reasoning, tool inputs and attachments are not body text. */
export function archivedVisibleMessageText(message: Message): string {
  if (message.role !== 'user' && message.role !== 'assistant') return ''
  return message.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n')
}

export function identifyArchivedConversation(
  role: ContextArchiveConversationSelector['role'],
  sentAt: number | undefined,
  sha256: string,
  occurrence?: { runId: string; ordinal: number },
): ContextArchiveConversationSelector {
  return {
    role,
    messageId: createHash('sha256')
      .update(JSON.stringify(occurrence ? [role, sentAt ?? null, sha256, occurrence.runId, occurrence.ordinal] : [role, sentAt ?? null, sha256]))
      .digest('hex'),
  }
}

/** Validate membership before using the shared immutable-body storage namespace. */
export function contextArchiveLocator(
  message: Message | undefined,
  provenance: ContextArchiveMessageProvenance | undefined,
):
  | {
      id: string
      name: string
      message?: ContextArchiveConversationSelector
    }
  | undefined {
  if (!message || !provenance?.toolCallId) return undefined
  const id = provenance.toolCallId
  if (provenance.message) {
    const selector = parseConversationArchiveKey(id)
    if (
      !selector ||
      selector.role !== message.role ||
      !provenance.sourceRunId ||
      selector.role !== provenance.message.role ||
      selector.messageId !== provenance.message.messageId
    )
      return undefined
    return {
      id,
      name: conversationArchiveName(selector.role),
      message: selector,
    }
  }
  if (
    message.role === 'tool' &&
    message.toolCallId === id &&
    !isReservedConversationArchiveKey(id) &&
    !message.toolName.startsWith(namePrefix)
  ) {
    return { id, name: message.toolName }
  }
  return undefined
}
