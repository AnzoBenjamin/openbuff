import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, test } from 'bun:test'
import { tool } from 'ai'
import { z } from 'zod/v4'
import { userMessage } from '@codebuff/common/util/messages'

import { promptAiSdk, promptAiSdkStream, promptAiSdkStructured } from '../impl/llm'
import type { LlmHostDeps } from '../impl/llm'
import type { StreamChunk } from '@codebuff/common/types/contracts/llm'
import type { SpendingPolicy } from '@codebuff/common/types/request-admission'
import { createProviderHostContext, loadHostConfigSnapshot, nodeConfigReadFs } from '../host-config'
import { RETRY_POLICY } from '../retry-config'
import { createRequestAdmissionStore } from '../services/request-admission-store'
import { providerContextFor, silentLogger } from './fixtures/fake-llm-server'

const cleanups: Array<() => unknown> = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })

const usage = { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 }
const toolCall = (label: string) => ({ id: `tool_${label}`, index: 0, type: 'function', function: { name: 'note', arguments: JSON.stringify({ label }) } })
const delta = (data: unknown, finish_reason: string | null = null) => ({
  id: 'fixture', model: 'same', choices: [{ index: 0, delta: data, finish_reason }],
})
const sse = (...frames: unknown[]) => frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'
const eventStream = (...frames: unknown[]) => new Response(sse(...frames), { headers: { 'content-type': 'text/event-stream' } })
const failure = (status: number, code = 'server_error', headers?: Record<string, string>, message = 'fixture fault') =>
  Response.json({ error: { code, message } }, { status, headers })
const healthy = (stream: boolean, text = '{"ok":true}') => stream
  ? eventStream(delta({ role: 'assistant', content: text }), delta({}, 'stop'), { id: 'fixture', choices: [], usage })
  : Response.json({ id: 'fixture', model: 'same', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage })

const preset = (provider: string, options: object = {}) => ({
  type: 'openai-compatible', baseURL: `https://${provider}.retry.invalid/v1`,
  models: ['same'], defaultCapabilities: {
    context: { windowTokens: 8192, outputTokens: 1024 },
    pricing: { currency: 'USD', inputPerMillionTokens: 3, outputPerMillionTokens: 9 },
  }, ...options,
})
const target = (provider: string, account?: string) => ({ provider, model: 'same', ...(account ? { account } : {}) })
const defaultConfig = {
  defaultModel: 'route:retry',
  providers: { primary: preset('primary'), backup: preset('backup') },
  routes: { retry: { candidates: [target('primary'), target('backup')] } },
}

type WireAttempt = { provider: string; body: Record<string, unknown>; headers: Headers; signal?: AbortSignal | null }
function fixture(
  respond: (row: WireAttempt, index: number) => Response | Promise<Response>,
  config: unknown = defaultConfig,
  credentialEnvironment: Record<string, string> = {},
) {
  const provider = providerContextFor(config)
  cleanups.push(provider.cleanup)
  const requests: WireAttempt[] = []
  const original = globalThis.fetch
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (!url.hostname.endsWith('.retry.invalid') && url.hostname !== 'chatgpt.com') throw new Error(`Unexpected fixture request host: ${url.hostname}`)
    const row = { provider: url.hostname.split('.')[0], body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers), signal: init?.signal }
    requests.push(row)
    return respond(row, requests.length - 1)
  }, { preconnect: original.preconnect }) as typeof fetch
  cleanups.push(() => { globalThis.fetch = original })
  const captured = loadHostConfigSnapshot({ fs: nodeConfigReadFs,
    inputs: { ...provider.context.snapshot.inputs, environment: credentialEnvironment },
  })
  if (captured.status !== 'complete') throw new Error(captured.cause)
  const deps: LlmHostDeps = { providerContext: createProviderHostContext(captured.snapshot) }
  return { requests, deps }
}

function input(overrides: Partial<Parameters<typeof promptAiSdkStream>[0]> = {}): Parameters<typeof promptAiSdkStream>[0] {
  return {
    apiKey: '', runId: 'retry-wire', userId: undefined, userInputId: 'retry-wire',
    fingerprintId: 'retry-wire', clientSessionId: 'retry-wire',
    logger: silentLogger, trackEvent() {}, sendAction() {},
    signal: new AbortController().signal, messages: [userMessage({ content: 'fixture prompt' })],
    retryPolicy: { ...RETRY_POLICY, maxRetries: 0 },
    ...overrides,
  }
}

async function drain(params: Parameters<typeof promptAiSdkStream>[0], deps: LlmHostDeps) {
  const chunks = []
  for await (const chunk of promptAiSdkStream(params, deps)) chunks.push(chunk)
  return chunks
}

const providers = (requests: WireAttempt[]) => requests.map(({ provider }) => provider)

function spend(deps: LlmHostDeps) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-retry-'))
  cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }))
  const store = createRequestAdmissionStore({ directory })
  const policy: SpendingPolicy = {
    mode: 'estimated-capped', currency: 'USD', capCents: 10,
    estimator: { id: 'one-slot', reservationCents: 1, maxConcurrentAttempts: 1 },
  }
  store.initialize({ authorityId: 'retry-authority', policy })
  return {
    snapshot: () => store.snapshot('retry-authority'),
    deps: { ...deps, requestAdmission: store },
    options: { requestAdmissionAuthorityId: 'retry-authority', spendingPolicy: policy },
  }
}

describe('provider retry coordinator (configured adapters, intercepted fetch)', () => {
  test.each(['stream', 'text', 'object'] as const)('503 switches before commit for %s and settles spend in sequence', async (kind) => {
    const { deps, requests } = fixture((row) => row.provider === 'primary' ? failure(503) : healthy(Boolean(row.body.stream)))
    const admission = spend(deps)
    const params = input({ ...admission.options, maxOutputTokens: 123 })
    if (kind === 'stream') expect(await drain(params, admission.deps)).toContainEqual({ type: 'text', text: '{"ok":true}' })
    if (kind === 'text') expect(await promptAiSdk(params as Parameters<typeof promptAiSdk>[0], admission.deps)).toMatchObject({ value: '{"ok":true}' })
    if (kind === 'object') expect(await promptAiSdkStructured({ ...params, maxTokens: 123, schema: z.object({ ok: z.boolean() }) }, admission.deps)).toMatchObject({ value: { ok: true } })
    expect(providers(requests)).toEqual(['primary', 'backup'])
    expect(requests.map(({ body }) => [body.model, body.max_tokens])).toEqual([['same', 123], ['same', 123]])
    expect(admission.snapshot()).toMatchObject({ activeAttempts: 0, attempts: [
      { provider: 'primary', state: 'held-inactive', incompleteReason: 'provider-error' },
      { provider: 'backup', state: 'reconciled' },
    ] })
  })

  test('same endpoint but a different account receives no caller credentials or route-specific options', async () => {
    const { deps, requests } = fixture((row, index) => index === 0 ? failure(503) : healthy(Boolean(row.body.stream)), {
      ...defaultConfig,
      providers: { primary: preset('primary', { accounts: { a: { apiKeyEnv: 'RETRY_A' }, b: { apiKeyEnv: 'RETRY_B' } } }) },
      routes: { retry: { candidates: [target('primary', 'a'), target('primary', 'b')] } },
    }, { RETRY_A: 'fixture-a', RETRY_B: 'fixture-b' })
    await drain(input({ headers: { 'x-owner-token': 'opaque-primary', 'accept-language': 'en-GB' },
      providerOptions: { primary: { arbitrary_profile_option: 'primary-only' } },
    }), deps)
    expect(requests.map(({ headers }) => headers.get('authorization'))).toEqual(['Bearer fixture-a', 'Bearer fixture-b'])
    expect(requests.map(({ headers }) => headers.get('x-owner-token'))).toEqual(['opaque-primary', null])
    expect(requests.map(({ headers }) => headers.get('accept-language'))).toEqual(['en-GB', 'en-GB'])
    expect(requests.map(({ body }) => body.arbitrary_profile_option)).toEqual(['primary-only', undefined])
  })

  test.each([429, 402] as const)('rate/quota %i skips the same quota group and missing key before a distinct healthy account', async (status) => {
    const { deps, requests } = fixture((row) => row.provider === 'primary'
      ? failure(status, status === 429 ? 'rate_limit_exceeded' : 'insufficient_quota', { 'retry-after': '300' }) : healthy(true), {
      ...defaultConfig,
      providers: {
        primary: preset('primary', { accounts: { a: { apiKeyEnv: 'RETRY_A', quotaGroup: 'cohort' } } }),
        sameQuota: preset('same-quota', { accounts: { b: { apiKeyEnv: 'RETRY_B', quotaGroup: 'cohort' } } }),
        missing: preset('missing', { apiKeyEnv: 'RETRY_MISSING' }),
        backup: preset('backup', { apiKeyEnv: 'RETRY_BACKUP' }),
        dormant: preset('dormant', { apiKeyEnv: 'RETRY_DORMANT' }),
      },
      routes: { retry: { candidates: [target('primary', 'a'), target('sameQuota', 'b'), target('missing'), target('backup'), target('dormant')] } },
    }, { RETRY_A: 'fixture-a', RETRY_B: 'fixture-b', RETRY_BACKUP: 'fixture-backup' })
    const statuses: object[] = []
    const admission = spend(deps)
    const sleeps: number[] = []
    await drain(input({ ...admission.options, retrySleep: async (ms) => { sleeps.push(ms) },
      sendAction({ action }) { if (action.type === 'response-chunk' && typeof action.chunk !== 'string' && action.chunk.type === 'provider_status') statuses.push(action.chunk) },
    }), admission.deps)
    expect(providers(requests)).toEqual(['primary', 'backup'])
    expect(sleeps).toEqual([])
    expect(admission.snapshot()?.attempts).toHaveLength(2)
    expect(statuses[0]).toMatchObject({ status: 'failover', statusCode: status, providerId: 'primary', apiProtocol: 'chat-completions', attemptId: expect.any(String), candidateId: expect.any(String) })
    expect(statuses[1]).toMatchObject({ status: 'failover', providerId: 'missing' })
  })

  test('a named backup serves following steps without calling a quota-cooled primary early', async () => {
    const { deps, requests } = fixture((row, index) => index === 0
      ? failure(429, 'rate_limit_exceeded', { 'retry-after': '300' }) : healthy(Boolean(row.body.stream)))
    await drain(input(), deps)
    await drain(input({ userInputId: 'retry-wire-next-generation' }), deps)
    expect(providers(requests)).toEqual(['primary', 'backup', 'backup'])
  })

  test('named Retry-After is never clamped into an early retry', async () => {
    const { deps, requests } = fixture(() => failure(429, 'rate_limit_exceeded', { 'retry-after': '300' }), {
      ...defaultConfig, routes: { retry: { candidates: [target('primary')] } },
    })
    const sleeps: number[] = []
    await expect(drain(input({ retryPolicy: RETRY_POLICY, retrySleep: async (ms) => { sleeps.push(ms) } }), deps)).rejects.toMatchObject({ statusCode: 429 })
    expect(requests).toHaveLength(1)
    expect(sleeps).toEqual([])
  })

  test.each([408, 'transport', 'model_not_found'] as const)('%s switches before visible output', async (fault) => {
    const { deps, requests } = fixture((row) => {
      if (row.provider !== 'primary') return healthy(true)
      if (fault === 'transport') throw Object.assign(new Error('Unable to connect'), { code: 'ECONNREFUSED' })
      return fault === 408 ? failure(408, 'request_timeout') : failure(404, fault)
    })
    await drain(input(), deps)
    expect(providers(requests)).toEqual(['primary', 'backup'])
  })

  test.each([[404, 'not_found'], [403, 'permission_denied'], [400, 'validation_error'], [503, 'content_filter']] as const)('%i %s is terminal', async (status, code) => {
    const { deps, requests } = fixture(() => failure(status, code))
    await expect(drain(input(), deps)).rejects.toBeDefined()
    expect(providers(requests)).toEqual(['primary'])
  })

  test('a precise auth failure demotes only the failed account, not another profile on that endpoint', async () => {
    const { deps, requests } = fixture((row) => row.headers.get('authorization') === 'Bearer revoked'
      ? failure(403, 'invalid_api_key') : healthy(true), {
      ...defaultConfig,
      providers: { primary: preset('primary', { accounts: { a: { apiKeyEnv: 'RETRY_A' }, b: { apiKeyEnv: 'RETRY_B' } } }) },
      routes: { retry: { candidates: [target('primary', 'a'), target('primary', 'b')] } },
    }, { RETRY_A: 'revoked', RETRY_B: 'live' })
    await drain(input(), deps)
    await drain(input({ headers: { 'x-primary-only': 'private' } }), deps)
    expect(requests.map(({ headers }) => headers.get('authorization'))).toEqual(['Bearer revoked', 'Bearer live', 'Bearer live'])
    expect(requests.at(-1)?.headers.get('x-primary-only')).toBeNull()
  })

  test('inline tool effects and SDK tool observers run only on the validated winner', async () => {
    const { deps, requests } = fixture((row) => row.provider === 'primary'
      ? eventStream(delta({ tool_calls: [toolCall('failed')] }), { error: { status: 503, code: 'overloaded_error', message: 'offline test' } })
      : eventStream(delta({ tool_calls: [toolCall('winner')] }), delta({}, 'tool_calls'), { choices: [], usage }))
    const effects: string[] = []
    const observed: string[] = []
    const note = tool({ inputSchema: z.object({ label: z.string() }), execute: async ({ label }) => { effects.push(label); return label } })
    const chunks = await drain(input({ tools: { note }, onChunk({ chunk }) { if (chunk.type === 'tool-call') observed.push(chunk.toolCallId) } }), deps)
    expect(providers(requests)).toEqual(['primary', 'backup'])
    expect(effects).toEqual(['winner'])
    expect(observed).toEqual(['tool_winner'])
    expect(chunks.filter((chunk) => chunk.type === 'tool-call').map((chunk) => chunk.toolCallId)).toEqual(['tool_winner'])
  })

  test.each(['content_filter', 'error'] as const)('finish %s cannot release buffered policy-blocked tools', async (reason) => {
    const { deps, requests } = fixture(() => eventStream(delta({ tool_calls: [toolCall('forbidden')] }), delta({}, reason)))
    const calls: string[] = []
    const emitted: StreamChunk[] = []
    const note = tool({ inputSchema: z.object({ label: z.string() }), execute: async ({ label }) => { calls.push(label) } })
    const generation = (async () => {
      for await (const chunk of promptAiSdkStream(input({ tools: { note } }), deps)) emitted.push(chunk)
    })()
    await expect(generation).rejects.toMatchObject({ code: reason === 'error' ? 'provider_finish_error' : 'provider_content_policy' })
    expect(calls).toEqual([])
    expect(emitted).toEqual([])
    expect(providers(requests)).toEqual(['primary'])
  })

  test('a visible text prefix commits even if a later stream event is retryable', async () => {
    const { deps, requests } = fixture(() => eventStream(delta({ content: 'partial' }), { error: { status: 503, message: 'offline test' } }))
    const output: string[] = []
    await expect((async () => {
      for await (const chunk of promptAiSdkStream(input(), deps)) if (chunk.type === 'text') output.push(chunk.text)
    })()).rejects.toBeDefined()
    expect(output).toEqual(['partial'])
    expect(providers(requests)).toEqual(['primary'])
  })

  test('deadline composes with cancellation and stops an uncooperative fetch before another route', async () => {
    const { deps, requests } = fixture(() => new Promise(() => {}))
    const started = performance.now()
    await expect(drain(input({ retryPolicy: { ...RETRY_POLICY, maxElapsedMs: 120 } }), deps)).rejects.toMatchObject({ code: 'provider_deadline' })
    expect(performance.now() - started).toBeLessThan(1000)
    expect(providers(requests)).toEqual(['primary'])
    expect(requests[0].signal?.aborted).toBe(true)

    const abort = new AbortController()
    const reason = new DOMException('caller cancelled', 'AbortError')
    const pending = promptAiSdk(input({ abortSignal: abort.signal }) as Parameters<typeof promptAiSdk>[0], deps)
    setTimeout(() => abort.abort(reason), 15)
    await expect(pending).rejects.toBe(reason)
    expect(providers(requests)).toEqual(['primary', 'primary'])
    expect(requests[1].signal?.aborted).toBe(true)
  })

  test('iterator return closes the attempt and holds uncertain spend', async () => {
    const { deps, requests } = fixture(() => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta({ content: 'visible' }))}\n\n`)) },
    }), { headers: { 'content-type': 'text/event-stream' } }))
    const admission = spend(deps)
    const stream = promptAiSdkStream(input(admission.options), admission.deps)
    expect((await stream.next()).value).toEqual({ type: 'text', text: 'visible' })
    await stream.return({ aborted: true, reason: 'fixture' } as never)
    expect(requests[0].signal?.aborted).toBe(true)
    expect(admission.snapshot()).toMatchObject({ activeAttempts: 0, attempts: [{ state: 'held-inactive', incompleteReason: 'cancelled' }] })
  })

  test('runtime overflow repair retains the original attempt allowance and reports the actual route', async () => {
    const { deps, requests } = fixture((_row, index) => index === 0
      ? failure(400, 'context_length_exceeded', undefined, 'maximum context length is 8192 tokens') : healthy(true))
    const admission = spend(deps)
    const capabilities: unknown[] = []
    const params = input({ ...admission.options, requestRepairId: 'same-step', contextOverflowRecoveryOwner: 'agent-runtime',
      retryPolicy: { ...RETRY_POLICY, maxRetries: 3, maxTotalAttempts: 1 }, onModelRouteResolved: (value) => capabilities.push(value),
    })
    await expect(drain(params, admission.deps)).rejects.toMatchObject({ name: 'AgentContextOverflowError' })
    await expect(drain(params, admission.deps)).rejects.toThrow('attempt allowance exhausted')
    expect(capabilities).toEqual([expect.objectContaining({ contextWindowTokens: 8192, supportsTools: true })])
    expect(providers(requests)).toEqual(['primary'])
    expect(admission.snapshot()?.attempts).toHaveLength(1)
  })
})
