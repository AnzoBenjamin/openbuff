import { createHash } from 'node:crypto'

import type { CachePrefixObservation } from '@codebuff/common/types/print-mode'

const MAX_TRACKED_STREAMS = 32
const MAX_BLOCKS = 1024
const MAX_CHARS = 2 * 1024 * 1024

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

// Provider cache breakpoints label a prefix; they are not part of the model
// text. Remove them only from known envelope/part levels, not from arbitrary
// nested tool arguments or schemas.
function withoutBreakpoint(value: unknown): unknown {
  const block = asRecord(value)
  if (!block || !('cache_control' in block)) return value
  const { cache_control: _hint, ...rest } = block
  return rest
}

function messageBlock(value: unknown): unknown {
  const block = asRecord(withoutBreakpoint(value))
  if (!block || !Array.isArray(block.content)) return block ?? value
  return { ...block, content: block.content.map(withoutBreakpoint) }
}

function signature(body: unknown) {
  if (typeof body === 'string') {
    if (body.length > MAX_CHARS) return undefined
    body = JSON.parse(body)
  }
  const request = asRecord(body)
  if (!request) return undefined
  const history = request.messages ?? request.input
  const blocks = typeof history === 'string' ? [{ content: history }] : history
  if (!Array.isArray(blocks) || blocks.length > MAX_BLOCKS) return undefined

  let historyStart = 0
  while (historyStart < blocks.length) {
    const role = asRecord(blocks[historyStart])?.role
    if (role !== 'system' && role !== 'developer') break
    historyStart++
  }

  let chars = 0
  const digest = (value: unknown) => {
    const serialized = JSON.stringify(value) ?? ''
    chars += serialized.length
    if (chars > MAX_CHARS) throw new Error('Prefix diagnostic limit')
    return createHash('sha256').update(serialized).digest('base64url')
  }
  return {
    system: digest([
      Array.isArray(request.system)
        ? request.system.map(withoutBreakpoint)
        : request.system,
      request.instructions,
      blocks.slice(0, historyStart).map(messageBlock),
    ]),
    tools: digest(
      Array.isArray(request.tools)
        ? request.tools.map(withoutBreakpoint)
        : request.tools,
    ),
    history: blocks
      .slice(historyStart)
      .map((block) => digest(messageBlock(block))),
  }
}

/** Bounded process-local comparison of captured request structure, not a provider hit prediction. */
export function createCachePrefixTracker() {
  const snapshots = new Map<
    string,
    NonNullable<ReturnType<typeof signature>> & { route: string }
  >()
  return (
    series: string,
    route: string,
    body: unknown,
    requestTrimmed = false,
  ): CachePrefixObservation | undefined => {
    let next: ReturnType<typeof signature>
    try {
      next = signature(body)
    } catch {
      return undefined
    }
    if (!next) return undefined
    const previous = snapshots.get(series)
    snapshots.delete(series)
    snapshots.set(series, { ...next, route })
    if (snapshots.size > MAX_TRACKED_STREAMS) {
      const oldest = snapshots.keys().next().value
      if (oldest !== undefined) snapshots.delete(oldest)
    }

    if (previous?.route !== undefined && previous.route !== route)
      return {
        change: 'changed',
        firstChanged: 'route',
        sharedHistoryBlocks: 0,
      }
    if (previous && previous.system !== next.system)
      return {
        change: 'changed',
        firstChanged: 'system',
        sharedHistoryBlocks: 0,
      }
    if (previous && previous.tools !== next.tools)
      return {
        change: 'changed',
        firstChanged: 'tools',
        sharedHistoryBlocks: 0,
      }

    let sharedHistoryBlocks = 0
    if (previous) {
      const commonLimit = Math.min(previous.history.length, next.history.length)
      while (
        sharedHistoryBlocks < commonLimit &&
        previous.history[sharedHistoryBlocks] ===
          next.history[sharedHistoryBlocks]
      )
        sharedHistoryBlocks++
    }
    if (requestTrimmed)
      return {
        change: 'compacted',
        firstChanged: 'history',
        sharedHistoryBlocks,
      }
    if (!previous) return { change: 'baseline', sharedHistoryBlocks }
    if (next.history.length < previous.history.length)
      return {
        change: 'shortened',
        firstChanged: 'history',
        sharedHistoryBlocks,
      }
    if (sharedHistoryBlocks < previous.history.length)
      return { change: 'changed', firstChanged: 'history', sharedHistoryBlocks }
    return {
      change:
        next.history.length > sharedHistoryBlocks ? 'appended' : 'unchanged',
      sharedHistoryBlocks,
    }
  }
}
