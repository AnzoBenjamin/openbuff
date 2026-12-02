import type {
  ContextArchiveBodyReference,
  ContextArchiveConversationSelector,
  ContextArchiveRetentionReceipt,
} from './context-archive'

export const CONTEXT_ARCHIVE_MAX_SEARCH_SOURCE_RUN_IDS = 16
export const CONTEXT_ARCHIVE_MAX_SEARCH_QUERY_CHARS = 512

/** A scope is exact, not normalized; reject inputs SQLite cannot round-trip. */
export function isContextArchiveSearchScope(
  value: unknown,
): value is readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > CONTEXT_ARCHIVE_MAX_SEARCH_SOURCE_RUN_IDS
  )
    return false
  for (const id of value) {
    if (
      typeof id !== 'string' ||
      id.length > 2048 ||
      !id.trim() ||
      /[\u0000\uD800-\uDFFF]/u.test(id)
    )
      return false
  }
  return true
}

export type ContextArchiveSearchMatch = {
  runId: string
  archivedAt: number
  step: number
  toolName: string
  toolCallId: string
  snippet: string
  role?: ContextArchiveConversationSelector['role']
  message?: ContextArchiveConversationSelector
  body?: ContextArchiveBodyReference
  /** UTF-8-safe page start near a term in the verified original, never in a snippet. */
  matchOffsetBytes?: number
}

export type ContextArchiveSearchOutcome = {
  status?: 'ok' | 'degraded' | 'unavailable'
  reasons?: string[]
  matches: ContextArchiveSearchMatch[]
  snapshotsSearched: number
  retention?: ContextArchiveRetentionReceipt
}
