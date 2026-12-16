import { selectRepositoryIndexAuthority, withLegacyIndexWriter } from './repository-index-storage'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import type { FileVector } from './semantic'
import type {
  ChunkSidecar,
  IndexedFile,
  MetadataIndex,
  WatchCoverage,
} from './types'
import { buildIndexQueryData } from './query-data'
import { buildChunkSidecar } from './chunk-freshness'

const INDEX_FILE = 'metadata.json'
export const CHUNKS_FILE = 'chunks.json'
export const CHUNK_SIDECAR_VERSION = 1 as const
const INDEX_VERSION = '2'
const SEMANTIC_VECTOR_FILE = 'semantic-vectors.json'
const SEMANTIC_VECTOR_VERSION = '3'
const LEGACY_SEMANTIC_VECTOR_VERSIONS = new Set(['1', '2'])
const MAX_SEMANTIC_FINGERPRINTS = 4
/**
 * Union-merge retention bound (reliability finding
 * semantic-vector-union-merge-unbounded-growth): beyond the vectors for the
 * current index snapshot, at most this many carried-over embedding hashes
 * survive a save. Without a bound the per-fingerprint union-merge retained
 * every embeddingHash ever written, so the on-disk vector cache grew
 * monotonically with the project's cumulative edit history (vectors for
 * deleted files and superseded file revisions were never pruned).
 */
export const MAX_CARRIED_SEMANTIC_VECTORS = 1_024
export const MAX_INDEX_AGE_MS = 5 * 60 * 1000 // 5 minutes
const DEFAULT_CACHE_DIR = '.codebuff-index'
const OWNER_FILE = '.openbuff-index-owner'
const LOCK_FILE = '.openbuff-index.lock'
const MAINTENANCE_LOCK_FILE = '.openbuff-index-maintenance.lock'
const LOCK_TIMEOUT_MS = 10_000
export const LOCK_RECEIPT_TTL_MS = 5 * 60 * 1000
const activeLocalLockDirs = new Set<string>()
/**
 * P8.6b / M4-S6: whether saveIndex may side-effect-write `.git/info/exclude`.
 * Defaults OFF: mutating a user's git metadata as an unadvertised side effect
 * of indexing is opt-in, not opt-out. Callers that want the historical
 * behavior enable it via {@link setWriteGitExclude} — globally, or scoped to
 * one project root.
 */
let writeGitExcludeDefault = false
const writeGitExcludeByRoot = new Map<string, boolean>()

export function setWriteGitExclude(
  enabled: boolean,
  projectRoot?: string,
): void {
  if (projectRoot === undefined) {
    writeGitExcludeDefault = enabled
    return
  }
  writeGitExcludeByRoot.set(projectRoot, enabled)
}

/** Line already written this session, keyed by projectRoot + line. */
const writtenGitExcludeLines = new Set<string>()

export function sanitizeIndexCacheDir(cacheDir = DEFAULT_CACHE_DIR): string {
  const normalized = cacheDir
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/\/+$/, '')

  if (
    !normalized ||
    path.isAbsolute(cacheDir) ||
    path.posix.isAbsolute(normalized)
  ) {
    return DEFAULT_CACHE_DIR
  }

  const segments = normalized.split('/').filter(Boolean)
  if (
    segments.length !== 1 ||
    !segments[0].startsWith('.') ||
    segments[0] === '.git' ||
    segments.some(
      (segment) =>
        segment === '.' || segment === '..' || segment.includes('\0'),
    )
  ) {
    return DEFAULT_CACHE_DIR
  }

  return segments.join('/')
}

export function getIndexDir(
  projectRoot: string,
  cacheDir = DEFAULT_CACHE_DIR,
): string {
  return path.join(projectRoot, sanitizeIndexCacheDir(cacheDir))
}

export async function hasNormalizedIndex(
  projectRoot: string,
  cacheDir = DEFAULT_CACHE_DIR,
): Promise<boolean> {
  const authority = await selectRepositoryIndexAuthority(projectRoot)
  if (authority?.record.backend === 'native') return true
  try {
    await fs.promises.access(
      path.join(
        getIndexDir(projectRoot, cacheDir),
        '.openbuff-normalized-index',
      ),
    )
    return true
  } catch {
    return false
  }
}

/**
 * Dedupes loadIndex's oversized-skip warning: index-manager calls loadIndex
 * twice per build cycle (initial load + post-save verification), so an
 * undeduped warning printed twice for the same artifact. Only an identical
 * consecutive (path, size) skip is suppressed; a different artifact or a
 * size change warns again.
 */
let lastSkipWarnKey: string | null = null

function warnOversizedIndexSkip(indexPath: string, size: number): void {
  const key = `${indexPath}:${size}`
  if (key === lastSkipWarnKey) return
  lastSkipWarnKey = key
  console.warn(
    `[index-store] skipping oversized index artifact ${indexPath} (${size} bytes > ${MAX_METADATA_INDEX_BYTES} byte load cap)`,
  )
}

// A publication token describes the exact bytes observed on disk, including
// derived graph/query/parse fields. It is distinct from source snapshot identity
// and survives in-memory rebuilding of optional accelerators after load.
const publicationTokens = new WeakMap<MetadataIndex, string>()

export function getIndexPublicationToken(
  index: MetadataIndex,
): string | undefined {
  return publicationTokens.get(index)
}

/** Attach the exact backend generation version, distinct from source identity. */
export function setIndexPublicationToken(
  index: MetadataIndex,
  token: string,
): void {
  publicationTokens.set(index, token)
}

function publicationToken(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

export async function loadIndex(
  projectRoot: string,
  cacheDir = '.codebuff-index',
  options?: { expectedSnapshotId?: string },
): Promise<MetadataIndex | null> {
  if (await hasNormalizedIndex(projectRoot, cacheDir)) {
    const { loadIndexGeneration } = await import('./durable-index-store')
    return loadIndexGeneration(projectRoot, cacheDir, {
      ...options,
      migrateLegacy: false,
    })
  }
  return loadLegacyIndex(projectRoot, cacheDir, options)
}

/** Read-only, size-bounded importer for the previous metadata.json format. */
export async function loadLegacyIndex(
  projectRoot: string,
  cacheDir = '.codebuff-index',
  options?: { expectedSnapshotId?: string },
): Promise<MetadataIndex | null> {
  const indexPath = path.join(getIndexDir(projectRoot, cacheDir), INDEX_FILE)
  try {
    // Stat-first byte cap (MAX_METADATA_INDEX_BYTES, reliability finding
    // index-load-unbounded-read): refuse to read+parse an oversized
    // metadata.json. The index is rebuild-worthy, and stat-first keeps the
    // read+JSON.parse cost bounded instead of parsing unbounded bytes. The
    // cap is the generous metadata one (not the sidecar bound) so the
    // authoritative index loads instead of tripping a full rebuild.
    const stat = await fs.promises.stat(indexPath)
    if (stat.size > MAX_METADATA_INDEX_BYTES) {
      warnOversizedIndexSkip(indexPath, stat.size)
      return null
    }
    const bytes = await fs.promises.readFile(indexPath)
    const content = bytes.toString('utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(content)
    } catch {
      return null
    }
    if (!isMetadataIndex(parsed, projectRoot)) return null
    // P8.2a: validate each IndexedFile entry at load. Malformed entries are
    // dropped here so callers treat them as rebuild-worthy rather than as
    // silently corrupt data feeding hash/ranking logic.
    sanitizeIndexedFiles(parsed)
    if (options?.expectedSnapshotId !== undefined) {
      const expected = options.expectedSnapshotId
      if (
        typeof expected !== 'string' ||
        expected.length === 0 ||
        expected.length > 256
      )
        return null
      let snapshotId: string
      try {
        snapshotId = computeIndexSnapshotId(parsed)
      } catch {
        return null
      }
      if (snapshotId !== expected) return null
    }
    // P8.2b: validate the persisted query accelerators at load. A
    // structurally corrupt queryData would otherwise poison postings/adjacency
    // for every query; rebuild it once here (degrade once at load, not per
    // query) instead of trusting corrupt data.
    if (
      !parsed.queryData ||
      !isValidQueryData(parsed.queryData, parsed.graph)
    ) {
      parsed.queryData = buildIndexQueryData(parsed.files, parsed.graph)
    }
    publicationTokens.set(parsed, publicationToken(bytes))
    return parsed
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return null
  }
}

export async function saveIndex(
  index: MetadataIndex,
  projectRoot: string,
  cacheDir = '.codebuff-index',
  options: {
    expectedBuiltAt?: number | null
    expectedSnapshotId?: string | null
    expectedPublicationToken?: string | null
    onVerifiedWrite?: (verified: boolean) => void
  } = {},
): Promise<boolean> {
  const { saveIndexGeneration } = await import('./durable-index-store')
  return saveIndexGeneration(index, projectRoot, cacheDir, options)
}

/** Legacy writer retained for callers managing existing JSON artifacts. */
export async function saveLegacyIndex(
  index: MetadataIndex,
  projectRoot: string,
  cacheDir = '.codebuff-index',
  options: {
    expectedBuiltAt?: number | null
    /** Content identity observed before building; null requires no prior snapshot. */
    expectedSnapshotId?: string | null
    /** Exact persisted document observed before building; null requires absence. */
    expectedPublicationToken?: string | null
    /** Reports whether the complete document was read back byte-for-byte. */
    onVerifiedWrite?: (verified: boolean) => void
  } = {},
): Promise<boolean> {
  const dir = getIndexDir(projectRoot, cacheDir)
  await assertCacheOwnership(dir)
  const indexPath = path.join(dir, INDEX_FILE)
  return await withLegacyIndexWriter(projectRoot, async () => {
    await fs.promises.mkdir(dir, { recursive: true })
    return withLocalCacheLock(dir, async () => {
      await writeOwnerFile(dir)
      await ensureGitInfoExcludes(projectRoot, cacheDir)
      const { index: current, token: currentPublicationToken } =
        await readCurrentIndexForCas(indexPath)
      if (
        Object.prototype.hasOwnProperty.call(
          options,
          'expectedPublicationToken',
        ) &&
        (options.expectedPublicationToken === undefined ||
          currentPublicationToken !== options.expectedPublicationToken)
      )
        return false
      const currentBuiltAt =
        isRecord(current) &&
        current.projectRoot === projectRoot &&
        typeof current.builtAt === 'number'
          ? current.builtAt
          : null
      if (
        Object.prototype.hasOwnProperty.call(options, 'expectedBuiltAt') &&
        currentBuiltAt !== options.expectedBuiltAt
      ) {
        return false
      }
      if (Object.prototype.hasOwnProperty.call(options, 'expectedSnapshotId')) {
        let currentSnapshotId: string | null = null
        if (current !== null) {
          try {
            currentSnapshotId = computeIndexSnapshotId(current as MetadataIndex)
          } catch {
            return false
          }
        }
        if (currentSnapshotId !== options.expectedSnapshotId) return false
      }
      if (currentBuiltAt !== null && currentBuiltAt > index.builtAt) {
        // A newer inter-process build won the race. Do not replace it with an
        // older snapshot that began before the winning process.
        return false
      }
      // Write-side cap: measure the serialized doc and, when over
      // MAX_METADATA_INDEX_BYTES, persist a REDUCED snapshot instead of an
      // artifact loadIndex would refuse (the
      // skip→full-rebuild→rewrite-oversized loop). Tiers drop only data that
      // is rebuildable at load, in increasing cost order (see
      // reduceIndexForByteCap). The reduction never mutates the caller's
      // in-memory index, which index-manager keeps serving.
      const reduced = reduceIndexForByteCapWithPayload(
        index,
        MAX_METADATA_INDEX_BYTES,
      )
      if (reduced.size > MAX_METADATA_INDEX_BYTES) {
        // Tier 4: even the fully reduced doc does not fit — skip persisting
        // entirely (metadata AND sidecar; the sidecar must never describe a
        // snapshot metadata.json does not contain) and keep the in-memory
        // index serving.
        console.warn(
          `[index-store] metadata index exceeds the write cap even after reduction (${reduced.size} bytes); serving in-memory only`,
        )
        return true
      }
      if (reduced.reduced) {
        console.warn(
          `[index-store] metadata index over write cap; persisting without ${reduced.tiers.join('/')} (${reduced.size} bytes)`,
        )
      }
      const written = await atomicWriteJson(
        indexPath,
        reduced.index,
        reduced.compact,
      )
      publicationTokens.set(index, publicationToken(written))
      if (options.onVerifiedWrite) {
        let verified = false
        if (!reduced.reduced) {
          try {
            verified = (await fs.promises.readFile(indexPath, 'utf8')) === written
          } catch {
            // The manager will use its normal validation/recovery path.
          }
        }
        options.onVerifiedWrite(verified)
      }
      // Sidecar shares the same lock txn + CAS/newest-wins gate above so it
      // can never describe a snapshot that lost the race, and is built from
      // the ORIGINAL full index — not the reduced doc. Best-effort: a
      // sidecar write failure must not fail the metadata persist.
      try {
        await atomicWriteJson(
          path.join(dir, CHUNKS_FILE),
          buildChunkSidecarDocument(index),
        )
      } catch {
        // Best-effort only; metadata.json remains authoritative.
      }
      return true
    })
  })
}

/**
 * Bounded CAS read. The full byte token includes persisted derived fields.
 * Unreadable/over-cap state is unknown (undefined token), never equivalent
 * to the absent (null) preimage required for first publication.
 */
async function readCurrentIndexForCas(indexPath: string): Promise<{
  index: unknown
  token: string | null | undefined
}> {
  try {
    const stat = await fs.promises.stat(indexPath)
    if (stat.size > MAX_METADATA_INDEX_BYTES)
      return { index: null, token: undefined }
    const content = await fs.promises.readFile(indexPath)
    let index: unknown = null
    try {
      index = JSON.parse(content.toString('utf8'))
    } catch {
      /* Preserve the exact invalid publication token. */
    }
    return { index, token: publicationToken(content) }
  } catch (error) {
    // Only ENOENT certifies first publication. Unknown/unreadable must never
    // compare equal to an absent preimage.
    return {
      index: null,
      token:
        (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined,
    }
  }
}

/**
 * Per-file fields saveIndex may strip when the serialized doc exceeds the
 * metadata write cap. Both are optional and rebuildable/tolerated-missing.
 */
type ReducibleFileField = 'contentSample' | 'chunks'

/**
 * Shallow-copy `files`, setting `field` to undefined on every entry that has
 * it (JSON.stringify drops undefined-valued keys on write). Entries without
 * the field keep their ORIGINAL object reference; entries with it get a
 * fresh copy, so the caller's in-memory index never loses data.
 */
function stripFileField(
  files: MetadataIndex['files'],
  field: ReducibleFileField,
): MetadataIndex['files'] {
  let stripped: MetadataIndex['files'] | null = null
  for (const [filePath, entry] of Object.entries(files)) {
    if (entry[field] === undefined) continue
    stripped ??= { ...files }
    const copy: IndexedFile = { ...entry }
    if (field === 'contentSample') copy.contentSample = undefined
    else copy.chunks = undefined
    stripped[filePath] = copy
  }
  return stripped ?? files
}

/**
 * Pure tiered reduction of an index document for saveIndex's write cap
 * (MAX_METADATA_INDEX_BYTES). Persisting a doc over the cap would write an
 * artifact loadIndex refuses, feeding the
 * skip→full-rebuild→rewrite-oversized loop, so saveIndex persists a reduced
 * snapshot instead. Each tier drops only rebuildable or non-authoritative
 * data, in increasing cost order:
 *
 * 1. queryData (loadIndex rebuilds it via buildIndexQueryData when
 *    missing/invalid) and parseData (a per-file parse cache whose absence
 *    metadata-indexer's needsParseHydration tolerates).
 * 2. per-file contentSample (bounded rebuildable text used only by semantic
 *    indexing).
 * 3. per-file chunks arrays (the chunks.json sidecar, written from the
 *    ORIGINAL index, remains the durable chunk source).
 *
 * Tier 4 is the caller's decision: when even the fully reduced `size`
 * exceeds `maxBytes`, saveIndex skips persisting and serves in-memory.
 *
 * Pure: the input index is never mutated — reduced docs are shallow copies
 * and stripped per-file entries are fresh objects.
 */
export function reduceIndexForByteCap(
  index: MetadataIndex,
  maxBytes: number,
): { index: MetadataIndex; reduced: boolean; tiers: string[]; size: number } {
  const { compact: _compact, ...result } = reduceIndexForByteCapWithPayload(
    index,
    maxBytes,
  )
  return result
}

function reduceIndexForByteCapWithPayload(
  index: MetadataIndex,
  maxBytes: number,
): {
  index: MetadataIndex
  reduced: boolean
  tiers: string[]
  size: number
  compact: string
} {
  let doc = index
  let compact = JSON.stringify(doc)
  // UTF-8 bytes, not UTF-16 code units: the loader's stat-first cap counts
  // bytes, so CJK/emoji-heavy documents must be measured the same way.
  let size = Buffer.byteLength(compact)
  const tiers: string[] = []
  if (
    size > maxBytes &&
    (doc.queryData !== undefined || doc.parseData !== undefined)
  ) {
    doc = { ...doc, queryData: undefined, parseData: undefined }
    compact = JSON.stringify(doc)
    size = Buffer.byteLength(compact)
    tiers.push('queryData/parseData')
  }
  if (size > maxBytes) {
    const files = stripFileField(doc.files, 'contentSample')
    if (files !== doc.files) {
      doc = { ...doc, files }
      compact = JSON.stringify(doc)
      size = Buffer.byteLength(compact)
      tiers.push('contentSample')
    }
  }
  if (size > maxBytes) {
    const files = stripFileField(doc.files, 'chunks')
    if (files !== doc.files) {
      doc = { ...doc, files }
      compact = JSON.stringify(doc)
      size = Buffer.byteLength(compact)
      tiers.push('chunks')
    }
  }
  return { index: doc, reduced: tiers.length > 0, tiers, size, compact }
}

export interface CachedSemanticVector {
  embeddingHash: string
  vector: number[]
}

interface SemanticVectorCacheV3 {
  version: typeof SEMANTIC_VECTOR_VERSION
  projectRoot: string
  fingerprints: Record<
    string,
    {
      updatedAt: number
      vectors: Record<string, number[]>
    }
  >
}

/**
 * Load compatible vectors for one embedding configuration. Invalid, foreign,
 * or unknown cache schemas are treated as misses so lexical indexing remains
 * available and the next successful build can safely replace the cache.
 */
export async function loadSemanticVectors(
  projectRoot: string,
  fingerprint: string,
  cacheDir = DEFAULT_CACHE_DIR,
): Promise<CachedSemanticVector[]> {
  const cache = await readSemanticVectorCache(projectRoot, cacheDir)
  if (!cache) return []
  const entry = cache.fingerprints[fingerprint]
  if (!entry) return []
  return Object.entries(entry.vectors).map(([embeddingHash, vector]) => ({
    embeddingHash,
    vector,
  }))
}

/** Persist vectors atomically, retaining a small bounded set of model caches. */
export async function saveSemanticVectors(
  projectRoot: string,
  fingerprint: string,
  vectors: FileVector[],
  cacheDir = DEFAULT_CACHE_DIR,
  options: { expectedUpdatedAt?: number } = {},
): Promise<void> {
  const dir = getIndexDir(projectRoot, cacheDir)
  await assertCacheOwnership(dir)

  const cachePath = path.join(dir, SEMANTIC_VECTOR_FILE)
  await withLegacyIndexWriter(projectRoot, async () => {
    await fs.promises.mkdir(dir, { recursive: true })
    return withLocalCacheLock(dir, async () => {
      await writeOwnerFile(dir)
      const existing =
        (await readSemanticVectorCache(projectRoot, cacheDir)) ??
        emptySemanticVectorCache(projectRoot)
      const currentEntry = existing.fingerprints[fingerprint]
      // Generation CAS (mirrors saveIndex's expectedBuiltAt): when the caller
      // pins the fingerprint generation it observed, a parallel writer that
      // already advanced the generation wins and this stale write is dropped
      // instead of clobbering it.
      if (
        currentEntry &&
        options.expectedUpdatedAt !== undefined &&
        currentEntry.updatedAt !== options.expectedUpdatedAt
      ) {
        return
      }
      // Union-merge over the entry currently on disk so a writer that raced
      // the lock cannot erase vectors for embedding hashes it never observed.
      // Bounded merge: vectors for the current index always win, and only the
      // most recent MAX_CARRIED_SEMANTIC_VECTORS carried-over hashes survive,
      // so vectors for deleted files and superseded file revisions are pruned
      // as the index advances instead of accumulating forever (reliability
      // finding semantic-vector-union-merge-unbounded-growth).
      const savedHashes = new Set<string>()
      for (const entry of vectors) {
        if (entry.embeddingHash && isValidVector(entry.vector)) {
          savedHashes.add(entry.embeddingHash)
        }
      }
      // Carried-over vectors first, in their on-disk (insertion) order, so the
      // merged entry's key order stays stable across saves and callers that
      // inspect loadSemanticVectors see existing hashes before newly added
      // ones.
      const carried: Array<[string, number[]]> = []
      for (const [hash, vector] of Object.entries(currentEntry?.vectors ?? {})) {
        if (!savedHashes.has(hash)) carried.push([hash, vector])
      }
      const dropped = Math.max(0, carried.length - MAX_CARRIED_SEMANTIC_VECTORS)
      const byHash: Record<string, number[]> = {}
      for (let i = dropped; i < carried.length; i++) {
        byHash[carried[i]![0]] = carried[i]![1]
      }
      // The current write's vectors land last but still win: the loop above
      // only fills hashes the current write never observed.
      for (const entry of vectors) {
        if (entry.embeddingHash && isValidVector(entry.vector)) {
          byHash[entry.embeddingHash] = entry.vector
        }
      }
      existing.fingerprints[fingerprint] = {
        // Strictly advance the generation: when two writes land in the same
        // millisecond, a raw Date.now() would leave the generation unchanged
        // and the expectedUpdatedAt CAS could never detect the second writer
        // as stale. Bumping past the previous value keeps every successful
        // write observationally distinct for the CAS.
        updatedAt: Math.max(Date.now(), (currentEntry?.updatedAt ?? 0) + 1),
        vectors: byHash,
      }

      const retained = Object.entries(existing.fingerprints)
        .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_SEMANTIC_FINGERPRINTS)
      existing.fingerprints = Object.fromEntries(retained)
      if (
        !fitSemanticCacheToBytes(
          existing,
          fingerprint,
          savedHashes,
          MAX_SEMANTIC_VECTOR_CACHE_BYTES,
        )
      ) {
        // Even the current write alone exceeds the load cap: persisting it
        // would only produce a cache the loader rejects. Keep the previous
        // file; callers keep serving the in-memory vectors.
        console.warn(
          `[index-store] semantic vector cache exceeds the ${MAX_SEMANTIC_VECTOR_CACHE_BYTES} byte cap for fingerprint ${fingerprint}; not persisting`,
        )
        return
      }
      await atomicWriteJson(cachePath, existing)
    })
  })
}

/**
 * Shrink `cache` in place until its compact UTF-8 size fits `maxBytes`,
 * dropping the least valuable data first: other fingerprints (oldest first),
 * then vectors carried over from earlier writes (oldest first). Vectors of the
 * current write are never dropped; returns false when they alone do not fit.
 */
export function fitSemanticCacheToBytes(
  cache: SemanticVectorCacheV3,
  fingerprint: string,
  currentHashes: ReadonlySet<string>,
  maxBytes: number,
): boolean {
  if (Buffer.byteLength(JSON.stringify(cache)) <= maxBytes) return true
  const others = Object.entries(cache.fingerprints)
    .filter(([key]) => key !== fingerprint)
    .sort(([, a], [, b]) => a.updatedAt - b.updatedAt)
  for (const [key] of others) {
    delete cache.fingerprints[key]
    if (Buffer.byteLength(JSON.stringify(cache)) <= maxBytes) return true
  }
  const entry = cache.fingerprints[fingerprint]
  if (!entry) return true
  const carriedHashes = Object.keys(entry.vectors).filter(
    (hash) => !currentHashes.has(hash),
  )
  // Bisect the number of oldest carried vectors to drop; each probe is one
  // serialization, so the cost stays O(log n) passes instead of O(n).
  const withDropped = (count: number): Record<string, number[]> => {
    const dropped = new Set(carriedHashes.slice(0, count))
    return Object.fromEntries(
      Object.entries(entry.vectors).filter(([hash]) => !dropped.has(hash)),
    )
  }
  const sizeWith = (count: number): number =>
    Buffer.byteLength(
      JSON.stringify({
        ...cache,
        fingerprints: {
          ...cache.fingerprints,
          [fingerprint]: { ...entry, vectors: withDropped(count) },
        },
      }),
    )
  if (sizeWith(carriedHashes.length) > maxBytes) return false
  let low = 0
  let high = carriedHashes.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (sizeWith(mid) <= maxBytes) high = mid
    else low = mid + 1
  }
  entry.vectors = withDropped(low)
  return true
}

export async function assertCacheOwnership(dir: string): Promise<void> {
  try {
    const directoryStat = await fs.promises.lstat(dir)
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
      throw new Error(`Refusing to use non-owned index cache directory: ${dir}`)
    }
    const entries = await fs.promises.readdir(dir)
    if (entries.includes(OWNER_FILE)) {
      const ownerPath = path.join(dir, OWNER_FILE)
      const ownerStat = await fs.promises.lstat(ownerPath)
      if (
        !ownerStat.isFile() ||
        ownerStat.isSymbolicLink() ||
        (await fs.promises.readFile(ownerPath, 'utf8')) !== 'openbuff-index\n'
      ) {
        throw new Error(
          `Refusing to use non-owned index cache directory: ${dir}`,
        )
      }
    }
    const hasOpenbuffAnchor = entries.some(
      (entry) =>
        entry === INDEX_FILE ||
        entry === SEMANTIC_VECTOR_FILE ||
        entry === CHUNKS_FILE ||
        entry === LOCK_FILE ||
        entry === MAINTENANCE_LOCK_FILE ||
        entry === '.openbuff-normalized-index' ||
        entry === 'index.sqlite' ||
        entry === 'storage-v1' ||
        /^\.openbuff-index\.lock\.quarantine\.\d+\.[a-f0-9]{8}$/.test(entry) ||
        /^\.openbuff-index-recovery-\d+\.[a-f0-9]{8}\.json$/.test(entry) ||
        entry.startsWith('.release.') ||
        entry.startsWith('.reclaim.'),
    )
    const legacyOwned =
      hasOpenbuffAnchor &&
      entries.every(
        (entry) =>
          entry === INDEX_FILE ||
          entry === SEMANTIC_VECTOR_FILE ||
          entry === CHUNKS_FILE ||
          entry === LOCK_FILE ||
          entry === MAINTENANCE_LOCK_FILE ||
          entry === '.openbuff-normalized-index' ||
          entry === 'identity.json' ||
          entry === 'openbuff-repository-id' ||
          entry === 'openbuff-worktree-id' ||
          entry === 'index.sqlite' ||
          entry === 'index.sqlite-wal' ||
          entry === 'index.sqlite-shm' ||
          entry === 'index.sqlite-journal' ||
          entry === 'storage-v1' ||
          /^\.openbuff-index\.lock\.quarantine\.\d+\.[a-f0-9]{8}$/.test(entry) ||
          /^\.openbuff-index-recovery-\d+\.[a-f0-9]{8}\.json$/.test(entry) ||
          entry.startsWith('.release.') ||
          entry.startsWith('.reclaim.') ||
          /^[A-Za-z0-9._-]+\.[a-f0-9-]{8,}\.tmp$/.test(entry),
      )
    if (entries.length > 0 && !entries.includes(OWNER_FILE) && !legacyOwned) {
      throw new Error(`Refusing to use non-owned index cache directory: ${dir}`)
    }
    // Old release/reclaim artifacts may hold displaced ownership evidence.
    // Age is not proof that an owner is dead; preserve them for recovery.
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export async function writeOwnerFile(dir: string): Promise<void> {
  await fs.promises
    .writeFile(path.join(dir, OWNER_FILE), 'openbuff-index\n', { flag: 'wx' })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
}

function emptySemanticVectorCache(projectRoot: string): SemanticVectorCacheV3 {
  return {
    version: SEMANTIC_VECTOR_VERSION,
    projectRoot,
    fingerprints: {},
  }
}

async function readSemanticVectorCache(
  projectRoot: string,
  cacheDir: string,
): Promise<SemanticVectorCacheV3 | null> {
  const cachePath = path.join(
    getIndexDir(projectRoot, cacheDir),
    SEMANTIC_VECTOR_FILE,
  )
  try {
    // Same stat-first byte cap as loadIndex/loadChunkSidecar: refuse to
    // read+parse an oversized vector cache and treat it as a safe miss.
    const stat = await fs.promises.stat(cachePath)
    if (stat.size > MAX_SEMANTIC_VECTOR_CACHE_BYTES) {
      console.warn(
        `[index-store] skipping oversized vector cache ${cachePath} (${stat.size} bytes > ${MAX_SEMANTIC_VECTOR_CACHE_BYTES} byte load cap)`,
      )
      return null
    }
    const parsed: unknown = JSON.parse(
      await fs.promises.readFile(cachePath, 'utf8'),
    )
    return normalizeSemanticVectorCache(parsed, projectRoot)
  } catch {
    return null
  }
}

function normalizeSemanticVectorCache(
  value: unknown,
  projectRoot: string,
): SemanticVectorCacheV3 | null {
  if (!isRecord(value) || value.projectRoot !== projectRoot) return null

  if (
    value.version === SEMANTIC_VECTOR_VERSION &&
    isRecord(value.fingerprints)
  ) {
    const fingerprints: SemanticVectorCacheV3['fingerprints'] = {}
    for (const [fingerprint, rawEntry] of Object.entries(value.fingerprints)) {
      if (!isRecord(rawEntry) || !isRecord(rawEntry.vectors)) continue
      const vectors = normalizeVectorRecord(rawEntry.vectors)
      fingerprints[fingerprint] = {
        updatedAt:
          typeof rawEntry.updatedAt === 'number' &&
          Number.isFinite(rawEntry.updatedAt)
            ? rawEntry.updatedAt
            : 0,
        vectors,
      }
    }
    return { version: SEMANTIC_VECTOR_VERSION, projectRoot, fingerprints }
  }

  // Older schemas were keyed by content hash even though the embedded text
  // included the path. Reusing them would be semantically stale after rename
  // or for duplicate-content files, so treat them as safe misses.
  if (
    typeof value.version === 'string' &&
    LEGACY_SEMANTIC_VECTOR_VERSIONS.has(value.version)
  )
    return null

  return null
}

function normalizeVectorRecord(
  value: Record<string, unknown>,
): Record<string, number[]> {
  const vectors: Record<string, number[]> = {}
  for (const [hash, vector] of Object.entries(value)) {
    if (hash.length > 0 && isValidVector(vector)) vectors[hash] = vector
  }
  return vectors
}

function isValidVector(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (component) =>
        typeof component === 'number' && Number.isFinite(component),
    )
  )
}

export function computeIndexSnapshotId(index: MetadataIndex): string {
  const scopeIdentity = index.repositoryId
    ? `${index.repositoryId}\0${index.worktreeId ?? ''}`
    : index.projectRoot
  const hash = createHash('sha256').update(
    `${index.version}\0${scopeIdentity}\0${index.workspaceRevision ?? 'unknown'}\0`,
  )
  for (const filePath of Object.keys(index.files).sort()) {
    hash.update(filePath).update('\0').update(index.files[filePath]!.hash)
  }
  return hash.digest('hex')
}

/**
 * Retrieval generation: the content snapshot identity extended with the
 * graph layers and configuration fingerprints served alongside it. Two
 * publications over identical sources but different graphs (heuristic vs
 * precise edges) get distinct generation ids, which is what adoption fences
 * compare so a stale graph merge cannot overwrite a newer one.
 */
export function computeRetrievalGenerationId(index: MetadataIndex): string {
  const hash = createHash('sha256')
    .update(computeIndexSnapshotId(index))
    .update('\0')
    .update(index.graphConfigFingerprint ?? '')
    .update('\0')
    .update(index.sourceConfigFingerprint ?? '')
    .update('\0')
  // Order-independent so a durable reload of the same graph keeps its id.
  const lines = (index.graph?.edges ?? []).map(
    (edge) =>
      `${edge.from}\0${edge.to}\0${edge.type}\0${edge.confidence ?? ''}\0${edge.weight ?? ''}`,
  )
  lines.sort()
  hash.update(String(lines.length)).update('\0')
  for (const line of lines) hash.update(line).update('\n')
  return hash.digest('hex')
}

const MAX_CHUNK_SIDECAR_ENTRIES = 200_000
/**
 * Byte caps for JSON artifacts read back from the cache directory
 * (reliability finding index-load-unbounded-read): stat-first size checks
 * refuse to read+JSON.parse oversized files and treat the artifact as a safe
 * miss. The caps are SPLIT because the artifacts have different legitimate
 * sizes: metadata.json is the authoritative index and its files+graph core
 * is genuinely large (measured 47.4MB on this repo), so
 * MAX_METADATA_INDEX_BYTES is generous enough that real artifacts load
 * instead of tripping the skip→full-rebuild→rewrite-oversized loop (a null
 * load triggers a full walk+parse rebuild whose save rewrites an oversized
 * artifact that loads as null again). The derived sidecars (chunks.json,
 * semantic-vectors.json) stay tightly bounded at the historical 8MB because
 * they are rebuildable from metadata.json.
 */
export const MAX_METADATA_INDEX_BYTES = 64_000_000
export const MAX_CHUNK_SIDECAR_BYTES = 8_000_000
/**
 * The vector cache gets its own byte budget: realistic 1536-dimensional
 * embeddings serialize to ~30 KB each, so the 8 MB sidecar bound would reject
 * a few hundred vectors. The same constant gates the stat-first load and the
 * write-side fit so a cache the writer persists is always one the loader
 * accepts (symmetric actual-byte limits, UTF-8 bytes not UTF-16 length).
 */
export const MAX_SEMANTIC_VECTOR_CACHE_BYTES = 64_000_000

/**
 * Pure derived sidecar document builder. Deterministic (sorted keys via
 * buildChunkSidecar), bounded, never throws — falls back to an empty chunk
 * map and an 'unknown' snapshot id on invalid input so saveIndex stays
 * fail-open for the sidecar while metadata.json remains authoritative.
 */
export function buildChunkSidecarDocument(index: MetadataIndex): ChunkSidecar {
  let snapshotId = 'unknown'
  try {
    snapshotId = computeIndexSnapshotId(index)
  } catch {
    snapshotId = 'unknown'
  }
  let chunks: ChunkSidecar['chunks'] = {}
  try {
    chunks = buildChunkSidecar(index)
  } catch {
    chunks = {}
  }
  return {
    version: CHUNK_SIDECAR_VERSION,
    snapshotId,
    ...(index?.workspaceRevision !== undefined
      ? { workspaceRevision: index.workspaceRevision }
      : {}),
    builtAt:
      typeof index?.builtAt === 'number' && Number.isFinite(index.builtAt)
        ? index.builtAt
        : Date.now(),
    projectRoot:
      typeof index?.projectRoot === 'string' ? index.projectRoot : '',
    chunks,
  }
}

function normalizeChunkSidecar(
  value: unknown,
  projectRoot: string,
): ChunkSidecar | null {
  if (!isRecord(value)) return null
  if (value.version !== CHUNK_SIDECAR_VERSION) return null
  if (value.projectRoot !== projectRoot) return null
  if (
    typeof value.snapshotId !== 'string' ||
    value.snapshotId.length === 0 ||
    value.snapshotId.length > 256
  ) {
    return null
  }
  if (typeof value.builtAt !== 'number' || !Number.isFinite(value.builtAt)) {
    return null
  }
  if (!isRecord(value.chunks)) return null
  const entries = Object.entries(value.chunks)
  if (entries.length > MAX_CHUNK_SIDECAR_ENTRIES) return null
  const chunks: ChunkSidecar['chunks'] = {}
  for (const [stableId, raw] of entries) {
    if (stableId.length === 0 || stableId.length > 128) continue
    if (!isRecord(raw)) continue
    if (
      typeof raw.file !== 'string' ||
      raw.file.length === 0 ||
      raw.file.length > 1024 ||
      typeof raw.startLine !== 'number' ||
      !Number.isInteger(raw.startLine) ||
      raw.startLine < 1 ||
      raw.startLine > 10_000_000 ||
      typeof raw.endLine !== 'number' ||
      !Number.isInteger(raw.endLine) ||
      raw.endLine < raw.startLine ||
      raw.endLine > 10_000_000 ||
      typeof raw.qualifiedName !== 'string' ||
      raw.qualifiedName.length === 0 ||
      raw.qualifiedName.length > 512 ||
      typeof raw.kind !== 'string' ||
      raw.kind.length === 0 ||
      raw.kind.length > 128 ||
      typeof raw.contentHash !== 'string' ||
      raw.contentHash.length === 0 ||
      raw.contentHash.length > 256
    ) {
      continue
    }
    chunks[stableId] = {
      file: raw.file,
      startLine: raw.startLine,
      endLine: raw.endLine,
      qualifiedName: raw.qualifiedName,
      kind: raw.kind,
      contentHash: raw.contentHash,
    }
  }
  const sorted: ChunkSidecar['chunks'] = {}
  for (const key of Object.keys(chunks).sort()) sorted[key] = chunks[key]!
  const revision = value.workspaceRevision
  return {
    version: CHUNK_SIDECAR_VERSION,
    snapshotId: value.snapshotId,
    ...(typeof revision === 'string' || typeof revision === 'number'
      ? { workspaceRevision: revision }
      : {}),
    builtAt: value.builtAt,
    projectRoot: value.projectRoot,
    chunks: sorted,
  }
}

/**
 * Best-effort sidecar load. Missing/invalid/foreign files return null and
 * never fail the metadata load; callers fall back to chunkId/inline chunks.
 * Bounded: stat-first byte cap refuses an oversized sidecar before any
 * read+parse happens, matching loadIndex and readSemanticVectorCache.
 */
export async function loadChunkSidecar(
  projectRoot: string,
  cacheDir = DEFAULT_CACHE_DIR,
): Promise<ChunkSidecar | null> {
  if (await hasNormalizedIndex(projectRoot, cacheDir)) {
    const index = await loadIndex(projectRoot, cacheDir)
    return index ? buildChunkSidecarDocument(index) : null
  }
  const sidecarPath = path.join(getIndexDir(projectRoot, cacheDir), CHUNKS_FILE)
  try {
    // Stat-first byte cap (MAX_CHUNK_SIDECAR_BYTES): refuse to read+parse an
    // oversized chunks.json. A crash- or attacker-grown sidecar is treated as
    // a safe miss without materializing unbounded bytes.
    const stat = await fs.promises.stat(sidecarPath)
    if (stat.size > MAX_CHUNK_SIDECAR_BYTES) {
      console.warn(
        `[index-store] skipping oversized chunk sidecar ${sidecarPath} (${stat.size} bytes > ${MAX_CHUNK_SIDECAR_BYTES} byte load cap)`,
      )
      return null
    }
    const content = await fs.promises.readFile(sidecarPath, 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(content)
    } catch {
      return null
    }
    return normalizeChunkSidecar(parsed, projectRoot)
  } catch {
    return null
  }
}

/**
 * Persist a validated sidecar atomically under the cache lock.
 *
 * Signature note (compatibility): this function previously returned
 * `Promise<void>` and silently dropped invalid input; it now returns
 * `Promise<boolean>` so callers can distinguish a committed write from a
 * rejected one and fall back to chunkId/inline chunks instead of leaving
 * stale sidecar content under the shared lock while metadata.json advances.
 * A `Promise<boolean>` return is assignable wherever a `Promise<void>`
 * callback was expected, so `Promise<void>`-typed adapters keep compiling —
 * but consumers built against the previous `.d.ts` should re-baseline and
 * branch on the boolean instead of assuming every call committed.
 * Returns `true` when the validated sidecar was written; `false` when the
 * strict validator or the entry-count check rejected the input.
 */
export async function saveChunkSidecar(
  projectRoot: string,
  sidecar: ChunkSidecar,
  cacheDir = DEFAULT_CACHE_DIR,
): Promise<boolean> {
  const normalized = normalizeChunkSidecar(sidecar, projectRoot)
  if (!normalized) return false
  // Strict save validation: sanitization drops invalid entries, so a
  // caller-built sidecar whose entry count shrank contains data outside the
  // validator contract. Reject the write (leaving any prior sidecar intact)
  // instead of silently stripping entries under the shared lock.
  if (
    Object.keys(normalized.chunks).length !== Object.keys(sidecar.chunks).length
  ) {
    return false
  }
  const dir = getIndexDir(projectRoot, cacheDir)
  await assertCacheOwnership(dir)
  const sidecarPath = path.join(dir, CHUNKS_FILE)
  // Write-side mirror of the loader's stat-first cap, in UTF-8 bytes: never
  // persist a sidecar the loader would refuse (the prior sidecar stays).
  const compact = JSON.stringify(normalized)
  if (Buffer.byteLength(compact) > MAX_CHUNK_SIDECAR_BYTES) {
    console.warn(
      `[index-store] chunk sidecar exceeds the ${MAX_CHUNK_SIDECAR_BYTES} byte cap; not persisting`,
    )
    return false
  }
  await withLegacyIndexWriter(projectRoot, async () => {
    await fs.promises.mkdir(dir, { recursive: true })
    return withLocalCacheLock(dir, async () => {
      await writeOwnerFile(dir)
      await atomicWriteJson(sidecarPath, normalized, compact)
    })
  })
  return true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMetadataIndex(
  value: unknown,
  projectRoot: string,
): value is MetadataIndex {
  if (
    !isRecord(value) ||
    value.version !== INDEX_VERSION ||
    value.projectRoot !== projectRoot ||
    typeof value.builtAt !== 'number' ||
    !Number.isFinite(value.builtAt) ||
    !isRecord(value.files) ||
    !isRecord(value.graph)
  ) {
    return false
  }
  if (!isRecord(value.graph.nodes) || !Array.isArray(value.graph.edges)) {
    return false
  }
  value.fileCount = Object.keys(value.files).length
  return true
}

/**
 * P8.2a: drop IndexedFile entries whose persisted shape is malformed. A valid
 * entry needs string path/hash/ext plus symbols/imports/headings/concepts
 * arrays; older writers may have produced partial entries, and a missing-key
 * entry is rebuild-worthy, not silently corrupt. Mutates `index.files` (the
 * already-validated record) and recomputes `fileCount`.
 */
function sanitizeIndexedFiles(index: {
  files: Record<string, unknown>
  fileCount: number
}): void {
  const files = index.files
  for (const filePath of Object.keys(files)) {
    const entry = files[filePath]
    if (!isRecord(entry) || !isValidIndexedFileShape(entry)) {
      delete files[filePath]
    }
  }
  index.fileCount = Object.keys(files).length
}

function isValidIndexedFileShape(entry: Record<string, unknown>): boolean {
  const requiredStringKeys = ['path', 'hash', 'ext'] as const
  for (const key of requiredStringKeys) {
    if (typeof entry[key] !== 'string') return false
  }
  const requiredArrayKeys = [
    'symbols',
    'imports',
    'headings',
    'concepts',
  ] as const
  for (const key of requiredArrayKeys) {
    if (
      !Array.isArray(entry[key]) ||
      (entry[key] as unknown[]).some((item) => typeof item !== 'string')
    ) {
      return false
    }
  }
  return (
    typeof entry.mtime === 'number' &&
    Number.isFinite(entry.mtime) &&
    typeof entry.size === 'number' &&
    Number.isFinite(entry.size)
  )
}

/**
 * P8.2b: structural validation of the persisted {
 * queryData.IndexQueryData} accelerators. Postings values must be string
 * arrays naming paths; adjacency edge indexes must be numeric and within
 * range of graph.edges so indexing them cannot throw or yield undefined
 * edges downstream.
 */
function isValidQueryData(
  queryData: unknown,
  graph: { edges?: unknown[] } | undefined,
): boolean {
  if (!isRecord(queryData) || !isRecord(queryData.postings)) return false
  if (!isRecord(queryData.documentFrequencies)) return false
  if (!isRecord(queryData.adjacency)) return false
  const edgeCount = graph?.edges?.length ?? 0
  for (const paths of Object.values(queryData.postings)) {
    if (!Array.isArray(paths)) return false
    for (const filePath of paths) {
      const value: unknown = filePath
      if (typeof value !== 'string') return false
    }
  }
  for (const edgeIndexes of Object.values(queryData.adjacency)) {
    if (!Array.isArray(edgeIndexes)) return false
    for (const edgeIndex of edgeIndexes) {
      const value: unknown = edgeIndex
      if (
        typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < 0 ||
        value >= edgeCount
      ) {
        return false
      }
    }
  }
  return true
}

export class IndexCacheLockRecoveryError extends Error {
  constructor(lockPath: string) {
    super(
      `Index cache lock requires recovery: ${lockPath} (automatic takeover is disabled)`,
    )
    this.name = 'IndexCacheLockRecoveryError'
  }
}

export async function withCacheLock<T>(
  dir: string,
  operation: () => Promise<T>,
): Promise<T> {
  return withLegacyIndexWriter(path.dirname(dir), () => withLocalCacheLock(dir, operation))
}

async function withLocalCacheLock<T>(dir: string, operation: () => Promise<T>): Promise<T> {
  const lockPath = path.join(dir, LOCK_FILE)
  const checkMaintenance = async () => {
    try {
      await fs.promises.lstat(path.join(dir, MAINTENANCE_LOCK_FILE))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    throw new Error('Index cache maintenance in progress')
  }
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let handle: fs.promises.FileHandle
  while (true) {
    await checkMaintenance()
    try {
      handle = await fs.promises.open(lockPath, 'wx', 0o600)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      let status: 'live' | 'dead' | 'unknown'
      try {
        const rdHandle = await fs.promises.open(
          lockPath,
          fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
        )
        let lockText: string
        try {
          const rdStat = await rdHandle.stat()
          if (!rdStat.isFile() || rdStat.nlink !== 1 || rdStat.size > 4096) {
            status = 'unknown'
            lockText = ''
          } else {
            lockText = await rdHandle.readFile('utf8')
            status = lockOwnerStatus(lockText)
          }
        } finally {
          await rdHandle.close()
        }
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code === 'ENOENT') continue
        status = 'unknown'
      }
      // A dead PID is useful recovery evidence, never a right to unlink.
      // Unknown includes the brief exclusive-create -> token-write window.
      if (
        status === 'dead' ||
        (status === 'unknown' && Date.now() >= deadline)
      ) {
        throw new IndexCacheLockRecoveryError(lockPath)
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for index cache lock: ${lockPath}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
  const selfStartTicks = readLinuxProcStartTicks(process.pid)
  const tokenSuffix =
    selfStartTicks !== undefined
      ? `st${selfStartTicks}_${randomUUID()}`
      : randomUUID()
  const ownerToken = `${process.pid}:${tokenSuffix}`
  let initialized = false
  activeLocalLockDirs.add(path.resolve(dir))
  try {
    await handle.writeFile(`${ownerToken}\n${Date.now()}\n`, 'utf8')
    initialized = true
    // Close the race with maintenance starting after the first check.
    // Once inside, our live lock prevents maintenance from proceeding.
    await checkMaintenance()
    return await operation()
  } finally {
    activeLocalLockDirs.delete(path.resolve(dir))
    await handle.close()
    // Failed initialization leaves an unknown owner for explicit recovery.
    if (initialized) await releaseOwnedLock(lockPath, ownerToken)
  }
}

function readLinuxProcStartTicks(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined
  try {
    const statLine = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const closeParen = statLine.lastIndexOf(')')
    if (closeParen < 0) return undefined
    const fields = statLine
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/)
    // Field 22 in /proc/<pid>/stat (1-based) is index 19 after "(comm) "
    const startTicks = fields[19]
    return startTicks && /^\d+$/.test(startTicks) ? startTicks : undefined
  } catch {
    return undefined
  }
}

function lockOwnerStatus(content: string): 'live' | 'dead' | 'unknown' {
  const match = /^(\d+):([A-Za-z0-9_-]{1,128})\n\d{1,16}\n$/.exec(content)
  if (!match) return 'unknown'
  const pid = Number(match[1])
  const tokenPart = match[2] ?? ''
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'unknown'
  try {
    process.kill(pid, 0)
    const startMatch = /^st(\d+)_/.exec(tokenPart)
    if (startMatch && process.platform === 'linux') {
      const currentStartTicks = readLinuxProcStartTicks(pid)
      if (currentStartTicks !== undefined && currentStartTicks !== startMatch[1]) {
        return 'dead'
      }
    }
    return 'live'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ESRCH' ? 'dead' : code === 'EPERM' ? 'live' : 'unknown'
  }
}

/**
 * Compatibility entry point: automatic stale takeover is disabled. In
 * particular, even matching bytes or a missing path cannot certify a
 * transfer. A caller must attempt its own exclusive acquisition instead.
 */
export async function reclaimStaleLock(
  _lockPath: string,
  _staleContent: string,
): Promise<boolean> {
  return false
}

export interface IndexLockDiagnosis {
  lockPath: string
  canonicalWorktree: string
  exists: boolean
  isRegularFile: boolean
  ownerStatus: 'none' | 'live' | 'dead' | 'unknown'
  registeredWriterActive: boolean
  pid?: number
  ownerToken?: string
  recordedAt?: number
  issuedAt?: number
  expiresAt?: number
  fileIdentity?: {
    dev: number
    ino: number
    size: number
    contentSha256: string
  }
  receipt?: string
  recoverable: boolean
  reason: string
}

export interface IndexLockRecoveryResult {
  recovered: boolean
  quarantinePath?: string
  recoveryRecordPath?: string
  diagnosis: IndexLockDiagnosis
  reason: string
}

export interface IndexLockRecoveryOptions {
  cacheDir?: string
  sessionId?: string
  nowMs?: number
  ttlMs?: number
}

function computeLockReceiptHash(params: {
  canonicalWorktree: string
  lockPath: string
  dev: number
  ino: number
  size: number
  contentSha256: string
  issuedAt: number
  sessionId?: string
}): string {
  return createHash('sha256')
    .update(
      `v2:${params.canonicalWorktree}:${params.lockPath}:${params.dev}:${params.ino}:${params.size}:${params.contentSha256}:${params.issuedAt}:${params.sessionId ?? ''}`,
    )
    .digest('hex')
    .slice(0, 24)
}

function encodeLockReceipt(issuedAt: number, digest: string): string {
  return `${issuedAt.toString(36)}.${digest}`
}

function parseLockReceipt(
  receipt: string,
): { issuedAt: number; digest: string } | null {
  const dot = receipt.indexOf('.')
  if (dot <= 0 || dot >= receipt.length - 1) return null
  const issuedAt = Number.parseInt(receipt.slice(0, dot), 36)
  const digest = receipt.slice(dot + 1)
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0 || !/^[0-9a-f]{24}$/.test(digest)) {
    return null
  }
  return { issuedAt, digest }
}

/**
 * Read-only diagnosis of a legacy cache lock file. Never mutates disk state.
 */
export async function diagnoseIndexLock(
  projectRoot: string,
  cacheDirOrOptions?: string | IndexLockRecoveryOptions,
): Promise<IndexLockDiagnosis> {
  const opts: IndexLockRecoveryOptions =
    typeof cacheDirOrOptions === 'string'
      ? { cacheDir: cacheDirOrOptions }
      : (cacheDirOrOptions ?? {})
  const nowMs = opts.nowMs ?? Date.now()
  const ttlMs = opts.ttlMs ?? LOCK_RECEIPT_TTL_MS
  let canonicalWorktree = path.resolve(projectRoot)
  try {
    canonicalWorktree = await fs.promises.realpath(projectRoot)
  } catch {
    // Keep resolved path when root does not exist yet.
  }
  const dir = getIndexDir(projectRoot, opts.cacheDir)
  const resolvedDir = path.resolve(dir)
  let lockPath = path.join(dir, LOCK_FILE)
  let inspectedDir = dir
  const candidateLocks: Array<{ lock: string; container: string }> = [
    { lock: path.join(dir, LOCK_FILE), container: dir },
    { lock: path.join(dir, 'storage-v1', '.writer.lock'), container: path.join(dir, 'storage-v1') },
  ]
  try {
    const dotGitPath = path.join(canonicalWorktree, '.git')
    const gitStat = await fs.promises.lstat(dotGitPath)
    let gitCommonDir: string | undefined
    if (gitStat.isDirectory() && !gitStat.isSymbolicLink()) {
      gitCommonDir = dotGitPath
    } else if (gitStat.isFile() && !gitStat.isSymbolicLink()) {
      const gitPtr = (await fs.promises.readFile(dotGitPath, 'utf8')).trim()
      if (gitPtr.startsWith('gitdir:')) {
        const gitDir = path.resolve(canonicalWorktree, gitPtr.slice('gitdir:'.length).trim())
        try {
          const commonRel = (await fs.promises.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim()
          gitCommonDir = path.resolve(gitDir, commonRel)
        } catch {
          gitCommonDir = gitDir
        }
      }
    }
    if (gitCommonDir) {
      const sharedIndexDir = path.join(gitCommonDir, 'openbuff-index')
      candidateLocks.push(
        {
          lock: path.join(sharedIndexDir, 'storage-v1', '.writer.lock'),
          container: path.join(sharedIndexDir, 'storage-v1'),
        },
        {
          lock: path.join(sharedIndexDir, LOCK_FILE),
          container: sharedIndexDir,
        },
      )
    }
  } catch {
    // Non-git workspace: keep cacheDir candidates only.
  }
  for (const candidate of candidateLocks) {
    try {
      await fs.promises.lstat(candidate.lock)
      lockPath = candidate.lock
      inspectedDir = candidate.container
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        lockPath = candidate.lock
        inspectedDir = candidate.container
        break
      }
    }
  }
  const registeredWriterActive =
    activeLocalLockDirs.has(resolvedDir) ||
    activeLocalLockDirs.has(path.resolve(inspectedDir))

  // No-follow containment check on the lock's container directory itself.
  try {
    const dirStat = await fs.promises.lstat(inspectedDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return {
        lockPath,
        canonicalWorktree,
        exists: true,
        isRegularFile: false,
        ownerStatus: 'unknown',
        registeredWriterActive,
        recoverable: false,
        reason: 'Cache directory is a symlink or non-directory; refusing untrusted containment.',
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        lockPath,
        canonicalWorktree,
        exists: false,
        isRegularFile: false,
        ownerStatus: 'none',
        registeredWriterActive,
        recoverable: false,
        reason: 'No lock file present.',
      }
    }
  }

  let stat: fs.Stats
  try {
    stat = await fs.promises.lstat(lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        lockPath,
        canonicalWorktree,
        exists: false,
        isRegularFile: false,
        ownerStatus: 'none',
        registeredWriterActive,
        recoverable: false,
        reason: 'No lock file present.',
      }
    }
    return {
      lockPath,
      canonicalWorktree,
      exists: true,
      isRegularFile: false,
      ownerStatus: 'unknown',
      registeredWriterActive,
      recoverable: false,
      reason: `Unable to inspect lock file: ${(error as Error).message}`,
    }
  }

  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size > 4096) {
    return {
      lockPath,
      canonicalWorktree,
      exists: true,
      isRegularFile: false,
      ownerStatus: 'unknown',
      registeredWriterActive,
      recoverable: false,
      reason: 'Lock path is not a regular file; refusing untrusted identity.',
    }
  }

  let rawBytes: Buffer
  try {
    await assertCacheOwnership(inspectedDir)
    const handle = await fs.promises.open(lockPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    try {
      const actual = await handle.stat()
      if (actual.dev !== stat.dev || actual.ino !== stat.ino || actual.size !== stat.size) {
        throw new Error('Lock identity changed during inspection')
      }
      rawBytes = await handle.readFile()
    } finally {
      await handle.close()
    }
  } catch (error) {
    return {
      lockPath,
      canonicalWorktree,
      exists: true,
      isRegularFile: true,
      ownerStatus: 'unknown',
      registeredWriterActive,
      recoverable: false,
      reason: `Unable to read lock file: ${(error as Error).message}`,
    }
  }

  const content = rawBytes.toString('utf8')
  const ownerStatus = registeredWriterActive ? 'live' : lockOwnerStatus(content)
  const match = /^(\d+):([A-Za-z0-9_-]{1,128})\n(\d{1,16})\n$/.exec(content)
  const pid = match ? Number(match[1]) : undefined
  const ownerToken = match ? `${match[1]}:${match[2]}` : undefined
  const recordedAt = match?.[3] ? Number(match[3]) : undefined
  const contentSha256 = createHash('sha256').update(rawBytes).digest('hex')
  const fileIdentity = {
    dev: Number(stat.dev),
    ino: Number(stat.ino),
    size: stat.size,
    contentSha256,
  }
  const digest = computeLockReceiptHash({
    canonicalWorktree,
    lockPath,
    ...fileIdentity,
    issuedAt: nowMs,
    sessionId: opts.sessionId,
  })
  const receipt = encodeLockReceipt(nowMs, digest)

  if (ownerStatus === 'live') {
    return {
      lockPath,
      canonicalWorktree,
      exists: true,
      isRegularFile: true,
      ownerStatus,
      registeredWriterActive,
      pid,
      ownerToken,
      recordedAt,
      issuedAt: nowMs,
      expiresAt: nowMs + ttlMs,
      fileIdentity,
      receipt,
      recoverable: false,
      reason: registeredWriterActive
        ? 'An active registered writer holds this cache directory; refusing takeover.'
        : `Lock owner PID ${pid ?? 'unknown'} is still live; refusing takeover.`,
    }
  }
  if (ownerStatus === 'unknown') {
    const expiredUninitialized =
      !registeredWriterActive &&
      Number.isFinite(stat.mtimeMs) &&
      nowMs - stat.mtimeMs >= LOCK_TIMEOUT_MS
    return {
      lockPath,
      canonicalWorktree,
      exists: true,
      isRegularFile: true,
      ownerStatus,
      registeredWriterActive,
      pid,
      ownerToken,
      recordedAt,
      issuedAt: nowMs,
      expiresAt: nowMs + ttlMs,
      fileIdentity,
      receipt,
      recoverable: expiredUninitialized,
      reason: expiredUninitialized
        ? 'Abandoned uninitialized or malformed lock older than lock timeout; ready for quarantined recovery.'
        : 'Lock owner identity cannot be verified as dead; refusing automatic recovery.',
    }
  }

  return {
    lockPath,
    canonicalWorktree,
    exists: true,
    isRegularFile: true,
    ownerStatus: 'dead',
    registeredWriterActive,
    pid,
    ownerToken,
    recordedAt,
    issuedAt: nowMs,
    expiresAt: nowMs + ttlMs,
    fileIdentity,
    receipt,
    recoverable: true,
    reason: `Abandoned lock owned by dead PID ${pid ?? 'unknown'}; ready for quarantined recovery.`,
  }
}

/**
 * Explicit operator-authorized recovery of an abandoned cache lock.
 * Acquires exclusive maintenance ownership, re-verifies no-follow containment,
 * file identity, exact bytes, dead owner, and short-lived receipt binding,
 * syncs a private recovery record, then atomically moves the lock to a unique
 * quarantine name. Never unlinks.
 */
export async function recoverIndexLock(
  projectRoot: string,
  expectedReceipt: string,
  cacheDirOrOptions?: string | IndexLockRecoveryOptions,
): Promise<IndexLockRecoveryResult> {
  const opts: IndexLockRecoveryOptions =
    typeof cacheDirOrOptions === 'string'
      ? { cacheDir: cacheDirOrOptions }
      : (cacheDirOrOptions ?? {})
  const nowMs = opts.nowMs ?? Date.now()
  const ttlMs = opts.ttlMs ?? LOCK_RECEIPT_TTL_MS

  const parsedReceipt = expectedReceipt && parseLockReceipt(expectedReceipt)
  const initialDiagnosis = await diagnoseIndexLock(projectRoot, opts)
  if (!initialDiagnosis.exists) {
    return {
      recovered: false,
      diagnosis: initialDiagnosis,
      reason: 'No lock file present to recover.',
    }
  }
  if (!initialDiagnosis.recoverable) {
    return { recovered: false, diagnosis: initialDiagnosis, reason: initialDiagnosis.reason }
  }
  if (!parsedReceipt) {
    return {
      recovered: false,
      diagnosis: initialDiagnosis,
      reason: 'Malformed recovery receipt.',
    }
  }
  if (nowMs - parsedReceipt.issuedAt > ttlMs || parsedReceipt.issuedAt > nowMs + 60_000) {
    return {
      recovered: false,
      diagnosis: initialDiagnosis,
      reason: 'Recovery receipt expired; run /index recover to inspect again.',
    }
  }

  try {
    return await withLegacyIndexWriter(projectRoot, () =>
      quarantineIndexLock(projectRoot, expectedReceipt, opts, initialDiagnosis, parsedReceipt.issuedAt, nowMs, ttlMs),
    )
  } catch (error) {
    return { recovered: false, diagnosis: initialDiagnosis, reason: (error as Error).message }
  }
}

async function quarantineIndexLock(
  projectRoot: string,
  expectedReceipt: string,
  opts: IndexLockRecoveryOptions,
  initialDiagnosis: IndexLockDiagnosis,
  issuedAt: number,
  nowMs: number,
  ttlMs: number,
): Promise<IndexLockRecoveryResult> {
  const dir = getIndexDir(projectRoot, opts.cacheDir)
  const lockContainerDir = initialDiagnosis.lockPath
    ? path.dirname(initialDiagnosis.lockPath)
    : dir
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })
  await assertCacheOwnership(dir)
  if (lockContainerDir !== dir && fs.existsSync(lockContainerDir)) {
    await assertCacheOwnership(lockContainerDir)
  }
  const maintenanceLockPath = path.join(lockContainerDir, MAINTENANCE_LOCK_FILE)
  const maintenanceToken = randomUUID()
  let maintHandle: fs.promises.FileHandle
  try {
    maintHandle = await fs.promises.open(maintenanceLockPath, 'wx', 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return {
        recovered: false,
        diagnosis: initialDiagnosis,
        reason: 'Another maintenance or recovery operation is already in progress.',
      }
    }
    return {
      recovered: false,
      diagnosis: initialDiagnosis,
      reason: `Unable to acquire exclusive maintenance lock: ${(error as Error).message}`,
    }
  }

  try {
    await maintHandle.writeFile(maintenanceToken + '\n')
    // Re-diagnose under exclusive maintenance ownership at the original receipt's issuedAt
    // so exact file identity, bytes, worktree, and session binding must still match.
    const verified = await diagnoseIndexLock(projectRoot, {
      ...opts,
      nowMs: issuedAt,
      ttlMs,
    })
    if (!verified.exists) {
      return {
        recovered: false,
        diagnosis: verified,
        reason: 'No lock file present to recover.',
      }
    }
    if (!verified.recoverable || !verified.receipt || !verified.fileIdentity) {
      return {
        recovered: false,
        diagnosis: verified,
        reason: verified.reason,
      }
    }
    if (verified.receipt !== expectedReceipt) {
      return {
        recovered: false,
        diagnosis: verified,
        reason: 'Lock receipt mismatch: lock file, owner, or session changed since diagnosis.',
      }
    }

    const suffix = `${nowMs}.${randomUUID().slice(0, 8)}`
    const quarantinePath = `${verified.lockPath}.quarantine.${suffix}`
    const recoveryRecordPath = path.join(
      dir,
      `.openbuff-index-recovery-${suffix}.json`,
    )
    const recordPayload = JSON.stringify(
      {
        schemaVersion: 1,
        recoveredAt: new Date(nowMs).toISOString(),
        canonicalWorktree: verified.canonicalWorktree,
        lockPath: verified.lockPath,
        quarantinePath,
        receipt: expectedReceipt,
        abandonedPid: verified.pid ?? null,
        ownerToken: verified.ownerToken ?? null,
        recordedAt: verified.recordedAt ?? null,
        fileIdentity: verified.fileIdentity,
      },
      null,
      2,
    )
    const recordHandle = await fs.promises.open(recoveryRecordPath, 'wx', 0o600)
    try {
      await recordHandle.writeFile(recordPayload, 'utf8')
      await recordHandle.datasync()
    } finally {
      await recordHandle.close()
    }

    const finalCheck = await diagnoseIndexLock(projectRoot, { ...opts, nowMs: issuedAt })
    if (!finalCheck.recoverable || finalCheck.receipt !== expectedReceipt ||
        await fs.promises.readFile(maintenanceLockPath, 'utf8') !== maintenanceToken + '\n') {
      throw new Error('Lock or maintenance owner changed before quarantine')
    }
    await fs.promises.rename(verified.lockPath, quarantinePath)
    await fs.promises.chmod(quarantinePath, 0o600)
    await writeOwnerFile(dir)
    return {
      recovered: true,
      quarantinePath,
      recoveryRecordPath,
      diagnosis: verified,
      reason: `Quarantined abandoned lock to ${path.basename(quarantinePath)}.`,
    }
  } catch (error) {
    return {
      recovered: false,
      diagnosis: initialDiagnosis,
      reason: `Failed to quarantine lock file: ${(error as Error).message}`,
    }
  } finally {
    await maintHandle.close().catch(() => {})
    await releaseOwnedLock(maintenanceLockPath, maintenanceToken).catch(() => {})
  }
}

/**
 * Only the creator releases ownership. Safety comes from exclusive create
 * plus the absence of ALL contender-driven removal, not this token check.
 * No timers or rename/repair windows participate in exclusion. External
 * deletion and mixed-version writers are outside this cooperative TS tier.
 */
export async function releaseOwnedLock(
  lockPath: string,
  ownerToken: string,
): Promise<void> {
  let observed: string
  try {
    observed = await fs.promises.readFile(lockPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!observed.startsWith(`${ownerToken}\n`)) return
  await fs.promises.unlink(lockPath)
}

/**
 * Serialize compactly for large index artifacts (reliability finding
 * atomicwritejson-pretty-prints-large-artifacts): pretty-printing roughly
 * doubles bytes and CPU on every refresh for metadata.json,
 * semantic-vectors.json, and the chunk sidecar. Small documents keep the
 * pretty format for debuggability; anything larger serializes compactly.
 */
const PRETTY_PRINT_MAX_CHARS = 4_096

/**
 * Compact-write threshold (reliability finding
 * atomicwritejson-double-serializes-large-docs): documents whose compact JSON
 * exceeds COMPACT_WRITE_THRESHOLD_CHARS (1 MiB) are written straight from
 * their single compact JSON.stringify pass — previously the pretty form was
 * always materialized first and then discarded for large documents, roughly
 * doubling peak memory and CPU on every refresh. Documents at or below the
 * threshold keep the historical pretty-vs-compact decision
 * (PRETTY_PRINT_MAX_CHARS), so byte-sensitive fixtures and golden snapshotId
 * round-trips are unaffected: for those documents the written bytes are
 * identical to the previous behavior.
 */
const COMPACT_WRITE_THRESHOLD_CHARS = 1_048_576

async function atomicWriteJson(
  filePath: string,
  value: unknown,
  serializedCompact?: string,
): Promise<string> {
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  const compact = serializedCompact ?? JSON.stringify(value)
  let payload: string
  if (compact.length > COMPACT_WRITE_THRESHOLD_CHARS) {
    // Oversized document: a single compact serialization, written directly.
    // (Compact length lower-bounds pretty length, so the previous
    // pretty-first path would have materialized and discarded an even
    // larger string for these documents.)
    payload = compact
  } else {
    // Small/medium document: keep the historical pretty-vs-compact decision
    // so byte-sensitive fixtures are unaffected.
    const pretty = JSON.stringify(value, null, 2)
    payload = pretty.length > PRETTY_PRINT_MAX_CHARS ? compact : pretty
  }
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(temporaryPath, 'wx')
    await handle.writeFile(payload, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await fs.promises.rename(temporaryPath, filePath)
    return payload
  } finally {
    await handle?.close().catch(() => {})
    await fs.promises.rm(temporaryPath, { force: true }).catch(() => {})
  }
}

async function readJsonFile(filePath: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.promises.readFile(filePath, 'utf8'))
  } catch {
    return null
  }
}

async function ensureGitInfoExcludes(
  projectRoot: string,
  cacheDir: string,
): Promise<void> {
  const normalizedCacheDir = sanitizeIndexCacheDir(cacheDir)
  // Default-off toggle (M4-S6): decide before touching the exclude file so a
  // disabled toggle performs no I/O against .git at all.
  const writeEnabled =
    writeGitExcludeByRoot.get(projectRoot) ?? writeGitExcludeDefault
  if (!writeEnabled) return

  const gitDir = path.join(projectRoot, '.git')
  const infoDir = path.join(gitDir, 'info')
  const excludePath = path.join(infoDir, 'exclude')

  try {
    const stat = await fs.promises.stat(gitDir)
    if (!stat.isDirectory()) return
    await fs.promises.mkdir(infoDir, { recursive: true })
    let existing = ''
    try {
      existing = await fs.promises.readFile(excludePath, 'utf8')
    } catch {}
    const excludeLine = `/${normalizedCacheDir}/`
    // P8.6b: skip everything (including the exclude-file read) when the exact
    // line was already written for this project this session, keeping the
    // write rate bounded.
    const dedupKey = `${projectRoot}\0${excludeLine}`
    if (writtenGitExcludeLines.has(dedupKey)) return
    if (existing.split('\n').includes(excludeLine)) {
      writtenGitExcludeLines.add(dedupKey)
      return
    }
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : ''
    await fs.promises.appendFile(
      excludePath,
      `${prefix}${excludeLine}\n`,
      'utf8',
    )
  } catch {
    // Best-effort only. Index writes must not fail just because git metadata is unavailable.
  }
}

/**
 * Age anchor for the declared reconciliation deadline. Precise refreshes
 * advance builtAt but attest only their delta, so the deadline follows the
 * last content-verifying full reconciliation when one is recorded.
 */
export function getIndexReconciledAt(index: MetadataIndex): number {
  return Math.min(index.builtAt, index.lastFullReconciliationAt ?? index.builtAt)
}

export function isIndexStale(
  index: MetadataIndex,
  maxAgeMs = MAX_INDEX_AGE_MS,
  watchCoverage?: WatchCoverage,
): boolean {
  // Persisted subscriptions do not attest this process's coverage.
  const effectiveWatch = watchCoverage
  if (
    effectiveWatch?.active === true &&
    effectiveWatch.complete === true &&
    effectiveWatch.uncoveredRoots.length === 0 &&
    index.freshness === 'verified'
  ) {
    return false
  }
  return Date.now() - getIndexReconciledAt(index) > maxAgeMs
}

export function isIndexReady(
  index: MetadataIndex | null,
): index is MetadataIndex {
  return index !== null && index.fileCount > 0
}
