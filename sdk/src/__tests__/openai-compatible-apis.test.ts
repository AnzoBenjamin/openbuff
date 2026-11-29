import path from 'node:path'

import { afterEach, expect, mock, spyOn, test } from 'bun:test'

import {
  createProviderHostContext,
  getCapturedProviderConfig,
  loadHostConfigSnapshot,
  withRunModelOverride,
} from '../host-config'
import { getModelForRequest } from '../impl/model-provider'
import {
  OPENBUFF_PROVIDER_PRESETS,
  providerConfigFileSchema,
  resolveConfiguredProviderModelMetadata,
  resolveProviderRoutePlan,
  resolveModelCapabilities,
} from '../provider-config'

import type {
  ConfigReadFs,
  OpenAICompatibleProviderConfig,
  ProviderConfigFileInput,
} from '../provider-config'
import type { LanguageModelV2CallOptions } from '@ai-sdk/provider'

type ProviderInput = Pick<
  OpenAICompatibleProviderConfig,
  'baseURL' | 'models'
> &
  Omit<Partial<OpenAICompatibleProviderConfig>, 'compatibility'> & {
    compatibility?: Partial<OpenAICompatibleProviderConfig['compatibility']>
  }

const openAI = (overrides: Partial<ProviderInput> = {}): ProviderInput => ({
  type: 'openai-compatible',
  baseURL: 'https://openai-fixture.invalid/v1',
  models: { alias: 'upstream/model', second: 'other-model' },
  ...overrides,
})
const both = openAI({ apis: ['responses', 'chat-completions'] })
const projectRoot = path.resolve(import.meta.dir, 'fixtures', 'virtual-project')
const configDir = path.resolve(projectRoot, '../virtual-user-config')

function capture(
  user: ProviderConfigFileInput,
  options: {
    project?: ProviderConfigFileInput
    environment?: Record<string, string>
  } = {},
) {
  const bytes = (config: ProviderConfigFileInput) =>
    new TextEncoder().encode(JSON.stringify(config))
  const files = new Map([[path.join(configDir, 'openbuff.json'), bytes(user)]])
  if (options.project)
    files.set(path.join(projectRoot, 'openbuff.json'), bytes(options.project))
  const absent = (file: string) =>
    Object.assign(new Error(`No virtual file: ${file}`), { code: 'ENOENT' })
  const fs: ConfigReadFs = {
    readFile(file) {
      const data = files.get(file)
      if (!data) throw absent(file)
      return data
    },
    stat(file) {
      const data = files.get(file)
      if (!data) throw absent(file)
      return { kind: 'file', size: data.length, revision: 'fixture' }
    },
    readDirectory: () => [],
    realpath: (file) => file,
  }
  const result = loadHostConfigSnapshot({
    inputs: {
      environment: options.environment ?? {},
      platform: process.platform,
      invocationCwd: projectRoot,
      projectRoot,
      home: { kind: 'path', path: projectRoot },
      globals: { kind: 'directory', path: configDir },
      selection: { kind: 'discover' },
      trust: { ancestorConfig: false, projectReadableRoots: false },
    },
    fs,
  })
  if (result.status !== 'complete') throw new Error(result.cause)
  return result.snapshot
}

const prompt: LanguageModelV2CallOptions['prompt'] = [
  { role: 'system', content: 'Keep it short.' },
  { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
]

async function getAdapter(
  config: ProviderConfigFileInput,
  route: string,
  promptCacheSessionId?: string,
  environment?: Record<string, string>,
  sessionId?: string,
) {
  const result = await getModelForRequest({
    providerContext: createProviderHostContext(
      capture(config, { environment }),
    ),
    apiKey: '',
    model: route,
    preferModelParam: true,
    promptCacheSessionId,
    sessionId,
  })
  if (typeof result.model === 'string')
    throw new Error('Expected a model adapter')
  return { ...result, model: result.model }
}

type WireRequest = {
  url: string
  body: Record<string, unknown>
  headers: Headers
  redirect?: RequestRedirect
  signal?: AbortSignal | null
}
const usage = {
  input_tokens: 8,
  output_tokens: 5,
  total_tokens: 13,
  input_tokens_details: { cached_tokens: 4 },
  output_tokens_details: { reasoning_tokens: 2 },
}

function emulateProvider(
  options: {
    responsesStream?: Response
    responsesJson?: Record<string, unknown>
    reject?: boolean
  } = {},
) {
  const requests: WireRequest[] = []
  spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ): Promise<Response> => {
        const url = String(input)
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        const headers = new Headers(init?.headers)
        requests.push({
          url,
          body,
          headers,
          redirect: init?.redirect,
          signal: init?.signal,
        })
        const pathname = new URL(url).pathname
        if (options.reject)
          return Response.json(
            { error: { message: 'Unavailable' } },
            { status: 503 },
          )
        if (body.stream && options.responsesStream)
          return options.responsesStream
        if (pathname.endsWith('/responses')) {
          return Response.json(
            options.responsesJson ?? {
              id: 'resp_1',
              status: 'completed',
              output: [
                {
                  type: 'message',
                  content: [{ type: 'output_text', text: 'ok' }],
                },
              ],
              usage,
            },
          )
        }
        if (pathname.endsWith('/chat/completions')) {
          return Response.json({
            choices: [
              {
                message: { role: 'assistant', content: 'ok' },
                finish_reason: 'stop',
              },
            ],
          })
        }
        if (pathname.endsWith('/messages')) {
          return Response.json({
            id: 'msg_fixture',
            type: 'message',
            model: body.model,
            role: 'assistant',
            content: [{ type: 'text', text: 'ok', citations: [] }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 2 },
          })
        }
        throw new Error(`Unexpected fake request: ${url}`)
      },
      {
        preconnect: () => {
          throw new Error('Unexpected preconnect')
        },
      },
    ),
  )
  return requests
}

function responseEvents(...events: Record<string, unknown>[]): Response {
  const data = new TextEncoder().encode(
    events
      .map(
        (event) =>
          `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`,
      )
      .join(''),
  )
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < data.length; i += 17)
          controller.enqueue(data.slice(i, i + 17))
        controller.close()
      },
    }),
    {
      headers: {
        'content-type': 'text/event-stream',
        'x-request-id': 'request-fixture',
        'retry-after': '7',
      },
    },
  )
}

async function collect<T>(stream: ReadableStream<T>): Promise<T[]> {
  const reader = stream.getReader()
  const chunks: T[] = []
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) return chunks
      chunks.push(next.value)
    }
  } finally {
    reader.releaseLock()
  }
}

afterEach(() => mock.restore())

test('validates API declarations and resolves explicit and default selections', () => {
  for (const invalid of [
    { apis: [] },
    { apis: ['messages'] },
    { defaultApi: 'responses' },
    { apis: ['chat-completions'], defaultApi: 'responses' },
    { compatibility: { promptCacheKey: 'true' } },
  ]) {
    expect(
      providerConfigFileSchema.safeParse({
        providers: { proxy: { ...both, apis: undefined, ...invalid } },
      }).success,
    ).toBe(false)
  }
  for (const [provider, api] of [
    [openAI(), undefined],
    [both, 'chat-completions'],
    [openAI({ apis: ['responses'] }), 'responses'],
    [{ ...both, defaultApi: 'responses' }, 'responses'],
  ] as const) {
    const loaded = getCapturedProviderConfig(
      capture({ providers: { proxy: provider } }),
    )
    expect(
      resolveConfiguredProviderModelMetadata({
        model: 'proxy/alias',
        loadedConfig: loaded,
      })?.openAIApi,
    ).toBe(api)
  }
})

test('matches configured literal IDs before parsing selectors, retaining alias capabilities', async () => {
  const providers = {
    proxy: {
      ...both,
      models: {
        alias: 'upstream/model',
        'literal#responses': 'literal#responses',
      },
      modelCapabilities: { alias: { context: { windowTokens: 4100 } } },
    },
  }
  const snapshot = capture({ providers })
  const loadedConfig = getCapturedProviderConfig(snapshot)
  expect(withRunModelOverride(snapshot, 'proxy/alias#responses').status).toBe(
    'complete',
  )
  expect(
    resolveModelCapabilities({
      providerId: 'proxy',
      model: 'proxy/alias#responses',
      loadedConfig,
    }).context?.windowTokens,
  ).toBe(4100)
  const requests = emulateProvider()
  const literal = await getAdapter({ providers }, 'proxy/literal#responses')
  expect(literal.apiProtocol).toBe('chat-completions')
  await literal.model.doGenerate({ prompt })
  expect(requests[0]?.body.model).toBe('literal#responses')
  const explicit = await getAdapter(
    { providers },
    'proxy/literal#responses#responses',
  )
  expect(explicit.apiProtocol).toBe('responses')
  await explicit.model.doGenerate({ prompt })
  expect(requests[1]?.body.model).toBe('literal#responses')
})

test('rejects unsupported or malformed selectors before any wire request', async () => {
  const config = {
    providers: {
      proxy: both,
      chat: openAI({ apis: ['chat-completions'] }),
      codex: { type: 'chatgpt-oauth', models: ['gpt-5.5'] },
    },
  } satisfies ProviderConfigFileInput
  const requests = emulateProvider()
  for (const route of [
    'proxy/alias#unknown',
    'proxy/alias#',
    'proxy/alias#responses#chat-completions',
    'proxy/#responses',
    'alias#responses',
    'other/alias#responses',
    'chat/alias#responses',
    'codex/gpt-5.5#responses',
    'openai/gpt-5.5#responses',
  ]) {
    expect(withRunModelOverride(capture(config), route).status).toBe(
      'unavailable',
    )
    await expect(getAdapter(config, route)).rejects.toThrow('could not route')
  }
  expect(requests).toEqual([])
})

test('an untrusted project can select only an existing user provider’s advertised API', () => {
  const user = {
    defaultModel: 'chat/alias',
    providers: { proxy: both, chat: openAI({ apis: ['chat-completions'] }) },
  }
  const snapshot = capture(user, {
    project: {
      defaultModel: 'chat/alias#responses',
      modes: { plan: 'proxy/alias#responses' },
      agents: { bad: 'proxy/alias#bogus', gated: 'new/alias#responses' },
      failoverModels: ['chat/alias#responses', 'proxy/second#responses'],
      providers: { chat: both, new: both },
    },
  })
  expect(snapshot.loaded.projectTrust?.status).toBe('untrusted')
  expect(snapshot.loaded.config.defaultModel).toBe('chat/alias')
  expect(snapshot.loaded.config.modes.plan).toBe('proxy/alias#responses')
  expect(snapshot.loaded.config.agents).toEqual({})
  expect(snapshot.loaded.config.failoverModels).toEqual([
    'proxy/second#responses',
  ])
  expect(snapshot.loaded.projectTrust?.gated).toContainEqual(
    expect.objectContaining({
      kind: 'route',
      summary: expect.stringContaining('project provider "new"'),
    }),
  )
})

test('generic Responses maps request settings, named tool choice, structured formats, and JSON usage', async () => {
  const requests = emulateProvider()
  const route = await getAdapter(
    { providers: { proxy: { ...both, supportsStructuredOutputs: true } } },
    'proxy/alias#responses',
    'conversation-1',
  )
  expect(route).toMatchObject({
    providerId: 'proxy',
    apiProtocol: 'responses',
    effectiveModel: 'proxy/alias#responses',
  })
  const schema = {
    type: 'object',
    properties: { ok: { type: 'boolean' } },
    required: ['ok'],
    additionalProperties: false,
  } as const
  const generated = await route.model.doGenerate({
    prompt,
    maxOutputTokens: 128,
    temperature: 0.2,
    topP: 0.8,
    stopSequences: ['END'],
    providerOptions: {
      proxy: {
        reasoningEffort: 'low',
        textVerbosity: 'low',
        parallel_tool_calls: false,
      },
    },
    tools: [{ type: 'function', name: 'inspect', inputSchema: {} }],
    toolChoice: { type: 'tool', toolName: 'inspect' },
    responseFormat: {
      type: 'json',
      name: 'result',
      description: 'A result',
      schema: { ...schema, required: ['ok'] },
    },
  })
  expect(requests[0]?.url).toBe('https://openai-fixture.invalid/v1/responses')
  expect(requests[0]?.body).toMatchObject({
    model: 'upstream/model',
    stream: false,
    store: false,
    instructions: 'Keep it short.',
    input: [{ type: 'message', role: 'user', content: 'Hello' }],
    max_output_tokens: 128,
    temperature: 0.2,
    top_p: 0.8,
    reasoning: { effort: 'low' },
    parallel_tool_calls: false,
    tools: [
      expect.objectContaining({
        type: 'function',
        name: 'inspect',
        parameters: {},
      }),
    ],
    tool_choice: { type: 'function', name: 'inspect' },
    text: {
      verbosity: 'low',
      format: {
        type: 'json_schema',
        name: 'result',
        description: 'A result',
        schema,
      },
    },
    prompt_cache_key: expect.stringMatching(/^[0-9a-f]{64}$/),
  })
  for (const field of [
    'messages',
    'max_tokens',
    'stop',
    'stream_options',
    'response_format',
  ])
    expect(requests[0]?.body).not.toHaveProperty(field)
  expect(generated.content).toEqual([{ type: 'text', text: 'ok' }])
  expect(generated.usage).toEqual({
    inputTokens: 8,
    outputTokens: 5,
    totalTokens: 13,
    cachedInputTokens: 4,
    reasoningTokens: 2,
  })
  await route.model.doGenerate({ prompt, responseFormat: { type: 'json' } })
  expect(requests[1]?.body.text).toEqual({ format: { type: 'json_object' } })
})

test('generic Responses streams cached usage and replays a function call with its output', async () => {
  const requests = emulateProvider({
    responsesStream: responseEvents(
      {
        type: 'response.created',
        response: { id: 'resp_2', model: 'upstream/model' },
      },
      {
        type: 'response.output_item.added',
        output_index: 2,
        item: {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'inspect',
        },
      },
      {
        type: 'response.function_call_arguments.delta',
        output_index: 2,
        delta: '{"path":',
      },
      {
        type: 'response.function_call_arguments.done',
        output_index: 2,
        arguments: '{"path":"a.ts"}',
      },
      { type: 'response.completed', response: { status: 'completed', usage } },
    ),
  })
  const route = await getAdapter(
    { providers: { proxy: both } },
    'proxy/alias#responses',
    'conversation-1',
  )
  const { stream } = await route.model.doStream({ prompt })
  const chunks = await collect(stream)
  expect(chunks).toContainEqual(
    expect.objectContaining({
      type: 'tool-call',
      toolName: 'inspect',
      toolCallId: 'call_1',
      input: '{"path":"a.ts"}',
    }),
  )
  expect(chunks.at(-1)).toMatchObject({
    type: 'finish',
    finishReason: 'tool-calls',
    usage: {
      inputTokens: 8,
      outputTokens: 5,
      totalTokens: 13,
      cachedInputTokens: 4,
      reasoningTokens: 2,
    },
  })
  await route.model.doGenerate({
    prompt: [
      ...prompt,
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'inspect',
            input: { path: 'a.ts' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call_1',
            toolName: 'inspect',
            output: { type: 'text', value: 'found' },
          },
        ],
      },
    ],
  })
  expect(requests[0]?.body.stream).toBe(true)
  expect(requests[1]?.body.prompt_cache_key).toBe(
    requests[0]?.body.prompt_cache_key,
  )
  expect(requests[1]?.body.input).toEqual([
    { type: 'message', role: 'user', content: 'Hello' },
    {
      type: 'function_call',
      call_id: 'call_1',
      name: 'inspect',
      arguments: '{"path":"a.ts"}',
    },
    { type: 'function_call_output', call_id: 'call_1', output: 'found' },
  ])
})

test('generic Responses retains terminal usage and the incomplete stop reason', async () => {
  emulateProvider({
    responsesStream: responseEvents(
      { type: 'response.created', response: { id: 'resp_incomplete' } },
      {
        type: 'response.incomplete',
        response: {
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          usage,
        },
      },
    ),
  })
  const route = await getAdapter(
    { providers: { proxy: both } },
    'proxy/alias#responses',
  )
  const chunks = await collect((await route.model.doStream({ prompt })).stream)
  expect(chunks.at(-1)).toMatchObject({
    type: 'finish',
    finishReason: 'length',
    usage: {
      inputTokens: 8,
      outputTokens: 5,
      totalTokens: 13,
      cachedInputTokens: 4,
      reasoningTokens: 2,
    },
  })
})

test('session cache keys are opt-in on Chat, opt-out on Responses, and scoped to the actual route and auth', async () => {
  const requests = emulateProvider()
  const local = {
    ...both,
    apiKeyEnv: 'FIXTURE_KEY',
    compatibility: { promptCacheKey: true },
  }
  async function key({
    provider = local as ProviderInput,
    id = 'proxy',
    model = 'alias#responses',
    session = 'private-conversation',
    auth = 'fixture-credential',
  } = {}) {
    const route = await getAdapter(
      { providers: { [id]: provider } },
      `${id}/${model}`,
      session || undefined,
      { FIXTURE_KEY: auth },
      'go-session',
    )
    const result = await route.model.doGenerate({ prompt })
    const request = requests.at(-1)!
    expect(result.request?.body).not.toContain('prompt_cache_key')
    expect(request.headers.get('authorization')).toBe(`Bearer ${auth}`)
    expect(JSON.stringify(request.body)).not.toContain(auth)
    expect(JSON.stringify(request.body)).not.toContain('private-conversation')
    return request.body.prompt_cache_key
  }
  const first = await key()
  expect(first).toMatch(/^[0-9a-f]{64}$/)
  expect(await key()).toBe(first)
  expect(
    await key({
      provider: { ...local, defaultApi: 'responses' },
      model: 'alias',
    }),
  ).toBe(first)
  for (const variant of [
    { id: 'other' },
    { model: 'second#responses' },
    { model: 'alias#chat-completions' },
    { session: 'another-conversation' },
    {
      provider: {
        ...local,
        baseURL: 'https://openai-fixture.invalid/another/v1',
      },
    },
    { auth: 'rotated-fixture-credential' },
  ]) {
    const distinct = await key(variant)
    expect(distinct).toMatch(/^[0-9a-f]{64}$/)
    expect(distinct).not.toBe(first)
  }
  expect(
    requests.some((request) => request.url.endsWith('/chat/completions')),
  ).toBe(true)
  expect(
    await key({
      provider: { ...local, compatibility: undefined },
      model: 'alias#chat-completions',
    }),
  ).toBeUndefined()
  expect(
    await key({
      provider: { ...local, compatibility: { promptCacheKey: false } },
    }),
  ).toBeUndefined()
  expect(await key({ session: '' })).toBeUndefined()
})

test('legacy Go and Codex wire defaults stay intact; advertised Chat wins over the Go allowlist', async () => {
  const goId = 'grok-4.6'
  const go = openAI({
    baseURL: 'https://opencode.ai/zen/go/v1',
    models: [goId],
  })
  const requests = emulateProvider({
    responsesStream: responseEvents(
      { type: 'response.created', response: { id: 'codex_1' } },
      { type: 'response.output_text.delta', delta: 'codex' },
      { type: 'response.completed', response: { status: 'completed' } },
    ),
  })
  for (const models of [[goId], []]) {
    const route = await getAdapter(
      { providers: { 'opencode-go': { ...go, models } } },
      `opencode-go/${goId}`,
      'conversation-1',
      {},
      'legacy-session',
    )
    expect(route).toMatchObject({
      providerId: 'opencode-go',
      apiProtocol: 'responses',
    })
    await route.model.doGenerate({ prompt })
    expect(requests.at(-1)).toMatchObject({
      url: 'https://opencode.ai/zen/go/v1/responses',
      body: { model: goId, store: false },
    })
    expect(requests.at(-1)?.headers.get('x-opencode-session')).toBe(
      'legacy-session',
    )
    expect(requests.at(-1)?.body).not.toHaveProperty('prompt_cache_key')
  }
  const advertised = {
    ...go,
    apis: both.apis,
    defaultApi: 'responses' as const,
  }
  const chat = await getAdapter(
    { providers: { 'opencode-go': advertised } },
    `opencode-go/${goId}#chat-completions`,
    'conversation-1',
  )
  expect(chat.apiProtocol).toBe('chat-completions')
  await chat.model.doGenerate({ prompt })
  expect(requests.at(-1)?.url).toBe(
    'https://opencode.ai/zen/go/v1/chat/completions',
  )
  await expect(
    getAdapter(
      { providers: { 'opencode-go': go } },
      `opencode-go/${goId}#responses`,
    ),
  ).rejects.toThrow('could not route')
  await expect(
    getAdapter(
      { providers: { 'opencode-go': go } },
      `opencode-go#responses/${goId}`,
    ),
  ).rejects.toThrow('could not route')
  await expect(
    getAdapter(
      { providers: { 'opencode-go': { ...advertised, models: [] } } },
      `opencode-go/${goId}`,
    ),
  ).rejects.toThrow('could not route')

  const codex = await getAdapter(
    { providers: { codex: { type: 'chatgpt-oauth', models: ['gpt-5.5'] } } },
    'codex/gpt-5.5',
    'conversation-1',
    { OPENBUFF_CHATGPT_OAUTH_TOKEN: 'fake-oauth-token' },
  )
  expect(codex).toMatchObject({
    isChatGptOAuth: true,
    apiProtocol: 'codex-responses',
    providerId: 'codex',
  })
  await collect((await codex.model.doStream({ prompt })).stream)
  expect(requests.at(-1)).toMatchObject({
    url: 'https://chatgpt.com/backend-api/codex/responses',
    body: {
      stream: true,
      store: false,
      reasoning: { effort: 'low' },
      text: { verbosity: 'medium' },
    },
  })
  expect(requests.at(-1)?.body).not.toHaveProperty('prompt_cache_key')
  const anthropic = await getAdapter(
    {
      providers: { anth: { type: 'anthropic-compatible', models: ['claude'] } },
    },
    'anth/claude',
  )
  expect(anthropic).toMatchObject({
    apiProtocol: 'anthropic-messages',
    providerId: 'anth',
  })
  const implicitOAuth = await getAdapter(
    {},
    'openai/gpt-5.5',
    'conversation-1',
    { OPENBUFF_CHATGPT_OAUTH_TOKEN: 'fake-oauth-token' },
  )
  expect(implicitOAuth).toMatchObject({
    apiProtocol: 'codex-responses',
    providerId: 'openai',
  })
  const legacyChat = await getAdapter(
    { providers: { proxy: openAI() } },
    'proxy/alias',
    'conversation-1',
  )
  expect(legacyChat).toMatchObject({
    apiProtocol: 'chat-completions',
    providerId: 'proxy',
  })
  await legacyChat.model.doGenerate({
    prompt,
    providerOptions: { proxy: { prompt_cache_key: 'not-a-scoped-key' } },
  })
  expect(requests.at(-1)?.body).not.toHaveProperty('prompt_cache_key')
})

test('a rejected Responses request is not replayed through Chat', async () => {
  const requests = emulateProvider({ reject: true })
  const route = await getAdapter(
    { providers: { proxy: both } },
    'proxy/alias#responses',
  )
  await expect(route.model.doGenerate({ prompt })).rejects.toMatchObject({
    statusCode: 503,
  })
  expect(requests.map(({ url }) => url)).toEqual([
    'https://openai-fixture.invalid/v1/responses',
  ])
})

const responsesConfig = { providers: { proxy: both } }
const callItem = (id: string, callId: string, input: string) => ({
  type: 'function_call',
  status: 'completed',
  id,
  call_id: callId,
  name: 'lookup_file',
  arguments: input,
})

test('Responses commits only final tool calls and pairs item refs by call id', async () => {
  const response = responseEvents(
    { type: 'response.created', response: { id: 'resp_fixture' } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: {
        ...callItem('fc_0', 'call_0', ''),
        status: 'in_progress',
      },
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: 'fc_0',
      delta: '{"path":"old"}',
    },
    {
      type: 'response.output_item.done',
      output_index: 1,
      item: callItem('fc_1', 'call_1', '{"path":"second"}'),
    },
    {
      type: 'response.function_call_arguments.done',
      item_id: 'fc_0',
      arguments: '{"path":"new"}',
    },
    { type: 'response.output_text.done', output_index: 2, text: 'Done only.' },
    {
      type: 'response.completed',
      response: { id: 'resp_fixture', status: 'completed', usage },
    },
  )
  const requests = emulateProvider({ responsesStream: response })
  const route = await getAdapter(responsesConfig, 'proxy/alias#responses')
  const ab = new AbortController()
  const result = await route.model.doStream({ prompt, abortSignal: ab.signal })
  const chunks = await collect(result.stream)
  expect(result.response?.headers?.['x-request-id']).toBe('request-fixture')
  expect(requests[0]?.signal).toBe(ab.signal)
  expect(requests[0]?.redirect).toBe('error')
  expect(chunks.filter((part) => part.type === 'tool-call')).toMatchObject([
    { toolCallId: 'call_0', input: '{"path":"new"}' },
    { toolCallId: 'call_1', input: '{"path":"second"}' },
  ])
  expect(
    chunks
      .filter((part) => part.type === 'text-delta')
      .map((part) => part.delta)
      .join(''),
  ).toBe('Done only.')
  expect(chunks.filter((part) => part.type === 'finish')).toMatchObject([
    {
      finishReason: 'tool-calls',
      usage: { cachedInputTokens: 4, reasoningTokens: 2, totalTokens: 13 },
    },
  ])
})

test('Responses trusts terminal output over drafts and does not send state references', async () => {
  const response = responseEvents(
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: callItem('fc_0', 'call_0', '{"phase":"draft"}'),
    },
    {
      type: 'response.completed',
      response: {
        id: 'resp_1',
        status: 'completed',
        output: [
          callItem('fc_0', 'call_0', '{"phase":"terminal"}'),
          {
            type: 'message',
            content: [{ type: 'output_text', text: 'Only on terminal' }],
          },
        ],
      },
    },
  )
  const requests = emulateProvider({ responsesStream: response })
  const route = await getAdapter(responsesConfig, 'proxy/alias#responses')
  const result = await route.model.doStream({
    prompt,
    providerOptions: {
      proxy: {
        model: 'not-the-selected-route',
        previous_response_id: 'resp_wrong',
        conversation: 'conv_wrong',
        store: true,
        prompt_cache_key: 'unscoped-cache',
        input: [{ type: 'item_reference', id: 'fc_wrong' }],
      },
    },
  })
  const chunks = await collect(result.stream)
  expect(chunks.filter((part) => part.type === 'tool-call')).toMatchObject([
    { toolCallId: 'call_0', input: '{"phase":"terminal"}' },
  ])
  expect(
    chunks
      .filter((part) => part.type === 'text-delta')
      .map((part) => part.delta)
      .join(''),
  ).toBe('Only on terminal')
  expect(requests[0]?.body).toMatchObject({
    model: 'upstream/model',
    store: false,
  })
  const bytes = JSON.stringify(requests[0]?.body)
  for (const field of [
    'previous_response_id',
    'conversation',
    'prompt_cache_key',
    'item_reference',
  ]) {
    expect(bytes).not.toContain(field)
  }
})

test('Responses withholds tool calls on failed, incomplete, refused or truncated streams', async () => {
  const done = {
    type: 'response.output_item.done',
    output_index: 0,
    item: callItem('fc_0', 'call_0', '{}'),
  }
  for (const { events, finish, error } of [
    {
      events: [
        done,
        {
          type: 'response.incomplete',
          response: {
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            usage,
          },
        },
      ],
      finish: 'length',
    },
    {
      events: [
        done,
        {
          type: 'response.incomplete',
          response: {
            status: 'incomplete',
            incomplete_details: { reason: 'content_filter' },
            usage,
          },
        },
      ],
      finish: 'content-filter',
    },
    {
      events: [
        done,
        { type: 'response.refusal.done', refusal: 'refused' },
        {
          type: 'response.completed',
          response: { status: 'completed', usage },
        },
      ],
      finish: 'content-filter',
    },
    {
      events: [
        done,
        {
          type: 'response.failed',
          response: {
            status: 'failed',
            error: { code: 'rate_limit_exceeded', message: 'never echo this' },
          },
        },
      ],
      error: {
        code: 'rate_limit_exceeded',
        statusCode: 429,
        responseHeaders: { 'retry-after': '7' },
      },
    },
    {
      events: [done, { type: 'error', code: 'server_error', status: 502 }],
      error: { code: 'server_error', statusCode: 502 },
    },
    { events: [done], error: { code: 'invalid_responses_payload' } },
    {
      events: [done, { type: 'response.completed' }],
      error: { code: 'invalid_responses_payload' },
    },
    {
      events: [
        done,
        {
          type: 'response.function_call_arguments.done',
          output_index: 0,
          item_id: 'fc_other',
          arguments: '{}',
        },
        { type: 'response.completed', response: { status: 'completed' } },
      ],
      error: { code: 'invalid_responses_payload' },
    },
    {
      events: [
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: callItem('fc_0', 'call_0', '{}'),
        },
        {
          type: 'response.function_call_arguments.delta',
          output_index: 0,
          delta: '{}',
        },
        { type: 'response.completed', response: { status: 'completed' } },
      ],
      error: { code: 'invalid_responses_payload' },
    },
  ]) {
    const requests = emulateProvider({
      responsesStream: responseEvents(...events),
    })
    const route = await getAdapter(responsesConfig, 'proxy/alias#responses')
    const chunks = await collect(
      (await route.model.doStream({ prompt })).stream,
    )
    expect(
      chunks.some(
        (part) => part.type === 'tool-call' || part.type === 'tool-input-delta',
      ),
    ).toBe(false)
    if (finish)
      expect(chunks.find((part) => part.type === 'finish')).toMatchObject({
        finishReason: finish,
        usage: { cachedInputTokens: 4 },
      })
    if (error) {
      const part = chunks.find((part) => part.type === 'error')
      expect(part?.error).toMatchObject(error)
      expect(String(part?.error)).not.toContain('never echo this')
    }
    expect(requests).toHaveLength(1)
    mock.restore()
  }
})

test('Responses JSON rejects failed and malformed envelopes; refusal never publishes tools', async () => {
  for (const [responsesJson, expected] of [
    [
      {
        status: 'failed',
        error: {
          code: 'server_error',
          status_code: 503,
          message: 'never echo this',
        },
      },
      503,
    ],
    [{ choices: [] }, 422],
    [{ status: 'completed', output: [callItem('fc_0', 'call_0', '{')] }, 422],
    [
      {
        status: 'completed',
        output: [
          {
            type: 'function_call',
            id: 'fc_0',
            name: 'lookup_file',
            arguments: '{}',
          },
        ],
      },
      422,
    ],
  ] as const) {
    const requests = emulateProvider({ responsesJson })
    const route = await getAdapter(responsesConfig, 'proxy/alias#responses')
    await expect(route.model.doGenerate({ prompt })).rejects.toMatchObject({
      statusCode: expected,
    })
    expect(requests).toHaveLength(1)
    mock.restore()
  }
  emulateProvider({
    responsesJson: {
      status: 'completed',
      output: [
        callItem('fc_0', 'call_0', '{}'),
        {
          type: 'message',
          content: [{ type: 'refusal', refusal: 'declined' }],
        },
      ],
      usage,
    },
  })
  const route = await getAdapter(responsesConfig, 'proxy/alias#responses')
  const result = await route.model.doGenerate({ prompt })
  expect(result).toMatchObject({
    finishReason: 'content-filter',
    content: [],
    usage: { cachedInputTokens: 4, reasoningTokens: 2 },
  })
})

test('Go and Console presets keep endpoints, credentials, and session affinity separate', async () => {
  const requests = emulateProvider()
  const env = {
    OPENCODE_API_KEY: 'console-fixture',
    OPENCODE_GO_API_KEY: 'legacy-fixture',
  }
  const options = [
    [
      'opencode-go',
      'opencode-go/kimi-k3',
      'chat-completions',
      'https://opencode.ai/inference/go/openai/v1/chat/completions',
      'console-fixture',
      true,
    ],
    [
      'opencode-go',
      'opencode-go/kimi-k3#responses',
      'responses',
      'https://opencode.ai/inference/go/openai/v1/responses',
      'console-fixture',
      true,
    ],
    [
      'opencode-go',
      'opencode-go-anthropic/minimax-m3',
      'anthropic-messages',
      'https://opencode.ai/inference/go/anthropic/v1/messages',
      'console-fixture',
      true,
    ],
    [
      'opencode-go-legacy',
      'opencode-go-legacy/grok-4.6',
      'responses',
      'https://opencode.ai/zen/go/v1/responses',
      'legacy-fixture',
      true,
    ],
    [
      'opencode-console',
      'opencode-console/gpt-5.6-luna#responses',
      'responses',
      'https://opencode.ai/inference/openai/v1/responses',
      'console-fixture',
      false,
    ],
  ] as const
  for (const [preset, model, api, endpoint, key, affinity] of options) {
    const route = await getAdapter(
      OPENBUFF_PROVIDER_PRESETS[preset].config,
      model,
      undefined,
      env,
      'fixture-session',
    )
    expect(route.apiProtocol).toBe(api)
    await route.model.doGenerate({
      prompt,
      headers: { authorization: 'ignored', 'x-opencode-session': 'ignored' },
    })
    const wire = requests.at(-1)!
    expect(wire.url).toBe(endpoint)
    expect(wire.redirect).toBe('error')
    expect(wire.headers.get('authorization')).toBe(`Bearer ${key}`)
    expect(wire.headers.get('x-api-key')).toBeNull()
    expect(wire.headers.get('x-opencode-session')).toBe(
      affinity ? 'fixture-session' : null,
    )
    expect(wire.headers.get('user-agent') === 'openbuff').toBe(affinity)
  }
})

test('Go names and endpoint substrings on unrelated routes do not activate Responses or Go headers', async () => {
  const requests = emulateProvider()
  for (const id of ['opencode-go', 'opencode-go-pretender', 'unrelated']) {
    const route = await getAdapter(
      {
        providers: {
          [id]: openAI({
            baseURL: 'https://fixture.invalid/opencode.ai/zen/go/v1',
            models: ['grok-4.6'],
          }),
        },
      },
      `${id}/grok-4.6`,
      undefined,
      {},
      'private-session',
    )
    expect(route.apiProtocol).toBe('chat-completions')
    await route.model.doGenerate({ prompt })
    const wire = requests.at(-1)!
    expect(wire.url).toBe(
      'https://fixture.invalid/opencode.ai/zen/go/v1/chat/completions',
    )
    expect(wire.headers.get('x-opencode-session')).toBeNull()
  }
  const legacy = openAI({
    baseURL: 'https://opencode.ai/zen/go/v1',
    apiKeyEnv: 'LEGACY_KEY',
    models: [],
  })
  await expect(
    getAdapter({ providers: { 'opencode-go': legacy } }, 'other/grok-4.6'),
  ).rejects.toThrow('could not route')
  await expect(
    getAdapter(
      { providers: { 'opencode-go': legacy } },
      'opencode-go/grok-4.6',
    ),
  ).rejects.toThrow('Missing environment variable')
  expect(requests).toHaveLength(3)
})

test('exact endpoint URLs retain query parameters and reject conflicting protocols or userinfo', async () => {
  const requests = emulateProvider()
  const config = (baseURL: string) => ({
    providers: { proxy: { ...both, baseURL } },
  })
  const route = await getAdapter(
    config('https://fixture.invalid/v2/responses?api-version=v3'),
    'proxy/alias#responses',
  )
  await route.model.doGenerate({ prompt })
  expect(requests[0]?.url).toBe(
    'https://fixture.invalid/v2/responses?api-version=v3',
  )
  await expect(
    getAdapter(
      config('https://fixture.invalid/v2/responses'),
      'proxy/alias#chat-completions',
    ),
  ).rejects.toThrow('selected API protocol')
  await expect(
    getAdapter(
      config('https://user:private@fixture.invalid/v2'),
      'proxy/alias#responses',
    ),
  ).rejects.toThrow('without user information')
  expect(requests).toHaveLength(1)
})

test('concrete candidates pin account, model capabilities and API; no implicit vision or OAuth backup', async () => {
  const requests = emulateProvider()
  const snapshot = capture(
    {
      defaultModel: 'other/alias',
      modes: { default: 'other/alias' },
      visionModel: 'other/alias',
      failoverModels: ['other/alias'],
      providers: {
        proxy: {
          ...both,
          accounts: {
            primary: { apiKeyEnv: 'PINNED_KEY' },
            unused: { apiKeyEnv: 'MISSING_KEY' },
          },
          defaultCapabilities: {
            input: { image: false },
            context: { windowTokens: 125000 },
          },
        },
        other: openAI({ defaultCapabilities: { input: { image: true } } }),
        codex: { type: 'chatgpt-oauth', models: ['gpt-5.5'] },
      },
      routes: {
        pinned: {
          candidates: [
            {
              provider: 'proxy',
              model: 'alias',
              api: 'responses',
              account: 'primary',
            },
            { provider: 'codex', model: 'gpt-5.5' },
          ],
        },
      },
    },
    { environment: { PINNED_KEY: 'pinned-fixture' } },
  )
  const loadedConfig = getCapturedProviderConfig(snapshot)
  const [selected, oauth] = resolveProviderRoutePlan({
    model: 'route:pinned',
    loadedConfig,
  }).candidates
  const params = {
    apiKey: '',
    providerContext: createProviderHostContext(snapshot),
    agentId: 'base2',
    model: 'other/alias',
  }
  const result = await getModelForRequest({
    ...params,
    routeCandidate: selected,
  })
  if (typeof result.model === 'string')
    throw new Error('Expected a model adapter')
  expect(result).toMatchObject({
    providerId: 'proxy',
    apiProtocol: 'responses',
    effectiveModel: 'proxy/alias',
    contextWindowTokens: 125000,
  })
  await result.model.doGenerate({
    prompt,
    headers: { authorization: 'ignored' },
    providerOptions: { proxy: { stream: true } },
  })
  expect(requests[0]?.headers.get('authorization')).toBe(
    'Bearer pinned-fixture',
  )
  expect(requests[0]?.body).toMatchObject({
    model: 'upstream/model',
    stream: false,
  })
  await expect(
    getModelForRequest({
      ...params,
      routeCandidate: selected,
      requiresVision: true,
    }),
  ).rejects.toMatchObject({ code: 'provider_route_excluded' })
  await expect(
    getModelForRequest({
      ...params,
      routeCandidate: oauth,
      skipChatGptOAuth: true,
    }),
  ).rejects.toMatchObject({ code: 'provider_route_excluded' })
  expect(requests).toHaveLength(1)
})
