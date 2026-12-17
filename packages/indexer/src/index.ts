export type {
  IndexedFile,
  IndexingConfig,
  MetadataIndex,
  QueryExplainProvenance,
  QueryIndexResult,
  EdgeConfidence,
  IndexNodeType,
  IndexNode,
  IndexEdgeType,
  IndexEdge,
  IndexGraph,
  IndexGraphDependencies,
  IndexQueryData,
  WatchCoverage,
  IndexCoverage,
  IndexAvailability,
  IndexActivity,
  IndexStatus,
  IndexBuildError,
  IndexBuildErrorCode,
  IndexMutationDelta,
  IndexSnapshotIdentity,
  PageRankOptions,
  QueryIndexMode,
  RelatedFile,
} from './types'
export * from './storage-port'
export {
  closeIndexStorage,
  getIndexStorageIdentity,
  loadIndexGeneration,
  loadIndexMutationJournal,
  openIndexStorage,
  recordIndexMutation,
  saveIndexGeneration,
} from './durable-index-store'
export type {
  IndexGenerationManifest,
  IndexMutationJournalEntry,
  PublishIndexGenerationOptions,
} from './durable-index-store'
export {
  createEmbeddedIndexStorage,
  DirectoryIndexStorage,
} from './embedded-storage'
export {
  collectIndexGarbage,
  pinIndexGeneration,
  releaseIndexGenerationPin,
} from './index-retention'
export type { IndexRetentionReport } from './index-retention'
export { createSourceIndex } from './source-index'
export type {
  OwnedSourceIndex,
  SourceAnswer,
  SourceIndexController,
  SourceIndexOptions,
  SourceIndexReader,
  SourceQuery,
} from './source-index'
export { IndexManager } from './index-manager'
export { buildMetadataIndex, updateMetadataIndex } from './metadata-indexer'
export {
  loadIndex,
  saveIndex,
  loadSemanticVectors,
  saveSemanticVectors,
  isIndexStale,
  isIndexReady,
  LOCK_RECEIPT_TTL_MS,
  diagnoseIndexLock,
  recoverIndexLock,
} from './index-store'
export type {
  IndexLockDiagnosis,
  IndexLockRecoveryResult,
  IndexLockRecoveryOptions,
} from './index-store'
export { queryIndex, evaluateQueryIndexQuality } from './query'
export {
  buildIndexQueryData,
  collectFilePostingTokens,
  getPostingCandidates,
  getPostingDocumentFrequency,
} from './query-data'
export {
  buildRepoMap,
  compareRetrievalStrategies,
  formatRetrievalComparisonReport,
  queryRepoMap,
  rankedRepoMap,
} from './repo-map'
export type {
  RankedRepoMapEntry,
  RepoMapEntry,
  RepoMapOptions,
  RepoMapResult,
  RetrievalComparisonCase,
  RetrievalComparisonReport,
  RetrievalStrategyMetrics,
} from './repo-map'
export { getPageRankAdjacency, personalizedPageRank } from './pagerank'
export type { PageRankEdge, PersonalizedPageRankParams } from './pagerank'
export { walkProject, isGeneratedOperationalArtifact } from './file-walker'
export type { WalkedFile } from './file-walker'
export { extractAssetRefs, extractGodotScriptRefs } from './asset-refs'
export type { AssetRef } from './asset-refs'
export type {
  QueryOptions,
  QueryQualityCase,
  QueryQualityReport,
} from './query'
export {
  isSemanticIndexingAvailable,
  cosineSimilarity,
  buildFileVectors,
  semanticSearch,
  blendSemanticScores,
  fileEmbeddingText,
  fileEmbeddingHash,
  getSemanticConfigFingerprint,
} from './semantic'
export type { EmbedFn, FileVector, SemanticHit } from './semantic'
export { evaluateRetrievalQuality } from './retrieval-quality'
export type {
  RetrievalQualityCase,
  RetrievalQualityCorpus,
  RetrievalQualityDocument,
  RetrievalQualityEvaluationOptions,
  RetrievalQualityMetrics,
} from './retrieval-quality'
export {
  mergeScipEdgesIntoIndex,
  mergeScipIntoIndex,
  parseScipJson,
  scipPreciseEdges,
  SCIP_MAX_MERGED_EDGES,
  SCIP_MAX_OCCURRENCES_PER_DOCUMENT,
  ScipIngestError,
} from './scip-ingest'
export type {
  ScipDocument,
  ScipIndex,
  ScipIngestErrorCode,
  ScipOccurrence,
} from './scip-ingest'
export {
  MAX_SCIP_INDEXERS_PER_CALL,
  SCIP_INDEXER_COMMANDS,
  detectAvailableScipIndexers,
  runScipIngest,
  ALL_CODE_MAP_LANGUAGES,
  DEFAULT_PRODUCER_DESCRIPTORS,
  ProducerRegistry,
} from './scip-runner'
export type {
  AsyncScipRunner,
  ScipIndexerCommand,
  ScipIndexerRunResult,
  ScipIndexerStatus,
  ScipIngestRunOptions,
  ScipIngestRunResult,
  ScipRunner,
  ScipRunnerInvocation,
  ScipRunnerResult,
  PreciseBatchSubmission,
  ProducerDescriptor,
  ProducerRegistryOptions,
  ProjectProducerCapability,
  SupportedCodeMapLanguage,
} from './scip-runner'
export { createLiveProducerController } from './live-producers'
export type {
  LiveProducerBasis,
  LiveProducerController,
  LiveProducerHost,
  LiveProducerReport,
} from './live-producers'
export {
  DEFAULT_LSP_SERVER_ARGS,
  collectLspRelationships,
  runLspWorker,
} from './lsp-worker'
export type {
  LspRelationshipPort,
  LspWorkerRequest,
  LspWorkerResult,
} from './lsp-worker'
export {
  closeRepositoryIntelligenceV2Sessions,
  computeWindowsIntelligencePipeName,
  openRepositoryServiceStorage,
  openRepositoryIntelligenceV2Client,
  queryRepositoryIntelligenceV2,
  resolveNativeIntelligenceExecutable,
  RepositoryServiceError,
} from './repository-service-client'
export type {
  NativeV2QueryAdapterResult,
  RepositoryIntelligenceV2Client,
  RepositoryV2EditorDraft,
  RepositoryV2MutationChange,
  RepositoryV2QueryRequest,
} from './repository-service-client'
export {
  LINEAR_RANKER_FEATURE_ORDER,
  LINEAR_RERANK_TOP_K,
  RRF_K,
  computeLinearRankerChecksum,
  rollbackToFixedWeights,
  scoreLinearFeatures,
  validateLinearRankerWeights,
} from './ranker-model'
export type { LinearRankerWeights } from './ranker-model'
// N09: tag-query availability, re-exported so the CLI `/index status` and the
// release smoke probe can report a degraded (symbol-less) index without a
// direct code-map dependency.
export { getFileTokenScores, getTagQueryStatus } from '@codebuff/code-map'
export type { TagQueryStatus } from '@codebuff/code-map'
