import { createOwnedTmuxPlaybackTool } from './tools/tmux-playback'

import type { CustomToolDefinition } from './custom-tool'
import type { TmuxPlaybackApproval } from './tools/tmux-playback'

/** Local host composition only. Does not register a provider/model tool or
 * supply an approval; the caller must explicitly decide on each launch. */
export function createLocalTmuxPlaybackTool(
  options: Readonly<{
    executable: string
    approve(
      launch: TmuxPlaybackApproval,
      signal: AbortSignal,
    ): boolean | Promise<boolean>
  }>,
): CustomToolDefinition {
  return createOwnedTmuxPlaybackTool(options)
}

export type * from '@codebuff/common/types/json'
export type * from '@codebuff/common/types/messages/codebuff-message'
export type * from '@codebuff/common/types/messages/data-content'
export type * from '@codebuff/common/types/print-mode'
export type {
  ContextPlannerMode,
  ContextPlanReceipt,
} from '@codebuff/common/types/context-planner'
export type * from '@codebuff/common/types/run-outcome'
export type {
  TextPart,
  ImagePart,
} from '@codebuff/common/types/messages/content-part'
// `collectWorkspaceMoves` is published beside `run` so hosts that reconcile
// persisted task-memory evidence OUTSIDE a run (the CLI `/memory` command)
// can read the same journal-recorded moves hydration uses; without them,
// moved-file evidence reconciles stale and prune deletes it.
export { captureRunDeadline, collectWorkspaceMoves, run } from './run'
/** @internal Explicit local host composition; never a model or terminal grant. */
export { createStagedDependencyRunner } from './services/staged-dependency-runner'
export type {
  ScopedAuditRequest,
  ScopedAuditResult,
} from './services/scoped-audit'
export { openLocalWorkspaceJobs } from './services/workspace-jobs'
export {
  openWorktreeJobDirectory,
  worktreeScope,
} from './services/worktree-job-directory'
export {
  connectWorktreeJobsViewer,
  connectWorktreeJobsOwner,
} from './services/worktree-jobs-relay'
export { publishWorkspaceJobs } from './services/worktree-jobs-publisher'
export { ensureWorkspaceService } from './services/ensure-workspace-service'
export {
  openWorkspaceWorkerAuthority,
  captureWorkspaceWorkerWorktree,
  workspaceWorkerWorktreeMatches,
  exactWorkspaceWorkerWorktree,
} from './services/workspace-worker-authority'
export { createWorkspaceWorkerHost } from './services/workspace-worker-host'
export { readWorkspaceWorkerObservation } from './services/workspace-worker-observation'
export {
  readWorkspaceWorkerAllocations,
  readWorkspaceWorkerAllocationReceipt,
} from './services/workspace-worker-allocation-observation'
export type { WorkspaceWorkerAllocationIntent } from './services/workspace-worker-allocation-observation'
export type {
  WorkspaceWorkerObservation,
  WorkspaceWorkerReadScope,
} from './services/workspace-worker-observation'
export type { WorkspaceWorkerProgressEvent } from './services/workspace-worker-progress'
export type {
  WorkspaceWorkerLeadDispatchPort,
  WorkspaceWorkerLeadSource,
} from './services/workspace-worker-run-policy'
/** @internal Local interactive operator host only; never part of model or relay dispatch. */
export { openWorktreeAllocationAuthority } from './services/worktree-allocation-authority'
export type {
  WorkspaceWorkerHost,
  WorkspaceWorkerHostOptions,
  WorkspaceWorkerView,
  WorkspaceWorkerEditReview,
  WorkspaceWorkerDelegation,
  WorkspaceWorkerWait,
} from './services/workspace-worker-host'
export type {
  WorkspaceWorkerAuthority,
  WorkspaceWorkerApproval,
  WorkspaceWorkerTerminal,
  WorkspaceWorkerGrant,
  WorkspaceWorkerRequest,
  WorkspaceWorkerReservation,
  WorkspaceWorkerReserveResult,
  WorkspaceWorkerLaunchResult,
  WorkspaceWorkerWorktree,
} from './services/workspace-worker-authority'
export type {
  ApprovedWorkspaceService,
  WorkspaceServiceLease,
  EnsureWorkspaceServiceResult,
} from './services/ensure-workspace-service'
export type { WorktreeJobsOwnerIdentity } from './services/worktree-jobs-publisher'
export type {
  WorktreeJobsEndpoint,
  WorktreeJobsViewer,
  WorktreeJobsPublisherPort,
} from './services/worktree-jobs-relay'
export type {
  LocalWorkspaceJobs,
  WorkspaceJobsSnapshot,
  WorkspaceJobSummary,
  WorkspaceJobStop,
} from './services/workspace-jobs'
export type * from '@codebuff/common/types/served-jobs'
export type * from '@codebuff/common/types/worktree-services'
export type { WorkspaceJobsAuthority } from './serve/workspace-jobs'
export {
  createRunSteering,
  readDetachedWorkers,
  watchRunSteering,
} from './run-steering'
export type {
  DetachedWorkerActivity,
  RunSteering,
  RunSteeringReceipt,
} from './run-steering'
export {
  CoordinationHost,
  readLegacyLocalInbox,
} from './services/coordination-session'
export {
  connectCoordinationRelay,
  deriveCoordinationRelayDigest,
  installCoordinationMailboxes,
  serveCoordinationRelay,
} from './services/coordination-relay'
export type { RelayCoordinationSession } from './services/coordination-relay'
export type {
  CoordinationMailboxTransfer,
  CoordinationPort,
  CoordinationSession,
} from './services/coordination-session'
export type * from '@codebuff/common/types/agent-coordination'
export type { WorkspaceAgentJobsAccess } from './services/agent-workspace-jobs'
export type * from '@codebuff/common/types/coordination-tasks'
export type * from '@codebuff/common/types/managed-workspace-workers'
export type { CoordinationTaskCustody } from './services/run-assigned-coordination-task'
export type * from '@codebuff/common/types/served-activity'
export {
  createDirectHostExecution,
  createHostExecutionServices,
} from './host-execution'
export type {
  ExecutionScope,
  HostExecutionOptions,
  RunHostServices,
} from './host-execution'
export { createConfiguredDirectHostExecution } from './services/direct-host-execution'
export {
  NativeRepositoryWriter,
  withNativeRepositoryAction,
} from './services/native-repository-writer'
export {
  createEditorLanguageService,
  createVersionedEditorLanguageAdapter,
} from './services/editor-language'
export type {
  EditorLanguageService,
  EditorLanguageServiceOptions,
  EditorLanguageRequest,
  EditorLanguageReply,
  EditorLanguageMultiplexer,
} from './services/editor-language'
export type {
  TerminalTimeoutPolicy,
  TerminalTimeoutResolution,
} from './services/terminal-timeout-policy'
export type {
  ConfiguredDirectHostExecution,
  ConfiguredDirectHostExecutionOptions,
  ConfiguredDirectHostExecutionResult,
} from './services/direct-host-execution'
export {
  verifyNativeInstallation,
  calibrateNativeClock,
} from './services/native-exec'
export type {
  NativeArtifactIdentity,
  NativeToolIdentity,
  NativeClockMapping,
  NativeCalibrationSetup,
  VerifiedNativeInstallation,
} from './services/native-exec'
export type { NativeHostExecution } from './services/native-host-execution'
export {
  captureAmbientHostInputs,
  getCapturedProviderConfig,
  loadHostConfigSnapshot,
  nodeConfigReadFs,
} from './host-config'
export type {
  CapturedCredentialPort,
  DeepReadonly,
  HostConfigurationInputs,
  HostConfigSnapshot,
  ProviderHostContext,
  SnapshotResult,
} from './host-config'
export { captureRootDeadline } from '@codebuff/common/util/execution-context'
export type * from '@codebuff/common/types/contracts/execution-context'
export type { CodebuffSpawn } from '@codebuff/common/types/spawn'
export type { JobOwner } from '@codebuff/common/util/job-registry'
export type { HostReadPolicy } from '@codebuff/common/util/project-path-containment'
export { getFilesStructured } from './tools/read-files'
export { changeFile, changeFiles } from './tools/change-file'
// The `changeFiles` `intentLog` parameter above is typed with
// TransactionIntentLog, so the type closure and its factory/recovery helpers
// are published beside it: external consumers must be able to name the
// parameter type (and construct/recover a log) without reaching into
// unpublished internals.
export {
  createTransactionIntentLog,
  createTransactionIntentLogForWorkspace,
  recoverAndRevertInterruptedTransactions,
  revertPathToPreImage,
  transactionIntentLogFileName,
} from './tools/transaction-intent-log'
export type {
  BeginTransactionParams,
  IntentOutcome,
  RecoveredInterruptedTransaction,
  RecoveryOutcome,
  RevertTransactionOutcome,
  TransactionCurrentState,
  TransactionIntentEntry,
  TransactionIntentLog,
} from './tools/transaction-intent-log'
export { replaceRange } from './tools/replace-range'
export { readImages } from './tools/read-image'
export { edit3dAsset, inspect3dAsset, render3dPreview } from './tools/3d-assets'
export { createNodeFileSystem } from './tools/node-filesystem'
export type { NodeFileSystemOptions } from './tools/node-filesystem'
export {
  diagnosticParsers,
  parseLanguageDiagnostics,
  structuredDiagnosticParsers,
} from './tools/language-diagnostics'
export type {
  DiagnosticParser,
  DiagnosticParserInput,
  LanguageDiagnostic,
  LanguageDiagnosticPosition,
  LanguageDiagnosticRange,
  LanguageDiagnosticRelatedInfo,
  LanguageDiagnosticSeverity,
  LanguageDiagnosticTextEdit,
  LanguageDiagnosticTextEditApplicability,
} from './tools/language-diagnostics'
export {
  FilesystemAuthority,
  allowAllFilesystemPolicy,
  composeFilesystemPolicies,
  detectFilesystemCapabilities,
  expectedStateMatches,
  hashFileContent,
} from './tools/filesystem-authority'
// Capability detection for the optional `streamDirectory` capability. Kept with
// the shared bounded directory read that consumes the capability so the
// published predicate and the listing behaviour cannot diverge; presence of
// the member alone is not sufficient, since the `readdirView` pairing is part
// of the contract.
//
// `MAX_LIST_DIRECTORY_ENTRIES` is published alongside it because the bounded
// listing no longer reports the observed entry count: it is the supported way
// for consumers to obtain the cap instead of parsing it out of the
// `list_directory` error message.
export { MAX_LIST_DIRECTORY_ENTRIES } from './tools/list-directory'
export { supportsStreamDirectory } from './tools/bounded-readdir'
export type { FileFilter, FileFilterResult } from './tools/read-files'
export type {
  FilesystemError,
  ReadFilesItemV1,
  ReadFilesResultV1,
} from '@codebuff/common/tools/results/filesystem'
export type {
  OpenbuffClientOptions,
  CodebuffClientOptions,
  RunOptions,
  MessageContent,
  TextContent,
  ImageContent,
  FilesystemMutationEvent,
} from './run'
export { buildUserMessageContent } from '@codebuff/agent-runtime/util/messages'
// Agent type exports
export type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
export type { SubagentSupervision } from '@codebuff/common/types/process-supervision'
export type { BackgroundSettlementPersistence } from '@codebuff/common/types/background-settlement'
export type { ToolName } from '@codebuff/common/tools/constants'
export {
  codebuffFsToNodePromises,
  inspectPersistedTaskMemoryV1,
  loadPersistedTaskMemory,
  pruneStaleTaskMemoryEvidence,
  reconcileTaskMemoryEvidence,
  saveMergedTaskMemory,
} from './services/task-memory-store'
export type {
  TaskMemoryPruneOutcome,
  TaskMemoryStoreFs,
  TaskMemoryV1Inspection,
  WorkspaceMoveRecord,
} from './services/task-memory-store'
// The persisted-record type closure the task-memory API above is typed with.
// Published so external consumers can name the parameter/return types of
// loadPersistedTaskMemory, reconcileTaskMemoryEvidence, and
// saveMergedTaskMemory instead of reaching into @codebuff/common internals.
export type {
  TaskMemoryDraftV1,
  TaskMemoryEvidenceV1,
  TaskMemoryV1,
} from '@codebuff/common/types/task-memory'

// Additive Memory V2 contracts. V1 remains exported above for compatibility.
export * from '@codebuff/common/types/memory-v2'
export * from '@codebuff/common/types/memory-six-layer'
export {
  classifyMemoryArtifactPath,
  isMemoryArtifactPersistenceAllowed,
  normalizeMemoryArtifactPath,
} from '@codebuff/common/util/memory-artifact-policy'
export type {
  MemoryArtifactPathKind,
  MemoryArtifactPolicyDecision,
  MemoryGeneratedArtifactProvenance,
  MemoryGeneratedDisposition,
} from '@codebuff/common/util/memory-artifact-policy'
export type * from './services/memory-v2/types'
export { MemoryV2Coordinator } from './services/memory-v2/coordinator'
export {
  auditTaskMemoryV1Migration,
  getV1MigrationIdentity,
  importTaskMemoryV1,
} from './services/memory-v2/v1-migration'
export type {
  V1MigrationAuditOutcome,
  V1MigrationAuditReader,
  V1MigrationOutcome,
  V1MigrationSourceItemCounts,
  V1MigrationWarningCode,
} from './services/memory-v2/v1-migration'
export { MemoryV2OperatorService } from './services/memory-v2/operator-service'
export {
  createMemoryEventDraft,
  deriveMemoryEventId,
  deriveMemorySessionId,
  deriveObservationId,
  deriveQueryId,
  deriveTaskId,
} from './services/memory-v2/event-factory'

export type {
  ClientToolCall,
  ClientToolName,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'
export * from './client'
export {
  openReplayableReadJournal,
  type ReplayableReadJournal,
  type ReplayableReadsOptions,
} from './services/replayable-reads'
export { runReplayableProgram } from './services/replayable-program'
export {
  handleSupervisedReplayWorker,
  runSupervisedReplayableProgram,
  type SupervisedProgramOptions,
  type SupervisedProgramResult,
  type SupervisedReplayBoundary,
} from './services/supervised-replay-worker'
export type {
  ReplayProgram,
  ReplayProgramModel,
  ReplayProgramOperation,
  ReplayProgramOutput,
  ReplayProgramPart,
  ReplayProgramRequest,
  ReplayProgramResult,
} from './services/immutable-replay-program'
// P1-T3 backend seam + ACP-remote backend.
export type { ClientBackend } from './client/backend'
export { InProcessBackend, resolveClientBackend } from './client/backend'
export {
  AcpRemoteBackend,
  acpSessionUpdateToPrintModeEvents,
} from './client/acp-client'
export { createServeBridge } from './serve/bridge'
export type { ServeBridgeClient, ServeBridgeOptions } from './serve/bridge'
export { sanitizeOutbound } from './serve/outbound-filter'
// Published so hosts (the CLI serve command) can build a credential-only
// `credentialEnv` for runServe: the well-known holdback keys plus every
// `apiKeyEnv` name the provider configuration declares.
export {
  getConfiguredCredentialEnvKeys,
  CREDENTIAL_ENV_KEYS as WELL_KNOWN_CREDENTIAL_ENV_KEYS,
} from './serve/outbound'
export { serveAcpOverSocket } from './serve/socket-listener'
export type { ServeAcpOverSocketOptions } from './serve/socket-listener'
export { runServe } from './serve/serve'
export type { RunServeOptions } from './serve/serve'
export { openServedConversationStore } from './serve/conversation-store'
export type { ServedConversationStore } from './serve/conversation-store'
// P2-T7: local dashboard over run journals, receipts, and gate timelines —
// a localhost+token HTTP server (127.0.0.1 ONLY, constant-time bearer/query
// token auth) plus a static HTML export that inlines the data (never the
// token). The provider is injectable; createDashProviderFromJournal adapts
// a P2-T2 JournalReader (plus optional receipt/gate seams).
export {
  startDashServer,
  generateDashToken,
  renderDashHtml,
  DASH_MAX_EVENTS,
} from './dash/server'
export type {
  DashDataProvider,
  DashRunEvent,
  DashRunSummary,
  DashServerHandle,
  DashSnapshot,
  StartDashServerParams,
} from './dash/server'
export {
  createDashProviderFromJournal,
  summarizePayload,
} from './dash/provider'
export type { CreateDashProviderFromJournalParams } from './dash/provider'
export { exportDashStatic } from './dash/export'
export type {
  ExportDashStaticParams,
  ExportDashStaticResult,
} from './dash/export'
export { createSourceIndex } from '@codebuff/indexer/source-index'
export type {
  OwnedSourceIndex,
  SourceAnswer,
  SourceIndexController,
  SourceIndexOptions,
  SourceIndexReader,
  SourceQuery,
} from '@codebuff/indexer/source-index'
export { createMcpServer, runMcp } from './mcp/server'
export type {
  CreateMcpServerOptions,
  McpIndexManager,
  McpServerClient,
  McpSessionData,
  RunMcpOptions,
} from './mcp/server'
export { AcpSessionData } from './services/acp/session-data'
export type { AcpSessionDataOptions } from './services/acp/session-data'
export * from './custom-tool'
export * from './native/ripgrep'
export * from './run-state'
export { ToolHelpers } from './tools'
export * from './constants'
export * from './provider-config'
export * from './provider-config-editor'
export {
  USD_MICROS_PER_CENT,
  centsToUsdMicros,
  capCentsToUsdMicros,
  usdMicrosToCents,
  computeStrictReservationUsdMicros,
  createRequestAdmissionStore,
  requestAdmissionRecordPath,
  spendingPolicySchema,
} from './services/request-admission-store'
export type {
  RequestAdmissionStore,
  RequestAdmissionSnapshot,
  RequestAdmissionReference,
  SpendingPolicy,
} from '@codebuff/common/types/request-admission'
export {
  MODELS_DEV_CATALOG_PROVENANCE,
  MODELS_DEV_UPSTREAM_LICENSE_NOTICE,
} from './model-capability-catalog'
export type { ModelsDevCatalogProvenance } from './model-capability-catalog'
export * from './project-trust'
export * from './model-discovery'
export { probeProviderRoute } from './provider-probe'
export type { ProviderProbeResult } from './provider-probe'
export { getUserInfoFromApiKey } from './impl/database'
export * from './credentials'
export {
  saveProviderCredential,
  removeProviderCredential,
} from './provider-credential-store'
export type { ProviderCredentialBinding } from './provider-credential-store'
export { loadLocalAgents } from './agents/load-agents'
export { buildTrustedBundle } from './agents/trusted-bundle-builder'
export type { TrustedBundleBuild } from './agents/trusted-bundle-builder'
export {
  loadMCPConfig,
  loadMCPConfigDetailed,
  loadMCPConfigSync,
} from './agents/load-mcp-config'
export { loadSkills, loadSkillsDetailed } from './skills/load-skills'
export { loadExtensionsSettings } from './extensions/load-settings'
export { ExtensionsManager } from './extensions/manager'
export { createMcpProbe } from './extensions/mcp-probe'
export type {
  ExtensionsManagerOptions,
  ExtensionsState,
  McpProbeResult,
  SettingsTarget,
} from './extensions/manager'
export type { LoadedExtensionsSettings } from './extensions/load-settings'
export { formatAvailableSkillsXml } from '@codebuff/common/util/skills'
export type {
  LoadSkillsOptions,
  SkillsRegistrySnapshot,
} from './skills/load-skills'
export type { SkillDefinition, SkillsMap } from '@codebuff/common/types/skill'
export type {
  LoadedAgents,
  LoadedAgentDefinition,
  LoadLocalAgentsResult,
  AgentValidationError,
} from './agents/load-agents'
export type {
  MCPFileConfig,
  LoadedMCPConfig,
  MCPRegistrySnapshot,
} from './agents/load-mcp-config'

export { validateAgents } from './validate-agents'
export type { ValidationResult, ValidateAgentsOptions } from './validate-agents'

// Error utilities
export {
  isRetryableStatusCode,
  getErrorStatusCode,
  sanitizeErrorMessage,
  RETRYABLE_STATUS_CODES,
  createHttpError,
  createAuthError,
  createForbiddenError,
  createPaymentRequiredError,
  createServerError,
  createNetworkError,
} from './error-utils'
export type { HttpError } from './error-utils'

// Retry configuration constants
export {
  MAX_RETRIES_PER_MESSAGE,
  RETRY_BACKOFF_BASE_DELAY_MS,
  RETRY_BACKOFF_MAX_DELAY_MS,
  RETRY_BACKOFF_JITTER_FRACTION,
  RECONNECTION_MESSAGE_DURATION_MS,
  RECONNECTION_RETRY_DELAY_MS,
  computeBackoffDelayMs,
} from './retry-config'
// Session route health (N07): `/provider` clears auth-degraded routes.
export { clearDegradedProviderRoutes } from './impl/failover'

// The complete `CodebuffFileSystem` type closure. Every alias the adapter
// surface reaches is published, so a consumer's generated `.d.ts` resolves an
// adapter implementation without reaching into unpublished internals.
export type {
  CodebuffFileContent,
  CodebuffFileSystem,
  CodebuffFileSystemBase,
  CodebuffFileSystemCapabilities,
  CodebuffRangeReadResult,
  CodebuffConditionalCommitOptions,
  CodebuffConditionalCommitResult,
  CodebuffConditionalDeleteOptions,
  CodebuffConditionalDeleteResult,
  CodebuffTransactionParentIdentity,
  CodebuffTransactionRestoreGuard,
  CodebuffConditionalMoveOptions,
  CodebuffConditionalMoveResult,
  // Required to implement the public `streamDirectory` capability, including
  // its mandatory `readdirView` pairing.
  CodebuffStreamDirectory,
  CodebuffTextRangeReadResult,
  CodebuffTextReadOptions,
  CodebuffTextRangeRead,
  CodebuffTextFileRead,
} from '@codebuff/common/types/filesystem'
export type { RawReadBasisV1 } from '@codebuff/common/util/raw-read-basis'

// Tree-sitter / code-map exports
export {
  extractImportSites,
  getFileTokenScores,
  setWasmDir,
  setTreeSitterWasmPath,
} from '@codebuff/code-map'
export type {
  FileTokenData,
  ImportSite,
  ParseCoverage,
  ParseDiagnostic,
  TokenCallerMap,
} from '@codebuff/code-map'

export { runTerminalCommand } from './tools/run-terminal-command'
export type { CapturedTerminalLaunchMetadata } from './tools/run-terminal-command'
export type {
  CapturedHookConfiguration,
  FileChangeHook,
} from './tools/file-change-hooks'
export type { LlmHostDeps } from './impl/llm'
export { evaluateTerminalCommandPolicy } from './tools/terminal-command-policy'
export type {
  TerminalPermissionProfile,
  TerminalPolicyDecision,
} from './tools/terminal-command-policy'
export { inspectWorkspace } from './tools/inspect-workspace'
export { getTask } from './tools/get-task'
export { getChangeReviewBundle } from './tools/get-change-review-bundle'
export { runTargetedValidation } from './tools/run-targeted-validation'
export {
  runDynamicReview,
  type DynamicReviewRequest,
  type DynamicReviewReceipt,
} from './tools/run-dynamic-review'
export { inspectEnvironment } from './tools/inspect-environment'
export { getAffectedTests } from './tools/get-affected-tests'
export { getBuildTargets } from './tools/get-build-targets'
export {
  inspectCodebaseStructureTool,
  inspectFeatureCompletenessTool,
  evaluateAuditCoverageTool,
} from './tools/audit-intelligence'
export {
  inspectCodebaseStructure,
  inspectFeatureCompleteness,
  evaluateAuditCoverage,
} from './services/audit-intelligence'
export type {
  CodebaseInventory,
  FeatureCompletenessRecord,
} from './services/audit-intelligence'
export {
  promptAiSdk,
  promptAiSdkStream,
  promptAiSdkStructured,
} from './impl/llm'
export { resetChatGptOAuthRateLimit } from './impl/model-provider'
export { LocalHarnessStore } from './services/local-harness-store'
export { WorkspaceJournalService } from './services/workspace-journal'
export type { WorkspaceIdentitySource } from './services/workspace-bootstrap'
export {
  WORKSPACE_MUTATION_AUTHORITY,
  WorkspaceMutationBroker,
  WorkspaceMutationBrokerRecoveryError,
} from './services/workspace-mutation-broker'
export type {
  WorkspaceMutationBrokerOptions,
  WorkspaceMutationCommitResult,
  WorkspaceMutationDeleteResult,
  WorkspaceMutationIdentity,
  WorkspaceMutationIdentityGuard,
  WorkspaceMutationMoveResult,
  WorkspaceMutationReceipt,
  WorkspaceMutationReceiptReference,
} from './services/workspace-mutation-broker'
export type {
  HarnessRecordKind,
  LocalHarnessRecord,
} from './services/local-harness-store'
export {
  ChangeOwnershipService,
  HarnessApprovalService,
  classifyTerminalHarnessAction,
  evaluateHarnessActionPolicy,
} from './services/harness-enforcement'
export type {
  ClassifiedHarnessAction,
  HarnessApprovalMode,
  HarnessApprovalRequest,
} from './services/harness-enforcement'
export {
  VerifiedKnowledgeService,
  WorkspaceLeaseService,
  classifyConnectorOperation,
  createContextPacket,
  getAffectedTestTargets,
  getBuildTargets as getHarnessBuildTargets,
  inspectHarnessEnvironment,
} from './services/harness-intelligence'
export type {
  AffectedTestTarget,
  BuildTarget,
  ConnectorOperation,
  ContextPacketItem,
  EnvironmentInspection,
  KnowledgeRecord,
  WorkspaceLeaseRecord,
} from './services/harness-intelligence'
export type {
  ApprovalRecord,
  HarnessPolicyDecision,
  OwnershipRecord,
} from './services/harness-enforcement'
export { createConfiguredEmbedder } from './impl/embeddings'
export type { EmbedFn } from './impl/embeddings'

export {
  RepositoryIntelligenceService,
  createRepositoryIntelligenceSource,
  createVirtualRepositoryIntelligenceSource,
} from './services/repository-intelligence'
export type {
  RepositoryIntelligenceSource,
  RepositoryContextPacket,
  PrepareRepositoryContextRequest,
} from '@codebuff/common/types/contracts/repository-intelligence'

export { migrateRepositoryAuthority } from './services/repository-authority-migration'
export { parseWorktreeValidationContract } from './services/worktree-lane-validation'

export { createEvidenceAuthority } from './services/verification/evidence-authority'
export {
  executeQualifiedVerification,
  createVerifiedNativeExecutionHost,
  detectHostIsolationProfiles,
} from './services/verification/qualified-executor'
export {
  executeQualifiedWasmVerification,
  createVerifiedWasmExecutionHost,
} from './services/verification/qualified-wasm'
export type { NativeHostExecutionOptions } from './services/verification/qualified-native'
export type {
  IsolationProfileKind,
  QualifiedExecutionCapability,
  QualifiedExecutionIdentity,
  QualifiedExecutionOutcome,
  QualifiedExecutionRefusal,
  QualifiedExecutionRequest,
  QualifiedNativeExecutionHost,
  QualifiedWasmEngine,
  QualifiedWasmExecutionRequest,
  QualifiedWasmSelection,
  QualifiedGuestObservation,
} from './services/verification/qualified-types'
export { createCompositeToolRunner } from './services/verification/composite-tool-runner'
export type { QualifiedCompositeRunnerOptions } from './services/verification/composite-tool-runner'
export type { ToolchainExecutionContext } from './services/toolchain-execution'
export { createToolchainVerificationService } from './services/verification/verification-service'
export { discoverVerificationTarget } from './services/verification/target-discovery'
export { discoverLocalVerificationTarget } from './services/verification/local-target-discovery'
export type { LocalVerificationDiscovery } from './services/verification/local-target-discovery'
export type {
  VerificationDiscoveryReport,
  VerificationDiscoveryStatus,
  VerificationInventoryFile,
} from './services/verification/target-discovery'
export {
  createEvidenceDecisionService,
  projectEvidenceDecision,
} from './services/verification/evidence-decision'
export type { VerificationServiceOptions } from './services/verification/verification-service'
export type { VerificationAdvisoryReference } from './services/verification/verification-advisory'
export type { CandidateCompilerRecipe, CandidateClaimDecision } from './services/verification/candidate-claim'
export type {
  CandidateGroupPublicationPreview,
  CandidatePublication,
  CandidatePublicationApproval,
  CandidatePublicationHost,
  CandidatePublicationOutcome,
  CandidatePublicationPreview,
  CandidatePublicationRefusal,
  CandidatePublicationWorkspace,
} from './services/verification/candidate-publication'
export type {
  AuthorityVerifier,
  ClaimDecisionInput,
  EvidenceGraph,
  EvidenceId,
  EvidenceKind,
  EvidencePurpose,
} from '@codebuff/common/types/evidence-graph'
export {
  createSqliteVerificationEvidenceStore,
  redactEvidencePayload,
  redactEvidenceText,
  VERIFICATION_STORE_SCHEMA_VERSION,
} from './services/verification/sqlite-evidence-store'
export type {
  EvidenceAncestryHop,
  EvidenceExportPreview,
  EvidenceLineageEdge,
  EvidenceStoreMaintenanceReport,
  StoredVerificationEvent,
  StoredVerificationRecord,
  VerificationAccessScope,
  VerificationArtifactMeta,
  VerificationEvidenceStoreOptions,
} from './services/verification/sqlite-evidence-store'
export {
  createHostProposalDispatchInterceptor,
  createProposalProfileGuard,
  verifyAndMaterializePatchProposal,
} from './services/verification/patch-proposal'
export type {
  ProposalDispatchDenial,
  VerifiedPatchProposal,
  VerifiedPatchProposalEdit,
  VerifyPatchProposalResult,
} from './services/verification/patch-proposal'
export {
  DEFAULT_PATCH_PROPOSAL_LIMITS,
  evaluateProposalProfileToolCall,
  normalizeProposalPath,
  PATCH_PROPOSAL_SCHEMA_VERSION,
  PROPOSAL_PROFILE_ALLOWED_TOOLS,
  validatePatchProposal,
} from '@codebuff/common/types/patch-proposal'
export type {
  PatchProposal,
  PatchProposalEdit,
  PatchProposalLimits,
  PatchProposalValidationResult,
  ProposalProfileDecision,
} from '@codebuff/common/types/patch-proposal'
export {
  compareTwoRevisionResults,
  runTwoRevisionComparison,
} from './services/verification/two-revision-runner'
export type {
  RevisionIdentity,
  TwoRevisionComparisonSummary,
  TwoRevisionRunInput,
  TwoRevisionRunOutcome,
} from './services/verification/two-revision-runner'
export {
  runVerificationSchedule,
  sortVerificationQueue,
} from './services/verification/verification-scheduler'
export type {
  ScheduledJobOutcome,
  ScheduledJobStatus,
  ScheduledJobTier,
  ScheduledVerificationJob,
  ScheduledVerificationRun,
  VerificationSchedulerBudgets,
} from './services/verification/verification-scheduler'
export {
  computeCanonicalPostimageHash,
  finalizeInvestigationOutcome,
  loadInvestigationSnapshot,
  runBoundedInvestigation,
} from './services/verification/investigation-engine'
export type {
  CandidateCheckResponse,
  FinalizeInvestigationInput,
  RoundProposalContext,
  RunInvestigationInput,
} from './services/verification/investigation-engine'
export { INVESTIGATION_SCHEMA_VERSION } from '@codebuff/common/types/verification-investigation'
export type {
  FailureGroup,
  FrozenInvestigationBasis,
  HypothesisProposal,
  InvestigationAttemptRecord,
  InvestigationBudgets,
  InvestigationBudgetUsage,
  InvestigationObjective,
  InvestigationSelection,
  InvestigationSnapshot,
  InvestigationStopReason,
  InvestigationTerminalEvent,
  InvestigationTerminalStatus,
} from '@codebuff/common/types/verification-investigation'
export {
  createVerificationIntelligenceBridge,
  DEFAULT_EPISODE_TTL_MS,
  DEFAULT_PACKET_LIMIT,
  VERIFICATION_LEARNING_STORE_VERSION,
} from './services/verification/intelligence-learning-bridge'
export type {
  EnqueueTerminalOutcomeInput,
  IntelligenceLearningBridgeOptions,
  PrepareVerificationPlanningInput,
} from './services/verification/intelligence-learning-bridge'
export { VERIFICATION_LEARNING_SCHEMA_VERSION } from '@codebuff/common/types/verification-learning'
export type {
  VerificationEpisodeCategory,
  VerificationLearningEpisode,
  VerificationOutboxEntry,
  VerificationPlanningPacket,
  VerificationRelationEdge,
  VerificationRelationKind,
  VerificationRelationScope,
} from '@codebuff/common/types/verification-learning'
export {
  runRustBorrowRepairPilot,
} from './services/verification/pilots/rust-borrow-runner'
export type {
  RustCargoRunOptions,
  RustPilotInvestigationInput,
} from './services/verification/pilots/rust-borrow-runner'
export {
  extractPublicApiExports,
  runTsPublicApiPilot,
} from './services/verification/pilots/ts-api-runner'
export type {
  RunTsPublicApiPilotInput,
  TsConsumerFixture,
  TsPilotCompilerOptions,
  TsPilotCompilerOptionValue,
  TsPublicApiPilotRunOutput,
  TsSemverPolicy,
} from './services/verification/pilots/ts-api-runner'
export { parseVcdWaveform } from './services/verification/pilots/hdl-vcd-pilot'
export {
  checkHdlSimulatorAvailability,
  compareVcdWithPolicy,
  navigateVcdArtifactWindow,
  runHdlVcdPilot,
} from './services/verification/pilots/hdl-vcd-runner'
export type {
  RunHdlVcdPilotInput,
  VcdComparisonPolicy,
  VcdPolicyDivergence,
  VcdUnknownValuePolicy,
  VcdWaveformNavigationWindow,
  VcdWaveformWindowSample,
} from './services/verification/pilots/hdl-vcd-runner'
export {
  expectedMatrixCellPass,
  runCPythonAbiPilot,
  runOrderContractPilot,
} from './services/verification/pilots/polyglot-contract-runner'
export type {
  BoundaryDigestRecord,
  ContractVersion,
  CPythonAbiPilotInput,
  CPythonAbiPilotReport,
  MatrixCellOutcome,
  OrderContractPilotInput,
  OrderContractPilotReport,
  OwnershipEntry,
} from './services/verification/pilots/polyglot-contract-runner'
export {
  getVerificationSupportRow,
  VERIFICATION_SUPPORT_MATRIX,
  VERIFICATION_SUPPORT_MATRIX_VERSION,
} from '@codebuff/common/util/verification-support-matrix'
export type {
  VerificationQualificationStatus,
  VerificationSupportRow,
} from '@codebuff/common/util/verification-support-matrix'
export {
  buildPilotReceipt,
  createProfileKillSwitch,
  evaluateCoreReleaseGate,
  verifyPilotReceiptIntegrity,
  writePilotReceiptFile,
} from './services/verification/core-release-gate'
export type {
  CoreReleaseGateAssessment,
  PilotReceipt,
  ProfileKillSwitchRegistry,
} from './services/verification/core-release-gate'
export {
  certifyFrozenRegressionLifecycle,
  reducePortableWitness,
  renderWitnessRegressionTest,
  replayPortableWitness,
  validatePortableWitness,
} from './services/verification/witness-regression'
export type { WitnessReplayCallback } from './services/verification/witness-regression'
export { VERIFICATION_WITNESS_SCHEMA_VERSION } from '@codebuff/common/types/verification-witness'
export type {
  FrozenRegressionTest,
  PortableWitness,
  WitnessAction,
  WitnessOracleSource,
  WitnessProducerKind,
  WitnessReductionReport,
  WitnessReplayResult,
  WitnessReplayStatus,
  WitnessSourceLink,
} from '@codebuff/common/types/verification-witness'
export {
  applyReferenceEditorOp,
  createReferenceEditorModel,
  createSeededRng,
  runStatefulPropertySearch,
} from './services/verification/property-search'
export type {
  EditorModelState,
  PropertyCommand,
  PropertySearchEngine,
  PropertySearchReport,
  RunStatefulPropertySearchInput,
} from './services/verification/property-search'
export {
  compareExecutionTimelines,
} from './services/verification/differential-timeline'
export type {
  DifferentialComparisonPolicy,
  DifferentialComparisonResult,
  DifferentialMismatch,
  ExecutionTimeline,
  TimelineAlignmentMode,
  TimelineObservation,
  TimelineSpanGap,
} from './services/verification/differential-timeline'
export {
  checkTemporalModel,
  checkTlcAvailability,
  createWorkerLeaseProtocolSpec,
  validateHostTraceAgainstSpec,
} from './services/verification/temporal-model-checker'
export type {
  TemporalCheckBounds,
  TemporalCounterexampleStep,
  TemporalEventMapping,
  TemporalModelCheckReport,
  TemporalModelSpec,
  TemporalTransition,
  TraceValidationReport,
  WorkerLeaseState,
} from './services/verification/temporal-model-checker'
export {
  exploreConcurrencySchedules,
  replayExactConcurrencySchedule,
} from './services/verification/concurrency-scheduler'
export type {
  ConcurrencyExplorationReport,
  ConcurrencyRuntimeKind,
  HappensBeforeEdge,
  ScheduledStep,
  ScheduleExecutionTrace,
} from './services/verification/concurrency-scheduler'
export {
  checkAlloyAvailability,
  checkStructuralModel,
} from './services/verification/structural-model-checker'
export type {
  StructuralCheckReport,
  StructuralConstraint,
  StructuralEntity,
  StructuralEntityKind,
  StructuralRelationFact,
  StructuralRelationKind,
  StructuralSliceModel,
  StructuralViolation,
} from './services/verification/structural-model-checker'
export {
  createStratifiedDatalogEngine,
  DATALOG_RULE_VERSION,
} from './services/verification/datalog-derivations'
export type {
  DatalogBaseFact,
  DatalogDerivationPath,
  DatalogPredicateName,
  DatalogQueryResult,
  ImpactedDerivationItem,
} from './services/verification/datalog-derivations'
export {
  decodeCompilerGuidedDiagnostics,
  parseGhcOutput,
  runGhcTypedHoleCheck,
} from './services/verification/pilots/compiler-guided-adapters'
export type {
  CompilerGuidedLanguage,
  ExhaustivenessCaseReport,
  GhcRepairResult,
  GhcTypedHoleFit,
} from './services/verification/pilots/compiler-guided-adapters'
export {
  runJvmBinaryUpgradeRehearsal,
} from './services/verification/pilots/jvm-binary-compat-runner'
export type {
  JvmConsumerCheckOutcome,
  JvmUpgradeRehearsalInput,
  JvmUpgradeRehearsalReport,
} from './services/verification/pilots/jvm-binary-compat-runner'
export {
  checkCompatibilityToolAvailability,
  checkGraphQlCompatibility,
  checkJsonSchemaCompatibility,
  checkOpenApiCompatibility,
  checkProtobufCompatibility,
  checkWitComponentCompatibility,
  validateJsonPayloadAgainstSchema,
} from './services/verification/pilots/compatibility-guards'
export type {
  CompatibilityBreakingItem,
  CompatibilityGuardReport,
  GraphQlKnownOperation,
  GraphQlSchemaSlice,
  JsonSchemaObject,
  OpenApiDocument,
  OpenApiOperationSpec,
  ProtoMessageField,
  ProtoSchemaSlice,
  WitInterfaceSlice,
} from './services/verification/pilots/compatibility-guards'
export {
  evaluateFeatureMatrixResults,
  runCAddressUndefinedSanitizer,
  runGoRaceCheck,
} from './services/verification/pilots/runtime-sanitizers'
export type {
  FeatureMatrixConfigOutcome,
  SanitizerFinding,
  SanitizerProfile,
  SanitizerRunReport,
} from './services/verification/pilots/runtime-sanitizers'
export {
  computeSampleStats,
  evaluatePairedMeasurements,
  runDisposableSqlitePlanComparison,
  runGoAllocationBenchmarkComparison,
} from './services/verification/measurement-harness'
export type {
  GoBenchParsedSample,
  MeasurementEnvironmentIdentity,
  PairedMeasurementComparison,
  PairedMeasurementConfig,
  SampleStats,
} from './services/verification/measurement-harness'
export type {
  EvidenceDecision,
  DeclinedDecision,
} from '@codebuff/common/util/evidence-reducer'
export type { VerificationRepairHost } from './services/verification/base2-repair'
export type { RustLearningOptions } from './services/verification/rust-learning'
export { runQualifiedRustVerticalSlice } from './services/verification/rust-vertical-slice'
export type {
  ProposalProfileGuard,
  QualifiedRustVerticalSliceInput,
  QualifiedRustVerticalSliceOutcome,
  RejectedProposalRecord,
  RustVerticalSliceLiveReviewInput,
  RustVerticalSliceLiveReviewOutcome,
  RustVerticalSliceProposalRequest,
} from './services/verification/rust-vertical-slice'
export {
  runRustDatalogPlanner,
  runSouffleReferenceOracle,
  verifyRustDatalogSouffleParity,
} from './services/verification/native-datalog-runner'
export type {
  DatalogDifferentialParityResult,
  NativeDatalogPlannerDecision,
  NativeDatalogRunResult,
  NativeDatalogSnapshot,
  SouffleOracleResult,
} from './services/verification/native-datalog-runner'
export {
  checkExternalLeanToolchain,
  resolveInstalledBinary,
  runExternalAlloyCheck,
  runExternalCoqKernelCheck,
  runExternalTlcCheck,
  runExternalZ3Check,
} from './services/verification/formal-engines'
export type {
  ExternalAlloyCheckResult,
  ExternalAlloyCommandOutcome,
  ExternalCoqCheckResult,
  ExternalTlcCheckResult,
  ExternalZ3CheckResult,
} from './services/verification/formal-engines'
