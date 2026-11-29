import { researchBackendSchema } from '@codebuff/common/tools/params/tool/web-search'
import { jsonToolResult } from '@codebuff/common/util/messages'
import {
  createWebSourceObservation,
  webDocumentBlockReason,
} from '@codebuff/common/util/web-source-observation'

import { observeResearch, researchMemo } from './research-evidence'
import {
  WEBSEARCH_TIMEOUT_MS,
  executeWebSearch,
  extractLinks,
  fetchPublicWebUrl,
  parseRetryAfterSeconds,
  readResponseTextWithLimit,
  resolveGitHubUrl,
  stripHtml,
} from './web-search-utils'

import type { WebEgressOptions } from './web-search-utils'

import type { CodebuffToolHandlerFunction } from '../handler-function-type'
import type {
  ClientToolCall,
  CodebuffToolCall,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { AgentState } from '@codebuff/common/types/session-state'
import type { ResearchMemo } from './research-evidence'

const MAX_FETCH_LENGTH = 150_000
const TTL_MS = 90_000
const MAX_CACHE_ENTRIES = 64
const MAX_CACHE_CHARS = 1_000_000

type Output = CodebuffToolOutput<'web_search'>

function cacheResult(
  memo: ResearchMemo | undefined,
  key: string,
  output: Output,
  now: number,
) {
  if (!memo) return
  memo.cache.delete(key)
  memo.cache.set(key, {
    until: now + TTL_MS,
    output,
    chars: JSON.stringify(output).length,
  })
  let chars = [...memo.cache.values()].reduce(
    (sum, entry) => sum + entry.chars,
    0,
  )
  for (const [oldKey, entry] of memo.cache) {
    if (memo.cache.size <= MAX_CACHE_ENTRIES && chars <= MAX_CACHE_CHARS) break
    memo.cache.delete(oldKey)
    chars -= entry.chars
  }
}

function recordCooldown(
  memo: ResearchMemo | undefined,
  key: string,
  reason: string,
  seconds: number | undefined,
  now: number,
) {
  const retry = seconds ?? 60
  if (!memo || retry <= 0) return
  memo.cooldowns.set(key, { reason, until: now + retry * 1000 })
  if (memo.cooldowns.size > MAX_CACHE_ENTRIES)
    memo.cooldowns.delete(memo.cooldowns.keys().next().value!)
}

export const handleWebSearch = (async (params: {
  previousToolCallFinished: Promise<void>
  toolCall: CodebuffToolCall<'web_search'>
  logger: Logger
  signal: AbortSignal

  agentStepId: string
  clientSessionId: string
  fingerprintId: string
  repoId: string | undefined
  userInputId: string
  userId: string | undefined
  /** Test seam for DNS/fetch (N05). Production omits it. */
  webEgress?: WebEgressOptions
  agentTemplate?: { id: string }
  agentState?: AgentState
  spawnParams?: Record<string, unknown>
  requestClientToolCall?: (
    call: ClientToolCall<'web_search'>,
  ) => Promise<Output>
  now?: () => number
}): Promise<{
  output: CodebuffToolOutput<'web_search'>
  creditsUsed: number
}> => {
  const {
    previousToolCallFinished,
    toolCall,
    signal,

    agentStepId,
    clientSessionId,
    fingerprintId,
    logger,
    repoId,
    userId,
    userInputId,
    webEgress,
    agentTemplate,
    agentState,
    spawnParams,
    requestClientToolCall,
    now = Date.now,
  } = params
  const {
    query,
    depth,
    url,
    include_links,
    max_links,
    browser,
    documentMode,
    refresh,
  } = toolCall.input

  const startTime = Date.now()
  const logContext = {
    toolCallId: toolCall.toolCallId,
    query,
    url,
    depth,
    userId,
    agentStepId,
    clientSessionId,
    fingerprintId,
    userInputId,
    repoId,
  }

  await previousToolCallFinished

  const creditsUsed = 0
  signal.throwIfAborted()
  const isResearcher = agentTemplate?.id === 'researcher-web'
  const memo =
    isResearcher && agentState?.runId
      ? researchMemo({
          clientSessionId,
          userInputId,
          agentRunId: agentState.runId,
        })
      : undefined
  const selected = researchBackendSchema.safeParse(
    spawnParams?.backend ?? 'auto',
  )
  if (isResearcher && !selected.success) {
    return {
      output: jsonToolResult({
        status: 'unavailable' as const,
        errorMessage: 'Unknown research backend.',
      }),
      creditsUsed,
    }
  }
  const backend = isResearcher && selected.success ? selected.data : 'search'
  if (browser && backend === 'search') {
    return {
      output: jsonToolResult({
        status: 'unavailable' as const,
        backend: 'search' as const,
        errorMessage:
          'This research backend does not provide rendered browser actions. Read a public URL directly instead.',
      }),
      creditsUsed,
    }
  }
  let fallbackReason: string | undefined
  if (
    browser ||
    (url &&
      (backend === 'agent-browser' ||
        (backend === 'auto' && documentMode !== 'direct')))
  ) {
    const output: Output = requestClientToolCall
      ? await requestClientToolCall(toolCall)
      : [
          {
            type: 'json',
            value: {
              backend: 'agent-browser',
              status: 'unavailable',
              errorMessage: 'No managed browser host is attached.',
            },
          },
        ]
    const value = output[0]?.value
    if (
      backend !== 'auto' ||
      !url ||
      !value ||
      !('status' in value) ||
      value.status !== 'unavailable'
    ) {
      return { output: observeResearch(memo, output), creditsUsed }
    }
    // Refused, blocked, malformed and cancelled actions are never retried via
    // a different transport. Only genuine backend unavailability allows auto.
    fallbackReason =
      'errorMessage' in value
        ? value.errorMessage
        : 'Managed browser unavailable'
  }

  if (memo && fallbackReason && memo.notes.size < 16)
    memo.notes.add(`Static fallback: ${fallbackReason.slice(0, 500)}`)
  const selection = isResearcher
    ? {
        backend: 'search' as const,
        ...(fallbackReason ? { fallbackReason } : {}),
      }
    : {}
  const cacheKey = url
    ? JSON.stringify(['url', url, include_links !== false, max_links ?? 40])
    : JSON.stringify([
        'query',
        query?.trim().replace(/\s+/g, ' ').toLowerCase(),
        depth ?? 'standard',
      ])
  let pressureKey = 'query:duckduckgo'
  if (url) {
    try {
      pressureKey = `url:${new URL(url).hostname}`
    } catch {
      /* URL validation in the direct fetch below preserves the error. */
    }
  }
  const cached = memo?.cache.get(cacheKey)
  const cachedValue = cached?.output[0].value
  if (
    !refresh &&
    cached &&
    cached.until > now() &&
    cachedValue &&
    'result' in cachedValue &&
    cachedValue.backend !== 'agent-browser'
  ) {
    return {
      output: [
        {
          type: 'json',
          value: { ...cachedValue, fallbackReason, ...selection, cached: true },
        },
      ],
      creditsUsed,
    }
  }
  const cooling = memo?.cooldowns.get(pressureKey)
  if (cooling && cooling.until > now()) {
    return {
      output: jsonToolResult({
        ...selection,
        status: 'blocked' as const,
        errorMessage: cooling.reason,
        retryAfterSeconds: Math.ceil((cooling.until - now()) / 1000),
        nextStep:
          'Use a different known source rather than repeatedly requesting the blocked endpoint.',
      }),
      creditsUsed,
    }
  }

  // URL-fetch branch: public URL, with DNS pinning and redirect validation.
  if (url) {
    try {
      // GitHub repo URLs → fetch raw README directly for clean content
      const rawUrl = resolveGitHubUrl(url)
      const fetchUrl = rawUrl ?? url
      const isRaw = rawUrl !== null

      const combinedSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(WEBSEARCH_TIMEOUT_MS),
      ])
      const { response, finalUrl } = await fetchPublicWebUrl({
        url: fetchUrl,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (compatible; Codebuff/1.0; +https://openbuff.dev)',
        },
        signal: combinedSignal,
        egress: webEgress,
      })

      if (!response.ok) {
        const reason = webDocumentBlockReason(response.status, '', '')
        const retryAfterSeconds = parseRetryAfterSeconds(
          response.headers.get('retry-after'),
          now(),
        )
        await response.body?.cancel()
        if (reason)
          recordCooldown(memo, pressureKey, reason, retryAfterSeconds, now())
        return {
          output: observeResearch(
            memo,
            jsonToolResult({
              ...selection,
              errorMessage: `Failed to fetch ${finalUrl.href}: HTTP ${response.status} ${response.statusText}`,
              ...(reason
                ? { status: 'blocked' as const, reason, retryAfterSeconds }
                : {}),
            }),
          ),
          creditsUsed,
        }
      }

      const contentType = response.headers.get('content-type') ?? ''
      const { text: rawHtml, truncated: bodyTruncated } =
        await readResponseTextWithLimit({ response })
      const isHtml = !isRaw && contentType.includes('text/html')
      const content = isHtml ? stripHtml(rawHtml) : rawHtml
      const title =
        (isHtml
          ? stripHtml(
              rawHtml.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '',
            )
          : ''
        )
          .trim()
          .slice(0, 500) || finalUrl.href
      const block = webDocumentBlockReason(response.status, title, rawHtml)
      if (block) {
        recordCooldown(memo, pressureKey, block, undefined, now())
        return {
          output: observeResearch(
            memo,
            jsonToolResult({
              ...selection,
              status: 'blocked' as const,
              errorMessage: block,
            }),
          ),
          creditsUsed,
        }
      }
      const truncated = bodyTruncated || content.length > MAX_FETCH_LENGTH
      const observedText = content.slice(0, MAX_FETCH_LENGTH)
      const result = truncated
        ? observedText +
          '\n\n[Content truncated — page exceeded the safe fetch limit]'
        : content

      // Extract links from HTML pages (not raw text/markdown)
      const shouldExtractLinks = include_links !== false && isHtml
      const links = shouldExtractLinks
        ? extractLinks(rawHtml, finalUrl.href, max_links ?? 40)
        : undefined

      logger.info(
        {
          ...logContext,
          durationMs: Date.now() - startTime,
          contentLength: content.length,
          linkCount: links?.length ?? 0,
          isRaw,
        },
        'URL fetch completed',
      )
      const sourceLink = { href: finalUrl.href, text: finalUrl.href }
      const provenanceLinks = [
        sourceLink,
        ...(links ?? []).filter((link) => link.href !== finalUrl.href),
      ]
      const source =
        observedText.trim() &&
        (!contentType ||
          /^(?:text\/|application\/(?:json|xml|[^;]*\+xml))/i.test(contentType))
          ? createWebSourceObservation({
              url: finalUrl.href,
              title,
              text: observedText,
              backend: 'search',
              truncated,
              now: now(),
            })
          : undefined
      const output: Output = jsonToolResult({
        ...selection,
        result,
        links: provenanceLinks,
        ...(source ? { source } : {}),
      })
      if (source && !truncated) cacheResult(memo, cacheKey, output, now())
      return { output: observeResearch(memo, output), creditsUsed }
    } catch (error) {
      const errorMessage = `Error fetching ${url}: ${
        error instanceof Error ? error.message : 'Unknown error'
      }`
      logger.error(
        { ...logContext, error, durationMs: Date.now() - startTime },
        'URL fetch failed',
      )
      return {
        output: jsonToolResult({ ...selection, errorMessage }),
        creditsUsed,
      }
    }
  }

  // Search branch: use Open Websearch as an in-process library.
  if (!query) {
    return {
      output: jsonToolResult({
        errorMessage: 'Either query or url must be provided',
      }),
      creditsUsed,
    }
  }

  try {
    const searchResult = await executeWebSearch(
      query,
      depth ?? 'standard',
      AbortSignal.any([signal, AbortSignal.timeout(WEBSEARCH_TIMEOUT_MS)]),
      webEgress,
      now,
    )

    if ('error' in searchResult) {
      if (searchResult.status === 'blocked')
        recordCooldown(
          memo,
          pressureKey,
          searchResult.error,
          searchResult.retryAfterSeconds,
          now(),
        )
      logger.warn(
        {
          ...logContext,
          error: searchResult.error,
          durationMs: Date.now() - startTime,
        },
        'Web search returned error',
      )
      return {
        output: observeResearch(
          memo,
          jsonToolResult({
            ...selection,
            errorMessage: searchResult.error,
            status: searchResult.status,
            reason: searchResult.reason,
            nextStep: searchResult.nextStep,
            ...(searchResult.retryAfterSeconds !== undefined
              ? { retryAfterSeconds: searchResult.retryAfterSeconds }
              : {}),
          }),
        ),
        creditsUsed,
      }
    }

    if (searchResult.results.length === 0) {
      logger.warn(
        { ...logContext, durationMs: Date.now() - startTime },
        'Web search returned no results',
      )
      return {
        output: jsonToolResult({
          errorMessage: `No search results found for "${query}"`,
          status: 'no_results',
          reason: 'DuckDuckGo returned a normal results page with no matches.',
          nextStep: 'Try a broader or differently worded query.',
        }),
        creditsUsed,
      }
    }

    logger.info(
      {
        ...logContext,
        durationMs: Date.now() - startTime,
        resultCount: searchResult.results.length,
      },
      'Search completed',
    )
    const output: Output = jsonToolResult({
      ...selection,
      result: searchResult.results
        .map(
          (item, index) =>
            `${index + 1}. ${item.title || item.url}\n${item.description}\nSource: ${item.url}`,
        )
        .join('\n\n'),
      links: searchResult.results
        .filter((item) => item.url)
        .map((item) => ({ href: item.url, text: item.title || item.url })),
    })
    cacheResult(memo, cacheKey, output, now())
    return { output, creditsUsed }
  } catch (error) {
    const durationMs = Date.now() - startTime

    const errorMessage = `Error performing web search for "${query}": ${
      error instanceof Error ? error.message : 'Unknown error'
    }`
    logger.error(
      { ...logContext, error, durationMs },
      'Search failed with error',
    )
    return { output: jsonToolResult({ errorMessage }), creditsUsed }
  }
}) satisfies CodebuffToolHandlerFunction<'web_search'>
