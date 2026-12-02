import {
  convertToModelMessages as convertUiToModelMessages,
  modelMessageSchema,
} from 'ai'
import { has, isEqual } from 'lodash'

import {
  isMcpToolResultEnvelope,
  projectMcpToolResultForProvider,
} from '../mcp/result'

import type { Logger } from '../types/contracts/logger'
import type { JSONValue } from '../types/json'
import type {
  AssistantMessage,
  AuxiliaryMessageData,
  Message,
  SystemMessage,
  ToolMessage,
  UserMessage,
} from '../types/messages/codebuff-message'
import type { ToolResultOutput } from '../types/messages/content-part'
import type { ProviderMetadata } from '../types/messages/provider-metadata'
import type {
  AssistantModelMessage,
  ModelMessage,
  SystemModelMessage,
  ToolModelMessage,
  UIMessage,
  UserModelMessage,
} from 'ai'

export function toContentString(msg: ModelMessage): string {
  const { content } = msg
  if (typeof content === 'string') return content
  return content
    .map((item) =>
      item && 'text' in item && typeof item.text === 'string' ? item.text : '',
    )
    .join('\n')
}

export function withCacheControl<
  T extends { providerOptions?: ProviderMetadata },
>(obj: T): T {
  const wrapper = structuredClone(obj)
  if (!wrapper.providerOptions) {
    wrapper.providerOptions = {}
  }

  /* 'codebuff' provider name is not compatible with providerMetadata for
   * messages, so we need to use 'openaiCompatible' instead.
   * https://github.com/vercel/ai/blob/8e4fdac31b4f8c6a8d07a606a8833e74adf99470/packages/openai-compatible/src/chat/convert-to-openai-compatible-chat-messages.ts#L9
   */
  for (const provider of [
    'anthropic',
    'openrouter',
    'openaiCompatible',
  ] as const) {
    if (!wrapper.providerOptions[provider]) {
      wrapper.providerOptions[provider] = {}
    }
    const options = wrapper.providerOptions[provider]
    if (!(provider === 'anthropic' && options.cacheControl !== undefined)) {
      options.cache_control ??= { type: 'ephemeral' }
    }
  }

  return wrapper
}

export function withoutCacheControl<
  T extends { providerOptions?: ProviderMetadata },
>(obj: T): T {
  const wrapper = structuredClone(obj)

  for (const provider of [
    'anthropic',
    'openrouter',
    'openaiCompatible',
  ] as const) {
    if (has(wrapper.providerOptions?.[provider]?.cache_control, 'type')) {
      delete wrapper.providerOptions?.[provider]?.cache_control?.type
    }
    if (
      Object.keys(wrapper.providerOptions?.[provider]?.cache_control ?? {})
        .length === 0
    ) {
      delete wrapper.providerOptions?.[provider]?.cache_control
    }
    if (Object.keys(wrapper.providerOptions?.[provider] ?? {}).length === 0) {
      delete wrapper.providerOptions?.[provider]
    }
  }

  if (Object.keys(wrapper.providerOptions ?? {}).length === 0) {
    delete wrapper.providerOptions
  }

  return wrapper
}

type NonStringContent<T extends { content: any }> = Omit<T, 'content'> & {
  content: Exclude<T['content'], string>
}
type ModelMessageWithAuxiliaryData = (
  | SystemModelMessage
  | NonStringContent<UserModelMessage>
  | NonStringContent<AssistantModelMessage>
  | ToolModelMessage
) &
  AuxiliaryMessageData

function assistantToCodebuffMessage(
  message: Omit<AssistantMessage, 'content'> & {
    content: Exclude<AssistantMessage['content'], string>[number]
  },
): AssistantMessage {
  // if (message.content.type === 'tool-call') {
  //   return structuredClone({
  //     ...message,
  //     content: [
  //       {
  //         type: 'text',
  //         text: getToolCallString(
  //           message.content.toolName,
  //           message.content.input,
  //           false,
  //         ),
  //       },
  //     ],
  //   })
  // }
  return structuredClone({ ...message, content: [message.content] })
}

function convertToolResultMessage(
  message: ToolMessage,
): ModelMessageWithAuxiliaryData[] {
  const content = message.content.flatMap((part) =>
    part.type === 'json' && isMcpToolResultEnvelope(part.value)
      ? projectMcpToolResultForProvider(part.value)
      : [part],
  )
  const hasMcpResult = message.content.some(
    (part) => part.type === 'json' && isMcpToolResultEnvelope(part.value),
  )
  // Historical result parts carry message metadata. Do not also attach the
  // original byte-bearing MCP envelope as auxiliary `content` on each part.
  const { content: _originalContent, ...metadata } = message
  const resultMetadata = hasMcpResult ? metadata : message
  if (content.length === 0) {
    return [
      structuredClone<ToolModelMessage>({
        ...message,
        role: 'tool',
        content: [
          {
            ...message,
            output: { type: 'json', value: '' },
            type: 'tool-result',
          },
        ],
      }),
    ]
  }
  return content.map((c) => {
    if (c.type === 'json') {
      return structuredClone<ToolModelMessage>({
        ...message,
        role: 'tool',
        content: [
          {
            ...resultMetadata,
            output: {
              ...c,
              value: sanitizeJsonToolResultValue(c.value),
            },
            type: 'tool-result',
          },
        ],
      })
    }
    if (c.type === 'media') {
      return structuredClone<UserMessage>({
        ...message,
        role: 'user',
        content: [{ type: 'file', data: c.data, mediaType: c.mediaType }],
      })
    }
    c satisfies never
    throw new Error(
      `Invalid tool output type: ${(c as { type: unknown }).type}`,
    )
  })
}

function isUiMessageLike(
  message: unknown,
): message is UIMessage & AuxiliaryMessageData {
  if (!message || typeof message !== 'object') return false

  const candidate = message as { role?: unknown; parts?: unknown }
  return (
    (candidate.role === 'system' ||
      candidate.role === 'user' ||
      candidate.role === 'assistant') &&
    Array.isArray(candidate.parts)
  )
}

function convertUiMessage(
  message: UIMessage & AuxiliaryMessageData,
): ModelMessageWithAuxiliaryData[] {
  const converted = convertUiToModelMessages([message])
  return converted.map((convertedMessage) => ({
    ...convertedMessage,
    ...(message.providerOptions !== undefined && {
      providerOptions: message.providerOptions,
    }),
    ...(message.tags !== undefined && { tags: message.tags }),
    ...(message.sentAt !== undefined && { sentAt: message.sentAt }),
    ...(message.timeToLive !== undefined && { timeToLive: message.timeToLive }),
    ...(message.keepDuringTruncation !== undefined && {
      keepDuringTruncation: message.keepDuringTruncation,
    }),
    ...(message.keepLastTags !== undefined && {
      keepLastTags: message.keepLastTags,
    }),
  })) as ModelMessageWithAuxiliaryData[]
}

function convertToolMessage(message: Message): ModelMessageWithAuxiliaryData[] {
  if (isUiMessageLike(message)) {
    return convertUiMessage(message)
  }

  if (message.role === 'system') {
    return [
      {
        ...message,
        content: message.content.map(({ text }) => text).join('\n\n'),
      },
    ]
  }
  if (message.role === 'user') {
    return [structuredClone(message)]
  }
  if (message.role === 'assistant') {
    if (typeof message.content === 'string') {
      return [
        structuredClone({
          ...message,
          content: [{ type: 'text' as const, text: message.content }],
        }),
      ]
    }
    return message.content.map((c) => {
      return assistantToCodebuffMessage({
        ...message,
        content: c,
      })
    })
  }
  if (message.role === 'tool') {
    return convertToolResultMessage(message)
  }
  message satisfies never
  throw new Error(
    `Invalid message role: ${(message as { role: unknown }).role}`,
  )
}

function convertToolMessages(
  messages: Message[],
): ModelMessageWithAuxiliaryData[] {
  const withoutToolMessages: ModelMessageWithAuxiliaryData[] = []
  for (const message of messages) {
    withoutToolMessages.push(...convertToolMessage(message))
  }
  return withoutToolMessages
}

function getAssistantToolCallIds(
  message: ModelMessageWithAuxiliaryData,
): string[] {
  if (message.role !== 'assistant') {
    return []
  }

  return message.content
    .filter((part) => part.type === 'tool-call')
    .map((part) => part.toolCallId)
}

function getToolResultPartId(
  part: ToolModelMessage['content'][number],
): string | null {
  return part.type === 'tool-result' && typeof part.toolCallId === 'string'
    ? part.toolCallId
    : null
}

function filterOrphanModelToolMessages(
  messages: ModelMessageWithAuxiliaryData[],
  logger?: Logger,
): ModelMessageWithAuxiliaryData[] {
  const pendingToolCallIds = new Set<string>()
  const droppedToolResultIds: string[] = []
  const filteredMessages: ModelMessageWithAuxiliaryData[] = []
  let hasStartedToolResponses = false

  for (const message of messages) {
    if (message.role === 'assistant') {
      if (hasStartedToolResponses) {
        pendingToolCallIds.clear()
        hasStartedToolResponses = false
      }
      for (const toolCallId of getAssistantToolCallIds(message)) {
        pendingToolCallIds.add(toolCallId)
      }
      filteredMessages.push(message)
      continue
    }

    if (message.role === 'tool') {
      const validToolResults: ToolModelMessage['content'] = []

      for (const part of message.content) {
        const toolCallId = getToolResultPartId(part)
        if (toolCallId && pendingToolCallIds.has(toolCallId)) {
          validToolResults.push(part)
        } else {
          droppedToolResultIds.push(toolCallId ?? '<missing>')
        }
      }

      if (validToolResults.length > 0) {
        hasStartedToolResponses = true
        filteredMessages.push(
          validToolResults.length === message.content.length
            ? message
            : { ...message, content: validToolResults },
        )
      }
      continue
    }

    pendingToolCallIds.clear()
    hasStartedToolResponses = false
    filteredMessages.push(message)
  }

  if (droppedToolResultIds.length > 0) {
    logger?.debug(
      {
        droppedToolResultCount: droppedToolResultIds.length,
        droppedToolResultIds,
      },
      'Dropped orphan tool-result messages before model request.',
    )
  }

  return filteredMessages
}

/**
 * Fail-closed tool-call pairing invariant.
 *
 * OpenAI-compatible providers (and the ChatGPT/OAuth backend) validate that
 * "An assistant message with 'tool_calls' must be followed by tool messages
 * responding to each 'tool_call_id'." Openbuff's agent loop rewrites message
 * history (context trimming/compaction in the agent runtime, subagent history
 * transfer) and can leave an assistant `tool-call` part without its matching
 * `tool` result. `convertCbToModelMessages` is the single last stop before
 * every provider request, so the repair lives here.
 *
 * We strip only the unanswered `tool-call` *content parts* -- never the whole
 * assistant message -- because dropping the message would also discard sibling
 * text/reasoning parts and could orphan a tool result that IS paired with
 * another call in the same message. An assistant message that becomes empty
 * after stripping is dropped entirely, since `content: []` is invalid.
 * Orphan tool *results* (a tool message with no matching call) are handled
 * separately by `filterOrphanModelToolMessages`.
 */
function stripUnansweredToolCalls(
  messages: ModelMessageWithAuxiliaryData[],
  logger?: Logger,
): ModelMessageWithAuxiliaryData[] {
  const answeredToolCallIds = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'tool') continue
    for (const part of message.content) {
      const toolCallId = getToolResultPartId(part)
      if (toolCallId) {
        answeredToolCallIds.add(toolCallId)
      }
    }
  }

  const strippedToolCallIds: string[] = []
  const repairedMessages: ModelMessageWithAuxiliaryData[] = []
  for (const message of messages) {
    if (message.role !== 'assistant') {
      repairedMessages.push(message)
      continue
    }

    const keptContent = message.content.filter((part) => {
      if (part.type !== 'tool-call') return true
      if (answeredToolCallIds.has(part.toolCallId)) return true
      strippedToolCallIds.push(part.toolCallId)
      return false
    })

    if (keptContent.length === 0) {
      continue
    }
    if (keptContent.length === message.content.length) {
      repairedMessages.push(message)
      continue
    }
    repairedMessages.push({ ...message, content: keptContent })
  }

  if (strippedToolCallIds.length > 0) {
    logger?.warn(
      {
        strippedToolCallIds: [...new Set(strippedToolCallIds)],
        strippedCount: strippedToolCallIds.length,
      },
      'Stripped unanswered assistant tool calls before model request.',
    )
  }

  return repairedMessages
}

/**
 * M2 telemetry: per-anchor cache-control attribution. Each entry records
 * which aggregated message index received a cache-control breakpoint, a short
 * content hash for churn detection, and a human-readable reason. This lets
 * developers diff cache-debug snapshots across requests to see whether anchors
 * are staying stable (cache hits) or moving every turn (cache churn).
 */
export type CacheAnchorInfo = {
  type: 'system' | 'stable-history' | 'tail'
  index: number
  contentHash: string
  reason: string
}

/** Quick djb2 hash for content fingerprinting (not cryptographic). */
function quickHash(s: string): string {
  let hash = 5381
  for (let i = 0; i < s.length; i++) {
    hash = ((hash << 5) + hash + s.charCodeAt(i)) | 0
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function messageContentHash(message: ModelMessageWithAuxiliaryData): string {
  const { content } = message
  if (typeof content === 'string') return quickHash(content)
  return quickHash(
    content
      .map((p) => ('text' in p && typeof p.text === 'string' ? p.text : p.type))
      .join('\n'),
  )
}

/**
 * Place one system fallback and one rolling transcript checkpoint, after
 * normalizing tool exchanges and before the first short-lived input block.
 * USER_PROMPT is durable, including the very first user prompt in a session.
 */
function findCacheAnchorIndices(
  aggregated: ModelMessageWithAuxiliaryData[],
  textOnly = false,
): Array<Omit<CacheAnchorInfo, 'contentHash'> & { partIndex?: number }> {
  const anchors: Array<Omit<CacheAnchorInfo, 'contentHash'> & { partIndex?: number }> = []
  let historyStart = 0
  while (aggregated[historyStart]?.role === 'system') historyStart++
  if (historyStart > 0) {
    anchors.push({
      type: 'system',
      index: historyStart - 1,
      reason: 'last system block (stable tools and system policy)',
    })
  }

  const unstable = aggregated.findIndex((message, index) => index >= historyStart && (
    message.timeToLive !== undefined || message.tags?.includes('STEP_PROMPT')
  ))
  const end = unstable === -1 ? aggregated.length : unstable
  for (let index = end - 1; index >= historyStart; index--) {
    const { content } = aggregated[index]
    if (typeof content === 'string') continue
    const partIndex = content.findLastIndex((part) => {
      if (part.type === 'text') return part.text.trim().length > 0
      // OpenRouter Claude supports explicit breakpoints on text parts, not on
      // the OpenAI tool envelope. Native Messages has real tool-result blocks.
      return !textOnly && (part.type === 'tool-result' || part.type === 'tool-call' || part.type === 'image' || part.type === 'file')
    })
    if (partIndex === -1) continue
    anchors.push({
      type: unstable === -1 && index === aggregated.length - 1 ? 'tail' : 'stable-history',
      index,
      partIndex,
      reason: unstable === -1 ? 'last cacheable durable history block' : 'last cacheable history block before temporary context',
    })
    break
  }
  return anchors
}

function applyCacheControlAtAnchor(
  aggregated: ModelMessageWithAuxiliaryData[],
  index: number,
  partIndex: number | undefined,
): void {
  const message = aggregated[index]
  const contentBlock = message.content
  if (typeof contentBlock === 'string') {
    aggregated[index] = withCacheControl(message)
  } else if (partIndex !== undefined && contentBlock[partIndex]) {
    message.content = [
      ...contentBlock.slice(0, partIndex),
      withCacheControl(contentBlock[partIndex]),
      ...contentBlock.slice(partIndex + 1),
    ] as typeof contentBlock
  }
}

/**
 * Aggregate messages into the form used for model requests (consecutive
 * same-role messages merged, orphan tool results filtered). Extracted so
 * telemetry (`getCacheAnchorSummary`) can compute anchor positions without
 * running the full cache-control + schema-validation pipeline.
 */
function aggregateMessages(
  messages: Message[],
  logger?: Logger,
): ModelMessageWithAuxiliaryData[] {
  const toolMessagesConverted: ModelMessageWithAuxiliaryData[] =
    filterOrphanModelToolMessages(convertToolMessages(messages), logger)

  const aggregated: ModelMessageWithAuxiliaryData[] = []
  for (const message of toolMessagesConverted) {
    if (aggregated.length === 0) {
      aggregated.push(message)
      continue
    }

    const lastMessage = aggregated[aggregated.length - 1]
    if (
      lastMessage.timeToLive !== message.timeToLive ||
      !isEqual(lastMessage.providerOptions, message.providerOptions) ||
      !isEqual(lastMessage.tags, message.tags)
    ) {
      aggregated.push(message)
      continue
    }
    if (lastMessage.role === 'system' && message.role === 'system') {
      lastMessage.content += '\n\n' + message.content
      continue
    }
    if (lastMessage.role === 'user' && message.role === 'user') {
      lastMessage.content.push(...message.content)
      continue
    }
    if (lastMessage.role === 'assistant' && message.role === 'assistant') {
      lastMessage.content.push(...message.content)
      continue
    }

    aggregated.push(message)
  }
  return aggregated
}

/**
 * M2 telemetry: compute cache-anchor metadata for a set of messages without
 * modifying them. Runs the same aggregation + tool-call repair as
 * `convertCbToModelMessages` (minus cache-control application and schema
 * validation), so the reported indices and content hashes point at the exact
 * messages the request pipeline anchors on. Crash-safe — returns [] on any
 * conversion error so telemetry never disrupts the request flow. Used by
 * cache-debug snapshots so developers can observe which message indices
 * receive cache control and whether they stay stable across requests.
 */
export function getCacheAnchorSummary(messages: Message[]): CacheAnchorInfo[] {
  try {
    // Strip unanswered tool calls exactly like the request pipeline does:
    // dropping a now-empty assistant message shifts every later index, so
    // reporting pre-strip indices (or hashes) would make churn diffs point at
    // messages that never receive cache control. The logger is intentionally
    // omitted — anchor positions do not depend on it, and telemetry stays
    // side-effect free.
    const aggregated = stripUnansweredToolCalls(aggregateMessages(messages))
    const anchors = findCacheAnchorIndices(aggregated)
    return anchors.map(({ partIndex: _partIndex, ...anchor }) => ({
      ...anchor,
      contentHash: messageContentHash(aggregated[anchor.index]),
    }))
  } catch {
    return []
  }
}

function validateModelMessages(
  messages: ModelMessageWithAuxiliaryData[],
  logger?: Logger,
): void {
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    const result = modelMessageSchema.safeParse(message)
    if (!result.success) {
      if (logger) {
        logger.error(
          { message, aggregated: messages, error: result.error },
          `convertCbToModelMessages: Message at index ${i} failed schema validation.`,
        )
      }
      throw new Error(
        `convertCbToModelMessages: Message at index ${i} failed schema validation.\n` +
          `Role: ${message.role}\n` +
          `Message:\n${result.error.message}`,
      )
    }
  }
}

export function convertCbToModelMessages({
  messages,
  includeCacheControl = true,
  cacheControlTextOnly = false,
  logger,
}: {
  messages: Message[]
  includeCacheControl?: boolean
  cacheControlTextOnly?: boolean
  logger?: Logger
}): ModelMessage[] {
  // Repair the assistant tool-call / tool-result pairing before anchors are
  // computed so cache-control positions reflect the final array.
  const aggregated = stripUnansweredToolCalls(
    aggregateMessages(messages, logger),
    logger,
  )

  if (includeCacheControl) {
    for (const { index, partIndex } of findCacheAnchorIndices(aggregated, cacheControlTextOnly)) {
      applyCacheControlAtAnchor(aggregated, index, partIndex)
    }
  }

  validateModelMessages(aggregated, logger)
  return aggregated
}

// type NoContent<T> = T & { content?: never }
export type SystemContent =
  | string
  | SystemMessage['content'][number]
  | SystemMessage['content']
export function systemContent(
  content: SystemContent,
): SystemMessage['content'] {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }]
  }
  if (Array.isArray(content)) {
    return content
  }
  return [content]
}

export function systemMessage(
  params:
    | SystemContent
    | ({
        content: SystemContent
      } & Omit<SystemMessage, 'role' | 'content'>),
): SystemMessage {
  if (typeof params === 'object' && 'content' in params) {
    return {
      ...params,
      role: 'system',
      content: systemContent(params.content),
    }
  }
  return {
    role: 'system',
    content: systemContent(params),
  }
}

export type UserContent =
  | string
  | UserMessage['content'][number]
  | UserMessage['content']
export function userContent(content: UserContent): UserMessage['content'] {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }]
  }
  if (Array.isArray(content)) {
    return content
  }
  return [content]
}

export function userMessage(
  params:
    | UserContent
    | ({
        content: UserContent
      } & Omit<UserMessage, 'role' | 'content'>),
): UserMessage {
  if (typeof params === 'object' && 'content' in params) {
    return {
      ...params,
      role: 'user',
      content: userContent(params.content),
      sentAt: Date.now(),
    }
  }
  return {
    role: 'user',
    content: userContent(params),
    sentAt: Date.now(),
  }
}

export type AssistantContent =
  | string
  | AssistantMessage['content'][number]
  | AssistantMessage['content']
export function assistantContent(
  content: AssistantContent,
): AssistantMessage['content'] {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }]
  }
  if (Array.isArray(content)) {
    return content
  }
  return [content]
}

export function assistantMessage(
  params:
    | AssistantContent
    | ({
        content: AssistantContent
      } & Omit<AssistantMessage, 'role' | 'content'>),
): AssistantMessage {
  if (typeof params === 'object' && 'content' in params) {
    return {
      ...params,
      role: 'assistant',
      content: assistantContent(params.content),
      sentAt: Date.now(),
    }
  }
  return {
    role: 'assistant',
    content: assistantContent(params),
    sentAt: Date.now(),
  }
}

function sanitizeJsonToolResultValue(
  value: unknown,
  seen = new WeakSet<object>(),
): JSONValue {
  if (value === null) return null

  if (typeof value === 'string' || typeof value === 'boolean') {
    return value
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }

  if (typeof value === 'bigint') {
    return value.toString()
  }

  if (
    value === undefined ||
    typeof value === 'function' ||
    typeof value === 'symbol'
  ) {
    return null
  }

  if (typeof value !== 'object') {
    return String(value)
  }

  if (seen.has(value)) {
    return '[Circular]'
  }
  seen.add(value)

  const toJson = (value as { toJSON?: unknown }).toJSON
  if (typeof toJson === 'function') {
    const jsonValue = toJson.call(value)
    if (jsonValue !== value) {
      const sanitized = sanitizeJsonToolResultValue(jsonValue, seen)
      seen.delete(value)
      return sanitized
    }
  }

  if (Array.isArray(value)) {
    const result = value.map((item) => sanitizeJsonToolResultValue(item, seen))
    seen.delete(value)
    return result
  }

  const result: Record<string, JSONValue> = {}
  for (const [key, child] of Object.entries(value)) {
    if (
      child === undefined ||
      typeof child === 'function' ||
      typeof child === 'symbol'
    ) {
      continue
    }
    Object.defineProperty(result, key, {
      value: sanitizeJsonToolResultValue(child, seen),
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  seen.delete(value)
  return result
}

export function jsonToolResult<T extends JSONValue>(
  value: T,
): [
  Extract<ToolResultOutput, { type: 'json' }> & {
    value: T
  },
] {
  // The ai SDK's `modelMessageSchema` accepts bare-array tool-result values,
  // so we sanitize directly without any top-level envelope. Recursion through
  // `sanitizeJsonToolResultValue` preserves nested arrays and drops
  // non-JSON-safe values (undefined, functions, symbols, non-finite numbers).
  return [
    {
      type: 'json',
      value: sanitizeJsonToolResultValue(value) as T,
    },
  ]
}

export function mediaToolResult(params: {
  data: string
  mediaType: string
}): [Extract<ToolResultOutput, { type: 'media' }>] {
  const { data, mediaType } = params
  return [
    {
      type: 'media',
      data,
      mediaType,
    },
  ]
}
