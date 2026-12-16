import type { IndexingConfig } from '@codebuff/indexer'
import type { SourceIndexReader } from '@codebuff/indexer/source-index'
import type { loadProviderConfigSync } from '@openbuff/sdk'

import { getProjectRoot } from '../project-files'
import { getProjectSourceIndex } from './project-source-index'

export type IndexStatusChip = {
  label: string
  tone: 'secondary' | 'warning' | 'error'
} | null

export type IndexStatusPeek = {
  state: string
  refreshing: boolean
  diagnosticsCount?: number
  errorCode?: string
} | null

const PEEK_CACHE_TTL_MS = 200
const IDLE_PEEK_CACHE_TTL_MS = 5_000
const PROVIDER_CONFIG_RETRY_MS = 5_000
const PROVIDER_CONFIG_REVALIDATE_MS = 30_000

type StatusSource = Pick<SourceIndexReader, 'status'>
type IndexStatusTestOverrides = {
  now?: () => number
  getRoot?: () => string
  getSourceIndex?: (root: string) => StatusSource | undefined
  loadProviderConfig?: () => ReturnType<typeof loadProviderConfigSync>
  getStatus?: (root: string, indexing: IndexingConfig) => NonNullable<IndexStatusPeek>
}

type PeekCache = {
  root: string
  source?: StatusSource
  value: IndexStatusPeek
  refreshAt: number
  pending: boolean
  indexing?: IndexingConfig
  reloadAt: number
}
let active: PeekCache | undefined
let overrides: IndexStatusTestOverrides = {}

export function _setIndexStatusTestOverrides(next: IndexStatusTestOverrides): void {
  overrides = next
  active = undefined
}

export function _resetIndexStatusTestState(): void {
  _setIndexStatusTestOverrides({})
}

function compactStatus(status: NonNullable<IndexStatusPeek>): IndexStatusPeek {
  if (status.state === 'disabled') return null
  return {
    state: status.state,
    refreshing: status.refreshing,
    ...(status.diagnosticsCount ? { diagnosticsCount: status.diagnosticsCount } : {}),
    ...(status.errorCode ? { errorCode: status.errorCode } : {}),
  }
}

// Synchronous injected readers retain their config caching contract. In
// production the shared project resolver owns config and backend selection.
function peekInjected(cache: PeekCache, now: number): IndexStatusPeek {
  if (now >= cache.reloadAt) {
    cache.indexing = undefined
    cache.reloadAt = now + PROVIDER_CONFIG_RETRY_MS
    cache.indexing = overrides.loadProviderConfig?.()?.config?.indexing
    cache.reloadAt = now + PROVIDER_CONFIG_REVALIDATE_MS
  }
  if (!cache.indexing || cache.indexing.enabled === false) return null
  return compactStatus(overrides.getStatus!(cache.root, cache.indexing))
}

async function refresh(cache: PeekCache, source: StatusSource): Promise<void> {
  cache.pending = true
  try {
    const status = await source.status()
    cache.value = compactStatus({
      state: status.state,
      refreshing: status.refreshing,
      diagnosticsCount: status.diagnostics.length,
      errorCode: status.lastBuildError?.code,
    })
  } catch {
    cache.value = { state: 'failed', refreshing: false }
    cache.refreshAt = (overrides.now ?? Date.now)() + PROVIDER_CONFIG_RETRY_MS
  } finally {
    cache.pending = false
  }
}

/** Return the last settled value synchronously while polling the shared engine. */
export function peekIndexStatus(): IndexStatusPeek {
  const now = (overrides.now ?? Date.now)()
  let root: string
  try {
    root = (overrides.getRoot ?? getProjectRoot)()
  } catch {
    active = undefined
    return null
  }
  let source: StatusSource | undefined
  if (!overrides.getStatus) {
    try {
      source = (overrides.getSourceIndex ?? getProjectSourceIndex)(root)
    } catch {
      active = undefined
      return { state: 'failed', refreshing: false }
    }
    if (!source) {
      active = undefined
      return null
    }
  }
  // Each selection gets its own cell. An old promise can only update its
  // detached cell, even after switching away and back to the same root.
  if (!active || active.root !== root || active.source !== source) {
    active = { root, source, value: null, refreshAt: 0, pending: false, reloadAt: 0 }
  }
  const cache = active
  if (cache.pending || now < cache.refreshAt) return cache.value
  const ttlMs =
    source &&
    cache.value &&
    cache.value.state === 'ready' &&
    !cache.value.refreshing &&
    !cache.value.errorCode
      ? IDLE_PEEK_CACHE_TTL_MS
      : PEEK_CACHE_TTL_MS
  cache.refreshAt = now + ttlMs
  if (source) {
    void refresh(cache, source)
  } else {
    try {
      cache.value = peekInjected(cache, now)
    } catch {
      cache.value = null
    }
  }
  return cache.value
}

export function formatIndexStatusChip(status: IndexStatusPeek): IndexStatusChip {
  if (!status) return null
  if (status.state === 'disabled' || status.state === 'empty') return null
  if (status.errorCode === 'recovery-required') {
    return { label: 'idx recovery required', tone: 'error' }
  }
  if (status.state === 'failed') {
    return { label: 'idx failed', tone: 'error' }
  }
  if (status.state === 'degraded') {
    const { diagnosticsCount } = status
    const label =
      diagnosticsCount && diagnosticsCount > 0
        ? `idx degraded · ${diagnosticsCount} parse err`
        : 'idx degraded'
    return { label, tone: 'warning' }
  }
  if (status.state === 'building') {
    return { label: 'idx building', tone: 'warning' }
  }
  if (status.refreshing) {
    return { label: 'idx refreshing', tone: 'warning' }
  }
  if (status.state === 'stale') {
    return { label: 'idx stale', tone: 'warning' }
  }
  // Healthy snapshots are silent; only building / refreshing / stale / failed / degraded / recovery-required show.
  return null
}

export function shouldForceStatusLineForIndex(
  status: { state: string; refreshing: boolean; errorCode?: string } | null,
): boolean {
  if (!status) return false
  // 'degraded' and 'recovery-required' render warning/error chips in
  // formatIndexStatusChip, so like building/failed they must force the status
  // line to render.
  return (
    status.errorCode === 'recovery-required' ||
    status.state === 'building' ||
    status.state === 'degraded' ||
    status.state === 'failed' ||
    status.refreshing
  )
}
