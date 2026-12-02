import { expect, spyOn, test } from 'bun:test'

import { createAnthropicCacheAttempt } from '../anthropic-cache-checkpoints'

type Block = Record<string, unknown> & {
  cache_control?: { type: string; ttl?: string }
}

const native = 'anthropic-messages'
const router = 'openrouter-chat'
const route = 'provider-a'
const ephemeral = { type: 'ephemeral' }
const longTtl = { ...ephemeral, ttl: '1h' }
const text = (text: string, cache_control?: Block['cache_control']): Block =>
  cache_control ? { type: 'text', text, cache_control } : { type: 'text', text }

function history(distance: number) {
  const first = text('stable history', distance === 0 ? ephemeral : undefined)
  const blocks = [
    first,
    ...Array.from({ length: distance }, (_, i) =>
      text(`later text ${i}`, i === distance - 1 ? ephemeral : undefined),
    ),
  ]
  return {
    first,
    blocks,
    body: { messages: [{ role: 'user', content: blocks }] },
  }
}

function store(scope: string, body = history(0).body) {
  const attempt = createAnthropicCacheAttempt(native, scope)
  attempt.prepare(body, route)
  attempt.commit()
}

test('bridges 20 new blocks but not 19 (the breakpoint itself is position one)', () => {
  store('native-lookback')
  const within = history(19)
  createAnthropicCacheAttempt(native, 'native-lookback').prepare(
    within.body,
    route,
  )
  expect(within.first.cache_control).toBeUndefined()

  const beyond = history(20)
  const before = structuredClone(beyond.body)
  createAnthropicCacheAttempt(native, 'native-lookback').prepare(
    beyond.body,
    route,
  )
  expect(beyond.first.cache_control).toEqual(ephemeral)
  before.messages[0]!.content[0]!.cache_control = ephemeral
  expect(beyond.body).toEqual(before)
})

test('matches role, ordered tools, system, request options and earlier content, but ignores slot markers', () => {
  const request = (distance: number) => {
    const { body, first } = history(distance)
    return {
      first,
      body: {
        ...body,
        model: 'claude-a',
        tool_choice: { type: 'auto' },
        thinking: { type: 'enabled', budget_tokens: 2048 },
        provider: { order: ['provider-a'] },
        tools: [
          {
            name: 'one',
            input_schema: { properties: { cache_control: { type: 'string' } } },
          },
          { name: 'two', input_schema: {} },
        ],
        system: [
          text('stable instructions', distance === 0 ? ephemeral : longTtl),
        ],
      },
    }
  }
  store('prefix-identity', request(0).body)
  const matching = request(21)
  createAnthropicCacheAttempt(native, 'prefix-identity').prepare(
    matching.body,
    route,
  )
  expect(matching.first.cache_control).toEqual(ephemeral)
  expect(matching.body.system[0]?.cache_control).toEqual(longTtl)

  const changes: Array<(input: ReturnType<typeof request>) => void> = [
    ({ first }) => {
      first.text = 'edited history'
    },
    ({ body }) => {
      body.messages[0]!.role = 'assistant'
    },
    ({ body }) => {
      body.system[0]!.text = 'edited instructions'
    },
    ({ body }) => {
      body.tools.reverse()
    },
    ({ body }) => {
      body.tools[0]!.input_schema.properties!.cache_control.type = 'number'
    },
    ({ body }) => {
      body.model = 'claude-b'
    },
    ({ body }) => {
      body.tool_choice.type = 'any'
    },
    ({ body }) => {
      body.thinking.budget_tokens = 4096
    },
    ({ body }) => {
      body.provider.order = ['provider-b']
    },
  ]
  for (const change of changes) {
    const changed = request(21)
    change(changed)
    createAnthropicCacheAttempt(native, 'prefix-identity').prepare(
      changed.body,
      route,
    )
    expect(changed.first.cache_control).toBeUndefined()
  }
})

test('counts native thinking blocks and can bridge a native tool result without changing its payload', () => {
  const request = (changed: boolean, extended: boolean) => {
    const result: Block = {
      type: 'tool_result',
      tool_use_id: 'call',
      content: [
        {
          type: 'text',
          text: 'result',
          cache_control: changed ? 'different' : 'payload',
        },
      ],
      ...(extended ? {} : { cache_control: ephemeral }),
    }
    const messages = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call', name: 'read', input: {} }],
      },
      { role: 'user', content: [result] },
    ]
    if (extended) {
      messages.push(
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'private', signature: 'signature' },
            text('reply'),
          ],
        },
        {
          role: 'user',
          content: [
            ...Array.from({ length: 18 }, (_, i) => text(`block ${i}`)),
            text('latest', ephemeral),
          ],
        },
      )
    }
    return { result, body: { messages } }
  }
  const scope = 'native-tool-result'
  // The result's nested cache_control is ordinary payload, not a cache slot.
  const old = createAnthropicCacheAttempt(native, scope)
  old.prepare(request(false, false).body, route)
  old.commit()

  const changed = request(true, true)
  createAnthropicCacheAttempt(native, scope).prepare(changed.body, route)
  expect(changed.result.cache_control).toBeUndefined()
  const matched = request(false, true)
  createAnthropicCacheAttempt(native, scope).prepare(matched.body, route)
  expect(matched.result).toEqual({ ...request(false, false).result })
})

test('counts individual OpenRouter calls, reasoning and tool results without converting envelopes', () => {
  const scope = 'router-lookback'
  const baseline = createAnthropicCacheAttempt(router, scope)
  baseline.prepare(history(0).body, route)
  baseline.commit()

  const request = (toolCalls: number) => {
    const first = text('stable history')
    const callIds = Array.from({ length: toolCalls }, (_, i) => `call_${i}`)
    return {
      first,
      body: {
        messages: [
          { role: 'user', content: [first] },
          {
            role: 'assistant',
            content: null,
            reasoning_content: 'thinking',
            tool_calls: callIds.map((id) => ({
              id,
              type: 'function',
              function: { name: 'read', arguments: '{ "p": 1 }' },
            })),
          },
          ...callIds.map((id) => ({
            role: 'tool',
            tool_call_id: id,
            content: 'result',
          })),
          { role: 'user', content: [text('latest', ephemeral)] },
        ],
      },
    }
  }
  const within = request(8) // 8 calls + 8 results + 1 reasoning + 2 text = 19
  within.body.messages.at(-1)!.content = [
    text('extra'),
    text('latest', ephemeral),
  ]
  createAnthropicCacheAttempt(router, scope).prepare(within.body, route)
  expect(within.first.cache_control).toBeUndefined()
  const beyond = request(9) // 9 calls + 9 results + 1 reasoning + 1 text = 20
  const after = structuredClone(beyond.body)
  after.messages[0]!.content = [text('stable history', ephemeral)]
  createAnthropicCacheAttempt(router, scope).prepare(beyond.body, route)
  expect(beyond.body).toEqual(after)
})

test('does not bridge when caller markers use all four slots or require a later one-hour TTL', () => {
  const request = (distance: number) => {
    const next = history(distance)
    return {
      ...next,
      body: {
        ...next.body,
        tools: [{ name: 'read', input_schema: {}, cache_control: longTtl }],
        system: [text('instructions', ephemeral)],
      },
    }
  }
  store('wire-marker-limit', request(0).body)
  const spare = request(21)
  createAnthropicCacheAttempt(native, 'wire-marker-limit').prepare(
    spare.body,
    route,
  )
  expect(spare.first.cache_control).toEqual(ephemeral)

  const saturated = request(21)
  saturated.blocks[1]!.cache_control = ephemeral
  const before = structuredClone(saturated.body)
  createAnthropicCacheAttempt(native, 'wire-marker-limit').prepare(
    saturated.body,
    route,
  )
  expect(saturated.body).toEqual(before)

  const longLater = request(21)
  longLater.blocks.at(-1)!.cache_control = longTtl
  createAnthropicCacheAttempt(native, 'wire-marker-limit').prepare(
    longLater.body,
    route,
  )
  expect(longLater.first.cache_control).toBeUndefined()
  expect(longLater.blocks.at(-1)?.cache_control).toEqual(longTtl)
})

test('does not add a redundant bridge if an intermediate marker covers the prior write', () => {
  const scope = crypto.randomUUID()
  store(scope)
  const next = history(25)
  next.blocks[19]!.cache_control = ephemeral
  createAnthropicCacheAttempt(native, scope).prepare(next.body, route)
  expect(next.first.cache_control).toBeUndefined()
})

test('marks a standalone system block even without a conversation identity', () => {
  const system = text('Stable system option')
  createAnthropicCacheAttempt(native).prepare(
    { ...history(0).body, system: [system] },
    route,
  )
  expect(system.cache_control).toEqual(ephemeral)
})

test('only schedules against a marked history boundary; an unmarked tail cannot move it', () => {
  const scope = 'history-marker-bound'
  store(scope)
  const next = history(22)
  delete next.blocks.at(-1)!.cache_control
  next.blocks[1]!.cache_control = ephemeral
  createAnthropicCacheAttempt(native, scope).prepare(next.body, route)
  expect(next.first.cache_control).toBeUndefined()
})

test('an uncommitted attempt neither writes a checkpoint nor replaces a successful one', () => {
  const scope = crypto.randomUUID()
  createAnthropicCacheAttempt(native, scope).prepare(history(0).body, route)
  const noCheckpoint = history(21)
  createAnthropicCacheAttempt(native, scope).prepare(noCheckpoint.body, route)
  expect(noCheckpoint.first.cache_control).toBeUndefined()

  store(scope)
  createAnthropicCacheAttempt(native, scope).prepare(history(1).body, route)
  const stillCommitted = history(22)
  createAnthropicCacheAttempt(native, scope).prepare(stillCommitted.body, route)
  expect(stillCommitted.first.cache_control).toEqual(ephemeral)
  expect(stillCommitted.blocks[1]?.cache_control).toBeUndefined()
})

test('isolates protocol, final route and configured scope; unscoped attempts do not share state', () => {
  store('isolated')
  const noScope = createAnthropicCacheAttempt(native)
  noScope.prepare(history(0).body, route)
  noScope.commit()
  const checks = [
    { attempt: createAnthropicCacheAttempt(router, 'isolated'), route },
    {
      attempt: createAnthropicCacheAttempt(native, 'isolated'),
      route: 'provider-b',
    },
    { attempt: createAnthropicCacheAttempt(native, 'different-scope'), route },
    { attempt: createAnthropicCacheAttempt(native), route },
  ]
  for (const { attempt, route } of checks) {
    const next = history(21)
    attempt.prepare(next.body, route)
    expect(next.first.cache_control).toBeUndefined()
  }
})

test('an older response completing late cannot overwrite a newer committed boundary', () => {
  const scope = 'out-of-order'
  const old = createAnthropicCacheAttempt(native, scope)
  old.prepare(history(0).body, route)
  store(scope, history(1).body)
  old.commit()

  const next = history(22)
  createAnthropicCacheAttempt(native, scope).prepare(next.body, route)
  expect(next.first.cache_control).toBeUndefined()
  expect(next.blocks[1]?.cache_control).toEqual(ephemeral)
})

test('bounds retained scopes without letting a late response resurrect an evicted checkpoint', () => {
  const scope = 'evicted'
  const old = createAnthropicCacheAttempt(native, scope)
  old.prepare(history(0).body, route)
  store(scope, history(1).body)
  for (let i = 0; i < 128; i++) store(`cache-churn-${i}`)
  old.commit()

  const gone = history(22)
  createAnthropicCacheAttempt(native, scope).prepare(gone.body, route)
  expect(gone.first.cache_control).toBeUndefined()
  expect(gone.blocks[1]?.cache_control).toBeUndefined()
})

test('does not reuse an expired checkpoint', () => {
  const now = Date.now()
  const clock = spyOn(Date, 'now').mockReturnValue(now)
  try {
    store('expired')
    clock.mockReturnValue(now + 5 * 60 * 1000 + 1)
    const next = history(21)
    createAnthropicCacheAttempt(native, 'expired').prepare(next.body, route)
    expect(next.first.cache_control).toBeUndefined()
  } finally {
    clock.mockRestore()
  }
})
