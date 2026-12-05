import type {
  PrintModeContextWindow,
  PrintModeMemoryReuse,
  PrintModeUsage,
} from '@codebuff/common/types/print-mode'
import type { ContentBlock } from '../types/chat'

export type AgentTelemetryEvent = PrintModeUsage | PrintModeContextWindow | PrintModeMemoryReuse
export type ObservedTokenCount = { observed?: number; complete: boolean }
export type AgentTelemetry = {
  runId?: string
  context?: Pick<PrintModeContextWindow, 'used' | 'max' | 'compactionTriggerTokens' | 'compactionTargetTokens'>
  tokens?: {
    requests: number
    input: ObservedTokenCount
    output: ObservedTokenCount
    cache: ObservedTokenCount
    cacheWrite: ObservedTokenCount
    complete: boolean
  }
  memory?: Pick<PrintModeMemoryReuse['receipt'],
    'skip' | 'narrow' | 'full' | 'recordsServed' | 'gapsRemaining' | 'recordedDecisions' | 'conceptExpanded'>
}

/** New correlated events identify root by empty ancestry; old events remain root. */
export function isChildTelemetry(event: AgentTelemetryEvent): boolean {
  if (event.ancestorRunIds !== undefined) return event.ancestorRunIds.length > 0
  if (event.type === 'usage' && event.scope !== undefined) return event.scope === 'subagent'
  // An instance without lineage is insufficient evidence to update root status.
  return event.agentInstanceId !== undefined
}

const tokenCount = (previous: ObservedTokenCount | undefined, value: number | undefined): ObservedTokenCount => {
  const valid = value !== undefined && Number.isSafeInteger(value) && value >= 0
  const sum = valid ? (previous?.observed ?? 0) + value : previous?.observed
  const safe = sum === undefined || Number.isSafeInteger(sum)
  return {
    ...(safe && sum !== undefined ? { observed: sum } : previous?.observed !== undefined ? { observed: previous.observed } : {}),
    complete: (previous?.complete ?? true) && valid && safe,
  }
}

export function reduceAgentTelemetry(previous: AgentTelemetry | undefined, event: AgentTelemetryEvent): AgentTelemetry {
  const next = { ...previous, ...(event.runId !== undefined ? { runId: event.runId } : {}) }
  if (event.type === 'context_window') {
    if (Number.isFinite(event.used) && event.used >= 0 && Number.isFinite(event.max) && event.max > 0) {
      next.context = {
        used: event.used, max: event.max,
        ...(event.compactionTriggerTokens !== undefined ? { compactionTriggerTokens: event.compactionTriggerTokens } : {}),
        ...(event.compactionTargetTokens !== undefined ? { compactionTargetTokens: event.compactionTargetTokens } : {}),
      }
    }
  } else if (event.type === 'usage') {
    const prior = previous?.tokens
    next.tokens = {
      requests: (prior?.requests ?? 0) + 1,
      input: tokenCount(prior?.input, event.inputTokens),
      output: tokenCount(prior?.output, event.outputTokens),
      cache: tokenCount(prior?.cache, event.cachedInputTokens),
      cacheWrite: tokenCount(prior?.cacheWrite, event.cacheWriteInputTokens),
      complete: (prior?.complete ?? true) && event.complete,
    }
  } else {
    const r = event.receipt
    next.memory = {
      skip: r.skip, narrow: r.narrow, full: r.full,
      recordsServed: r.recordsServed, gapsRemaining: r.gapsRemaining,
      recordedDecisions: r.recordedDecisions, conceptExpanded: r.conceptExpanded,
    }
  }
  return next
}

export type AgentTelemetryStore = ReturnType<typeof createAgentTelemetryStore>

/** Per event-handler cache. Hydration is pure and safe for batched updater replay. */
export function createAgentTelemetryStore(limits: { agents?: number; requests?: number } = {}) {
  const agents = new Map<string, AgentTelemetry>()
  const requests = new Set<string>()
  const objects = new WeakSet<object>()
  const agentLimit = Math.max(1, limits.agents ?? 128)
  const requestLimit = Math.max(1, limits.requests ?? 512)
  const hydrate = (blocks: ContentBlock[]): ContentBlock[] => {
    let changed = false
    const next = blocks.map((block): ContentBlock => {
      if (block.type !== 'agent') return block
      const telemetry = agents.get(block.agentId)
      const children = block.blocks ? hydrate(block.blocks) : undefined
      if ((!telemetry || block.telemetry === telemetry) && children === block.blocks) return block
      changed = true
      return { ...block, ...(telemetry ? { telemetry } : {}), ...(children ? { blocks: children } : {}) }
    })
    return changed ? next : blocks
  }
  return {
    /** False for root/uncorrelated events and repeated request observations. */
    observe(event: AgentTelemetryEvent): boolean {
      const id = event.agentInstanceId
      if (!id || !isChildTelemetry(event)) return false
      if (event.type === 'usage') {
        const key = event.requestId ? JSON.stringify([id, event.runId, event.requestId]) : undefined
        if (objects.has(event) || (key !== undefined && requests.has(key))) return false
        objects.add(event)
        if (key !== undefined) {
          requests.add(key)
          while (requests.size > requestLimit) requests.delete(requests.values().next().value!)
        }
      }
      const telemetry = reduceAgentTelemetry(agents.get(id), event)
      agents.delete(id)
      agents.set(id, telemetry)
      while (agents.size > agentLimit) agents.delete(agents.keys().next().value!)
      return true
    },
    /** Call from subagent_start after creating/adopting the real instance card. */
    hydrate,
  }
}

const countText = (count: ObservedTokenCount): string =>
  count.observed === undefined ? 'unknown' : `${count.observed.toLocaleString('en-US')}${count.complete ? '' : ' (partial)'}`

/** Compact observed values only. Memory receipts do not measure memory tokens. */
export function formatAgentTelemetryLines(telemetry?: AgentTelemetry): string[] {
  if (!telemetry) return []
  const lines: string[] = []
  if (telemetry.context) {
    lines.push(`Context ${telemetry.context.used.toLocaleString('en-US')}/${telemetry.context.max.toLocaleString('en-US')}`)
  }
  if (telemetry.tokens) {
    const t = telemetry.tokens
    lines.push(`Tokens observed · input ${countText(t.input)} · output ${countText(t.output)} · cache read ${countText(t.cache)} · cache write ${countText(t.cacheWrite)}`)
  }
  if (telemetry.memory) {
    const m = telemetry.memory
    lines.push(`Memory · ${m.skip} skip / ${m.narrow} narrow / ${m.full} full reads · reused ${m.recordsServed} evidence · gaps ${m.gapsRemaining} · recorded ${m.recordedDecisions} decisions${m.conceptExpanded ? ` · concept +${m.conceptExpanded}` : ''}`)
  }
  return lines
}
