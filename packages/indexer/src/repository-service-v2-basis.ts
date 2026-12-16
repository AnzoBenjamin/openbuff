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
    // lookup_files admits at most 64 paths per call. Keep the original search
    // intact and check every page against that exact retrieval basis with
    // bounded concurrency to avoid serial IPC stalls on large focus sets.
    const unique = [...new Set(options.focusPaths)]
    const pages: string[][] = []
    for (let offset = 0; offset < unique.length; offset += 64) {
      pages.push(unique.slice(offset, offset + 64))
    }
    const MAX_LOOKUP_CONCURRENCY = 4
    for (let batchStart = 0; batchStart < pages.length; batchStart += MAX_LOOKUP_CONCURRENCY) {
      const batch = pages.slice(batchStart, batchStart + MAX_LOOKUP_CONCURRENCY)
      const lookups = await Promise.all(
        batch.map((paths) =>
          client.lookupFiles({
            paths,
            exclude: options.exclude,
          }),
        ),
      )
      for (let i = 0; i < batch.length; i++) {
        const paths = batch[i]!
        const lookup = lookups[i]!
        observe(lookup)
        if (
          basisFields.some(
            (field) => query[field] == null || lookup[field] !== query[field],
          )
        ) {
          uncertainty = true
        }
        if (!Array.isArray(lookup.results)) {
          uncertainty = true
          continue
        }
        for (const row of lookup.results) {
          if (!row || typeof row.path !== 'string' || !paths.includes(row.path))
            continue
          const symbols = strings(row.symbols)
          uncertainty ||= Boolean(row.uncertainty)
          focusFiles.push({
            path: row.path,
            score: 1,
            matchedOn: ['path'],
            ...(typeof row.indexedHash === 'string'
              ? { indexedHash: row.indexedHash }
              : {}),
            ...(symbols.length ? { symbols } : {}),
            ...(typeof row.uncertainty === 'boolean'
              ? { uncertainty: row.uncertainty }
              : {}),
          })
        }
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
    pending,
    uncertainty,
    livePathOmitted,
    unresolvedGaps: [...gaps],
    stale: uncertainty || pending || livePathOmitted || gaps.size > 0,
  }
}
