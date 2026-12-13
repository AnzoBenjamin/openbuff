export interface CodeChunkSummary {
  chunkId: string
  qualifiedName: string
  kind: string
  startLine: number
  endLine: number
  hash: string
  stableChunkId?: string
  signature?: string
}

export interface IndexedFile {
  path: string // relative to project root
  mtime: number // ms epoch, for cache invalidation
  size: number // bytes
  hash: string // sha256 content hash, for robust cache invalidation
  ext: string // '.ts', '.md', etc.
  symbols: string[] // top exported/defined identifiers from code-map
  imports: string[] // import paths (regex extracted)
  headings: string[] // for .md/.mdx only
  concepts: string[] // normalized doc concepts/headings for graph search
  chunks?: CodeChunkSummary[]
  /** Bounded implementation text used only when semantic indexing is enabled. */
  contentSample?: string
  /** Asset references extracted from game-engine text files (Unity .meta/.prefab/.unity, Godot .tscn/.tres, Unreal .uproject, Bevy). Undefined for files with no asset refs. */
  assetRefs?: import('./asset-refs').AssetRef[]
  /** Metadata-only description for binary 3D assets. */
  asset?: {
    kind: '3d'
    format: string
    sizeBytes: number
    derivedMetadataPath?: string
  }
}

export type IndexNodeType = 'file' | 'symbol' | 'import' | 'heading' | 'concept'

export interface IndexNode {
  id: string
  type: IndexNodeType
  label: string
  path?: string
}

export type IndexEdgeType =
  | 'defines'
  | 'imports'
  | 'calls'
  | 'contains_heading'
  | 'mentions'
  | 'references'

/**
 * Provenance of a graph edge: tree-sitter extraction is conservative
 * ('heuristic'); SCIP ingestion (LI-03) merges 'precise' cross-references.
 * Absent means 'heuristic' so older persisted indexes round-trip unchanged.
 * Confidence is consumer metadata, never a ranking input.
 */
export type EdgeConfidence = 'heuristic' | 'precise'

export interface IndexEdge {
  from: string
  to: string
  type: IndexEdgeType
  weight: number
  /** Human-facing label, never a substitute for an opaque edge identity. */
  label?: string
  /** Stable digest of the full producer descriptor, when one is available. */
  identityDigest?: string
  confidence?: EdgeConfidence
  /** Producer-specific validity; retained independently of structural refresh. */
  producer?: {
    name: string
    version: string
    configFingerprint?: string
    sourceHashes: Record<string, string>
  }
}

export interface IndexGraph {
  nodes: Record<string, IndexNode>
  edges: IndexEdge[]
}

export interface IndexGraphDependencies {
  definitions: Record<string, string[]>
  callers: Record<string, string[]>
}

/**
 * Persisted query accelerators derived from {@link MetadataIndex.files} and
 * {@link MetadataIndex.graph}. They are rebuildable, so older cache files may
 * omit them and callers must retain a compatibility fallback.
 */
export interface IndexQueryData {
  /** Normalized lexical token -> matching relative file paths. */
  postings: Record<string, string[]>
  /** Normalized lexical token -> number of matching files. */
  documentFrequencies: Record<string, number>
  /** Graph node id -> indexes into `graph.edges`. */
  adjacency: Record<string, number[]>
}

export interface ParseDiagnostic {
  filePath: string
  stage: 'language' | 'read' | 'parse'
  message: string
}

export interface MetadataIndex {
  version: '2'
  projectRoot: string
  builtAt: number
  fileCount: number
  files: Record<string, IndexedFile>
  graph: IndexGraph
  queryData?: IndexQueryData
  /** Durable per-file tree-sitter summaries used by incremental rebuilds. */
  parseData?: Record<string, import('@codebuff/code-map').ParsedFileTokens>
  /** Grammar, query, and extraction identity for each cached parse. */
  parseFingerprints?: Record<string, string>
  /** Structural graph facts grouped by their source file for delta maintenance. */
  graphData?: Record<string, IndexGraph>
  graphConfigFingerprint?: string
  sourceConfigFingerprint?: string
  graphDependencies?: IndexGraphDependencies
  /** Discovery validity never grants mutation authority. */
  freshness?: 'verified' | 'unverified' | 'dirty'
  unverifiedPaths?: string[]
  generationId?: string
  repositoryId?: string
  worktreeId?: string
  indexedJournalCursor?: number
  /**
   * When a content-verifying full reconciliation last completed. Independent
   * of builtAt, which every precise refresh advances; legacy snapshots fall
   * back to builtAt.
   */
  lastFullReconciliationAt?: number
  /** Observable work, kept separate from query ranking and authority. */
  updateStats?: {
    hashedFiles: number
    parsedFiles: number
    graphFilesUpdated: number
    graphEdgesUpdated?: number
    postingsUpdated?: number
    changedFiles: string[]
    deletedFiles: string[]
    persistenceWrites?: number
  }
  parseDiagnostics?: ParseDiagnostic[]
  /**
   * P8.1: set by updateMetadataIndex when the tree-sitter parse degraded for
   * this refresh. The returned snapshot is the prior one (builtAt and
   * workspaceRevision untouched) and IndexManager re-queues the dropped
   * mutation delta once so the next refresh reapplies it.
   */
  parserDegraded?: boolean
  coverage?: IndexCoverage
  /** Workspace journal revision incorporated by the latest precise refresh. */
  workspaceRevision?: string | number
}

export interface IndexSnapshotIdentity {
  schemaVersion: 1
  snapshotId: string
  /**
   * Source snapshotId plus the graph/config layers served with it. Distinct
   * from `snapshotId` (content only): a graph-only adoption (SCIP/precise
   * edges) changes this id while the content id stays put, so a caller that
   * captured an older generation is refused instead of overwriting it.
   */
  retrievalGenerationId?: string
  indexVersion: MetadataIndex['version']
  builtAt: number
  workspaceRevision?: string | number
  freshness?: MetadataIndex['freshness']
  generationId?: string
  repositoryId?: string
  worktreeId?: string
  indexedJournalCursor?: number
}

export interface WatchCoverage {
  active: boolean
  complete: boolean
  watchedDirectories: number
  uncoveredRoots: string[]
}

export interface IndexCoverage {
  truncated: boolean
  maxFiles: number
  skippedFiles: number
  skippedPrefixes: string[]
  /** Tree-sitter coverage is distinct from filesystem-walker coverage. */
  parser?: import('@codebuff/code-map').ParseCoverage
  /** Live filesystem watcher coverage and explicit uncovered directory gaps. */
  watch?: WatchCoverage
}

export type IndexBuildErrorCode =
  | 'recovery-required'
  | 'ownership-mismatch'
  | 'corrupt'
  | 'storage-unavailable'
  | 'transient'

export interface IndexBuildError {
  stage: 'load' | 'walk' | 'parse' | 'persist' | 'semantic' | 'unknown'
  code?: IndexBuildErrorCode
  message: string
  timestamp: number
  retryable: boolean
  nextRetryAt?: number
  retryAttempt?: number
  parked?: boolean
  cachePath?: string
}

export type IndexStatusState =
  | 'disabled'
  | 'building'
  | 'ready'
  | 'stale'
  | 'degraded'
  | 'failed'
  | 'empty'

export type IndexAvailability =
  | 'available'
  | 'building'
  | 'unavailable'
  | 'disabled'

export type IndexActivity = 'idle' | 'pending' | 'reconciling'

export interface IndexStatus {
  state: IndexStatusState
  /** Independent availability: readable snapshot vs building/unavailable/disabled. */
  availability?: IndexAvailability
  /** Independent background activity: idle, pending queued deltas, or reconciling. */
  activity?: IndexActivity
  ready: boolean
  stale: boolean
  refreshing: boolean
  freshness?: MetadataIndex['freshness']
  unverifiedPaths?: string[]
  pendingCount?: number
  oldestDirtyAgeMs?: number
  lastReconciledAt?: number
  backend?: string
  suggestedAction?: string
  semantic: 'disabled' | 'building' | 'ready' | 'unavailable' | 'failed'
  totalIndexed: number
  indexAge: number
  diagnostics: ParseDiagnostic[]
  coverage?: IndexCoverage
  lastBuildError?: IndexBuildError
  /**
   * Files whose embedding came back empty/invalid in the last successful
   * semantic build and were dropped from the vector set (0/absent = full
   * semantic recall for the indexed set).
   */
  semanticSkippedFiles?: number
  message: string
}

/**
 * A path-aware mutation hint. `complete: true` means the listed paths are the
 * full mutation delta, allowing an incremental refresh to avoid re-hashing
 * unrelated files. Age-based safety sweeps still perform a full integrity
 * scan so missed external changes eventually converge.
 */
export interface IndexMutationDelta {
  changedPaths?: string[]
  deletedPaths?: string[]
  complete?: boolean
  revision?: string | number
  /** Force source attestation after process downtime or a watcher coverage gap. */
  verifyContent?: boolean
  coverageGap?: boolean
}

export type QueryIndexMode =
  | 'search'
  | 'neighbors'
  | 'path'
  | 'explain'
  | 'commands'
  | 'references'

/**
 * Per-token lexical scoring weights applied during `scoreFile`. Every weight
 * defaults to the historical hardcoded constant so omitting `weights` keeps
 * ranking identical. Exposed in `openbuff.json` so users can tune relevance for
 * their corpus (e.g. down-weight symbols in generated code, up-weight
 * headings in docs-heavy repos).
 */
export interface LexicalWeights {
  /** Match inside the file name (basename). Historical default: 5. */
  fileName?: number
  /** Match anywhere else in the path. Historical default: 2. */
  path?: number
  /** Match against defined/exported symbols. Historical default: 3. */
  symbol?: number
  /** Match against markdown headings. Historical default: 2.5. */
  heading?: number
  /** Match against doc/config concepts. Historical default: 1.5. */
  concept?: number
  /** Match against import specifiers. Historical default: 1. */
  import?: number
  /** Match against code chunk qualifiedName/kind. Default: 1 (tunable via openbuff.json; measured to hold corpus MRR >= 0.9). */
  chunk?: number
}
/**
 * Graph edge weights applied when `buildGraph` materialises edges into the
 * index. Defaults match the historical hardcoded constants; customising lets a
 * repo emphasise call relationships over import relationships, etc. Note these
 * are baked into the persisted index at build time, so changing them triggers
 * a graph rebuild (the file-level token data is reused).
 */
export interface GraphWeights {
  /** File defines a symbol. Historical default: 1. */
  defines?: number
  /** File imports a module. Historical default: 0.7. */
  imports?: number
  /** File references a resolved file (import → file edge). Historical default: 0.9. */
  references?: number
  /** File contains a heading (docs). Historical default: 0.8. */
  containsHeading?: number
  /** File mentions a concept. Historical default: 0.6. */
  mentions?: number
  /** File calls a symbol defined elsewhere (caller → callee). Historical default: 1.1. */
  calls?: number
}

/**
 * Blend weight for semantic hits folded into lexical results. `1` means a
 * full-magnitude semantic hit contributes as much as the top lexical hit.
 * Lower to de-emphasise semantic ranking, raise to amplify it. Historical
 * default: 1 (no `weight` arg passed to `blendSemanticScores`).
 */
export type SemanticBlendWeight = number

/**
 * Configurable blending weights for the indexer. All optional; every field
 * falls back to its historical hardcoded default so the feature is fully
 * backwards compatible. Surfaced via `indexing.weights` in `openbuff.json`.
 */
export interface IndexingWeights {
  lexical?: LexicalWeights
  graph?: GraphWeights
  /** Semantic blend weight (see {@link SemanticBlendWeight}). */
  semanticBlend?: SemanticBlendWeight
}

export interface RelatedFile {
  path: string
  score: number
  reason: string
  via?: string
}

/**
 * Tuning knobs for personalized PageRank over the code graph (P3-T9). All
 * optional with deterministic defaults; surfaced as an additive, bounded
 * ranking signal so existing query_index behavior is unchanged by default.
 */
export interface PageRankOptions {
  /** Damping factor (probability of following a link). Default: 0.85. */
  damping?: number
  /** Power-iteration cap. Default: 50. */
  maxIterations?: number
  /** L1 convergence epsilon. Default: 1e-6. */
  epsilon?: number
}

/** Stable chunk identity entry stored in the derived chunks.json sidecar. */
export interface ChunkSidecarEntry {
  file: string
  startLine: number
  endLine: number
  qualifiedName: string
  kind: string
  contentHash: string
}

/**
 * Derived, deterministic chunk sidecar persisted as chunks.json alongside
 * metadata.json. Rebuildable from MetadataIndex.files; older caches may omit
 * it and callers must fall back to chunkId/inline chunks. Header carries the
 * canonical snapshotId plus revision so SNAPSHOT-OLD can be detected without
 * parsing the full metadata.json.
 */
export interface ChunkSidecar {
  version: 1
  snapshotId: string
  workspaceRevision?: string | number
  builtAt: number
  projectRoot: string
  chunks: Record<string, ChunkSidecarEntry>
}

/** Per-file top chunk hits (capped 5/file in query.ts). No separate chunkHash map is exposed — file-level indexedHash stays the file hash; chunk hashes ride along on each hit. */
export interface QueryChunkHit {
  chunkId: string
  /** Stable identity surviving re-chunks/reorders; optional so old caches without it still rank (fallback to chunkId). */
  stableChunkId?: string
  qualifiedName: string
  kind: string
  startLine: number
  endLine: number
  hash: string
  score: number
}

export interface QueryExplainProvenance {
  range: { startLine: number; endLine: number }
  match: QueryIndexResult['matchedOn']
  producer: string[]
  rawScore: number
  fusedScore: number
  linearScore?: number
  fusionMode: string
  eligibility: 'admitted' | 'filtered'
  omissions: {
    channels: string[]
    filteredCandidates: number
  }
}

export interface QueryIndexResult {
  path: string
  /** Content hash captured by this immutable index snapshot. */
  indexedHash?: string
  score: number
  matchedOn: Array<
    | 'symbol'
    | 'path'
    | 'heading'
    | 'import'
    | 'graph'
    | 'concept'
    | 'semantic'
    | 'command'
    | 'chunk'
  >
  symbols?: string[]
  headings?: string[]
  matchedSnippets?: string[]
  chunks?: QueryChunkHit[]
  relatedFiles?: RelatedFile[]
  explanation?: string
  provenance?: QueryExplainProvenance
}

export interface IndexingConfig {
  enabled?: boolean
  cacheDir?: string
  exclude?: string[]
  maxFiles?: number
  backend?: 'auto' | 'embedded' | 'rust-sqlite'
  watchBudget?: {
    maxWatches?: number
    coalesceWindowMs?: number
  }
  reranker?: {
    enabled?: boolean
    weightsPath?: string
  }
  semantic?: {
    enabled?: boolean
    model?: string
  }
  /**
   * Lexical/graph/semantic blending weights. All optional with historical
   * defaults; see {@link IndexingWeights}. P1-3 rescoped feature.
   */
  weights?: IndexingWeights
}
