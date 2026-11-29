import { createHash, randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import path from 'node:path'

import {
  parseRetryAfterSeconds,
  resolveSafePublicWebTarget,
} from '@codebuff/agent-runtime/tools/handlers/tool/web-search-utils'
import { classifyHost } from '@codebuff/common/util/ip-address-policy'
import {
  createWebSourceObservation,
  webDocumentBlockReason,
} from '@codebuff/common/util/web-source-observation'

import { ExecutionRefusalError } from '../services/execution-launch'
import {
  BrowserDaemonError,
  BrowserTransportError,
  BrowserUnavailableError,
  selectResearchBrowserExecutable,
  startAgentBrowser,
} from './agent-browser-process'
import {
  createBrowserArtifacts,
  readCapturedBrowserMedia,
} from './browser-research-artifacts'
import { startBrowserResearchEgress } from './browser-research-egress'
import { createResearchNavigationGate } from './browser-research-pressure'
import { raceAbort } from './concurrency'

import type {
  CodebuffToolCall,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'
import type {
  BrowserResearchAction,
  BrowserResearchResult,
  WebArtifact,
} from '@codebuff/common/tools/params/tool/web-search'
import type {
  ResourceRequestPort,
  UsePermit,
} from '@codebuff/common/types/contracts/execution-context'
import type {
  AgentBrowserSession,
  ResearchBrowserContext,
} from './agent-browser-process'

const TTL_MS = 90_000
const ACTION_TIMEOUT_MS = 22_000
const INLINE_LIMIT = 12_000
const TEXT_LIMIT = 150_000
const CACHE_LIMIT = 64
const MAX_OPEN_TABS = 12

type Egress = Awaited<ReturnType<typeof startBrowserResearchEgress>>
type Result = CodebuffToolOutput<'web_search'>
type Call = CodebuffToolCall<'web_search'>['input']
type Link = NonNullable<BrowserResearchResult['links']>[number]
type State = {
  tail: Promise<unknown>
  cancellation: AbortController
  session?: AgentBrowserSession
  cleanup?: () => Promise<void>
  proxy?: Egress
  document?: { url: string; status: number; retryAfterSeconds?: number }
  persist: ReturnType<typeof createBrowserArtifacts>
  snapshot?: { id: string; url: string; links: Map<string, Link> }
  cache: Map<string, { until: number; value: BrowserResearchResult }>
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function text(value: unknown, cap = 4096): string {
  return typeof value === 'string' ? value.slice(0, cap) : ''
}
function answer(fields: Omit<BrowserResearchResult, 'backend'>): Result {
  return [{ type: 'json', value: { backend: 'agent-browser', ...fields } }]
}
function publicBrowserUrl(raw: string) {
  const url = new URL(raw)
  const http = url.protocol === 'http:'
  if (
    (!http && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.port ||
    classifyHost(url.hostname).blocked
  ) {
    throw new Error(
      'Rendered research only permits public HTTP(S) URLs on their standard ports, without credentials.',
    )
  }
  return url.href
}
function remember<K, V>(map: Map<K, V>, key: K, value: V) {
  map.delete(key)
  map.set(key, value)
  if (map.size > CACHE_LIMIT) map.delete(map.keys().next().value!)
}
function getSnapshotLinks(value: Record<string, unknown>, url: string): Link[] {
  if (!isObject(value.refs)) return []
  const matches = text(value.snapshot, TEXT_LIMIT).matchAll(
    /^\s*- link (.{0,400}) \[ref=(e\d+), url=([^\r\n]+)\]\s*$/gm,
  )
  const links: Link[] = []
  for (const [, , ref, href] of matches) {
    if (!ref || !href || links.length >= 60) break
    const info = value.refs[ref]
    if (!isObject(info) || info.role !== 'link') continue
    try {
      links.push({
        href: publicBrowserUrl(new URL(href, url).href),
        text: text(info.name, 250),
        ref: '@' + ref,
      })
    } catch {
      // A page can point at private hosts, credentials or non-web schemes.
    }
  }
  return links
}
function parseTabs(value: Record<string, unknown>) {
  if (!Array.isArray(value.tabs))
    throw new BrowserTransportError('Invalid browser tab list.')
  return value.tabs.slice(0, 50).flatMap((tab: unknown) => {
    if (!isObject(tab)) return []
    const id = text(tab.tabId, 20)
    return /^t[1-9]\d{0,8}$/.test(id)
      ? [
          {
            id,
            url: text(tab.url),
            title: text(tab.title, 500),
            active: tab.active === true,
          },
        ]
      : []
  })
}

/** Per SDK run; only trusted runtime actor keys can address a private session. */
export function createBrowserResearch(options: {
  environment: Readonly<Record<string, string | undefined>>
  inheritedNames: readonly string[]
  resolve?: typeof resolveSafePublicWebTarget
  startEgress?: typeof startBrowserResearchEgress
  now?: () => number
}) {
  const now = options.now ?? Date.now
  const resolve = options.resolve ?? resolveSafePublicWebTarget
  const abort = new AbortController()
  const actors = new Map<string, State>()
  const cooldowns = new Map<string, { until: number; reason: string }>()
  const artifactBudget = { bytes: 0, files: 0 }
  const navigateWithHost = createResearchNavigationGate()
  let pinnedExecutable: Promise<Buffer> | undefined
  let closing: Promise<void> | undefined

  async function stop(state: State) {
    const { cleanup, proxy } = state
    state.snapshot = undefined
    state.document = undefined
    state.cache.clear()
    // Close egress immediately even when physical process cleanup is uncertain.
    const results = await Promise.allSettled([proxy?.close(), cleanup?.()])
    const failure = results.find((result) => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
    state.session = undefined
    state.cleanup = undefined
    state.proxy = undefined
  }

  async function perform(
    state: State,
    input: Call,
    context: ResearchBrowserContext,
  ): Promise<Result> {
    const ownerSignal =
      context.signal && context.execution.signal
        ? AbortSignal.any([context.signal, context.execution.signal])
        : (context.signal ?? context.execution.signal)
    const timeout = AbortSignal.timeout(ACTION_TIMEOUT_MS)
    const signal = AbortSignal.any([
      abort.signal,
      state.cancellation.signal,
      timeout,
      ...(ownerSignal ? [ownerSignal] : []),
    ])
    let starting = false
    let opened: string | undefined
    try {
      signal.throwIfAborted()
      const action =
        input.browser ??
        (input.url ? { type: 'open' as const, url: input.url } : undefined)
      if (!action)
        return answer({
          status: 'denied',
          errorMessage:
            'A document URL or read-only browser action is required.',
        })
      if ('url' in action) {
        try {
          opened = publicBrowserUrl(action.url)
        } catch (error) {
          return answer({
            status: 'denied',
            errorMessage: (error as Error).message,
          })
        }
        if (input.url && !input.refresh) {
          const cached = state.cache.get(opened)
          if (cached && cached.until > now()) {
            if (cached.value.source?.artifact)
              context.captureArtifact?.(cached.value.source.artifact)
            return answer({ ...cached.value, cached: true })
          }
        }
        const cooling = cooldown(opened)
        if (cooling) return cooling
        try {
          await raceAbort(resolve(opened), signal)
        } catch (error) {
          signal.throwIfAborted()
          return answer({
            status: 'denied',
            url: opened,
            errorMessage: (error as Error).message,
          })
        }
      }
      if (!state.session) {
        if (!opened)
          return answer({
            status: 'error',
            errorMessage:
              'Open a document URL before inspecting the rendered browser.',
          })
        starting = true
        const executable = await raceAbort(
          (pinnedExecutable ??= selectResearchBrowserExecutable(
            options.environment,
          )),
          signal,
        )
        signal.throwIfAborted()
        const proxy = await (options.startEgress ?? startBrowserResearchEgress)(
          { resolve },
        )
        state.proxy = proxy
        state.session = await startAgentBrowser({
          executable,
          proxyUrl: proxy.url,
          inheritedNames: options.inheritedNames,
          context,
          signal,
          onOwnerAbort: () => {
            void proxy.close().catch(() => {})
          },
          trackCleanup: (cleanup) => {
            state.cleanup = cleanup
          },
        })
        starting = false
      }
      const session = state.session
      const leases: ResourceRequestPort[] = []
      const permits: UsePermit[] = []
      try {
        const digest = createHash('sha256')
          .update(JSON.stringify(['browser.research.v1', action]))
          .digest('hex')
        for (const resource of session.resources) {
          const requested = resource.request(context.execution)
          if (!requested.ok) throw new ExecutionRefusalError(requested)
          leases.push(requested.value)
          const permit = await requested.value.admitUse(digest)
          if (!permit.ok) throw new ExecutionRefusalError(permit)
          permits.push(permit.value)
        }
        signal.throwIfAborted()
        const use = (index: number): Promise<Result> => {
          const lease = leases[index]
          if (!lease)
            return act(
              state,
              session,
              action,
              input.url ? opened : undefined,
              opened,
              signal,
              input.refresh === true,
              context.captureArtifact,
            )
          const admitted = lease.useNow(permits[index]!, () => use(index + 1))
          if (!admitted.ok) throw new ExecutionRefusalError(admitted)
          return admitted.value
        }
        const result = await use(0)
        signal.throwIfAborted()
        return result
      } finally {
        for (const lease of leases) lease.release()
      }
    } catch (error) {
      if (
        starting ||
        signal.aborted ||
        error instanceof BrowserTransportError
      ) {
        try {
          await stop(state)
        } catch (cleanup) {
          return answer({
            status: 'error',
            errorMessage: (cleanup as Error).message,
          })
        }
      }
      if (
        ownerSignal?.aborted ||
        abort.signal.aborted ||
        state.cancellation.signal.aborted
      )
        return answer({
          status: 'cancelled',
          errorMessage: 'Browser research was cancelled.',
        })
      const status =
        error instanceof ExecutionRefusalError
          ? error.refusal.reason === 'unavailable'
            ? 'unavailable'
            : error.refusal.reason === 'cancelled'
              ? 'cancelled'
              : 'denied'
          : error instanceof BrowserUnavailableError || starting
            ? 'unavailable'
            : 'error'
      return answer({
        status,
        ...(opened ? { url: opened } : {}),
        errorMessage: timeout.aborted
          ? error instanceof BrowserTransportError
            ? error.message
            : 'Browser action exceeded its time budget.'
          : (error instanceof Error
              ? error.message
              : 'Browser action failed.'
            ).slice(0, 1000),
      })
    }
  }

  function cooldown(url: string): Result | undefined {
    const blocked = cooldowns.get(new URL(url).hostname)
    if (blocked && blocked.until > now())
      return answer({
        status: 'blocked',
        url,
        errorMessage: blocked.reason,
        retryAfterSeconds: Math.ceil((blocked.until - now()) / 1000),
      })
    return undefined
  }

  async function act(
    state: State,
    session: AgentBrowserSession,
    action: BrowserResearchAction,
    cacheUrl: string | undefined,
    opened: string | undefined,
    signal: AbortSignal,
    refresh: boolean,
    captureArtifact?: ResearchBrowserContext['captureArtifact'],
  ): Promise<Result> {
    const send = (command: Record<string, unknown>) =>
      session.command(command, signal)
    const current = async () =>
      publicBrowserUrl(text((await send({ action: 'url' })).url))
    const navigate = (url: string) =>
      navigateWithHost(url, signal, async () => {
        const cooling = cooldown(url)
        if (cooling) return cooling
        state.snapshot = undefined
        state.document = undefined
        await send({ action: 'requests', type: 'document' }) // enable the browser's own Network observations
        await send({ action: 'requests', clear: true })
        let data: Record<string, unknown>
        try {
          data = await send({
            action: 'navigate',
            url,
            waitUntil: 'domcontentloaded',
            ...(refresh
              ? { headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' } }
              : {}),
          })
        } catch (error) {
          if (
            error instanceof BrowserDaemonError &&
            /ERR_(BLOCKED_BY_CLIENT|TUNNEL_CONNECTION_FAILED)/.test(
              error.message,
            )
          ) {
            return answer({
              status: 'blocked',
              url,
              errorMessage: error.message,
            })
          }
          throw error
        }
        const finalUrl = publicBrowserUrl(text(data.url))
        const title = text(data.title, 500)
        const observed = await send({
          action: 'requests',
          type: 'document',
          filter: new URL(finalUrl).hostname,
        })
        // Only a unique matching document response from this navigation window
        // is attributed. Subresources and page-authored JS are not HTTP evidence.
        const matches = Array.isArray(observed.requests)
          ? observed.requests.filter(
              (request: unknown) =>
                isObject(request) &&
                request.url === finalUrl &&
                request.resourceType === 'Document' &&
                typeof request.status === 'number',
            )
          : []
        if (matches.length === 1) {
          const entry = matches[0]!
          const headers = isObject(entry.responseHeaders)
            ? Object.entries(entry.responseHeaders)
            : []
          const raw = headers.find(
            ([name]) => name.toLowerCase() === 'retry-after',
          )?.[1]
          state.document = {
            url: finalUrl,
            status: entry.status,
            retryAfterSeconds: parseRetryAfterSeconds(
              typeof raw === 'string' ? raw : null,
              now(),
            ),
          }
        }
        return (
          blockedDocument(finalUrl, title) ??
          answer({ status: 'ok', url: finalUrl, title })
        )
      })
    const blockedDocument = (url: string, title: string, content = '') => {
      const metadata = state.document?.url === url ? state.document : undefined
      const status = metadata?.status
      const reason = webDocumentBlockReason(status, title, content)
      if (reason) {
        const retryAfterSeconds = metadata?.retryAfterSeconds
        const seconds = retryAfterSeconds ?? (status === 429 ? 60 : 0)
        if (seconds > 0)
          remember(cooldowns, new URL(url).hostname, {
            until: now() + seconds * 1000,
            reason,
          })
        return answer({
          status: 'blocked',
          url,
          title,
          errorMessage: reason,
          retryAfterSeconds,
        })
      }
      if (status && status >= 400)
        return answer({
          status: 'error',
          url,
          title,
          errorMessage: `HTTP ${status}`,
        })
      return undefined
    }
    if (action.type === 'open' || action.type === 'new_tab') {
      if (action.type === 'new_tab') {
        if (
          parseTabs(await send({ action: 'tab_list' })).length >= MAX_OPEN_TABS
        )
          return answer({
            status: 'error',
            errorMessage: 'Browser tab limit reached.',
          })
        await send({ action: 'tab_new' })
      }
      const result = await navigate(opened!)
      if (
        !cacheUrl ||
        (result[0].value as BrowserResearchResult).status !== 'ok'
      )
        return result
    } else if (action.type === 'wait_for_text') {
      await send({ action: 'wait', text: action.text, timeout: 10_000 })
      return answer({ status: 'ok', url: await current() })
    } else if (action.type === 'tabs') {
      return answer({
        status: 'ok',
        tabs: parseTabs(await send({ action: 'tab_list' })),
      })
    } else if (action.type === 'switch_tab') {
      state.snapshot = undefined
      state.document = undefined
      const switched = await send({ action: 'tab_switch', tabId: action.tab })
      return answer({
        status: 'ok',
        url: text(switched.url),
        title: text(switched.title, 500),
      })
    } else if (action.type === 'follow') {
      const ref = '@' + action.ref.replace(/^@/, '')
      const snap = state.snapshot
      const link = snap?.links.get(ref)
      if (
        !snap ||
        snap.id !== action.snapshotId ||
        !link ||
        snap.url !== (await current())
      ) {
        return answer({
          status: 'error',
          errorMessage:
            'Stale or unknown link reference; take a fresh snapshot.',
        })
      }
      try {
        // Recheck the current live href and document instead of clicking an
        // arbitrary event handler (which could submit data or change state).
        const live = await send({
          action: 'getattribute',
          selector: ref,
          attribute: 'href',
        })
        if (
          live.origin !== snap.url ||
          !live.value ||
          publicBrowserUrl(new URL(text(live.value), snap.url).href) !==
            link.href
        )
          throw new Error('Link changed')
      } catch (error) {
        if (signal.aborted || error instanceof BrowserTransportError)
          throw error
        state.snapshot = undefined
        return answer({
          status: 'error',
          errorMessage: 'Link changed; take a fresh snapshot.',
        })
      }
      const cooling = cooldown(link.href)
      if (cooling) return cooling
      return navigate(link.href)
    } else if (action.type === 'snapshot') {
      const url = await current()
      const data = await send({
        action: 'snapshot',
        interactive: true,
        compact: true,
        urls: true,
      })
      if (text(data.origin) !== url || typeof data.snapshot !== 'string')
        return answer({
          status: 'partial',
          url,
          errorMessage: 'The page changed while taking the snapshot.',
        })
      const links = getSnapshotLinks(data, url)
      const snapshotId = randomUUID()
      state.snapshot = {
        id: snapshotId,
        url,
        links: new Map(links.map((link) => [link.ref!, link])),
      }
      const retained = data.snapshot.slice(0, TEXT_LIMIT)
      let artifact: WebArtifact | undefined
      let artifactError: string | undefined
      try {
        artifact = await state.persist(Buffer.from(retained), 'text/plain')
        signal.throwIfAborted()
        captureArtifact?.(artifact)
      } catch (error) {
        artifactError = (error as Error).message
      }
      return answer({
        status:
          data.snapshot.length > TEXT_LIMIT ||
          (!artifact && retained.length > INLINE_LIMIT)
            ? 'partial'
            : 'ok',
        url,
        snapshotId,
        links,
        result: retained.slice(0, INLINE_LIMIT),
        artifact,
        artifactError,
      })
    } else if (action.type === 'screenshot' || action.type === 'pdf') {
      const url = await current()
      const mediaType = action.type === 'pdf' ? 'application/pdf' : 'image/png'
      const filename = path.join(
        session.work,
        `${randomUUID()}.${action.type === 'pdf' ? 'pdf' : 'png'}`,
      )
      try {
        await send({
          action: action.type,
          path: filename,
          ...(action.type === 'screenshot' ? { format: 'png' } : {}),
        })
        const content = await readCapturedBrowserMedia(filename)
        signal.throwIfAborted()
        if (url !== (await current()))
          return answer({
            status: 'error',
            errorMessage:
              'The page changed during media capture; retry from the intended page.',
          })
        const artifact = await state.persist(content, mediaType)
        signal.throwIfAborted()
        captureArtifact?.(artifact)
        const value: BrowserResearchResult = {
          backend: 'agent-browser',
          status: 'ok',
          url,
          artifact,
        }
        if (mediaType === 'image/png')
          return [
            { type: 'json', value },
            { type: 'media', mediaType, data: content.toString('base64') },
          ]
        return [{ type: 'json', value }]
      } finally {
        await rm(filename, { force: true }).catch(() => {})
      }
    }
    const data = await send({ action: 'read' })
    const url = publicBrowserUrl(text(data.finalUrl ?? data.url))
    const title = text((await send({ action: 'title' })).title, 500) || url
    if (url !== (await current()))
      return answer({
        status: 'partial',
        url,
        errorMessage:
          'The page changed during the read; take a fresh observation.',
      })
    const document = typeof data.content === 'string' ? data.content : ''
    const retained = document.slice(0, TEXT_LIMIT)
    const blocked = blockedDocument(url, title, retained)
    if (blocked) return blocked
    if (!retained.trim())
      return answer({
        status: 'partial',
        url,
        title,
        errorMessage:
          'No rendered document text was observed. Wait for the expected content, then read again.',
      })
    let artifact: WebArtifact | undefined
    let artifactError: string | undefined
    try {
      artifact = await state.persist(Buffer.from(retained), 'text/plain')
      signal.throwIfAborted()
      captureArtifact?.(artifact)
    } catch (error) {
      artifactError = (error as Error).message
    }
    signal.throwIfAborted()
    const observedText = artifact ? retained : retained.slice(0, INLINE_LIMIT)
    const partial =
      data.truncated === true ||
      data.incomplete === true ||
      document.length > observedText.length
    const source = createWebSourceObservation({
      url,
      title,
      text: observedText,
      backend: 'agent-browser',
      truncated: partial,
      now: now(),
      artifact,
    })
    const value: BrowserResearchResult = {
      backend: 'agent-browser',
      status: partial ? 'partial' : 'ok',
      url,
      title,
      source,
      result: retained.slice(0, INLINE_LIMIT),
      artifactError,
    }
    if (cacheUrl && !partial) {
      const entry = { value, until: now() + TTL_MS }
      remember(state.cache, cacheUrl, entry)
      remember(state.cache, url, entry)
    }
    return [{ type: 'json', value }]
  }

  return {
    execute(
      key: string,
      input: Call,
      context: ResearchBrowserContext,
    ): Promise<Result> {
      if (
        abort.signal.aborted ||
        context.signal?.aborted ||
        context.execution.signal?.aborted
      )
        return Promise.resolve(
          answer({
            status: 'cancelled',
            errorMessage: 'Browser research was cancelled before admission.',
          }),
        )
      let state = actors.get(key)
      if (!state) {
        state = {
          tail: Promise.resolve(),
          cancellation: new AbortController(),
          cache: new Map(),
          persist: createBrowserArtifacts(artifactBudget),
        }
        actors.set(key, state)
      }
      const own = state
      const next = state.tail.then(() => perform(own, input, context))
      state.tail = next.catch(() => {})
      return next
    },
    async closeOwner(key: string): Promise<void> {
      const state = actors.get(key)
      if (!state) return
      state.cancellation.abort()
      await state.tail
      await stop(state)
      actors.delete(key)
    },
    close(): Promise<void> {
      return (closing ??= (async () => {
        abort.abort()
        const results = await Promise.allSettled(
          [...actors.values()].map(async (state) => {
            await state.tail
            await stop(state)
          }),
        )
        actors.clear()
        const failed = results.find((result) => result.status === 'rejected')
        if (failed?.status === 'rejected') throw failed.reason
      })())
    },
  }
}
