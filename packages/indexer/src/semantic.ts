// Semantic (embedding-based) search for the codebase index.
//
// The engine is dependency-injected: it takes an `EmbedFn` (a batch embedder)
// so it can be unit-tested deterministically and so the host (CLI/SDK) supplies
// a provider-backed embedder built from the user's BYOK config. Enable via
// openbuff.json:
//   { "indexing": { "semantic": { "enabled": true, "model": "openai/text-embedding-3-small" } } }
//
// Lexical search (query.ts) stays the always-available default; semantic search
// augments it when an embedder is configured.

import { createHash } from 'node:crypto'

import type { IndexedFile, IndexingConfig } from './types'

/** Batch embedder: maps input texts to equal-length vectors, order-preserving. */
export type EmbedFn = ((texts: string[]) => Promise<number[][]>) & {
  /**
   * Stable, non-secret identity for the resolved embedding provider/model.
   * Hosts should include details that can change vector compatibility (for
   * example provider id, endpoint, and provider model), but never API keys.
   */
  cacheKey?: string
  /** Host preference for slow local providers; cloud batches default to 64. */
  maxBatchSize?: number
}

export interface FileVector {
  path: string
  /** SHA-256 of the exact text sent to the embedding provider. */
  embeddingHash?: string
  vector: number[]
}

export interface SemanticHit {
  path: string
  score: number
}

/** Bump when {@link fileEmbeddingText} changes in a vector-incompatible way. */
export const FILE_EMBEDDING_TEXT_VERSION = '3'

/**
 * Stable cache identity for vectors produced by one embedding configuration.
 * The configured model covers direct indexer consumers; `embed.cacheKey`
 * lets the SDK add the fully resolved provider/model endpoint without exposing
 * credentials to the cache.
 */
export function getSemanticConfigFingerprint(
  config: IndexingConfig['semantic'],
  embed?: EmbedFn,
): string {
  const identity = JSON.stringify({
    fileEmbeddingTextVersion: FILE_EMBEDDING_TEXT_VERSION,
    model: config?.model ?? null,
    embedder: embed?.cacheKey ?? null,
  })
  return createHash('sha256').update(identity).digest('hex')
}

export function isSemanticIndexingAvailable(embed?: EmbedFn | null): boolean {
  return typeof embed === 'function'
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  if (normA === 0 || normB === 0) return 0
  return dot / (Math.sqrt(normA) * Math.sqrt(normB))
}

/**
 * Compact natural-language-ish representation of a file for embedding: path,
 * symbols, headings, concepts, and chunk qualifiedNames. Deliberately small
 * so embedding is cheap and stays within model input limits.
 *
 * Chunk-aware choice (P-B B4): the file graph is kept (no chunk node blowup);
 * only the embedding text is chunk-aware, bounded to the first 20 chunk
 * qualifiedNames so vocabulary stays bounded while method names gain recall.
 */
export function fileEmbeddingText(file: IndexedFile): string {
  const chunkNames = (file.chunks ?? [])
    .slice(0, 20)
    .map((c) => c.qualifiedName)
    .join(' ')
  const parts = [
    file.path,
    file.symbols.slice(0, 40).join(' '),
    file.headings.slice(0, 20).join(' '),
    file.concepts.slice(0, 30).join(' '),
    chunkNames,
    file.contentSample?.slice(0, 4_000),
  ]
  return parts.filter((p) => p && p.trim().length > 0).join('\n')
}

export function fileEmbeddingHash(file: IndexedFile): string {
  return createHash('sha256').update(fileEmbeddingText(file)).digest('hex')
}

/**
 * Out-of-band record of files whose embedding came back empty or invalid and
 * were dropped from the vector set. Callers surface the count through status
 * channels so semantic recall holes are visible instead of silent.
 */
export interface BuildFileVectorsDiagnostics {
  skippedPaths: string[]
  skippedCount: number
}

/** Embed every file (batched) into vectors. Errors propagate to the caller. */
export async function buildFileVectors(
  files: IndexedFile[],
  embed: EmbedFn,
  batchSize = 64,
  previous: ReadonlyArray<{
    path?: string
    embeddingHash?: string
    vector: number[]
  }> = [],
  diagnostics?: BuildFileVectorsDiagnostics,
  checkpoint?: (vectors: readonly FileVector[]) => Promise<void>,
): Promise<FileVector[]> {
  // The exact embedding input is the durable identity. Path is part of that
  // input, so renames correctly invalidate vectors instead of reusing a vector
  // that still semantically represents the old path.
  const previousByHash = new Map(
    previous
      .filter((entry) => entry.embeddingHash)
      .map((entry) => [entry.embeddingHash!, entry]),
  )
  const vectors: FileVector[] = []
  const changed: Array<{ file: IndexedFile; embeddingHash: string }> = []
  for (const file of files) {
    const embeddingHash = fileEmbeddingHash(file)
    const cached = previousByHash.get(embeddingHash)
    if (cached) {
      vectors.push({ path: file.path, embeddingHash, vector: cached.vector })
    } else changed.push({ file, embeddingHash })
  }
  for (let i = 0; i < changed.length; i += batchSize) {
    const batch = changed.slice(i, i + batchSize)
    const embeddings = await embed(
      batch.map((entry) => fileEmbeddingText(entry.file)),
    )
    // EmbedFn contract: one vector per input, order-preserving. A short or
    // over-long batch is a provider bug, not a per-file gap — fail the batch
    // loudly instead of silently leaving semantic recall holes that no
    // diagnostic can see (reliability finding
    // missing-batch-embeddings-dropped-silently).
    if (!Array.isArray(embeddings) || embeddings.length !== batch.length) {
      throw new Error(
        `embedder returned ${Array.isArray(embeddings) ? embeddings.length : 'a non-array'} for a batch of ${batch.length}`,
      )
    }
    // Dimension consistency within the batch: vectors from one model must
    // share a dimension. A divergent vector is dropped (and recorded) rather
    // than fed into cosine similarity, where it would silently score 0
    // against every file.
    let expectedDimension = 0
    for (const vector of embeddings) {
      if (Array.isArray(vector) && vector.length > 0) {
        expectedDimension = vector.length
        break
      }
    }
    const skippedInBatch: string[] = []
    for (let j = 0; j < batch.length; j++) {
      const vector = embeddings[j]
      if (
        Array.isArray(vector) &&
        vector.length > 0 &&
        (expectedDimension === 0 || vector.length === expectedDimension)
      ) {
        vectors.push({
          path: batch[j].file.path,
          embeddingHash: batch[j].embeddingHash,
          vector,
        })
      } else {
        skippedInBatch.push(batch[j].file.path)
      }
    }
    if (skippedInBatch.length > 0 && diagnostics) {
      diagnostics.skippedPaths.push(...skippedInBatch)
      diagnostics.skippedCount += skippedInBatch.length
    }
    await checkpoint?.(vectors)
  }
  return vectors
}

/** Embed the query and rank stored file vectors by cosine similarity. */
export async function semanticSearch(
  query: string,
  vectors: FileVector[],
  embed: EmbedFn,
  limit = 20,
  maskedPaths?: ReadonlySet<string>,
): Promise<SemanticHit[]> {
  const candidates = maskedPaths?.size
    ? vectors.filter((entry) => !maskedPaths.has(entry.path))
    : vectors
  if (candidates.length === 0 || query.trim().length === 0) return []
  const [queryVector] = await embed([query])
  if (!queryVector || queryVector.length === 0) return []

  return candidates
    .map((entry) => ({
      path: entry.path,
      score: cosineSimilarity(queryVector, entry.vector),
    }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}

/**
 * Blend semantic hits into an existing (already-sorted) lexical result set.
 * Semantic scores are normalized to the lexical score range so neither signal
 * dominates, then added. Returns a new sorted list of paths with combined
 * scores. `weight` controls semantic influence (0..1+).
 */
export function blendSemanticScores(
  lexical: { path: string; score: number }[],
  semantic: SemanticHit[],
  weight = 1,
  maskedPaths?: ReadonlySet<string>,
): { path: string; score: number }[] {
  const filteredLexical = maskedPaths?.size
    ? lexical.filter((r) => !maskedPaths.has(r.path))
    : lexical
  const filteredSemantic = maskedPaths?.size
    ? semantic.filter((hit) => !maskedPaths.has(hit.path))
    : semantic
  if (weight <= 0) return filteredLexical.filter((result) => result.score > 0)
  const maxLexical = Math.max(1e-9, ...filteredLexical.map((r) => r.score))
  const merged = new Map<string, number>()
  for (const r of filteredLexical) merged.set(r.path, r.score)
  for (const hit of filteredSemantic) {
    // Scale cosine (0..1) into the lexical magnitude so the two are comparable.
    const scaled = hit.score * maxLexical * weight
    merged.set(hit.path, (merged.get(hit.path) ?? 0) + scaled)
  }
  return Array.from(merged.entries())
    .map(([path, score]) => ({ path, score }))
    .filter((result) => result.score > 0)
    .sort((a, b) => b.score - a.score)
}
