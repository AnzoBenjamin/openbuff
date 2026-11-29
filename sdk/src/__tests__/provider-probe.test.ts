import { expect, test } from 'bun:test'

import { probeProviderRoute } from '../provider-probe'
import { providerContextFor, startFakeLlmServer } from './fixtures/fake-llm-server'

function fixture(spending?: unknown) {
  const server = startFakeLlmServer()
  const { context, cleanup } = providerContextFor({
    ...(spending === undefined ? {} : { spending }),
    defaultModel: 'fixture/model',
    providers: { fixture: { type: 'openai-compatible', baseURL: server.baseURL + '/v1', models: ['model'] } },
  })
  return { server, snapshot: context.snapshot, close: () => { server.stop(); cleanup() } }
}

test('inference probe sends one fixed prompt without repository content and returns no generated text', async () => {
  const f = fixture()
  try {
    const result = await probeProviderRoute({ model: 'fixture/model', snapshot: f.snapshot })
    expect(result).toMatchObject({ status: 'verified', provider: 'fixture', api: 'chat-completions' })
    expect(f.server.requests).toHaveLength(1)
    expect(f.server.requests[0]!.body.messages).toEqual([{ role: 'user', content: 'Reply with OK.' }])
    expect(f.server.requests[0]!.body.tools).toBeUndefined()
    expect(result).not.toHaveProperty('text')
  } finally { f.close() }
})

test('inference probe honors cancellation, does not retry or expose provider errors, and refuses capped spending', async () => {
  const f = fixture()
  const capped = fixture({ mode: 'strict-capped', capCents: 1, currency: 'USD' })
  try {
    expect(await probeProviderRoute({ model: 'fixture/model', snapshot: f.snapshot, signal: AbortSignal.abort() })).toEqual({ status: 'cancelled' })
    expect(f.server.requests).toHaveLength(0)
    expect(await probeProviderRoute({ model: 'fixture/model', snapshot: capped.snapshot })).toEqual({ status: 'refused', reason: 'capped-spending' })
    expect(capped.server.requests).toHaveLength(0)
    f.server.script.push({ kind: 'status', status: 503, body: { error: { message: 'private provider payload' } } })
    const result = await probeProviderRoute({ model: 'fixture/model', snapshot: f.snapshot })
    expect(result).toMatchObject({ status: 'failed' })
    expect(JSON.stringify(result)).not.toContain('private provider payload')
    expect(f.server.requests).toHaveLength(1)
  } finally { f.close(); capped.close() }
})
