import { describe, expect, test, mock, beforeEach, afterEach } from 'bun:test'

import {
  searchLibraries,
  fetchContext7LibraryDocumentation,
} from '../context7-api'
import type { Logger } from '@codebuff/common/types/contracts/logger'

const CONTEXT7_TEST_KEY = 'ctx7-test-fake-key'

const headersOf = (call: unknown[]): Headers =>
  new Headers((call[1] as RequestInit | undefined)?.headers)

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as Logger

function makeResponse(
  body: unknown,
  opts: { ok?: boolean; status?: number; statusText?: string } = {},
) {
  const isOk = opts.ok ?? true
  const status = opts.status ?? 200
  const isJson = typeof body !== 'string'
  return {
    ok: isOk,
    status,
    statusText: opts.statusText ?? (isOk ? 'OK' : 'Error'),
    json: async () => (isJson ? body : JSON.parse(body as string)),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response
}

let savedKey: string | undefined
beforeEach(() => {
  // Ensure omitted keys exercise the no-key path deterministically.
  savedKey = process.env['CONTEXT7_API_KEY']
  delete process.env['CONTEXT7_API_KEY']
})

afterEach(() => {
  if (savedKey === undefined) delete process.env['CONTEXT7_API_KEY']
  else process.env['CONTEXT7_API_KEY'] = savedKey
  mock.restore()
})

describe('searchLibraries', () => {
  test('returns results on a 200 response', async () => {
    const fetchMock = mock(async (_url: URL | string) =>
      makeResponse({
        results: [
          {
            id: '/react',
            title: 'React',
            description: 'A JS library',
            branch: 'main',
            lastUpdateDate: '2026-01-01',
            state: 'finalized',
            totalTokens: 10000,
            totalSnippets: 50,
            totalPages: 5,
          },
        ],
      }),
    )

    const out = await searchLibraries({
      query: 'react',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    })

    expect(out).toHaveLength(1)
    expect(out![0].id).toBe('/react')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const url = new URL(fetchMock.mock.calls[0][0].toString())
    expect(url.searchParams.get('query')).toBe('react')
    expect(url.pathname).toBe('/api/v1/search')
  })

  test('returns null on a non-OK status', async () => {
    const fetchMock = mock(async () =>
      makeResponse('error', { ok: false, status: 500 }),
    )
    const out = await searchLibraries({
      query: 'x',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    })
    expect(out).toBeNull()
  })

  test('returns null when fetch throws', async () => {
    const fetchMock = mock(async () => {
      throw new Error('network down')
    })
    const out = await searchLibraries({
      query: 'x',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    })
    expect(out).toBeNull()
  })

  test('returns empty array when results array is empty', async () => {
    const fetchMock = mock(async () => makeResponse({ results: [] }))
    const out = await searchLibraries({
      query: 'x',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    })
    expect(out).toEqual([])
  })

  test('returns null when results key is missing from response', async () => {
    const fetchMock = mock(async () => makeResponse({ other: 'stuff' }))
    const out = await searchLibraries({
      query: 'x',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    })
    // M3-T1: an invalid response shape fails closed to null instead of
    // returning an unvalidated value.
    expect(out).toBeNull()
  })

  test('returns null when results is a truthy non-array of the wrong shape', async () => {
    const fetchMock = mock(async () => makeResponse({ results: 'oops' }))
    const out = await searchLibraries({
      query: 'x',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    })
    expect(out).toBeNull()
  })

  test('returns null when a result entry is missing required fields', async () => {
    const fetchMock = mock(async () =>
      makeResponse({ results: [{ id: '/x' }] }),
    )
    const out = await searchLibraries({
      query: 'x',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    })
    expect(out).toBeNull()
  })
})

describe('fetchContext7LibraryDocumentation', () => {
  test('returns documentation text when search finds a library and fetch succeeds', async () => {
    const searchResponse = makeResponse({
      results: [
        {
          id: '/react',
          title: 'React',
          description: '',
          branch: 'main',
          lastUpdateDate: '2026-01-01',
          state: 'finalized',
          totalTokens: 10000,
          totalSnippets: 50,
          totalPages: 5,
        },
      ],
    })
    const docResponse = makeResponse('# React Docs\n\nUseful content.')

    const fetchMock = mock(async (url: URL | string) => {
      const u = new URL(url.toString())
      if (u.pathname === '/api/v1/search') return searchResponse
      if (u.pathname === '/api/v1//react') return docResponse
      throw new Error(`unexpected url: ${u.toString()}`)
    })

    const out = await fetchContext7LibraryDocumentation({
      query: 'react',
      tokens: 5000,
      topic: 'hooks',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      context7ApiKey: CONTEXT7_TEST_KEY,
    })

    expect(out).toMatchObject({
      ok: true,
      documentation: '# React Docs\n\nUseful content.',
      selectedLibrary: { id: '/react', title: 'React' },
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Verify the doc URL carries the optional query params and type=txt.
    const docUrl = new URL(
      (fetchMock.mock.calls[1][0] as unknown as URL).toString(),
    )
    expect(docUrl.pathname).toBe('/api/v1//react')
    expect(docUrl.searchParams.get('tokens')).toBe('5000')
    expect(docUrl.searchParams.get('topic')).toBe('hooks')
    expect(docUrl.searchParams.get('type')).toBe('txt')
  })

  test('ranks an exact library title above an ambiguous first result and preserves alternatives', async () => {
    const base = {
      description: '',
      branch: 'main',
      lastUpdateDate: '2026-01-01',
      state: 'finalized',
      totalTokens: 100,
      totalSnippets: 2,
      totalPages: 1,
    }
    process.env['CONTEXT7_API_KEY'] = `  ${CONTEXT7_TEST_KEY}\t`
    const fetchMock = mock(async (url: URL | string, _init?: RequestInit) => {
      const parsed = new URL(url.toString())
      if (parsed.pathname === '/api/v1/search') {
        return makeResponse({
          results: [
            { ...base, id: '/other/react-tools', title: 'React Tools' },
            { ...base, id: '/facebook/react', title: 'React' },
          ],
        })
      }
      if (parsed.pathname === '/api/v1//facebook/react') {
        return makeResponse('official docs')
      }
      throw new Error(`unexpected url: ${parsed}`)
    })

    const out = await fetchContext7LibraryDocumentation({
      query: 'React',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    })
    if (!out.ok) throw new Error(`expected docs, got ${out.status}`)
    expect(out.selectedLibrary.id).toBe('/facebook/react')
    expect(out.alternatives[0]?.id).toBe('/other/react-tools')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const call of fetchMock.mock.calls) {
      expect(headersOf(call).get('authorization')).toBe(
        `Bearer ${CONTEXT7_TEST_KEY}`,
      )
    }
  })

  test('returns not_found when no libraries are found by search', async () => {
    const fetchMock = mock(async () => makeResponse({ results: [] }))
    const out = await fetchContext7LibraryDocumentation({
      query: 'nope',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      context7ApiKey: CONTEXT7_TEST_KEY,
    })
    expect(out).toMatchObject({ ok: false, status: 'not_found' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test('returns unavailable (not "no documentation") when search fails with 500', async () => {
    const fetchMock = mock(async () =>
      makeResponse('err', { ok: false, status: 500 }),
    )
    const out = await fetchContext7LibraryDocumentation({
      query: 'react',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      context7ApiKey: CONTEXT7_TEST_KEY,
    })
    expect(out).toMatchObject({
      ok: false,
      status: 'unavailable',
      httpStatus: 500,
    })
  })

  test('returns not_found when the doc endpoint responds with "No content available"', async () => {
    const searchResponse = makeResponse({
      results: [
        {
          id: '/lib',
          title: 'Lib',
          description: '',
          branch: 'main',
          lastUpdateDate: '2026-01-01',
          state: 'finalized',
          totalTokens: 100,
          totalSnippets: 1,
          totalPages: 1,
        },
      ],
    })
    const fetchMock = mock(async (url: URL | string) => {
      const u = new URL(url.toString())
      if (u.pathname === '/api/v1/search') return searchResponse
      return makeResponse('No content available')
    })

    const out = await fetchContext7LibraryDocumentation({
      query: 'lib',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      context7ApiKey: CONTEXT7_TEST_KEY,
    })
    expect(out).toMatchObject({ ok: false, status: 'not_found' })
  })

  test('returns unavailable when the doc endpoint responds with 503', async () => {
    const searchResponse = makeResponse({
      results: [
        {
          id: '/lib',
          title: 'Lib',
          description: '',
          branch: 'main',
          lastUpdateDate: '2026-01-01',
          state: 'finalized',
          totalTokens: 100,
          totalSnippets: 1,
          totalPages: 1,
        },
      ],
    })
    const fetchMock = mock(async (url: URL | string) => {
      const u = new URL(url.toString())
      if (u.pathname === '/api/v1/search') return searchResponse
      return makeResponse('error', { ok: false, status: 503 })
    })

    const out = await fetchContext7LibraryDocumentation({
      query: 'lib',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      context7ApiKey: CONTEXT7_TEST_KEY,
    })
    expect(out).toMatchObject({
      ok: false,
      status: 'unavailable',
      httpStatus: 503,
    })
  })

  test('returns network_error when the doc fetch throws', async () => {
    const searchResponse = makeResponse({
      results: [
        {
          id: '/lib',
          title: 'Lib',
          description: '',
          branch: 'main',
          lastUpdateDate: '2026-01-01',
          state: 'finalized',
          totalTokens: 100,
          totalSnippets: 1,
          totalPages: 1,
        },
      ],
    })
    let callCount = 0
    const fetchMock = mock(async (url: URL | string) => {
      callCount++
      if (callCount === 1) return searchResponse
      throw new Error('doc fetch failed')
    })

    const out = await fetchContext7LibraryDocumentation({
      query: 'lib',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      context7ApiKey: CONTEXT7_TEST_KEY,
    })
    expect(out).toMatchObject({ ok: false, status: 'network_error' })
  })
})

describe('Context7 exact documentation selection (C06)', () => {
  const project = {
    id: '/vercel/next.js',
    title: 'Next.js',
    description: '',
    branch: 'main',
    lastUpdateDate: '2026-01-01',
    state: 'finalized',
    totalTokens: 100,
    totalSnippets: 2,
    totalPages: 1,
  }
  const ref = 'v13.5.11'
  const pinnedId = `${project.id}/${ref}`
  const pinnedPath = `/api/v1/${pinnedId}`
  const fork = { ...project, id: '/other/next.js', stars: 10000 }

  async function lookup(
    fetchMock: (url: URL, init?: RequestInit) => Promise<Response>,
    qualifiers: { libraryId?: string; ref?: string; signal?: AbortSignal },
  ) {
    return fetchContext7LibraryDocumentation({
      query: project.title,
      context7ApiKey: CONTEXT7_TEST_KEY,
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      ...qualifiers,
    })
  }

  test('requests a provider-advertised version route for the exact ID, not a higher-ranked fork', async () => {
    const fetchMock = mock(async (url: URL, _init?: RequestInit) => {
      if (url.pathname === '/api/v1/search') {
        return makeResponse({
          results: [fork, { ...project, versions: ['v15.0.0', ref] }],
        })
      }
      if (url.pathname === pinnedPath) return makeResponse('# Next.js 13')
      throw new Error(`Unexpected endpoint: ${url}`)
    })

    expect(await lookup(fetchMock, { libraryId: project.id, ref })).toMatchObject({
      ok: true,
      documentation: '# Next.js 13',
      selection: { libraryId: project.id, ref, resolvedId: pinnedId, resolvedRef: ref },
    })
    expect(fetchMock.mock.calls.map(([url]) => url.pathname)).toEqual([
      '/api/v1/search', pinnedPath,
    ])
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url.origin).toBe('https://context7.com')
      expect(init?.redirect).toBe('error')
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${CONTEXT7_TEST_KEY}`)
    }
  })

  test('uses one targeted discovery retry without weakening the requested pin', async () => {
    const fetchMock = mock(async (url: URL) => {
      if (url.pathname === '/api/v1/search') {
        return makeResponse({
          results: url.searchParams.get('query') === project.title
            ? [project]
            : [{ ...project, id: pinnedId }],
        })
      }
      if (url.pathname === pinnedPath) return makeResponse('old docs')
      throw new Error(`Unexpected endpoint: ${url}`)
    })
    expect(await lookup(fetchMock, { ref })).toMatchObject({
      ok: true,
      selection: { ref, resolvedId: pinnedId, resolvedRef: ref },
    })
    expect(fetchMock.mock.calls.map(([url]) => [url.pathname, url.searchParams.get('query')])).toEqual([
      ['/api/v1/search', project.title],
      ['/api/v1/search', `${project.title} ${ref}`],
      [pinnedPath, null],
    ])
  })

  test('supports an exact project ID alone and an advertised versioned ID alone', async () => {
    const fetchMock = mock(async (url: URL) => {
      if (url.pathname === '/api/v1/search') {
        return makeResponse({ results: [fork, { ...project, versions: [pinnedId] }] })
      }
      if (url.pathname === pinnedPath || url.pathname === `/api/v1/${project.id}`) {
        return makeResponse('docs')
      }
      throw new Error(`Unexpected endpoint: ${url}`)
    })
    expect(await lookup(fetchMock, { libraryId: project.id })).toMatchObject({
      ok: true,
      selection: { libraryId: project.id, resolvedId: project.id },
    })
    expect(await lookup(fetchMock, { libraryId: pinnedId })).toMatchObject({
      ok: true,
      selection: { libraryId: pinnedId, resolvedId: pinnedId, resolvedRef: ref },
    })
  })

  test('does not use the default endpoint even when its branch happens to match', async () => {
    const fetchMock = mock(async (url: URL) => {
      expect(url.pathname).toBe('/api/v1/search')
      return makeResponse({ results: [{ ...project, branch: ref, versions: ['v13.5.110'] }] })
    })
    const result = await lookup(fetchMock, { libraryId: project.id, ref })
    expect(result).toMatchObject({
      ok: false,
      status: 'wrong_version',
      selection: { libraryId: project.id, ref, candidates: [{ id: project.id, branch: ref }] },
      nextStep: expect.stringContaining('official version-pinned URL'),
    })
    expect(result).not.toHaveProperty('documentation')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  test('ref-only requests fail closed on ambiguous exact titles, even if only one has the requested ref', async () => {
    const fetchMock = mock(async (url: URL) => {
      expect(url.pathname).toBe('/api/v1/search')
      return makeResponse({ results: [{ ...project, versions: [ref] }, fork] })
    })
    expect(await lookup(fetchMock, { ref })).toMatchObject({
      ok: false,
      status: 'unavailable',
      reason: expect.stringContaining('ambiguous'),
      selection: { ref, candidates: [{ id: project.id }, { id: fork.id }] },
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test('does not mistake a fuzzy title for exact provider identity', async () => {
    const fetchMock = mock(async (url: URL) => {
      expect(url.pathname).toBe('/api/v1/search')
      return makeResponse({ results: [{ ...fork, title: 'Next.js Tools', versions: [ref] }] })
    })
    expect(await lookup(fetchMock, { ref })).toMatchObject({ ok: false, status: 'unavailable' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  test.each([
    { libraryId: 'https://other.example/project' },
    { libraryId: '/vercel/../search' },
    { libraryId: '/vercel/next.js%2fv13' },
    { libraryId: '/vercel/next.js\n' },
    { ref: 'v13?topic=default' },
    { ref: '  ' },
    { ref: 'a'.repeat(129) },
    { libraryId: pinnedId, ref: 'v15.0.0' },
  ])('rejects unsafe or conflicting selectors without sending a request: %j', async (qualifiers) => {
    const fetchMock = mock(async () => makeResponse({ results: [project] }))
    expect(await lookup(fetchMock, qualifiers)).toMatchObject({ ok: false, status: 'invalid_selector' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('does not put an unsafe provider-supplied ID on the credentialed docs endpoint', async () => {
    const fetchMock = mock(async (url: URL) => {
      expect(url.pathname).toBe('/api/v1/search')
      return makeResponse({ results: [{ ...project, id: '/vercel/../../search' }] })
    })
    expect(await lookup(fetchMock, {})).toMatchObject({ ok: false, status: 'invalid_response' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test.each([302, 404, 429])('never falls back to default docs after pinned endpoint HTTP %i', async (httpStatus) => {
    const fetchMock = mock(async (url: URL) => {
      if (url.pathname === '/api/v1/search') {
        return makeResponse({ results: [{ ...project, id: pinnedId }] })
      }
      expect(url.pathname).toBe(pinnedPath)
      return new Response('not pinned', { status: httpStatus, headers: { 'retry-after': '12' } })
    })
    expect(await lookup(fetchMock, { libraryId: pinnedId })).toMatchObject({
      ok: false,
      status: httpStatus === 429 ? 'rate_limited' : 'unavailable',
      httpStatus,
      ...(httpStatus === 429 ? { retryAfterSeconds: 12 } : {}),
      selection: { libraryId: pinnedId },
      nextStep: expect.stringContaining('official version-pinned URL'),
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  test('cancellation after discovery stops retry and documentation dispatch', async () => {
    const controller = new AbortController()
    const fetchMock = mock(async () => {
      controller.abort()
      return makeResponse({ results: [{ ...project, versions: [ref] }] })
    })
    expect(await lookup(fetchMock, { ref, signal: controller.signal })).toMatchObject({
      ok: false, status: 'cancelled', nextStep: 'No action needed.',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('Context7 typed failures and key handling (N04)', () => {
  const lib = {
    id: '/lib',
    title: 'Lib',
    description: '',
    branch: 'main',
    lastUpdateDate: '2026-01-01',
    state: 'finalized',
    totalTokens: 100,
    totalSnippets: 1,
    totalPages: 1,
  }

  test('a missing Context7 key returns auth_required without searching', async () => {
    const fetchMock = mock(async () => makeResponse({ results: [] }))
    const out = await fetchContext7LibraryDocumentation({
      query: 'react',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    })

    expect(out).toEqual({
      ok: false,
      status: 'auth_required',
      reason: expect.stringContaining('CONTEXT7_API_KEY is not set'),
      nextStep: expect.stringMatching(/Set CONTEXT7_API_KEY.*web_search/),
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test.each([
    ['undefined', undefined],
    ['empty', ''],
    ['whitespace-only', ' \t\n '],
  ] as const)(
    'an explicit %s key does not fall back to the environment',
    async (_label, context7ApiKey) => {
      process.env['CONTEXT7_API_KEY'] = CONTEXT7_TEST_KEY
      const fetchMock = mock(async () => makeResponse({ results: [] }))
      const out = await fetchContext7LibraryDocumentation({
        query: 'react',
        logger: noopLogger,
        fetch: fetchMock as unknown as typeof globalThis.fetch,
        context7ApiKey,
      })

      expect(out).toMatchObject({ ok: false, status: 'auth_required' })
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test.each([
    ['without a key', undefined],
    ['with a key', CONTEXT7_TEST_KEY],
  ] as const)(
    'a pre-aborted call %s is cancelled without searching',
    async (_label, context7ApiKey) => {
      const fetchMock = mock(async () => makeResponse({ results: [] }))
      const out = await fetchContext7LibraryDocumentation({
        query: 'react',
        logger: noopLogger,
        fetch: fetchMock as unknown as typeof globalThis.fetch,
        context7ApiKey,
        signal: AbortSignal.abort(),
      })

      expect(out).toMatchObject({
        ok: false,
        status: 'cancelled',
        reason: expect.stringContaining('was cancelled'),
        nextStep: 'No action needed.',
      })
      expect(fetchMock).not.toHaveBeenCalled()
    },
  )

  test('raw search with a blank CONTEXT7_API_KEY stays anonymous', async () => {
    process.env['CONTEXT7_API_KEY'] = '   '
    const fetchMock = mock(async (_url: URL | string, _init?: RequestInit) =>
      makeResponse({ results: [] }),
    )
    await searchLibraries({
      query: 'x',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    })
    expect(headersOf(fetchMock.mock.calls[0]).has('authorization')).toBe(false)
  })

  test('trims the injected key on both requests; 403 says the key was rejected', async () => {
    const fetchMock = mock(async (url: URL | string, _init?: RequestInit) => {
      const u = new URL(url.toString())
      if (u.pathname === '/api/v1/search')
        return makeResponse({ results: [lib] })
      return makeResponse('forbidden', { ok: false, status: 403 })
    })
    const out = await fetchContext7LibraryDocumentation({
      query: 'lib',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      context7ApiKey: `  ${CONTEXT7_TEST_KEY}\t`,
    })
    expect(out).toMatchObject({
      ok: false,
      status: 'auth_required',
      httpStatus: 403,
    })
    if (out.ok) throw new Error('expected failure')
    expect(out.reason).toContain('rejected the configured CONTEXT7_API_KEY')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const call of fetchMock.mock.calls) {
      expect(headersOf(call).get('authorization')).toBe(
        `Bearer ${CONTEXT7_TEST_KEY}`,
      )
    }
  })

  test('429 is rate_limited with Retry-After', async () => {
    const fetchMock = mock(async () => {
      const response = new Response('slow down', {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'retry-after': '17' },
      })
      return response
    })
    const out = await fetchContext7LibraryDocumentation({
      query: 'react',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      context7ApiKey: CONTEXT7_TEST_KEY,
    })
    expect(out).toMatchObject({
      ok: false,
      status: 'rate_limited',
      httpStatus: 429,
      retryAfterSeconds: 17,
    })
  })

  test('timeout is distinct from network failure', async () => {
    const fetchMock = mock(async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError')
    })
    const out = await fetchContext7LibraryDocumentation({
      query: 'react',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      context7ApiKey: CONTEXT7_TEST_KEY,
    })
    expect(out).toMatchObject({ ok: false, status: 'timeout' })
  })

  test('invalid response shape is invalid_response', async () => {
    const fetchMock = mock(async () => makeResponse({ results: 'oops' }))
    const out = await fetchContext7LibraryDocumentation({
      query: 'react',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      context7ApiKey: CONTEXT7_TEST_KEY,
    })
    expect(out).toMatchObject({ ok: false, status: 'invalid_response' })
  })

  test('the caller signal is forwarded and an abort is reported as cancelled', async () => {
    const controller = new AbortController()
    const fetchMock = mock(
      (_url: URL | string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          )
        }),
    )
    const pending = fetchContext7LibraryDocumentation({
      query: 'react',
      logger: noopLogger,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      context7ApiKey: CONTEXT7_TEST_KEY,
      signal: controller.signal,
    })
    controller.abort()
    const out = await pending
    expect(out).toMatchObject({ ok: false, status: 'cancelled' })
  })
})
