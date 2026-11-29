import { describe, expect, test } from 'bun:test'

import { isDuckDuckGoBlockedPage } from '../web-search-utils'
import { handleWebSearch } from '../web-search'
import { getInitialAgentState } from '@codebuff/common/types/session-state'
import { createWebSourceObservation } from '@codebuff/common/util/web-source-observation'
import { webSearchParams } from '@codebuff/common/tools/params/tool/web-search'

import type { WebEgressOptions } from '../web-search-utils'
import type { CodebuffToolCall } from '@codebuff/common/tools/list'
import type { Logger } from '@codebuff/common/types/contracts/logger'

/**
 * N04 (web part): a DuckDuckGo bot check or rate limit is reported as a typed
 * `blocked` status, distinct from a real "no results" answer.
 */

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as Logger

// Shape of the page DuckDuckGo serves instead of results when it suspects a bot.
const DDG_ANOMALY_PAGE = `<!DOCTYPE html><html><body>
<div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div>
<div class="anomaly-modal__description">Please complete the following challenge to confirm this search was made by a human.</div>
<form id="challenge-form" action="//duckduckgo.com/anomaly.js?sv=html"></form>
</body></html>`

const DDG_EMPTY_RESULTS_PAGE = `<!DOCTYPE html><html><body>
<div class="no-results">No results.</div></body></html>`

const egressWith = (response: () => Response): WebEgressOptions => ({
  resolveHost: async () => ['52.142.124.215'],
  supportsTlsServerName: true,
  fetchImpl: (async () => response()) as unknown as typeof globalThis.fetch,
})

async function runSearch(egress: WebEgressOptions, now?: () => number) {
  const toolCall: CodebuffToolCall<'web_search'> = {
    toolName: 'web_search',
    toolCallId: 'tc-1',
    input: { query: 'bun test runner', depth: 'standard' } as never,
  }
  const { output } = await handleWebSearch({
    previousToolCallFinished: Promise.resolve(),
    toolCall,
    logger: noopLogger,
    signal: new AbortController().signal,
    agentStepId: 's',
    clientSessionId: 'c',
    fingerprintId: 'f',
    repoId: undefined,
    userInputId: 'u',
    userId: undefined,
    webEgress: egress,
    now,
  })
  return output[0].value as Record<string, unknown>
}

async function runUrlFetch(egress: WebEgressOptions) {
  const toolCall: CodebuffToolCall<'web_search'> = {
    toolName: 'web_search',
    toolCallId: 'tc-fetch',
    input: {
      url: 'https://docs.example.com/guide',
      include_links: true,
      max_links: 10,
    } as never,
  }
  const { output } = await handleWebSearch({
    previousToolCallFinished: Promise.resolve(),
    toolCall,
    logger: noopLogger,
    signal: new AbortController().signal,
    agentStepId: 's',
    clientSessionId: 'c',
    fingerprintId: 'f',
    repoId: undefined,
    userInputId: 'u',
    userId: undefined,
    webEgress: egress,
  })
  return output[0].value as Record<string, unknown>
}

const researchScope = {
  agentStepId: 's',
  clientSessionId: 'c',
  fingerprintId: 'f',
  repoId: undefined,
  userInputId: 'u',
  userId: undefined,
}

describe('research browser routing', () => {
  test('does not accept model-supplied session settings or a mixed browser/search call', () => {
    const schema = webSearchParams.inputSchema
    expect(schema.safeParse({ browser: { type: 'read' } }).success).toBe(true)
    expect(
      schema.safeParse({ browser: { type: 'read', session: 'other' } }).success,
    ).toBe(false)
    expect(
      schema.safeParse({ query: 'test', browser: { type: 'read' } }).success,
    ).toBe(false)
  })

  test('auto falls back to a direct read only for backend unavailability', async () => {
    let fetched = 0
    const result = await handleWebSearch({
      previousToolCallFinished: Promise.resolve(),
      toolCall: {
        toolName: 'web_search',
        toolCallId: 'r1',
        input: { url: 'https://docs.example.com/' },
      } as CodebuffToolCall<'web_search'>,
      logger: noopLogger,
      signal: new AbortController().signal,
      ...researchScope,
      agentTemplate: { id: 'researcher-web' },
      spawnParams: { backend: 'auto' },
      requestClientToolCall: async () => [
        {
          type: 'json',
          value: {
            backend: 'agent-browser',
            status: 'unavailable',
            errorMessage: 'Missing native browser',
          },
        },
      ],
      webEgress: egressWith(() => {
        fetched++
        return new Response('Document evidence')
      }),
    } as Parameters<typeof handleWebSearch>[0])
    expect(fetched).toBe(1)
    expect(result.output[0].value).toMatchObject({
      backend: 'search',
      fallbackReason: 'Missing native browser',
      result: 'Document evidence',
      source: { url: 'https://docs.example.com/', coverage: 'complete' },
    })
  })

  test('search-service backoff does not block an already-known rendered document', async () => {
    const url = 'https://docs.example.com/guide'
    const source = createWebSourceObservation({ url, title: 'Guide', text: 'Observed documentation', backend: 'agent-browser', truncated: false, now: 0 })
    let queries = 0
    let rendered = 0
    const call = (input: { query?: string; url?: string }) => handleWebSearch({
      ...researchScope, userInputId: 'research-backoff-control', previousToolCallFinished: Promise.resolve(),
      toolCall: { toolName: 'web_search', toolCallId: 'research-backoff', input: webSearchParams.inputSchema.parse(input) },
      logger: noopLogger, signal: new AbortController().signal,
      agentTemplate: { id: 'researcher-web' }, agentState: { ...getInitialAgentState(), runId: 'backoff-control' },
      spawnParams: { backend: 'auto' }, now: () => 1000,
      requestClientToolCall: async () => {
        rendered++
        return [{ type: 'json', value: { backend: 'agent-browser', status: 'ok', source } }]
      },
      webEgress: egressWith(() => {
        queries++
        return new Response('Throttled search', { status: 429, headers: { 'Retry-After': '15' } })
      }),
    })
    expect((await call({ query: 'Known guide' })).output[0].value).toMatchObject({ status: 'blocked', retryAfterSeconds: 15 })
    expect((await call({ query: 'Known guide' })).output[0].value).toMatchObject({ status: 'blocked', retryAfterSeconds: 15 })
    expect((await call({ url })).output[0].value).toMatchObject({ status: 'ok', source })
    expect(queries).toBe(1)
    expect(rendered).toBe(1)
  })

  test('an explicitly required browser never silently degrades', async () => {
    const result = await handleWebSearch({
      previousToolCallFinished: Promise.resolve(),
      toolCall: {
        toolName: 'web_search',
        toolCallId: 'r2',
        input: { url: 'https://docs.example.com/' },
      } as CodebuffToolCall<'web_search'>,
      logger: noopLogger,
      signal: new AbortController().signal,
      ...researchScope,
      agentTemplate: { id: 'researcher-web' },
      spawnParams: { backend: 'agent-browser' },
      requestClientToolCall: async () => [
        {
          type: 'json',
          value: {
            backend: 'agent-browser',
            status: 'unavailable',
            errorMessage: 'Missing native browser',
          },
        },
      ],
      webEgress: egressWith(() => {
        throw new Error('must not fall back')
      }),
    } as Parameters<typeof handleWebSearch>[0])
    expect(result.output[0].value).toMatchObject({
      backend: 'agent-browser',
      status: 'unavailable',
    })
  })
})

describe('web_search typed failures (N04)', () => {
  test('a DuckDuckGo anomaly page (HTTP 202) is blocked, with a reason and next step', async () => {
    const value = await runSearch(
      egressWith(() => new Response(DDG_ANOMALY_PAGE, { status: 202 })),
    )
    expect(value.status).toBe('blocked')
    expect(String(value.reason)).toContain('bot-check')
    expect(String(value.nextStep)).toContain('Wait')
    expect(String(value.errorMessage)).not.toContain('No search results')
  })

  test('the anomaly page is blocked even when served with HTTP 200', async () => {
    const value = await runSearch(
      egressWith(() => new Response(DDG_ANOMALY_PAGE, { status: 200 })),
    )
    expect(value.status).toBe('blocked')
  })

  test('HTTP 429 with Retry-After is blocked and carries the delay', async () => {
    const value = await runSearch(
      egressWith(
        () =>
          new Response('rate limited', {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'retry-after': '30' },
          }),
      ),
    )
    expect(value).toMatchObject({ status: 'blocked', retryAfterSeconds: 30 })
    expect(String(value.nextStep)).toContain('30s')
  })

  test('an HTTP-date Retry-After uses the injected search clock', async () => {
    const now = Date.UTC(2030, 0, 1)
    const value = await runSearch(
      egressWith(() => new Response('rate limited', {
        status: 429,
        headers: { 'retry-after': new Date(now + 25_000).toUTCString() },
      })),
      () => now,
    )
    expect(value).toMatchObject({ status: 'blocked', retryAfterSeconds: 25 })
  })

  test('a real empty results page stays no_results', async () => {
    const value = await runSearch(
      egressWith(() => new Response(DDG_EMPTY_RESULTS_PAGE, { status: 200 })),
    )
    expect(value.status).toBe('no_results')
    expect(String(value.errorMessage)).toContain('No search results found')
  })

  test('results pages are returned normally', async () => {
    const value = await runSearch(
      egressWith(
        () =>
          new Response(
            `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbun.sh%2Fdocs">Bun docs</a>
             <a class="result__snippet">The bun test runner.</a>`,
            { status: 200 },
          ),
      ),
    )
    expect(value.status).toBeUndefined()
    expect(String(value.result)).toContain('https://bun.sh/docs')
  })

  test('isDuckDuckGoBlockedPage does not flag an ordinary page', () => {
    expect(isDuckDuckGoBlockedPage(DDG_ANOMALY_PAGE)).toBe(true)
    expect(isDuckDuckGoBlockedPage(DDG_EMPTY_RESULTS_PAGE)).toBe(false)
  })

  test('URL mode refuses a mapped loopback URL through the handler', async () => {
    const toolCall: CodebuffToolCall<'web_search'> = {
      toolName: 'web_search',
      toolCallId: 'tc-2',
      input: { url: 'http://[::ffff:127.0.0.1]:8080/' } as never,
    }
    const { output } = await handleWebSearch({
      previousToolCallFinished: Promise.resolve(),
      toolCall,
      logger: noopLogger,
      signal: new AbortController().signal,
      agentStepId: 's',
      clientSessionId: 'c',
      fingerprintId: 'f',
      repoId: undefined,
      userInputId: 'u',
      userId: undefined,
    })
    expect(
      String((output[0].value as { errorMessage?: string }).errorMessage),
    ).toContain('non-public address')
  })

  test('URL mode fetches a public page directly and returns its text and absolute links', async () => {
    const fetches: string[] = []
    const value = await runUrlFetch({
      resolveHost: async (hostname) => {
        expect(hostname).toBe('docs.example.com')
        return ['52.142.124.215']
      },
      supportsTlsServerName: true,
      fetchImpl: (async (input: Parameters<typeof fetch>[0]) => {
        fetches.push(String(input))
        return new Response(
          '<html><body><h1>Public guide</h1><a href="/reference">Reference</a></body></html>',
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        )
      }) as unknown as typeof globalThis.fetch,
    })

    expect(fetches).toHaveLength(1)
    expect(value.status).toBeUndefined()
    expect(String(value.result)).toContain('Public guide')
    expect(value.links).toEqual([
      {
        href: 'https://docs.example.com/guide',
        text: 'https://docs.example.com/guide',
      },
      { href: 'https://docs.example.com/reference', text: 'Reference' },
    ])
  })
})
