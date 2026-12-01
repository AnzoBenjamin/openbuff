import type {
  IndexedFile,
  IndexGraph,
  IndexQueryData,
  MetadataIndex,
} from './types'

const MAX_POSTING_TOKEN_LENGTH = 160

/**
 * X-2a bounds for the posting-vocabulary substring scan in
 * {@link getPostingCandidates}: the vocabulary itself is already capped at
 * MAX_POSTING_TOKEN_LENGTH chars per token by normalizePostingToken, and
 * these two bounds keep the per-query union cost finite on very large
 * indexes without changing results for typical queries.
 */
/** Upper bound on the candidate path union (a recall pre-filter, not the result set). */
export const MAX_POSTING_CANDIDATE_PATHS = 4096
/**
 * Exact postings for tokens at least this long skip the substring expansion
 * pass entirely: a long token with an exact posting rarely gains recall from
 * vocabulary substrings, which are mostly noise at that length.
 */
const MIN_EXACT_TOKEN_LENGTH_TO_SKIP_SUBSTRING_SCAN = 8

/** Per-query scratch state; never retained across mutable index snapshots. */
export interface PostingQueryContext {
  postings: Record<string, string[]>
  tokens?: string[]
  expansions: Map<string, string[]>
}

export function createPostingQueryContext(
  index: MetadataIndex,
): PostingQueryContext | undefined {
  const postings = index.queryData?.postings
  return postings ? { postings, expansions: new Map() } : undefined
}

/** Build deterministic, JSON-persistable query accelerators. */
export function buildIndexQueryData(
  files: Record<string, IndexedFile>,
  graph: IndexGraph,
): IndexQueryData {
  const postings = new Map<string, Set<string>>()

  for (const file of Object.values(files)) {
    for (const token of collectFilePostingTokens(file)) {
      let paths = postings.get(token)
      if (!paths) {
        paths = new Set()
        postings.set(token, paths)
      }
      paths.add(file.path)
    }
  }

  const persistedPostings: Record<string, string[]> = Object.create(null)
  const documentFrequencies: Record<string, number> = Object.create(null)
  for (const token of Array.from(postings.keys()).sort()) {
    const paths = Array.from(postings.get(token) ?? []).sort()
    persistedPostings[token] = paths
    documentFrequencies[token] = paths.length
  }

  const adjacency: Record<string, number[]> = {}
  graph.edges.forEach((edge, edgeIndex) => {
    ;(adjacency[edge.from] ??= []).push(edgeIndex)
    if (edge.to !== edge.from) (adjacency[edge.to] ??= []).push(edgeIndex)
  })

  return { postings: persistedPostings, documentFrequencies, adjacency }
}

/** Async build variant preserves the same ordering while yielding between files. */
export async function buildIndexQueryDataAsync(
  files: Record<string, IndexedFile>,
  graph: IndexGraph,
  yieldToEventLoop: () => Promise<void>,
): Promise<IndexQueryData> {
  const postings = new Map<string, Set<string>>()
  for (const file of Object.values(files)) {
    await yieldToEventLoop()
    for (const token of collectFilePostingTokens(file)) {
      let paths = postings.get(token)
      if (!paths) {
        paths = new Set()
        postings.set(token, paths)
      }
      paths.add(file.path)
    }
  }
  const persistedPostings: Record<string, string[]> = Object.create(null)
  const documentFrequencies: Record<string, number> = Object.create(null)
  let tokenIndex = 0
  for (const token of Array.from(postings.keys()).sort()) {
    if (tokenIndex++ % 128 === 0) await yieldToEventLoop()
    const paths = Array.from(postings.get(token) ?? []).sort()
    persistedPostings[token] = paths
    documentFrequencies[token] = paths.length
  }
  const adjacency: Record<string, number[]> = {}
  for (let edgeIndex = 0; edgeIndex < graph.edges.length; edgeIndex++) {
    if (edgeIndex % 256 === 0) await yieldToEventLoop()
    const edge = graph.edges[edgeIndex]
    ;(adjacency[edge.from] ??= []).push(edgeIndex)
    if (edge.to !== edge.from) (adjacency[edge.to] ??= []).push(edgeIndex)
  }
  return { postings: persistedPostings, documentFrequencies, adjacency }
}

/** Maintain only affected lexical postings; remap adjacency for the edge view. */
export async function updateIndexQueryDataAsync(
  previous: MetadataIndex,
  files: Record<string, IndexedFile>,
  graph: IndexGraph,
  changedPaths: ReadonlySet<string>,
  yieldToEventLoop: () => Promise<void>,
): Promise<IndexQueryData> {
  if (!previous.queryData)
    return buildIndexQueryDataAsync(files, graph, yieldToEventLoop)
  const postings: Record<string, string[]> = Object.assign(
    Object.create(null),
    previous.queryData.postings,
  )
  const documentFrequencies: Record<string, number> = Object.assign(
    Object.create(null),
    previous.queryData.documentFrequencies,
  )
  for (const filePath of changedPaths) {
    await yieldToEventLoop()
    const before = previous.files[filePath]
    const after = files[filePath]
    const oldTokens = before
      ? collectFilePostingTokens(before)
      : new Set<string>()
    const newTokens = after
      ? collectFilePostingTokens(after)
      : new Set<string>()
    for (const token of new Set([...oldTokens, ...newTokens])) {
      if (oldTokens.has(token) === newTokens.has(token)) continue
      const members = new Set(postings[token] ?? [])
      if (newTokens.has(token)) members.add(filePath)
      else members.delete(filePath)
      if (members.size) {
        postings[token] = Array.from(members).sort()
        documentFrequencies[token] = members.size
      } else {
        delete postings[token]
        delete documentFrequencies[token]
      }
    }
  }
  // Numeric adjacency indexes address the flattened immutable edge view.
  // This remapping does not re-extract graph relationships or lexical facts.
  const adjacency: Record<string, number[]> = {}
  for (let edgeIndex = 0; edgeIndex < graph.edges.length; edgeIndex++) {
    if (edgeIndex % 256 === 0) await yieldToEventLoop()
    const edge = graph.edges[edgeIndex]!
    ;(adjacency[edge.from] ??= []).push(edgeIndex)
    if (edge.to !== edge.from) (adjacency[edge.to] ??= []).push(edgeIndex)
  }
  return { postings, documentFrequencies, adjacency }
}

/** Return the bounded union of posting lists that can satisfy query tokens. */
export function getPostingCandidates(
  index: MetadataIndex,
  queryTokens: string[],
  context?: PostingQueryContext,
  inScope?: (filePath: string) => boolean,
): Set<string> | null {
  const postings = index.queryData?.postings
  if (!postings || queryTokens.length === 0) return null

  // Scope is applied while the union is built so the cap counts only in-scope
  // paths: a sole scoped match can never be crowded out by out-of-scope paths.
  const candidates = new Set<string>()
  const addCandidate = (filePath: string): void => {
    if (!inScope || inScope(filePath)) candidates.add(filePath)
  }
  // Reuse only within a single query and only for the same postings object.
  // This avoids stale accelerators when callers modify an index in place.
  const scratch = context?.postings === postings ? context : undefined
  let vocabulary: string[] | undefined
  for (const rawToken of queryTokens) {
    const token = normalizePostingToken(rawToken)
    if (!token) continue
    const exact = postings[token]
    // Exact postings are always added, cap or not: the result must stay a
    // superset of the exact-match results.
    if (exact) for (const filePath of exact) addCandidate(filePath)
    if (
      exact &&
      token.length >= MIN_EXACT_TOKEN_LENGTH_TO_SKIP_SUBSTRING_SCAN
    ) {
      continue
    }
    // Once the union is generously large, stop expanding substrings; later
    // tokens' exact postings are still added above.
    if (candidates.size >= MAX_POSTING_CANDIDATE_PATHS) continue

    // Preserve the historical substring matching contract without scanning
    // every file: scan the compact posting vocabulary and union its lists.
    const cached = scratch?.expansions.get(token)
    const postingTokens =
      cached ??
      (scratch
        ? (scratch.tokens ??= Object.keys(postings))
        : (vocabulary ??= Object.keys(postings)))
    // A single-token scan is also used for document-frequency calculation.
    // Its matched token order can be replayed by the candidate pass. Stop
    // retaining unusually large expansions so scratch memory stays bounded.
    let expansion: string[] | undefined =
      !cached && scratch && queryTokens.length === 1 ? [] : undefined
    let capped = false
    for (const indexedToken of postingTokens) {
      if (
        indexedToken === token ||
        indexedToken.length > MAX_POSTING_TOKEN_LENGTH ||
        (!indexedToken.includes(token) &&
          !(indexedToken.length >= 4 && token.includes(indexedToken)))
      ) {
        continue
      }
      if (expansion) {
        if (expansion.length < 8192) expansion.push(indexedToken)
        else expansion = undefined
      }
      for (const filePath of postings[indexedToken]) addCandidate(filePath)
      if (candidates.size >= MAX_POSTING_CANDIDATE_PATHS) {
        capped = true
        break
      }
    }
    // A capped scan is a truncated replay; never cache it for a differently
    // scoped pass in the same query.
    if (expansion && !capped) scratch?.expansions.set(token, expansion)
  }
  return candidates
}

/**
 * Document frequency for one query token, or undefined when no safe value is
 * available. The substring-expansion fallback reuses getPostingCandidates,
 * whose union is capped at MAX_POSTING_CANDIDATE_PATHS: when the union hits
 * the cap its size is a truncated lower bound (badly skewed for frequent
 * tokens), so this returns undefined instead and callers fall back to their
 * own safe default (query.ts counts the token across the indexed corpus).
 */
export function getPostingDocumentFrequency(
  index: MetadataIndex,
  token: string,
  context?: PostingQueryContext,
): number | undefined {
  const normalized = normalizePostingToken(token)
  if (!normalized || !index.queryData) return undefined
  const exact = index.queryData.documentFrequencies[normalized]
  if (exact !== undefined) return exact
  const candidates = getPostingCandidates(index, [normalized], context)
  if (!candidates) return undefined
  // The union was truncated at the cap: its size is not a document frequency.
  if (candidates.size >= MAX_POSTING_CANDIDATE_PATHS) return undefined
  return candidates.size
}

export function collectFilePostingTokens(file: IndexedFile): Set<string> {
  const tokens = new Set<string>()
  const values = [
    file.path,
    ...file.symbols,
    ...file.headings,
    ...file.concepts,
    ...file.imports,
  ]
  for (const value of values) {
    for (const token of tokenizePostingValue(value)) tokens.add(token)
  }
  // B1 chunk-aware postings: chunk qualifiedName split (camel/snake/dot/slash
  // via tokenizePostingValue) + kind tokens. Bounded by the existing 160-char
  // token cap and the 100/file chunk cap in metadata-indexer.
  // documentFrequencies rebuild automatically via buildIndexQueryData.
  for (const chunk of file.chunks ?? []) {
    for (const token of tokenizePostingValue(chunk.qualifiedName)) {
      tokens.add(token)
    }
    for (const token of tokenizePostingValue(chunk.kind)) tokens.add(token)
  }
  return tokens
}

function tokenizePostingValue(value: string): string[] {
  const camelSeparated = value.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  const parts = camelSeparated
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .map(normalizePostingToken)
    .filter((token): token is string => Boolean(token))
  const compact = normalizePostingToken(value)
  return compact && !parts.includes(compact) ? [compact, ...parts] : parts
}

function normalizePostingToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, MAX_POSTING_TOKEN_LENGTH)
}
