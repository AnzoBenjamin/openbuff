/** ChatGPT OAuth's distinct request profile, using the shared Responses decoder. */
import { transformResponseStream, translatedHeaders } from './responses-output'

import type { FetchFunction } from '@ai-sdk/provider-utils'

export { transformResponseStream } from './responses-output'

export function extractChatGptAccountId(accessToken: string): string | null {
  try {
    const parts = accessToken.split('.')
    if (parts.length !== 3) return null
    const payload = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf-8'),
    )
    const auth = payload?.['https://api.openai.com/auth']
    return typeof auth?.chatgpt_account_id === 'string'
      ? auth.chatgpt_account_id
      : null
  } catch {
    return null
  }
}

interface ChatCompletionsMessage {
  role: string
  content?: unknown
  tool_calls?: Array<{
    id: string
    type: string
    function: { name: string; arguments: string }
  }>
  tool_call_id?: string
}

interface ChatCompletionsTool {
  type: string
  function?: {
    name: string
    description?: string
    parameters?: unknown
    strict?: boolean
  }
}

function convertUserContentParts(content: unknown): unknown {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return String(content ?? '')
  return content.map((part: Record<string, unknown>) => {
    if (part.type === 'text') return { type: 'input_text', text: part.text }
    if (part.type === 'image_url') {
      const image = part.image_url as Record<string, unknown> | undefined
      return {
        type: 'input_image',
        image_url: image?.url ?? image,
        detail: image?.detail ?? 'auto',
      }
    }
    return part
  })
}

export function convertMessages(messages: ChatCompletionsMessage[]): unknown[] {
  const input: unknown[] = []
  for (const msg of messages) {
    switch (msg.role) {
      case 'system':
        if (msg.content)
          input.push({
            type: 'message',
            role: 'developer',
            content: msg.content,
          })
        break
      case 'user': {
        const content = convertUserContentParts(msg.content)
        if (content) input.push({ type: 'message', role: 'user', content })
        break
      }
      case 'assistant':
        if (msg.content)
          input.push({
            type: 'message',
            role: 'assistant',
            content: msg.content,
          })
        for (const call of msg.tool_calls ?? []) {
          input.push({
            type: 'function_call',
            call_id: call.id,
            name: call.function.name,
            arguments: call.function.arguments,
          })
        }
        break
      case 'tool':
        input.push({
          type: 'function_call_output',
          call_id: msg.tool_call_id ?? 'unknown',
          output:
            typeof msg.content === 'string'
              ? msg.content
              : JSON.stringify(msg.content),
        })
        break
    }
  }
  return input
}

export function convertTools(tools: ChatCompletionsTool[]): unknown[] {
  return tools.map((tool) => {
    if (tool.type !== 'function' || !tool.function) return tool
    return {
      type: 'function',
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters,
      ...(tool.function.strict !== undefined && {
        strict: tool.function.strict,
      }),
    }
  })
}

export function transformChatGptBackendRequestBody(
  body: Record<string, unknown>,
): Record<string, unknown> {
  const messages = (body.messages ?? []) as ChatCompletionsMessage[]
  const tools = body.tools as ChatCompletionsTool[] | undefined
  const instructions = messages
    .filter((m) => m.role === 'system')
    .map((m) =>
      typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
    )
    .join('\n\n')
  const transformed: Record<string, unknown> = {
    model: body.model,
    instructions: instructions || 'You are a helpful assistant.',
    input: convertMessages(messages.filter((m) => m.role !== 'system')),
    stream: true,
    store: false,
  }
  if (tools?.length) transformed.tools = convertTools(tools)
  if (body.tool_choice != null) transformed.tool_choice = body.tool_choice
  // Codex does not accept SDK sampling parameters or maximum token fields.
  transformed.reasoning = { effort: body.reasoning_effort || 'low' }
  transformed.text = { verbosity: 'medium' }
  return transformed
}

export function createChatGptBackendFetch(options?: {
  modelId: string
  headers: Record<string, string>
}): FetchFunction {
  const fetchFn = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    if (typeof init?.body !== 'string')
      throw new Error('Cannot serialize Codex Responses request.')
    const body = transformChatGptBackendRequestBody(JSON.parse(init.body))
    const headers = new Headers(init.headers)
    if (options) {
      body.model = options.modelId
      for (const name of [
        'authorization',
        'api-key',
        'x-api-key',
        'chatgpt-account-id',
        'x-opencode-session',
      ])
        headers.delete(name)
      for (const [name, value] of Object.entries(options.headers))
        headers.set(name, value)
    }
    const response = await globalThis.fetch(input, {
      ...init,
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
    })
    if (!response.ok) {
      // Preserve the legacy Codex plan-rate-limit classification.
      if (response.status === 404) {
        try {
          const text = await response.clone().text()
          if (/usage_limit|rate_limit/i.test(text)) {
            return new Response(text, {
              status: 429,
              headers: response.headers,
            })
          }
        } catch {
          /* Return the original provider error. */
        }
      }
      return response
    }
    if (!response.body) return response
    return new Response(transformResponseStream(response.body), {
      status: response.status,
      headers: translatedHeaders(response, 'text/event-stream; charset=utf-8'),
    })
  }
  return fetchFn as FetchFunction
}
