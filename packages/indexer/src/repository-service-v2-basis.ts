import { createHash } from 'node:crypto'
import type { RepositoryIntelligenceV2Client } from './repository-service-client'
import type { IndexCoverage, QueryIndexResult } from './types'

type Response = Record<string, unknown>
export type NativeQueryHit = QueryIndexResult & { uncertainty?: boolean }

export function hasPendingChanges(reply: Response): boolean {
  return (
    reply.pending === true ||
    reply.state === 'pending' ||
    (typeof reply.pendingOverlayPaths === 'number' &&
      reply.pendingOverlayPaths > 0) ||
    (typeof reply.overlayRevision === 'number' &&
      typeof reply.cursor === 'number' &&
      reply.overlayRevision > reply.cursor)
  )
}

const basisFields = [
  'generation',
  'sourceDigest',
  'retrievalDigest',
  'cursor',
  'overlayRevision',
] as const

export function retrievalGenerationId(
  reply: Response,
  modelFingerprint?: string,
): string {
  const basis = basisFields.map((field) => reply[field])
  const digest = createHash('sha256')
    .update(JSON.stringify([...basis, modelFingerprint]))
    .digest('hex')
  return `v2-retrieval-${digest}`
}

// Reconcile may have published a generation or confirmed an existing one.
// A subsequent reader must see at least the acknowledged cursor and generation.
function reachedBarrier(barrier: Response, query: Response): boolean {
  return (
    barrier.state === 'completed' &&
    barrier.committed !== false &&
    typeof barrier.cursor === 'number' &&
    typeof query.cursor === 'number' &&
    query.cursor >= barrier.cursor &&
    typeof barrier.generation === 'number' &&
    typeof query.generation === 'number' &&
    query.generation >= barrier.generation &&
    query.generation > 0
  )
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((s): s is string => typeof s === 'string')
    : []
}

export function parseNativeCoverage(
  reply: Response,
): IndexCoverage | undefined {
  const row = reply.coverage as Response | undefined
  if (
    !row ||
    typeof row.truncated !== 'boolean' ||
    typeof row.maxFiles !== 'number' ||
    typeof row.skippedFiles !== 'number' ||
    !Number.isSafeInteger(row.maxFiles) ||
    row.maxFiles < 1 ||
    !Number.isSafeInteger(row.skippedFiles) ||
    row.skippedFiles < 0
  )
    return undefined
  const watch = reply.watchCoverage as Response | undefined
  return {
    truncated: row.truncated,
    maxFiles: row.maxFiles,
    skippedFiles: row.skippedFiles,
    skippedPrefixes: strings(row.skippedPrefixes),
    ...(watch &&
    typeof watch.active === 'boolean' &&
    typeof watch.complete === 'boolean' &&
    typeof watch.watchedDirectories === 'number' &&
    Array.isArray(watch.uncoveredRoots)
      ? {
          watch: {
            active: watch.active,
            complete: watch.complete,
            watchedDirectories: watch.watchedDirectories,
            uncoveredRoots: strings(watch.uncoveredRoots),
          },
        }
      : {}),
  }
}

export async function queryCoverage(
  client: RepositoryIntelligenceV2Client,
  barrier: Response,
  query: Response,
  hits: NativeQueryHit[],
  options: { focusPaths?: readonly string[]; exclude?: string[] },
) {
  let pending = false
  let uncertainty =
    !reachedBarrier(barrier, query) || hits.some((hit) => hit.uncertainty)
  let livePathOmitted = false
  const gaps = new Set<string>()
  function observe(reply: Response) {
    pending ||= hasPendingChanges(reply)
    uncertainty ||= Boolean(reply.uncertainty)
    livePathOmitted ||= reply.livePathOmitted === true
    for (const gap of strings(reply.unresolvedGaps)) gaps.add(gap)
  }
  observe(barrier)
  observe(query)

  const focusFiles: NativeQueryHit[] = []
  if (options.focusPaths) {
    // query_current returns focused records from the very same read snapshot.
    // A separate lookup would allow another policy to publish between calls.
    if (!Array.isArray(query.focusFiles)) uncertainty = true
    else {
      const seen = new Set<string>()
      for (const row of query.focusFiles) {
        if (
          !row ||
          typeof row.path !== 'string' ||
          !options.focusPaths.includes(row.path) ||
          seen.has(row.path)
        ) {
          uncertainty = true
          continue
        }
        seen.add(row.path)
        focusFiles.push({
          path: row.path,
          score: 1,
          matchedOn: ['path'],
          ...(typeof row.indexedHash === 'string'
            ? { indexedHash: row.indexedHash }
            : {}),
          ...(Array.isArray(row.symbols)
            ? { symbols: strings(row.symbols) }
            : {}),
          ...(typeof row.uncertainty === 'boolean'
            ? { uncertainty: row.uncertainty }
            : {}),
        })
        uncertainty ||= row.uncertainty === true
      }
    }
  }
  const vectorMethod = query.vectorMethod
  return {
    ...(vectorMethod === 'hnsw' || vectorMethod === 'exhaustive'
      ? ({ vectorMethod } as const)
      : {}),
    ...(options.focusPaths ? { focusFiles } : {}),
    ...(Array.isArray(query.activeChannels)
      ? { activeChannels: strings(query.activeChannels) }
      : {}),
    ...(Array.isArray(query.omittedChannels)
      ? { omittedChannels: strings(query.omittedChannels) }
      : {}),
    ...(typeof query.unknownClosure === 'boolean'
      ? { unknownClosure: query.unknownClosure }
      : {}),
    pending,
    uncertainty,
    livePathOmitted,
    unresolvedGaps: [...gaps],
    stale: uncertainty || pending || livePathOmitted || gaps.size > 0,
  }
}
