/** Transport bridge from the existing V2 Chat model to configured Responses. */
import { convertMessages, convertTools } from './chatgpt-backend-fetch'
import {
  asRecord,
  decodeResponsesOutput,
  outputItems,
  transformResponseStream,
  translatedHeaders,
} from './responses-output'

import type { FetchFunction } from '@ai-sdk/provider-utils'

type ChatMessage = Parameters<typeof convertMessages>[0][number]
type ChatTool = Parameters<typeof convertTools>[0][number]

type OpenAIResponsesOptions = {
  modelId?: string
  promptCacheKey?: string
  supportsRequiredToolChoice?: boolean
  protectedHeaders?: Record<string, string>
}

/** Pair calls only with results in the same contiguous tool turn. */
function repairToolCallHistory(messages: ChatMessage[]): ChatMessage[] {
  const history: ChatMessage[] = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.role === 'tool') continue
    if (msg.role !== 'assistant' || !msg.tool_calls?.length) {
      history.push(msg)
      continue
    }
    const outputs = new Map<string, ChatMessage>()
    while (messages[i + 1]?.role === 'tool') {
      const output = messages[++i]
      if (output.tool_call_id && !outputs.has(output.tool_call_id)) {
        outputs.set(output.tool_call_id, output)
      }
    }
    const used = new Set<string>()
    const kept = msg.tool_calls.filter((call) => {
      if (!outputs.has(call.id) || used.has(call.id)) return false
      used.add(call.id)
      return true
    })
    if (kept.length || msg.content) history.push({ ...msg, tool_calls: kept })
    for (const [id, output] of outputs) if (used.has(id)) history.push(output)
  }
  return history
}

export function transformOpenCodeGoResponsesRequestBody(
  body: Record<string, unknown>,
  options?: OpenAIResponsesOptions,
): Record<string, unknown> {
  const messages = (body.messages ?? []) as ChatMessage[]
  const tools = body.tools as ChatTool[] | undefined
  const instructions = messages
    .filter((m) => m.role === 'system')
    .map((m) =>
      typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content
              .filter(
                (part) =>
                  part?.type === 'text' && typeof part.text === 'string',
              )
              .map((part) => part.text)
              .join('\n')
          : '',
    )
    .join('\n\n')

  // Stateless only: retain normalized history and never accept a raw store,
  // conversation, previous_response_id, item_reference or cache key option.
  const transformed: Record<string, unknown> = {
    model: options?.modelId ?? body.model,
    ...(instructions ? { instructions } : {}),
    input: convertMessages(
      repairToolCallHistory(messages.filter((m) => m.role !== 'system')),
    ),
    stream: body.stream === true,
    store: false,
  }
  if (tools?.length) {
    transformed.tools = convertTools(
      options
        ? tools.map((tool) =>
            tool.type === 'function' &&
            tool.function &&
            tool.function.strict === undefined
              ? { ...tool, function: { ...tool.function, strict: false } }
              : tool,
          )
        : tools,
    )
  }
  const choice = body.tool_choice
  if (
    choice != null &&
    !(options?.supportsRequiredToolChoice === false && choice === 'required')
  ) {
    const named = asRecord(choice)
    transformed.tool_choice =
      named?.type === 'function' &&
      typeof asRecord(named.function)?.name === 'string'
        ? { type: 'function', name: asRecord(named.function)?.name }
        : choice
  }

  const maxTokens =
    typeof body.max_completion_tokens === 'number'
      ? body.max_completion_tokens
      : body.max_tokens
  if (typeof maxTokens === 'number') transformed.max_output_tokens = maxTokens
  if (body.temperature != null) transformed.temperature = body.temperature
  if (body.top_p != null) transformed.top_p = body.top_p
  if (typeof body.reasoning_effort === 'string' && body.reasoning_effort) {
    transformed.reasoning = { effort: body.reasoning_effort }
  }
  if (options) {
    const textFormat = asRecord(body.response_format)
    const jsonSchema = asRecord(textFormat?.json_schema)
    const format =
      textFormat?.type === 'json_schema' && jsonSchema
        ? { ...jsonSchema, type: 'json_schema' }
        : textFormat?.type === 'json_object'
          ? { type: 'json_object' }
          : undefined
    const verbosity =
      typeof body.verbosity === 'string' ? body.verbosity : undefined
    if (format || verbosity) transformed.text = { format, verbosity }
    if (typeof body.parallel_tool_calls === 'boolean')
      transformed.parallel_tool_calls = body.parallel_tool_calls
    if (options.promptCacheKey)
      transformed.prompt_cache_key = options.promptCacheKey
  }
  return transformed
}

export function transformResponsesJsonToChatCompletions(
  body: Record<string, unknown>,
  generic = false,
): Record<string, unknown> {
  const output = outputItems(body.output)
  const result = decodeResponsesOutput(body, output ?? new Map(), {
    legacy: !generic,
  })
  if (result.error) return { error: result.error }
  if (!output) return invalidResponse('Invalid Responses JSON output.')
  return {
    id: typeof body.id === 'string' ? body.id : undefined,
    model: typeof body.model === 'string' ? body.model : undefined,
    created: typeof body.created_at === 'number' ? body.created_at : undefined,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: result.text || null,
          ...(result.reasoning ? { reasoning_content: result.reasoning } : {}),
          ...(result.tools.length ? { tool_calls: result.tools } : {}),
        },
        finish_reason: result.finish,
      },
    ],
    ...(result.usage ? { usage: result.usage } : {}),
  }
}

function invalidResponse(message: string) {
  return { error: { message, code: 'invalid_responses_payload' } }
}

function createResponsesFetch(
  options?: OpenAIResponsesOptions,
  legacy?: OpenAIResponsesOptions,
): FetchFunction {
  const fetchFn = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    // This fetch is not a general HTTP client; a broken adapter must not
    // accidentally send the original Chat body to Responses.
    const original =
      typeof init?.body === 'string'
        ? asRecord(JSON.parse(init.body))
        : undefined
    if (!original) throw new Error('Cannot serialize Responses request.')
    const body = transformOpenCodeGoResponsesRequestBody(original, options)
    if (legacy?.modelId) body.model = legacy.modelId
    const headers = new Headers(init?.headers)
    const protectedHeaders =
      options?.protectedHeaders ?? legacy?.protectedHeaders
    if (protectedHeaders) {
      for (const name of [
        'authorization',
        'api-key',
        'x-api-key',
        'x-opencode-session',
        'user-agent',
      ])
        headers.delete(name)
      for (const [name, value] of Object.entries(protectedHeaders))
        headers.set(name, value)
    }
    const response = await globalThis.fetch(input, {
      ...init,
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
    })
    if (!response.ok) return response
    const isStream = /\btext\/event-stream\b/i.test(
      response.headers.get('content-type') ?? '',
    )
    if (isStream && body.stream && response.body) {
      return new Response(
        transformResponseStream(response.body, { legacy: !options }),
        {
          status: response.status,
          headers: translatedHeaders(
            response,
            'text/event-stream; charset=utf-8',
          ),
        },
      )
    }
    let converted: Record<string, unknown>
    if (isStream) {
      await response.body?.cancel()
      converted = invalidResponse('Unexpected Responses stream content type.')
    } else {
      const raw = await response.text()
      let json: Record<string, unknown> | undefined
      try {
        json = asRecord(JSON.parse(raw))
      } catch {
        /* invalid response */
      }
      converted = json
        ? transformResponsesJsonToChatCompletions(json, Boolean(options))
        : invalidResponse('Malformed Responses JSON.')
      if (body.stream && !converted.error) {
        converted = invalidResponse(
          'Expected a Responses SSE stream, not JSON.',
        )
      }
    }
    const error = asRecord(converted.error)
    const headersOut = translatedHeaders(response, 'application/json')
    // SDK's existing HTTP error decoder propagates status and headers to its
    // retry classifier. A malformed 2xx envelope is not a transient 5xx.
    return new Response(JSON.stringify(converted), {
      status: error
        ? typeof error.status === 'number'
          ? error.status
          : 422
        : 200,
      headers: headersOut,
    })
  }
  return fetchFn as FetchFunction
}

export function createOpenCodeGoResponsesFetch(
  options?: OpenAIResponsesOptions,
): FetchFunction {
  return createResponsesFetch(undefined, options)
}

export function createOpenAIResponsesFetch(
  options: OpenAIResponsesOptions = {},
): FetchFunction {
  return createResponsesFetch(options)
}
