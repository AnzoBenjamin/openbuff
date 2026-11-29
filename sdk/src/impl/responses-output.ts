// The Responses APIs share a decoder, but not a request/auth policy. Bridge
// finalized output into the existing V2 Chat adapter; never forward draft
// function arguments into Chat's incremental tool parser.
type RecordValue = Record<string, unknown>
type FinishReason =
  | 'stop'
  | 'tool_calls'
  | 'length'
  | 'content_filter'
  | 'error'
type ResponsesError = { message: string; code: string; status?: number }
type ChatToolCall = {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export function asRecord(value: unknown): RecordValue | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function index(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

const invalid = (message: string): ResponsesError => ({
  message,
  code: 'invalid_responses_payload',
})

export function getResponsesError(
  error: unknown,
  statusHint?: unknown,
): ResponsesError {
  const data = asRecord(error)
  const rawCode = data?.code ?? data?.type
  const code =
    typeof rawCode === 'string' &&
    /^[a-z][a-z0-9_]{0,79}$/.test(rawCode) &&
    !/^(?:sk_|oc_sk_)/.test(rawCode)
      ? rawCode
      : 'response_failed'
  const suppliedStatus = [data?.status_code, data?.status, statusHint]
    .map((raw) =>
      typeof raw === 'number' ||
      (typeof raw === 'string' && /^[45]\d\d$/.test(raw))
        ? Number(raw)
        : undefined,
    )
    .find(
      (status) =>
        status !== undefined &&
        Number.isInteger(status) &&
        status >= 400 &&
        status <= 599,
    )
  const status =
    suppliedStatus !== undefined
      ? suppliedStatus
      : /^(rate_limit_exceeded|usage_limit_reached|usage_limit_exceeded|insufficient_quota)$/.test(
            code,
          )
        ? 429
        : /^(server_error|internal_server_error)$/.test(code)
          ? 500
          : undefined
  // Provider messages can echo input or credentials. Diagnostics retain
  // the structured code/status and headers, not the upstream prose.
  return { message: 'The Responses API reported a failure.', code, status }
}

function usageFields(usage: unknown): RecordValue | undefined {
  const value = asRecord(usage)
  if (!value) return undefined
  const cached = index(asRecord(value.input_tokens_details)?.cached_tokens)
  const reasoning = index(
    asRecord(value.output_tokens_details)?.reasoning_tokens,
  )
  const input = index(value.input_tokens)
  const output = index(value.output_tokens)
  const total = index(value.total_tokens)
  return {
    ...(input === undefined ? {} : { prompt_tokens: input }),
    ...(output === undefined ? {} : { completion_tokens: output }),
    ...(total === undefined ? {} : { total_tokens: total }),
    ...(cached === undefined
      ? {}
      : { prompt_tokens_details: { cached_tokens: cached } }),
    ...(reasoning === undefined
      ? {}
      : { completion_tokens_details: { reasoning_tokens: reasoning } }),
  }
}

function toToolCall(
  item: RecordValue,
  outputIndex: number,
  legacy: boolean,
): ChatToolCall | undefined {
  // A Responses item id is not the call_id that pairs a later tool output.
  const id =
    string(item.call_id) ??
    (legacy ? (string(item.id) ?? `resp-call-${outputIndex}`) : undefined)
  const name = string(item.name)
  const args = string(item.arguments)
  if (
    !id ||
    !name ||
    !args ||
    (item.status != null && item.status !== 'completed')
  )
    return undefined
  try {
    if (!asRecord(JSON.parse(args))) return undefined
  } catch {
    return undefined
  }
  return { id, type: 'function', function: { name, arguments: args } }
}

function itemParts(item: RecordValue): {
  text: string
  reasoning: string
  refused: boolean
} {
  let text = ''
  let reasoning = ''
  let refused = false
  if (item.type === 'message') {
    for (const value of Array.isArray(item.content) ? item.content : []) {
      const part = asRecord(value)
      if (part?.type === 'refusal') refused = true
      if (part?.type === 'output_text') text += string(part.text) ?? ''
    }
  } else if (item.type === 'reasoning') {
    for (const value of Array.isArray(item.summary) ? item.summary : []) {
      const part = asRecord(value)
      if (part?.type === 'summary_text') reasoning += string(part.text) ?? ''
    }
  }
  return { text, reasoning, refused }
}

export function decodeResponsesOutput(
  body: RecordValue,
  output: ReadonlyMap<number, RecordValue>,
  options: { legacy?: boolean; refused?: boolean; terminal?: string } = {},
): {
  text: string
  reasoning: string
  tools: ChatToolCall[]
  finish: FinishReason
  usage?: RecordValue
  error?: ResponsesError
} {
  let text = ''
  let reasoning = ''
  let refused = options.refused ?? false
  for (const item of output.values()) {
    const parts = itemParts(item)
    text += parts.text
    reasoning += parts.reasoning
    refused ||= parts.refused
  }
  const result = {
    text,
    reasoning,
    usage: usageFields(body.usage),
    tools: [] as ChatToolCall[],
  }
  const status = body.status ?? options.terminal
  if (body.error != null || status === 'failed' || status === 'cancelled') {
    return {
      ...result,
      finish: 'error',
      error: getResponsesError(body.error, body.status_code),
    }
  }
  if (options.terminal && status !== options.terminal) {
    return {
      ...result,
      finish: 'error',
      error: invalid('Conflicting Responses terminal status.'),
    }
  }
  if (status !== 'completed' && status !== 'incomplete') {
    return {
      ...result,
      finish: 'error',
      error: invalid('Missing or invalid Responses terminal status.'),
    }
  }
  const incompleteReason = asRecord(body.incomplete_details)?.reason
  if (refused || incompleteReason === 'content_filter')
    return { ...result, finish: 'content_filter' }
  if (status === 'incomplete') {
    if (incompleteReason == null || incompleteReason === 'max_output_tokens')
      return { ...result, finish: 'length' }
    return {
      ...result,
      finish: 'error',
      error: invalid('Unrecognized Responses incomplete reason.'),
    }
  }
  const ids = new Set<string>()
  for (const [outputIndex, item] of output) {
    if (item.type !== 'function_call') continue
    const call = toToolCall(item, outputIndex, options.legacy ?? false)
    if (!call || ids.has(call.id)) {
      return {
        ...result,
        tools: [],
        finish: 'error',
        error: invalid(
          'Responses returned an invalid or duplicate finalized function call.',
        ),
      }
    }
    result.tools.push(call)
    ids.add(call.id)
  }
  return { ...result, finish: result.tools.length > 0 ? 'tool_calls' : 'stop' }
}

export function outputItems(
  value: unknown,
): Map<number, RecordValue> | undefined {
  if (!Array.isArray(value)) return undefined
  const items = new Map<number, RecordValue>()
  for (const [i, entry] of value.entries()) {
    const item = asRecord(entry)
    if (!item || !string(item.type)) return undefined
    items.set(i, item)
  }
  return items
}

export function transformResponseStream(
  input: ReadableStream<Uint8Array>,
  { legacy = false }: { legacy?: boolean } = {},
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let buffer = ''
  let data: string[] = []
  let eventName: string | undefined
  let settled = false
  let refused = false
  let responseId: string | undefined
  let responseModel: string | undefined
  type Slot = {
    draft?: RecordValue
    done?: RecordValue
    arguments?: RecordValue
  }
  const slots = new Map<number | string, Slot>()
  const ids = new Map<string, number>()
  const indexIds = new Map<number, string>()
  const textStreams = new Map<string, string>()
  const reasoningStreams = new Map<string, string>()
  let emittedText = ''
  let emittedReasoning = ''

  type Controller = TransformStreamDefaultController<Uint8Array>
  const emit = (controller: Controller, value: RecordValue) => {
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`))
  }
  const chatChunk = (
    controller: Controller,
    delta: RecordValue,
    finish: FinishReason | null = null,
    usage?: RecordValue,
  ) => {
    emit(controller, {
      id: responseId,
      model: responseModel,
      choices: [{ index: 0, delta, finish_reason: finish }],
      usage,
    })
  }
  const error = (controller: Controller, failure: ResponsesError) => {
    settled = true
    emit(controller, { error: failure })
  }
  function publishText(
    controller: Controller,
    type: 'content' | 'reasoning_content',
    delta: string,
  ) {
    if (!delta) return
    if (type === 'content') emittedText += delta
    else emittedReasoning += delta
    chatChunk(controller, { [type]: delta })
  }
  function updateText(
    event: RecordValue,
    controller: Controller,
    reasoning: boolean,
  ) {
    const streams = reasoning ? reasoningStreams : textStreams
    const partIndex =
      index(reasoning ? event.summary_index : event.content_index) ?? 0
    const itemIndex =
      index(event.output_index) ??
      ids.get(string(event.item_id) ?? '') ??
      string(event.item_id) ??
      0
    const key = JSON.stringify([itemIndex, partIndex])
    const earlier = streams.get(key) ?? ''
    const delta = string(event.delta)
    const done = string(event.text)
    const suffix =
      delta ?? (done?.startsWith(earlier) ? done.slice(earlier.length) : '')
    streams.set(key, earlier + suffix)
    publishText(controller, reasoning ? 'reasoning_content' : 'content', suffix)
  }

  function handleEvent(event: RecordValue, controller: Controller) {
    const eventType = event.type
    if (eventType === 'error' || eventType === 'response.error') {
      error(
        controller,
        getResponsesError(
          event.error ?? event,
          event.status_code ?? event.status,
        ),
      )
      return
    }
    const response = asRecord(event.response)
    if (response) {
      const id = string(response.id)
      if (id && responseId && responseId !== id) {
        error(
          controller,
          invalid('Conflicting Responses identifiers in stream.'),
        )
        return
      }
      responseId ??= id
      responseModel ??= string(response.model)
    }
    if (eventType === 'response.created') {
      chatChunk(controller, { role: 'assistant' })
      return
    }
    if (
      eventType === 'response.output_text.delta' ||
      eventType === 'response.output_text.done' ||
      eventType === 'response.reasoning_summary_text.delta' ||
      eventType === 'response.reasoning_summary_text.done'
    ) {
      updateText(event, controller, eventType.startsWith('response.reasoning_'))
      return
    }
    if (
      eventType === 'response.refusal.delta' ||
      eventType === 'response.refusal.done' ||
      asRecord(event.part)?.type === 'refusal'
    ) {
      refused = true
      return
    }
    if (
      eventType === 'response.output_item.added' ||
      eventType === 'response.output_item.done' ||
      eventType === 'response.function_call_arguments.done'
    ) {
      const item = asRecord(event.item)
      const itemId = string(item?.id) ?? string(event.item_id)
      const outputIndex =
        index(event.output_index) ??
        (itemId == null ? undefined : ids.get(itemId))
      if (outputIndex != null && itemId != null) {
        const existing = ids.get(itemId)
        const indexed = indexIds.get(outputIndex)
        if (
          (existing != null && existing !== outputIndex) ||
          (indexed != null && indexed !== itemId)
        ) {
          error(controller, invalid('Conflicting Responses item reference.'))
          return
        }
        ids.set(itemId, outputIndex)
        indexIds.set(outputIndex, itemId)
        const byId = slots.get(itemId)
        if (byId) {
          slots.set(outputIndex, { ...byId, ...slots.get(outputIndex) })
          slots.delete(itemId)
        }
      }
      const key = outputIndex ?? itemId
      if (key == null) {
        error(controller, invalid('Missing Responses item reference.'))
        return
      }
      const slot = slots.get(key) ?? {}
      if (eventType === 'response.output_item.added' && item) slot.draft = item
      if (eventType === 'response.output_item.done' && item) {
        slot.done = item
        if (itemParts(item).refused) refused = true
      }
      if (eventType === 'response.function_call_arguments.done') {
        slot.arguments = {
          type: 'function_call',
          ...(string(event.name) ? { name: event.name } : {}),
          ...(string(event.call_id) ? { call_id: event.call_id } : {}),
          arguments: event.arguments,
        }
      }
      slots.set(key, slot)
      return
    }
    const terminal =
      eventType === 'response.completed'
        ? 'completed'
        : eventType === 'response.incomplete'
          ? 'incomplete'
          : eventType === 'response.failed'
            ? 'failed'
            : eventType === 'response.cancelled'
              ? 'cancelled'
              : undefined
    if (!terminal && eventType !== 'response.done') return
    if (!response) {
      error(controller, invalid('Missing Responses terminal envelope.'))
      return
    }
    const final = response
    const failureStatus = final.status ?? terminal
    if (
      final.error != null ||
      failureStatus === 'failed' ||
      failureStatus === 'cancelled'
    ) {
      error(
        controller,
        getResponsesError(
          final.error ?? event.error,
          final.status_code ?? event.status_code ?? event.status,
        ),
      )
      return
    }
    let output = outputItems(final.output)
    if (!output) {
      if (final.output !== undefined) {
        error(controller, invalid('Invalid Responses terminal output.'))
        return
      }
      // Some gateways omit output in the terminal envelope. Accept only
      // item/argument done events, never arbitrary deltas or added arguments.
      output = new Map(
        [...slots.entries()]
          .sort(
            ([a], [b]) =>
              (typeof a === 'number' ? a : Infinity) -
              (typeof b === 'number' ? b : Infinity),
          )
          .flatMap(([key, slot], i) => {
            const item =
              slot.done || slot.arguments
                ? { ...slot.draft, ...slot.arguments, ...slot.done }
                : slot.draft?.type === 'function_call'
                  ? { ...slot.draft, arguments: undefined }
                  : undefined
            // Added function calls report in_progress; a standalone args.done
            // is sufficient finalization on these envelope-sparse gateways.
            if (!slot.done && item) delete item.status
            return item
              ? [[typeof key === 'number' ? key : -i - 1, item] as const]
              : []
          }),
      )
    }
    const decoded = decodeResponsesOutput(final, output, {
      legacy,
      refused,
      terminal,
    })
    if (decoded.error) {
      error(controller, decoded.error)
      return
    }
    if (decoded.text.startsWith(emittedText))
      publishText(controller, 'content', decoded.text.slice(emittedText.length))
    if (decoded.reasoning.startsWith(emittedReasoning))
      publishText(
        controller,
        'reasoning_content',
        decoded.reasoning.slice(emittedReasoning.length),
      )
    for (const [i, call] of decoded.tools.entries())
      chatChunk(controller, { tool_calls: [{ ...call, index: i }] })
    chatChunk(controller, {}, decoded.finish, decoded.usage)
    controller.enqueue(encoder.encode('data: [DONE]\n\n'))
    settled = true
  }

  function flushEvent(controller: Controller) {
    const json = data.join('\n')
    const name = eventName
    data = []
    eventName = undefined
    if (!json || settled) return
    if (json === '[DONE]') {
      error(controller, invalid('Responses ended without a terminal status.'))
      return
    }
    let event: RecordValue | undefined
    try {
      event = asRecord(JSON.parse(json))
    } catch {
      /* invalid frame */
    }
    if (!event || !string(event.type ?? name)) {
      error(controller, invalid('Malformed Responses event.'))
      return
    }
    handleEvent({ ...event, type: event.type ?? name }, controller)
  }
  function acceptLine(line: string, controller: Controller) {
    if (line === '') flushEvent(controller)
    else if (line.startsWith('data:'))
      data.push(line.slice(5).replace(/^ /, ''))
    else if (line.startsWith('event:')) eventName = line.slice(6).trim()
  }
  return input.pipeThrough(new TextDecoderStream()).pipeThrough(
    new TransformStream<string, Uint8Array>({
      transform(chunk, controller) {
        const lines = (buffer + chunk).split(/\r\n|\r(?!$)|\n/)
        buffer = lines.pop() ?? ''
        for (const line of lines) acceptLine(line, controller)
        if (settled) controller.terminate()
      },
      flush(controller) {
        if (buffer) acceptLine(buffer.replace(/\r$/, ''), controller)
        flushEvent(controller)
        if (!settled)
          error(
            controller,
            invalid('Responses stream closed before a terminal event.'),
          )
      },
    }),
  )
}

export function translatedHeaders(
  response: Response,
  contentType: string,
): Headers {
  const headers = new Headers(response.headers)
  // These headers describe the upstream body, not the translated one.
  for (const name of [
    'content-length',
    'content-encoding',
    'transfer-encoding',
    'etag',
    'content-md5',
    'set-cookie',
  ])
    headers.delete(name)
  headers.set('content-type', contentType)
  return headers
}
