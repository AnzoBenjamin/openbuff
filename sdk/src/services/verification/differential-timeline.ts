import { randomUUID } from 'node:crypto'

import {
  VERIFICATION_WITNESS_SCHEMA_VERSION,
  type PortableWitness,
  type WitnessSourceLink,
} from '@codebuff/common/types/verification-witness'

export type TimelineAlignmentMode = 'cycle' | 'request' | 'operation' | 'frame'

export type TimelineSpanGap = Readonly<{
  afterLogicalIndex: number
  reason: string
}>

export type TimelineObservation = Readonly<{
  eventId: string
  inputId: string
  alignmentKey: string | number
  logicalClock: number
  /** Optional equivalence group for unordered events declared comparable before capture. */
  unorderedGroup?: string
  kind: 'signal' | 'assignment' | 'decimal' | 'message' | 'numeric' | 'state'
  target: string
  value: unknown
  sourceLink?: WitnessSourceLink
}>

export type ExecutionTimeline = Readonly<{
  timelineId: string
  implementationLabel: string
  alignmentMode: TimelineAlignmentMode
  /** Omitted on both timelines means event-based capture, not unknown sampled rates. */
  samplingRateHz?: number
  complete: boolean
  missingSpans: readonly TimelineSpanGap[]
  events: readonly TimelineObservation[]
}>

export type DifferentialComparisonPolicy = Readonly<{
  alignmentMode: TimelineAlignmentMode
  /** Numeric absolute tolerance (default 0 = exact match). */
  numericAbsTolerance?: number
  /** Numeric relative tolerance (default 0). */
  numericRelTolerance?: number
  /** Require exact string/decimal equality for `kind === 'decimal'` (default true). */
  exactDecimal?: boolean
  /** Allow reordering of events that share the same non-empty `unorderedGroup` (default false). */
  allowDeclaredUnorderedGroups?: boolean
  /** Deduplicate consecutive identical `(alignmentKey, target, value)` events if true (default false). */
  deduplicateAdjacentDuplicates?: boolean
  /** Context radius of surrounding events to include around the earliest mismatch (default 2). */
  contextRadius?: number
}>

export type DifferentialMismatch = Readonly<{
  alignmentKey: string | number
  target: string
  baselineValue: unknown
  candidateValue: unknown
  externalExpectedValue?: unknown
  baselineEventId: string
  candidateEventId: string
  surroundingBaseline: readonly TimelineObservation[]
  surroundingCandidate: readonly TimelineObservation[]
  reason: string
}>

export type DifferentialComparisonResult = Readonly<{
  status: 'match' | 'diverged' | 'inconclusive' | 'both-wrong'
  comparedEvents: number
  earliestMismatch?: DifferentialMismatch
  uncertaintyReasons: readonly string[]
  /** Actionable witness emitted when a concrete divergence is found. */
  witness?: PortableWitness
  notice: string
}>

// Supported values are bounded JSON data: finite numbers, strings, booleans,
// null, dense arrays, and plain data objects. No accessors, symbols or cycles.
const MAX_VALUE_DEPTH = 64
const MAX_VALUE_NODES = 10_000

function supportedValue(value: unknown, kind?: TimelineObservation['kind']): boolean {
  let nodes = 0
  const ancestors = new Set<object>()
  const visit = (v: unknown, depth: number): boolean => {
    if (++nodes > MAX_VALUE_NODES || depth > MAX_VALUE_DEPTH) return false
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return true
    if (typeof v === 'number') return Number.isFinite(v)
    if (typeof v !== 'object' || ancestors.has(v)) return false
    const array = Array.isArray(v)
    if (!array && Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return false
    const keys = Reflect.ownKeys(v)
    if (keys.length > MAX_VALUE_NODES - nodes + (array ? 1 : 0)) return false
    if (array && keys.length !== v.length + 1) return false
    ancestors.add(v)
    for (const key of keys) {
      if (array && key === 'length') continue
      if (typeof key !== 'string' || (array && !/^(0|[1-9]\d*)$/.test(key))) return false
      const descriptor = Object.getOwnPropertyDescriptor(v, key)!
      if (!descriptor.enumerable || !('value' in descriptor) || !visit(descriptor.value, depth + 1)) return false
    }
    ancestors.delete(v)
    return true
  }
  try {
    if (!visit(value, 0)) return false
    if (kind === 'numeric') return typeof value === 'number'
    if (kind === 'decimal') return typeof value === 'number' ||
      (typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value))
    return true
  } catch {
    return false
  }
}

// Only called after validation. Sorted object keys make normalization independent
// of insertion order while JSON's type delimiters preserve types and array order.
function canonicalValue(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)!
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalValue(record[key])}`).join(',')}}`
}

function structurallyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => structurallyEqual(value, b[index]))
  }
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && structurallyEqual(left[key], right[key]))
}

function valuesEqual(
  a: unknown,
  b: unknown,
  kind: TimelineObservation['kind'],
  policy: DifferentialComparisonPolicy,
): boolean {
  if (kind === 'decimal' && policy.exactDecimal !== false) {
    return a === b
  }
  if (typeof a === 'number' && typeof b === 'number') {
    if (a === b) return true
    const diff = Math.abs(a - b)
    const absTol = policy.numericAbsTolerance ?? 0
    const relTol = policy.numericRelTolerance ?? 0
    const scale = Math.max(Math.abs(a), Math.abs(b))
    return diff <= absTol || (relTol > 0 && scale > 0 && diff / scale <= relTol)
  }
  return structurallyEqual(a, b)
}

function normalizeEvents(
  events: readonly TimelineObservation[],
  policy: DifferentialComparisonPolicy,
): readonly TimelineObservation[] {
  let list = [...events]

  if (policy.deduplicateAdjacentDuplicates) {
    const deduped: TimelineObservation[] = []
    for (const ev of list) {
      const prev = deduped[deduped.length - 1]
      if (
        prev &&
        prev.alignmentKey === ev.alignmentKey &&
        prev.inputId === ev.inputId && prev.kind === ev.kind &&
        prev.unorderedGroup === ev.unorderedGroup &&
        prev.target === ev.target &&
        structurallyEqual(prev.value, ev.value)
      ) {
        continue
      }
      deduped.push(ev)
    }
    list = deduped
  }

  if (policy.allowDeclaredUnorderedGroups) {
    // Deterministically sort contiguous runs sharing the same non-empty unorderedGroup.
    const sorted: TimelineObservation[] = []
    let i = 0
    while (i < list.length) {
      const group = list[i]!.unorderedGroup
      if (!group) {
        sorted.push(list[i]!)
        i++
        continue
      }
      const run: TimelineObservation[] = []
      while (i < list.length && list[i]!.unorderedGroup === group) {
        run.push(list[i]!)
        i++
      }
      const sortKey = (event: TimelineObservation) => canonicalValue([
        event.inputId, event.kind, event.alignmentKey, event.target, event.value,
      ])
      run.sort((x, y) => {
        const left = sortKey(x)
        const right = sortKey(y)
        return left < right ? -1 : left > right ? 1 : 0
      })
      sorted.push(...run)
    }
    list = sorted
  }

  return list
}

/**
 * TV-27 read-only differential timeline comparator.
 * Pure analysis over recorded ExecutionTimelines — viewing historical runs executes nothing.
 * Supports cycle/request/operation/frame alignment, tolerances, unordered groups,
 * capture-gap/sampling-rate uncertainty checks, external expected oracle verification
 * (so two matching wrong results never certify correctness), and TV-32 witness emission.
 */
export function compareExecutionTimelines(input: {
  propertyId: string
  baseline: ExecutionTimeline
  candidate: ExecutionTimeline
  policy: DifferentialComparisonPolicy
  /** Optional independent expected outputs keyed by `${alignmentKey}:${target}`. */
  externalExpected?: Readonly<Record<string, unknown>>
}): DifferentialComparisonResult {
  const { baseline, candidate, policy } = input
  const uncertainty: string[] = []
  const incomparable = (reason: string): DifferentialComparisonResult => Object.freeze({
    status: 'inconclusive', comparedEvents: 0,
    uncertaintyReasons: Object.freeze([reason]), notice: reason,
  })
  if ([policy.numericAbsTolerance, policy.numericRelTolerance].some(value =>
      value !== undefined && (!Number.isFinite(value) || value < 0)) ||
      (policy.contextRadius !== undefined && (!Number.isSafeInteger(policy.contextRadius) || policy.contextRadius < 0))) {
    return incomparable('Invalid comparison tolerance or context bound; no comparison was performed.')
  }
  for (const timeline of [baseline, candidate]) {
    if (timeline.events.length === 0) return incomparable('Empty recordings cannot establish a behavioral match.')
    const seen = new Set<string>()
    for (const event of timeline.events) {
      if (!event.eventId || seen.has(event.eventId) || !event.inputId || !event.target ||
          !Number.isFinite(event.logicalClock) || event.logicalClock < 0 ||
          (typeof event.alignmentKey !== 'string' && typeof event.alignmentKey !== 'number') ||
          (typeof event.alignmentKey === 'number' && !Number.isFinite(event.alignmentKey))) {
        return incomparable('Recording has missing or ambiguous event/input identity or clock information.')
      }
      if (!supportedValue(event.value, event.kind)) {
        return incomparable('Unsupported observation value; expected bounded JSON-safe data with finite numeric/decimal values.')
      }
      seen.add(event.eventId)
    }
  }

  if (baseline.alignmentMode !== policy.alignmentMode || candidate.alignmentMode !== policy.alignmentMode) {
    return Object.freeze({
      status: 'inconclusive',
      comparedEvents: 0,
      uncertaintyReasons: Object.freeze([
        `Alignment mode mismatch: policy="${policy.alignmentMode}", baseline="${baseline.alignmentMode}", candidate="${candidate.alignmentMode}".`,
      ]),
      notice: 'Timelines use incomparable alignment clocks.',
    })
  }

  if (!baseline.complete || !candidate.complete) {
    return Object.freeze({
      status: 'inconclusive',
      comparedEvents: 0,
      uncertaintyReasons: Object.freeze([
        'One or both recorded timelines are truncated or incomplete.',
      ]),
      notice: 'Truncated recording cannot establish equivalence.',
    })
  }

  if (
    baseline.samplingRateHz !== candidate.samplingRateHz ||
    [baseline.samplingRateHz, candidate.samplingRateHz].some(rate => rate !== undefined && (!Number.isFinite(rate) || rate <= 0))
  ) {
    return Object.freeze({
      status: 'inconclusive',
      comparedEvents: 0,
      uncertaintyReasons: Object.freeze([
        `Different sampling rates: baseline=${baseline.samplingRateHz}Hz vs candidate=${candidate.samplingRateHz}Hz.`,
      ]),
      notice: 'Incomparable sampling rates.',
    })
  }

  if (baseline.missingSpans.length > 0 || candidate.missingSpans.length > 0) {
    uncertainty.push(
      `Capture gaps present (baseline=${baseline.missingSpans.length}, candidate=${candidate.missingSpans.length}); localization is bounded to captured spans.`,
    )
  }

  const baseEvents = normalizeEvents(baseline.events, policy)
  const candEvents = normalizeEvents(candidate.events, policy)
  const radius = Math.max(0, policy.contextRadius ?? 2)
  const len = Math.min(baseEvents.length, candEvents.length)

  // Validate even later/unused oracle entries before any behavioral evidence.
  if (input.externalExpected !== undefined && !supportedValue(input.externalExpected)) {
    return incomparable('Unsupported external oracle values; no behavioral conclusion is supported.')
  }
  for (const event of [...baseEvents, ...candEvents]) {
    const key = `${event.alignmentKey}:${event.target}`
    if (input.externalExpected && Object.hasOwn(input.externalExpected, key) &&
        !supportedValue(input.externalExpected[key], event.kind)) {
      return incomparable('External oracle value is incompatible with the observation kind.')
    }
  }
  // Preflight every aligned pair: a later identity mismatch invalidates an
  // apparent earlier behavioral divergence, so it must never emit a witness.
  for (let i = 0; i < len; i++) {
    if (baseEvents[i]!.inputId !== candEvents[i]!.inputId || baseEvents[i]!.kind !== candEvents[i]!.kind) {
      return incomparable(`Different input identity or observation kind at aligned event ${i}; no behavioral conclusion is supported.`)
    }
  }

  for (let i = 0; i < len; i++) {
    const b = baseEvents[i]!
    const c = candEvents[i]!

    if (b.alignmentKey !== c.alignmentKey || b.target !== c.target) {
      const mismatch: DifferentialMismatch = Object.freeze({
        alignmentKey: b.alignmentKey,
        target: `${b.target} vs ${c.target}`,
        baselineValue: b.value,
        candidateValue: c.value,
        baselineEventId: b.eventId,
        candidateEventId: c.eventId,
        surroundingBaseline: Object.freeze(baseEvents.slice(Math.max(0, i - radius), i + radius + 1)),
        surroundingCandidate: Object.freeze(candEvents.slice(Math.max(0, i - radius), i + radius + 1)),
        reason: `Event order/key mismatch at index ${i}: baseline=(${b.alignmentKey}, ${b.target}) vs candidate=(${c.alignmentKey}, ${c.target}).`,
      })
      return Object.freeze({
        status: 'diverged',
        comparedEvents: i + 1,
        earliestMismatch: mismatch,
        uncertaintyReasons: Object.freeze(uncertainty),
        witness: buildDifferentialWitness(input.propertyId, b, c, mismatch.reason),
        notice: mismatch.reason,
      })
    }

    const eq = valuesEqual(b.value, c.value, b.kind, policy)
    const extKey = `${b.alignmentKey}:${b.target}`
    const hasExternal = input.externalExpected && Object.hasOwn(input.externalExpected, extKey)
    const extVal = hasExternal ? input.externalExpected![extKey] : undefined

    if (!eq) {
      const mismatch: DifferentialMismatch = Object.freeze({
        alignmentKey: b.alignmentKey,
        target: b.target,
        baselineValue: b.value,
        candidateValue: c.value,
        ...(hasExternal ? { externalExpectedValue: extVal } : {}),
        baselineEventId: b.eventId,
        candidateEventId: c.eventId,
        surroundingBaseline: Object.freeze(baseEvents.slice(Math.max(0, i - radius), i + radius + 1)),
        surroundingCandidate: Object.freeze(candEvents.slice(Math.max(0, i - radius), i + radius + 1)),
        reason: `Value divergence at ${policy.alignmentMode}=${b.alignmentKey} on "${b.target}": baseline=${JSON.stringify(b.value)}, candidate=${JSON.stringify(c.value)}.`,
      })
      return Object.freeze({
        status: 'diverged',
        comparedEvents: i + 1,
        earliestMismatch: mismatch,
        uncertaintyReasons: Object.freeze(uncertainty),
        witness: buildDifferentialWitness(input.propertyId, b, c, mismatch.reason),
        notice: mismatch.reason,
      })
    }

    // Two matching wrong results do NOT establish correctness when external expected output is available.
    if (hasExternal && !valuesEqual(b.value, extVal, b.kind, policy)) {
      const mismatch: DifferentialMismatch = Object.freeze({
        alignmentKey: b.alignmentKey,
        target: b.target,
        baselineValue: b.value,
        candidateValue: c.value,
        externalExpectedValue: extVal,
        baselineEventId: b.eventId,
        candidateEventId: c.eventId,
        surroundingBaseline: Object.freeze(baseEvents.slice(Math.max(0, i - radius), i + radius + 1)),
        surroundingCandidate: Object.freeze(candEvents.slice(Math.max(0, i - radius), i + radius + 1)),
        reason: `Both implementations matched each other (${JSON.stringify(b.value)}) but disagreed with external expected output (${JSON.stringify(extVal)}) at ${policy.alignmentMode}=${b.alignmentKey}.`,
      })
      return Object.freeze({
        status: 'both-wrong',
        comparedEvents: i + 1,
        earliestMismatch: mismatch,
        uncertaintyReasons: Object.freeze(uncertainty),
        witness: buildDifferentialWitness(input.propertyId, b, c, mismatch.reason),
        notice: mismatch.reason,
      })
    }
  }

  if (baseEvents.length !== candEvents.length) {
    return Object.freeze({
      status: 'inconclusive',
      comparedEvents: len,
      uncertaintyReasons: Object.freeze([
        ...uncertainty,
        `Missing suffix/prefix events: baseline has ${baseEvents.length}, candidate has ${candEvents.length}.`,
      ]),
      notice: 'Unequal event counts across timelines.',
    })
  }

  if (uncertainty.length > 0) {
    return Object.freeze({
      status: 'inconclusive', comparedEvents: len,
      uncertaintyReasons: Object.freeze(uncertainty),
      notice: 'Captured events matched, but known gaps prevent a behavioral match claim.',
    })
  }
  return Object.freeze({
    status: 'match',
    comparedEvents: len,
    uncertaintyReasons: Object.freeze(uncertainty),
    notice: `Matched across ${len} aligned event(s) under ${policy.alignmentMode} alignment (read-only replay; not universal program equivalence).`,
  })
}

function buildDifferentialWitness(
  propertyId: string,
  b: TimelineObservation,
  c: TimelineObservation,
  reason: string,
): PortableWitness {
  const links: WitnessSourceLink[] = []
  if (b.sourceLink) links.push(b.sourceLink)
  if (c.sourceLink) links.push(c.sourceLink)
  return Object.freeze({
    schemaVersion: VERIFICATION_WITNESS_SCHEMA_VERSION,
    witnessId: `diff-${randomUUID().slice(0, 8)}`,
    producerKind: 'differential',
    propertyId,
    sourceLinks: Object.freeze(links),
    initialState: Object.freeze({ inputId: b.inputId }),
    actions: Object.freeze([
      Object.freeze({
        stepIndex: 0,
        op: `observe:${b.target}`,
        args: Object.freeze({
          alignmentKey: b.alignmentKey,
          baselineValue: b.value,
          candidateValue: c.value,
        }),
      }),
    ]),
    bounds: Object.freeze({ alignmentKey: String(b.alignmentKey) }),
    environment: Object.freeze({ comparator: 'tv27-differential-timeline' }),
    oracleSource: 'independent-reference',
    expectedBehavior: reason,
    failureSignature: `DIFF:${b.kind}:${b.target}@${b.alignmentKey}`,
    recordedAt: new Date().toISOString(),
  })
}
