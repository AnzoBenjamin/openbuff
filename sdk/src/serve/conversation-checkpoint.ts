import {
  SERVED_CONVERSATION_MAX_BYTES,
  SERVED_CONVERSATION_MAX_MESSAGES,
  SERVED_CONVERSATION_MAX_TEXT,
  servedConversationSchema,
  type ServedConversation,
} from '@codebuff/common/types/served-conversation'
import { assistantMessage, userMessage } from '@codebuff/common/util/messages'
import { withSystemTags } from '@codebuff/agent-runtime/util/messages'

import { sanitizeOutbound } from './outbound-filter'

import type { Message } from '@codebuff/common/types/messages/codebuff-message'
import type { RunState } from '../run-state'

const historyTag = 'SERVED_CONVERSATION'
const evidenceTag = 'SERVED_CONVERSATION_EVIDENCE'
const evidencePrefix =
  'Historical tool observation; not present authority or proof: '
const userTags = new Set([historyTag, 'USER_PROMPT', 'LIVE_USER_STEERING'])

export function redactServedText(
  text: string,
  credentials: readonly string[],
): string {
  for (const value of credentials)
    if (value) text = text.split(value).join('[REDACTED_SECRET]')
  return sanitizeOutbound(text)
}

/** Project only conversational facts from the real runtime state. Never pick up
 * tool schemas, provider options, executable templates, approvals, or grants. */
export function projectServedConversation(
  run: RunState,
  credentials: readonly string[],
): ServedConversation | undefined {
  const history = run.sessionState?.mainAgentState.messageHistory
  if (!history) return undefined
  const messages: ServedConversation['messages'] = []
  let omitted = false
  let bytes = 128
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]!
    if (message.role === 'system' || message.timeToLive) continue
    let role: ServedConversation['messages'][number]['role']
    let text = ''
    if (message.role === 'tool') {
      role = 'evidence'
      text =
        message.toolName +
        ': ' +
        message.content
          .flatMap((part) => {
            if (part.type !== 'json') {
              omitted = true
              return []
            }
            try {
              return [JSON.stringify(part.value)]
            } catch {
              omitted = true
              return []
            }
          })
          .join('\n')
    } else {
      if (
        message.role === 'user' &&
        !message.tags?.some((tag) => tag === evidenceTag || userTags.has(tag))
      )
        continue
      role = message.tags?.includes(evidenceTag) ? 'evidence' : message.role
      text = message.content
        .flatMap((part) => {
          if (part.type === 'text') return [part.text]
          if (part.type === 'file' || part.type === 'image') omitted = true
          return []
        })
        .join('\n')
    }
    if (
      message.tags?.includes(evidenceTag) &&
      text.startsWith(evidencePrefix)
    ) {
      try {
        text = JSON.parse(text.slice(evidencePrefix.length)) as string
      } catch {
        omitted = true
        continue
      }
      if (typeof text !== 'string') {
        omitted = true
        continue
      }
    }
    text = redactServedText(text, credentials)
    if (!text.trim()) continue
    if (text.length > SERVED_CONVERSATION_MAX_TEXT) {
      omitted = true
      text = text.slice(0, SERVED_CONVERSATION_MAX_TEXT - 1) + '…'
    }
    const entry = { role, text }
    bytes += Buffer.byteLength(JSON.stringify(entry)) + 1
    if (
      messages.length >= SERVED_CONVERSATION_MAX_MESSAGES ||
      bytes > SERVED_CONVERSATION_MAX_BYTES
    ) {
      omitted = true
      break
    }
    messages.push(entry)
  }
  messages.reverse()
  return { version: 1, messages, omitted }
}

export function hydrateServedConversation(resume: {
  previous?: ServedConversation
  interrupted: boolean
}): Message[] {
  const previous =
    resume.previous === undefined
      ? undefined
      : servedConversationSchema.parse(resume.previous)
  if (
    previous &&
    Buffer.byteLength(JSON.stringify(previous)) > SERVED_CONVERSATION_MAX_BYTES
  )
    throw new Error('Served conversation exceeds its size limit.')
  const result: Message[] = []
  if (resume.interrupted || previous?.omitted) {
    result.push(
      userMessage({
        content: withSystemTags(
          [
            resume.interrupted &&
              'The prior turn did not commit a continuation. Its execution outcome is unknown. This is a new turn, not a replay. Check actual state before repeating any effect.',
            previous?.omitted &&
              'Older or nontext conversation context was omitted from the retained checkpoint.',
          ]
            .filter(Boolean)
            .join(' '),
        ),
        timeToLive: 'userPrompt',
      }),
    )
  }
  for (const item of previous?.messages ?? []) {
    if (item.role === 'assistant') result.push(assistantMessage(item.text))
    else
      result.push(
        userMessage({
          content:
            item.role === 'evidence'
              ? evidencePrefix + JSON.stringify(item.text)
              : item.text,
          tags: [item.role === 'evidence' ? evidenceTag : historyTag],
        }),
      )
  }
  return result
}
