import { randomUUID } from 'node:crypto'

import { createProviderHostContext, getCapturedProviderConfig } from './host-config'
import { getModelForRequest } from './impl/model-provider'
import { resolveProviderRoutePlan } from './provider-config'

import type { HostConfigSnapshot } from './host-config'
import type { ModelResult } from './impl/model-provider'
import type { LanguageModelV2StreamPart } from '@ai-sdk/provider'

export type ProviderProbeResult =
  | { status: 'verified'; provider?: string; api?: ModelResult['apiProtocol'] }
  | { status: 'cancelled' | 'timed-out' | 'failed' }
  | { status: 'refused'; reason: 'capped-spending' | 'unavailable-route' }

function waitWithAbort<T>(operation: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort)
    const abort = () => { cleanup(); reject(signal.reason) }
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    operation.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
}

/** Explicit live probe. Sends only a fixed, short prompt. No tools, retries, or backups. */
export async function probeProviderRoute(params: {
  snapshot: HostConfigSnapshot
  model: string
  signal?: AbortSignal
}): Promise<ProviderProbeResult> {
  const timeout = AbortSignal.timeout(15_000)
  const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout
  let reader: ReadableStreamDefaultReader<LanguageModelV2StreamPart> | undefined
  try {
    signal.throwIfAborted()
    const loadedConfig = getCapturedProviderConfig(params.snapshot)
    const spending = loadedConfig.config.spending
    if (spending && spending.mode !== 'uncapped') return { status: 'refused', reason: 'capped-spending' }
    const { kind, candidates } = resolveProviderRoutePlan({ model: params.model, loadedConfig })
    const candidate = candidates[0]
    if (!candidate) return { status: 'refused', reason: 'unavailable-route' }
    const selected = await waitWithAbort(getModelForRequest({ apiKey: '', model: candidate.model,
      preferModelParam: true, ...(kind === 'named' && { routeCandidate: candidate }),
      providerContext: createProviderHostContext(params.snapshot), sessionId: randomUUID(),
    }), signal)
    if (selected.effectiveModel !== candidate.model || typeof selected.model === 'string' || selected.model.specificationVersion !== 'v2')
      return { status: 'refused', reason: 'unavailable-route' }
    signal.throwIfAborted()
    const response = await waitWithAbort(selected.model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Reply with OK.' }] }],
      abortSignal: signal,
      maxOutputTokens: Math.min(32, selected.maxOutputTokens ?? 32),
    }), signal)
    reader = response.stream.getReader()
    let textReceived = false
    for (;;) {
      const part = await waitWithAbort(reader.read(), signal)
      if (part.done || part.value.type === 'error') break
      if (part.value.type === 'text-delta' && part.value.delta.trim()) textReceived = true
      if (part.value.type === 'finish') {
        if (textReceived && (part.value.finishReason === 'stop' || part.value.finishReason === 'length')) {
          return { status: 'verified', ...(selected.providerId && { provider: selected.providerId }),
            ...(selected.apiProtocol && { api: selected.apiProtocol }) }
        }
        break
      }
    }
    return { status: 'failed' }
  } catch {
    if (params.signal?.aborted) return { status: 'cancelled' }
    if (timeout.aborted) return { status: 'timed-out' }
    return { status: 'failed' }
  } finally {
    if (reader) {
      // No adapter cleanup can extend the probe's user-visible deadline.
      void reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }
}
