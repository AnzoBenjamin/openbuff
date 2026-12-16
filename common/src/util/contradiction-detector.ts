import { createHash } from 'node:crypto'

/**
 * P7 contradiction detection over observation candidates. Pure and
 * deterministic: derives topic keys from stable chunk ids and groups live
 * decision/constraint observations into bounded contradiction candidates.
 * (NO Date.now anywhere in this module.)
 */

export type ContradictionRange = {
  path: string
  startLine: number
  endLine: number
}

export type ContradictionCandidate = {
  observationId: string
  kind: string
  stableChunkIds: string[]
  paths?: string[]
  ranges?: ContradictionRange[]
  symbols?: string[]
  subject?: string
  predicate?: string
  /** Optional normalized claim value/text; identical non-empty values corroborate rather than contradict. */
  normalizedClaim?: string
  forgotten: boolean
  superseded: boolean
  corrected: boolean
}

const MAX_OBSERVATIONS_PER_TOPIC = 4
const MAX_TOPICS = 16

const LIVE_KINDS = new Set(['decision', 'constraint'])

const compareCodePoints = (left: string, right: string): number => {
  const leftPoints = Array.from(left, (character) => character.codePointAt(0)!)
  const rightPoints = Array.from(right, (character) => character.codePointAt(0)!)
  const length = Math.min(leftPoints.length, rightPoints.length)
  for (let index = 0; index < length; index++) {
    const difference = leftPoints[index]! - rightPoints[index]!
    if (difference !== 0) return difference
  }
  return leftPoints.length - rightPoints.length
}

const cleanStrings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter(
        (item): item is string =>
          typeof item === 'string' && item.length > 0,
      )
    : []

/**
 * Derive a stable topic key from stable chunk ids. Returns null when the
 * input is empty after cleanup (non-strings and empty strings are dropped),
 * so topic grouping only happens when a real overlap anchor exists.
 */
export function deriveTopicKey(stableChunkIds: unknown): string | null {
  const ids = [...new Set(cleanStrings(stableChunkIds))].sort(compareCodePoints)
  if (ids.length === 0) return null
  return createHash('sha256')
    .update(ids.join('\u0000'), 'utf8')
    .digest('hex')
}

/**
 * The persisted stableChunkId contract: chunk evidence carries its stable
 * chunk identity in evidence provenance metadata under exactly this key with
 * a value matching STABLE_CHUNK_ID_RE (the same shape the coordinator's
 * capture path accepts). Read-side topic grouping must key on this pair —
 * never on value-shape scans over arbitrary metadata keys, which both
 * overmatch unrelated 64-hex values (e.g. claim-id-like hashes under other
 * keys) and undermatch persisted non-hex stable chunk ids.
 */
export const STABLE_CHUNK_ID_METADATA_KEY = 'stableChunkId'

/**
 * Shape of a stable chunk id as persisted by the capture writer: an
 * alphanumeric-leading id of at most 128 characters drawn from
 * [A-Za-z0-9._:-]. Deliberately not hex-only: synthetic ids such as
 * `lines-12-40` are valid persisted stable chunk ids.
 */
export const STABLE_CHUNK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

/**
 * Extract the stable chunk id an evidence provenance metadata record carries
 * under the canonical key. Malformed or hostile input yields [] (never a
 * throw); a valid value is returned as a single-element array.
 */
export function extractStableChunkIds(metadata: unknown): string[] {
  if (
    typeof metadata !== 'object' ||
    metadata === null ||
    Array.isArray(metadata)
  ) {
    return []
  }
  const value: unknown = (metadata as Record<string, unknown>)[
    STABLE_CHUNK_ID_METADATA_KEY
  ]
  return typeof value === 'string' && STABLE_CHUNK_ID_RE.test(value)
    ? [value]
    : []
}

/**
 * Group live decision/constraint observations by topic key. A group is a
 * contradiction candidate only when it has at least two members; members are
 * code-point sorted and capped at 4 per topic, topics are code-point sorted
 * by key and capped at 16 total. Deterministic for the same input batch.
 */
export function detectContradictions(params: {
  observations: ContradictionCandidate[]
}): Array<{ topicKey: string; observationIds: string[] }> {
  const groups = new Map<string, string[]>()
  const addToGroup = (topicKey: string, observationId: string) => {
    const existing = groups.get(topicKey)
    if (existing) {
      if (!existing.includes(observationId)) {
        existing.push(observationId)
      }
    } else {
      groups.set(topicKey, [observationId])
    }
  }

  const chunkTopicKeys = new Set<string>()
  const addChunkTopic = (topicKey: string, observationId: string) => {
    chunkTopicKeys.add(topicKey)
    addToGroup(topicKey, observationId)
  }
  const byId = new Map<string, ContradictionCandidate>()
  const rangeIndexedByPath = new Map<
    string,
    Array<{ observationId: string; startLine: number; endLine: number }>
  >()

  for (const observation of params.observations) {
    const live =
      !observation.forgotten &&
      !observation.superseded &&
      !observation.corrected &&
      LIVE_KINDS.has(observation.kind)
    if (!live) continue
    byId.set(observation.observationId, observation)

    const chunkIds = [...new Set(cleanStrings(observation.stableChunkIds))].sort(
      compareCodePoints,
    )
    const exactTopicKey = deriveTopicKey(chunkIds)
    if (exactTopicKey !== null) {
      addChunkTopic(exactTopicKey, observation.observationId)
      // Also index individual chunks when an observation spans multiple chunks
      // so partial-overlap candidates are proposed deterministically.
      if (chunkIds.length > 1) {
        for (const chunkId of chunkIds) {
          const singleKey = deriveTopicKey([chunkId])
          if (singleKey !== null) addChunkTopic(singleKey, observation.observationId)
        }
      }
    }

    // Track explicit line ranges so disjoint ranges on the same file do not falsely collide.
    const rangedPaths = new Set<string>()
    if (Array.isArray(observation.ranges)) {
      for (const r of observation.ranges) {
        if (
          typeof r?.path === 'string' &&
          Number.isFinite(r.startLine) &&
          Number.isFinite(r.endLine)
        ) {
          const norm = r.path.replace(/\\/g, '/').replace(/^\.\//, '')
          if (!norm) continue
          rangedPaths.add(norm)
          const list = rangeIndexedByPath.get(norm) ?? []
          list.push({
            observationId: observation.observationId,
            startLine: Math.min(r.startLine, r.endLine),
            endLine: Math.max(r.startLine, r.endLine),
          })
          rangeIndexedByPath.set(norm, list)
        }
      }
    }

    // Path-only, symbol, or scoped subject/predicate fallback when no stableChunkIds exist.
    const fallbackAnchors: string[] = []
    for (const p of cleanStrings(observation.paths)) {
      const norm = p.replace(/\\/g, '/').replace(/^\.\//, '')
      if (norm && !rangedPaths.has(norm)) fallbackAnchors.push(`path:${norm}`)
    }
    for (const sym of cleanStrings(observation.symbols)) {
      fallbackAnchors.push(`symbol:${sym}`)
    }
    if (
      typeof observation.subject === 'string' &&
      observation.subject.length > 0 &&
      typeof observation.predicate === 'string' &&
      observation.predicate.length > 0
    ) {
      fallbackAnchors.push(`sp:${observation.subject}:${observation.predicate}`)
    }
    for (const anchor of [...new Set(fallbackAnchors)].sort(compareCodePoints)) {
      const key = deriveTopicKey([anchor])
      if (key !== null) addToGroup(key, observation.observationId)
    }
  }

  // Intersect explicit line ranges on shared files (and against whole-file claims).
  for (const [normPath, entries] of rangeIndexedByPath.entries()) {
    const wholeFileKey = deriveTopicKey([`path:${normPath}`])
    const wholeFileIds = wholeFileKey ? (groups.get(wholeFileKey) ?? []) : []
    for (let i = 0; i < entries.length; i++) {
      const a = entries[i]!
      for (const wfId of wholeFileIds) {
        if (wfId !== a.observationId) {
          const k = deriveTopicKey([`range:${normPath}:whole:${a.startLine}-${a.endLine}`])
          if (k) {
            addToGroup(k, wfId)
            addToGroup(k, a.observationId)
          }
        }
      }
      for (let j = i + 1; j < entries.length; j++) {
        const b = entries[j]!
        if (a.observationId === b.observationId) continue
        if (a.startLine <= b.endLine && b.startLine <= a.endLine) {
          const overlapStart = Math.max(a.startLine, b.startLine)
          const overlapEnd = Math.min(a.endLine, b.endLine)
          const k = deriveTopicKey([`range:${normPath}:${overlapStart}-${overlapEnd}`])
          if (k) {
            addToGroup(k, a.observationId)
            addToGroup(k, b.observationId)
          }
        }
      }
    }
  }

  const hasDistinctClaims = (observationIds: string[]): boolean => {
    const claims = observationIds.map(
      (id) => byId.get(id)?.normalizedClaim?.trim(),
    )
    if (claims.some((c) => !c)) return true
    return new Set(claims).size > 1
  }

  const seenSets = new Set<string>()
  const rawCandidates = [...groups.entries()]
    .filter(
      ([topicKey, observationIds]) =>
        observationIds.length >= 2 &&
        (chunkTopicKeys.has(topicKey) || hasDistinctClaims(observationIds)),
    )
    .map(([topicKey, observationIds]) => ({
      topicKey,
      isChunk: chunkTopicKeys.has(topicKey),
      observationIds: [...observationIds].sort(compareCodePoints).slice(0, MAX_OBSERVATIONS_PER_TOPIC),
    }))
    .sort((left, right) => {
      if (left.isChunk !== right.isChunk) return left.isChunk ? -1 : 1
      return compareCodePoints(left.topicKey, right.topicKey)
    })

  const candidates: Array<{ topicKey: string; observationIds: string[] }> = []
  for (const candidate of rawCandidates) {
    const setKey = candidate.observationIds.join('\0')
    if (seenSets.has(setKey)) continue
    seenSets.add(setKey)
    candidates.push({
      topicKey: candidate.topicKey,
      observationIds: candidate.observationIds,
    })
    if (candidates.length >= MAX_TOPICS) break
  }
  candidates.sort((left, right) => compareCodePoints(left.topicKey, right.topicKey))
  return candidates
}

/**
 * Resolve the head of a supersession chain: follow supersededBy edges until
 * a node has no outgoing edge. Cycle- and missing-edge-safe by returning the
 * current node when the chain cannot continue.
 */
export function resolveSupersessionHead(
  observationId: string,
  supersededBy: Map<string, string>,
): string {
  const visited = new Set<string>()
  let current = observationId
  while (supersededBy.has(current)) {
    if (visited.has(current)) return current
    visited.add(current)
    const next = supersededBy.get(current)
    if (next === undefined) return current
    current = next
  }
  return current
}
