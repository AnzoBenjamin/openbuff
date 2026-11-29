import { createHash } from 'node:crypto'

type Protocol = 'anthropic-messages' | 'openrouter-chat'
type WireRecord = Record<string, unknown>
type Checkpoint = { position: number; digest: string }
type Entry = Checkpoint & { order: number; expiresAt: number }

const LOOKBACK = 20
const MAX_MARKERS = 4
const MAX_SCOPES = 128
const TTL_MS = 5 * 60 * 1000
const checkpoints = new Map<string, Entry>()
let order = 0
let evictedThrough = 0

const nativeMarkerTypes = new Set([
  'text',
  'image',
  'document',
  'search_result',
  'tool_use',
  'tool_result',
])

function record(value: unknown): WireRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as WireRecord)
    : undefined
}

function withoutMarker({ cache_control: _marker, ...data }: WireRecord) {
  return data
}

function scopeDigest(parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('base64url')
}

function prepareWire(body: WireRecord, protocol: Protocol, prior?: Checkpoint) {
  const isNative = protocol === 'anthropic-messages'
  const hash = createHash('sha256')
  const feed = (kind: string, value: unknown) => {
    // JSON framing distinguishes both block types and message boundaries.
    hash.update(JSON.stringify([kind, value])).update('\n')
  }
  const digest = () => hash.copy().digest('base64url')

  let position = 0
  let lookbackPosition = 0
  let previousToolGroup: string | undefined
  let markers = 0
  const markedPositions: number[] = []
  let lastLongTtl = 0
  let latest: (Checkpoint & { lookbackPosition: number }) | undefined
  let bridge: { slot: WireRecord; lookbackPosition: number } | undefined
  let systemFallback:
    | { slot: WireRecord; position: number; lookbackPosition: number }
    | undefined
  let hasSystemMarker = false

  const countMarker = (block: WireRecord | undefined, at = position) => {
    const marker = block?.cache_control
    if (marker == null) return
    markers++
    if (record(marker)?.ttl === '1h') lastLongTtl = Math.max(lastLongTtl, at)
  }
  const push = (
    kind: string,
    value: unknown,
    slot?: WireRecord,
    eligible = false,
  ) => {
    position++
    // On native Claude, consecutive tool uses (and consecutive tool results)
    // form a single lookback position. Keep the raw block index for hashing;
    // it is not interchangeable with the server's lookback distance.
    const type = record(value)?.type
    const toolGroup =
      isNative &&
      kind === 'content' &&
      (type === 'tool_use' || type === 'tool_result')
        ? type
        : undefined
    if (!toolGroup || toolGroup !== previousToolGroup) lookbackPosition++
    previousToolGroup = toolGroup
    countMarker(slot)
    if (slot?.cache_control != null) markedPositions.push(lookbackPosition)
    if (kind === 'system' && slot?.type === 'text') {
      systemFallback = { slot, position, lookbackPosition }
      hasSystemMarker ||= slot.cache_control != null
    }
    feed(kind, slot ? withoutMarker(slot) : value)
    if (!slot || !eligible) return
    if (record(slot.cache_control)?.type === 'ephemeral') {
      latest = { position, digest: digest(), lookbackPosition }
    } else if (
      prior?.position === position &&
      !('cache_control' in slot) &&
      prior.digest === digest()
    ) {
      bridge = { slot, lookbackPosition }
    }
  }

  // Include generation/routing options that can change how the same wire
  // prefix is interpreted. Never strip cache_control recursively from data.
  feed('options', [
    body.model,
    body.tool_choice,
    body.parallel_tool_calls,
    body.thinking,
    body.reasoning,
    body.output_config,
    body.provider,
    body.route,
    body.service_tier,
  ])
  countMarker(body, Infinity) // Includes Anthropic's request-level automatic marker.
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) push('tool', tool, record(tool))
  }
  if (isNative) {
    if (Array.isArray(body.system)) {
      for (const block of body.system) push('system', block, record(block))
    } else if (typeof body.system === 'string') {
      push('system', body.system)
    }
  }
  if (!Array.isArray(body.messages)) return
  for (const value of body.messages) {
    const message = record(value)
    if (!message) return
    const { content, ...envelope } = message
    const { role } = envelope
    const history = role === 'user' || role === 'assistant'
    countMarker(message)

    let calls: unknown
    const reasoning: Array<[string, unknown]> = []
    if (!isNative && role === 'assistant') {
      // Reasoning precedes assistant text; tool calls follow it. Retain the
      // wire envelopes and count each serialized payload as a separate block.
      for (const key of [
        'reasoning_content',
        'reasoning',
        'reasoning_details',
      ]) {
        const field = envelope[key]
        for (const part of Array.isArray(field)
          ? field
          : field
            ? [field]
            : []) {
          reasoning.push([key, part])
        }
        delete envelope[key]
      }
      calls = envelope.tool_calls
      delete envelope.tool_calls
    }
    feed('message', envelope)
    for (const [key, part] of reasoning) push(key, part)
    if (Array.isArray(content)) {
      for (const block of content) {
        const data = record(block)
        const nativeSlot =
          typeof data?.type === 'string' && nativeMarkerTypes.has(data.type)
        const slot = isNative
          ? nativeSlot
            ? data
            : undefined
          : role === 'tool'
            ? undefined
            : data
        push(
          role === 'system' ? 'system' : 'content',
          block,
          slot,
          history && (isNative || data?.type === 'text'),
        )
      }
    } else if (typeof content === 'string' && content.length > 0) {
      push('content', content)
    }
    if (Array.isArray(calls)) {
      for (const call of calls) push('call', call)
    }
  }

  // The standalone SDK system option reaches the wire outside Message[].
  if (
    systemFallback &&
    !hasSystemMarker &&
    body.cache_control == null &&
    markers < MAX_MARKERS &&
    lastLongTtl < systemFallback.position
  ) {
    systemFallback.slot.cache_control = { type: 'ephemeral' }
    markedPositions.push(systemFallback.lookbackPosition)
    markers++
  }
  if (
    bridge &&
    prior &&
    latest &&
    latest.position > prior.position &&
    latest.lookbackPosition - bridge.lookbackPosition >= LOOKBACK &&
    body.cache_control == null &&
    !markedPositions.some(
      (marked) =>
        marked >= bridge!.lookbackPosition &&
        marked - bridge!.lookbackPosition < LOOKBACK,
    ) &&
    markers < MAX_MARKERS &&
    // Anthropic requires longer TTL breakpoints to precede shorter ones.
    lastLongTtl < prior.position
  ) {
    bridge.slot.cache_control = { type: 'ephemeral' }
  }
  return latest
    ? { position: latest.position, digest: latest.digest }
    : undefined
}

/** One final-wire request attempt; callers commit only a successful response. */
export function createAnthropicCacheAttempt(
  protocol: Protocol,
  partitionKey?: string,
): {
  prepare(body: Record<string, unknown>, routeIdentity: string): void
  commit(): void
} {
  const partition = partitionKey
    ? scopeDigest([protocol, partitionKey])
    : undefined
  let staged: { scope: string; entry: Entry } | undefined

  return {
    prepare(body, routeIdentity) {
      staged = undefined
      const scope = partition
        ? scopeDigest([partition, routeIdentity])
        : undefined
      const now = Date.now()
      const prior = scope ? checkpoints.get(scope) : undefined
      const latest = prepareWire(
        body,
        protocol,
        prior && prior.expiresAt > now ? prior : undefined,
      )
      if (scope && latest) {
        staged = {
          scope,
          entry: { ...latest, order: ++order, expiresAt: now + TTL_MS },
        }
      }
    },
    commit() {
      if (!staged) return
      const { scope, entry } = staged
      staged = undefined
      const current = checkpoints.get(scope)
      if (
        entry.expiresAt <= Date.now() ||
        entry.order <= evictedThrough ||
        (current && current.order >= entry.order)
      )
        return
      checkpoints.delete(scope)
      checkpoints.set(scope, entry)
      const oldest = checkpoints.entries().next().value
      if (checkpoints.size > MAX_SCOPES && oldest) {
        // Do not resurrect a stale checkpoint after its newer entry was evicted.
        evictedThrough = Math.max(evictedThrough, oldest[1].order)
        checkpoints.delete(oldest[0])
      }
    },
  }
}
