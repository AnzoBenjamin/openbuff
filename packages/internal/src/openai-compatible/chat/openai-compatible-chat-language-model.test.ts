import { describe, expect, it } from 'bun:test'

import { OpenAICompatibleChatLanguageModel } from './openai-compatible-chat-language-model'

import type {
  LanguageModelV2Prompt,
  LanguageModelV2StreamPart,
} from '@ai-sdk/provider'
import type { FetchFunction } from '@ai-sdk/provider-utils'

function createModel(fetch: FetchFunction) {
  return new OpenAICompatibleChatLanguageModel('test-model', {
    provider: 'agent-platform.chat',
    headers: () => ({}),
    url: () => 'https://example.test/chat/completions',
    fetch,
  })
}

const toolCallMetadata = {
  openaiCompatible: {
    extra_content: {
      google: {
        thought_signature: 'thought-signature-123',
      },
    },
  },
}

describe('OpenAICompatibleChatLanguageModel prompt serialization', () => {
  it.each(['generate', 'stream'] as const)(
    'preserves Anthropic text blocks only when opted in (%s)',
    async (mode) => {
      const cacheControl = { type: 'ephemeral' }
      const providerOptions = {
        openaiCompatible: { cache_control: cacheControl },
      }
      const rawArguments = '{ "b": 2, "a": 1 } '
      const prompt: LanguageModelV2Prompt = [
        { role: 'system', content: 'System' },
        { role: 'system', content: 'Instructions', providerOptions },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Please' },
            { type: 'text', text: 'look this up' },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'I can look that up.' }],
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'More' },
            { type: 'text', text: 'context', providerOptions },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Find the answer. ' },
            { type: 'reasoning', text: 'Then report it.' },
            { type: 'text', text: 'Checking ' },
            { type: 'text', text: 'now.', providerOptions },
            {
              type: 'tool-call',
              toolCallId: 'call-1',
              toolName: 'read',
              input: { path: 'one' },
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call-1',
              toolName: 'read',
              output: { type: 'json', value: { value: 'one' } },
              providerOptions,
            },
          ],
        },
        { role: 'user', content: [{ type: 'text', text: 'Check again' }] },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '' },
            {
              type: 'tool-call',
              toolCallId: 'call-2',
              toolName: 'read',
              input: rawArguments,
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call-2',
              toolName: 'read',
              output: { type: 'json', value: { value: 'two' } },
            },
          ],
        },
      ]

      async function captureMessages(anthropicContentBlocks?: boolean) {
        const requests: unknown[] = []
        const model = new OpenAICompatibleChatLanguageModel('test-model', {
          provider: 'agent-platform.chat',
          headers: () => ({}),
          url: () => 'https://example.test/chat/completions',
          stringifyTextContent: true,
          anthropicContentBlocks,
          fetch: (async (_url, init) => {
            if (typeof init?.body !== 'string') {
              throw new Error('Expected a JSON request body')
            }
            requests.push(JSON.parse(init.body).messages)
            return mode === 'stream'
              ? new Response('data: [DONE]\n\n', {
                  headers: { 'content-type': 'text/event-stream' },
                })
              : Response.json({
                  choices: [
                    { message: { content: 'Done' }, finish_reason: 'stop' },
                  ],
                })
          }) as FetchFunction,
        })
        if (mode === 'stream') {
          const { stream } = await model.doStream({ prompt })
          await stream.pipeTo(new WritableStream())
        } else {
          await model.doGenerate({ prompt })
        }
        expect(requests).toHaveLength(1)
        return requests[0]
      }

      const text = (value: string) => ({ type: 'text', text: value })
      const marked = (value: string) => ({
        ...text(value),
        cache_control: cacheControl,
      })
      const call = (id: string, args: string) => ({
        type: 'function',
        id,
        function: { name: 'read', arguments: args },
      })
      const assistant = {
        role: 'assistant',
        reasoning_content: 'Find the answer. Then report it.',
        tool_calls: [call('call-1', '{"path":"one"}')],
      }
      const firstResult = {
        role: 'tool',
        tool_call_id: 'call-1',
        content: '{"value":"one"}',
      }
      const secondResult = {
        role: 'tool',
        tool_call_id: 'call-2',
        content: '{"value":"two"}',
      }

      expect(await captureMessages()).toEqual([
        { role: 'system', content: 'System' },
        { role: 'system', content: [marked('Instructions')] },
        { role: 'user', content: 'Please\nlook this up' },
        { role: 'assistant', content: 'I can look that up.' },
        { role: 'user', content: [text('More'), marked('context')] },
        { ...assistant, content: 'Checking now.' },
        { ...firstResult, cache_control: cacheControl },
        { role: 'user', content: 'Check again' },
        {
          role: 'assistant',
          content: '',
          reasoning_content: '',
          tool_calls: [call('call-2', JSON.stringify(rawArguments))],
        },
        secondResult,
      ])
      expect(await captureMessages(true)).toEqual([
        { role: 'system', content: [text('System')] },
        { role: 'system', content: [marked('Instructions')] },
        { role: 'user', content: [text('Please'), text('look this up')] },
        { role: 'assistant', content: [text('I can look that up.')] },
        { role: 'user', content: [text('More'), marked('context')] },
        { ...assistant, content: [text('Checking '), marked('now.')] },
        firstResult,
        { role: 'user', content: [text('Check again')] },
        {
          role: 'assistant',
          content: null,
          reasoning_content: '',
          tool_calls: [call('call-2', JSON.stringify(rawArguments))],
        },
        secondResult,
      ])
    },
  )
})

describe('OpenAICompatibleChatLanguageModel stream usage', () => {
  const nested = {
    choices: [
      {
        delta: { content: 'Visible text' },
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      },
    ],
  }
  const canonical = {
    choices: [],
    usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 },
  }

  async function readUsageStream(...events: unknown[]) {
    const model = createModel(
      Object.assign(
        async () =>
          new Response(
            events
              .map((event) => `data: ${JSON.stringify(event)}\n\n`)
              .join('') + 'data: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          ),
        {
          preconnect() {
            throw new Error('Unexpected network preconnect')
          },
        },
      ),
    )
    const { stream } = await model.doStream({ prompt: [] })
    const chunks: LanguageModelV2StreamPart[] = []
    await stream.pipeTo(
      new WritableStream({
        write(chunk) {
          chunks.push(chunk)
        },
      }),
    )
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false)
    expect(chunks.some((chunk) => chunk.type === 'text-delta')).toBe(true)
    return chunks.find((chunk) => chunk.type === 'finish')?.usage
  }

  it('reports unsolicited usage from a single streamed choice', async () => {
    expect(await readUsageStream(nested)).toMatchObject({
      inputTokens: 10,
      outputTokens: 2,
      totalTokens: 12,
    })
  })

  it('always prefers top-level usage, independent of chunk order', async () => {
    for (const events of [
      [nested, canonical],
      [canonical, nested],
      [{ ...nested, usage: canonical.usage }],
    ]) {
      expect(await readUsageStream(...events)).toMatchObject({
        inputTokens: 20,
        outputTokens: 4,
        totalTokens: 24,
      })
    }
  })

  it('does not fill missing canonical counters from a choice', async () => {
    expect(
      await readUsageStream(nested, {
        choices: [],
        usage: { prompt_tokens: 20 },
      }),
    ).toMatchObject({
      inputTokens: 20,
      outputTokens: undefined,
      totalTokens: undefined,
    })
  })

  it('ignores malformed or ambiguous choice usage without dropping text', async () => {
    for (const choices of [
      [{ ...nested.choices[0], usage: { prompt_tokens: '10' } }],
      [{ ...nested.choices[0], usage: { prompt_tokens: -1 } }],
      [{ ...nested.choices[0], usage: { prompt_tokens: 2.5 } }],
      [nested.choices[0], nested.choices[0]],
    ]) {
      expect(await readUsageStream({ choices })).toMatchObject({
        inputTokens: undefined,
        outputTokens: undefined,
        totalTokens: undefined,
      })
    }
  })
})

describe('OpenAICompatibleChatLanguageModel tool-call metadata', () => {
  it('includes usage sent after a tool-call finish chunk', async () => {
    const events = [
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call-1',
                  type: 'function',
                  function: { name: 'read_docs', arguments: '{}' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 20,
          completion_tokens: 7,
          total_tokens: 27,
          prompt_tokens_details: { cached_tokens: 12 },
          completion_tokens_details: { reasoning_tokens: 3 },
        },
      },
    ]
    const fetch = (async () =>
      new Response(
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') +
          'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      )) as unknown as FetchFunction
    const model = new OpenAICompatibleChatLanguageModel('test-model', {
      provider: 'agent-platform.chat',
      headers: () => ({}),
      url: () => 'https://example.test',
      fetch,
      includeUsage: true,
    })
    const result = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Use docs' }] }],
    } as any)
    const chunks: LanguageModelV2StreamPart[] = []
    const reader = result.stream.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }
    expect(chunks.find((chunk) => chunk.type === 'finish')).toMatchObject({
      finishReason: 'tool-calls',
      usage: {
        inputTokens: 20,
        outputTokens: 7,
        totalTokens: 27,
        cachedInputTokens: 12,
        reasoningTokens: 3,
      },
    })
  })
  it('rejects a non-streaming response with no choices', async () => {
    const fetch = (async () =>
      Response.json({
        id: 'chatcmpl-empty',
        model: 'test-model',
        choices: [],
      })) as unknown as FetchFunction
    const model = createModel(fetch)

    await expect(
      model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      } as any),
    ).rejects.toThrow('contained no choices')
  })

  it('preserves extra tool-call fields in non-streaming responses', async () => {
    const fetch = (async () =>
      new Response(
        JSON.stringify({
          id: 'chatcmpl-test',
          model: 'test-model',
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call-1',
                    type: 'function',
                    function: {
                      name: 'read_docs',
                      arguments: '{"topic":"auth"}',
                    },
                    extra_content: {
                      google: {
                        thought_signature: 'thought-signature-123',
                      },
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      )) as unknown as FetchFunction
    const model = createModel(fetch)

    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Use docs' }] }],
    } as any)

    expect(result.content).toContainEqual({
      type: 'tool-call',
      toolCallId: 'call-1',
      toolName: 'read_docs',
      input: '{"topic":"auth"}',
      providerMetadata: toolCallMetadata,
    })
  })

  it('preserves extra tool-call fields in streaming responses', async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            [
              'data: ',
              JSON.stringify({
                id: 'chatcmpl-test',
                model: 'test-model',
                choices: [
                  {
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call-1',
                          type: 'function',
                          function: {
                            name: 'read_docs',
                            arguments: '{"topic":"auth"}',
                          },
                          extra_content: {
                            google: {
                              thought_signature: 'thought-signature-123',
                            },
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              }),
              '\n\n',
              'data: [DONE]\n\n',
            ].join(''),
          ),
        )
        controller.close()
      },
    })
    const fetch = (async () =>
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })) as unknown as FetchFunction
    const model = createModel(fetch)

    const result = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Use docs' }] }],
    } as any)
    const chunks: LanguageModelV2StreamPart[] = []
    const reader = result.stream.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      chunks.push(value)
    }

    expect(chunks).toContainEqual({
      type: 'tool-call',
      toolCallId: 'call-1',
      toolName: 'read_docs',
      input: '{"topic":"auth"}',
      providerMetadata: toolCallMetadata,
    })
  })
})

describe('OpenAICompatibleChatLanguageModel malformed tool-call streaming', () => {
  async function collectStreamChunks(
    chunksToSend: unknown[],
  ): Promise<LanguageModelV2StreamPart[]> {
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunksToSend) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`),
          )
        }
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        controller.close()
      },
    })
    const fetch = (async () =>
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })) as unknown as FetchFunction
    const model = createModel(fetch)

    const result = await model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Edit' }] }],
    } as any)
    const chunks: LanguageModelV2StreamPart[] = []
    const reader = result.stream.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      chunks.push(value)
    }
    return chunks
  }

  function toolDelta(index: number, name: string | undefined, args: string) {
    return {
      id: 'chatcmpl-test',
      model: 'test-model',
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index,
                ...(name ? { id: `call-${index}`, type: 'function' } : {}),
                function: { ...(name ? { name } : {}), arguments: args },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    }
  }

  it('replaces an empty placeholder with later streamed object arguments', async () => {
    const chunks = await collectStreamChunks([
      toolDelta(0, 'read_outline', ''),
      toolDelta(0, undefined, '{}'),
      toolDelta(0, undefined, '{"path":'),
      toolDelta(0, undefined, '"src/example.ts"}'),
    ])
    const calls = chunks.filter((chunk) => chunk.type === 'tool-call')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      toolName: 'read_outline',
      input: '{"path":"src/example.ts"}',
    })
    expect(
      chunks
        .filter((chunk) => chunk.type === 'tool-input-delta')
        .map((chunk) => (chunk as { delta: string }).delta)
        .join(''),
    ).toBe('{"path":"src/example.ts"}')
  })

  it('delivers a genuine empty object at stream end alongside other calls', async () => {
    const chunks = await collectStreamChunks([
      toolDelta(0, 'git_status', '{}'),
      toolDelta(1, 'read_outline', '{"path":"src/example.ts"}'),
      toolDelta(0, undefined, '  '),
    ])
    const calls = chunks.filter((chunk) => chunk.type === 'tool-call')
    expect(calls).toHaveLength(2)
    expect(calls).toContainEqual(
      expect.objectContaining({ toolName: 'git_status', input: '{}  ' }),
    )
    expect(
      chunks
        .filter(
          (chunk) => chunk.type === 'tool-input-delta' && chunk.id === 'call-0',
        )
        .map((chunk) => (chunk as { delta: string }).delta)
        .join(''),
    ).toBe('{}  ')
  })

  it('preserves structured provider metadata on streaming error chunks', async () => {
    const chunks = await collectStreamChunks([
      {
        error: {
          message: 'Upstream provider error',
          code: 'unsupported_model',
          status: '400',
          details: [{ reason: 'NO_VISION_PROVIDER' }],
        },
      },
    ])

    const errorChunk = chunks.find((chunk) => chunk.type === 'error')
    expect(errorChunk).toBeDefined()
    expect(errorChunk?.type).toBe('error')
    if (errorChunk?.type !== 'error') {
      throw new Error('Expected error chunk')
    }
    expect(errorChunk.error).toBeInstanceOf(Error)
    expect((errorChunk.error as Error).message).toContain(
      'Upstream provider error',
    )
    expect((errorChunk.error as Error).message).toContain('unsupported_model')
    expect((errorChunk.error as Error).message).toContain('NO_VISION_PROVIDER')
  })

  it('ignores billing.summary telemetry chunks in streaming responses', async () => {
    const chunks = await collectStreamChunks([
      {
        id: 'chatcmpl-test',
        model: 'test-model',
        choices: [
          {
            delta: { role: 'assistant', content: 'Hello' },
            finish_reason: null,
          },
        ],
      },
      {
        object: 'billing.summary',
        billing: { total_cost: 0.001 },
      },
      {
        id: 'chatcmpl-test',
        model: 'test-model',
        choices: [
          {
            delta: {},
            finish_reason: 'stop',
          },
        ],
      },
    ])

    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false)
    expect(chunks).toContainEqual({
      type: 'text-delta',
      id: 'txt-0',
      delta: 'Hello',
    })
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: 'finish',
        finishReason: 'stop',
      }),
    )
  })

  it('ignores non-standard null SSE heartbeat chunks', async () => {
    const chunks = await collectStreamChunks([
      null,
      {
        id: 'chatcmpl-test',
        model: 'test-model',
        choices: [
          {
            delta: { role: 'assistant', content: 'Hello' },
            finish_reason: 'stop',
          },
        ],
      },
    ])

    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false)
    expect(chunks).toContainEqual({
      type: 'text-delta',
      id: 'txt-0',
      delta: 'Hello',
    })
  })

  // Reproduces the Bedrock-proxy bug: a single logical tool call whose JSON
  // arguments are streamed truncated (missing the closing brace) in the first
  // delta, with the orphaned suffix re-emitted as a SECOND tool_calls entry
  // that has a shifted index and an EMPTY ("") function name. Previously this
  // produced two broken halves (a truncated real call + a phantom empty-named
  // call -> "Tool '' not found"). The fix merges the empty-named continuation
  // back into the real call.
  it('merges an empty-name continuation delta into the open tool call', async () => {
    const args =
      '{"path":"notes.ts","replacements":[{"oldString":"a","newString":"b"}]}'
    const splitAt = args.length - 1 // everything except the final '}'
    const head = args.slice(0, splitAt)
    const tail = args.slice(splitAt) // '}'

    const chunks = await collectStreamChunks([
      {
        id: 'chatcmpl-test',
        model: 'test-model',
        choices: [
          {
            delta: {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'chatcmpl-tool-1',
                  type: 'function',
                  function: { name: 'propose_str_replace', arguments: head },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        id: 'chatcmpl-test',
        model: 'test-model',
        choices: [
          {
            delta: {
              // Protocol-violating continuation: new index, empty name.
              tool_calls: [
                {
                  index: 1,
                  id: '',
                  type: 'function',
                  function: { name: '', arguments: tail },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
    ])

    const toolCalls = chunks.filter((c) => c.type === 'tool-call')
    // Exactly one well-formed tool call, no phantom empty-named call.
    expect(toolCalls).toHaveLength(1)
    expect(toolCalls[0]).toMatchObject({
      type: 'tool-call',
      toolName: 'propose_str_replace',
      toolCallId: 'chatcmpl-tool-1',
      input: args,
    })
    expect(
      chunks.some((c) => c.type === 'tool-call' && (c as any).toolName === ''),
    ).toBe(false)
  })

  // A stray empty-name fragment with no open tool call to attach to should be
  // dropped rather than throwing or creating a phantom call.
  it('drops a stray empty-name fragment when no tool call is open', async () => {
    const chunks = await collectStreamChunks([
      {
        id: 'chatcmpl-test',
        model: 'test-model',
        choices: [
          {
            delta: {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: '',
                  type: 'function',
                  function: { name: '', arguments: '}' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
    ])

    const toolCalls = chunks.filter((c) => c.type === 'tool-call')
    expect(toolCalls).toHaveLength(0)
  })
})
