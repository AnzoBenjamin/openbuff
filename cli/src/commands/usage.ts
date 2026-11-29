import { usageSnapshot } from '../utils/usage-observations'
import { useChatStore } from '../state/chat-store'
import { getSystemMessage } from '../utils/message-history'

import type { UsageSnapshot } from '../utils/usage-observations'

type UsageRow = UsageSnapshot['rows'][number]

function formatRoute(row: UsageRow): string {
  const name = (value: string | undefined, fallback: string) =>
    value?.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '') || fallback
  return [
    name(row.model, 'model unavailable'),
    name(row.providerId, 'provider unavailable'),
    row.apiProtocol ?? 'API unavailable',
  ].join(' · ')
}

function formatCacheCounts(rows: UsageRow[]): string {
  if (!rows.length) return 'none observed'
  let input = 0
  let read = 0
  for (const row of rows) {
    if (
      row.inputTokens === undefined ||
      row.cachedInputTokens === undefined ||
      row.cachedInputTokens > row.inputTokens
    )
      return 'cache rate unavailable (missing or invalid provider counts)'
    input += row.inputTokens
    read += row.cachedInputTokens
  }
  if (input <= 0 || !Number.isSafeInteger(input) || !Number.isSafeInteger(read))
    return 'cache rate unavailable'
  return `${((100 * read) / input).toFixed(1)}% · ${read.toLocaleString('en-US')} read / ${input.toLocaleString('en-US')} input · ${(input - read).toLocaleString('en-US')} not read from cache`
}

function formatPrefixChange(row: UsageRow): string | undefined {
  const prefix = row.cachePrefix
  if (!prefix) return undefined
  if (prefix.change === 'baseline') return 'prefix: first comparison snapshot'
  if (prefix.change === 'compacted')
    return 'prefix: history trimmed to fit request'
  return `prefix: ${prefix.change}${prefix.firstChanged ? ` (${prefix.firstChanged})` : ''} · ${prefix.sharedHistoryBlocks} leading history blocks match`
}

export function formatRecentCacheUsage(
  rows: UsageRow[],
  omittedRows: number,
): string[] {
  const latest = rows.at(-1)
  if (!latest) return []
  const turn = rows.filter((row) => row.turnMessageId === latest.turnMessageId)
  const label =
    latest.scope === 'root'
      ? 'main agent'
      : (latest.scope ?? 'scope unavailable')
  const prefix = formatPrefixChange(latest)
  const group = (scope: UsageRow['scope']) =>
    turn.filter((row) => row.scope === scope)
  return [
    `Latest request (${label}): ${formatRoute(latest)} · ${formatCacheCounts([latest])}`,
    ...(prefix ? [prefix] : []),
    `Latest observed turn${omittedRows ? ' (retained request rows only)' : ''}:`,
    `  Main agent: ${formatCacheCounts(group('root'))}`,
    `  Subagents: ${formatCacheCounts(group('subagent'))}`,
    ...(group(undefined).length
      ? [`  Scope unavailable: ${formatCacheCounts(group(undefined))}`]
      : []),
  ]
}

const tokens = (count: number, complete: boolean) =>
  `${count.toLocaleString('en-US')}${complete ? '' : ' known subtotal · incomplete'}`
const cents = (value: number) =>
  `$${(value / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 8 })}`

/** Local retained telemetry only; this command never resolves provider credentials or calls a model. */
export function formatUsageReport(): string {
  const state = useChatStore.getState(),
    usage = usageSnapshot(state.chatSessionId)
  const ledger =
    state.runState?.sessionState?.mainAgentState.contextBudgetLedger
  const context = ledger
    ? `${ledger.totalTokens.toLocaleString('en-US')} / ${ledger.windowTokens.toLocaleString('en-US')} tokens${ledger.compactedAtTurn ? ' · prior prompt snapshot' : ' · last prompt-build snapshot'}`
    : 'not reported'
  if (!usage.observations)
    return [
      'Usage · local session observations',
      'No usage events observed in this process for this conversation yet.',
      'Restored history and provider billing are not reconstructed from legacy finish cost fields.',
      `Context: ${context}`,
    ].join('\n')
  const recent = usage.rows.slice(-20)
  return [
    'Usage · local session observations',
    `${usage.observations} observed request usage events (root and descendants).`,
    'Scope: this process and conversation only; failures without usage and earlier restored history may be absent.',
    ...(usage.aggregateOverflow
      ? [
          'Aggregate limit exceeded: displayed totals are retained known subtotals, not complete usage/cost totals.',
        ]
      : []),
    `Input: ${tokens(usage.inputTokens, usage.inputComplete && !usage.aggregateOverflow)}`,
    `Output: ${tokens(usage.outputTokens, usage.outputComplete && !usage.aggregateOverflow)}`,
    `Cache read: ${tokens(usage.cachedInputTokens, usage.cacheComplete && !usage.aggregateOverflow)}`,
    `Cache write: ${tokens(usage.cacheWriteInputTokens, usage.cacheWriteComplete && !usage.aggregateOverflow)}`,
    `Known cost subtotal: ${cents(usage.knownCostCents)}${usage.unknownCosts ? ` · ${usage.unknownCosts} request cost(s) unknown` : ''}`,
    ...(usage.subscriptionRequests
      ? [
          `Subscription requests: ${usage.subscriptionRequests} · not per-token billed by Openbuff.`,
        ]
      : []),
    `Context: ${context}`,
    ...formatRecentCacheUsage(usage.rows, usage.omittedRows),
    `Recent ${recent.length}/${usage.observations} observations${usage.omittedRows ? `; ${usage.omittedRows} older detail rows dropped, cumulative totals retained` : ''}:`,
    ...recent.map(
      (row) =>
        `- ${formatRoute(row)} · ${row.scope ?? 'scope unavailable'} · run=${row.runId} · in=${row.inputTokens ?? '?'} out=${row.outputTokens ?? '?'} cache-read=${row.cachedInputTokens ?? '?'} cache-write=${row.cacheWriteInputTokens ?? '?'} · ${row.costStatus === 'subscription' ? 'subscription' : row.costCents !== undefined && (row.costStatus === 'observed' || row.costStatus === 'estimated') ? `${cents(row.costCents)} ${row.costStatus}` : `unknown: ${row.costReason ?? 'no complete price/cost observation'}`}${row.cachePrefix ? ` · ${formatPrefixChange(row)}` : ''}`,
    ),
    'Catalog/configured-price totals are estimates, not exact provider bills or durable spending reservations.',
  ].join('\n')
}
export function handleUsageCommand() {
  const report = formatUsageReport()
  return {
    postUserMessage: (previous: import('../types/chat').ChatMessage[]) => [
      ...previous,
      getSystemMessage(report),
    ],
  }
}
