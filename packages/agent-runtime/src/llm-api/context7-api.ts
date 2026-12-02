import {
  context7LibraryIdSchema,
  context7RefSchema,
  context7SelectionRequestSchema,
} from '@codebuff/common/tools/params/tool/read-docs'
import { withTimeout } from '@codebuff/common/util/promise'

import type { Context7Selection } from '@codebuff/common/tools/params/tool/read-docs'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { ParamsOf } from '@codebuff/common/types/function-params'
import { z } from 'zod/v4'

const CONTEXT7_API_BASE_URL = 'https://context7.com/api/v1'
const DEFAULT_TYPE = 'txt'
const FETCH_TIMEOUT_MS = 10_000
// M3-T1 (finite timeouts): the timeout above bounds only the fetch() promise
// (response headers). Remote body reads (json()/text()) are additionally
// bounded by BODY_READ_TIMEOUT_MS so a stalled/trickling server body cannot
// hang the read-docs tool call and the whole agent step indefinitely.
const BODY_READ_TIMEOUT_MS = 10_000

// M3-T1 (fail closed on invalid shape): the search response is remote JSON
// cast blindly before, so a truthy non-array `results` (API change, hijacked
// or mistyped response) crashed `libraries.map` outside any try. The module
// schema validates the shape before use; an invalid response logs and returns
// null like every other failure mode.
const SearchResponseSchema = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      description: z.string(),
      branch: z.string(),
      lastUpdateDate: z.string(),
      state: z.enum(['initial', 'finalized', 'error', 'delete']),
      totalTokens: z.number(),
      totalSnippets: z.number(),
      totalPages: z.number(),
      stars: z.number().optional(),
      trustScore: z.number().optional(),
      // Unknown version metadata is not evidence, but should not disable
      // existing title/topic lookups.
      versions: z.array(z.string()).optional().catch(undefined),
    }),
  ),
})

export type SearchResponse = z.infer<typeof SearchResponseSchema>
export type SearchResult = SearchResponse['results'][number]

type SelectionRequest = z.infer<typeof context7SelectionRequestSchema>

export interface Context7DocumentationResult {
  documentation: string
  selectedLibrary: SearchResult
  alternatives: SearchResult[]
  selection?: Context7Selection
}

function rankLibraryCandidate(candidate: SearchResult, query: string): number {
  const normalizedQuery = query.trim().toLowerCase()
  const normalizedTitle = candidate.title.trim().toLowerCase()
  const normalizedId = candidate.id.toLowerCase()
  let score = 0
  if (normalizedTitle === normalizedQuery) score += 10_000
  else if (normalizedTitle.startsWith(normalizedQuery)) score += 2_000
  else if (normalizedTitle.includes(normalizedQuery)) score += 1_000
  if (normalizedId.endsWith(`/${normalizedQuery}`)) score += 500
  score += Math.round((candidate.trustScore ?? 0) * 10)
  score += Math.min(250, Math.log10((candidate.stars ?? 0) + 1) * 50)
  return score
}

/**
 * Typed Context7 failure (N04). Each failure names its cause so the model
 * does not conclude a library is undocumented when the key is missing, the
 * API is rate limiting, or the network failed.
 */
export type Context7FailureStatus =
  | 'auth_required'
  | 'rate_limited'
  | 'timeout'
  | 'cancelled'
  | 'network_error'
  | 'unavailable'
  | 'invalid_response'
  | 'invalid_selector'
  | 'wrong_version'
  | 'not_found'

export interface Context7Failure {
  ok: false
  status: Context7FailureStatus
  reason: string
  nextStep: string
  httpStatus?: number
  retryAfterSeconds?: number
  selection?: Context7Selection
}

export type Context7DocumentationOutcome =
  | ({ ok: true } & Context7DocumentationResult)
  | Context7Failure

export const CONTEXT7_API_KEY_ENV = 'CONTEXT7_API_KEY'

/** Reads the Context7 key from an env snapshot; blank values count as unset. */
export function readContext7ApiKey(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const value = env[CONTEXT7_API_KEY_ENV]?.trim()
  return value ? value : undefined
}

const buildHeaders = (
  apiKey: string | undefined,
  extra: Record<string, string> = {},
): Record<string, string> =>
  // Never send `Bearer undefined`: omit Authorization when no key is set.
  apiKey ? { ...extra, Authorization: `Bearer ${apiKey}` } : { ...extra }

const parseRetryAfterSeconds = (value: string | null | undefined) => {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds)
  const date = Date.parse(value)
  if (Number.isNaN(date)) return undefined
  // NOTE(P2-T1): wall clock converts an HTTP-date Retry-After into seconds; not persisted.
  return Math.max(0, Math.ceil((date - Date.now()) / 1000))
}

const failure = (
  status: Context7FailureStatus,
  reason: string,
  nextStep: string,
  extra: { httpStatus?: number; retryAfterSeconds?: number } = {},
): Context7Failure => ({ ok: false, status, reason, nextStep, ...extra })

function failureFromResponse(
  response: Response,
  apiKey: string | undefined,
  what: string,
): Context7Failure {
  const httpStatus = response.status
  const label = `${what} failed with HTTP ${httpStatus}${
    response.statusText ? ` ${response.statusText}` : ''
  }`
  if (httpStatus === 401 || httpStatus === 403) {
    return failure(
      'auth_required',
      apiKey
        ? `${label}: Context7 rejected the configured ${CONTEXT7_API_KEY_ENV}.`
        : `${label}: Context7 requires an API key and ${CONTEXT7_API_KEY_ENV} is not set.`,
      apiKey
        ? `Check that ${CONTEXT7_API_KEY_ENV} is a valid Context7 key, or use web_search to read the library's docs site.`
        : `Set ${CONTEXT7_API_KEY_ENV} (free key from https://context7.com/dashboard) and retry, or use web_search to read the library's docs site.`,
      { httpStatus },
    )
  }
  if (httpStatus === 429) {
    const retryAfterSeconds = parseRetryAfterSeconds(
      response.headers?.get?.('retry-after'),
    )
    return failure(
      'rate_limited',
      `${label}: Context7 is rate limiting requests.`,
      `${
        retryAfterSeconds !== undefined
          ? `Wait about ${retryAfterSeconds}s before retrying`
          : 'Wait before retrying'
      }${apiKey ? '' : `, or set ${CONTEXT7_API_KEY_ENV} for a higher limit`}. Use web_search for the docs site meanwhile.`,
      {
        httpStatus,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      },
    )
  }
  if (httpStatus === 404) {
    return failure(
      'not_found',
      `${label}.`,
      'Try the official library name, or use web_search for the docs site.',
      { httpStatus },
    )
  }
  return failure(
    'unavailable',
    `${label}: the Context7 service is unavailable.`,
    'Retry later, or use web_search to read the library docs site.',
    { httpStatus },
  )
}

function failureFromError(
  error: unknown,
  signal: AbortSignal | undefined,
  what: string,
): Context7Failure {
  const message = error instanceof Error ? error.message : String(error)
  if (signal?.aborted) {
    return failure('cancelled', `${what} was cancelled.`, 'No action needed.')
  }
  const name = error instanceof Error ? error.name : ''
  if (name === 'TimeoutError' || /timed out/i.test(message)) {
    return failure(
      'timeout',
      `${what} timed out: ${message}`,
      'Retry once, or use web_search to read the library docs site.',
    )
  }
  return failure(
    'network_error',
    `${what} failed: ${message}`,
    'Check network access to context7.com, or use web_search for the docs site.',
  )
}

const requestSignal = (signal: AbortSignal | undefined): AbortSignal =>
  signal
    ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])
    : AbortSignal.timeout(FETCH_TIMEOUT_MS)

/**
 * Searches Context7 for libraries matching `query`, returning a typed
 * outcome. `searchLibraries` is the null-on-failure wrapper.
 */
export async function searchLibrariesOutcome(params: {
  query: string
  logger: Logger
  fetch: typeof globalThis.fetch
  /**
   * Context7 key. Omit to read CONTEXT7_API_KEY; pass undefined for "no key".
   * Named distinctly from the runtime's provider `apiKey` so the LLM key is
   * never forwarded to Context7.
   */
  context7ApiKey?: string
  signal?: AbortSignal
}): Promise<{ ok: true; results: SearchResult[] } | Context7Failure> {
  const { query, logger, fetch, signal } = params
  const apiKey =
    'context7ApiKey' in params ? params.context7ApiKey : readContext7ApiKey()

  const searchStartTime = Date.now()
  const searchContext = {
    query,
    queryLength: query.length,
    hasApiKey: Boolean(apiKey),
  }

  try {
    const url = new URL(`${CONTEXT7_API_BASE_URL}/search`)
    url.searchParams.set('query', query)

    const fetchStartTime = Date.now()
    const response = await withTimeout(
      fetch(url, {
        headers: buildHeaders(apiKey),
        redirect: 'error',
        signal: requestSignal(signal),
      }),
      FETCH_TIMEOUT_MS,
    )
    const fetchDuration = Date.now() - fetchStartTime

    if (!response.ok) {
      logger.error(
        {
          ...searchContext,
          status: response.status,
          statusText: response.statusText,
          fetchDuration,
          totalDuration: Date.now() - searchStartTime,
        },
        `Library search failed with status ${response.status}`,
      )
      return failureFromResponse(response, apiKey, 'Context7 library search')
    }

    const parseStartTime = Date.now()
    // M3-T1: bounded body read + zod validation (fail closed).
    const responseBody = await withTimeout(
      response.json(),
      BODY_READ_TIMEOUT_MS,
    )
    const parsedResponse = SearchResponseSchema.safeParse(responseBody)
    if (!parsedResponse.success) {
      logger.error(
        {
          ...searchContext,
          issues: parsedResponse.error.issues
            .slice(0, 5)
            .map((issue) => `${issue.path.join('.')}: ${issue.message}`),
          totalDuration: Date.now() - searchStartTime,
        },
        'Library search returned an invalid response shape',
      )
      return failure(
        'invalid_response',
        'Context7 library search returned a response in an unexpected shape.',
        'Retry later, or use web_search to read the library docs site.',
      )
    }
    const projects = parsedResponse.data
    logger.debug(
      {
        ...searchContext,
        fetchDuration,
        parseDuration: Date.now() - parseStartTime,
        totalDuration: Date.now() - searchStartTime,
        resultsCount: projects.results?.length || 0,
        success: true,
      },
      'Library search completed successfully',
    )

    return { ok: true, results: projects.results }
  } catch (error) {
    logger.error(
      {
        ...searchContext,
        error:
          error instanceof Error
            ? { name: error.name, message: error.message, stack: error.stack }
            : error,
        totalDuration: Date.now() - searchStartTime,
        success: false,
      },
      'Error during library search',
    )
    return failureFromError(error, signal, 'Context7 library search')
  }
}

/**
 * Lists matching documentation projects from Context7.
 * @returns Array of projects with their metadata, or null if the request fails
 */
export async function searchLibraries(
  params: ParamsOf<typeof searchLibrariesOutcome>,
): Promise<SearchResult[] | null> {
  const outcome = await searchLibrariesOutcome(params)
  return outcome.ok ? outcome.results : null
}

function splitLibraryId(id: string) {
  const [, owner, project, ref] = id.split('/')
  return ref === undefined ? { projectId: id } : { projectId: `/${owner}/${project}`, ref }
}

function selectExactLibrary(
  libraries: SearchResult[],
  title: string,
  request: SelectionRequest,
) {
  const explicit = request.libraryId === undefined ? undefined : splitLibraryId(request.libraryId)
  const ref = request.ref ?? explicit?.ref
  const titleKey = title.trim().toLowerCase()
  const candidates = libraries.filter((library) => {
    if (!context7LibraryIdSchema.safeParse(library.id).success) return false
    return explicit
      ? splitLibraryId(library.id).projectId === explicit.projectId
      : titleKey === library.title.trim().toLowerCase()
  })
  const projectIds = new Set(candidates.map(({ id }) => splitLibraryId(id).projectId))
  const ambiguous = projectIds.size > 1
  const projectId = explicit?.projectId ?? projectIds.values().next().value
  const id = projectId === undefined ? undefined : ref === undefined ? projectId : `${projectId}/${ref}`
  const ready = candidates.filter((library) => library.state === 'finalized')
  // A branch label on an unversioned result is not a pin. Use only a versioned
  // ID the provider returned directly or advertised in that project's versions.
  const library = ambiguous || id === undefined || !context7LibraryIdSchema.safeParse(id).success
    ? undefined
    : ready.find((candidate) => candidate.id === id) ??
      (ref !== undefined && splitLibraryId(id).ref === ref
        ? ready.find((candidate) => candidate.id === projectId && candidate.versions?.some((version) => version === ref || version === id))
        : undefined)
  return { library, id, ref, candidates, ambiguous }
}

const PARENT_PINNED_FALLBACK =
  'If the parent already knows the official version-pinned URL, it may ask researcher-web to verify that exact source. Otherwise report the gap; do not substitute current docs.'

function preserveExactGap(
  outcome: Context7Failure,
  selection: SelectionRequest,
  candidates: SearchResult[] = [],
): Context7Failure {
  const evidence = [...new Map(candidates.map(({ id, branch }) => [id, { id, branch }])).values()].slice(0, 4)
  let nextStep = PARENT_PINNED_FALLBACK
  if (outcome.status === 'cancelled') nextStep = outcome.nextStep
  else if (outcome.status === 'auth_required') {
    nextStep = `Check ${CONTEXT7_API_KEY_ENV} before retrying this exact lookup. ${nextStep}`
  } else if (outcome.status === 'rate_limited') {
    const seconds = outcome.retryAfterSeconds
    nextStep = `${seconds === undefined ? 'Wait' : `Wait about ${seconds}s`} before retrying the same selection. ${nextStep}`
  } else if (outcome.status === 'invalid_selector') {
    nextStep = `${outcome.nextStep} ${nextStep}`
  }
  return {
    ...outcome,
    status: outcome.status === 'not_found' ? 'unavailable' : outcome.status,
    nextStep,
    selection: { ...selection, ...(evidence.length ? { candidates: evidence } : {}) },
  }
}

/**
 * Fetches the title-ranked documentation by default, or resolves an explicit
 * selector without rank-based substitution. Requires a Context7 key before
 * searching; raw library search can remain anonymous.
 */
export async function fetchContext7LibraryDocumentation(
  params: {
    query: string
    tokens?: number
    topic?: string
    folders?: string
    logger: Logger
    fetch: typeof globalThis.fetch
    context7ApiKey?: string
    signal?: AbortSignal
  } & ParamsOf<typeof searchLibrariesOutcome> & SelectionRequest,
): Promise<Context7DocumentationOutcome> {
  const { query, tokens, topic, folders, logger, fetch, signal } = params
  const rawSelection = {
    ...(params.libraryId !== undefined ? { libraryId: params.libraryId } : {}),
    ...(params.ref !== undefined ? { ref: params.ref } : {}),
  }
  const checked = context7SelectionRequestSchema.safeParse(rawSelection)
  const requested = checked.success && Object.keys(rawSelection).length ? checked.data : undefined
  const exactGap = (outcome: Context7Failure, candidates?: SearchResult[]) =>
    requested ? preserveExactGap(outcome, requested, candidates) : outcome
  const cancelled = () => exactGap(failure(
    'cancelled',
    'Context7 documentation lookup was cancelled.',
    'No action needed.',
  ))
  if (signal?.aborted) return cancelled()
  if (!checked.success) {
    return failure(
      'invalid_selector',
      'Context7 requires a provider-relative libraryId and a literal one-segment ref.',
      'Correct the selector without dropping the requested pin.',
    )
  }
  const idRef = requested?.libraryId && splitLibraryId(requested.libraryId).ref
  if (idRef && requested?.ref !== undefined && idRef !== requested.ref) {
    return exactGap(failure(
      'invalid_selector',
      'The Context7 ref conflicts with the versioned libraryId.',
      'Supply the matching ref or the exact project ID without a version suffix.',
    ))
  }

  const apiKey =
    'context7ApiKey' in params
      ? params.context7ApiKey?.trim()
      : readContext7ApiKey()
  if (!apiKey) {
    return exactGap(failure(
      'auth_required',
      `Context7 requires an API key and ${CONTEXT7_API_KEY_ENV} is not set.`,
      `Set ${CONTEXT7_API_KEY_ENV} (free key from https://context7.com/dashboard) and retry, or use web_search to read the library's docs site.`,
    ))
  }

  const apiStartTime = Date.now()
  const apiContext = {
    query,
    requestedTokens: tokens,
    topic,
    folders,
    hasApiKey: Boolean(apiKey),
  }

  const searchStartTime = Date.now()
  const searchFor = (searchQuery: string) => searchLibrariesOutcome({
    query: searchQuery, logger, fetch, signal, context7ApiKey: apiKey,
  })
  const search = await searchFor(query)
  if (signal?.aborted) return cancelled()
  if (!search.ok) return exactGap(search)

  let libraries = search.results
  let selectedLibrary: SearchResult
  let alternatives: SearchResult[]
  let libraryId: string
  let selection: Context7Selection | undefined
  if (requested) {
    let exact = selectExactLibrary(libraries, query, requested)
    const retryQuery = requested.libraryId
      ? idRef || !requested.ref ? requested.libraryId : `${requested.libraryId}/${requested.ref}`
      : `${query} ${requested.ref}`
    if (!exact.library && !exact.ambiguous && retryQuery !== query) {
      // At most one refinement, and keep already observed identities so a
      // narrowed search cannot hide a conflicting exact-title result.
      const retry = await searchFor(retryQuery)
      if (signal?.aborted) return cancelled()
      if (!retry.ok) return exactGap(retry, exact.candidates)
      libraries = [...libraries, ...retry.results]
      exact = selectExactLibrary(libraries, query, requested)
    }
    if (!exact.library || !exact.id) {
      const reason = exact.ambiguous
        ? `Context7 title "${query}" is ambiguous. Retry with the known exact libraryId.`
        : exact.ref && exact.candidates.length
          ? `Context7 did not advertise an exact versioned documentation ID for ref "${exact.ref}".`
          : 'Context7 could not verify the requested documentation identity and ref.'
      return exactGap(failure(
        !exact.ambiguous && exact.ref && exact.candidates.length ? 'wrong_version' : 'unavailable',
        reason,
        PARENT_PINNED_FALLBACK,
      ), exact.candidates)
    }
    selectedLibrary = exact.library
    libraryId = exact.id
    selection = { ...requested, resolvedId: libraryId, ...(exact.ref ? { resolvedRef: exact.ref } : {}) }
    alternatives = []
  } else {
    if (libraries.length === 0) {
      logger.warn({ ...apiContext }, 'No libraries found for query')
      return failure(
        'not_found',
        `Context7 has no library matching "${query}".`,
        'Try the official library name (e.g. "Next.js"), or use web_search to read the docs site.',
      )
    }
    const ranked = libraries
      .map((library) => ({ library, score: rankLibraryCandidate(library, query) }))
      .sort((a, b) => b.score - a.score)
      .map(({ library }) => library)
    selectedLibrary = ranked[0]
    alternatives = ranked.slice(1, 5)
    libraryId = selectedLibrary.id
    if (!context7LibraryIdSchema.safeParse(libraryId).success) {
      return failure('invalid_response', 'Context7 returned an invalid library ID.', 'Try again later.')
    }
  }
  const searchDuration = Date.now() - searchStartTime

  logger.debug(
    {
      ...apiContext,
      searchDuration,
      librariesFound: libraries.length,
      selectedLibrary: {
        id: selectedLibrary.id,
        title: selectedLibrary.title,
        totalTokens: selectedLibrary.totalTokens,
        stars: selectedLibrary.stars,
      },
    },
    'Selected library for documentation fetch',
  )

  try {
    const url = new URL(`${CONTEXT7_API_BASE_URL}/${libraryId}`)
    if (tokens) url.searchParams.set('tokens', tokens.toString())
    if (topic) url.searchParams.set('topic', topic)
    if (folders) url.searchParams.set('folders', folders)
    url.searchParams.set('type', DEFAULT_TYPE)

    const fetchStartTime = Date.now()
    const response = await withTimeout(
      fetch(url, {
        headers: buildHeaders(apiKey, { 'X-Context7-Source': 'codebuff' }),
        redirect: 'error',
        signal: requestSignal(signal),
      }),
      FETCH_TIMEOUT_MS,
    )
    if (signal?.aborted) return cancelled()
    const fetchDuration = Date.now() - fetchStartTime

    if (!response.ok) {
      logger.error(
        {
          ...apiContext,
          libraryId,
          status: response.status,
          statusText: response.statusText,
          searchDuration,
          fetchDuration,
          totalDuration: Date.now() - apiStartTime,
        },
        `Failed to fetch documentation with status ${response.status}`,
      )
      return exactGap(failureFromResponse(
        response,
        apiKey,
        `Context7 documentation fetch for ${libraryId}`,
      ))
    }
    if (requested && (response.redirected || (response.url && response.url !== url.href))) {
      return exactGap(failure(
        'unavailable',
        `Context7 did not serve the exact documentation endpoint for ${libraryId}.`,
        PARENT_PINNED_FALLBACK,
      ))
    }

    const parseStartTime = Date.now()
    // M3-T1: bounded body read (the fetch timeout only covered the headers).
    const text = await withTimeout(response.text(), BODY_READ_TIMEOUT_MS)
    if (signal?.aborted) return cancelled()
    const parseDuration = Date.now() - parseStartTime
    const totalDuration = Date.now() - apiStartTime

    if (
      !text.trim() ||
      text === 'No content available' ||
      text === 'No context data available'
    ) {
      logger.warn(
        {
          ...apiContext,
          libraryId,
          searchDuration,
          fetchDuration,
          parseDuration,
          totalDuration,
          responseLength: text?.length || 0,
          emptyResponse: true,
        },
        'Received empty or no-content response',
      )
      return exactGap(failure(
        'not_found',
        `Context7 has no documentation content for ${libraryId}${
          topic ? ` (topic: ${topic})` : ''
        }.`,
        'Try a broader topic or another listed library, or use web_search for the docs site.',
      ))
    }

    const estimatedTokens = Math.ceil(text.length / 4) // Rough token estimate
    logger.info(
      {
        ...apiContext,
        libraryId,
        libraryTitle: selectedLibrary.title,
        searchDuration,
        fetchDuration,
        parseDuration,
        totalDuration,
        responseLength: text.length,
        estimatedTokens,
        success: true,
      },
      'Documentation fetch completed successfully',
    )

    return {
      ok: true,
      documentation: text,
      selectedLibrary,
      alternatives,
      ...(selection ? { selection } : {}),
    }
  } catch (error) {
    logger.error(
      {
        ...apiContext,
        libraryId,
        error:
          error instanceof Error
            ? { name: error.name, message: error.message, stack: error.stack }
            : error,
        searchDuration,
        totalDuration: Date.now() - apiStartTime,
        success: false,
      },
      'Error fetching library documentation',
    )
    return exactGap(failureFromError(
      error,
      signal,
      `Context7 documentation fetch for ${libraryId}`,
    ))
  }
}
