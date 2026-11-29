import { createHash } from 'node:crypto'

import type { WebSourceObservation } from '../tools/params/tool/web-search'

export function createWebSourceObservation(params: {
  url: string
  title: string
  text: string
  backend: WebSourceObservation['backend']
  truncated: boolean
  now?: number
  artifact?: WebSourceObservation['artifact']
}): WebSourceObservation {
  const hash = (value: string) =>
    createHash('sha256').update(value).digest('hex')
  const textSha256 = hash(params.text)
  return {
    sourceId: `web:${hash(JSON.stringify([params.url, textSha256, params.backend, params.truncated]))}`,
    url: params.url,
    title: params.title,
    observedAt: new Date(params.now ?? Date.now()).toISOString(),
    excerpt: params.text.slice(0, 1400),
    textSha256,
    coverage: params.truncated ? 'partial' : 'complete',
    backend: params.backend,
    ...(params.artifact ? { artifact: params.artifact } : {}),
  }
}

// An observed HTTP status is stronger than body heuristics. For common login
// and challenge pages served with HTTP 200, look for strong page-level markers
// rather than classifying documentation merely mentioning CAPTCHA or login.
export function webDocumentBlockReason(
  status: number | undefined,
  title: string,
  htmlOrText: string,
): string | undefined {
  if (status !== undefined && [401, 403, 407, 429, 451].includes(status))
    return `HTTP ${status}`
  if (
    /^(?:access denied|just a moment(?:\.\.\.)?|verify (?:that )?you are human|attention required!?|captcha)(?:\s*[|–-].*)?$/i.test(
      title.trim(),
    ) ||
    /(?:id=["'](?:challenge-form|cf-challenge-running)["']|checking your browser before accessing)/i.test(
      htmlOrText.slice(0, 20_000),
    )
  )
    return 'Access challenge'
  if (
    /^(?:sign in|log in|login|authentication required)(?:\s*[|–-].*)?$/i.test(
      title.trim(),
    )
  )
    return 'Authentication required'
  return undefined
}
