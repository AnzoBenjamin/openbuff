import { keepHostBackgroundLifecycle } from '@codebuff/common/types/agent-coordination'
import { consumeVerificationAdvisory } from './services/verification/verification-advisory'
import { createLiveProducerHost, type OwnedLiveProducerHost } from './services/live-producer-host'
import { createValidationReceiptRegistry } from './services/validation-receipts'
import {
  buildContextArchiveBodyReader,
  buildContextArchiveSearchReader,
} from './services/context-archive-reader'
import {
  RepositoryIntelligenceService,
  createRepositoryIntelligenceSource,
  createVirtualRepositoryIntelligenceSource,
} from './services/repository-intelligence'
import type { RepositoryIntelligenceSource } from '@codebuff/common/types/contracts/repository-intelligence'
import { classifyTerminalHarnessAction, classifyTerminalProcedureActions } from './services/harness-enforcement'
import path from 'path'
import { createHash } from 'node:crypto'
import { realpath as canonicalRepositoryPath } from 'node:fs/promises'
import { isValidPlanSlug } from '@codebuff/common/util/plan-artifacts'
import { contextPlannerModes, type ContextPlannerMode } from '@codebuff/common/types/context-planner'
import { existsSync, rmSync } from 'node:fs'

import { callMainPrompt } from '@codebuff/agent-runtime/main-prompt'
import {
  isScopedWriterTool,
  shippedWriterRole,
  WRITER_SCOPE_ERROR,
} from '@codebuff/agent-runtime/util/writer-scope'
import { captureWriterPathLeaseCheck } from '@codebuff/agent-runtime/util/workspace-path-leases'
import {
  getScopedWriterMutationConstraint,
  withWriterMutationConstraint,
} from '@codebuff/common/types/writer-mutation-authority'
import { nativeToolObservationInputHash } from '@codebuff/agent-runtime/tools/tool-executor'
import {
  pendingRenderUIDelivery,
  type RenderUICallWithDelivery,
} from '@codebuff/agent-runtime/tools/handlers/tool/render-ui'
import { withFilesystemSandbox } from '@codebuff/common/util/filesystem-sandbox'
import {
  buildUserMessageContent,
  withSystemTags,
} from '@codebuff/agent-runtime/util/messages'
import { MAX_AGENT_STEPS_DEFAULT } from '@codebuff/common/constants/agents'
import { unverifiedRunReplayRefusal } from '@codebuff/agent-runtime/util/run-journal'
import { READ_PLAN_TEMPLATE_ID } from '@codebuff/agent-runtime/util/read-plan-replay'
import { takeReadPlanExecution, type ReadPlanExecution } from './services/replayable-reads'
import {
  getMCPClientCacheKey,
  resolveMCPConfigOrigin,
  propagateMCPConfigOrigins,
} from '@codebuff/common/mcp/client'
import {
  bindMcpSession,
  mcpConfigDigest,
  resolveMcpHostBinding,
} from '@codebuff/common/mcp/provenance'
import { selectExternalToolPaths } from '@codebuff/common/tools/external-tool'
import {
  getScopedReadPolicyAliases,
  isSafeProjectRelativePath,
  resolveFilePathForFileSystemReadOperation,
} from './tools/path-utils'
import type { MCPConfig } from '@codebuff/common/types/mcp'
import { toolNames } from '@codebuff/common/tools/constants'
import { toolMetadata } from '@codebuff/common/tools/metadata'
import {
  fileMutationResultV1Schema,
  buildReadFilesResultV1,
  getConfirmedAppliedActionsV1,
  type CommitReceiptV1,
  type FileMutationResultV1,
} from '@codebuff/common/tools/results/filesystem'
import {
  clientToolCallSchema,
  clientToolNames,
  toolParams,
} from '@codebuff/common/tools/list'
import { parseJsonBounded } from '@codebuff/common/tools/params/utils'
import { executionRefusalSchema } from '@codebuff/common/tools/params/execution-refusal'
import { AgentOutputSchema } from '@codebuff/common/types/session-state'
import type { JSONValue } from '@codebuff/common/types/json'
import { McpError } from '@modelcontextprotocol/sdk/types.js'
import { advanceWorkspaceState } from '@codebuff/common/types/workspace-state'
import type { WorkspaceStateV1 } from '@codebuff/common/types/workspace-state'
import { extractApiErrorDetails } from '@codebuff/common/util/error'
import { jobRegistry } from '@codebuff/common/util/job-registry'
import { hashActionInput } from '@codebuff/common/util/action-outcomes'
import { jsonSchemaToZod } from '@codebuff/common/util/json-schema'
import {
  captureRootDeadline,
  isExecutionDeadlineSignal,
  readOnlyPlanExecutionProfile,
} from '@codebuff/common/util/execution-context'
import { stableHash } from '@codebuff/common/util/stable-hash'
import { captureRunOutputSchema } from '@codebuff/common/util/run-output-schema'
import type { TaskMemoryV1 } from '@codebuff/common/types/task-memory'
import { cloneDeep } from 'lodash'

import { getErrorStatusCode } from './error-utils'
import { createJobUpdateForwarder } from './job-update-forwarder'
import { createRunMcpExecution } from './services/run-mcp-execution'
import { ownedTmuxPlayback, tmuxPlaybackOutput, tmuxPlaybackToolName } from './tools/tmux-playback'
import { createExecutionScopeRegistry } from './services/execution-scope-registry'
import { createActionWorkspaceBasis } from './services/action-workspace-basis'
import type {
  ActionWorkspaceBasis,
  ConfirmedWorkspaceTransition,
} from './services/action-workspace-basis'
import { getAgentRuntimeImpl } from './impl/agent-runtime'
import {
  captureAmbientHostInputs,
  getCapturedProviderConfig,
  loadHostConfigSnapshot,
  nodeConfigReadFs,
  withRunModelOverride,
} from './host-config'
import {
  createHostExecutionServices,
  defaultExecutionProfile,
  executionClock,
} from './host-execution'
import {
  bindHostFileSystem,
  hasGuardedProjectReads,
  isStrictProjectReadToolSupported,
} from './services/host-filesystem'
import { captureGateWorkspace, type CapturedGateWorkspace, type GateDeliverySnapshot, type GateWorkspace } from '@codebuff/common/util/gate-workspace'
import { observeDeliveryFile, type ReviewedGitPublication } from './services/reviewed-git-commit'
import { createGateReadEvidence } from './services/gate-read-evidence'
import { createGateReviewedContent } from './services/gate-reviewed-content'
import { spansForLineRanges } from '@codebuff/common/util/gate-line-spans'
import type { GateLineRange } from '@codebuff/common/util/gate-line-spans'
import type { GateReviewedText } from '@codebuff/common/util/gate-workspace'
import { checkSelectedTests } from './services/selected-tests'
import { createVerificationRepair, type VerificationRepairHost } from './services/verification/base2-repair'
import {
  deriveProjectOnlyReadPolicy,
  deriveWorkspaceOnlyReadPolicy,
  getHostReadProjectRoot,
  isProjectOnlyReadPolicy,
  type HostReadPolicy,
} from '@codebuff/common/util/project-path-containment'
import {
  executionLimitMs,
  refusalForSignal,
  ExecutionRefusalError,
  isExecutionRefusalError,
  joinNodeScopeCleanup,
} from './services/execution-launch'
import { joinNativeScopeCleanup } from './services/native-exec'
import type { NativeHostExecution } from './services/native-host-execution'
import { configureHostExecution } from './services/configured-host-execution'
import { initialSessionState, applyOverridesToSessionState } from './run-state'
import { bindRunSteering, createRunSteering, type RunSteering } from './run-steering'
import { createRunAgentMailbox } from './services/run-agent-mailbox'
import { createAgentWorkspaceJobs, type WorkspaceAgentJobsAccess } from './services/agent-workspace-jobs'
import { hydrateServedConversation } from './serve/conversation-checkpoint'
import type { ServedConversation } from '@codebuff/common/types/served-conversation'
import { agentInboxInputSchema } from '@codebuff/common/tools/params/tool/agent-inbox'
import type { CoordinationPort } from './services/coordination-session'
import { runAssignedCoordinationTask, type CoordinationTaskCustody } from './services/run-assigned-coordination-task'
import { collectCredentialValues } from './serve/outbound'
import {
  codebuffFsToNodePromises,
  saveMergedTaskMemory,
} from './services/task-memory-store'
import { NativeWorkspaceJournalService, WorkspaceJournalService } from './services/workspace-journal'
import {
  WorkspaceMutationBroker,
  WorkspaceMutationBrokerRecoveryError,
} from './services/workspace-mutation-broker'
import { LocalHarnessStore } from './services/local-harness-store'
import {
  createRequestAdmissionStore,
  spendingPolicySchema,
} from './services/request-admission-store'
import type {
  RequestAdmissionStore,
  SpendingPolicy,
} from '@codebuff/common/types/request-admission'
import {
  captureDiagnosticObservation,
  type DiagnosticCapture,
} from './services/diagnostic-delta'
import {
  createDiagnosticCommandRunner,
  createDiagnosticDeltaHook,
} from './services/diagnostic-delta-runner'
import {
  diagnosticFileSet,
  diagnosticPostimageMatches,
} from './services/diagnostic-baseline'
import { MemoryV2Coordinator } from './services/memory-v2/coordinator'
import { finishMemoryV2Turn } from './services/memory-v2/finish-turn'
import {
  getEffectiveMemoryAuthority,
  type MemoryAuthorityMode,
  type MemoryV2ClientConfig,
} from './services/memory-v2/types'
import {
  HarnessApprovalService,
  hashCommand,
} from './services/harness-enforcement'
import type {
  HarnessApprovalMode,
  HarnessApprovalRequest,
} from './services/harness-enforcement'
import { changeFile, changeFiles } from './tools/change-file'
import { getDefaultFilesystemAuthority } from './tools/filesystem-authority'
import { NativeRepositoryWriter, withNativeRepositoryAction } from './services/native-repository-writer'
import { createRepositoryRunJournal } from './services/repository-run-journal'
import { RepositoryChildCustody } from './services/repository-child-custody'
import { requireImportedLegacyTransactions } from './services/repository-authority-migration'
import { enrollTsRepositoryRun, hasRepositoryAuthorityBinding, RepositoryAuthorityUnavailable, withRepositoryAuthoritySocket } from './services/repository-authority-client'
import { codeSearch } from './tools/code-search'
import {
  findIndexedTestReferences,
  queryIndexWorkspace,
  runNativeQueryIndex,
  type NativeQueryIndexBinding,
} from './tools/query-index'
import { findFilesMatchingContent } from './tools/find-files-matching-content'
import { glob } from './tools/glob'
import { listDirectory } from './tools/list-directory'
import {
  getFileForEditResult,
  getFilesStructured,
  normalizeReadFilesOverrideResult,
} from './tools/read-files'
import { readImages } from './tools/read-image'
import { edit3dAsset, inspect3dAsset, render3dPreview } from './tools/3d-assets'
import { captureBrowserHostPolicy } from './tools/browser-logs-policy'
import {
  browserLogs,
  resolveChromeExecutable,
  stopBrowserSessionsByOwner,
  type BrowserSessionOwner,
} from './tools/browser-logs'
import { createBrowserResearch } from './tools/browser-research'
import { projectBrowserEvidence } from './tools/browser-research-artifacts'
import type { WebArtifact } from '@codebuff/common/types/browser-evidence'
import { replaceRange } from './tools/replace-range'
import { runTerminalCommand } from './tools/run-terminal-command'
import {
  captureTerminalTimeoutPolicy,
  resolveTerminalTimeout,
} from './services/terminal-timeout-policy'
import type { TerminalTimeoutPolicy } from './services/terminal-timeout-policy'
import { refuseByDeclaredTerminalProfile } from './tools/terminal-profile-bound'
import { checkJob } from './tools/check-job'
import { killJob } from './tools/kill-job'
import { readLogs } from './tools/read-logs'
import { gitStatus } from './tools/git-status'
import { inspectWorkspace } from './tools/inspect-workspace'
import { getTask } from './tools/get-task'
import { getChangeReviewBundle } from './tools/get-change-review-bundle'
import { runTargetedValidation } from './tools/run-targeted-validation'
import { inspectEnvironment } from './tools/inspect-environment'
import { getAffectedTests } from './tools/get-affected-tests'
import { getBuildTargets } from './tools/get-build-targets'
import { findReferences } from './tools/find-references'
import { goToDefinition } from './tools/go-to-definition'
import { hoverType } from './tools/hover-type'
import { workspaceSymbol } from './tools/workspace-symbol'
import { renameSymbol } from './tools/rename-symbol'
import { codeAction } from './tools/code-action'
import { extractSymbol } from './tools/extract-symbol'
import {
  createLanguageIntelligence,
  type LanguageIntelligenceService,
} from './services/language-intelligence'
import {
  dispatchNativeAuditTool,
  isNativeAuditTool,
  type NativeAuditWorkspace,
} from './tools/audit-intelligence'
import { gitBranch } from './tools/git-branch'
import {
  isDiagnosticPreflightEnabled,
  runFileChangeHooks,
  type DiagnosticDeltaHook,
} from './tools/file-change-hooks'
import {
  findFileMutationResult,
  writeAuditFindings,
} from './tools/write-audit-findings'
import { createNodeFileSystem } from './tools/node-filesystem'
import {
  createTransactionIntentLogForWorkspace,
  recoverAndRevertInterruptedTransactions,
  type TransactionIntentLog,
} from './tools/transaction-intent-log'
import type { FilesystemAuthorityPolicy } from './tools/filesystem-authority'

import type {
  CustomToolDefinition,
  CustomToolExecutionContext,
} from './custom-tool'
import type { RunState } from './run-state'
import { projectRunOutcomes } from './run-state'
import { runCancellationOrigin, type RunOutcome } from '@codebuff/common/types/run-outcome'
import type { FileFilter } from './tools/read-files'
import type { FileLineRange } from '@codebuff/common/types/contracts/client'
import type { ReadFilesResultV1 } from '@codebuff/common/tools/results/filesystem'
import type { ServerAction } from '@codebuff/common/actions'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type {
  PublishedToolName,
  ToolName,
} from '@codebuff/common/tools/constants'
import type { ClientToolName } from '@codebuff/common/tools/list'
import type { CodebuffToolCall } from '@codebuff/common/tools/list'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'
import type { ToolMessage } from '@codebuff/common/types/messages/codebuff-message'
import type {
  ImagePart,
  TextPart,
  ToolResultOutput,
} from '@codebuff/common/types/messages/content-part'
import type {
  PlaybookGateOutcomeEvent,
  PlaybookShadowObservationEvent,
} from '@codebuff/common/types/memory-playbook'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { SessionState } from '@codebuff/common/types/session-state'
import type { JobOwner } from '@codebuff/common/util/job-registry'
import type { ReadCapabilityIssuer } from '@codebuff/common/util/content-hash'
import { decodeReadCapabilityToken } from '@codebuff/common/util/content-hash'
import {
  captureTextDocument,
  getRawReadBasis,
} from '@codebuff/common/util/byte-text'
import { rawReadBasesMatch } from '@codebuff/common/util/raw-read-basis'
import type { Source } from '@codebuff/common/types/source'
import type { CodebuffSpawn } from '@codebuff/common/types/spawn'
import { listJobs } from './tools/list-jobs'

import type { ListJobsViewRow } from '@codebuff/common/util/list-jobs-view'
import { fingerprintListJobsRows } from '@codebuff/common/util/list-jobs-view'
import { createSourceIndex, type SourceIndexController } from '@codebuff/indexer/source-index'
import { spawn as nodeSpawn } from 'node:child_process'
import type {
  AgentRuntimeDeps,
  JournalReader,
  JournalWriter,
  PresentRenderUI,
} from '@codebuff/common/types/contracts/agent-runtime'
import { createRunResumeDriver } from './services/run-resume-driver'
import type {
  CapturedCredentialPort,
  HostConfigurationInputs,
  HostConfigSnapshot,
} from './host-config'
import type { ConfigReadFs } from './provider-config'
import type {
  ExecutionScope,
  HostExecutionOptions,
  RunHostServices,
} from './host-execution'
import type {
  BoundResourceFactory,
  ExecutionAdapterContext,
  LaunchEvent,
  PolicyInput,
  ProfileRequest,
  Result,
  RootDeadlineSeed,
} from '@codebuff/common/types/contracts/execution-context'
import type { MediatedMcpRequest } from '@codebuff/common/mcp/request'
import type { CapturedHookConfiguration } from './tools/file-change-hooks'
import type {
  ExecutionActor,
  ToolExecutionIdentity,
} from '@codebuff/common/types/contracts/client'

/**
 * Audit fix (D): tool calls whose receipt can contain file actions — the same
 * set that reaches handleToolCall's post-commit mutation block (the change-
 * file tools plus the compact-receipt tools). rename_symbol, code_action,
 * and extract_symbol ride the same compact-receipt channel as
 * write_audit_findings, so they are baseline-captured too. Mirrors the
 * toolName list the override receipt guard uses there.
 */
const DIAGNOSTIC_BASELINE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'write_file',
  'str_replace',
  'create_plan',
  'edit_transaction',
  'replace_range',
  'write_audit_findings',
  'rename_symbol',
  'code_action',
  'extract_symbol',
])

const RECOVERY_GATED_MUTATION_TOOLS: ReadonlySet<string> = new Set([
  ...DIAGNOSTIC_BASELINE_TOOL_NAMES,
  'edit_3d_asset',
])

/**
 * Audit fix (D): bounded file list for the pre-edit baseline capture — the
 * paths a mutating tool call targets, derived from its input WITHOUT any
 * schema change. Each tool input carries at most a few paths, so the list is
 * bounded by construction; supportedDiagnosticFiles filters it further before
 * capture, and an empty output means no capture runs at all.
 */
function diagnosticBaselineFiles(toolName: string, input: unknown): string[] {
  const record = (input ?? {}) as Record<string, unknown>
  switch (toolName) {
    case 'write_file':
    case 'str_replace':
    case 'create_plan':
    case 'replace_range':
    // rename_symbol, code_action, and extract_symbol are single-`path`
    // mutating tools that reach the same post-commit mutation block via the
    // compact-receipt channel, so they get the same `input.path` baseline
    // branch. (extract_symbol's destination is a NEW file, so it needs no
    // pre-edit baseline.)
    case 'rename_symbol':
    case 'code_action':
    case 'extract_symbol': {
      const file = typeof record.path === 'string' ? record.path : undefined
      return file ? [file] : []
    }
    case 'edit_transaction': {
      const edits = Array.isArray(record.edits) ? record.edits : []
      const files = new Set<string>()
      for (const edit of edits) {
        if (!edit || typeof edit !== 'object') continue
        const editPath = (edit as { path?: unknown }).path
        if (typeof editPath === 'string' && editPath !== '') {
          files.add(editPath)
        }
      }
      return [...files]
    }
    default:
      return []
  }
}

/**
 * Stable trusted background-job ownership seed for THIS client session.
 *
 * The seed is created lazily ONCE per process (never per run), so consecutive
 * `run()` calls from the same CLI session resolve the same
 * `trustedJobOwner.clientSessionId`. That keeps a background process spawned in
 * turn N owned (and manageable via check_job/kill_job/read_logs/list_jobs /
 * end_turn) in turn N+1, instead of every new run stamping a fresh random id
 * that makes all earlier jobs look 'foreign'.
 *
 * Trust invariants (unchanged):
 * - The seed is runtime-owned process state; it is NEVER derived from model,
 *   tool input, or anything the model can influence.
 * - It is scoped to one client session/process, so separate sessions stay
 *   distinct owners.
 * - `sessionState` itself carries no stable session-level identifier today
 *   (`AgentState` has only per-run `runId` / deprecated `agentId`, and turn
 *   ids like `promptId` are per-run by design), which is exactly why a
 *   process-owned seed is used. No per-run fallback is needed: every
 *   background job this session spawns is stamped with this same seed.
 */
let trustedSessionClientId: string | undefined

/**
 * Exported for tests: the same accessor `runOnce` uses, so ownership tests
 * can pin consecutive-run stability against the production symbol.
 */
export function getTrustedSessionClientId(): string {
  trustedSessionClientId ??= crypto.randomUUID()
  return trustedSessionClientId
}

/**
 * Wraps content for user messages, ensuring text is wrapped in <user_message> tags.
 * Uses buildUserMessageContent from agent-runtime for consistency.
 */
const wrapContentForUserMessage = (
  content?: (TextPart | ImagePart)[],
): (TextPart | ImagePart)[] | undefined => {
  if (!content || content.length === 0) {
    return content
  }
  // Delegate to the shared utility which handles wrapping correctly
  return buildUserMessageContent(undefined, undefined, content)
}

export type OverrideExecutionContextV1 = {
  abiVersion: 'v1'
  signal: AbortSignal
  execution?: ExecutionAdapterContext
}

export type OverrideDescriptor<TInput, TV0Output, TV1Output = TV0Output> =
  | ((input: TInput) => Promise<TV0Output>)
  | {
      version: 'v0'
      execute: (input: TInput) => Promise<TV0Output>
    }
  | {
      version: 'v1'
      execute: (
        input: TInput,
        context: OverrideExecutionContextV1,
      ) => Promise<TV1Output>
    }

type PublishedToolInput<T extends PublishedToolName> = Extract<
  CodebuffToolCall,
  { toolName: T }
>['input']

export type ClientToolOverrides = {
  [T in Exclude<PublishedToolName, 'read_files'>]?: OverrideDescriptor<
    PublishedToolInput<T>,
    ToolResultOutput[]
  >
} & {
  read_files?: OverrideDescriptor<
    { filePaths: string[]; ranges?: FileLineRange[] },
    ReadFilesResultV1
  >
}

export type OpenbuffClientOptions = {
  apiKey?: string

  cwd?: string
  /** Trusted local daemon socket for an explicitly managed workspace. */
  repositoryAuthoritySocket?: string
  /** Optional directory path to load skills from. Skills found here will be available to the `skill` tool. */
  skillsDir?: string
  projectFiles?: Record<string, string>
  /** Defer source parsing to retrieval tools. Declared Base2 roots default to paths; other agents default to symbols. */
  projectContextMode?: 'paths' | 'symbols'
  knowledgeFiles?: Record<string, string>
  /** Explicit user knowledge, merged after files selected by the captured home policy. */
  userKnowledgeFiles?: Record<string, string>
  agentDefinitions?: AgentDefinition[]
  /**
   * Host-supplied MCP servers to attach to the agent being run. They are
   * merged (by object REFERENCE, never cloned) into the resolved agent
   * template's `mcpServers` after the session state is built, so the run
   * loop's getMCPToolData picks them up. Callers that need these treated as
   * untrusted (e.g. the serve bridge, for client-advertised servers) mark them
   * with markAllMCPConfigOrigins BEFORE passing them here; run() never
   * re-marks or clones them, so the identity-keyed origin marks survive to
   * resolveMCPConfigOrigin.
   */
  mcpServers?: Record<string, MCPConfig>
  maxAgentSteps?: number
  /** (Optional) Cap on how many times the agent retries a structured set_output after ending its turn without one. Omit for unlimited retries (bounded by maxAgentSteps). */
  maxMissingOutputRetries?: number
  env?: Record<string, string | undefined>
  /** Whether terminal commands inherit the host process environment. Defaults
   * to true. False uses only env (then applies the credential scrub). This
   * controls child commands; it does not isolate SDK/provider execution. */
  inheritEnv?: boolean
  /** Complete host-only inputs. Child env overrides do not change provider configuration. */
  hostConfiguration?: HostConfigurationInputs
  /**
   * N02 project trust. true/false is the host's explicit decision for the
   * project's openbuff.json/openbuff.d, project skills and .agents/mcp.json;
   * omitted uses the decision stored for this project path + config hash in
   * the Openbuff config dir (untrusted when none matches). Untrusted project
   * config can only tighten policy. Ignored when hostConfiguration is given
   * (set hostConfiguration.trust.projectConfig instead).
   */
  trustProjectConfig?: boolean
  /** Synchronous configuration reader; explicit injection never uses another reader. */
  configReadFs?: ConfigReadFs
  /** Private provider credential service for this run. */
  credentials?: CapturedCredentialPort
  /** Selected process policy and required backend capabilities. */
  executionProfile?: ProfileRequest
  /** Verified host-native installation, calibration, and runtime mount roster. */
  nativeExecution?: NativeHostExecution
  /** Secret-free execution phase observations. */
  recordExecution?: (event: LaunchEvent) => void
  /** Harness control-plane state root. Defaults to the Openbuff config directory. */
  harnessStateDir?: string
  /** Pre-created, exact-scope approval receipt IDs available to this run.
   * Receipts are matched and consumed atomically only for the high-impact
   * action, workspace, root run, and current snapshot they authorize. */
  approvalReceiptIds?: string[]
  /** Approval behavior for classified terminal effects. Overrides loaded
   * configuration; defaults to the configured mode, then balanced. */
  approvalMode?: HarnessApprovalMode
  /** Host callback used to pause the current run for an exact approval. */
  requestApproval?: (request: HarnessApprovalRequest) => Promise<boolean>

  handleEvent?: (event: PrintModeEvent) => void | Promise<void>
  handleStreamChunk?: (
    chunk:
      | string
      | {
          type: 'subagent_chunk'
          agentId: string
          agentType: string
          chunk: string
        }
      | {
          type: 'reasoning_chunk'
          agentId: string
          ancestorRunIds: string[]
          chunk: string
        },
  ) => void | Promise<void>

  /** Optional filter to classify files before reading (runs before gitignore check) */
  fileFilter?: FileFilter

  /** Operation- and phase-aware policy composed after mandatory safeguards. */
  filesystemPolicy?: FilesystemAuthorityPolicy

  overrideTools?: ClientToolOverrides
  customToolDefinitions?: CustomToolDefinition[]

  /** Called after a file-mutating tool (write_file/str_replace/edit_transaction/
   *  replace_range) runs, so a host can invalidate caches such as
   *  the codebase index. Best-effort; never blocks the tool result. */
  onFilesChanged?: () => unknown | Promise<unknown>

  /** Awaited after a confirmed mutation so hosts can update indexes precisely. */
  onFilesystemMutation?: (
    event: FilesystemMutationEvent,
  ) => void | Promise<void>

  /** Host attestation hook for v1 mutation overrides. Without it, external
   * mutation results remain conservatively unconfirmed. */
  verifyExternalMutation?: (params: {
    toolName: string
    callId: string
    result: FileMutationResultV1
  }) => boolean | Promise<boolean>

  fsSource?: Source<CodebuffFileSystem>
  spawnSource?: CodebuffSpawn | Promise<CodebuffSpawn>
  logger?: Logger

  /** Runtime-neutral Memory V2 configuration. Authority defaults from legacy mode (shadow when omitted). */
  memoryV2?: MemoryV2ClientConfig
  /** Host-prepared discovery for every actor. Supply an embedded source for virtual projects. */
  repositoryIntelligence?: RepositoryIntelligenceSource | false
  /** Host-owned disk engine. Custom filesystem and filtered views never use it. */
  sourceIndex?: SourceIndexController

  /** Overall wall-clock timeout for a single run, in milliseconds. When set,
   *  the returned promise settles with an error RunState if the run has not
   *  completed within this duration, so a silent network drop can no longer
   *  hang the caller forever. Default: disabled (undefined). The timer is
   *  unref'd so it won't keep a host process alive on its own; it still fires
   *  while the event loop is busy with the active run. */
  runTimeoutMs?: number
  /** Host-only defaults/caps for terminal execution; per-run settings override client/config policy. */
  terminalTimeoutPolicy?: TerminalTimeoutPolicy

  /** Same-process, clock-scoped parent deadline captured before asynchronous host
   * setup. This structural seed is not an authentication token. A relative
   * runTimeoutMs may narrow it; another SDK clock instance is refused. */
  runDeadline?: RootDeadlineSeed

  /**
   * P1-T3 backend seam. Optional pluggable execution backend for
   * `OpenbuffClient.run()`. When omitted, the in-process backend (today's
   * `run()`) is used and behavior is byte-identical to before. Supplying a
   * backend (e.g. `AcpRemoteBackend`) routes the run through it instead, so a
   * host can attach to a live `openbuff serve` session. Additive-optional.
   */
  backend?: import('./client/backend').ClientBackend

  /** P2-T2: append-only run-journal writer (see createRunJournal in
   *  @codebuff/agent-runtime/util/run-journal). Threaded into the agent
   *  runtime deps so the run loop journals tool_call/tool_result/step
   *  boundaries for crash-safe resume. Additive-optional: a run without it
   *  is byte-identical to today (no journaling occurs). */
  journalWriter?: JournalWriter

  /** P2-T2: run-journal reader threaded into the agent runtime deps so the
   *  existing guarded block in runAgentStep classifies/replays interrupted
   *  prior work, and so the §4c replay short-circuit reuses journaled tool
   *  results (keyed deterministically by toolName+input per P2-T2-DESIGN §5,
   *  never by the freshly-minted toolCallId). Additive-optional. */
  journalReader?: JournalReader

  /** Optional durable provider-request admission store. Capped policies fail closed when neither this nor a harness state directory is available. */
  requestAdmissionStore?: RequestAdmissionStore
}

export type FilesystemMutationEvent = {
  /** Present for registered actors of a local run using onRootRunRegistered. */
  owner?: Readonly<{ rootRunId: string; runId: string }>
  toolName: string
  callId: string
  operationId: string
  receiptId?: string
  workspaceRevision: number
  workspaceSnapshotId: string
  actions: Array<{
    action: 'create' | 'update' | 'delete' | 'move'
    path: string
    destinationPath?: string
    beforeHash: string | null
    afterHash: string | null
  }>
}

/** @deprecated Use `OpenbuffClientOptions` instead. Kept as a compatibility
 * alias so existing imports continue to resolve after the SDK rename. */
export type CodebuffClientOptions = OpenbuffClientOptions

export type ImageContent = {
  type: 'image'
  image: string // base64 encoded
  mediaType: string
}

export type TextContent = {
  type: 'text'
  text: string
}

export type MessageContent = TextContent | ImageContent

export type RunOptions = {
  agent: string | AgentDefinition
  prompt: string
  /** Require a currently supplied PLAN-compatible root and a read-only lineage for this turn. Host-only; never restored from prior run state. */
  runAuthority?: 'plan'
  /** Host-selected isolated review turn. It never continues or replaces previousRun. */
  advisoryReview?: AdvisoryReviewScope
  /** Attribution of the supplied code-reviewer definition; unmarked SDK definitions are custom. */
  advisoryReviewerSource?: 'bundled' | 'custom'
  /** Primary model for this run and its descendants; configured failover remains available. Never persists to the next turn. */
  model?: string
  /** Root-only JSON object result contract for this run. Does not persist to templates or descendants. */
  outputSchema?: Record<string, unknown>
  /** Content array for multimodal messages (text + images) */
  content?: MessageContent[]
  params?: Record<string, any>
  /** Optional single-use local control for the current turn. Not a new user turn. */
  steering?: RunSteering
  /** Host-only stream, scoped to an admitted retained worker, not the prompt callback. */
  handleDetachedWorkerText?: (agentId: string, text: string) => void
  /** Trusted host opt-in to attach verified browser artifact bytes to live tool-result events. */
  browserEvidenceDelivery?: 'inline'
  /** Optional host-owned session inbox shared across turns; not part of RunState. */
  coordination?: CoordinationPort
  /** Internal transport binding for native index retrieval only. */
  [queryIndexWorkspace]?: string
  /** Opaque one-use host-seeded prior verification summary; never part of params/model input. */
  verificationAdvisoryRef?: import('./services/verification/verification-advisory').VerificationAdvisoryReference
  /** Local host capabilities only; never accepted from a model or a spawn request. */
  verificationRepair?: VerificationRepairHost
  /** Host-only trusted absolute executable and rules pin for advisory indexed test discovery. */
  verificationDatalog?: { binaryPath: string; rulesSha256: string }
  /** Host-captured stable session for operator job attribution, not a stop grant. */
  workspaceSessionId?: string
  /** Opt-in host worktree Jobs capability; scope and stop grants are not model parameters. */
  workspaceAgentJobs?: WorkspaceAgentJobsAccess
  /** Exact local Lead capability, unavailable to linked workers or ACP peers. */
  workspaceManagedWorkers?: ManagedWorkerLeadPort
  /** Start a worker-owned accepted assignment. Its persisted prompt is authoritative. */
  coordinationTaskId?: string
  /** Preserve legacy native tool catalogs for hosts that did not negotiate an inbox. */
  agentCoordination?: boolean
  /** Host-provided context only; fresh runtime and tool authority are rebuilt. */
  servedConversation?: { previous?: ServedConversation; interrupted: boolean }
  previousRun?: RunState
  /** Explicit, host-selected PlanLink association. Never inferred from model or prompt text. */
  compactionPlanSession?: string
  /** Marks a host-generated PlanLink packet, not a new user-authored input. */
  contextPlannerInputOrigin?: 'user' | 'plan-link'
  /** Host override for the Base2 root planner. Defaults to configured mode, then active. */
  contextPlannerMode?: ContextPlannerMode
  /** Guarded current plan reader; only called for the registered root with a scoped explicit link. */
  readCompactionRecoveryPlan?: (session: string) => unknown | Promise<unknown>
  extraToolResults?: ToolMessage[]
  signal?: AbortSignal
  /** Local interactive hosts only. Acknowledge only after committing the button. */
  presentRenderUI?: PresentRenderUI
  costMode?: string
  /** Root-shared provider request policy. Explicit run policy overrides captured config; omitted defaults to config/legacy root cap/uncapped. */
  spending?: SpendingPolicy
  /** Extra key/values merged into each LLM request's `codebuff_metadata`.
   *  Used by hosts (e.g. the CLI) to forward client-scoped identifiers or
   *  provider-routing metadata that downstream adapters read from the request body. */
  extraCodebuffMetadata?: Record<string, string>

  /** Local SDK observer, called once after the current prompt's root actor is registered.
   * No root ID is reported for pre-registration failures; not forwarded to agents. */
  onRootRunRegistered?: (runId: string) => void

  /** P2-3: Mid-turn checkpoint callback. When provided, the main agent loop
   *  invokes it with a snapshot of `mainAgentState` after each step boundary,
   *  time-throttled (30s), so a crashed/killed session can resume mid-turn from
   *  the last checkpoint rather than losing all in-flight work. The host (CLI)
   *  supplies a writer that persists atomically (temp file + rename). Failures
   *  inside the callback are caught and logged by the loop — they never kill
   *  the run. */
  onCheckpoint?: (agentState: SessionState['mainAgentState']) => void

  /** Request exact interrupted-turn replay. Unverified prefixes are refused;
   * a separate turn using `previousRun` does not implicitly replay effects. */
  resumeInterruptedTurn?: boolean
}

function executionRefusalFromError(error: unknown): {
  executionRefusal?: import('@codebuff/common/tools/params/execution-refusal').ExecutionRefusal
} {
  const value =
    error && typeof error === 'object' && 'executionRefusal' in error
      ? error.executionRefusal
      : undefined
  const parsed = executionRefusalSchema.safeParse(value)
  return parsed.success ? { executionRefusal: parsed.data } : {}
}

function mcpProtocolError(error: McpError): {
  mcpError?: { code: number; data?: JSONValue }
} {
  if (!Number.isFinite(error.code)) return {}
  try {
    const serialized = JSON.stringify(error.data)
    return {
      mcpError: {
        code: error.code,
        ...(serialized === undefined
          ? {}
          : { data: JSON.parse(serialized) as JSONValue }),
      },
    }
  } catch {
    return { mcpError: { code: error.code } }
  }
}

const createAbortError = (signal?: AbortSignal) => {
  if (signal?.reason instanceof Error) {
    return signal.reason
  }
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

/**
 * `path.relative`-based containment, the convention used throughout this
 * codebase. `startsWith` is treated as a bug here: a sibling directory such as
 * `<configDir>-evil` shares the prefix but is NOT contained.
 */
function isPathInsideDirectory(directory: string, candidate: string): boolean {
  const relative = path.relative(
    path.resolve(directory),
    path.resolve(candidate),
  )
  return (
    relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
  )
}

/** Outcome of the ER-1 `readableRoots` trust gate. */
export type TrustedReadableRootsSelection = {
  /** Roots that may be registered with the external read allowlist. */
  trusted: string[]
  /**
   * How many ABSOLUTE roots were dropped for untrusted provenance. Reported as
   * a count only, never as paths: a user's home-directory paths are mildly
   * sensitive and the warning that carries this may be shared.
   */
  untrustedCount: number
}

/**
 * ER-1 trust gate for `readableRoots`, extracted as a PURE function so the
 * decision that lets a cloned repository allowlist credential directories is
 * directly testable (see `sdk/src/__tests__/model-provider.test.ts`).
 *
 * TRUSTED: the root's declaring config file lives inside `configDir`
 *   (user-owned). Always registered.
 * UNTRUSTED: declared anywhere else (project or ancestor `openbuff.json`), or
 *   with no recorded provenance at all — fail CLOSED and drop it unless
 *   `trustProjectRoots` (OPENBUFF_TRUST_PROJECT_READABLE_ROOTS=1) is set.
 *
 * Relative entries are dropped rather than guessed — the declaring config may
 * be a global file loaded from an unrelated directory, so anchoring to
 * `process.cwd()` could allowlist something the user never intended — and they
 * are NOT counted as untrusted, since nothing was refused on trust grounds.
 */
export function selectTrustedReadableRoots(params: {
  roots: readonly string[]
  sources: Record<string, string>
  configDir: string
  trustProjectRoots: boolean
}): TrustedReadableRootsSelection {
  const { roots, sources, configDir, trustProjectRoots } = params
  const trusted: string[] = []
  let untrustedCount = 0
  for (const root of roots) {
    if (!path.isAbsolute(root)) continue
    const sourceFile = sources[path.resolve(root)]
    if (sourceFile && isPathInsideDirectory(configDir, sourceFile)) {
      trusted.push(root)
      continue
    }
    if (trustProjectRoots) {
      trusted.push(root)
      continue
    }
    untrustedCount++
  }
  return { trusted, untrustedCount }
}

async function executeOverride<TInput, TV0Output, TV1Output>({
  override,
  input,
  signal,
  executionContext,
}: {
  override: OverrideDescriptor<TInput, TV0Output, TV1Output>
  input: TInput
  signal: AbortSignal
  executionContext?: ExecutionAdapterContext
}): Promise<TV0Output | TV1Output> {
  if (signal.aborted) {
    throw createAbortError(signal)
  }

  const execution: Promise<TV0Output | TV1Output> = (async () => {
    if (typeof override === 'function') {
      return override(input)
    }
    if (override.version === 'v1') {
      return override.execute(input, {
        abiVersion: 'v1',
        signal,
        execution: executionContext,
      })
    }
    return override.execute(input)
  })()

  return raceAgainstAbort(execution, signal)
}

function raceAgainstAbort<T>(
  execution: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal))
  }

  // A legacy v0 override may ignore cancellation. Racing it lets the native
  // scheduler unwind while deliberately suppressing any late self-reported
  // result. The external side effect remains unconfirmed by contract.
  const abort = new Promise<never>((_, reject) => {
    const rejectOnAbort = () => reject(createAbortError(signal))
    if (signal.aborted) {
      rejectOnAbort()
      return
    }
    signal.addEventListener('abort', rejectOnAbort, { once: true })
    void execution.then(
      () => signal.removeEventListener('abort', rejectOnAbort),
      () => signal.removeEventListener('abort', rejectOnAbort),
    )
  })

  return Promise.race([execution, abort])
}

/**
 * File moves recorded in the workspace journal, oldest-last, used to rebind
 * persisted task-memory evidence paths across sessions. Bounded defensively.
 */
export function collectWorkspaceMoves(
  workspaceJournal: Pick<WorkspaceJournalService, 'read'> | undefined,
): { from: string; to: string }[] {
  if (!workspaceJournal) return []
  try {
    const moves: { from: string; to: string }[] = []
    for (const record of workspaceJournal.read().changes) {
      for (const action of record.actions) {
        if (action.action === 'move' && action.path && action.destinationPath) {
          moves.push({ from: action.path, to: action.destinationPath })
        }
      }
    }
    return moves.slice(-64)
  } catch {
    return []
  }
}

/**
 * Post-run persistence gate for cross-session task memory. Persists whenever a
 * `cwd` is set and the run produced task memory, regardless of `output.type`:
 * cancelled and aborted runs always carry an `error` output, and gating on that
 * threw away everything a Ctrl-C'd session learned. This is safe because the
 * value is a committed `TaskMemoryV1` produced by `commitTaskMemory` from work
 * that actually happened, and `saveMergedTaskMemory` merges rather than
 * overwrites — so a partial session contributes what it learned instead of
 * discarding it. Do not restore an `output.type === 'error'` early return.
 * Failures log at debug and never propagate. Exported for tests.
 */
export async function persistRunTaskMemory(params: {
  cwd?: string
  terminalState: RunState
  priorMemory?: TaskMemoryV1
  /** Run filesystem so saves honor injected/virtual-fs hosts like hydration does. */
  fs?: CodebuffFileSystem
  logger?: { debug?: (obj: unknown, message: string) => void }
}): Promise<TaskMemoryV1 | undefined> {
  const { cwd, terminalState, priorMemory, logger } = params
  if (!cwd || !terminalState.sessionState?.mainAgentState.taskMemory) {
    return undefined
  }
  try {
    // Route store IO through the same resolved filesystem hydration used,
    // mirroring initialSessionState, so virtual-fs hosts keep .openbuff/memory
    // inside their abstraction instead of writing it to real disk.
    return await saveMergedTaskMemory({
      rootDir: cwd,
      runMemory: terminalState.sessionState.mainAgentState.taskMemory,
      priorMemory,
      fs: params.fs ? codebuffFsToNodePromises(params.fs) : undefined,
    })
  } catch (error) {
    logger?.debug?.({ error }, 'Failed to persist task memory')
    return undefined
  }
}

import { managedWorkspaceWorker, type ManagedWorkspaceWorkerRun } from './services/workspace-worker-run-policy'
import { advisoryReviewGap, advisoryReviewRoot, captureAdvisoryComparison, projectAdvisoryReview, selectAdvisoryReviewer, type AdvisoryReview, type AdvisoryReviewScope } from './services/advisory-review'
import { runScopedAuditHost, type ScopedAuditRequest, type ScopedAuditResult } from './services/scoped-audit'
import type { ManagedWorkerLeadPort } from '@codebuff/common/types/managed-workspace-workers'
const advisoryReviewBinding = Symbol('advisory-review-binding')
const auditWorkerSnapshot = Symbol('audit-worker-snapshot')
type ReviewBinding = Pick<AdvisoryReview, 'scope' | 'reviewer' | 'comparison'>
const ownedCoordinationTask = Symbol('owned-coordination-task')
type RunExecutionOptions = RunOptions &
  OpenbuffClientOptions & {
    apiKey: string
    fingerprintId: string
    [ownedCoordinationTask]?: CoordinationTaskCustody
    [managedWorkspaceWorker]?: ManagedWorkspaceWorkerRun
    [advisoryReviewBinding]?: ReviewBinding
    [auditWorkerSnapshot]?: HostConfigSnapshot
  }
type RunReturnType = RunState

/**
 * P3-T10: guards the once-per-process registration of the bundled exact
 * token providers (registerBundledExactTokenProviders in
 * @codebuff/agent-runtime/util/exact-token-providers). Flipped only once a
 * run actually finds the OPENBUFF_EXACT_TOKENS gate ON, so flag-off runs
 * leave it false — a later run that turns the gate on still registers —
 * while consecutive gated runs never repeat the dynamic import. The
 * provider module is itself idempotent; this guard only avoids redundant
 * import attempts.
 */
let exactTokenProvidersRegistrationAttempted = false

/** Capture a same-process deadline before awaiting host/client setup. */
export function captureRunDeadline(
  timeoutMs: number,
): Result<RootDeadlineSeed> {
  if (typeof timeoutMs !== 'number')
    return {
      ok: false,
      reason: 'invalid-context',
      cause: 'Run deadline duration must be a number',
    }
  const limit = executionLimitMs(timeoutMs)
  return limit.ok
    ? captureRootDeadline({ clock: executionClock, limit: limit.value })
    : limit
}

/** Native host-only composition. Each worker sees a single verified, data-only
 * packet and a captured provider snapshot, never a writable tool or history. */
export async function runScopedAudit(
  client: OpenbuffClientOptions & { apiKey: string; fingerprintId: string },
  request: ScopedAuditRequest,
): Promise<ScopedAuditResult> {
  return runScopedAuditHost(client, request, ({ snapshot, agent, prompt, signal }) => run({
    [auditWorkerSnapshot]: snapshot,
    apiKey: client.apiKey,
    fingerprintId: client.fingerprintId,
    agent, prompt, signal,
    runAuthority: 'plan',
    executionProfile: { ...defaultExecutionProfile, policy: 'read-only' },
    projectFiles: {}, knowledgeFiles: {}, userKnowledgeFiles: {},
    agentDefinitions: [], repositoryIntelligence: false, inheritEnv: false,
    maxAgentSteps: 2,
    logger: client.logger,
  }))
}

export async function run(options: RunExecutionOptions): Promise<RunState> {
  if (options.advisoryReview !== undefined) {
    const selection = selectAdvisoryReviewer(options.agentDefinitions, options.advisoryReviewerSource ?? 'custom')
    const binding: ReviewBinding = { scope: { ...options.advisoryReview }, reviewer: selection?.reviewer }
    if (options.signal?.aborted || !selection?.definition || options.fsSource !== undefined || options.projectFiles !== undefined) {
      const reason = options.signal?.aborted ? 'The advisory review was cancelled before dispatch.'
        : !selection ? 'No code-reviewer definition is available.'
        : !selection.definition ? 'The custom code-reviewer uses executable steps and cannot be admitted for this review.'
        : 'The advisory review needs the native Git workspace, not a virtual or custom filesystem.'
      const advisoryReview = advisoryReviewGap(binding, reason)
      return projectRunOutcomes({ output: { type: 'structuredOutput', value: advisoryReview }, advisoryReview }, {
        runOutcome: { termination: options.signal?.aborted ? 'cancelled' : 'completed' },
      })
    }
    // Deliberate allowlist: no continuation, callbacks for effects, MCP,
    // attachments, coordination, or mutable workspace services are inherited.
    const reviewed = await run({
      [advisoryReviewBinding]: binding,
      agent: advisoryReviewRoot,
      agentDefinitions: [selection.definition],
      prompt: 'Capture advisory review scope',
      cwd: options.cwd,
      hostConfiguration: options.hostConfiguration,
      apiKey: options.apiKey,
      fingerprintId: options.fingerprintId,
      logger: options.logger,
      model: options.model,
      env: options.env,
      inheritEnv: options.inheritEnv,
      spawnSource: options.spawnSource,
      signal: options.signal,
      runTimeoutMs: options.runTimeoutMs,
      runDeadline: options.runDeadline,
      spending: options.spending,
      requestAdmissionStore: options.requestAdmissionStore,
      executionProfile: options.executionProfile,
      nativeExecution: options.nativeExecution,
      recordExecution: options.recordExecution,
      filesystemPolicy: options.filesystemPolicy,
      projectFiles: {},
      knowledgeFiles: {},
      repositoryIntelligence: false,
      agentCoordination: false,
      maxMissingOutputRetries: 0,
      approvalMode: 'strict',
    })
    const advisoryReview = projectAdvisoryReview(reviewed, binding)
    return projectRunOutcomes({
      ...reviewed,
      sessionState: undefined,
      advisoryReview,
      output: reviewed.output.type === 'error' ? reviewed.output : { type: 'structuredOutput', value: advisoryReview },
      taskAcceptance: { status: 'unknown' },
    })
  }
  if (options.coordinationTaskId !== undefined) {
    const admitted = { ...options }
    const credentialsEnv = admitted.hostConfiguration?.environment ?? admitted.env ?? {}
    const configured = collectCredentialValues(credentialsEnv, Object.keys(credentialsEnv).filter(
      (key) => /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD)(?:$|_)/i.test(key),
    ))
    return runAssignedCoordinationTask({
      id: options.coordinationTaskId,
      port: admitted.agentCoordination === false || admitted.resumeInterruptedTurn ? undefined : admitted.coordination,
      signal: admitted.signal,
      credentials: admitted.apiKey ? [...configured, admitted.apiKey] : configured,
      execute: ({ id, token, prompt }, signal) => run({
        ...admitted,
        coordinationTaskId: undefined,
        prompt,
        content: undefined,
        signal,
        [ownedCoordinationTask]: { id, token },
      }),
    })
  }
  const admittedMemoryV2 =
    options.memoryV2 && Object.freeze({ ...options.memoryV2 })
  const memoryAuthorityMode = admittedMemoryV2
    ? getEffectiveMemoryAuthority(admittedMemoryV2).requested
    : undefined
  // Only authoritative supplied/static definitions at admission can opt in.
  // Neither resumed template JSON, later caller mutation nor model params is read.
  const admittedReadModes = new Map(
    [
      ...(options.agentDefinitions ?? []),
      ...(typeof options.agent === 'string' ? [] : [options.agent]),
    ].map((definition) => [
      definition.id,
      definition.programmaticConfig?.strictProjectReads === true,
    ]),
  )
  const strictProjectReadTemplateIds = new Set(
    [...admittedReadModes].flatMap(([id, strict]) => (strict ? [id] : [])),
  )
  const rootStrictProjectReads = strictProjectReadTemplateIds.has(
    typeof options.agent === 'string' ? options.agent : options.agent.id,
  )
  options = Object.freeze({
    ...options,
    memoryV2: admittedMemoryV2,
    customToolDefinitions: options.customToolDefinitions && [...options.customToolDefinitions],
    spending: options.spending && Object.freeze(cloneDeep(options.spending)),
    terminalTimeoutPolicy:
      options.terminalTimeoutPolicy &&
      Object.freeze({ ...options.terminalTimeoutPolicy }),
    env: options.env && Object.freeze({ ...options.env }),
    executionProfile:
      options.executionProfile &&
      Object.freeze({
        ...options.executionProfile,
        required: Object.freeze([...options.executionProfile.required]),
        ...(options.executionProfile.optional
          ? { optional: Object.freeze([...options.executionProfile.optional]) }
          : {}),
      }),
  })
  const { signal } = options

  if (signal?.aborted) {
    const abortError = createAbortError(signal)
    return projectRunOutcomes(
      {
        sessionState: options.previousRun?.sessionState,
        output: {
          type: 'error',
          message: abortError.message,
        },
      },
      {
        runOutcome: {
          termination: 'cancelled',
          cause: { code: 'run_cancelled', message: abortError.message },
        },
        taskAcceptance: { status: 'unknown' },
      },
    )
  }

  if (options.runAuthority !== undefined) {
    const id = typeof options.agent === 'string' ? options.agent : options.agent.id
    const definitions = options.agentDefinitions ?? []
    const index = definitions.findLastIndex((definition) => definition.id === id)
    const declaredRoot = typeof options.agent === 'string' ? definitions[index] : options.agent
    if (options.runAuthority !== 'plan' || declaredRoot?.programmaticConfig?.planOnly !== true) {
      const message = `PLAN was not admitted: ${id} has no current PLAN-compatible root definition. Choose a PLAN-compatible root or explicitly switch modes.`
      return projectRunOutcomes({ output: { type: 'error', message } }, {
        runOutcome: { termination: 'failed', cause: { code: 'plan_admission_refused', message } },
        taskAcceptance: { status: 'unknown' },
      })
    }
    // Snapshot the winning host definition before async setup or continuation.
    const root = cloneDeep(declaredRoot)
    propagateMCPConfigOrigins(declaredRoot.mcpServers, root.mcpServers)
    options = typeof options.agent === 'string'
      ? { ...options, agentDefinitions: definitions.map((def, i) => i === index ? root : def) }
      : { ...options, agent: root }
  }

  const readPlan = takeReadPlanExecution(options.agent)
  if (!readPlan && (typeof options.agent === 'string' ? options.agent : options.agent.id) === READ_PLAN_TEMPLATE_ID) {
    const message = 'Select the read adapter through runReplayableReads.'
    return projectRunOutcomes({ output: { type: 'error', message } }, {
      runOutcome: { termination: 'failed', cause: { code: 'replay_unavailable', message } },
    })
  }

  if (options.resumeInterruptedTurn) {
    const previous = options.previousRun
    const refusal = unverifiedRunReplayRefusal(
      options.journalReader,
      previous?.sessionState?.mainAgentState.runId,
    )
    // Diagnose the retained checkpoint without loading its generator,
    // acquiring resources, or refreshing its spending/identity snapshot.
    return projectRunOutcomes({
      sessionState: previous?.sessionState ? cloneDeep(previous.sessionState) : undefined,
      requestAdmission: previous?.requestAdmission ? cloneDeep(previous.requestAdmission) : undefined,
      output: { type: 'error', message: refusal.message },
    }, {
      runOutcome: { termination: 'failed', cause: { code: refusal.code, message: refusal.message } },
      taskAcceptance: { status: 'unknown' },
    })
  }

  const limit = executionLimitMs(options.runTimeoutMs)
  const clock = options.nativeExecution?.clock ?? executionClock
  const parent = options.runDeadline
  const parentShapeValid =
    parent === undefined ||
    (parent !== null &&
      typeof parent === 'object' &&
      parent.deadline !== null &&
      typeof parent.deadline === 'object' &&
      (parent.deadline.kind === 'finite' ||
        parent.deadline.kind === 'unbounded'))
  const capturedBoundary = !parentShapeValid
    ? {
        ok: false as const,
        reason: 'invalid-context' as const,
        cause: 'Invalid run deadline seed',
      }
    : limit.ok
      ? captureRootDeadline({
          clock,
          limit: limit.value,
          existingParent: parent,
        })
      : limit
  const boundary =
    capturedBoundary.ok &&
    capturedBoundary.value.deadline.kind === 'finite' &&
    capturedBoundary.value.deadline.expiresAtMs <=
      capturedBoundary.value.sampledAtMs
      ? {
          ok: false as const,
          reason: 'deadline-exhausted' as const,
          cause: 'Run deadline exhausted before setup',
        }
      : capturedBoundary
  const refusalState = (
    message: string,
    termination: RunOutcome['termination'],
    code: string,
    sessionState = options.previousRun?.sessionState,
  ) =>
    projectRunOutcomes(
      {
        sessionState: sessionState ? cloneDeep(sessionState) : undefined,
        output: { type: 'error', message },
      },
      {
        runOutcome: { termination, cause: { code, message } },
        taskAcceptance: { status: 'unknown' },
      },
    )
  if (!boundary.ok)
    return refusalState(
      boundary.cause,
      boundary.reason === 'deadline-exhausted'
        ? 'deadline_exhausted'
        : 'failed',
      `execution_${boundary.reason}`,
    )
  let runOutputSchema: Record<string, unknown> | undefined
  try {
    if (options.outputSchema !== undefined)
      runOutputSchema = captureRunOutputSchema(options.outputSchema).schema
  } catch (error) {
    return refusalState(
      error instanceof Error ? error.message : 'Invalid run output schema',
      'failed',
      'output_schema_unavailable',
    )
  }
  const timeoutPolicy = captureTerminalTimeoutPolicy(
    options.terminalTimeoutPolicy,
  )
  if (!timeoutPolicy.ok)
    return refusalState(
      timeoutPolicy.cause,
      'failed',
      'execution_invalid_context',
    )
  // Capture the absolute root deadline before this synchronous configuration read.
  const requestedRoot = path.resolve(options.cwd ?? '.')
  const inputs =
    options.hostConfiguration ??
    captureAmbientHostInputs({
      cwd: requestedRoot,
      projectRoot: requestedRoot,
      ...(options.trustProjectConfig === undefined
        ? {}
        : {
            projectTrust: options.trustProjectConfig
              ? ('trusted' as const)
              : ('untrusted' as const),
          }),
    })
  const pinnedAuditSnapshot = options[auditWorkerSnapshot]
  const captured = pinnedAuditSnapshot ? { status: 'complete' as const, snapshot: pinnedAuditSnapshot }
    : loadHostConfigSnapshot({ inputs, fs: options.configReadFs ?? nodeConfigReadFs })
  if (captured.status !== 'complete')
    return refusalState(
      captured.cause,
      'failed',
      'host_configuration_unavailable',
    )
  const selectedModel = withRunModelOverride(captured.snapshot, options.model)
  if (selectedModel.status !== 'complete')
    return refusalState(selectedModel.cause, 'failed', 'run_model_unavailable')
  const snapshot = selectedModel.snapshot
  if (
    options.cwd !== undefined &&
    requestedRoot !== snapshot.inputs.projectRoot
  )
    return refusalState(
      'Run cwd differs from the captured project root',
      'failed',
      'execution_invalid_context',
    )
  const configured = await configureHostExecution({
    snapshot,
    clock,
    boundary: boundary.value,
    signal,
    profile: options.executionProfile,
    nativeExecution: options.nativeExecution,
    spawnSource: options.spawnSource,
  })
  if (!configured.ok) {
    const result = refusalState(
      configured.cause,
      configured.reason === 'deadline-exhausted'
        ? 'deadline_exhausted'
        : configured.reason === 'cancelled'
          ? 'cancelled'
          : 'failed',
      `execution_${configured.reason}`,
    )
    return 'cleanup' in configured && configured.cleanup.length
      ? { ...result, executionCleanup: configured.cleanup }
      : result
  }
  const configuredExecution = configured.value
  let spawn: CodebuffSpawn = (command, args = [], spawnOptions) =>
    nodeSpawn(command, [...args], spawnOptions ?? {})
  let approvalResolver: HostExecutionOptions['resolveApprovalContext']
  let basisResolver: HostExecutionOptions['isCurrentBasis']
  let basisMismatchResolver: HostExecutionOptions['describeBasisMismatch']
  let activeSession: SessionState | undefined
  let activeRequestAdmission:
    | { store: RequestAdmissionStore; authorityId: string }
    | undefined
  let cancellationReady = false
  const completion = new AbortController()
  let disposeMcp: (() => Promise<void>) | undefined
  let flushRepositoryJournal: (() => Promise<void>) | undefined
  let releaseRepositoryRun: ((cleanupConfirmed: boolean) => Promise<void>) | undefined
  const detachedSettlements = new Set<Promise<unknown>>()
  const retainDetachedAgent = (settled: Promise<unknown>) => {
    detachedSettlements.add(settled)
    const release = () => { detachedSettlements.delete(settled) }
    void settled.then(release, release)
  }
  const services = createHostExecutionServices({
    snapshot,
    clock,
    boundary: boundary.value,
    nativeExecution: configuredExecution.nativeExecution,
    childInheritanceEnvironment: { ...snapshot.inputs.environment },
    env: options.env ? { ...options.env } : {},
    inheritEnv: options.inheritEnv,
    signal: signal
      ? AbortSignal.any([signal, completion.signal])
      : completion.signal,
    profile: configuredExecution.profile,
    terminalTimeoutPolicy: timeoutPolicy.value,
    spawn: (command, args, spawnOptions) => spawn(command, args, spawnOptions),
    credentials: options.credentials,
    record: options.recordExecution,
    approvalMode: options.approvalMode,
    requestApproval: options.requestApproval,
    resolveApprovalContext: (input) =>
      approvalResolver?.(input) ?? Promise.resolve(undefined),
    isCurrentBasis: (correlation) =>
      correlation.kind !== 'action' || basisResolver?.(correlation) === true,
    describeBasisMismatch: (correlation) =>
      basisMismatchResolver?.(correlation) ?? 'Action basis changed',
  })
  if (!services.ok) {
    configuredExecution.close()
    const result = refusalState(
      services.cause,
      services.reason === 'deadline-exhausted'
        ? 'deadline_exhausted'
        : services.reason === 'cancelled'
          ? 'cancelled'
          : 'failed',
      `execution_${services.reason}`,
    )
    return configuredExecution.cleanup.length
      ? { ...result, executionCleanup: configuredExecution.cleanup }
      : result
  }
  const hostServices = services.value
  let finalizedRootOutcome: RunOutcome | undefined
  const resolveRootOutcome = (outcome: RunOutcome): RunOutcome => {
    if (finalizedRootOutcome) return finalizedRootOutcome
    const remaining = hostServices.execution.remainingMs(
      hostServices.rootLifetime,
    )
    // An action's timer can fire before the root's timer in the same turn.
    // Consult the registered root deadline; caller cancellation keeps priority.
    const exhausted = hostServices.rootSignal.aborted
      ? isExecutionDeadlineSignal(hostServices.rootSignal)
      : remaining.ok
        ? remaining.value === 0
        : remaining.reason === 'deadline-exhausted'
    if (hostServices.rootSignal.aborted || exhausted) {
      const message = exhausted
        ? options.runTimeoutMs === undefined
          ? 'Run deadline exhausted'
          : `Run timed out after ${options.runTimeoutMs}ms`
        : createAbortError(hostServices.rootSignal).message
      outcome = {
        termination: exhausted ? 'deadline_exhausted' : 'cancelled',
        cause: {
          code: exhausted ? 'run_deadline_exhausted' : 'run_cancelled',
          message,
          origin: exhausted ? 'deadline' : runCancellationOrigin(options.signal),
        },
      }
    }
    // Freeze selection before the runtime publishes its terminal journal event.
    finalizedRootOutcome = outcome
    return outcome
  }
  // Workspace discovery stays opt-in; session metadata uses the captured root.
  const capturedOptions = {
    ...options,
    outputSchema: runOutputSchema,
    executionProfile: configuredExecution.profile,
    nativeExecution: configuredExecution.nativeExecution,
    ...(configuredExecution.spawn
      ? { spawnSource: configuredExecution.spawn }
      : {}),
    approvalMode: hostServices.approvalMode,
    cwd:
      options.cwd !== undefined || options.hostConfiguration !== undefined
        ? snapshot.inputs.projectRoot
        : undefined,
    skillsDir:
      options.skillsDir === undefined
        ? undefined
        : path.resolve(snapshot.inputs.invocationCwd, options.skillsDir),
    env: options.env ? { ...options.env } : undefined,
    signal: hostServices.rootSignal,
  }
  let result: RunState | undefined
  let executionCleanup: NonNullable<RunState['executionCleanup']> = []
  const finishResources = async () => {
    completion.abort(new Error('Run execution scope completed'))
    const firstEvent = hostServices.events[0]
    const hostContextId = firstEvent
      ? 'facts' in firstEvent
        ? firstEvent.facts.hostContextId
        : firstEvent.hostContextId
      : ''
    const cleanup = (
      await Promise.all([
        joinNodeScopeCleanup(hostContextId),
        joinNativeScopeCleanup(hostContextId),
      ])
    ).flat()
    executionCleanup = Object.freeze([
      ...configuredExecution.cleanup,
      ...cleanup,
    ])
    configuredExecution.close()
    if (cleanup.some((result) => result.status !== 'complete')) {
      options.logger?.warn(
        { cleanup },
        'Run-owned process cleanup remains unconfirmed',
      )
    }
    try {
      await disposeMcp?.()
    } catch (error) {
      options.logger?.warn({ error }, 'Run-owned MCP cleanup failed')
    }
    try {
      await flushRepositoryJournal?.()
    } catch (error) {
      options.logger?.warn({ error }, 'Native run journal acknowledgement remains unconfirmed')
    }
    if (releaseRepositoryRun) {
      const release = releaseRepositoryRun
      const releaseWhenSettled = async () => {
        while (detachedSettlements.size) await Promise.allSettled([...detachedSettlements])
        await release(cleanup.every(result => result.status === 'complete'))
      }
      const settled = releaseWhenSettled().catch(error => options.logger?.warn({ error }, 'Repository cutover holder remains enrolled'))
      if (!detachedSettlements.size) await settled
    }
  }
  try {
    const execution = withFilesystemSandbox(
      snapshot.sandboxPolicy,
      () => withRepositoryAuthoritySocket(
        capturedOptions.repositoryAuthoritySocket ?? snapshot.inputs.environment.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET,
        () => runOnce(capturedOptions, {
          readPlan,
          snapshot,
          hostServices,
          memoryAuthorityMode,
          strictProjectReadTemplateIds,
          rootStrictProjectReads,
          setSpawn: (value) => {
            spawn = value
          },
          profileExplicitlySelected: configuredExecution.profile !== undefined,
          setApprovalResolver: (value) => {
            approvalResolver = value
          },
          setBasisResolver: (value, describe) => {
            basisResolver = value
            basisMismatchResolver = describe
          },
          onSessionReady: (value) => {
            activeSession = value
          },
          onRequestAdmissionReady: (value) => {
            activeRequestAdmission = value
          },
          onCancellationReady: () => {
            cancellationReady = true
          },
          onMcpReady: (value) => {
            disposeMcp = value
          },
          onRepositoryJournalReady: (value) => {
            flushRepositoryJournal = value
          },
          onRepositoryRunReady: (value) => {
            releaseRepositoryRun = value
          },
          retainDetachedAgent,
          resolveRunOutcome: ({ ancestorRunIds, outcome }) =>
            ancestorRunIds.length === 0 ? resolveRootOutcome(outcome) : outcome,
        }),
      ),
      {
        projectRoot: snapshot.inputs.projectRoot,
        readPolicyToken: hostServices.readPolicy,
      },
    )
    result = await raceAgainstAbort(execution, hostServices.rootSignal).catch(
      async (error) => {
        if (!hostServices.rootSignal.aborted || !cancellationReady) throw error
        // Startup dependencies remain abortable. Once the runtime owns
        // cancellation, wait for its tools, callbacks and cleanup to settle so
        // the public result retains their final history and action outcomes.
        const state = await execution
        const runOutcome = resolveRootOutcome(
          state.runOutcome ?? { termination: 'cancelled' },
        )
        const interrupted =
          runOutcome.termination === 'cancelled' ||
          runOutcome.termination === 'deadline_exhausted'
        return projectRunOutcomes(
          {
            ...state,
            ...(interrupted
              ? {
                  output: {
                    type: 'error' as const,
                    message:
                      runOutcome.cause?.message ?? 'Run cancelled by user',
                  },
                }
              : {}),
          },
          {
            runOutcome,
            ...(interrupted
              ? { taskAcceptance: { status: 'unknown' as const } }
              : {}),
          },
        )
      },
    )
  } catch (error) {
    const exhausted = isExecutionDeadlineSignal(hostServices.rootSignal)
    const message = exhausted
      ? options.runTimeoutMs === undefined
        ? 'Run deadline exhausted'
        : `Run timed out after ${options.runTimeoutMs}ms`
      : error instanceof Error
        ? error.message
        : String(error)
    result = refusalState(
      message,
      exhausted
        ? 'deadline_exhausted'
        : hostServices.rootSignal.aborted
          ? 'cancelled'
          : 'failed',
      exhausted
        ? 'run_deadline_exhausted'
        : hostServices.rootSignal.aborted
          ? 'run_cancelled'
          : 'run_setup_failed',
      activeSession,
    )
  } finally {
    if (result?.runOutcome?.termination === 'completed' && !hostServices.rootSignal.aborted && detachedSettlements.size) {
      // The turn and its journal caller may finish, but a journal-owned child
      // still uses the captured host resources. The original caller signal
      // and deadline remain effective; normal completion is not cancellation.
      executionCleanup = Object.freeze([...configuredExecution.cleanup])
      void (async () => {
        while (detachedSettlements.size) await Promise.allSettled([...detachedSettlements])
        await finishResources()
      })().catch(error => options.logger?.warn({ error }, 'Detached agent resources failed to close'))
    } else {
      await finishResources()
    }
  }
  if (activeRequestAdmission) {
    try {
      result = {
        ...result,
        requestAdmission: activeRequestAdmission.store.snapshot(
          activeRequestAdmission.authorityId,
        ),
      }
    } catch (error) {
      const message = `Request admission snapshot is unavailable: ${
        error instanceof Error ? error.message : String(error)
      }`
      result = projectRunOutcomes(
        {
          ...result,
          output: { type: 'error', message },
        },
        {
          runOutcome: {
            termination: 'failed',
            cause: { code: 'request_admission_unavailable', message },
          },
          taskAcceptance: { status: 'unknown' },
        },
      )
    }
  }
  return executionCleanup.length ? { ...result, executionCleanup } : result
}

type RunHostBootstrap = {
  readPlan?: ReadPlanExecution
  memoryAuthorityMode?: MemoryAuthorityMode
  retainDetachedAgent: NonNullable<AgentRuntimeDeps['retainDetachedAgent']>
  resolveRunOutcome: NonNullable<AgentRuntimeDeps['resolveRunOutcome']>
  snapshot: HostConfigSnapshot
  hostServices: RunHostServices
  profileExplicitlySelected: boolean
  strictProjectReadTemplateIds: ReadonlySet<string>
  rootStrictProjectReads: boolean
  setSpawn(spawn: CodebuffSpawn): void
  setApprovalResolver(
    resolver: NonNullable<HostExecutionOptions['resolveApprovalContext']>,
  ): void
  setBasisResolver(
    resolver: NonNullable<HostExecutionOptions['isCurrentBasis']>,
    describe?: HostExecutionOptions['describeBasisMismatch'],
  ): void
  onSessionReady(state: SessionState): void
  onRequestAdmissionReady(value: {
    store: RequestAdmissionStore
    authorityId: string
  }): void
  onCancellationReady(): void
  onMcpReady(dispose: () => Promise<void>): void
  onRepositoryJournalReady(flush: () => Promise<void>): void
  onRepositoryRunReady(release: (cleanupConfirmed: boolean) => Promise<void>): void
}

async function runOnce(
  {
    apiKey,
    fingerprintId,
    runAuthority,

    cwd,
    skillsDir,
    repositoryAuthoritySocket,
    projectFiles,
    projectContextMode: requestedProjectContextMode,
    knowledgeFiles,
    userKnowledgeFiles,
    agentDefinitions,
    mcpServers,
    maxAgentSteps = MAX_AGENT_STEPS_DEFAULT,
    // No default: omitted means unlimited missing-output retries, mirroring
    // the runtime knob's undefined → unlimited contract.
    maxMissingOutputRetries,
    env,
    inheritEnv = true,
    harnessStateDir,
    approvalReceiptIds = [],
    approvalMode = 'balanced',
    requestApproval,
    runTimeoutMs,

    handleEvent,
    handleStreamChunk,
    presentRenderUI,

    fileFilter,
    filesystemPolicy,
    overrideTools,
    customToolDefinitions,
    onFilesChanged,
    onFilesystemMutation,
    verifyExternalMutation,

    fsSource,
    spawnSource,
    logger,
    memoryV2,
    repositoryIntelligence,
    sourceIndex: hostSourceIndex,
    journalWriter: journalProjection,
    journalReader,
    requestAdmissionStore,
    nativeExecution,

    agent,
    outputSchema,
    prompt,
    content,
    params,
    previousRun,
    compactionPlanSession,
    contextPlannerInputOrigin,
    contextPlannerMode: requestedContextPlannerMode,
    readCompactionRecoveryPlan,
    extraToolResults,
    signal,
    costMode,
    spending,
    extraCodebuffMetadata,
    onRootRunRegistered,
    onCheckpoint,
    resumeInterruptedTurn,
    steering,
    handleDetachedWorkerText,
    browserEvidenceDelivery,
    coordination,
    [queryIndexWorkspace]: transportIndexWorkspace,
    workspaceSessionId,
    verificationAdvisoryRef,
    verificationRepair,
    verificationDatalog,
    workspaceAgentJobs,
    workspaceManagedWorkers,
    [ownedCoordinationTask]: taskCustody,
    [managedWorkspaceWorker]: managedWorker,
    [advisoryReviewBinding]: reviewBinding,
    [auditWorkerSnapshot]: pinnedAuditWorker,
    agentCoordination,
    servedConversation,
  }: RunExecutionOptions,
  host: RunHostBootstrap,
): Promise<RunState> {
  const { snapshot, hostServices } = host
  const base2Definition = typeof agent === 'string'
    ? agentDefinitions?.findLast((definition) => definition.id === agent)
    : agent
  const base2Root = base2Definition?.programmaticConfig?.base2TurnContext === true
  if (!previousRun && verificationAdvisoryRef && workspaceSessionId && base2Root) {
    const advisory = consumeVerificationAdvisory({
      reference: verificationAdvisoryRef,
      projectRoot: snapshot.inputs.projectRoot,
      sessionId: workspaceSessionId,
    })
    if (advisory) {
      prompt = `${prompt}\n\nHOST-CAPTURED VERIFICATION CONTEXT — advisory only:\n${JSON.stringify(advisory)}\nThis historical summary is not a check for this turn, does not satisfy a gate, and cannot authorize source edits or publication. Inspect current source and evidence independently.`
    }
  }
  const selectedMemoryAuthority = host.memoryAuthorityMode
  const contextCwd = snapshot.inputs.projectRoot
  const hostEnvironment = snapshot.inputs.environment
  const homeDir =
    !reviewBinding && snapshot.inputs.home.kind === 'path'
      ? path.resolve(snapshot.inputs.invocationCwd, snapshot.inputs.home.path)
      : null
  const includeGlobalSkills = !pinnedAuditWorker && !reviewBinding && snapshot.inputs.globals.kind === 'directory'
  // N02: project skills reach fileContext only for a trusted project.
  const includeProjectSkills =
    !pinnedAuditWorker && !reviewBinding && snapshot.loaded.projectTrust?.status === 'trusted'
  const loadedProviderConfig = getCapturedProviderConfig(snapshot)
  if (requestedContextPlannerMode !== undefined && !contextPlannerModes.includes(requestedContextPlannerMode)) {
    throw new Error('Invalid context planner mode: choose legacy, shadow, or active.')
  }
  const contextPlannerMode: ContextPlannerMode = host.readPlan || host.rootStrictProjectReads ? 'legacy'
    : requestedContextPlannerMode ?? loadedProviderConfig.config.contextPlanner ?? 'active'
  const capturedHookConfiguration: CapturedHookConfiguration = Object.freeze({
    autoFileChangeHooks:
      !managedWorker && loadedProviderConfig.config.autoFileChangeHooks === true,
    fileChangeHooks: Object.freeze(
      (managedWorker ? [] : loadedProviderConfig.config.fileChangeHooks).map((hook) =>
        Object.freeze({ ...hook }),
      ),
    ),
  })
  const diagnosticPreflightEnabled =
    isDiagnosticPreflightEnabled(hostEnvironment)
  // P3-T10: register the bundled OpenAI-family exact tokenizers when the
  // OPENBUFF_EXACT_TOKENS gate is on. This is the FIRST thing the run does
  // so no token count in the run can precede registration, and the dynamic
  // import below is the ONLY import of the provider module — and therefore
  // of tiktoken's WASM — so a flag-off run never loads it and token counting
  // stays byte-identical (the gpt-tokenizer estimator). The gate uses the
  // same truthy-set rule as the counter's per-call gate in
  // @codebuff/agent-runtime/util/token-counter and is read from the raw
  // process env through the same accessor the other OPENBUFF_* trust flags
  // use, so the seam and the counter agree on when the providers are live.
  // Once-per-process via the module-level guard; a registration failure is
  // logged and degrades to the estimator (the seam's own fallback) instead
  // of failing the run.
  if (!exactTokenProvidersRegistrationAttempted) {
    const exactTokensEnv = hostEnvironment.OPENBUFF_EXACT_TOKENS
    if (
      exactTokensEnv !== undefined &&
      /^(1|true|yes|on)$/i.test(exactTokensEnv.trim())
    ) {
      exactTokenProvidersRegistrationAttempted = true
      try {
        const { registerBundledExactTokenProviders } =
          await import('@codebuff/agent-runtime/util/exact-token-providers')
        registerBundledExactTokenProviders()
      } catch (error) {
        logger?.warn(
          { error },
          'Exact token provider registration failed; keeping the estimator',
        )
      }
    }
  }
  const resolvedHarnessStateDir = pinnedAuditWorker || reviewBinding ? undefined :
    harnessStateDir !== undefined
      ? path.resolve(snapshot.inputs.invocationCwd, harnessStateDir)
      : snapshot.configDir
        ? path.join(snapshot.configDir, 'state', 'harness')
        : undefined
  let spawn: CodebuffSpawn
  if (spawnSource !== undefined) {
    spawn = await raceAgainstAbort(
      Promise.resolve(spawnSource),
      hostServices.rootSignal,
    )
    if (typeof spawn !== 'function')
      throw new ExecutionRefusalError({
        ok: false,
        reason: 'invalid-context',
        cause: 'Injected spawn dependency is not callable',
      })
  } else {
    spawn = (command, args = [], spawnOptions) =>
      nodeSpawn(command, [...args], spawnOptions ?? {})
  }
  host.setSpawn(spawn)
  hostServices.rootSignal.throwIfAborted()
  if (reviewBinding) {
    // This user-requested host operation uses fixed, helper-disabled Git
    // argv. The delegated agent itself gets no Git or workspace tools.
    const operation = hostServices.directScope.operation({ mode: 'user' })
    if (!operation.ok) throw new ExecutionRefusalError(operation)
    const captured = await captureAdvisoryComparison({
      cwd: contextCwd, scope: reviewBinding.scope, executionContext: operation.value,
      signal: hostServices.rootSignal, environment: { ...hostEnvironment, ...env },
    })
    if (typeof captured === 'string') {
      const advisoryReview = advisoryReviewGap(reviewBinding, captured)
      return projectRunOutcomes({ advisoryReview, output: { type: 'structuredOutput', value: advisoryReview } }, {
        runOutcome: await host.resolveRunOutcome({ runId: 'scoped-advisory-review', ancestorRunIds: [], outcome: { termination: 'completed' } }),
      })
    }
    reviewBinding.comparison = captured.comparison
    prompt = captured.prompt
    // Suppress automatic startup Git probes, workspace journals and recovery.
    // Host identity and provider routing still use the captured contextCwd.
    cwd = undefined
  }
  let fs: CodebuffFileSystem
  let brokerRecoveryBlocked = false
  const boundRepository = fsSource === undefined && cwd !== undefined && await hasRepositoryAuthorityBinding(cwd)
  const selectedAuthoritySocket = repositoryAuthoritySocket ??
    (boundRepository ? hostEnvironment.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET : undefined)
  const managedRepository = fsSource === undefined && cwd !== undefined &&
    (boundRepository || selectedAuthoritySocket !== undefined)
  if (managedRepository && (!selectedAuthoritySocket || !resolvedHarnessStateDir))
    throw new RepositoryAuthorityUnavailable('this workspace requires its trusted daemon socket and harness state directory')
  const nativeRepositoryWriter = managedRepository && cwd && selectedAuthoritySocket
    ? await NativeRepositoryWriter.select(cwd, selectedAuthoritySocket)
    : undefined
  if (cwd && selectedAuthoritySocket && managedRepository && !nativeRepositoryWriter) {
    const release = await enrollTsRepositoryRun(cwd, selectedAuthoritySocket)
    if (hostServices.rootSignal.aborted) {
      await release(true)
      hostServices.rootSignal.throwIfAborted()
    }
    host.onRepositoryRunReady(release)
  }
  if (nativeRepositoryWriter && cwd && resolvedHarnessStateDir && selectedAuthoritySocket) {
    await requireImportedLegacyTransactions(cwd, resolvedHarnessStateDir, selectedAuthoritySocket)
  }
  if (fsSource !== undefined) {
    const fsSourceValue = typeof fsSource === 'function' ? fsSource() : fsSource
    fs = await fsSourceValue
  } else if (nativeRepositoryWriter) {
    fs = createNodeFileSystem({ nativeRepositoryWriter })
  } else if (cwd && resolvedHarnessStateDir) {
    try {
      const mutationBroker = await WorkspaceMutationBroker.create({
        cwd,
        stateDir: resolvedHarnessStateDir,
        executionContext: hostServices.bootstrap,
        sandboxPolicy: snapshot.sandboxPolicy,
        repositoryAuthoritySocket: selectedAuthoritySocket,
      })
      fs = createNodeFileSystem({ mutationBroker })
    } catch (error) {
      if (managedRepository || isExecutionRefusalError(error)) throw error
      brokerRecoveryBlocked =
        error instanceof WorkspaceMutationBrokerRecoveryError
      logger?.warn(
        { error },
        'Workspace mutation broker unavailable; guarded mutations will fail closed',
      )
      fs = createNodeFileSystem()
    }
  } else {
    fs = createNodeFileSystem()
  }
  hostServices.rootSignal.throwIfAborted()
  fs = bindHostFileSystem(fs, hostServices.readPolicy)
  const admittedRootReadPolicy = host.rootStrictProjectReads
    ? deriveProjectOnlyReadPolicy(hostServices.readPolicy)
    : hostServices.readPolicy
  const admittedRootReadFileSystem =
    admittedRootReadPolicy === fs.hostReadPolicy
      ? fs
      : bindHostFileSystem(fs, admittedRootReadPolicy)
  const contextSpawn: CodebuffSpawn = host.rootStrictProjectReads
    ? () => {
        throw new Error(
          'Strict project bootstrap process reads are unavailable',
        )
      }
    : spawn

  // Read-only work can continue if reconciliation is blocked. Never cache a
  // clean result: an interrupted group can appear after startup, and a later
  // tool call or run must be able to retry it.
  let intentLog: TransactionIntentLog | undefined
  if (cwd && resolvedHarnessStateDir && !nativeRepositoryWriter) {
    intentLog = createTransactionIntentLogForWorkspace({
      stateDir: resolvedHarnessStateDir,
      cwd,
    })
    if (!brokerRecoveryBlocked && !host.rootStrictProjectReads) {
      try {
        await recoverAndRevertInterruptedTransactions({
          intentLog,
          cwd,
          fs,
          logger,
        })
      } catch (error) {
        logger?.warn(
          { error },
          'Transaction recovery could not finish at startup',
        )
      }
    }
  }
  // Audit fix (B): production diagnostic-delta preflight wiring. The runner
  // executes diagnostic commands as argv arrays over this run's child-process
  // seam (never a shell), and the injector is fail-open. The
  // OPENBUFF_DIAGNOSTIC_PREFLIGHT flag check lives inside runFileChangeHooks,
  // so passing the injector unconditionally keeps flag-off behavior
  // byte-identical.
  // One retained baseline per run, scoped to a confirmed mutation's postimage.
  let diagnosticBaselineEpoch = 0
  let pendingDiagnosticBaseline:
    | {
        capture: DiagnosticCapture
        cwd: string
        files: string[]
        mutationCallId: string
        workspaceRevision: number
        workspaceSnapshotId: string
        afterHashes: Record<string, string | null>
        invalidReason?: string
      }
    | undefined
  const diagnosticDeltaHook = createDiagnosticDeltaHook({
    spawn,
    deltaMode:
      hostEnvironment.OPENBUFF_DIAGNOSTIC_DELTA_MODE?.toLowerCase() === 'strict'
        ? 'strict'
        : 'tolerant',
    getBaseline: async ({ files, cwd: hookCwd, signal: hookSignal }) => {
      const pending = pendingDiagnosticBaseline
      if (!pending) return undefined
      const workspace = sessionState.mainAgentState.workspaceState
      const requested = diagnosticFileSet(hookCwd, files)
      if (
        !pending.invalidReason &&
        (path.resolve(hookCwd) !== pending.cwd ||
          workspace?.revision !== pending.workspaceRevision ||
          workspace?.snapshotId !== pending.workspaceSnapshotId ||
          requested.length !== pending.files.length ||
          requested.some((file, index) => file !== pending.files[index]) ||
          !(await diagnosticPostimageMatches({
            fs,
            hashes: pending.afterHashes,
            signal: hookSignal,
          })))
      ) {
        pending.invalidReason = 'baseline_postimage_or_scope_unverified'
      }
      if (pending.invalidReason) {
        return {
          ...pending.capture,
          coverage: {
            ...pending.capture.coverage,
            status: 'unknown' as const,
            unobservedFiles: [...pending.capture.coverage.requestedFiles],
            reasons: [
              ...pending.capture.coverage.reasons,
              pending.invalidReason,
            ],
          },
        }
      }
      return pending.capture
    },
  })
  // Audit fix (D): the pre-edit baseline capture below runs through the SAME
  // argv-array child-process seam (its own stateless adapter instance — the
  // runner holds no state), bounded exactly like the hook's own captures.
  const diagnosticBaselineRunner = createDiagnosticCommandRunner({ spawn })
  const preparedContent = wrapContentForUserMessage(content)

  // Per-run client session id (also the trusted process-job owner session).
  const promptId = managedWorker?.runId ?? host.readPlan?.original?.userInputId ?? Math.random().toString(36).substring(2, 15)

  // Init session state
  let agentId
  if (typeof agent !== 'string') {
    // cloneDeep, deliberately NOT the platform's structuredClone: an
    // AgentDefinition carries non-cloneable members — notably the `handleSteps`
    // generator function — and structuredClone throws DataCloneError on any
    // function value, whereas cloneDeep copies the object graph and preserves
    // them. lodash is therefore a deliberate RUNTIME dependency of this shipped
    // module (declared in sdk/package.json dependencies), not a convenience
    // import a built-in could replace.
    const clonedDefs = agentDefinitions ? cloneDeep(agentDefinitions) : []
    clonedDefs.forEach((definition, index) => {
      propagateMCPConfigOrigins(
        agentDefinitions?.[index].mcpServers,
        definition.mcpServers,
      )
    })
    agentDefinitions = [...clonedDefs, agent]
    agentId = agent.id
  } else {
    agentId = agent
  }
  // Match the supplied template registry's last declaration rather than an ID
  // prefix or saved prompt. Arbitrary/discovered agents retain symbol context.
  const declaredRoot = agentDefinitions?.findLast((definition) => definition.id === agentId)
  const projectContextMode = requestedProjectContextMode ?? (
    !host.readPlan && !host.rootStrictProjectReads && declaredRoot?.programmaticConfig?.base2TurnContext === true
      ? 'paths'
      : undefined
  )
  const journalWriter = nativeRepositoryWriter && cwd && selectedAuthoritySocket && journalProjection && !host.readPlan
    ? createRepositoryRunJournal({
        root: await canonicalRepositoryPath(cwd), socketPath: selectedAuthoritySocket, projection: journalProjection,
      })
    : journalProjection
  if (journalWriter !== journalProjection && journalWriter?.flush) host.onRepositoryJournalReady(journalWriter.flush)
  const nativeWorkspaceJournal = nativeRepositoryWriter && cwd && selectedAuthoritySocket
    ? await NativeWorkspaceJournalService.create({ cwd: await canonicalRepositoryPath(cwd), socketPath: selectedAuthoritySocket })
    : undefined
  let workspaceJournal: WorkspaceJournalService | NativeWorkspaceJournalService | undefined =
    nativeWorkspaceJournal ?? (cwd && resolvedHarnessStateDir
      ? await WorkspaceJournalService.create({
          rootDir: resolvedHarnessStateDir,
          cwd,
          executionContext: hostServices.bootstrap,
        }).catch((error) => {
          if (isExecutionRefusalError(error)) throw error
          logger?.warn(
            { error },
            'Workspace journal unavailable; continuing without a persisted journal',
          )
          return undefined
        })
      : undefined)
  // Moves recorded by prior sessions rebind persisted evidence paths during
  // task-memory hydration inside initialSessionState below.
  const persistedWorkspaceMoves = collectWorkspaceMoves(workspaceJournal)

  let sessionState: SessionState
  if (previousRun?.sessionState) {
    // applyOverridesToSessionState handles deep cloning and applying any provided overrides
    sessionState = await applyOverridesToSessionState(
      cwd,
      previousRun.sessionState,
      {
        contextCwd,
        homeDir,
        includeGlobalSkills,
        includeProjectSkills,
        skillsDir,
        knowledgeFiles,
        userKnowledgeFiles,
        agentDefinitions,
        customToolDefinitions,
        projectFiles,
        projectContextMode,
        maxAgentSteps,
      },
      { fs: admittedRootReadFileSystem, logger },
    )
  } else {
    // No previous run, so create a fresh session state
    const startup = hostServices.directOperation()
    if (!startup.ok) throw new ExecutionRefusalError(startup)
    sessionState = await initialSessionState({
      cwd,
      contextCwd,
      homeDir,
      includeGlobalSkills,
      includeProjectSkills,
      skillsDir,
      knowledgeFiles,
      userKnowledgeFiles,
      agentDefinitions,
      customToolDefinitions,
      projectFiles,
      projectContextMode,
      maxAgentSteps,
      fs: admittedRootReadFileSystem,
      spawn: contextSpawn,
      executionContext: startup.value.executionContext,
      logger,
      workspaceMoves: persistedWorkspaceMoves,
    })
  }
  // An opted-in descriptor is hidden even if another supplied or retained
  // template tries to declare its name on the model surface. No callback or
  // grant is recoverable from the serialized descriptor.
  const tmuxPlayback = ownedTmuxPlayback(customToolDefinitions)
  const tmuxModelExposed = tmuxPlayback && Object.values(sessionState.fileContext.agentTemplates ?? {})
    .some((template) => template.toolNames?.includes(tmuxPlaybackToolName))
  if (tmuxModelExposed || !customToolDefinitions?.some(({ toolName }) => toolName === tmuxPlaybackToolName))
    delete sessionState.fileContext.customToolDefinitions?.[tmuxPlaybackToolName]
  // Merge and parse may consult saved definitions for other agents; this turn's
  // root must still carry the captured marker into the runtime dispatch guard.
  if (runAuthority === 'plan' && sessionState.fileContext.agentTemplates?.[agentId]?.programmaticConfig?.planOnly !== true) {
    throw new Error(`PLAN was not admitted: ${agentId} lost its read-only runtime policy during setup.`)
  }
  const recoveryWorkspace = cwd ? path.resolve(cwd) : undefined
  if (compactionPlanSession !== undefined) {
    if (!recoveryWorkspace || !isValidPlanSlug(compactionPlanSession)) throw new Error('Compaction recovery requires an explicit valid plan slug and workspace.')
    sessionState.compactionPlan = { workspace: recoveryWorkspace, session: compactionPlanSession }
  } else if (sessionState.compactionPlan && (
    sessionState.compactionPlan.workspace !== recoveryWorkspace ||
    typeof sessionState.compactionPlan.session !== 'string' ||
    !isValidPlanSlug(sessionState.compactionPlan.session)
  )) delete sessionState.compactionPlan
  const recoveryPlan = sessionState.compactionPlan?.session
  const cachedSessionId = sessionState.promptCacheSessionId
  const promptCacheSessionId =
    typeof cachedSessionId === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(cachedSessionId)
      ? cachedSessionId
      : crypto.randomUUID()
  sessionState.promptCacheSessionId = promptCacheSessionId
  const contextPlannerScope = createHash('sha256').update(JSON.stringify([recoveryWorkspace ?? contextCwd, promptCacheSessionId, recoveryPlan ?? null])).digest('hex')
  const mainAgentState = sessionState.mainAgentState
  if (servedConversation) {
    if (previousRun || resumeInterruptedTurn || host.readPlan)
      throw new Error('Served conversation context cannot be combined with continuation or replay state.')
    mainAgentState.messageHistory = hydrateServedConversation(servedConversation)
  }
  if (host.readPlan?.original) {
    mainAgentState.agentId = host.readPlan.original.agentId
  }
  if (!resumeInterruptedTurn) {
    mainAgentState.cacheInputTokens = 0
    mainAgentState.cacheTotalInputTokens = 0
    mainAgentState.cacheUsageComplete = true
  } else {
    // Older serialized checkpoints may predate cache-token aggregation.
    const hasValidCacheInputTokens =
      Number.isSafeInteger(mainAgentState.cacheInputTokens) &&
      mainAgentState.cacheInputTokens >= 0
    const hasValidCacheTotalInputTokens =
      Number.isSafeInteger(mainAgentState.cacheTotalInputTokens) &&
      mainAgentState.cacheTotalInputTokens >= 0
    if (!hasValidCacheInputTokens) mainAgentState.cacheInputTokens = 0
    if (!hasValidCacheTotalInputTokens) mainAgentState.cacheTotalInputTokens = 0
    mainAgentState.cacheUsageComplete =
      mainAgentState.cacheUsageComplete === true &&
      hasValidCacheInputTokens &&
      hasValidCacheTotalInputTokens &&
      mainAgentState.cacheInputTokens <= mainAgentState.cacheTotalInputTokens
  }
  const rootTemplate = sessionState.fileContext.agentTemplates?.[agentId]
  const legacyCostCap = rootTemplate?.maxCostCents
  // The checkpoint replaces mainAgentState independently of the surrounding
  // session object. On interrupted resume its root authority is therefore the
  // freshest durable reference; the session-level copy may belong to an older
  // completed turn.
  const persistedAdmission = resumeInterruptedTurn
    ? (mainAgentState.requestAdmission ?? sessionState.requestAdmission)
    : undefined
  const spendingCandidate: SpendingPolicy =
    persistedAdmission?.policy ??
    spending ??
    loadedProviderConfig.config.spending ??
    (typeof legacyCostCap === 'number' &&
    Number.isFinite(legacyCostCap) &&
    legacyCostCap >= 0
      ? {
          mode: 'strict-capped',
          capCents: legacyCostCap,
          currency: 'USD',
        }
      : { mode: 'uncapped' })
  const spendingResult = spendingPolicySchema.safeParse(spendingCandidate)
  if (!spendingResult.success)
    throw new Error(
      `Invalid request spending policy: ${spendingResult.error.message}`,
    )
  const selectedSpendingPolicy = Object.freeze(
    cloneDeep(spendingResult.data),
  ) as SpendingPolicy
  let activeRequestAdmissionStore: RequestAdmissionStore | undefined
  if (selectedSpendingPolicy.mode === 'uncapped') {
    delete sessionState.requestAdmission
    delete mainAgentState.requestAdmission
  } else {
    activeRequestAdmissionStore =
      requestAdmissionStore ??
      (resolvedHarnessStateDir
        ? createRequestAdmissionStore({
            directory: path.join(resolvedHarnessStateDir, 'request-admission'),
          })
        : undefined)
    if (!activeRequestAdmissionStore)
      throw new Error(
        'Capped request admission requires a durable store or harness state directory.',
      )
    const authorityId =
      persistedAdmission?.authorityId ??
      `request-admission:${fingerprintId}:${promptId}`
    const admissionSnapshot = persistedAdmission
      ? activeRequestAdmissionStore.recover({
          authorityId,
          policy: selectedSpendingPolicy,
        })
      : activeRequestAdmissionStore.initialize({
          authorityId,
          policy: selectedSpendingPolicy,
        })
    const reference = {
      authorityId,
      policy: selectedSpendingPolicy,
      policyHash: admissionSnapshot.policyHash,
    }
    sessionState.requestAdmission = reference
    mainAgentState.requestAdmission = reference
    host.onRequestAdmissionReady({
      store: activeRequestAdmissionStore,
      authorityId,
    })
  }
  // A continued turn must not inherit the previous turn's terminal verdict.
  mainAgentState.runOutcome = undefined
  mainAgentState.taskAcceptance = { status: 'unknown' }
  host.onSessionReady(sessionState)
  // Merge host-supplied configs after session construction, retaining the
  // caller's origin marks. The host binding below snapshots each server and
  // gives JSON continuations an opaque reference to that exact origin/config.
  if (mcpServers && Object.keys(mcpServers).length > 0) {
    const targetTemplate = sessionState.fileContext.agentTemplates?.[agentId]
    if (targetTemplate) {
      // A previously recorded all-tools grant does not follow a replacement
      // destination. An identical reattachment keeps the recorded grant.
      if (targetTemplate.mcpAllTools !== undefined) {
        targetTemplate.mcpAllTools = targetTemplate.mcpAllTools.filter((name: string) => {
          if (!Object.hasOwn(mcpServers, name)) return true
          const previous = targetTemplate.mcpServers?.[name]
          if (!previous || mcpConfigDigest(previous) !== mcpConfigDigest(mcpServers[name]))
            return false
          const reference = targetTemplate.mcpServerReferences?.[name]
          const priorScope = sessionState.fileContext.mcpSessionReference
          let origin = resolveMCPConfigOrigin(previous)
          if (reference && priorScope) {
            try {
              origin = resolveMcpHostBinding({
                mcpConfig: previous, mcpReference: reference, mcpAgentId: targetTemplate.id,
                mcpServerName: name, projectRoot: snapshot.inputs.projectRoot, sessionReference: priorScope,
              }).origin
            } catch {
              // A new attachment can be admitted with its own origin, but an
              // expired binding cannot prove that the old grant follows it.
              return false
            }
          }
          return origin === resolveMCPConfigOrigin(mcpServers[name])
        })
      }
      targetTemplate.mcpServers = {
        ...targetTemplate.mcpServers,
        ...mcpServers,
      }
      // These replacements come from the host's explicit run options. Retire
      // only their old references; retained JSON state still cannot retarget a
      // bound config, and untouched siblings keep their original authority.
      if (targetTemplate.mcpServerReferences) {
        targetTemplate.mcpServerReferences = {
          ...targetTemplate.mcpServerReferences,
        }
        for (const serverName of Object.keys(mcpServers))
          delete targetTemplate.mcpServerReferences[serverName]
      }
    }
  }
  // Server attachment and execution exposure are distinct. The historical
  // all-tools surface is available only through an explicit per-server grant;
  // neither a new attachment nor a downlevel restore can infer it from absence.
  for (const template of Object.values(sessionState.fileContext.agentTemplates ?? {})) {
    if (Object.keys(template.mcpServers ?? {}).length > 0 && template.mcpAllTools === undefined)
      template.mcpAllTools = []
  }
  // A restored JSON context cannot select the expected project for authority
  // checks. The host run's cwd supplies that identity.
  const mcpProjectRoot = snapshot.inputs.projectRoot
  sessionState.fileContext.projectRoot = mcpProjectRoot
  const boundMcp = bindMcpSession({
    projectRoot: mcpProjectRoot,
    sessionReference: sessionState.fileContext.mcpSessionReference,
    templates: sessionState.fileContext.agentTemplates,
  })
  sessionState.fileContext.agentTemplates = boundMcp.templates
  sessionState.fileContext.mcpSessionReference = boundMcp.sessionReference
  const resolveRunMcpConfig = (params: {
    mcpConfig: MCPConfig
    mcpReference?: string
    mcpAgentId?: string
    mcpServerName?: string
  }, actor?: ExecutionActor): MCPConfig => {
    const owner = actor && registeredActors.get(actorKey(actor))
    if (!owner || owner.agentType !== params.mcpAgentId || !params.mcpReference)
      throw new Error('MCP request does not match a registered actor and host server reference.')
    if (mainPlanOnly || owner.planOnly)
      throw new Error('plan_mode_read_only: MCP is unavailable to PLAN actors.')
    const sessionReference = boundMcp.sessionReference
    if (!sessionReference)
      throw new Error('MCP host session reference is unavailable.')
    return resolveMcpHostBinding({
      ...params,
      projectRoot: mcpProjectRoot,
      sessionReference,
    }).config
  }
  // Snapshot the hydrated task memory so post-run persistence can merge the
  // final memory into it. The runtime replaces this property rather than
  // mutating it in place, so holding the reference is sufficient.
  const hydratedTaskMemory = sessionState.mainAgentState.taskMemory
  let preparedRootQuery: Awaited<ReturnType<RepositoryIntelligenceService['prepareRootQuery']>> | undefined
  const takeRootQuery = () => {
    const prepared = preparedRootQuery
    preparedRootQuery = undefined
    return prepared
  }
  const rootRetrieval = cwd && repositoryIntelligence !== false && memoryV2?.repository?.supportsCandidateAttestation
    ? new RepositoryIntelligenceService({ cwd, fs: admittedRootReadFileSystem, memory: memoryV2 })
    : undefined
  const memoryV2Coordinator = memoryV2
    ? new MemoryV2Coordinator(memoryV2, logger, undefined, rootRetrieval ? async request => {
        preparedRootQuery = await rootRetrieval.prepareRootQuery(request, runSignal)
        return preparedRootQuery.outcome
      } : undefined)
    : undefined
  // Trusted ownership identity for every process-job operation. Derived
  // ONLY from trusted runtime state — NEVER from model or tool input — and
  // injected into check_job/kill_job/read_logs/list_jobs/run_terminal_command
  // below. `clientSessionId` comes from the stable per-process session seed
  // (see getTrustedSessionClientId), NOT from the per-turn promptId, so
  // ownership survives across consecutive turns of the same client session.
  const trustedJobOwner: JobOwner = {
    clientSessionId: getTrustedSessionClientId(),
    get rootRunId() {
      return (
        sessionState.mainAgentState.runId ?? sessionState.mainAgentState.agentId
      )
    },
    get parentRunId() {
      return (
        sessionState.mainAgentState.runId ?? sessionState.mainAgentState.agentId
      )
    },
    parentAgentId: sessionState.mainAgentState.agentId,
  }
  const repositoryChildCustody = managedRepository && selectedAuthoritySocket && cwd
    ? new RepositoryChildCustody(await canonicalRepositoryPath(cwd), selectedAuthoritySocket, trustedJobOwner.clientSessionId)
    : undefined
  // Capture template mode once, before any model, generator or bridged child runs.
  // A child's claimed template cannot discard its registered parent's plan lineage.
  const planTemplateIds = new Set(
    Object.entries(sessionState.fileContext.agentTemplates ?? {}).flatMap(
      ([id, template]) =>
        template.programmaticConfig?.planOnly === true ? [id, template.id] : [],
    ),
  )
  const mainPlanOnly =
    runAuthority === 'plan' ||
    planTemplateIds.has(agentId) ||
    (typeof agent !== 'string' && agent.programmaticConfig?.planOnly === true)
  const registeredActors = new Map<
    string,
    {
      actor: ExecutionActor
      planOnly: boolean
      scopedWriter: boolean
      readPolicy: HostReadPolicy
      fileSystem: CodebuffFileSystem
      agentType?: string
      userInputId?: string
      parentContext?: ExecutionAdapterContext
      parentActor?: ExecutionActor
      ancestors: readonly string[]
    }
  >()
  const actorsByInstanceId = new Map<string, ExecutionActor>()
  const retireActorCoordination = (agentId: string) => {
    steeringReceiver?.finish(agentId)
    const actor = actorsByInstanceId.get(agentId)
    if (actor) void Promise.resolve(mailboxController?.receive({ op: 'closed', actor })).catch(() => {})
  }
  const executionScopes = new Map<string, ExecutionScope>()
  const actionContexts = new Map<string, ExecutionAdapterContext>()
  const actionStarts = new Map<
    string,
    {
      identity: ToolExecutionIdentity
      toolName: string
      fromHandleSteps: boolean
      context: ExecutionAdapterContext
      scope: ExecutionScope
      nativeObservation?: Readonly<{ inputHash?: string; signal: AbortSignal }>
      planTerminalHostProfiles?: readonly ProfileRequest['policy'][]
      workspaceBasis: ActionWorkspaceBasis
    }
  >()
  const executionScopeRegistry = createExecutionScopeRegistry(
    hostServices.execution,
  )
  const rememberExecutionScope = (
    context: ExecutionAdapterContext,
    scope: ExecutionScope,
  ) => {
    const registered = executionScopeRegistry.register(context.execution, scope)
    if (!registered.ok) throw new ExecutionRefusalError(registered)
  }
  const inboxActions = new Map<string, { hash: string; signal: AbortSignal }>()
  const inboxActionKey = (actor: ExecutionActor, actionId: string) => JSON.stringify([actorKey(actor), actionId])
  const internalOperationActors = new Map<string, ExecutionActor>()
  const internalActorContexts = new Map<string, ExecutionAdapterContext>()
  const actorKey = (actor: ExecutionActor) =>
    JSON.stringify([actor.rootRunId, actor.runId, actor.agentId])
  type ActionKeyScope = Pick<ToolExecutionIdentity, 'rootRunId' | 'runId' | 'agentId' | 'actionId' | 'attemptId'>
  const actionKey = (identity: ActionKeyScope) =>
    JSON.stringify([
      trustedJobOwner.clientSessionId,
      identity.rootRunId,
      identity.runId,
      identity.agentId,
      identity.actionId,
      identity.attemptId,
    ])
  const correlationKey = (
    correlation: Extract<
      PolicyInput['facts']['correlation'],
      { kind: 'action' }
    >,
  ) =>
    JSON.stringify([
      correlation.owner.clientSessionId,
      correlation.owner.rootRunId,
      correlation.owner.parentRunId,
      correlation.owner.parentAgentId,
      correlation.actionId,
      correlation.attemptId,
    ])
  let observedRootRunId: string | undefined
  const registerExecutionActor: NonNullable<
    Parameters<typeof getAgentRuntimeImpl>[0]['registerExecutionActor']
  > = ({
    actor,
    agentType,
    userInputId,
    parentActor,
    executionContext,
    ancestorRunIds,
  }) => {
    if (
      Object.values(actor).some(
        (value) => typeof value !== 'string' || !value || value.includes('\0'),
      )
    )
      throw new ExecutionRefusalError({
        ok: false,
        reason: 'invalid-context',
        cause: 'Invalid runtime actor registration',
      })
    const parent = parentActor
      ? registeredActors.get(actorKey(parentActor))
      : undefined
    const expectedAncestors = parent
      ? [...parent.ancestors, parent.actor.runId]
      : []
    if (
      userInputId !== undefined &&
      (typeof userInputId !== 'string' ||
        userInputId.length > 4096 ||
        (!parentActor && userInputId !== promptId) ||
        (parentActor &&
          parent?.userInputId &&
          (!userInputId.startsWith(`${parent.userInputId}-`) ||
            !userInputId.endsWith(actor.agentId))))
    )
      throw new ExecutionRefusalError({
        ok: false,
        reason: 'invalid-context',
        cause: 'Runtime actor task input does not match its parent turn',
      })
    if (
      !Array.isArray(ancestorRunIds) ||
      JSON.stringify(ancestorRunIds) !== JSON.stringify(expectedAncestors) ||
      ancestorRunIds.includes(actor.runId)
    )
      throw new ExecutionRefusalError({
        ok: false,
        reason: 'stale-authority',
        cause: 'Runtime actor ancestry does not match its registered parent',
      })
    if (parentActor) {
      if (
        !parent ||
        actor.rootRunId !== parentActor.rootRunId ||
        !executionContext
      )
        throw new ExecutionRefusalError({
          ok: false,
          reason: 'stale-authority',
          cause: 'Runtime parent actor is unavailable',
        })
    } else if (
      actor.rootRunId !== actor.runId ||
      actor.agentId !== sessionState.mainAgentState.agentId ||
      executionContext
    ) {
      throw new ExecutionRefusalError({
        ok: false,
        reason: 'stale-authority',
        cause: 'Runtime root actor does not match this run',
      })
    }
    let steerable = !parentActor
    let mailable = !parentActor
    if (executionContext) {
      const registered = hostServices.execution.actionRegistration(
        executionContext.execution,
      )
      if (!registered.ok) throw new ExecutionRefusalError(registered)
      const correlation = registered.value.correlation
      const source =
        correlation.kind === 'action'
          ? actionStarts.get(correlationKey(correlation))
          : undefined
      const operationActor =
        correlation.kind === 'host-operation'
          ? internalOperationActors.get(correlation.operationId)
          : undefined
      const sourceIsSpawn = source?.toolName === 'spawn_agents' || source?.toolName === 'spawn_agent_inline'
      // Host-internal work and automatic attestations must have an independent
      // context. Ordinary named agents delegated by handleSteps are still peers.
      const shortType = agentType?.split('@')[0]?.split('/').at(-1) ?? ''
      const internal = shortType === 'context-pruner' ||
        (source?.fromHandleSteps === true && /(?:^|[-_])reviewer(?:$|[-_])/.test(shortType))
      mailable = sourceIsSpawn && !internal
      steerable = mailable && (source?.toolName === 'spawn_agents' || source?.fromHandleSteps === true)
      const contextActor =
        source &&
        correlation.kind === 'action' &&
        source.identity.basisId === correlation.basisId
          ? source.identity
          : operationActor
      if (
        !contextActor ||
        contextActor.rootRunId !== actor.rootRunId ||
        !ancestorRunIds.includes(contextActor.runId)
      )
        throw new ExecutionRefusalError({
          ok: false,
          reason: 'stale-authority',
          cause:
            'Runtime parent context lacks registered action or internal-operation ancestry',
        })
    }
    const key = actorKey(actor)
    const existing = registeredActors.get(key)
    if (
      existing &&
      (existing.userInputId !== userInputId ||
        existing.agentType !== agentType ||
        existing.parentContext?.execution !== executionContext?.execution ||
        (existing.parentActor && actorKey(existing.parentActor)) !==
          (parentActor && actorKey(parentActor)) ||
        JSON.stringify(existing.ancestors) !== JSON.stringify(ancestorRunIds))
    )
      throw new ExecutionRefusalError({
        ok: false,
        reason: 'stale-authority',
        cause: 'Runtime actor registration changed parent authority',
      })
    if (existing) return
    if (
      [...registeredActors.values()].some(
        (value) =>
          value.actor.runId === actor.runId ||
          value.actor.agentId === actor.agentId,
      )
    )
      throw new ExecutionRefusalError({
        ok: false,
        reason: 'stale-authority',
        cause: 'Runtime actor identity is already registered',
      })
    const scopedWriter = parent?.scopedWriter === true ||
      shippedWriterRole(agentType ?? (!parentActor ? agentId : '')) !== undefined
    const inheritedReadPolicy = parent?.readPolicy ?? admittedRootReadPolicy
    const strictReads =
      isProjectOnlyReadPolicy(inheritedReadPolicy) ||
      (!parentActor && host.rootStrictProjectReads) ||
      (agentType !== undefined &&
        host.strictProjectReadTemplateIds.has(agentType))
    const readPolicy = strictReads
      ? deriveProjectOnlyReadPolicy(inheritedReadPolicy)
      : scopedWriter
        ? deriveWorkspaceOnlyReadPolicy(inheritedReadPolicy)
        : inheritedReadPolicy
    const fileSystem =
      readPolicy === parent?.readPolicy
        ? parent.fileSystem
        : readPolicy === admittedRootReadFileSystem.hostReadPolicy
          ? admittedRootReadFileSystem
          : readPolicy === fs.hostReadPolicy
            ? fs
            : bindHostFileSystem(fs, readPolicy)
    registeredActors.set(
      key,
      Object.freeze({
        agentType,
        readPolicy,
        fileSystem,
        scopedWriter,
        planOnly:
          parent?.planOnly === true ||
          (!parentActor && mainPlanOnly) ||
          (agentType !== undefined && planTemplateIds.has(agentType)),
        userInputId,
        actor: Object.freeze({ ...actor }),
        parentActor: parentActor && Object.freeze({ ...parentActor }),
        parentContext: executionContext,
        ancestors: Object.freeze([...ancestorRunIds]),
      }),
    )
    actorsByInstanceId.set(actor.agentId, actor)
    if (steerable) steeringReceiver?.open(actor)
    if (mailable && !isProjectOnlyReadPolicy(readPolicy)) {
      mailboxController?.open(actor, agentType ?? actor.agentId, !registeredActors.get(key)!.planOnly, parentActor?.agentId)
    }
    if (onRootRunRegistered && !parentActor && userInputId === promptId && observedRootRunId === undefined) {
      observedRootRunId = actor.runId
      try { onRootRunRegistered(actor.runId) }
      catch (error) { logger?.warn({ error }, 'Root run registration observer failed') }
    }
  }
  function fileSystemForActor(actor?: ExecutionActor): CodebuffFileSystem {
    const registered = actor && registeredActors.get(actorKey(actor))
    if (registered) return registered.fileSystem
    if (
      actor ||
      [...registeredActors.values()].some((entry) =>
        isProjectOnlyReadPolicy(entry.readPolicy),
      )
    )
      throw new ExecutionRefusalError({
        ok: false,
        reason: 'unavailable',
        cause:
          'Filesystem reads require their registered runtime actor attribution',
      })
    return fs
  }
  let repairSource: RepositoryIntelligenceSource | undefined
  let capturedGateWorkspace: GateWorkspace | null | undefined
  const selectedTestReceipts = new Map<string, string>()
  const gateReadEvidence = createGateReadEvidence()
  let boundReviewerBaseline: { head: string; files: Set<string> } | undefined
  const reviewerBaselinePages = new Map<string, Map<string, { digest: string; end?: number }>>()
  let boundGitDelivery: GateDeliverySnapshot | undefined
  let gateDeliveryRequired = rootTemplate?.programmaticConfig?.base2TurnContext === true
  let readGateDeliveryBytes: CapturedGateWorkspace['readDeliveryBytes'] | undefined
  const publishedDelivery = new Map<string, ReviewedGitPublication>()
  const approvedDeliveryBranches = new Map<string, { from?: string; to: string; head: string }>()
  const reviewActorsWithOpaqueInputs = new Set<string>()
  const reviewActorsWithPendingReads = new Map<string, Set<string>>()
  // Approved specialist content, retained in memory for this run only so a
  // re-review after a repair can be limited to what changed. The reader is
  // host-side: it is stripped from the workspace handed to agent code.
  const gateReviewedContent = createGateReviewedContent()
  let readReviewedGateText: ((file: string) => GateReviewedText) | undefined
  const childReadCoversLines = (
    readerKey: string,
    file: string,
    marker: string,
    lines: readonly GateLineRange[],
  ): boolean => {
    const current = readReviewedGateText?.(file)
    if (!current || current.kind !== 'file' || !('text' in current) ||
        `sha256:${current.digest}:${current.byteLength}` !== marker) return false
    const spans = spansForLineRanges(current.text, lines)
    return !!spans && gateReadEvidence.coversSpans(readerKey, file, marker, spans)
  }
  const servedGateReadActions = new WeakSet<ToolExecutionIdentity>()
  const gateReadAction = (identity: ActionKeyScope | undefined) => {
    if (!capturedGateWorkspace || !identity || runSignal.aborted) return undefined
    const actor = registeredActors.get(actorKey(identity))
    const start = actionStarts.get(actionKey(identity))
    return actor?.ancestors.length === 1 && actor.parentActor?.runId === identity.rootRunId &&
      start?.toolName === 'read_files' ? start.identity : undefined
  }
  const readerFamily = (agentType: string) => agentType.replace(/@[^/]+$/, '').split('/').at(-1)?.replaceAll('_', '-')
  const resolveGateWorkspace: NonNullable<AgentRuntimeDeps['resolveGateWorkspace']> = ({ actor, userInputId }) => {
    const registered = registeredActors.get(actorKey(actor))
    // The gate hashes the native checkout. A substituted filesystem or exact
    // reader cannot authenticate what the independent reviewer actually saw.
    if (!registered || registered.ancestors.length !== 0 || registered.userInputId !== userInputId ||
        registered.fileSystem.hostProcessView !== true || fsSource !== undefined ||
        !cwd || runSignal.aborted || overrideTools?.git_status || overrideTools?.read_files) return null
    const admitted = getHostReadProjectRoot(registered.readPolicy)
    if (path.resolve(cwd) !== admitted.projectRoot) return null
    if (capturedGateWorkspace === undefined) {
      const captured = captureGateWorkspace(admitted.realProjectRoot, runSignal)
      let workspace: GateWorkspace | undefined
      if (captured) {
        const { readReviewedText, readDeliveryBytes, ...exposed } = captured
        readReviewedGateText = readReviewedText
        readGateDeliveryBytes = readDeliveryBytes
        workspace = exposed
      }
      capturedGateWorkspace = workspace ? Object.freeze({
        ...workspace,
        ...(verificationRepair ? { verificationRepair: true } : {}),
        readAddedReviewText: readReviewedGateText,
        bindReviewerBaseline({ head, files }: { head: string; files: string[] }) {
          reviewerBaselinePages.clear()
          boundReviewerBaseline = head === workspace.observeComparisonBasis?.()
            ? { head, files: new Set(files) } : undefined
        },
        hasChildBaseline({ agentId, head, files }) {
          const child = actorsByInstanceId.get(agentId)
          const reader = child && registeredActors.get(actorKey(child))
          const pages = reviewerBaselinePages.get(agentId)
          return !runSignal.aborted && head === boundReviewerBaseline?.head && !!reader?.parentActor &&
            actorKey(reader.parentActor) === actorKey(actor) && readerFamily(reader.agentType ?? '') === 'code-reviewer' &&
            files.every(file => pages?.has(file) && pages.get(file)?.end === undefined)
        },
        bindReviewedDelivery(snapshot: GateDeliverySnapshot | undefined, required: boolean) {
          gateDeliveryRequired = required
          const native = workspace.observeGitHead?.()
          boundGitDelivery = snapshot && snapshot.head === native?.head
            ? structuredClone({ ...snapshot, ref: native.ref }) : undefined
        },
        ...(!registered.planOnly && !mainPlanOnly && !managedWorker && !reviewBinding && !host.readPlan &&
          !projectFiles && !fileFilter && !filesystemPolicy && !overrideTools?.run_terminal_command && !overrideTools?.get_build_targets &&
          !overrideTools?.get_affected_tests && !isProjectOnlyReadPolicy(registered.readPolicy) ? {
          ...(verificationRepair && workspaceSessionId && base2Root && !overrideTools?.run_file_change_hooks && !transportIndexWorkspace ? {
            verifyProject: createVerificationRepair({ host: verificationRepair, root: admitted.realProjectRoot,
              workspace, sessionId: workspaceSessionId, source: repairSource, runSignal,
              authorize: signal => scopeForActor(actor).operation({ signal, mode: 'assistant' }).ok }),
          } : {}),
          async checkSelectedTests(input: unknown, signal: AbortSignal) {
            const operation = scopeForActor(actor).operation({ signal, mode: 'assistant' })
            if (!operation.ok) return { status: 'refused' as const, reason: operation.cause }
            try {
              if (selectedTestReceipts.size >= 128) return { status: 'inconclusive' as const, reason: 'Selected test evidence capacity exceeded.' }
              const result = await checkSelectedTests({ root: admitted.realProjectRoot, workspace, input,
                executionContext: operation.value, signal })
              if (result.status === 'passed') selectedTestReceipts.set(result.receiptId, hashActionInput('selected-test-proof', result))
              return result
            } catch { return { status: 'inconclusive' as const, reason: 'Selected test execution could not be confirmed.' } }
          },
          hasSelectedTestsReceipt(evidence: Awaited<ReturnType<typeof checkSelectedTests>>) {
            return !runSignal.aborted && evidence?.status === 'passed' &&
              selectedTestReceipts.get(evidence.receiptId) === hashActionInput('selected-test-proof', evidence)
          },
        } : {}),
        requestFingerprint: hashActionInput('openbuff.gate-request.v1', {
          prompt, content, runAuthority, compactionPlanSession,
        }),
        specialistContinuationContext: hashActionInput('openbuff.specialist-continuation.v1', {
          content, runAuthority, compactionPlanSession,
          sandbox: loadedProviderConfig.config.sandbox, projectTrust: snapshot.loaded.projectTrust?.status,
        }),
        ...(!overrideTools?.run_file_change_hooks && !overrideTools?.git_status && {
          deliveryContinuationContext: hashActionInput('openbuff.gate-delivery-context.v1', {
            content, runAuthority, compactionPlanSession,
            capturedHookConfiguration, terminalTimeoutPolicy: hostServices.terminalTimeoutPolicy,
            approvalMode: hostServices.approvalMode,
            sandbox: loadedProviderConfig.config.sandbox,
            projectTrust: snapshot.loaded.projectTrust?.status,
          }),
        }),
        childReviewDependencies({ agentId: childId, agentType }) {
          const child = actorsByInstanceId.get(childId)
          const key = child && actorKey(child)
          const reader = key && registeredActors.get(key)
          if (runSignal.aborted || !key || !reader || !reader.parentActor ||
              actorKey(reader.parentActor) !== actorKey(actor) || !reader.agentType ||
              readerFamily(reader.agentType) !== readerFamily(agentType) ||
              reviewActorsWithOpaqueInputs.has(key) || reviewActorsWithPendingReads.has(key)) return undefined
          return gateReadEvidence.dependencies(key)
        },
        hasChildRead({ agentId: childId, agentType, path: file, marker }) {
          const child = actorsByInstanceId.get(childId)
          const reader = child && registeredActors.get(actorKey(child))
          return !runSignal.aborted && !!child && !!reader?.parentActor &&
            actorKey(reader.parentActor) === actorKey(actor) &&
            !!reader.agentType && readerFamily(reader.agentType) === readerFamily(agentType) &&
            gateReadEvidence.covers(actorKey(child), file, marker)
        },
        retainReviewedContent(file: string, marker: string) {
          const read = readReviewedGateText
          return !runSignal.aborted && !!read &&
            gateReviewedContent.retain(file, marker, () => read(file))
        },
        describeChangesSince(input: { path: string; priorMarker: string; contextLines: number; maxPatchChars: number }) {
          const read = readReviewedGateText
          if (runSignal.aborted || !read) return { status: 'unavailable' as const, reason: 'no-reader' }
          return gateReviewedContent.describe(input, () => read(input.path))
        },
        hasChildReadLines({ agentId: childId, agentType, path: file, marker, lines }: {
          agentId: string; agentType: string; path: string; marker: string; lines: readonly GateLineRange[]
        }) {
          const child = actorsByInstanceId.get(childId)
          const reader = child && registeredActors.get(actorKey(child))
          return !runSignal.aborted && !!child && !!reader?.parentActor &&
            actorKey(reader.parentActor) === actorKey(actor) &&
            !!reader.agentType && readerFamily(reader.agentType) === readerFamily(agentType) &&
            childReadCoversLines(actorKey(child), file, marker, lines)
        },
      }) : null
    }
    return capturedGateWorkspace
  }
  const checkSpecialistReadGaps: NonNullable<AgentRuntimeDeps['checkSpecialistReadGaps']> = ({ actor, files, lines }) => {
    const reader = registeredActors.get(actorKey(actor))
    const workspace = capturedGateWorkspace
    if (!workspace || !reader || reader.ancestors.length !== 1 || runSignal.aborted) return undefined
    const missingFiles: string[] = []
    const absentFiles: string[] = []
    const unavailableFiles: string[] = []
    for (const file of files) {
      const observed = workspace.observe(file)
      if (observed.kind === 'unavailable') {
        unavailableFiles.push(file)
        continue
      }
      if (observed.kind === 'absent') absentFiles.push(file)
      const marker = observed.kind === 'file'
        ? `sha256:${observed.digest}:${observed.byteLength}` : 'missing'
      // A delta-scoped file needs only its assigned changed regions read; a
      // whole-file read still satisfies it.
      const assignedLines = observed.kind === 'file' && lines ? lines[file] : undefined
      const covered = assignedLines
        ? childReadCoversLines(actorKey(actor), file, marker, assignedLines)
        : gateReadEvidence.covers(actorKey(actor), file, marker)
      if (!covered) missingFiles.push(file)
    }
    return { missingFiles, absentFiles, unavailableFiles }
  }
  const authorizeToolRead: NonNullable<
    AgentRuntimeDeps['authorizeToolRead']
  > = ({ identity, toolName }) => {
    const registered = registeredActors.get(actorKey(identity))
    const start = actionStarts.get(actionKey(identity))
    contextForRegisteredAction(identity)
    if (!registered || start?.toolName !== toolName)
      throw new ExecutionRefusalError({
        ok: false,
        reason: 'invalid-context',
        cause: 'Read dispatch does not match its registered actor/action',
      })
    return !isProjectOnlyReadPolicy(registered.readPolicy) ||
      isStrictProjectReadToolSupported(toolName)
      ? { allowed: true }
      : {
          allowed: false,
          reason: `strict_project_reads_unavailable: ${toolName} has no guarded project-only read contract. Use read_files, read_outline, glob or list_directory.`,
        }
  }
  function scopeForActor(actor?: ExecutionActor): ExecutionScope {
    if (!actor) return hostServices.directScope
    const registeredActor = registeredActors.get(actorKey(actor))
    const owner = {
      clientSessionId: trustedJobOwner.clientSessionId,
      rootRunId: actor.rootRunId,
      parentRunId: actor.runId,
      parentAgentId: actor.agentId,
    }
    if (
      !registeredActor ||
      Object.values(owner).some(
        (value) => typeof value !== 'string' || !value || value.includes('\0'),
      )
    )
      throw new ExecutionRefusalError({
        ok: false,
        reason: 'stale-authority',
        cause: 'Runtime actor is outside this root run',
      })
    const key = JSON.stringify(owner)
    let scope = executionScopes.get(key)
    if (!scope) {
      const registered = hostServices.registerRun(
        owner,
        registeredActor.parentContext,
      )
      if (!registered.ok) throw new ExecutionRefusalError(registered)
      scope = registered.value
      executionScopes.set(key, scope)
    }
    return scope
  }
  function contextForRegisteredAction(
    identity: ToolExecutionIdentity,
  ): ExecutionAdapterContext {
    const start = actionStarts.get(actionKey(identity))
    if (
      !start ||
      start.identity.basisId !== identity.basisId ||
      start.identity.workspaceSnapshotId !== identity.workspaceSnapshotId ||
      start.identity.basis.inputHash !== identity.basis.inputHash ||
      start.identity.basis.workspaceRevision !==
        identity.basis.workspaceRevision
    )
      throw new ExecutionRefusalError({
        ok: false,
        reason: 'stale-authority',
        cause: 'Parent action is not registered under this exact B02 basis',
      })
    const registration = hostServices.execution.actionRegistration(
      start.context.execution,
    )
    if (!registration.ok) throw new ExecutionRefusalError(registration)
    return start.context
  }
  function contextForInternalActor(
    actor: ExecutionActor,
  ): ExecutionAdapterContext {
    const key = actorKey(actor)
    const existing = internalActorContexts.get(key)
    if (existing) {
      const registration = hostServices.execution.actionRegistration(
        existing.execution,
      )
      if (!registration.ok) throw new ExecutionRefusalError(registration)
      return existing
    }
    const scope = scopeForActor(actor)
    const registered = scope.operation({ signal: runSignal })
    if (!registered.ok) throw new ExecutionRefusalError(registered)
    const context = registered.value
    const registration = hostServices.execution.actionRegistration(
      context.execution,
    )
    if (!registration.ok) throw new ExecutionRefusalError(registration)
    if (registration.value.correlation.kind !== 'host-operation')
      throw new ExecutionRefusalError({
        ok: false,
        reason: 'invalid-context',
        cause:
          'Internal actor operation has no authenticated host-operation origin',
      })
    internalActorContexts.set(key, context)
    internalOperationActors.set(
      registration.value.correlation.operationId,
      Object.freeze({ ...actor }),
    )
    rememberExecutionScope(context, scope)
    return context
  }
  const processOptionsFor = (
    toolName: string,
    input: Record<string, any>,
    actor?: ExecutionActor,
  ) => {
    const terminal = toolName === 'run_terminal_command'
    const hooks =
      toolName === 'run_file_change_hooks' ||
      toolName === 'run_targeted_validation'
    const processProfile = hostServices.profile
    const hostProfile: ProfileRequest =
      (terminal || hooks) &&
      !host.profileExplicitlySelected &&
      snapshot.sandboxPolicy.mode === 'unrestricted'
        ? Object.freeze({ ...processProfile, policy: 'full-access' })
        : processProfile
    const registeredActor = actor && registeredActors.get(actorKey(actor))
    const planTerminal =
      terminal && (mainPlanOnly || registeredActor?.planOnly === true)
    const parent = planTerminal ? registeredActor?.parentContext : undefined
    const parentRegistration = parent
      ? hostServices.execution.actionRegistration(parent.execution)
      : undefined
    if (parentRegistration && !parentRegistration.ok)
      throw new ExecutionRefusalError(parentRegistration)
    const inheritedProfile = parentRegistration?.ok
      ? parentRegistration.value.bounds?.profile
      : undefined
    const profile = planTerminal
      ? readOnlyPlanExecutionProfile({
          ...hostProfile,
          required: [
            ...new Set([
              ...hostProfile.required,
              ...(inheritedProfile?.required ?? []),
            ]),
          ],
          optional: [
            ...new Set([
              ...(hostProfile.optional ?? []),
              ...(inheritedProfile?.optional ?? []),
            ]),
          ].filter(
            (capability) =>
              !hostProfile.required.includes(capability) &&
              !inheritedProfile?.required.includes(capability),
          ),
        })
      : hostProfile
    const planTerminalHostProfiles = planTerminal
      ? Object.freeze([
          ...new Set([
            hostProfile.policy,
            ...(inheritedProfile ? [inheritedProfile.policy] : []),
          ]),
        ])
      : undefined
    const terminalTimeout = terminal
      ? resolveTerminalTimeout(
          typeof input.timeout_seconds === 'number'
            ? input.timeout_seconds
            : undefined,
          input.process_type === 'BACKGROUND' ? 'BACKGROUND' : 'SYNC',
          hostServices.terminalTimeoutPolicy,
        )
      : undefined
    const limit = executionLimitMs(
      terminalTimeout
        ? terminalTimeout.localSeconds === -1
          ? -1
          : terminalTimeout.localSeconds * 1000
        : undefined,
    )
    if (!limit.ok) throw new ExecutionRefusalError(limit)
    return {
      profile,
      planTerminalHostProfiles,
      limit: limit.value,
      mode: 'assistant' as const,
    }
  }
  const onExecutionActionStart: NonNullable<
    Parameters<typeof getAgentRuntimeImpl>[0]['onExecutionActionStart']
  > = (start) => {
    const { identity, toolName } = start
    const expectedBasis = hashActionInput('openbuff.execution-b02-basis.v1', {
      basis: identity.basis,
      workspaceSnapshotId: identity.workspaceSnapshotId ?? null,
    })
    if (
      identity.basis.inputHash !== hashActionInput(toolName, start.input) ||
      identity.basisId !== expectedBasis
    )
      throw new ExecutionRefusalError({
        ok: false,
        reason: 'invalid-context',
        cause: 'Runtime action basis does not match its original input',
      })
    const key = actionKey(identity)
    const old = actionStarts.get(key)
    if (old) {
      if (
        old.identity.basisId !== identity.basisId ||
        old.toolName !== toolName
      )
        throw new ExecutionRefusalError({
          ok: false,
          reason: 'stale-authority',
          cause: 'Runtime action identity changed basis',
        })
      return
    }
    const input =
      typeof start.input === 'string'
        ? parseJsonBounded(start.input)
        : (start.input ?? {})
    const options = processOptionsFor(
      toolName,
      input as Record<string, any>,
      identity,
    )
    const scope = scopeForActor(identity)
    const signal = AbortSignal.any([runSignal, start.signal])
    const registered = scope.action({
      actionId: identity.actionId,
      attemptId: identity.attemptId,
      basisId: identity.basisId,
      signal,
      limit: options.limit,
      profile: options.profile,
      mode: options.mode,
    })
    if (!registered.ok) throw new ExecutionRefusalError(registered)
    const entry = {
      identity: Object.freeze({
        ...identity,
        basis: Object.freeze({ ...identity.basis }),
      }),
      toolName,
      fromHandleSteps: start.fromHandleSteps === true,
      nativeObservation:
        toolName === 'record_decision'
          ? {
              inputHash: nativeToolObservationInputHash({
                input: start.input,
                callId: identity.actionId,
                logger: logger ?? {
                  debug() {},
                  info() {},
                  warn() {},
                  error() {},
                },
              }),
              signal: start.signal,
            }
          : undefined,
      context: registered.value,
      scope,
      planTerminalHostProfiles: options.planTerminalHostProfiles,
      workspaceBasis: createActionWorkspaceBasis(
        identity,
        sessionState.mainAgentState.workspaceState,
      ),
    }
    actionStarts.set(key, entry)
    if (capturedGateWorkspace && registeredActors.get(actorKey(identity))?.ancestors.length === 1) {
      const readerKey = actorKey(identity)
      if (toolName === 'read_files') {
        const reads = reviewActorsWithPendingReads.get(readerKey) ?? new Set<string>()
        reads.add(key)
        reviewActorsWithPendingReads.set(readerKey, reads)
      } else if (!['set_output', 'end_turn', 'tool_load'].includes(toolName)) {
        // Search/outline/command results may depend on files the reviewer did
        // not read, including a file that did not exist at review time.
        reviewActorsWithOpaqueInputs.add(readerKey)
      }
    }
    actionContexts.set(key, registered.value)
    if (toolName === 'agent_inbox') {
      const parsed = agentInboxInputSchema.safeParse(input)
      if (parsed.success) {
        inboxActions.set(inboxActionKey(identity, identity.actionId), {
          hash: hashActionInput('agent_inbox', parsed.data), signal,
        })
      }
    }
    rememberExecutionScope(registered.value, scope)
  }
  const refreshHostWorkspace = () => {
    if (!workspaceJournal) return
    try {
      const persisted = workspaceJournal.read()
      const current = sessionState.mainAgentState.workspaceState
      if (
        persisted.snapshotId !== current?.snapshotId ||
        persisted.revision !== current?.revision
      ) {
        sessionState.mainAgentState.workspaceState = persisted
        sessionState.mainAgentState.readAuthorizationsByPath = {}
        sessionState.mainAgentState.readAuthorizationHashesByPath = {}
        sessionState.mainAgentState.rawReadAuthorizationHashesByPath = {}
        sessionState.mainAgentState.confirmedPostEditAnchorsByPath = {}
      }
    } catch (error) {
      logger?.warn(
        { error },
        'Workspace journal read failed; retaining in-memory workspace state',
      )
      workspaceJournal = undefined
    }
  }
  const synchronizeWorkspace: NonNullable<
    AgentRuntimeDeps['synchronizeWorkspace']
  > = (actor) => {
    if (!registeredActors.has(actorKey(actor)))
      throw new ExecutionRefusalError({
        ok: false,
        reason: 'invalid-context',
        cause: 'Workspace synchronization requires a registered actor',
      })
    refreshHostWorkspace()
    // A child receives descriptive state, never a replacement execution permit.
    return sessionState.mainAgentState.workspaceState
      ? structuredClone(sessionState.mainAgentState.workspaceState)
      : undefined
  }
  host.setBasisResolver(
    (correlation) => {
      if (correlation.kind !== 'action') return true
      refreshHostWorkspace()
      const start = actionStarts.get(correlationKey(correlation))
      return (
        !!start &&
        start.workspaceBasis.isCurrent(
          correlation.basisId,
          sessionState.mainAgentState.workspaceState,
        )
      )
    },
    (correlation) => {
      const start =
        correlation.kind === 'action'
          ? actionStarts.get(correlationKey(correlation))
          : undefined
      return (
        start?.workspaceBasis.describeMismatch(
          sessionState.mainAgentState.workspaceState,
        ) ?? 'Action basis changed: registered action unavailable'
      )
    },
  )
  const backgroundReceiver = hostServices.createBackgroundReceiver(
    trustedJobOwner.clientSessionId,
  )
  if (!backgroundReceiver.ok)
    throw new ExecutionRefusalError(backgroundReceiver)
  const mcpExecution = createRunMcpExecution({
    snapshot,
    authority: hostServices.execution,
    rootLifetime: hostServices.rootLifetime,
    spawn,
  })
  host.onMcpReady(mcpExecution.dispose)
  const capturedBrowserPolicy = captureBrowserHostPolicy(hostEnvironment)
  const capturedPlanBrowserPolicy = captureBrowserHostPolicy(hostEnvironment, true)
  let capturedChromeExecutable: string | undefined
  const captureChromeExecutable = () => (capturedChromeExecutable ??= resolveChromeExecutable(
    hostEnvironment,
    snapshot.inputs.platform as NodeJS.Platform,
    existsSync,
  ))
  const browserResearch = createBrowserResearch({
    environment: hostEnvironment,
    inheritedNames: [...new Set([...Object.keys(hostEnvironment), ...Object.keys(env ?? {})])],
  })
  // M5: forward this run's own live background-job activity to the host via
  // handleEvent. Subscribe once here (never inside a loop) and dispose on
  // every terminal path so the process-wide registry singleton never leaks
  // dead listeners across runs. The disposer is idempotent.
  const unsubscribeJobEvents = jobRegistry.subscribeAll(
    createJobUpdateForwarder({
      owner: trustedJobOwner,
      agentClientSessionId: promptId,
      handleEvent: (event) => handleEvent?.(event),
      shouldForward: () =>
        callbacksEnabled && !runSignal.aborted && !!handleEvent,
    }),
  )
  const approvalService = resolvedHarnessStateDir
    ? new HarnessApprovalService(new LocalHarnessStore(resolvedHarnessStateDir))
    : undefined
  const actionApprovalIds = new Map<string, readonly string[]>()
  host.setApprovalResolver(async (input: PolicyInput) => {
    const state = sessionState.mainAgentState.workspaceState
    const snapshotId = state?.snapshotId
    if (!snapshotId || !workspaceJournal || !approvalService) return undefined
    const context =
      input.facts.correlation.kind === 'action'
        ? actionContexts.get(correlationKey(input.facts.correlation))
        : undefined
    let branch: string | undefined, defaultBranch: string | undefined
    if (
      input.classification.effects.some((effect) => effect.action === 'push') &&
      context
    ) {
      const observed = await inspectWorkspace({
        cwd: snapshot.inputs.projectRoot,
        signal: context.signal,
        executionContext: context,
      })
      const value = observed[0]?.type === 'json' ? observed[0].value : undefined
      if (value && 'branch' in value) {
        branch = value.branch
        defaultBranch = value.defaultBranch
      }
    }
    return {
      service: approvalService,
      repositoryId: workspaceJournal.repositoryId,
      workspaceId: workspaceJournal.workspaceId,
      runId: trustedJobOwner.rootRunId,
      snapshotId,
      receiptIds:
        input.facts.correlation.kind === 'action'
          ? (actionApprovalIds.get(correlationKey(input.facts.correlation)) ??
            approvalReceiptIds)
          : approvalReceiptIds,
      branch,
      defaultBranch,
      isCurrent: () =>
        sessionState.mainAgentState.workspaceState?.snapshotId === snapshotId &&
        !hostServices.rootSignal.aborted &&
        !context?.signal?.aborted,
    }
  })
  // P3-T2 (LI-01): lazily-built language-intelligence service shared across the
  // four LSP read tools. Only constructed when a language-intelligence client
  // tool actually fires, so a run that never uses them never spawns a server.
  let languageIntelligenceService: LanguageIntelligenceService | undefined
  const getLanguageIntelligence = (): LanguageIntelligenceService => {
    languageIntelligenceService ??= createLanguageIntelligence({
      cwd: requireCwd(cwd, 'language intelligence'),
      spawn,
      // Audit fix (fs splice): the semantic-edit splice and post-commit LSP
      // sync read through THIS run's filesystem, so a virtual-fs host
      // (fsSource / hydration) is spliced from the same bytes the mutation
      // broker commits — never raw host node disk.
      fs,
      readPolicy: hostServices.readPolicy,
      resourceFactory: (spec, request) => {
        const scope = executionScopeRegistry.resolve(request.execution)
        return scope.ok ? scope.value.lspResources(spec, request) : scope
      },
    })
    return languageIntelligenceService
  }
  if (workspaceJournal) {
    try {
      const persistedWorkspace = workspaceJournal.read()
      // Restored chat state is a descriptive cache, including legacy synthetic
      // revisions. The journal remains authoritative even when its revision is lower.
      if (
        persistedWorkspace.snapshotId !==
        sessionState.mainAgentState.workspaceState?.snapshotId
      ) {
        sessionState.mainAgentState.workspaceState = persistedWorkspace
        sessionState.mainAgentState.readAuthorizationsByPath = {}
        sessionState.mainAgentState.readAuthorizationHashesByPath = {}
        sessionState.mainAgentState.rawReadAuthorizationHashesByPath = {}
        sessionState.mainAgentState.confirmedPostEditAnchorsByPath = {}
      }
    } catch (error) {
      logger?.warn(
        { error },
        'Workspace journal unavailable; continuing with in-memory workspace state',
      )
      workspaceJournal = undefined
    }
  }

  // The combined run signal and the run timeout arm HERE, before memory
  // preparation, so a slow or hung Memory V2 repository is bounded by the run
  // timeout instead of extending it
  // (reliability:memory-preparation-is-outside-timeout).
  const timeoutAbortController = new AbortController()
  const runSignal = AbortSignal.any([
    hostServices.rootSignal,
    timeoutAbortController.signal,
  ])
  let terminalRequested = false
  let parentCompleted = false
  const detachedWork = new Map<string, Promise<unknown>>()
  // The original captured actor chain remains authoritative after a parent
  // settles. Neither a caller-supplied agentId nor an unrelated turn can use it.
  const ownsDetachedWork = (actor: ExecutionActor | undefined): boolean => {
    if (!actor) return false
    let registered = registeredActors.get(actorKey(actor))
    while (registered?.parentActor) {
      if (detachedWork.has(registered.actor.agentId)) return true
      registered = registeredActors.get(actorKey(registered.parentActor))
    }
    return false
  }
  const canUseDetachedScope = (actor: ExecutionActor | undefined): boolean =>
    parentCompleted && ownsDetachedWork(actor)
  const afterDetachedJoin = async (dispose: () => void | Promise<void>) => {
    if (!parentCompleted || !detachedWork.size) {
      await dispose()
      return
    }
    const joined = (async () => {
      while (detachedWork.size) await Promise.allSettled([...detachedWork.values()])
      await dispose()
    })()
    host.retainDetachedAgent(joined)
    void joined.catch((error) => logger?.warn({ error }, 'Detached local resources failed to close'))
  }
  let callbacksEnabled = true
  let callbackQueue: Promise<void> = Promise.resolve()
  let callbackFailure: unknown
  let runDeadlineExceeded = false
  const markRootDeadline = () => {
    runDeadlineExceeded = isExecutionDeadlineSignal(hostServices.rootSignal)
  }
  hostServices.rootSignal.addEventListener('abort', markRootDeadline, {
    once: true,
  })
  let releaseCoordination: (() => void | Promise<void>) | null | undefined
  let coordinationReleased: Promise<void> | undefined
  const releaseLiveCoordination = () => {
    const release = releaseCoordination
    releaseCoordination = undefined
    if (release) coordinationReleased = Promise.resolve().then(release).catch(() => {
      logger?.warn({}, 'The live coordination seat could not be released.')
    })
  }
  let resolveTerminal: (value: RunReturnType) => void = () => {}
  const terminalPromise = new Promise<RunReturnType>((res) => {
    resolveTerminal = (value) => {
      if (terminalRequested) return
      terminalRequested = true
      releaseLiveCoordination()
      const result = projectRunOutcomes(value)
      parentCompleted = result.runOutcome?.termination === 'completed' && !runSignal.aborted
      if (parentCompleted) steeringReceiver?.finishTurn()
      else steeringReceiver?.close()
      res(result)
    }
  })

  const abortRun = (reason: unknown) => {
    if (!timeoutAbortController.signal.aborted) {
      timeoutAbortController.abort(reason)
    }
  }
  const enqueueCallback = (callback: () => void | Promise<void>) => {
    const queued = callbackQueue.then(callback)
    callbackQueue = queued.catch((error) => {
      callbackFailure ??= error
      logger?.error({ error }, 'Openbuff client event callback failed')
    })
    return callbackQueue
  }
  async function onError(error: { message: string }) {
    if (callbacksEnabled && !runSignal.aborted && handleEvent) {
      await handleEvent({ type: 'error', message: error.message })
    }
  }

  // The agent runtime mutates sessionState.mainAgentState as it progresses,
  // replacing messageHistory with a new array once it adds the user prompt.
  // Comparing array identity detects progress more robustly than length:
  // context pruning could shrink history below its starting length without
  // meaning the runtime never ran.
  const initialMessageHistory = sessionState.mainAgentState.messageHistory

  /** Calculates the current session state if cancelled.
   *
   * This is used when callMainPrompt throws an error. If the agent runtime made
   * any progress (replaced the shared messageHistory), those messages are
   * preserved. Otherwise the user's message is added so it isn't lost.
   */
  function getCancelledSessionState(message: string): SessionState {
    const runtimeMadeProgress =
      sessionState.mainAgentState.messageHistory !== initialMessageHistory

    const state = structuredClone(sessionState)

    // Only add the user's message if the runtime didn't get a chance to add it.
    if (!runtimeMadeProgress && (prompt || preparedContent)) {
      state.mainAgentState.messageHistory.push({
        role: 'user' as const,
        content: buildUserMessageContent(prompt, params, preparedContent),
        tags: ['USER_PROMPT'] as string[],
      })
    }

    // Add error context message
    state.mainAgentState.messageHistory.push({
      role: 'user' as const,
      content: [{ type: 'text' as const, text: withSystemTags(message) }],
    })
    return state
  }
  function getCancelledRunState(
    message?: string,
    termination: RunOutcome['termination'] = runDeadlineExceeded
      ? 'deadline_exhausted'
      : 'cancelled',
  ): RunState {
    message = message ?? 'Run cancelled by user.'
    return projectRunOutcomes(
      {
        sessionState: getCancelledSessionState(message),
        output: {
          type: 'error',
          message,
        },
      },
      {
        runOutcome: {
          termination,
          cause: { code: `run_${termination}`, message },
        },
      },
    )
  }

  host.onCancellationReady()

  // Race memory preparation against the run signal: an abort (user cancel or
  // run timeout) rejects here and the run proceeds through its normal
  // degraded/cancelled paths instead of hanging or crashing. prepareTurn
  // itself never rejects — its own failures degrade the turn internally — so
  // the caught rejection below can only come from the abort race.
  if (memoryV2Coordinator) {
    try {
      await raceAgainstAbort(
        memoryV2Coordinator.prepareTurn({
          agentState: sessionState.mainAgentState,
          trustedUserInputId: promptId,
          query: prompt,
          workspaceState: sessionState.mainAgentState.workspaceState,
          resumeInterruptedTurn,
          signal: runSignal,
        }),
        runSignal,
      )
    } catch (error) {
      logger?.warn(
        { error },
        'Memory V2 turn preparation was aborted or failed; continuing without injected memory',
      )
    }
  }

  if (runSignal.aborted) {
    resolveTerminal(getCancelledRunState(createAbortError(runSignal).message))
    const terminalState = await terminalPromise
    callbacksEnabled = false
    unsubscribeJobEvents()
    return terminalState
  }

  // Only a live, admitted browser adapter can register a capture. Do not
  // accept paths or receipts from model JSON, MCP, overrides or replay.
  const browserEvidenceByCall = new Map<string, WebArtifact[]>()
  const browserEvidenceKey = (toolName: string, callId: string, actorId?: string) =>
    JSON.stringify([toolName, callId, actorId ?? null])
  const legacyBrowserArtifactBudget = { bytes: 0, files: 0 }
  const browserActorOwners = new Map<string, { key: string; owner: BrowserSessionOwner }>()
  const resolveBrowserRunOutcome: NonNullable<AgentRuntimeDeps['resolveRunOutcome']> = async (input) => {
    const isRoot = input.ancestorRunIds.length === 0
    const scopes = [...browserActorOwners].filter(([runId, scope]) =>
      runId === input.runId || (isRoot && !ownsDetachedWork({
        runId,
        rootRunId: scope.owner.rootRunId,
        agentId: scope.owner.parentAgentId,
      })),
    )
    const completed = await Promise.all(scopes.map(async ([runId, scope]) => {
      const settled = await Promise.allSettled([
        browserResearch.closeOwner(scope.key),
        stopBrowserSessionsByOwner(scope.owner),
      ])
      if (settled.some(result => result.status === 'rejected')) return false
      browserActorOwners.delete(runId)
      return true
    }))
    if (completed.every(Boolean)) return host.resolveRunOutcome(input)
    // Journal and all clients must observe one outcome, selected only after
    // the captured actor's physical cleanup has returned.
    const outcome: RunOutcome = input.outcome.termination === 'completed'
      ? { termination: 'cleanup_failure', cause: {
          code: 'browser_cleanup_unconfirmed',
          message: 'Owned browser cleanup could not be confirmed.',
        } }
      : input.outcome
    return host.resolveRunOutcome({ ...input, outcome })
  }
  const retryBrowserCleanup = async (close: () => Promise<void>) => {
    try {
      await close()
    } catch (error) {
      // This is the recovery path. The awaited resolver already selected the
      // terminal outcome for the owning run; a failed retry cannot replace it.
      logger?.warn({ error }, 'Owned browser cleanup retry remains unconfirmed')
    }
  }

  const onResponseChunk = async (
    action: ServerAction<'response-chunk'>,
  ): Promise<void> => {
    if (!callbacksEnabled || runSignal.aborted) {
      return
    }
    const { chunk } = action

    if (typeof chunk !== 'string') {
      // Correlate the runtime's published, validated body with an actual
      // native read on this actor/action. Do this even without a UI callback.
      if (chunk.type === 'tool_result' && chunk.toolName === 'read_files' && chunk.agentId && chunk.actionOutcome) {
        const actor = actorsByInstanceId.get(chunk.agentId)
        const outcome = chunk.actionOutcome
        const start = actor && outcome.runId === actor.runId && outcome.actionId === chunk.toolCallId
          ? gateReadAction({ ...actor, actionId: outcome.actionId, attemptId: outcome.attemptId }) : undefined
        if (actor && start && start.basis.inputHash === outcome.basis.inputHash &&
            (outcome.outcome === 'succeeded' || outcome.outcome === 'failed') && servedGateReadActions.delete(start)) {
          const part = chunk.output[0]
          if (chunk.output.length === 1 && part?.type === 'json') {
            const readerKey = actorKey(actor)
            gateReadEvidence.record(readerKey, part.value)
            const reads = reviewActorsWithPendingReads.get(readerKey)
            reads?.delete(actionKey(start))
            if (reads?.size === 0) reviewActorsWithPendingReads.delete(readerKey)
          }
        }
      }
      if (chunk.type === 'reasoning_delta') {
        handleStreamChunk?.({
          type: 'reasoning_chunk',
          chunk: chunk.text,
          agentId: chunk.agentId ?? chunk.runId,
          ancestorRunIds: chunk.ancestorRunIds,
        })
      } else if (chunk.type === 'tool_result' && handleEvent) {
        const key = browserEvidenceKey(chunk.toolName, chunk.toolCallId, chunk.agentId)
        const receipts = browserEvidenceByCall.get(key)
        browserEvidenceByCall.delete(key)
        const browserEvidence = receipts
          ? await projectBrowserEvidence(receipts, browserEvidenceDelivery === 'inline', runSignal).catch(error => {
              if (runSignal.aborted) return undefined
              throw error
            })
          : undefined
        if (!runSignal.aborted) await handleEvent(browserEvidence ? { ...chunk, browserEvidence } : chunk)
      } else if (chunk.type === 'tool_call' && pendingRenderUIDelivery in chunk) {
        const { [pendingRenderUIDelivery]: offer, ...call } = chunk as RenderUICallWithDelivery
        offer(terminalRequested || call.includeToolCall === false ? undefined : presentRenderUI, call)
        await handleEvent?.(call)
      } else {
        await handleEvent?.(chunk)
      }
      return
    }

    if (handleStreamChunk) {
      await handleStreamChunk(chunk)
    }
  }
  const onSubagentResponseChunk = async (
    action: ServerAction<'subagent-response-chunk'>,
  ) => {
    if (!callbacksEnabled || runSignal.aborted) {
      return
    }
    const { agentId, agentType, chunk, chunkKind, ancestorRunIds } = action

    if (handleStreamChunk && chunk) {
      if (chunkKind === 'reasoning') {
        // Reasoning (thinking) delta from a subagent: emit the SAME
        // reasoning_chunk stream event the root loop's onResponseChunk maps
        // its reasoning_delta events to (ancestorRunIds is required in the
        // CLI's reasoning_chunk shape, so a missing chain falls back to the
        // root reasoning stream with []).
        await handleStreamChunk({
          type: 'reasoning_chunk',
          agentId,
          ancestorRunIds: ancestorRunIds ?? [],
          chunk,
        })
      } else {
        await handleStreamChunk({
          type: 'subagent_chunk',
          agentId,
          agentType,
          chunk,
        })
      }
    }
  }

  const ownedLibrarianCloneDirs = new Set<string>()
  // Per-turn change-gate state for list_jobs digests. Declared in this run
  // closure (not module scope) so every run() call gets a fresh fingerprint
  // and concurrent runs never share suppression state. `null` means no
  // list_jobs digest has been emitted yet this turn, so the first call always
  // returns the full table.
  let lastListJobsFingerprint: string | null = null
  // Per-turn change-gate state for git_status observations. Declared in this
  // run closure (not module scope) so every run() call gets a fresh
  // fingerprint and concurrent runs never share suppression state. `null`
  // means no git_status observation has been emitted yet this turn, so the
  // first call always returns the full observation.
  let lastGitStatusFingerprint: string | null = null
  // Per-run set of already-approved client-origin MCP tool keys (P1-T2).
  // Declared in this run closure (not module scope) so every run() call starts
  // with a fresh approval scope and concurrent runs never share it. The FIRST
  // client-origin call of each (server-config, tool) pair is gated behind the
  // host approver; subsequent calls of the same tool this run run freely.
  const approvedClientMcpTools = new Set<string>()
  // P2-audit-fix-8: production crash-resume driver. Built exactly when a
  // journal reader is wired (the same condition under which the runtime's
  // loop-entry block builds the resume report) and threaded additively into
  // the agent-runtime deps so loopAgentSteps' existing not-clean branch can
  // ACT on the report: re-drive in-flight children (best-effort; recorded)
  // and re-issue interrupted background intents with the durable respawnOf
  // marker. Fail-open by contract; a run with no journalReader gets no
  // resumeDriver field at all and stays byte-identical.
  const resumeDriver = journalReader
    ? createRunResumeDriver({ journalWriter, journalReader, logger })
    : undefined
  // Memory-overhaul P4 build-order item 2: wire the playbook-gate outcome
  // producer against this run's Memory V2 repository, so gate verdicts reach
  // the persisted effectiveness counters in production runs. The helper
  // returns undefined — and the deps below then carry NO key at all — when
  // no repository is configured or the store lacks the optional counter-fold
  // member, so such a run stays byte-identical to an unwired one.
  const onPlaybookGateOutcome = buildPlaybookGateOutcomeReporter(
    memoryV2?.repository,
    logger,
  )
  const onPlaybookShadowObservation = buildPlaybookShadowObservationReporter(
    memoryV2?.repository,
    logger,
  )
  const onNativeToolObservation = buildNativeToolObservationReporter({
    coordinator: memoryV2Coordinator,
    registeredActor: (actor) => registeredActors.get(actorKey(actor)),
    registeredAction: (identity) => actionStarts.get(actionKey(identity)),
    workspaceState: () => sessionState.mainAgentState.workspaceState,
    logger,
  })
  const localDependencies =
    (!fsSource && !projectFiles) ||
    (repositoryIntelligence && repositoryIntelligence.locality === 'local')
  const validationReceipts =
    cwd && localDependencies
      ? createValidationReceiptRegistry({
          projectRoot: cwd,
          workspaceId:
            memoryV2?.projectId ?? workspaceJournal?.workspaceId ?? cwd,
          environment: { ...hostEnvironment, ...env },
          toolVersions: () => ({
            runtime: process.versions.bun
              ? `bun:${process.versions.bun}`
              : `node:${process.version}`,
          }),
        })
      : undefined
  const observeDetachedText = (agentId: string, text: string) => {
    steeringReceiver?.recordDetachedText(agentId, text)
    try { handleDetachedWorkerText?.(agentId, text) } catch {
      // Observability is not action authority and cannot fail the worker.
    }
  }
  const liveCoordination = resumeInterruptedTurn || host.readPlan || agentCoordination === false ? undefined : coordination
  const steeringHandle = steering ?? (liveCoordination ? createRunSteering() : undefined)
  const steeringReceiver =
    resumeInterruptedTurn || host.readPlan
      ? undefined
      : bindRunSteering(steeringHandle, runSignal, () => mailboxController?.onOperatorSteering())
  // An explicit host can enable inboxes for any agent. Without that opt-in,
  // only orchestrators or agents declaring the tool get new native tools.
  // A minimal SDK template must keep its original provider tool contract.
  let agentJobs: ReturnType<typeof createAgentWorkspaceJobs> | undefined
  if (workspaceAgentJobs && cwd && !fsSource && !projectFiles && !resumeInterruptedTurn && !host.readPlan && agentCoordination !== false) {
    try { agentJobs = createAgentWorkspaceJobs(cwd, workspaceAgentJobs, runSignal) }
    catch { /* A changed or missing worktree cannot grant this capability. */ }
  }
  const hasInbox = !!liveCoordination || !!agentJobs || agentCoordination === true ||
    !!rootTemplate?.spawnableAgents?.length || rootTemplate?.toolNames?.includes('agent_inbox') === true
  const mailboxController = resumeInterruptedTurn || host.readPlan || agentCoordination === false || !hasInbox ? undefined : createRunAgentMailbox({
    session: liveCoordination,
    retainRootJobs: taskCustody === undefined,
    workspaceJobs: agentJobs,
    managedWorkers: workspaceManagedWorkers,
    signal: runSignal,
    hasOperatorSteering: (actor) => steeringReceiver?.hasQueued(actor.agentId) === true,
    authorizeTool(actor, actionId, input) {
      const captured = inboxActions.get(inboxActionKey(actor, actionId))
      return !!captured && !captured.signal.aborted && captured.hash === hashActionInput('agent_inbox', input)
    },
    warn: () => logger?.warn({}, 'Coordination inbox could not retain a notice'),
  })
  let ownedSource: ReturnType<typeof createSourceIndex> | undefined
  let liveProducerHost: OwnedLiveProducerHost | undefined
  let releaseProducerHost: (() => Promise<void>) | undefined
  try {
    if (liveCoordination && !runSignal.aborted) {
      releaseCoordination = await liveCoordination.bindLive((text, allowed) => {
        const receipt = steeringReceiver?.steerFromLinkedOperator(text, allowed)
        return receipt?.status === 'queued' ? receipt.settled : undefined
      }, taskCustody)
      if (!releaseCoordination) throw new Error('A turn already owns this coordination session.')
    }
    const diskView = cwd && fsSource === undefined && projectFiles === undefined &&
      !fileFilter && !filesystemPolicy && !overrideTools?.read_files &&
      fs.hostProcessView === true && !isProjectOnlyReadPolicy(admittedRootReadPolicy) &&
      (!transportIndexWorkspace || path.resolve(transportIndexWorkspace) === path.resolve(cwd))
    const indexConfig = loadedProviderConfig.config.indexing
    if (!hostSourceIndex && diskView && cwd && indexConfig.enabled !== false) {
      ownedSource = createSourceIndex({
        root: cwd, config: indexConfig, intelligence: loadedProviderConfig.config.intelligence,
        env: { ...hostEnvironment, OPENBUFF_REPOSITORY_AUTHORITY_SOCKET: selectedAuthoritySocket },
      })
    }
    const sourceIndex = diskView && indexConfig.enabled !== false
      ? hostSourceIndex ?? ownedSource
      : undefined
    if (sourceIndex && cwd && path.resolve(sourceIndex.root) !== path.resolve(cwd)) {
      throw new Error('Source index and run must use the same project root')
    }
    if (
      sourceIndex?.attachProducerHost &&
      cwd &&
      !mainPlanOnly &&
      !resumeInterruptedTurn
    ) {
      liveProducerHost = createLiveProducerHost({
        cwd,
        fs,
        spawn,
        readPolicy: hostServices.readPolicy,
        environment: hostEnvironment,
        resourceFactory: (spec, request) => {
          const scope = executionScopeRegistry.resolve(request.execution)
          return scope.ok ? scope.value.lspResources(spec, request) : scope
        },
        executionContext(signal) {
          const root = [...registeredActors.values()].find(
            (entry) =>
              !entry.parentActor && entry.actor.runId === entry.actor.rootRunId,
          )
          if (!root || isProjectOnlyReadPolicy(root.readPolicy))
            throw new Error(
              'Automatic language producers require a registered local actor',
            )
          const context = contextForInternalActor(root.actor)
          return {
            execution: context.execution,
            signal: signal ? AbortSignal.any([runSignal, signal]) : runSignal,
          }
        },
      })
      releaseProducerHost = sourceIndex.attachProducerHost(liveProducerHost)
    }
    // Source hints may lag a confirmed edit. An unavailable index cannot undo an edit.
    const notifySource = async (event?: FilesystemMutationEvent) => {
      if (!sourceIndex) return
      const actions = event?.actions ?? []
      try {
        await sourceIndex.changed({
          changedPaths: actions.flatMap(a => a.action === 'delete' ? [] : a.action === 'move' ? a.destinationPath ? [a.destinationPath] : [] : [a.path]),
          deletedPaths: actions.filter(a => a.action === 'delete' || a.action === 'move').map(a => a.path),
          complete: actions.length > 0 && actions.every(a => a.action !== 'move' || !!a.destinationPath),
          revision: event?.workspaceRevision,
        })
      } catch {
        logger?.warn('Source index update unavailable. The next query will reconcile the workspace.')
      }
    }
    if (cwd && diskView && repositoryIntelligence !== false && sourceIndex) {
      repairSource = repositoryIntelligence ?? createRepositoryIntelligenceSource(cwd, indexConfig, sourceIndex)
    }
    const intelligence =
      cwd && repositoryIntelligence !== false
        ? new RepositoryIntelligenceService({
            cwd,
            fs,
            memory: memoryV2,
            rootTaskId: sessionState.mainAgentState.memoryV2?.activeTask.taskId,
            takeRootQuery,
            source:
              repairSource ?? repositoryIntelligence ??
              (projectFiles
                ? createVirtualRepositoryIntelligenceSource(projectFiles)
                : sourceIndex
                  ? createRepositoryIntelligenceSource(cwd, indexConfig, sourceIndex)
                  : undefined),
            currentWorkspace: () => sessionState.mainAgentState.workspaceState,
            validationEvidence: (actor) =>
              validationReceipts?.evidence(actor) ?? Promise.resolve(undefined),
          })
        : undefined
    const strictIntelligence = new Map<
      CodebuffFileSystem,
      RepositoryIntelligenceService
    >()
    const archiveReaderParams = {
      repository: memoryV2?.repository,
      allowProjectArchive:
        sessionState.mainAgentState.contextArchiveHydration !==
        'in-memory-only',
      signal: runSignal,
      registeredActor: (actor: ExecutionActor) => {
        const registered = registeredActors.get(actorKey(actor))
        return registered
          ? {
              actor: registered.actor,
              userInputId: registered.userInputId,
              strictProjectReads: isProjectOnlyReadPolicy(
                registered.readPolicy,
              ),
            }
          : undefined
      },
    }
    const backgroundLifecycle: AgentRuntimeDeps['backgroundAgentLifecycle'] = mailboxController || steeringReceiver || repositoryChildCustody
      ? async (event) => {
          await repositoryChildCustody?.background(event)
          if (event.state === 'settled') {
            const status = event.outcome?.completion?.status
            if (status) steeringReceiver?.recordDetachedOutcome(event.agentId, status)
            retireActorCoordination(event.agentId)
          }
          return mailboxController?.onBackgroundLifecycle(event)
        }
      : undefined
    const agentRuntimeImpl = getAgentRuntimeImpl({
      ...(nativeExecution && fsSource === undefined && projectFiles === undefined && !fileFilter && !overrideTools?.read_files
        ? { librarianCheckoutHost: { nativeExecution, filesystemPolicy } }
        : {}),
      pinnedWorkerRoot: managedWorker,
      receiveRunSteering: steeringReceiver?.receive,
      agentMailbox: mailboxController?.receive,
      backgroundAgentLifecycle: repositoryChildCustody && backgroundLifecycle
        ? keepHostBackgroundLifecycle(backgroundLifecycle) : backgroundLifecycle,
      requestAdmissionStore: activeRequestAdmissionStore,
      promptCacheSessionId,
      spendingPolicy: selectedSpendingPolicy,
      requestAdmissionAuthorityId: sessionState.requestAdmission?.authorityId,
      getCompactionRecoveryPlan: recoveryPlan && readCompactionRecoveryPlan ? async ({ actor, userInputId }) => {
        const registered = registeredActors.get(actorKey(actor))
        if (!registered || actor.runId !== actor.rootRunId ||
            registered.userInputId !== userInputId || isProjectOnlyReadPolicy(registered.readPolicy)) return undefined
        const plan = await readCompactionRecoveryPlan(recoveryPlan)
        return plan && typeof plan === 'object' && 'session' in plan && plan.session === recoveryPlan ? plan : undefined
      } : undefined,
      readContextArchiveBodyPage: memoryV2
        ? buildContextArchiveBodyReader(archiveReaderParams)
        : undefined,
      searchContextArchive: memoryV2
        ? buildContextArchiveSearchReader(archiveReaderParams)
        : undefined,
      resolveMemoryAuthority:
        selectedMemoryAuthority === undefined
          ? undefined
          : ({ actor, userInputId }) => {
              const registered = registeredActors.get(actorKey(actor))
              if (
                !registered ||
                !registered.userInputId ||
                registered.userInputId !== userInputId
              )
                throw new Error(
                  'Memory source selection does not match its registered actor/task',
                )
              return selectedMemoryAuthority
            },
      authorizeToolRead,
      getFileSystemForActor: fileSystemForActor,
      getPlaybookValidationEvidence: async (actor) => {
        if (!registeredActors.has(actorKey(actor)))
          throw new Error('Validation evidence actor is not registered')
        return validationReceipts?.evidence(actor)
      },
      prepareRepositoryContext: intelligence ||
        (selectedMemoryAuthority === 'sqlite-v2-opt-in' && memoryV2?.repository?.querySixLayerRecords)
        ? async (request) => {
            const registered = registeredActors.get(actorKey(request.actor))
            if (!registered)
              throw new Error('Repository context actor is not registered')
            if (
              registered.userInputId !== undefined &&
              request.userInputId !== registered.userInputId
            )
              throw new Error(
                'Repository context input does not match its registered actor',
              )
            if (
              request.userInputId !== promptId &&
              !request.userInputId.startsWith(`${promptId}-`)
            )
              throw new Error(
                'Repository context input belongs to another root task',
              )
            if (request.visibilityOnly || !intelligence) {
              const repository = memoryV2?.repository
              if (selectedMemoryAuthority !== 'sqlite-v2-opt-in' || !memoryV2 || !repository?.querySixLayerRecords)
                return undefined
              const { visibilityRevision } = await raceAgainstAbort(
                repository.querySixLayerRecords({
                  projectId: memoryV2.projectId, layers: ['working'], subject: '__visibility__', limit: 1,
                }),
                AbortSignal.any([runSignal, AbortSignal.timeout(3_000)]),
              )
              if (!Number.isSafeInteger(visibilityRevision) || visibilityRevision < 0)
                throw new Error('Invalid memory visibility revision')
              return visibilityRevision
            }
            let compiler = intelligence
            if (isProjectOnlyReadPolicy(registered.readPolicy)) {
              compiler = strictIntelligence.get(registered.fileSystem)!
              if (!compiler) {
                // Cached source/index bytes are not guarded observations. Keep
                // memory/procedure authority separate and attest through the read view.
                compiler = new RepositoryIntelligenceService({
                  cwd: cwd!,
                  fs: registered.fileSystem,
                  memory: memoryV2,
                  rootTaskId: sessionState.mainAgentState.memoryV2?.activeTask.taskId,
                  takeRootQuery,
                  currentWorkspace: () =>
                    sessionState.mainAgentState.workspaceState,
                  validationEvidence: (actor) =>
                    validationReceipts?.evidence(actor) ??
                    Promise.resolve(undefined),
                  source: {
                    async query() {
                      return {
                        freshness: 'degraded',
                        candidates: [],
                        reasons: ['strict-project-read-index-unavailable'],
                      }
                    },
                  },
                })
                strictIntelligence.set(registered.fileSystem, compiler)
              }
            }
            const packet = await raceAgainstAbort(
              compiler.prepare({
                ...request,
                agentType: registered.agentType ?? request.agentType,
                userInputId: registered.userInputId ?? request.userInputId,
                deadlineMs: Date.now() + 3_000,
                signal: runSignal,
              }),
              runSignal,
            )
            // A failed initial visibility read cannot authorize the earlier
            // coordinator result. Repositories without revision support are unchanged.
            if (selectedMemoryAuthority === 'sqlite-v2-opt-in' && memoryV2?.repository?.querySixLayerRecords &&
                packet.visibilityRevision === undefined)
              throw new Error('Memory visibility unavailable during preparation')
            return packet
          }
        : undefined,
      resolveGateWorkspace,
      checkSpecialistReadGaps,
      classifyPlaybookTerminalActions: async (command) =>
        classifyTerminalProcedureActions(command),
      logger,
      retainDetachedAgent: (settled, worker) => {
        host.retainDetachedAgent(settled)
        if (!worker || detachedWork.has(worker.agentId)) return
        detachedWork.set(worker.agentId, settled)
        steeringReceiver?.retainDetached(worker, settled)
        const unsubscribe = jobRegistry.subscribeAll((job, event) => {
          if (job.jobId !== worker.jobId || job.kind !== 'agent' ||
              job.owner.rootRunId !== trustedJobOwner.rootRunId || job.owner.clientSessionId !== promptId ||
              job.owner.parentAgentId !== worker.parentAgentId || runSignal.aborted) return
          const payload = event.payload
          if (payload.type !== 'agent_chunk' || payload.chunkType !== 'text' || typeof payload.data !== 'string') return
          observeDetachedText(worker.agentId, payload.data)
        })
        const release = () => {
          if (detachedWork.get(worker.agentId) === settled) detachedWork.delete(worker.agentId)
          unsubscribe()
          runSignal.removeEventListener('abort', unsubscribe)
        }
        runSignal.addEventListener('abort', unsubscribe, { once: true })
        void settled.then(release, release)
      },
      resolveRunOutcome: resolveBrowserRunOutcome,
      registerExecutionActor,
      readPlanStepOffset: host.readPlan?.original ? runId =>
        runId === host.readPlan!.original!.basis.runId ? host.readPlan!.completedBatches : 0 : undefined,
      bindReadPlanRoot: host.readPlan ? async ({ agentId, userInputId, allocateRunId }) => {
        const readPlan = host.readPlan!
        await readPlan.verifyRoot()
        runSignal.throwIfAborted()
        if (readPlan.original) {
          if (agentId !== readPlan.original.agentId || userInputId !== readPlan.original.userInputId) {
            throw new Error('Read replay root identity does not match the claimed origin.')
          }
          return readPlan.original.basis.runId
        }
        const runId = await allocateRunId()
        if (!runId || !userInputId) throw new Error('Cannot initialize read-plan actor identity.')
        await readPlan.begin(runId, agentId, userInputId)
        return runId
      } : undefined,
      onExecutionActionStart,
      synchronizeWorkspace,
      executionForAction: contextForRegisteredAction,
      executionForActorOperation: contextForInternalActor,
      supervisedExecutionForRequest: (request) => {
        const origin = request.executionHostOperation
        if (origin && request.executionIdentity)
          throw new ExecutionRefusalError({
            ok: false,
            reason: 'invalid-context',
            cause:
              'Supervised launch cannot combine action and host-operation origins',
          })
        const actor = origin?.actor ?? request.executionIdentity
        const registeredActor = actor && registeredActors.get(actorKey(actor))
        if (
          !actor ||
          !registeredActor ||
          JSON.stringify(request.ancestorRunIds) !==
            JSON.stringify([...registeredActor.ancestors, actor.runId])
        )
          throw new ExecutionRefusalError({
            ok: false,
            reason: 'stale-authority',
            cause:
              'Supervised launch ancestry does not match its registered parent',
          })
        if (origin) {
          if (
            origin.purpose !== 'semantic-compaction' &&
            origin.purpose !== 'snapshot-consolidation'
          )
            throw new ExecutionRefusalError({
              ok: false,
              reason: 'invalid-context',
              cause: 'Supervised host-operation purpose is unavailable',
            })
          return contextForInternalActor(origin.actor)
        }
        return contextForRegisteredAction(request.executionIdentity!)
      },
      apiKey,
      hostServices,
      journalWriter,
      journalReader,
      ...(resumeDriver ? { resumeDriver } : {}),
      ...(onPlaybookGateOutcome ? { onPlaybookGateOutcome } : {}),
      ...(onPlaybookShadowObservation ? { onPlaybookShadowObservation } : {}),
      ...(onNativeToolObservation ? { onNativeToolObservation } : {}),
      handleStepsLogChunk: () => {
        // Does nothing for now
      },
      requestToolCall: async ({
        userInputId,
        callId,
        toolName,
        input,
        mcpConfig,
        mcpReference,
        mcpAgentId,
        mcpServerName,
        mcpCatalogGeneration,
        signal: toolSignal,
        executionIdentity,
        executionRequestHash,
      }) => {
        if (runSignal.aborted || (terminalRequested && !canUseDetachedScope(executionIdentity))) {
          throw createAbortError(runSignal)
        }
        if (nativeWorkspaceJournal) {
          await nativeWorkspaceJournal.refresh()
          refreshHostWorkspace()
        }
        if (mcpConfig && typeof mcpCatalogGeneration !== 'number')
          throw new ExecutionRefusalError({
            ok: false,
            reason: 'stale-authority',
            cause: 'MCP dispatch requires a current host catalog generation.',
          })
        const trustedCallId =
          executionIdentity?.actionId ?? callId ?? crypto.randomUUID()
        const parsedInput =
          typeof input === 'string' ? parseJsonBounded(input) : input
        const isEditBatch =
          toolName === 'edit_transaction' && Array.isArray(parsedInput)
        if (
          !parsedInput ||
          typeof parsedInput !== 'object' ||
          (Array.isArray(parsedInput) && !isEditBatch)
        )
          throw new ExecutionRefusalError({
            ok: false,
            reason: 'invalid-context',
            cause:
              'Tool input must be an object or a prepared edit_transaction batch',
          })
        // The runtime forwards preflighted edits as the canonical CHANGES array.
        // Execution options come from the registered action, not that edit batch.
        const toolInput = isEditBatch
          ? {}
          : (parsedInput as Record<string, any>)
        const processSignal = toolSignal
          ? AbortSignal.any([runSignal, toolSignal])
          : runSignal
        const start = executionIdentity
          ? actionStarts.get(actionKey(executionIdentity))
          : undefined
        const capturedExternalAlias =
          Boolean(mcpConfig) ||
          customToolDefinitions?.some(
            (definition) => definition.toolName === toolName,
          )
        if (
          executionIdentity &&
          (!start ||
            start.identity.basisId !== executionIdentity.basisId ||
            (start.toolName !== toolName && !capturedExternalAlias) ||
            executionRequestHash !== hashActionInput(toolName, input))
        )
          throw new ExecutionRefusalError({
            ok: false,
            reason: 'stale-authority',
            cause:
              'Tool request does not match a registered B02 action and exact forwarded input',
          })
        if (managedWorker) {
          const denied = { output: [{ type: 'json' as const, value: { errorCode: 'worker_tool_denied', errorMessage: 'This worker does not have authority for that action.' } }] }
          if (!managedWorker.owns() || capturedExternalAlias || !managedWorker.allowedTools.has(toolName)) return denied
          if (toolName === 'edit_transaction') {
            if (executionIdentity?.runId !== managedWorker.runId || !managedWorker.reviewEdit) return denied
            const approved = await raceAgainstAbort(managedWorker.reviewEdit(trustedCallId, structuredClone(parsedInput), processSignal), processSignal)
            if (approved !== true || processSignal.aborted || !managedWorker.owns() ||
                executionRequestHash !== hashActionInput(toolName, input)) return denied
          }
        }
        const actorEntry = executionIdentity && registeredActors.get(actorKey(executionIdentity))
        const terminalClassification = gateDeliveryRequired && toolName === 'run_terminal_command' && typeof toolInput.command === 'string'
          ? classifyTerminalHarnessAction(toolInput.command) : undefined
        const containsGitCommit = terminalClassification?.action === 'commit' ||
          terminalClassification?.effects?.some(effect => effect.action === 'commit') === true
        const writerMutation = getScopedWriterMutationConstraint()
        if (actorEntry?.scopedWriter || writerMutation) {
          if (capturedExternalAlias || !isScopedWriterTool(toolName) ||
            overrideTools?.[toolName as PublishedToolName] ||
            (toolName === 'str_replace' && overrideTools?.write_file) ||
            (RECOVERY_GATED_MUTATION_TOOLS.has(toolName) && !writerMutation)) {
            return scopedWriterRefusal(
              'Dispatch requires a native, actor-bound tool without an override.',
              writerMutation ? { callId: trustedCallId, toolName } : undefined,
            )
          }
          if (writerMutation && (!actorEntry?.scopedWriter || !cwd || fsSource !== undefined))
            return scopedWriterRefusal(
              'Mutation requires a registered writer actor and the native workspace adapter.',
              { callId: trustedCallId, toolName },
            )
        }
        const actorFileSystem = fileSystemForActor(executionIdentity)
        if (
          isProjectOnlyReadPolicy(actorFileSystem.hostReadPolicy) &&
          (!isStrictProjectReadToolSupported(toolName) ||
            capturedExternalAlias ||
            overrideTools?.[toolName as PublishedToolName] ||
            !hasGuardedProjectReads(actorFileSystem))
        )
          return {
            output: [
              {
                type: 'json',
                value: {
                  errorCode: 'strict_project_reads_unavailable',
                  errorMessage: `strict_project_reads_unavailable: ${toolName} has no verified guarded project-only read view.`,
                },
              },
            ],
          }
        const scope = start?.scope ?? hostServices.directScope
        const planMode = mainPlanOnly || (executionIdentity !== undefined &&
          registeredActors.get(actorKey(executionIdentity))?.planOnly === true)
        if (tmuxPlayback && toolName === tmuxPlaybackToolName && !mcpConfig) {
          const templates = sessionState.fileContext.agentTemplates
          const template = templates?.[actorEntry?.agentType ?? agentId]
          let scoped = false
          for (let entry = actorEntry; entry; entry = entry.parentActor ? registeredActors.get(actorKey(entry.parentActor)) : undefined) {
            const ancestor = templates?.[entry.agentType ?? agentId]
            const profile = ancestor?.terminalPermissionProfile
            scoped ||= !ancestor || !!ancestor.filesystemScope ||
              (entry !== actorEntry && profile !== undefined && profile !== 'full-access' && profile !== 'workspace-write')
          }
          const context = executionIdentity && start && contextForRegisteredAction(executionIdentity)
          if (!context || !actorEntry || start.toolName !== toolName || tmuxModelExposed || planMode || scoped ||
              template?.id !== 'tmux-cli' || template.terminalPermissionProfile !== 'tmux-test' ||
              !template.programmaticToolNames?.includes(toolName) || template.toolNames?.length ||
              !cwd || fsSource !== undefined || projectFiles !== undefined || fileFilter || filesystemPolicy ||
              actorFileSystem.hostProcessView !== true || snapshot.sandboxPolicy.mode !== 'unrestricted' ||
              managedWorker || taskCustody || host.readPlan || reviewBinding || servedConversation ||
              context.mode !== 'assistant' || context.profile.preferredBackend !== 'portable-ts' ||
              !['full-access', 'workspace-write'].includes(context.profile.policy) ||
              context.profile.required.some((capability) => capability !== 'exact-env' && capability !== 'cooperative-cancellation')) {
            return { output: [{ type: 'json', value: { errorMessage: 'Owned playback is unavailable to this actor or host profile.' } }] }
          }
          // Unlike generic custom callbacks, this call is joined on abort:
          // process and scratch custody must settle before the action returns.
          const receipt = await tmuxPlayback(parsedInput, {
            projectRoot: getHostReadProjectRoot(actorEntry.readPolicy).realProjectRoot,
            signal: processSignal,
            actionSignal: context.signal,
            maxMs: hostServices.terminalTimeoutPolicy?.maxSeconds === undefined
              ? undefined : Math.round(hostServices.terminalTimeoutPolicy.maxSeconds * 1000),
          })
          if (receipt?.cleanup.kind === 'failed') logger?.warn('Owned tmux playback cleanup could not be confirmed')
          return { output: [{ type: 'json', value: tmuxPlaybackOutput(receipt, parsedInput) }] }
        }
        const directOptions = processOptionsFor(
          toolName,
          toolInput,
          executionIdentity,
        )
        const registered = start
          ? { ok: true as const, value: start.context }
          : scope.operation({
              signal: processSignal,
              limit: directOptions.limit,
              profile: directOptions.profile,
              mode:
                toolName === 'run_terminal_command' &&
                toolInput.mode === 'user' &&
                !planMode
                  ? 'user'
                  : 'assistant',
            })
        if (!registered.ok) throw new ExecutionRefusalError(registered)
        const executionContext = registered.value
        rememberExecutionScope(executionContext, scope)
        actionApprovalIds.set(
          executionIdentity ? actionKey(executionIdentity) : trustedCallId,
          Object.freeze([
            ...new Set([
              ...(typeof toolInput.approval_receipt_id === 'string'
                ? [toolInput.approval_receipt_id]
                : []),
              ...approvalReceiptIds,
            ]),
          ]),
        )
        if (toolName === 'run_terminal_command') {
          const command = (input as { command?: unknown }).command
          if (typeof command === 'string') {
            const cloneMatch = command.match(
              /^git clone --depth 1 'https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:\.git)?\/?' '(\/tmp\/librarian-[A-Za-z0-9._-]+-[0-9]+)'$/,
            )
            if (cloneMatch?.[1]) ownedLibrarianCloneDirs.add(cloneMatch[1])
          }
        }
        // Capture before the mutation and retain it only after confirmed effects.
        // A later validation call must match its scope, revision and raw postimage.
        const isMutatingToolCall = DIAGNOSTIC_BASELINE_TOOL_NAMES.has(toolName)
        const canHaveUnknownEffects =
          toolName === 'run_terminal_command' ||
          Boolean(mcpConfig) ||
          customToolDefinitions?.some(
            (definition) => definition.toolName === toolName,
          )
        if (isMutatingToolCall || canHaveUnknownEffects) {
          pendingDiagnosticBaseline = undefined
          diagnosticBaselineEpoch += 1
        }
        const baselineEpochForCall = diagnosticBaselineEpoch
        let diagnosticBaseline: DiagnosticCapture | undefined
        if (isMutatingToolCall && cwd && diagnosticPreflightEnabled) {
          let baselineFiles: string[] = []
          try {
            baselineFiles = diagnosticBaselineFiles(toolName, input)
            if (baselineFiles.length > 0) {
              diagnosticBaseline = await captureDiagnosticObservation({
                files: baselineFiles,
                cwd,
                runCommand: diagnosticBaselineRunner,
                env,
                signal: executionContext.signal,
                executionContext,
                phase: 'baseline',
              })
            }
          } catch {
            // Mutation remains fail-open, but a failed capture is not a clean baseline.
            if (baselineFiles.length > 0) {
              diagnosticBaseline = {
                diagnostics: [],
                commands: [],
                coverage: {
                  status: 'unknown',
                  requestedFiles: baselineFiles,
                  observedFiles: [],
                  unobservedFiles: baselineFiles,
                  reasons: ['baseline_capture_failed'],
                },
              }
            }
          }
        }
        const trustedValidation =
          !capturedExternalAlias &&
          !overrideTools?.[toolName as keyof typeof overrideTools] &&
          (toolName === 'run_terminal_command' ||
            toolName === 'run_file_change_hooks') &&
          executionIdentity
        const validationHead = trustedValidation && toolName === 'run_terminal_command'
          ? capturedGateWorkspace?.observeComparisonBasis?.() : undefined
        const validationReuseBasis = validationHead && capturedGateWorkspace
          ? hashActionInput('validation-reuse', { workspace: capturedGateWorkspace.identity, head: validationHead, profile: executionContext.profile })
          : undefined
        const validationAttempt =
          trustedValidation && validationReceipts
            ? await validationReceipts.begin({
                command:
                  toolName === 'run_file_change_hooks'
                    ? 'run_file_change_hooks'
                    : String(toolInput.command ?? ''),
                cwd:
                  typeof toolInput.cwd === 'string'
                    ? path.resolve(cwd ?? '.', toolInput.cwd)
                    : (cwd ?? '.'),
                actor: executionIdentity,
                reuseBasis: validationReuseBasis,
                ...(toolName === 'run_file_change_hooks'
                  ? {
                      validationKind: 'file-change-hooks' as const,
                      nativeHookCommands:
                        capturedHookConfiguration.fileChangeHooks.map(
                          (hook) => hook.command,
                        ),
                    }
                  : {}),
              })
            : undefined
        const isBase2Validator = actorEntry?.ancestors.length === 0 && actorEntry.agentType !== undefined &&
          sessionState.fileContext.agentTemplates?.[actorEntry.agentType]?.programmaticConfig?.base2TurnContext === true
        if (toolName === 'run_terminal_command' && (toolInput.reuse_validation ?? isBase2Validator) === true &&
            (toolInput.process_type === undefined || toolInput.process_type === 'SYNC') &&
            toolInput.save_full_log !== true && toolInput.approval_receipt_id === undefined &&
            !planMode && start && executionIdentity && validationHead &&
            validationHead === capturedGateWorkspace?.observeComparisonBasis?.()) {
          processSignal.throwIfAborted()
          refreshHostWorkspace()
          if (start.workspaceBasis.isCurrent(executionIdentity.basisId, sessionState.mainAgentState.workspaceState)) {
            const receipt = validationReceipts?.reuse(validationAttempt)
            if (receipt) return { output: [{ type: 'json', value: {
              command: receipt.command, startingCwd: receipt.cwd,
              reusedValidationReceiptId: receipt.receiptId,
              message: 'Reused a successful validation receipt for the matching command and inputs. No process was started.',
            } }] }
          }
        }
        let externalHandlerEntered = false
        const scopedBrowserOwner: BrowserSessionOwner = executionIdentity ? {
          clientSessionId: trustedJobOwner.clientSessionId,
          rootRunId: executionIdentity.rootRunId,
          parentRunId: executionIdentity.runId,
          parentAgentId: executionIdentity.agentId,
        } : trustedJobOwner
        const scopedBrowserActor = executionIdentity ? actorKey(executionIdentity) : JSON.stringify(trustedJobOwner)
        if (!capturedExternalAlias && (toolName === 'browser_logs' || toolName === 'web_search')) {
          browserActorOwners.set(scopedBrowserOwner.parentRunId, { key: scopedBrowserActor, owner: scopedBrowserOwner })
        }
        const capturedBrowserArtifacts: WebArtifact[] = []
        const captureBrowserArtifact = (receipt: WebArtifact) => {
          if (capturedBrowserArtifacts.length < 120) capturedBrowserArtifacts.push(receipt)
        }
        let handled:
          | (Awaited<ReturnType<typeof handleToolCall>> & {
              workspaceState?: WorkspaceStateV1
            })
          | undefined
        const dispatchTool = (options: Parameters<typeof handleToolCall>[0]) => {
          const execute = () => handleToolCall(options)
          const executeWithAuthority = () => nativeRepositoryWriter && executionIdentity
            ? withNativeRepositoryAction({
                sessionId: trustedJobOwner.clientSessionId,
                runId: executionIdentity.runId,
                turnId: userInputId ?? promptId,
                taskId: executionIdentity.agentId,
                actionId: executionIdentity.actionId,
                attemptId: executionIdentity.attemptId,
              }, execute)
            : execute()
          if (!writerMutation) return executeWithAuthority()
          const lineage: ExecutionActor[] = []
          for (let entry = actorEntry; entry; entry = entry.parentActor
            ? registeredActors.get(actorKey(entry.parentActor))
            : undefined) {
            lineage.push(entry.actor)
          }
          const checksLease = captureWriterPathLeaseCheck({
            projectRoot: cwd!,
            lineage,
            requiredOwnerDepths: writerMutation.leaseOwnerDepths,
          })
          return withWriterMutationConstraint({
            ...writerMutation,
            allows: (target) => writerMutation.allows(target) && checksLease(target.portablePath),
          }, executeWithAuthority)
        }
        try {
          handled = await dispatchTool({
            action: {
              type: 'tool-call-request',
              requestId: trustedCallId,
              userInputId,
              toolName,
              input,
              mcpConfig: mcpConfig
                ? resolveRunMcpConfig({
                    mcpConfig,
                    mcpReference,
                    mcpAgentId,
                    mcpServerName,
                  }, executionIdentity)
                : undefined,
              mcpReference,
              mcpAgentId,
              mcpServerName,
              mcpCatalogGeneration,
            },
            overrides: overrideTools ?? {},
            ...(toolName === 'query_index' || toolName === 'get_affected_tests'
              ? {
                  nativeQueryIndex: {
                    verificationDatalog,
                    config: loadedProviderConfig.config.indexing,
                    intelligence: loadedProviderConfig.config.intelligence,
                    workspace: transportIndexWorkspace,
                    sourceIndex,
                    customView: Boolean(
                      !diskView ||
                      fsSource !== undefined ||
                      projectFiles !== undefined ||
                      fileFilter ||
                      filesystemPolicy ||
                      overrideTools?.read_files ||
                      actorFileSystem.hostProcessView !== true,
                    ),
                  },
                }
              : {}),
            ...(isNativeAuditTool(toolName)
              ? {
                  nativeAudit: {
                    requestSignal: processSignal,
                    workspace:
                      cwd &&
                      fsSource === undefined &&
                      projectFiles === undefined &&
                      !fileFilter &&
                      !filesystemPolicy &&
                      !overrideTools?.read_files &&
                      actorFileSystem.hostProcessView === true
                        ? {
                            root: cwd,
                            issuer: executionIdentity
                              ? { projectId: cwd, runId: executionIdentity.runId }
                              : undefined,
                          }
                        : undefined,
                  },
                }
              : {}),
            onUnscopedHandlerEntered: () => {
              externalHandlerEntered = true
            },
            shouldObserveUnknownMutation: () =>
              externalHandlerEntered ||
              hostServices.hasObservedTargetStart(executionContext.execution),
            onFilesChanged: async () => {
              await notifySource()
              await onFilesChanged?.()
            },
            onConfirmedWorkspaceTransition: (transition) => {
              start?.workspaceBasis.confirmTransition(transition)
            },
            onFilesystemMutation: async (event) => {
              await notifySource(event)
              if (
                diagnosticBaseline &&
                cwd &&
                baselineEpochForCall === diagnosticBaselineEpoch
              ) {
                const afterHashes: Record<string, string | null> = {}
                for (const changed of event.actions) {
                  afterHashes[path.resolve(cwd, changed.path)] =
                    changed.action === 'delete' || changed.action === 'move'
                      ? null
                      : changed.afterHash
                  if (changed.destinationPath)
                    afterHashes[path.resolve(cwd, changed.destinationPath)] =
                      changed.afterHash
                }
                const files = diagnosticFileSet(
                  cwd,
                  diagnosticBaseline.coverage.requestedFiles,
                )
                const changedFiles = Object.keys(afterHashes).sort()
                if (
                  files.length > 0 &&
                  files.length <= 32 &&
                  files.length === changedFiles.length &&
                  files.every((file, index) => file === changedFiles[index])
                ) {
                  pendingDiagnosticBaseline = {
                    capture: diagnosticBaseline,
                    cwd: path.resolve(cwd),
                    files,
                    mutationCallId: trustedCallId,
                    workspaceRevision: event.workspaceRevision,
                    workspaceSnapshotId: event.workspaceSnapshotId,
                    afterHashes,
                  }
                }
              } else if (isMutatingToolCall) {
                pendingDiagnosticBaseline = undefined
              }
              if (onFilesystemMutation) {
                const owner = executionIdentity && actorEntry && executionIdentity.rootRunId === observedRootRunId &&
                  !parentCompleted && !ownsDetachedWork(executionIdentity)
                  ? { rootRunId: executionIdentity.rootRunId, runId: executionIdentity.runId }
                  : undefined
                await onFilesystemMutation(owner ? { ...event, owner } : event)
              } else await onFilesChanged?.()
            },
            verifyExternalMutation,
            getLanguageIntelligence,
            diagnosticDelta: diagnosticDeltaHook,
            executionContext,
            planMode,
            terminalTimeoutPolicy: hostServices.terminalTimeoutPolicy,
            planTerminalHostProfiles:
              start?.planTerminalHostProfiles ??
              directOptions.planTerminalHostProfiles,
            resources: scope.resources,
            capturedHookConfiguration,
            diagnosticPreflightEnabled,
            terminalShell: hostServices.terminalShell,
            onTerminalOutputStatus: (idleMs) => {
              if (processSignal.aborted || !handleEvent) return
              void onResponseChunk({
                type: 'response-chunk',
                userInputId: promptId,
                chunk: { type: 'terminal_output_status', toolCallId: trustedCallId, idleMs },
              }).catch((error) => logger?.debug({ error }, 'Terminal output status observer failed'))
            },
            getTerminalLaunchMetadata: hostServices.getTerminalLaunchMetadata,
            reviewerBaseline: actorEntry?.parentActor && actorEntry.agentType && executionIdentity &&
              readerFamily(actorEntry.agentType) === 'code-reviewer' ? {
                scope: boundReviewerBaseline,
                record(page) {
                  const scope = boundReviewerBaseline
                  if (!scope || page.headCommit !== scope.head || !page.files.every(file => scope.files.has(file))) return
                  const pages = reviewerBaselinePages.get(executionIdentity.agentId) ?? new Map()
                  reviewerBaselinePages.set(executionIdentity.agentId, pages)
                  if (page.files.length > 1 && (page.patchOffset !== 0 || page.nextPatchOffset !== undefined)) return
                  for (const file of page.files) {
                    const prior = pages.get(file)
                    if (page.patchOffset === 0 || (prior?.digest === page.snapshotId && prior.end !== undefined && page.patchOffset <= prior.end)) {
                      pages.set(file, { digest: page.snapshotId, end: page.nextPatchOffset })
                    }
                  }
                },
              } : undefined,
            prepareReviewedGitStep: hostServices.prepareReviewedGitStep,
            reviewedDelivery: executionIdentity && actorEntry &&
              ((toolName === 'run_terminal_command' && toolInput.permission_profile === 'git-commit') ||
                containsGitCommit ||
                (actorEntry.agentType && readerFamily(actorEntry.agentType) === 'git-committer')) ? {
              async resolve(paths) {
                if (overrideTools?.run_terminal_command || !cwd || !actorEntry.fileSystem.hostProcessView) return undefined
                if (gateDeliveryRequired) {
                  if (!capturedGateWorkspace || !boundGitDelivery || !readGateDeliveryBytes) return undefined
                  const branch = approvedDeliveryBranches.get(actorKey(executionIdentity))
                  const snapshot = branch?.head === boundGitDelivery.head && branch.from === boundGitDelivery.ref
                    ? { ...boundGitDelivery, ref: branch.to } : boundGitDelivery
                  return { workspace: capturedGateWorkspace, snapshot, readDeliveryBytes: readGateDeliveryBytes }
                }
                const workspace = captureGateWorkspace(cwd, processSignal, { standaloneDelivery: true })
                const basis = workspace?.observeGitHead?.()
                if (!workspace || !basis) return undefined
                const status = (await gitStatus({ cwd, capture_basis: true, include_diff: false,
                  signal: processSignal, executionContext }))[0]?.value
                if (!status || !('changes' in status) || !status.changes) return undefined
                const scopes = paths.map(file => file.replace(/^\.\//, '').replace(/\/$/, ''))
                const selected = status.changes.map(change => change.path).filter(file =>
                  scopes.some(scope => file === scope || file.startsWith(`${scope}/`)))
                const files = selected.map(file => observeDeliveryFile(workspace, file)).filter(entry => entry !== undefined)
                return files.length === selected.length ? { workspace, snapshot: { ...basis, files }, readDeliveryBytes: workspace.readDeliveryBytes } : undefined
              },
              recordBranch(result) {
                const native = capturedGateWorkspace?.observeGitHead?.()
                const previousRef = result.previousBranch && result.previousBranch !== 'HEAD'
                  ? `refs/heads/${result.previousBranch}` : undefined
                if (boundGitDelivery && native?.head === boundGitDelivery.head && native.ref === `refs/heads/${result.branch}` &&
                    result.previousBranch && boundGitDelivery.ref === previousRef) {
                  approvedDeliveryBranches.set(actorKey(executionIdentity), { from: boundGitDelivery.ref, to: native.ref, head: native.head })
                }
              },
              record: commit => { publishedDelivery.set(actorKey(executionIdentity), commit) },
              publishedCommit: () => publishedDelivery.get(actorKey(executionIdentity)),
            } : undefined,
            prepareTransferredLaunch: (target) =>
              backgroundReceiver.value.prepareLaunch(executionContext, target),
            resolveMcpRequest: (config) =>
              mcpExecution.request(config, scope, executionContext),
            getBrowserExecution: () => Object.freeze({
              ...executionContext,
              resources: scope.resources,
              get executablePath() { return captureChromeExecutable() },
              policy: planMode ? capturedPlanBrowserPolicy : capturedBrowserPolicy,
              captureArtifact: captureBrowserArtifact,
              artifactBudget: legacyBrowserArtifactBudget,
            }),
            runBrowserResearch: (input) => browserResearch.execute(
              scopedBrowserActor,
              input,
              {
                ...executionContext,
                resources: scope.resources,
                chromePath: captureChromeExecutable,
                captureArtifact: captureBrowserArtifact,
              },
            ),
            customToolDefinitions: customToolDefinitions
              ? Object.fromEntries(
                  customToolDefinitions.map((def) => [def.toolName, def]),
                )
              : {},
            cwd,
            fs: actorFileSystem,
            // Only the SDK-owned native view can bind targeted validation to
            // host Git and hook processes. Adapter-supplied flags aren't proof.
            ...(toolName === 'run_targeted_validation' && fsSource === undefined &&
                projectFiles === undefined && actorFileSystem.hostProcessView === true
              ? { targetedValidationHostReadPolicy: actorFileSystem.hostReadPolicy }
              : {}),
            fileFilter,
            filesystemPolicy,
            intentLog,
            brokerRecoveryBlocked,
            trustedJobOwner,
            workspaceSessionId: workspaceSessionId ?? coordination?.id,
            browserOwner: scopedBrowserOwner,
            logger,
            capabilityIssuer: cwd
              ? {
                  projectId: cwd,
                  runId:
                    executionIdentity?.runId ??
                    sessionState.mainAgentState.runId ??
                    sessionState.mainAgentState.agentId,
                }
              : undefined,
            env,
            inheritEnv,
            harnessStateDir: resolvedHarnessStateDir,
            approvalReceiptIds,
            approvalMode,
            requestApproval,
            approvedClientMcpTools,
            approvalService,
            harnessWorkspaceIdentity: workspaceJournal
              ? {
                  repositoryId: workspaceJournal.repositoryId,
                  workspaceId: workspaceJournal.workspaceId,
                }
              : undefined,
            getWorkspaceState: () => sessionState.mainAgentState.workspaceState,
            setWorkspaceState: (state) => {
              sessionState.mainAgentState.workspaceState = state
            },
            advanceWorkspaceJournal: workspaceJournal
              ? async (change) => {
                    if (!workspaceJournal) {
                      return advanceWorkspaceState(
                        sessionState.mainAgentState.workspaceState,
                        change,
                      )
                    }
                    try {
                      return await workspaceJournal.advance({
                        runId:
                          sessionState.mainAgentState.runId ??
                          sessionState.mainAgentState.agentId,
                        ...change,
                      })
                    } catch (error) {
                      logger?.warn(
                        { error },
                        'Workspace journal write failed; continuing with in-memory workspace state',
                      )
                      workspaceJournal = undefined
                      return advanceWorkspaceState(
                        sessionState.mainAgentState.workspaceState,
                        change,
                      )
                    }
                  }
              : undefined,
            signal: toolName === 'run_targeted_validation' ? processSignal : executionContext.signal,
          })
        } finally {
          if (!handled && validationAttempt)
            await validationReceipts?.complete(validationAttempt, {})
          // Unknown effects are journaled by the host once the actual target may
          // have started, including failed/cancelled processes. Pre-launch refusals
          // cannot advance state. This also covers programmatic terminal calls.
          const metadata = toolNames.includes(toolName as ToolName)
            ? toolMetadata[toolName as ToolName]
            : undefined
          const unscoped =
            capturedExternalAlias ||
            toolName === 'run_terminal_command' ||
            toolName === 'run_file_change_hooks' ||
            toolName === 'run_targeted_validation' ||
            (metadata?.scheduling === 'global' && metadata.kind === 'other')
          if (
            (unscoped &&
              hostServices.hasObservedTargetStart(
                executionContext.execution,
              )) ||
            (externalHandlerEntered && !handled?.canonicalReceipt)
          ) {
            const change = {
              source: `sdk:unscoped:${toolName}`,
              operationId: trustedCallId,
              actions: [{ action: 'unknown' as const }],
            }
            let state: WorkspaceStateV1
            try {
              state = workspaceJournal
                ? await workspaceJournal.advance({
                    runId: trustedJobOwner.rootRunId,
                    ...change,
                  })
                : advanceWorkspaceState(
                    sessionState.mainAgentState.workspaceState,
                    change,
                  )
            } catch (error) {
              logger?.warn(
                { error },
                'Unknown-effect journal write failed; retaining in-memory invalidation',
              )
              workspaceJournal = undefined
              state = advanceWorkspaceState(
                sessionState.mainAgentState.workspaceState,
                change,
              )
            }
            sessionState.mainAgentState.workspaceState = state
            sessionState.mainAgentState.readAuthorizationsByPath = {}
            sessionState.mainAgentState.readAuthorizationHashesByPath = {}
            sessionState.mainAgentState.rawReadAuthorizationHashesByPath = {}
            sessionState.mainAgentState.confirmedPostEditAnchorsByPath = {}
          }
        }
        if (validationAttempt) {
          const nativeValues =
            handled?.output
              .filter((item) => item.type === 'json')
              .map((item) => item.value) ?? []
          const nativeResult =
            nativeValues.length === 1 &&
            nativeValues[0] &&
            typeof nativeValues[0] === 'object'
              ? (nativeValues[0] as Record<string, unknown>)
              : undefined
          await validationReceipts?.complete(
            validationAttempt,
            toolName === 'run_file_change_hooks'
              ? { nativeHooksOutput: handled?.output }
              : {
                  exitCode:
                    nativeResult &&
                    !nativeResult.executionRefusal &&
                    !nativeResult.errorMessage &&
                    nativeResult.process_type !== 'BACKGROUND'
                      ? validationHead === capturedGateWorkspace?.observeComparisonBasis?.() && typeof nativeResult.exitCode === 'number'
                        ? nativeResult.exitCode
                        : undefined
                      : undefined,
                },
          )
        }
        handled = {
          ...handled,
          workspaceState: sessionState.mainAgentState.workspaceState
            ? structuredClone(sessionState.mainAgentState.workspaceState)
            : undefined,
        }
        const directOverride =
          toolName === 'read_files'
            ? overrideTools?.read_files
            : overrideTools?.[
                toolName as Exclude<PublishedToolName, 'read_files'>
              ]
        const fallbackWriteOverride =
          (toolName === 'str_replace' || toolName === 'create_plan') &&
          overrideTools?.write_file
        await memoryV2Coordinator?.recordToolObservation({
          toolName,
          callId: trustedCallId,
          userInputId,
          input,
          output: handled.output,
          workspaceState: sessionState.mainAgentState.workspaceState,
          native:
            toolNames.includes(toolName as ToolName) &&
            !customToolDefinitions?.some(
              (definition) => definition.toolName === toolName,
            ) &&
            !directOverride &&
            !fallbackWriteOverride,
          mcp: Boolean(mcpConfig),
        })
        // Intercept the single dispatch path (model- and agent-initiated calls
        // alike) so an unchanged list_jobs digest doesn't re-inject the full
        // table into the conversation every step. The gate owns the returned
        // output; the per-turn fingerprint lives in this closure.
        if (toolName === 'list_jobs') {
          const gated = applyListJobsDigestGate(
            lastListJobsFingerprint,
            handled.output,
          )
          lastListJobsFingerprint = gated.nextFingerprint
          return { ...handled, output: gated.output }
        } else if (toolName === 'git_status' && (input as { capture_basis?: boolean } | undefined)?.capture_basis !== true) {
          // This interception runs AFTER the tool executed (`handled.output`),
          // so every git_status observation still runs; only its context
          // encoding is compacted when the worktree is byte-identical.
          const gated = applyGitStatusGate(
            lastGitStatusFingerprint,
            handled.output,
          )
          lastGitStatusFingerprint = gated.nextFingerprint
          return { ...handled, output: gated.output }
        }
        if (handleEvent && callId && capturedBrowserArtifacts.length > 0 && !processSignal.aborted) {
          browserEvidenceByCall.set(browserEvidenceKey(toolName, callId, executionIdentity?.agentId ?? trustedJobOwner.parentAgentId), capturedBrowserArtifacts)
        }
        return handled
      },
      requestMcpToolData: async (request) => {
        if (
          isProjectOnlyReadPolicy(
            fileSystemForActor(request.executionActor).hostReadPolicy,
          )
        )
          throw new Error(
            'strict_project_reads_unavailable: MCP discovery has no guarded read contract',
          )
        // Resolve actor, plan lineage and current config binding even on a
        // catalog hit. Never let an empty grant open a connection.
        const config = resolveRunMcpConfig(request, request.executionActor)
        if (request.toolNames?.length === 0 && !request.mcpAliasSelectors?.length)
          return { kind: 'mcp_tool_catalog', schemaVersion: 1, generation: null,
            complete: true, incompleteReasons: [], tools: [], origin: resolveMCPConfigOrigin(config) }
        const scope = scopeForActor(request.executionActor)
        const ownerSignal = request.signal ?? runSignal
        const signal = ownerSignal === runSignal ? runSignal : AbortSignal.any([runSignal, ownerSignal])
        const registered = scope.operation({
          signal,
          profile: hostServices.profile,
          limit: { kind: 'finite', durationMs: 3_000 },
        })
        if (!registered.ok) throw new ExecutionRefusalError(registered)
        return mcpExecution.discover({
          ...request,
          config, scope, context: registered.value, ownerSignal,
          serverName: request.mcpServerName!, reference: request.mcpReference!,
        })
      },
      requestFiles: ({
        filePaths,
        ranges,
        capabilityIssuer,
        executionActor,
        executionIdentity,
        signal: requestSignal,
      }) => {
        const actorFileSystem = fileSystemForActor(executionActor)
        if (executionIdentity) {
          contextForRegisteredAction(executionIdentity)
          if (
            !executionActor ||
            actorKey(executionActor) !== actorKey(executionIdentity)
          )
            throw new Error(
              'Read attribution does not match its registered action',
            )
        }
        if (
          executionActor &&
          capabilityIssuer &&
          (capabilityIssuer.runId !== executionActor.runId ||
            capabilityIssuer.projectId !== cwd)
        )
          throw new Error(
            'Read issuer does not match its registered actor/project',
          )
        const readSignal = requestSignal
          ? AbortSignal.any([runSignal, requestSignal])
          : runSignal
        if (readSignal.aborted || (terminalRequested && !canUseDetachedScope(executionActor))) {
          throw createAbortError(readSignal)
        }
        const scopedWriterOverride = executionActor && overrideTools?.read_files &&
          registeredActors.get(actorKey(executionActor))?.scopedWriter
        if (
          scopedWriterOverride ||
          (isProjectOnlyReadPolicy(actorFileSystem.hostReadPolicy) &&
            (overrideTools?.read_files || !hasGuardedProjectReads(actorFileSystem)))
        ) {
          return Promise.resolve(
            buildReadFilesResultV1(
              [
                ...filePaths.map((path) => ({
                  selector: 'file' as const,
                  path,
                })),
                ...(ranges ?? []).map((range) => ({
                  selector: 'range' as const,
                  path: range.path,
                })),
              ].map((selector, requestIndex) => ({
                ...selector,
                requestIndex,
                status: 'error' as const,
                error: {
                  code: 'unsupported' as const,
                  message: scopedWriterOverride
                    ? `${WRITER_SCOPE_ERROR}: scoped writers cannot use the read_files override.`
                    : 'Strict project reads are unavailable for this adapter or override.',
                  retryable: false,
                },
              })),
            ),
          )
        }
        const gateRead = gateReadAction(executionIdentity)
        const reading = readFiles({
          filePaths,
          ranges,
          override: overrideTools?.read_files,
          fileFilter,
          cwd,
          fs: actorFileSystem,
          signal: readSignal,
          capabilityIssuer,
        })
        return gateRead ? reading.then((result) => {
          if (!readSignal.aborted) servedGateReadActions.add(gateRead)
          return result
        }) : reading
      },
      requestOptionalFile: async ({
        filePath,
        executionActor,
        executionIdentity,
        signal: requestSignal,
      }) => {
        const actorFileSystem = fileSystemForActor(executionActor)
        if (executionIdentity) {
          contextForRegisteredAction(executionIdentity)
          if (
            !executionActor ||
            actorKey(executionActor) !== actorKey(executionIdentity)
          )
            throw new Error(
              'Read attribution does not match its registered action',
            )
        }
        if (
          isProjectOnlyReadPolicy(actorFileSystem.hostReadPolicy) &&
          (overrideTools?.read_files ||
            !hasGuardedProjectReads(actorFileSystem))
        )
          throw new Error(
            'Strict project reads are unavailable for this adapter or override.',
          )
        const readSignal = requestSignal
          ? AbortSignal.any([runSignal, requestSignal])
          : runSignal
        if (readSignal.aborted || (terminalRequested && !canUseDetachedScope(executionActor))) {
          throw createAbortError(readSignal)
        }
        // File-editing tools (str_replace / write_file) validate and
        // apply against this content, so it MUST be the full, untruncated file. The
        // regular read_files rendering truncates large files at 100k chars for the
        // model; using that here corrupts edit validation (e.g. a 4,499-line file
        // appears to have only ~2,889 lines, rejecting valid basedOnRead anchors).
        if (overrideTools?.read_files && executionActor &&
          registeredActors.get(actorKey(executionActor))?.scopedWriter)
          throw new Error(`${WRITER_SCOPE_ERROR}: scoped writers cannot use the read_files override for an edit preimage.`)
        const override = overrideTools?.read_files
        if (override) {
          const raw = await executeOverride({
            override,
            input: { filePaths: [filePath] },
            signal: readSignal,
          })
          const item = normalizeReadFilesOverrideResult({
            filePaths: [filePath],
            raw,
          }).results[0]
          if (
            item?.selector === 'file' &&
            item.status === 'ok' &&
            item.complete &&
            item.metadataComplete === true &&
            typeof item.rawSourceContent === 'string' &&
            item.editAnchor
          ) {
            const decoded = decodeReadCapabilityToken(
              item.editAnchor.readCapability,
            )
            if (
              typeof decoded !== 'string' &&
              decoded.tokenVersion === 'v4' &&
              decoded.rawBasis?.scope === 'whole'
            ) {
              const document = captureTextDocument(
                item.rawSourceContent,
                decoded.rawBasis,
              )
              if (
                item.content === document.observation &&
                decoded.hash === document.observationHash &&
                decoded.startLine === 1 &&
                decoded.endLine === document.maxCapabilityLine &&
                rawReadBasesMatch(item.editAnchor.rawBasis, decoded.rawBasis) &&
                rawReadBasesMatch(
                  decoded.rawBasis,
                  getRawReadBasis(
                    document,
                    1,
                    document.maxCapabilityLine,
                    'whole',
                  ),
                )
              ) {
                if (readSignal.aborted) throw createAbortError(readSignal)
                // Current raw view for edit freshness only; this callback never mints authority.
                return document.rawText
              }
            }
          }
          if (item?.status === 'error' && item.error.code === 'not_found') {
            return null
          }
          const code = item?.status === 'error' ? item.error.code : 'stale_read'
          const message =
            item?.status === 'error'
              ? item.error.message
              : 'The override did not return an authenticated complete lossless source view. Rendered text cannot supply raw edit authority.'
          throw new Error(`read_files ${code}: ${message}`)
        }
        const read = await getFileForEditResult({
          filePath,
          cwd: requireCwd(cwd, 'read_files'),
          fs: actorFileSystem,
          fileFilter,
          signal: readSignal,
        })
        if (readSignal.aborted) throw createAbortError(readSignal)
        if (read.status === 'found') return read.content
        if (read.status === 'not_found') return null
        throw new Error(`read_files ${read.status}: ${read.error.message}`)
      },
      fileSystem: admittedRootReadFileSystem,
      fileFilter,
      sendAction: ({ action }) => {
        // Parent-owned retirement, even after terminal UI output or a hard
        // process exit where the child could not send its own `closed` RPC.
        if ((action.type === 'response-chunk' || action.type === 'subagent-response-chunk') &&
            typeof action.chunk === 'object' && action.chunk.type === 'subagent_finish') {
          retireActorCoordination(action.chunk.agentId)
        }
        if (!callbacksEnabled || terminalRequested) {
          return
        }
        if (action.type === 'action-error') {
          return enqueueCallback(() => onError({ message: action.message }))
        }
        if (action.type === 'response-chunk') {
          return enqueueCallback(() => onResponseChunk(action))
        }
        if (action.type === 'subagent-response-chunk') {
          return enqueueCallback(() => onSubagentResponseChunk(action))
        }
        if (action.type === 'prompt-response') {
          handlePromptResponse({
            action,
            resolve: resolveTerminal,
            onError,
            initialSessionState: sessionState,
          })
          return
        }
        if (action.type === 'prompt-error') {
          handlePromptResponse({
            action,
            resolve: resolveTerminal,
            onError,
            initialSessionState: sessionState,
          })
          return
        }
        return undefined
      },
      sendSubagentChunk: ({
        userInputId,
        agentId,
        agentType,
        chunk,
        prompt,
        forwardToPrompt = true,
        chunkKind,
        ancestorRunIds,
      }) => {
        // Supervised children send their text directly across their private
        // bridge, rather than through the native background-job chunk ring.
        if (!runSignal.aborted && chunkKind !== 'reasoning' && detachedWork.has(agentId) &&
            [...registeredActors.values()].some((registered) =>
              registered.actor.agentId === agentId && registered.userInputId === userInputId)) {
          observeDetachedText(agentId, chunk)
          if (handleDetachedWorkerText) return
        }
        if (!callbacksEnabled || terminalRequested) {
          return
        }
        onSubagentResponseChunk({
          type: 'subagent-response-chunk',
          userInputId,
          agentId,
          agentType,
          chunk,
          prompt,
          forwardToPrompt,
          chunkKind,
          ancestorRunIds,
        })
      },
    })

    if (repositoryChildCustody && agentRuntimeImpl.spawnSupervised) {
      agentRuntimeImpl.spawnSupervised = repositoryChildCustody.wrapSupervised(agentRuntimeImpl.spawnSupervised)
    }

    // Send input
    const userInfo = await raceAgainstAbort(
      agentRuntimeImpl.getUserInfoFromApiKey({
        ...agentRuntimeImpl,
        apiKey,
        fields: ['id'],
      }),
      runSignal,
    ).catch((error) => {
      if (!runSignal.aborted) throw error
      return null
    })
    if (runSignal.aborted) {
      resolveTerminal(getCancelledRunState(createAbortError(runSignal).message))
      const terminalState = await terminalPromise
      await callbackQueue
      callbacksEnabled = false
      unsubscribeJobEvents()
      if (terminalState.sessionState && memoryV2Coordinator) {
        await finishMemoryV2Turn({
          coordinator: memoryV2Coordinator,
          agentState: terminalState.sessionState.mainAgentState,
          output: terminalState.output,
          signal: runSignal,
          logger,
        })
      }
      return terminalState
    }
    if (!userInfo) {
      const terminalState = getCancelledRunState(
        'Invalid API key or user not found',
        'failed',
      )
      if (memoryV2Coordinator) {
        await finishMemoryV2Turn({
          coordinator: memoryV2Coordinator,
          agentState: terminalState.sessionState!.mainAgentState,
          output: terminalState.output,
          signal: runSignal,
          logger,
        })
      }
      // Terminal path: dispose the process-wide jobRegistry listener so it does
      // not leak across runs (same invariant as the aborted path below).
      callbacksEnabled = false
      unsubscribeJobEvents()
      return terminalState
    }

    const userId = userInfo.id

    let settledRuntimeState: RunState | undefined
    const promptExecution = callMainPrompt({
      ...(outputSchema !== undefined ? { runOutputSchema: outputSchema } : {}),
      ...agentRuntimeImpl,
      awaitRenderUIDelivery: presentRenderUI && !resumeInterruptedTurn && !host.readPlan ? true : undefined,
      contextPlannerScope,
      contextPlannerInputOrigin,
      contextPlannerMode,
      promptId,
      action: {
        type: 'prompt',
        promptId,
        prompt,
        promptParams: params,
        content: preparedContent,
        fingerprintId: fingerprintId,
        costMode: costMode ?? 'normal',
        sessionState,
        toolResults: extraToolResults ?? [],
        agentId,
      },
      repoUrl: undefined,
      repoId: undefined,
      clientSessionId: promptId,
      userId,
      extraCodebuffMetadata,
      signal: runSignal,
      onCheckpoint,
      resumeInterruptedTurn,
      maxMissingOutputRetries,
    })
      .then((result) => {
        settledRuntimeState = result
        resolveTerminal(result)
      })
      .catch((error) => {
        let errorMessage =
          error instanceof Error ? error.message : String(error ?? '')
        const apiErrorDetails = extractApiErrorDetails(error)
        const statusCode =
          apiErrorDetails.statusCode ?? getErrorStatusCode(error)
        const {
          countryBlockReason,
          countryCode,
          errorCode,
          ipPrivacySignals,
          message: parsedMessage,
        } = apiErrorDetails
        if (parsedMessage) {
          errorMessage = parsedMessage
        }

        resolveTerminal({
          sessionState: getCancelledSessionState(errorMessage),
          runOutcome: {
            termination: runDeadlineExceeded
              ? 'deadline_exhausted'
              : runSignal.aborted
                ? 'cancelled'
                : 'failed',
            cause: {
              code: runDeadlineExceeded
                ? 'run_deadline_exhausted'
                : runSignal.aborted
                  ? 'run_cancelled'
                  : 'runtime_error',
              message: errorMessage,
            },
          },
          output: {
            type: 'error',
            message: errorMessage,
            ...(statusCode !== undefined && { statusCode }),
            ...(errorCode !== undefined && { error: errorCode }),
            ...(countryCode !== undefined && { countryCode }),
            ...(countryBlockReason !== undefined && { countryBlockReason }),
            ...(ipPrivacySignals !== undefined && { ipPrivacySignals }),
          },
        })
      })

    let terminalState = await terminalPromise
    // A timeout/cancel first aborts the shared signal; cooperative runtime and
    // tools then unwind. Legacy overrides are raced against that signal, so a
    // non-cooperative promise cannot hold the public run open or publish late
    // output. Normal completion also waits for callMainPrompt's cleanup.
    await promptExecution
    // Cancellation may resolve before the runtime records its last in-flight
    // action. Preserve that settled evidence after unwinding, without changing
    // the selected terminal reason or the interruption transcript.
    const settledActions =
      settledRuntimeState?.sessionState?.mainAgentState.actionOutcomes ??
      sessionState.mainAgentState.actionOutcomes
    if (settledActions) {
      terminalState = projectRunOutcomes({
        ...terminalState,
        actionOutcomes: settledActions,
      })
    }
    await callbackQueue
    callbacksEnabled = false
    unsubscribeJobEvents()
    hostServices.rootSignal.removeEventListener('abort', markRootDeadline)
    await afterDetachedJoin(async () => {
      await retryBrowserCleanup(() => stopBrowserSessionsByOwner({
        clientSessionId: trustedJobOwner.clientSessionId,
        rootRunId: trustedJobOwner.rootRunId,
      }))
      try {
        await languageIntelligenceService?.dispose()
      } catch {
        // Best-effort teardown for this run's warm language servers.
      }
    })
    const cleanupLibrarianClone = (cloneDir: string) => {
      try {
        rmSync(cloneDir, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup; the path is constrained to an owned /tmp prefix.
      }
    }
    for (const cloneDir of ownedLibrarianCloneDirs) {
      if (terminalState.output.type === 'error') {
        cleanupLibrarianClone(cloneDir)
        continue
      }
      // Keep successful clones alive long enough for the parent to inspect the
      // returned relevantFiles. Bound the lifetime to avoid permanent leaks.
      const cleanupTimer = setTimeout(
        () => cleanupLibrarianClone(cloneDir),
        30 * 60 * 1000,
      )
      cleanupTimer.unref?.()
    }
    if (callbackFailure) {
      logger?.warn(
        { error: callbackFailure },
        'Run completed after one or more client callbacks failed',
      )
    }
    if (terminalState.sessionState && memoryV2Coordinator) {
      await finishMemoryV2Turn({
        coordinator: memoryV2Coordinator,
        agentState: terminalState.sessionState.mainAgentState,
        output: terminalState.output,
        signal: runSignal,
        logger,
      })
    }
    // Persist task memory whenever a cwd is set. The gate lives in
    // persistRunTaskMemory and deliberately ignores output.type, so cancelled,
    // aborted, and errored runs still contribute the committed memory the
    // session produced (saveMergedTaskMemory merges rather than overwrites).
    // Do not re-add an output.type === 'error' gate here.
    if (!managedWorker) await persistRunTaskMemory({
      cwd,
      terminalState,
      priorMemory: hydratedTaskMemory,
      fs,
      logger,
    })
    return terminalState
  } finally {
    releaseLiveCoordination()
    if (!parentCompleted || runSignal.aborted) steeringReceiver?.close()
    await coordinationReleased
    await afterDetachedJoin(async () => {
      try {
        await agentJobs?.close()
        await retryBrowserCleanup(() => browserResearch.close())
      } finally {
        try {
          await releaseProducerHost?.().catch(() =>
            logger?.warn('Language producer release failed'),
          )
        } finally {
          await liveProducerHost
            ?.dispose()
            .catch(() => logger?.warn('Language producer cleanup failed'))
        }
        await ownedSource?.close().catch(() => logger?.warn('Source index release failed'))
        ;(validationReceipts as { close?: () => void } | undefined)?.close?.()
      }
    })
  }
}

/** Host correlation of completed metadata; never creates an execution operation. */
export function buildNativeToolObservationReporter(params: {
  coordinator?: Pick<MemoryV2Coordinator, 'recordToolObservation'>
  registeredActor: (
    actor: ExecutionActor,
  ) => Readonly<{ actor: ExecutionActor; userInputId?: string }> | undefined
  registeredAction: (identity: ToolExecutionIdentity) =>
    | Readonly<{
        identity: ToolExecutionIdentity
        toolName: string
        nativeObservation?: Readonly<{
          inputHash?: string
          signal: AbortSignal
        }>
      }>
    | undefined
  workspaceState: () => WorkspaceStateV1 | undefined
  logger?: Pick<Logger, 'warn'>
}): AgentRuntimeDeps['onNativeToolObservation'] {
  const coordinator = params.coordinator
  // Configuration, not repository availability, decides whether the seam exists.
  if (!coordinator) return undefined
  const delivered = new Set<string>()
  const sameActor = (left: ExecutionActor, right: ExecutionActor) =>
    left.runId === right.runId &&
    left.rootRunId === right.rootRunId &&
    left.agentId === right.agentId
  return async (observation) => {
    try {
      const actor = params.registeredActor(observation.actor)
      const start = params.registeredAction(observation.executionIdentity)
      const input = toolParams.record_decision.inputSchema.safeParse(
        observation.input,
      )
      const output = toolParams.record_decision.outputSchema.safeParse(
        observation.output,
      )
      if (
        !actor ||
        !start ||
        !sameActor(actor.actor, observation.actor) ||
        !sameActor(actor.actor, start.identity) ||
        hashActionInput(
          'openbuff.native-observation-identity.v1',
          start.identity,
        ) !==
          hashActionInput(
            'openbuff.native-observation-identity.v1',
            observation.executionIdentity,
          ) ||
        observation.toolName !== 'record_decision' ||
        start.toolName !== 'record_decision' ||
        observation.callId !== start.identity.actionId ||
        !actor.userInputId ||
        observation.userInputId !== actor.userInputId ||
        !start.nativeObservation?.inputHash ||
        start.nativeObservation.inputHash !==
          hashActionInput('record_decision', observation.input) ||
        observation.signal !== start.nativeObservation.signal ||
        !input.success ||
        start.nativeObservation.inputHash !==
          hashActionInput('record_decision', input.data) ||
        !output.success ||
        observation.output.some((part) => 'errorMessage' in part.value)
      )
        throw new Error(
          'Native tool observation does not match its private actor/action registration',
        )
      // The original identity/basis stays intact. Its separate metadata hash
      // correlates the parser's final defaults/trim/repairs, not fresh authority.
      const key = JSON.stringify([
        actor.actor.rootRunId,
        actor.actor.runId,
        actor.actor.agentId,
        start.identity.actionId,
        start.identity.attemptId,
      ])
      if (delivered.has(key)) return
      delivered.add(key)
      return await coordinator.recordToolObservation({
        toolName: 'record_decision',
        callId: observation.callId,
        userInputId: actor.userInputId,
        input: cloneDeep(input.data),
        output: cloneDeep(output.data),
        workspaceState: params.workspaceState(),
        native: true,
        mcp: false,
        completed: true,
      })
    } catch (error) {
      try {
        params.logger?.warn(
          { error },
          'Native tool observation is unconfirmed (non-fatal)',
        )
      } catch {
        /* Metadata reporting cannot change the completed native result. */
      }
    }
  }
}

/**
 * Memory-overhaul P4 build-order item 2: builds the playbook-gate outcome
 * reporter wired into this run's agent-runtime deps, so gate verdicts reach
 * the persisted effectiveness counters in production runs (design record
 * .agents/sessions/memory-overhaul-2026-10/design-phase2-4-rederived.md
 * §P4 build order).
 *
 * PURE helper, exported for tests (the applyListJobsDigestGate precedent):
 * it references only the `repository` PARAMETER and the supplied `logger`,
 * never runOnce closure state. Returns `undefined` when no Memory V2
 * repository is configured or the repository lacks the optional
 * `recordPlaybookGateOutcome` member (fakes and backends without playbook
 * support), in which case the runtime deps carry no `onPlaybookGateOutcome`
 * key at all and the run stays byte-identical to an unwired one.
 *
 * The returned closure forwards the STORE signature —
 * `recordPlaybookGateOutcome(event.playbookId, event.outcome)` — never the
 * whole event (`triggerSignature` is not a store parameter), and satisfies
 * the AgentRuntimeDeps contract: it NEVER throws and NEVER rejects. A
 * synchronous store throw is caught and a rejected store promise gets a
 * `.catch()`; both log at debug and no-op. That is the deliberate
 * wiring-site decision: a failed report must not affect the gated tool call,
 * including a store throw like 'The playbook was not found.' (mid-session
 * retirement). The store member is bound to the repository once here so the
 * receiver survives the detached call (it may be a class method).
 */
export function buildPlaybookGateOutcomeReporter(
  repository: MemoryV2ClientConfig['repository'] | undefined,
  logger?: Logger,
): ((event: PlaybookGateOutcomeEvent) => void) | undefined {
  if (!repository?.recordPlaybookGateOutcome) {
    return undefined
  }
  const record = repository.recordPlaybookGateOutcome.bind(repository)
  const logFailure = (error: unknown) =>
    logger?.debug?.({ error }, 'Failed to record playbook gate outcome')
  return (event) => {
    try {
      record(event.playbookId, event.outcome).catch(logFailure)
    } catch (error) {
      logFailure(error)
    }
  }
}

export function buildPlaybookShadowObservationReporter(
  repository: MemoryV2ClientConfig['repository'] | undefined,
  logger?: Logger,
): ((event: PlaybookShadowObservationEvent) => void) | undefined {
  if (!repository?.recordPlaybookShadowObservation) {
    return undefined
  }
  const record = repository.recordPlaybookShadowObservation.bind(repository)
  const logFailure = (error: unknown) =>
    logger?.debug?.({ error }, 'Failed to record playbook shadow observation')
  return (event) => {
    try {
      record(event).catch(logFailure)
    } catch (error) {
      logFailure(error)
    }
  }
}

/**
 * Per-turn change-gate for list_jobs digests. Compares the row fingerprint of
 * the freshly-produced digest (folded with its truncatedCount) against the
 * last fingerprint this turn and, when nothing meaningful changed, swaps the
 * full table for a tiny suppression note.
 *
 * Exported for tests. `lastFingerprint` is the run-closure state (null on the
 * first call of a turn, which always returns the full digest). The caller owns
 * storing `nextFingerprint` back into that state.
 *
 * The suppression payload intentionally omits `jobs` entirely: an empty array
 * would read as "no jobs exist", which is false.
 */

export function applyListJobsDigestGate(
  lastFingerprint: string | null,
  output: ToolResultOutput[],
): { output: ToolResultOutput[]; nextFingerprint: string | null } {
  // Only gate a well-formed single json digest. Overrides, errors, or custom
  // list_jobs shapes are passed through untouched and do not update the gate.
  const first = output[0]
  if (output.length !== 1 || first?.type !== 'json') {
    return { output, nextFingerprint: lastFingerprint }
  }
  const value = first.value
  const jobs =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as { jobs?: unknown }).jobs
      : undefined
  if (!Array.isArray(jobs)) {
    return { output, nextFingerprint: lastFingerprint }
  }
  // fingerprintListJobsRows ignores tail/startedAt by design, so chattiness
  // (new buffered output) and wall-clock drift do not reset the gate. Fold in
  // the digest value's truncatedCount so a change in how many rows were capped
  // off (identical selected rows, different truncation) still busts the gate.
  const rawTruncatedCount = (value as { truncatedCount?: unknown })
    .truncatedCount
  const truncatedCount =
    typeof rawTruncatedCount === 'number' ? rawTruncatedCount : 0
  const nextFingerprint = `${fingerprintListJobsRows(jobs as ListJobsViewRow[])}|${truncatedCount}`
  if (lastFingerprint !== null && nextFingerprint === lastFingerprint) {
    return {
      output: [
        {
          type: 'json',
          value: {
            unchanged: true,
            note: 'No job changes since the previous list_jobs digest this turn; the earlier digest is still current.',
          },
        },
      ],
      nextFingerprint: lastFingerprint,
    }
  }
  return { output, nextFingerprint }
}

/**
 * Per-turn change-gate for git_status observations. Compares the fingerprint
 * of the freshly-produced observation against the last fingerprint this turn
 * and, when the worktree is byte-identical, swaps the full observation for a
 * tiny suppression note.
 *
 * Exported for tests. `lastFingerprint` is the run-closure state (null on the
 * first call of a turn, which always returns the full observation). The caller
 * owns storing `nextFingerprint` back into that state.
 *
 * This gates the BUILT-IN git_status tool result (`gitStatus` in
 * sdk/src/tools/git-status.ts), whose json value is shaped
 * `{ branch?: string, status: string, diff?: string, truncated?: true }`.
 * `status` is the dirty-file porcelain body the base2 gate's
 * `extractGitStatusFiles` parses, so a suppression payload that omits the
 * fields yields the same file set as the prior (identical) observation.
 *
 * The fingerprint serializes every field the tool can return (branch, status,
 * diff, truncated) via an explicit per-field encoding — never
 * `JSON.stringify(value)`, whose key order is not guaranteed. `branch` is
 * included deliberately: a commit changes the branch line while the dirty
 * status/diff can stay fixed, and that must bust the gate.
 *
 * The suppression payload intentionally omits the git fields entirely: an
 * empty `status` would read as "clean tree", which is false. The gate is
 * fail-safe: any result that is not a well-formed single-json git_status
 * observation (including errorMessage shapes) passes through untouched and
 * does not update the fingerprint.
 */
export function applyGitStatusGate(
  lastFingerprint: string | null,
  output: ToolResultOutput[],
): { output: ToolResultOutput[]; nextFingerprint: string | null } {
  // Only gate a well-formed single json git_status result. Overrides, errors,
  // or custom git_status shapes are passed through untouched and do not
  // update the gate.
  const first = output[0]
  if (output.length !== 1 || first?.type !== 'json') {
    return { output, nextFingerprint: lastFingerprint }
  }
  const value = first.value
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { output, nextFingerprint: lastFingerprint }
  }
  const record = value as {
    branch?: unknown
    status?: unknown
    diff?: unknown
    truncated?: unknown
  }
  // `status` (the dirty-file porcelain body) is always present on a real
  // observation; errorMessage results lack it and pass through. `diff` /
  // `branch` / `truncated` are optional (diff only when include_diff ran,
  // branch only when upstream info exists, truncated only when capped).
  if (typeof record.status !== 'string') {
    return { output, nextFingerprint: lastFingerprint }
  }
  // Serialize every field the tool can return via an explicit per-field
  // encoding (never JSON.stringify key order, which is not guaranteed), so
  // any change busts the gate and no returned field is dropped from the
  // comparison. Absent optional fields encode as empty. NUL is a safe
  // separator: git porcelain/diff text never contains it. `branch` is folded
  // in because a commit changes the branch line while status/diff can stay
  // fixed, and that must bust the gate.
  const nextFingerprint = stableHash(
    `branch=${typeof record.branch === 'string' ? record.branch : ''}` +
      '\u0000' +
      `status=${record.status}` +
      '\u0000' +
      `diff=${typeof record.diff === 'string' ? record.diff : ''}` +
      '\u0000' +
      `truncated=${record.truncated === true ? 'true' : ''}`,
  )
  if (lastFingerprint !== null && nextFingerprint === lastFingerprint) {
    return {
      output: [
        {
          type: 'json',
          value: {
            unchanged: true,
            note: 'Worktree is byte-identical to the previous git_status observation this turn; the earlier status/diff/branch/truncated are still current, so do not re-request git_status to retrieve them.',
          },
        },
      ],
      nextFingerprint: lastFingerprint,
    }
  }
  return { output, nextFingerprint }
}

function requireCwd(cwd: string | undefined, toolName: string): string {
  if (!cwd) {
    throw new Error(
      `cwd is required for the ${toolName} tool. Please provide cwd in OpenbuffClientOptions or override the ${toolName} tool.`,
    )
  }
  return cwd
}

function requireCapabilityIssuer(
  capabilityIssuer: ReadCapabilityIssuer | undefined,
  toolName: string,
): ReadCapabilityIssuer {
  if (!capabilityIssuer) {
    throw new Error(
      `a read capability issuer is required for the ${toolName} tool. Please provide cwd in OpenbuffClientOptions or override the ${toolName} tool.`,
    )
  }
  return capabilityIssuer
}

async function readFiles({
  filePaths,
  ranges,
  override,
  fileFilter,
  cwd,
  fs,
  signal,
  capabilityIssuer,
}: {
  filePaths: string[]
  ranges?: FileLineRange[]
  override?: NonNullable<
    Required<OpenbuffClientOptions>['overrideTools']['read_files']
  >
  fileFilter?: FileFilter
  cwd?: string
  fs: CodebuffFileSystem
  signal: AbortSignal
  capabilityIssuer?: ReadCapabilityIssuer
}) {
  if (override) {
    const output = await executeOverride({
      override,
      input: { filePaths, ranges },
      signal,
    })
    return normalizeReadFilesOverrideResult({
      filePaths,
      ranges,
      raw: output,
    })
  }
  return getFilesStructured({
    filePaths,
    ranges,
    cwd: requireCwd(cwd, 'read_files'),
    fs,
    fileFilter,
    signal,
    capabilityIssuer,
  })
}

function scopedWriterRefusal(
  detail: string,
  mutation?: { callId: string; toolName: string },
): { output: ToolResultOutput[] } {
  const message = `${WRITER_SCOPE_ERROR}: ${detail}`
  return { output: [{ type: 'json', value: mutation ? {
    kind: 'native_tool_result_error',
    version: 1,
    toolName: mutation.toolName,
    lifecycle: {
      kind: 'tool_lifecycle', version: 1, callId: mutation.callId,
      sequence: 0, state: 'failed',
    },
    error: { code: 'blocked', message, retryable: false },
    issueCount: 1,
  } : { errorCode: WRITER_SCOPE_ERROR, errorMessage: message } }] }
}

/**
 * Dispatches one client tool call and applies the post-dispatch mutation
 * wiring (workspace state/journal advance plus change-observer notification).
 * Exported so tests can drive that wiring directly instead of only through a
 * full run.
 */
export async function handleToolCall({
  action,
  overrides,
  nativeQueryIndex,
  nativeAudit,
  customToolDefinitions,
  cwd,
  fs,
  fileFilter,
  filesystemPolicy,
  intentLog,
  brokerRecoveryBlocked = false,
  trustedJobOwner,
  workspaceSessionId,
  browserOwner,
  capabilityIssuer,
  logger,
  env,
  inheritEnv = true,
  harnessStateDir,
  approvalReceiptIds,
  approvalMode,
  requestApproval,
  approvedClientMcpTools,
  approvalService,
  harnessWorkspaceIdentity,
  getWorkspaceState,
  setWorkspaceState,
  advanceWorkspaceJournal,
  onConfirmedWorkspaceTransition,
  onUnscopedHandlerEntered,
  shouldObserveUnknownMutation,
  onFilesChanged,
  onFilesystemMutation,
  verifyExternalMutation,
  getLanguageIntelligence,
  diagnosticDelta,
  executionContext,
  planMode = false,
  terminalTimeoutPolicy,
  planTerminalHostProfiles,
  resources,
  capturedHookConfiguration,
  diagnosticPreflightEnabled,
  terminalShell,
  onTerminalOutputStatus,
  getTerminalLaunchMetadata,
  reviewerBaseline,
  reviewedDelivery,
  prepareReviewedGitStep,
  prepareTransferredLaunch,
  resolveMcpRequest,
  getBrowserExecution,
  runBrowserResearch,
  targetedValidationHostReadPolicy,
  signal: requestedSignal,
}: {
  action: ServerAction<'tool-call-request'>
  overrides: NonNullable<OpenbuffClientOptions['overrideTools']>
  nativeQueryIndex?: NativeQueryIndexBinding
  // Private host admission, never sourced from native tool arguments.
  nativeAudit?: { workspace?: NativeAuditWorkspace; requestSignal: AbortSignal }
  customToolDefinitions: Record<string, CustomToolDefinition>
  cwd?: string
  fs: CodebuffFileSystem
  fileFilter?: FileFilter
  filesystemPolicy?: FilesystemAuthorityPolicy
  /** Durable intent authority for this workspace. */
  intentLog?: TransactionIntentLog
  /** Broker initialization discovered unfinished workspace effects. */
  brokerRecoveryBlocked?: boolean
  /** Trusted owner injected into every process-job op; never model-derived. */
  trustedJobOwner: JobOwner
  workspaceSessionId?: string
  browserOwner?: BrowserSessionOwner
  capabilityIssuer?: ReadCapabilityIssuer
  logger?: Logger
  env?: Record<string, string | undefined>
  inheritEnv?: boolean
  harnessStateDir?: string
  approvalReceiptIds: string[]
  approvalMode: HarnessApprovalMode
  requestApproval?: OpenbuffClientOptions['requestApproval']
  /** Per-run set of already-approved client-origin MCP tool keys (P1-T2).
   * Optional so existing direct callers/tests keep working; when absent, the
   * gate still enforces approval but with a fresh local set for this call. */
  approvedClientMcpTools?: Set<string>
  approvalService?: HarnessApprovalService
  harnessWorkspaceIdentity?: {
    repositoryId: string
    workspaceId: string
  }
  getWorkspaceState: () => WorkspaceStateV1 | undefined
  setWorkspaceState: (state: WorkspaceStateV1) => void
  advanceWorkspaceJournal?: (params: {
    source: string
    operationId?: string
    receiptId?: string
    actions: FilesystemMutationEvent['actions']
  }) => WorkspaceStateV1 | Promise<WorkspaceStateV1>
  /** Private composition callback, invoked only for a canonical local transition before LSP sync. */
  onConfirmedWorkspaceTransition?: (
    transition: ConfirmedWorkspaceTransition,
  ) => void
  onUnscopedHandlerEntered?: () => void
  shouldObserveUnknownMutation?: () => boolean
  onFilesChanged?: OpenbuffClientOptions['onFilesChanged']
  onFilesystemMutation?: OpenbuffClientOptions['onFilesystemMutation']
  verifyExternalMutation?: OpenbuffClientOptions['verifyExternalMutation']
  /**
   * P3-T2 (LI-01): lazily builds/returns this run's shared language-intelligence
   * service. Optional so existing direct `handleToolCall` callers keep working;
   * when absent the four LSP read tools fall back to a spawner-less service that
   * degrades each query into a structured result instead of throwing.
   */
  getLanguageIntelligence?: () => LanguageIntelligenceService
  /** Audit fix (B): fail-open diagnostic-delta preflight injector threaded
   * into run_file_change_hooks (and forwarded to run_targeted_validation).
   * Optional so existing direct callers/tests keep working; absent means the
   * preflight seam stays off. The OPENBUFF_DIAGNOSTIC_PREFLIGHT flag check
   * lives inside runFileChangeHooks. */
  diagnosticDelta?: DiagnosticDeltaHook
  executionContext?: ExecutionAdapterContext
  planMode?: boolean
  terminalTimeoutPolicy?: TerminalTimeoutPolicy
  planTerminalHostProfiles?: readonly ProfileRequest['policy'][]
  resources?: BoundResourceFactory
  capturedHookConfiguration?: CapturedHookConfiguration
  diagnosticPreflightEnabled?: boolean
  terminalShell?: Parameters<typeof runTerminalCommand>[0]['terminalShell']
  onTerminalOutputStatus?: (idleMs: number | null) => void
  targetedValidationHostReadPolicy?: Parameters<typeof runTargetedValidation>[0]['hostReadPolicy']
  reviewerBaseline?: {
    scope?: { head: string; files: Set<string> }
    record(page: { headCommit: string; files: string[]; snapshotId: string; patchOffset: number; nextPatchOffset?: number }): void
  }
  reviewedDelivery?: Parameters<typeof runTerminalCommand>[0]['reviewedDelivery']
  prepareReviewedGitStep?: Parameters<typeof runTerminalCommand>[0]['prepareReviewedGitStep']
  getTerminalLaunchMetadata?: Parameters<
    typeof runTerminalCommand
  >[0]['getTerminalLaunchMetadata']
  prepareTransferredLaunch?: Parameters<
    typeof runTerminalCommand
  >[0]['prepareTransferredLaunch']
  resolveMcpRequest?: (config: MCPConfig) => Promise<MediatedMcpRequest>
  getBrowserExecution?: () => Parameters<typeof browserLogs>[2]
  runBrowserResearch?: (input: Parameters<ReturnType<typeof createBrowserResearch>['execute']>[1]) => ReturnType<ReturnType<typeof createBrowserResearch>['execute']>
  signal?: AbortSignal
}): Promise<{
  output: ToolResultOutput[]
  canonicalReceipt?: CommitReceiptV1
}> {
  const toolName = action.toolName
  const signal = executionContext?.signal ?? requestedSignal
  const lspRequest = executionContext
    ? { execution: executionContext.execution, signal }
    : undefined
  // P3-T2 (LI-01): resolve the shared language-intelligence service. runOnce
  // injects a getter closing over this run's spawn/cwd; direct handleToolCall
  // callers (tests) fall back to a spawner-less service whose queries degrade
  // into a structured errorMessage result rather than throwing.
  let fallbackLanguageIntelligence: LanguageIntelligenceService | undefined
  const resolveLanguageIntelligence = (): LanguageIntelligenceService => {
    if (getLanguageIntelligence) return getLanguageIntelligence()
    fallbackLanguageIntelligence ??= createLanguageIntelligence({
      cwd: requireCwd(cwd, 'language intelligence'),
      // Direct handleToolCall callers (tests) run against THIS call's fs, so
      // the splice seam is still filesystem-owned rather than raw node disk.
      fs,
    })
    return fallbackLanguageIntelligence
  }
  const input =
    typeof action.input === 'string'
      ? parseJsonBounded(action.input)
      : action.input
  const normalizedAction =
    input === action.input ? action : { ...action, input }

  if (signal?.aborted) {
    throw createAbortError(signal)
  }
  if (
    isProjectOnlyReadPolicy(fs.hostReadPolicy) &&
    (!isStrictProjectReadToolSupported(toolName) ||
      action.mcpConfig ||
      customToolDefinitions[toolName] ||
      overrides[toolName as PublishedToolName] ||
      !hasGuardedProjectReads(fs))
  ) {
    return {
      output: [
        {
          type: 'json',
          value: {
            errorCode: 'strict_project_reads_unavailable',
            errorMessage: `strict_project_reads_unavailable: ${toolName} has no verified guarded project-only read view.`,
          },
        },
      ],
    }
  }

  // Recheck before invoking a participating mutator, including overrides.
  // A pending intent is an operator recovery condition, not a stale read.
  if (!action.mcpConfig && RECOVERY_GATED_MUTATION_TOOLS.has(toolName)) {
    let blocked = brokerRecoveryBlocked
    let transactionIds: string[] = []
    if (!blocked && intentLog && cwd) {
      try {
        const recovery = await recoverAndRevertInterruptedTransactions({
          intentLog,
          cwd,
          fs,
          logger,
        })
        if (!recovery.ok) {
          blocked = true
          transactionIds = recovery.transactionIds.slice(0, 16)
        }
      } catch (error) {
        blocked = true
        logger?.warn({ error }, 'Workspace mutation recovery check failed')
      }
    }
    if (signal?.aborted) throw createAbortError(signal)
    if (blocked) {
      return {
        output: [
          {
            type: 'json',
            value: {
              errorCode: 'recovery_required',
              errorMessage:
                'Workspace mutation recovery is required. No edits from this call were applied. Inspect the pending workspace transaction or broker receipt before retrying.',
              recovery: {
                kind: brokerRecoveryBlocked ? 'broker' : 'transaction_intent',
                transactionIds,
              },
            },
          },
        ],
      }
    }
  }

  // Handle MCP tool calls when mcpConfig is present
  if (action.mcpConfig) {
    // P1-T2: gate the FIRST call of each tool from a `client`-origin MCP
    // config behind the host approval callback. Trusted origins
    // (`user`/`project`, and any explicitly trusted mark) proceed unchanged
    // with no approval. `resolveMCPConfigOrigin` fails closed to `client` for
    // unmarked configs, so an unmarked config is gated too — matching every
    // other origin consumer.
    if (resolveMCPConfigOrigin(action.mcpConfig) === 'client') {
      // Stable per-(server-config, tool) key. `getMCPClientCacheKey` is the
      // same identity `getMCPClient` computes downstream, so computing it here
      // first is safe. If it can ever throw for a malformed config, fall back
      // to a JSON key so a key failure never bypasses the gate.
      let cacheKey: string
      try {
        cacheKey = getMCPClientCacheKey(action.mcpConfig, { origin: 'client' })
      } catch {
        cacheKey = JSON.stringify(action.mcpConfig)
      }
      const approvalKey = `${cacheKey}\u0000${toolName}`
      // When no per-run set is threaded in, use a fresh local set so behavior
      // is defined (the gate still enforces approval for this call).
      const approvedTools = approvedClientMcpTools ?? new Set<string>()
      if (!approvedTools.has(approvalKey)) {
        if (requestApproval) {
          // NUL-free, human-readable approval target derived from the config.
          const serverLabel =
            action.mcpConfig.type === 'stdio'
              ? action.mcpConfig.command
              : action.mcpConfig.url
          const approved = await requestApproval({
            action: 'mcp-tool',
            target: `${serverLabel} ${toolName}`,
            commandHash: hashCommand(approvalKey),
            reason: `MCP tool '${toolName}' comes from a client-supplied (untrusted) MCP server and is running for the first time this run.`,
            risk: 'high',
          })
          if (!approved) {
            // Denied: do NOT call the tool. Return the same error-output shape
            // the branch uses for a thrown MCP error so callers parse it
            // identically to a failed call.
            return {
              output: [
                {
                  type: 'json',
                  value: {
                    errorMessage: `Client MCP tool '${toolName}' was denied approval.`,
                  },
                },
              ],
            }
          }
        }
        // Approved by the host, or fail-open when no host approver exists
        // (headless/CI). Record the key so subsequent calls of this same tool
        // this run run freely.
        approvedTools.add(approvalKey)
      }
    }
    try {
      if (
        input !== undefined &&
        (input === null || typeof input !== 'object' || Array.isArray(input))
      )
        throw new Error('MCP tool arguments must be an object.')
      if (!resolveMcpRequest)
        throw new ExecutionRefusalError({
          ok: false,
          reason: 'unavailable',
          cause: 'Captured MCP execution context is unavailable',
        })
      const request = await resolveMcpRequest(action.mcpConfig)
      try {
        if (
          typeof action.mcpCatalogGeneration === 'number' &&
          request.generation !== action.mcpCatalogGeneration
        ) {
          throw new Error(
            'MCP tool catalog changed before dispatch; rediscover the server tools before retrying.',
          )
        }
        onUnscopedHandlerEntered?.()
        const result = await request.callTool(
          {
            name: toolName,
            arguments: input as Record<string, unknown> | undefined,
          },
          undefined,
          { signal },
        )
        return { output: result }
      } finally {
        request.release()
      }
    } catch (error) {
      return {
        output: [
          {
            type: 'json',
            value: {
              errorMessage:
                error instanceof Error ? error.message : String(error),
              ...(error instanceof McpError
                ? mcpProtocolError(error)
                : isExecutionRefusalError(error)
                  ? { executionRefusal: error.refusal }
                  : executionRefusalFromError(error)),
            },
          },
        ],
      }
    }
  }

  let result: ToolResultOutput[]
  let canonicalReceipt: CommitReceiptV1 | undefined
  let confirmedWorkspaceState: WorkspaceStateV1 | undefined
  // Returned by tools whose declared output is a compact receipt rather than
  // the file_mutation_result payload (write_audit_findings, rename_symbol,
  // code_action), so the post-dispatch mutation block below still observes
  // their filesystem actions. It is returned for applied AND not_applied
  // writes, so the
  // `getConfirmedAppliedActionsV1` gate below — not its presence — decides
  // whether anything landed. That receipt intentionally stays compact: the
  // emitted FilesystemMutationEvent, which carries
  // workspaceRevision/workspaceSnapshotId, is the correlation channel for the
  // artifact write.
  let compactReceiptMutation: FileMutationResultV1 | undefined
  if (!toolNames.includes(toolName as ToolName)) {
    const customToolHandler = customToolDefinitions[toolName]

    if (!customToolHandler) {
      throw new Error(
        `Custom tool handler not found for user input ID ${action.userInputId}`,
      )
    }
    // Apply the original schema once at the host execution boundary. Provider
    // projections cannot preserve Zod defaults, transforms, async refinements
    // or UTF-16 length semantics. JSON-only legacy hosts are validated here too;
    // a serialized descriptor must never become an unvalidated handler call.
    let customInput = input
    {
      let inputSchema = customToolHandler.inputSchema
      if (typeof inputSchema?.safeParseAsync !== 'function') {
        try {
          inputSchema = jsonSchemaToZod(inputSchema)
        } catch (error) {
          return {
            output: [
              {
                type: 'json',
                value: {
                  errorMessage: `Unsupported input schema for ${toolName}: ${String(error)}`,
                },
              },
            ],
          }
        }
      }
      const validation = inputSchema.safeParseAsync(input)
      const parsed = signal
        ? await raceAgainstAbort(validation, signal)
        : await validation
      if (!parsed.success) {
        const details = parsed.error.issues
          .map((issue) => {
            const path = issue.path.map(String).join('.') || 'input'
            return `${path}: ${issue.message}`
          })
          .join('; ')
        return {
          output: [
            {
              type: 'json',
              value: {
                errorMessage: `Invalid parameters for ${toolName}: ${details}`,
              },
            },
          ],
        }
      }
      customInput = parsed.data
    }
    const authorizedPaths: NonNullable<
      CustomToolExecutionContext['authorizedPaths']
    >[number][] = []
    if (customToolHandler.pathParameters?.length) {
      try {
        if (!cwd)
          throw new Error(
            'The host requires a project root for declared filesystem effects.',
          )
        const authority = getDefaultFilesystemAuthority(
          cwd,
          fs,
          fileFilter,
          filesystemPolicy,
        )
        for (const target of selectExternalToolPaths(
          customInput,
          customToolHandler.pathParameters,
        )) {
          if (!isSafeProjectRelativePath(target.path))
            throw new Error('Declared tool path has an unsafe path form.')
          let operationPath: string
          if (target.access === 'write') {
            const pendingAuthorization = authority.authorizePath(
              target.path,
              'overwrite',
            )
            const authorization = signal
              ? await raceAgainstAbort(pendingAuthorization, signal)
              : await pendingAuthorization
            if (!authorization.allowed)
              throw new Error(
                `Declared write path refused (${authorization.code}).`,
              )
            operationPath = authorization.path.operationPath
          } else {
            const resolved = await resolveFilePathForFileSystemReadOperation(
              cwd,
              target.path,
              fs,
            )
            if (!resolved)
              throw new Error(
                'Declared read path is outside the allowed filesystem scope.',
              )
            const aliases = getScopedReadPolicyAliases(
              resolved.scope,
              resolved.operationPath,
            )
            if (
              fileFilter &&
              aliases.some((alias) => fileFilter(alias).status === 'blocked')
            )
              throw new Error('Declared read path refused (custom_filter).')
            const evaluation = authority.policy.evaluate({
              operation: 'read',
              phase: 'resolve',
              portablePath: resolved.relativePath,
              canonicalPath: resolved.operationPath,
              canonicalParentPath: path.dirname(resolved.operationPath),
            })
            const decision = signal
              ? await raceAgainstAbort(Promise.resolve(evaluation), signal)
              : await evaluation
            if (!decision.allowed)
              throw new Error(
                `Declared read path refused (${decision.code ?? 'host_policy'}).`,
              )
            operationPath = resolved.operationPath
          }
          authorizedPaths.push(
            Object.freeze({
              ...target,
              inputPath: target.path,
              path: operationPath,
            }),
          )
          signal?.throwIfAborted()
        }
      } catch (error) {
        signal?.throwIfAborted()
        return {
          output: [
            {
              type: 'json',
              value: { errorMessage: String(error), permissionDenied: true },
            },
          ],
        }
      }
    }
    const customExecutionContext: CustomToolExecutionContext = {
      signal,
      execution: executionContext,
      ...(authorizedPaths.length
        ? { authorizedPaths: Object.freeze(authorizedPaths) }
        : {}),
    }
    onUnscopedHandlerEntered?.()
    return {
      output: signal
        ? await raceAgainstAbort(
            customToolHandler.execute(customInput, customExecutionContext),
            signal,
          )
        : await customToolHandler.execute(customInput, customExecutionContext),
    }
  }

  try {
    let override =
      toolName === 'read_files'
        ? undefined
        : overrides[toolName as Exclude<PublishedToolName, 'read_files'>]
    if (
      !override &&
      (toolName === 'str_replace' || toolName === 'create_plan')
    ) {
      // Reuse the write_file override for single-file editing tools that send
      // FileChange-shaped payloads to the client.
      override = overrides['write_file']
    }

    const isClientTool = clientToolNames.includes(toolName as ClientToolName)
    if (!override && !isClientTool) {
      throw new Error(
        `Tool not implemented in SDK. Please provide an override or modify your agent to not use this tool: ${toolName}`,
      )
    }
    const parsed = isClientTool
      ? clientToolCallSchema.parse(normalizedAction)
      : undefined

    if (override && planMode && toolName === 'run_terminal_command') {
      const cause =
        'plan_mode_read_only: plan terminal overrides have no verified native read-only enforcement contract. File and search tools remain available.'
      return {
        output: [
          {
            type: 'json',
            value: {
              command:
                typeof (input as { command?: unknown }).command === 'string'
                  ? (input as { command: string }).command
                  : '',
              errorCode: 'plan_mode_read_only',
              errorMessage: cause,
              permissionProfile: 'read-only',
              permissionDenied: true,
              executionRefusal: { ok: false, reason: 'denied', cause },
            },
          },
        ],
      }
    }
    if (override) {
      onUnscopedHandlerEntered?.()
      const overrideSignal = signal ?? new AbortController().signal
      try {
        result = (await executeOverride({
          override: override as OverrideDescriptor<
            typeof input,
            ToolResultOutput[]
          >,
          input,
          signal: overrideSignal,
          executionContext,
        })) as ToolResultOutput[]
      } catch (error) {
        if (!overrideSignal.aborted) throw error
        const refusal = refusalForSignal(overrideSignal)
        // A timed-out override has no attested effect. Preserve the captured
        // action refusal rather than returning an untyped recovered error.
        return {
          output: [
            {
              type: 'json',
              value: { errorMessage: refusal.cause, executionRefusal: refusal },
            },
          ],
        }
      }
      if (
        toolName === 'write_file' ||
        toolName === 'str_replace' ||
        toolName === 'create_plan' ||
        toolName === 'edit_transaction' ||
        // Compact-receipt mutating tool: an override for it can still return a
        // `file_mutation_result` part, which would otherwise self-certify
        // `applied` and advance workspace state/journal without attestation.
        toolName === 'write_audit_findings' ||
        toolName === 'replace_range'
      ) {
        result = await Promise.all(
          result.map(async (part) => {
            if (part.type !== 'json') return part
            const parsed = fileMutationResultV1Schema.safeParse(part.value)
            if (!parsed.success) return part
            if (
              verifyExternalMutation &&
              (await verifyExternalMutation({
                toolName,
                callId: action.requestId,
                result: parsed.data,
              }))
            ) {
              if (parsed.data.authorityReceipt?.callId === action.requestId) {
                canonicalReceipt = parsed.data.authorityReceipt
              }
              return part
            }
            return {
              type: 'json' as const,
              value: fileMutationResultV1Schema.parse({
                ...parsed.data,
                outcome: 'unconfirmed',
                actions: parsed.data.actions.map((action) => ({
                  ...action,
                  outcome: 'unconfirmed',
                  beforeHash: null,
                  afterHash: null,
                  rollback: undefined,
                })),
                authorityTier: null,
                receiptId: undefined,
                errors: [
                  ...parsed.data.errors,
                  {
                    code: 'malformed_result',
                    message:
                      'External mutation overrides cannot self-certify filesystem application.',
                    retryable: false,
                  },
                ],
                freshCapabilities: [],
              }),
            }
          }),
        )
      }
    } else if (toolName === 'end_turn') {
      // Mirror the runtime end_turn handler's fail-closed scoping: list ONLY
      // jobs owned by THIS run's trusted owner (the registry pairs owner
      // equality on clientSessionId + rootRunId). An unscoped
      // `listRunning()` here would surface other client sessions' jobs.
      const runningJobs = jobRegistry
        .listRunning({
          clientSessionId: trustedJobOwner.clientSessionId,
          rootRunId: trustedJobOwner.rootRunId,
        })
        .filter((job) => job.kind === 'process')
      result = [
        {
          type: 'json',
          value:
            runningJobs.length === 0
              ? { message: 'Turn ended.' }
              : {
                  message: `Turn ended. ${runningJobs.length} background job(s) are still running. Use check_job/read_logs/kill_job to manage them.`,
                  pendingBackgroundJobs: runningJobs.slice(0, 5).map((job) => ({
                    jobId: job.jobId,
                    command: job.label,
                    startedAt: job.startedAt ?? job.createdAt,
                  })),
                  ...(runningJobs.length > 5
                    ? { pendingBackgroundJobsTruncated: runningJobs.length - 5 }
                    : {}),
                },
        },
      ]
    } else if (toolName === 'write_audit_findings') {
      const audit = await writeAuditFindings({
        parameters: input,
        cwd: requireCwd(cwd, toolName),
        fs,
        signal,
        fileFilter,
        filesystemPolicy,
        callId: action.requestId,
        logger,
      })
      result = audit.output
      compactReceiptMutation = audit.mutation
    } else if (
      toolName === 'write_file' ||
      toolName === 'str_replace' ||
      toolName === 'create_plan'
    ) {
      result = await changeFile({
        parameters: input,
        cwd: requireCwd(cwd, toolName),
        fs,
        signal,
        fileFilter,
        filesystemPolicy,
        capabilityIssuer,
        callId: action.requestId,
        logger,
      })
    } else if (toolName === 'edit_transaction') {
      result = await changeFiles({
        parameters: input,
        cwd: requireCwd(cwd, toolName),
        fs,
        signal,
        fileFilter,
        filesystemPolicy,
        intentLog,
        capabilityIssuer,
        callId: action.requestId,
        logger,
      })
    } else if (toolName === 'replace_range') {
      result = await replaceRange({
        parameters: input,
        cwd: requireCwd(cwd, toolName),
        fs,
        signal,
        fileFilter,
        filesystemPolicy,
        // The issuer is constructed exactly when `cwd` is set; assert it
        // explicitly rather than depending on evaluation order of the sibling
        // `cwd: requireCwd(...)` property.
        capabilityIssuer: requireCapabilityIssuer(capabilityIssuer, toolName),
        callId: action.requestId,
        logger,
      })
    } else if (toolName === 'run_terminal_command') {
      const projectRoot = requireCwd(cwd, 'run_terminal_command')
      if (parsed?.toolName !== 'run_terminal_command') {
        throw new Error(
          'Expected a parsed run_terminal_command client tool call',
        )
      }
      const terminalInput = planMode
        ? {
            ...parsed.input,
            mode: 'assistant' as const,
            permission_profile: 'read-only' as const,
          }
        : parsed.input
      // Plan profiles are bound to the original host request, not merely
      // checked lexically. Keep the original host/task gates as additional
      // restrictions; execute-mode declarations retain their existing behavior.
      const hostProfileRefusal = planTerminalHostProfiles
        ?.map((declaredProfile) =>
          refuseByDeclaredTerminalProfile({
            command: terminalInput.command,
            declaredProfile,
            enforceCapturedProfile: true,
            hostProfile: executionContext?.profile.policy,
            mode: 'assistant',
            projectRoot: executionContext?.projectRoot ?? projectRoot,
            allowedPaths: executionContext?.allowedPaths,
            cwd: terminalInput.cwd,
          }),
        )
        .find((refusal) => refusal !== undefined)
      const declaredProfileRefusal = refuseByDeclaredTerminalProfile({
        command: terminalInput.command,
        declaredProfile: terminalInput.permission_profile,
        hostProfile: executionContext?.profile.policy,
        mode: executionContext?.mode ?? terminalInput.mode,
        projectRoot: executionContext?.projectRoot ?? projectRoot,
        allowedPaths:
          terminalInput.allowed_paths ?? executionContext?.allowedPaths,
        cwd: terminalInput.cwd,
      })
      result =
        hostProfileRefusal ??
        declaredProfileRefusal ??
        (await runTerminalCommand({
          ...terminalInput,
          permission_profile:
            (executionContext?.profile
              .policy as typeof terminalInput.permission_profile) ??
            terminalInput.permission_profile,
          // Only an explicitly selected host default adds an execution-time timeout.
          timeout_seconds: terminalInput.timeout_seconds,
          // A payload cannot replace the root-captured policy.
          timeoutPolicy: terminalTimeoutPolicy,
          // Ownership identity is runtime-injected from trusted run state; any
          // model-supplied `owner` in terminalInput is overridden here.
          owner: trustedJobOwner,
          workspaceSessionId,
          workspaceService: undefined,
          workspaceServiceApproval: undefined,
          cwd: path.resolve(projectRoot, terminalInput.cwd ?? '.'),
          projectRoot,
          env,
          inheritEnv,
          signal,
          executionContext,
          terminalShell,
          ...(onTerminalOutputStatus && {
            onIdleOutput: ({ idleMs }) => onTerminalOutputStatus(Math.round(idleMs)),
            onOutputResumed: () => onTerminalOutputStatus(null),
          }),
          getTerminalLaunchMetadata,
          reviewedDelivery,
          prepareReviewedGitStep,
          prepareTransferredLaunch,
        }))
      if (planMode) {
        result = result.map((part) => {
          if (
            part.type !== 'json' ||
            !part.value ||
            typeof part.value !== 'object'
          )
            return part
          const value = part.value as Record<string, unknown>
          const refusal = value.executionRefusal as
            | { reason?: string }
            | undefined
          if (
            value.permissionDenied !== true &&
            !['denied', 'unavailable', 'invalid-context'].includes(
              refusal?.reason ?? '',
            )
          )
            return part
          return {
            ...part,
            value: {
              ...value,
              errorCode: 'plan_mode_read_only',
              errorMessage:
                `plan_mode_read_only: plan terminal commands require verified native read-only enforcement. File and search tools remain available. ${value.errorMessage ?? ''}`.trim(),
            },
          }
        })
      }
    } else if (toolName === 'read_image') {
      result = await readImages({
        paths: (input as { paths: string[] }).paths,
        cwd: requireCwd(cwd, 'read_image'),
        fs,
        signal,
        fileFilter,
      })
    } else if (toolName === 'inspect_3d_asset') {
      if (fs.hostProcessView === false) {
        throw new Error(
          'inspect_3d_asset is unsupported because this filesystem adapter declares a different host process view.',
        )
      }
      result = await inspect3dAsset({
        path: (input as { path: string }).path,
        cwd: requireCwd(cwd, 'inspect_3d_asset'),
        fs,
        signal,
        execution: executionContext,
        fileFilter,
      })
    } else if (toolName === 'render_3d_preview') {
      if (fs.hostProcessView === false) {
        throw new Error(
          'render_3d_preview is unsupported because this filesystem adapter declares a different host process view.',
        )
      }
      const previewInput = input as {
        path: string
        views: Array<'camera' | 'perspective' | 'front' | 'side' | 'top'>
        mode: 'material' | 'clay' | 'wireframe'
        width: number
        height: number
      }
      result = await render3dPreview({
        ...previewInput,
        cwd: requireCwd(cwd, 'render_3d_preview'),
        fs,
        signal,
        execution: executionContext,
        fileFilter,
      })
    } else if (toolName === 'edit_3d_asset') {
      if (fs.hostProcessView === false) {
        throw new Error(
          'edit_3d_asset is unsupported because this filesystem adapter declares a different host process view.',
        )
      }
      const editInput = input as {
        path: string
        source_hash: string
        operations: Record<string, unknown>[]
      }
      result = await edit3dAsset({
        path: editInput.path,
        sourceHash: editInput.source_hash,
        operations: editInput.operations,
        cwd: requireCwd(cwd, 'edit_3d_asset'),
        fs,
        operationId: action.requestId,
        signal,
        execution: executionContext,
        fileFilter,
      })
    } else if (toolName === 'web_search') {
      if (!runBrowserResearch || fs.hostProcessView === false) {
        result = [{ type: 'json', value: {
          backend: 'agent-browser', status: 'unavailable',
          errorMessage: 'The SDK host has no managed browser execution context.',
        } }]
      } else {
        result = await runBrowserResearch(input as Parameters<NonNullable<typeof runBrowserResearch>>[0])
      }
    } else if (toolName === 'browser_logs') {
      // M1-T7: any model-supplied `_browserOwner` in the tool input is
      // IGNORED — owner identity is stamped from trusted runtime state
      // (trustedJobOwner) exactly like the check_job/kill_job/read_logs
      // branches, so a prompt-injected tool call can never claim another
      // session's browser sessions.
      const browserInput = input as Parameters<typeof browserLogs>[0] & {
        _browserOwner?: BrowserSessionOwner
      }
      const { _browserOwner, ...browserAction } = browserInput
      void _browserOwner
      result = await browserLogs(
        browserAction as Parameters<typeof browserLogs>[0],
        { ...(browserOwner ?? trustedJobOwner), projectRoot: cwd },
        getBrowserExecution?.(),
      )
    } else if (parsed?.toolName === 'query_index') {
      const query = runNativeQueryIndex({
        callId: action.requestId,
        input: parsed.input,
        cwd,
        readPolicy: fs.hostReadPolicy,
        binding: nativeQueryIndex,
        signal,
      })
      result = signal ? await raceAgainstAbort(query, signal) : await query
    } else if (toolName === 'code_search') {
      if (fs.hostProcessView === false) {
        throw new Error(
          'code_search is unsupported because this filesystem adapter declares a different host process view. Provide a tool override.',
        )
      }
      const codeSearchInput = input as Omit<
        Parameters<typeof codeSearch>[0],
        'projectPath'
      >
      result = await codeSearch({
        ...codeSearchInput,
        projectPath: requireCwd(cwd, 'code_search'),
        signal,
        executionContext,
        branchId: 'sdk.code-search',
        fileFilter,
      })
    } else if (toolName === 'find_files_matching_content') {
      if (fs.hostProcessView === false) {
        throw new Error(
          'find_files_matching_content is unsupported because this filesystem adapter declares a different host process view. Provide a tool override.',
        )
      }
      const findFilesInput = input as Omit<
        Parameters<typeof findFilesMatchingContent>[0],
        'projectPath'
      >
      result = await findFilesMatchingContent({
        ...findFilesInput,
        projectPath: requireCwd(cwd, 'find_files_matching_content'),
        signal,
        executionContext,
        branchId: 'sdk.find-files-matching-content',
        fileFilter,
      })
    } else if (toolName === 'list_directory') {
      result = await listDirectory({
        directoryPath: (input as { path: string }).path,
        offset: (input as { offset?: number }).offset,
        limit: (input as { limit?: number }).limit,
        projectPath: requireCwd(cwd, 'list_directory'),
        fs,
        fileFilter,
      })
    } else if (toolName === 'glob') {
      result = await glob({
        pattern: (input as { pattern: string; cwd?: string }).pattern,
        projectPath: requireCwd(cwd, 'glob'),
        cwd: (input as { pattern: string; cwd?: string }).cwd,
        fs,
        fileFilter,
      })
    } else if (toolName === 'run_file_change_hooks') {
      if (fs.hostProcessView === false) {
        throw new Error(
          'run_file_change_hooks is unsupported because hook commands cannot see this filesystem adapter. Provide a tool override.',
        )
      }
      result = await runFileChangeHooks({
        files: (input as { files?: string[] }).files ?? [],
        cwd: requireCwd(cwd, 'run_file_change_hooks'),
        env,
        signal,
        fileSystem: fs,
        diagnosticDelta,
        executionContext,
        capturedConfiguration: capturedHookConfiguration,
        diagnosticPreflightEnabled,
        terminalShell,
        getTerminalLaunchMetadata,
      })
    } else if (toolName === 'check_job') {
      // The trusted owner overrides any model-supplied owner in the input.
      // M2-T4 (Fix 4): the runtime abort signal is likewise pinned OVER any
      // model-supplied input value, so a spoofed `signal` in tool input cannot
      // substitute its own for cancellation.
      result = await checkJob({
        ...(input as Omit<
          Parameters<typeof checkJob>[0],
          'owner' | 'signal' | 'executionContext'
        >),
        signal,
        executionContext,
        owner: trustedJobOwner,
      })
    } else if (toolName === 'kill_job') {
      result = await killJob({
        ...(input as Omit<Parameters<typeof killJob>[0], 'owner'>),
        owner: trustedJobOwner,
      })
    } else if (toolName === 'read_logs') {
      const readLogsInput = input as Omit<
        Parameters<typeof readLogs>[0],
        'cwd' | 'owner' | 'fileFilter'
      >
      result = await readLogs({
        ...readLogsInput,
        cwd: requireCwd(cwd, 'read_logs'),
        owner: trustedJobOwner,
        // ER-4: host read policy is runtime-injected, exactly like the
        // read_image / list_directory branches; model input cannot supply it.
        fileFilter,
        readPolicy: fs.hostReadPolicy,
      })
    } else if (toolName === 'list_jobs') {
      // Any model-supplied `input.owner` is ignored entirely; scoping always
      // comes from the trusted run owner.
      result = await listJobs({ owner: trustedJobOwner })
    } else if (toolName === 'git_status') {
      const gitStatusInput = input as Omit<
        Parameters<typeof gitStatus>[0],
        'cwd'
      >
      result = await gitStatus({
        ...gitStatusInput,
        cwd: requireCwd(cwd, 'git_status'),
        signal,
        executionContext,
      })
    } else if (toolName === 'inspect_workspace') {
      result = await inspectWorkspace({
        cwd: requireCwd(cwd, 'inspect_workspace'),
        signal,
        executionContext,
      })
    } else if (toolName === 'get_task') {
      result = getTask({
        cwd: requireCwd(cwd, 'get_task'),
        session: (input as { session?: string }).session,
      })
    } else if (toolName === 'get_change_review_bundle') {
      const bundleInput = input as { review_paths?: string[]; expected_head?: string; patch_offset?: number; max_chars?: number; include_status?: boolean; skip_security_scan?: boolean }
      const scope = reviewerBaseline?.scope
      const bundleResult: Awaited<ReturnType<typeof getChangeReviewBundle>> = reviewerBaseline && (!scope || bundleInput.expected_head !== scope.head ||
        !bundleInput.review_paths?.every(file => scope.files.has(file))) ? [{
          type: 'json', value: { errorMessage: 'Request only exact assigned review paths at the gate-supplied HEAD.' },
        }] : await getChangeReviewBundle({
        cwd: requireCwd(cwd, 'get_change_review_bundle'),
        max_chars: bundleInput.max_chars,
        includeStatus: bundleInput.include_status,
        skipSecurityScan: bundleInput.skip_security_scan,
        reviewPaths: bundleInput.review_paths,
        expectedHead: bundleInput.expected_head,
        patchOffset: bundleInput.patch_offset,
        stateDir: harnessStateDir,
        workspaceState: getWorkspaceState(),
        signal,
        executionContext,
      })
      const page = bundleResult[0]?.value
      if (page && 'snapshotId' in page && typeof page.patchOffset === 'number') {
        reviewerBaseline?.record({ ...page, patchOffset: page.patchOffset })
      }
      result = bundleResult
    } else if (toolName === 'run_targeted_validation') {
      const validationInput = input as {
        snapshot_id: string
        files: string[]
        artifact_kinds?: string[]
      }
      result = await runTargetedValidation({
        cwd: requireCwd(cwd, 'run_targeted_validation'),
        snapshotId: validationInput.snapshot_id,
        files: validationInput.files,
        artifactKinds: validationInput.artifact_kinds,
        env,
        // Preserve the separate caller signal; the validator joins the captured action deadline.
        signal: requestedSignal,
        fileSystem: targetedValidationHostReadPolicy !== undefined &&
          fs.hostReadPolicy === targetedValidationHostReadPolicy && fs.hostProcessView === true ? undefined : fs,
        hostReadPolicy: targetedValidationHostReadPolicy,
        diagnosticDelta,
        executionContext,
        capturedConfiguration: capturedHookConfiguration,
        diagnosticPreflightEnabled,
        terminalShell,
        getTerminalLaunchMetadata,
        workspaceState: getWorkspaceState(),
      })
    } else if (toolName === 'inspect_environment') {
      result = await inspectEnvironment(
        requireCwd(cwd, 'inspect_environment'),
        signal,
        executionContext,
      )
    } else if (toolName === 'get_affected_tests') {
      const affectedInput = input as { files: string[]; references?: Array<{ source: string; path: string }> }
      const affectedRoot = requireCwd(cwd, 'get_affected_tests')
      const indexed = nativeQueryIndex && !nativeQueryIndex.customView && nativeQueryIndex.config.enabled !== false
        ? await findIndexedTestReferences(affectedInput.files, {
          callId: action.requestId, cwd: affectedRoot, readPolicy: fs.hostReadPolicy, binding: nativeQueryIndex, signal,
        })
        : undefined
      result = await getAffectedTests(
        affectedRoot,
        affectedInput.files,
        signal,
        { ...indexed, references: affectedInput.references },
      )
    } else if (toolName === 'go_to_definition') {
      result = await goToDefinition(
        resolveLanguageIntelligence(),
        input as { path: string; line: number; character: number },
        lspRequest,
      )
    } else if (toolName === 'find_references') {
      result = await findReferences(
        resolveLanguageIntelligence(),
        input as { path: string; line: number; character: number },
        lspRequest,
      )
    } else if (toolName === 'hover_type') {
      result = await hoverType(
        resolveLanguageIntelligence(),
        input as { path: string; line: number; character: number },
        lspRequest,
      )
    } else if (toolName === 'workspace_symbol') {
      result = await workspaceSymbol(
        resolveLanguageIntelligence(),
        input as { query: string },
        lspRequest,
      )
    } else if (toolName === 'rename_symbol') {
      // P4-T2: the semantic-edit apply tools route their changed files through
      // the SAME multi-file commit path as edit_transaction (per-file broker
      // CAS, CommitReceiptV1s, P2-T5 intent log, rollback). The deps passed
      // below mirror the edit_transaction branch exactly. Their published
      // output is a compact named result rather than a file_mutation_result
      // payload, so the underlying mutation rides the compact-receipt channel
      // (the writeAuditFindings precedent) into the post-dispatch block and
      // the journaling/LSP-sync wiring stays automatic with no new machinery.
      const applied = await renameSymbol(
        resolveLanguageIntelligence(),
        input as {
          path: string
          line: number
          character: number
          new_name: string
        },
        {
          cwd: requireCwd(cwd, toolName),
          fs,
          signal,
          fileFilter,
          filesystemPolicy,
          capabilityIssuer,
          intentLog,
          callId: action.requestId,
          logger,
        },
        lspRequest,
      )
      result = applied.output
      compactReceiptMutation = applied.mutation
    } else if (toolName === 'code_action') {
      const applied = await codeAction(
        resolveLanguageIntelligence(),
        input as {
          path: string
          line: number
          character: number
          kind: string
        },
        {
          cwd: requireCwd(cwd, toolName),
          fs,
          signal,
          fileFilter,
          filesystemPolicy,
          capabilityIssuer,
          intentLog,
          callId: action.requestId,
          logger,
        },
        lspRequest,
      )
      result = applied.output
      compactReceiptMutation = applied.mutation
    } else if (toolName === 'extract_symbol') {
      const applied = await extractSymbol(
        resolveLanguageIntelligence(),
        input as {
          path: string
          line: number
          character: number
          destination_path: string
          symbol_name: string
        },
        {
          cwd: requireCwd(cwd, toolName),
          fs,
          signal,
          fileFilter,
          filesystemPolicy,
          capabilityIssuer,
          intentLog,
          callId: action.requestId,
          logger,
        },
        lspRequest,
      )
      result = applied.output
      compactReceiptMutation = applied.mutation
    } else if (toolName === 'get_build_targets') {
      result = await getBuildTargets(
        requireCwd(cwd, 'get_build_targets'),
        (input as { files: string[] }).files,
        signal,
        executionContext,
      )
    } else if (isNativeAuditTool(toolName)) {
      const request = nativeAudit?.requestSignal
      result = await dispatchNativeAuditTool({
        tool: toolName,
        input,
        workspace: nativeAudit?.workspace,
        signal:
          signal && request
            ? AbortSignal.any([signal, request])
            : signal ?? request,
      })
    } else if (toolName === 'git_branch') {
      // The Zod schema (`common/src/tools/params/tool/git-branch.ts`) exposes
      // snake_case input: `{ branch_name, switch, allow_dirty }`. The SDK
      // `gitBranch()` function (`sdk/src/tools/git-branch.ts`) expects
      // camelCase: `{ branchName, switch, allowDirty }`. Map the keys
      // explicitly here — an unsafe `...gitBranchInput` spread would pass
      // `branch_name`/`allow_dirty` through verbatim, leaving `branchName`
      // as `undefined` (fails the name regex → every dispatch call errors).
      // `switch` is the same key in both shapes; it is forwarded as-is.
      const branchInput = input as {
        branch_name: string
        switch?: boolean
        allow_dirty?: boolean
      }
      const branchResult = await gitBranch({
        branchName: branchInput.branch_name,
        switch: branchInput.switch,
        allowDirty: branchInput.allow_dirty,
        cwd: requireCwd(cwd, 'git_branch'),
        signal,
        executionContext,
      })
      if (branchResult.created && branchResult.switched) reviewedDelivery?.recordBranch?.(branchResult)
      // gitBranch returns a single GitBranchResult object; the dispatcher
      // expects a ToolResultOutput[] (array of { type: 'json', value }).
      // Mirror the shape gitStatus returns by wrapping the value in a tuple.
      const { errorMessage, ...successValue } = branchResult
      result = [
        {
          type: 'json',
          value:
            errorMessage !== undefined
              ? {
                  errorMessage,
                  ...(branchResult.executionRefusal
                    ? { executionRefusal: branchResult.executionRefusal }
                    : {}),
                }
              : successValue,
        },
      ]
    } else {
      throw new Error(
        `Tool not implemented in SDK. Please provide an override or modify your agent to not use this tool: ${toolName}`,
      )
    }
  } catch (error) {
    if (signal?.aborted) {
      throw createAbortError(signal)
    }
    result = [
      {
        type: 'json',
        value: {
          ...(toolName === 'check_job'
            ? { jobId: (input as { jobId: string }).jobId }
            : {}),
          errorMessage:
            error &&
            typeof error === 'object' &&
            'message' in error &&
            typeof error.message === 'string'
              ? error.message
              : typeof error === 'string'
                ? error
                : 'Unknown error',
          ...(isExecutionRefusalError(error)
            ? { executionRefusal: error.refusal }
            : executionRefusalFromError(error)),
        },
      },
    ]
  }
  // Shared selector, so this scan cannot diverge from the one the
  // compact-receipt tools run over their own output parts.
  const resultMutation = findFileMutationResult(result)
  // Fall back to the compact-receipt channel (see its declaration).
  const mutationValue = resultMutation ?? compactReceiptMutation ?? null
  const confirmedActions = mutationValue
    ? getConfirmedAppliedActionsV1(mutationValue)
    : []
  if (!canonicalReceipt && mutationValue && cwd) {
    canonicalReceipt = getDefaultFilesystemAuthority(
      cwd,
      fs,
      fileFilter,
      filesystemPolicy,
    ).getCanonicalReceipt(mutationValue.operationId, action.requestId)
  }
  // `mutationValue` is re-tested here so TypeScript narrows it for the whole
  // block below instead of repeating non-null assertions on every use.
  if (mutationValue && confirmedActions.length > 0) {
    // Shaped once and reused below, so the journal record and the emitted
    // event can never describe different actions.
    const changedActions: FilesystemMutationEvent['actions'] =
      confirmedActions.map((confirmed) => ({
        action: confirmed.action,
        path: confirmed.path,
        ...(confirmed.destinationPath
          ? { destinationPath: confirmed.destinationPath }
          : {}),
        beforeHash: confirmed.beforeHash,
        afterHash: confirmed.afterHash,
      }))
    const workspaceChange = {
      source: `sdk:${toolName}`,
      operationId: mutationValue.operationId,
      ...(mutationValue.receiptId
        ? { receiptId: mutationValue.receiptId }
        : {}),
      actions: changedActions,
    }
    const beforeWorkspaceState = getWorkspaceState()
    const workspaceState = advanceWorkspaceJournal
      ? await advanceWorkspaceJournal(workspaceChange)
      : advanceWorkspaceState(beforeWorkspaceState, workspaceChange)
    setWorkspaceState(workspaceState)
    confirmedWorkspaceState = workspaceState
    onConfirmedWorkspaceTransition?.({
      before: beforeWorkspaceState,
      after: workspaceState,
      ...workspaceChange,
      canonicalReceipt,
    })
    // Audit fix (C): push the committed files into any already-running
    // language server so post-edit LSP answers are not stale. Guarded and
    // fail-open: sync can never fail the run that just committed the write.
    // Only successfully-written project-relative paths are synced; a move
    // syncs its destination path.
    const syncedPaths = changedActions
      .filter((changed) => changed.action !== 'delete')
      .map((changed) =>
        changed.action === 'move' ? changed.destinationPath : changed.path,
      )
      .filter((changedPath): changedPath is string => Boolean(changedPath))
    // Audit fix: deleted paths are forwarded separately as a didClose so a
    // warm language server drops its stale open-document state for files
    // that no longer exist (they are excluded from syncedPaths above).
    const closedPaths = changedActions
      .filter((changed) => changed.action === 'delete')
      .map((changed) => changed.path)
      .filter((changedPath): changedPath is string => Boolean(changedPath))
    if (syncedPaths.length > 0 || closedPaths.length > 0) {
      try {
        await getLanguageIntelligence?.().syncMutatedFiles(
          syncedPaths,
          {
            closedPaths,
          },
          lspRequest,
        )
      } catch (error) {
        logger?.warn({ error }, 'Language-server document sync failed')
      }
    }
    // Only a mutation that was actually part of `result` can be enriched in
    // place. Tools whose declared output is a compact receipt reach this block
    // through `compactReceiptMutation`; their receipt schema declares no
    // workspace fields (a consumer parsing it through `outputSchema` would
    // strip them), so those hosts read the coordinates from the
    // FilesystemMutationEvent emitted below instead.
    if (resultMutation) {
      const enrichedMutation = fileMutationResultV1Schema.parse({
        ...mutationValue,
        workspaceRevision: workspaceState.revision,
        workspaceSnapshotId: workspaceState.snapshotId,
        ...(mutationValue.authorityReceipt
          ? {
              authorityReceipt: {
                ...mutationValue.authorityReceipt,
                workspaceRevision: workspaceState.revision,
                workspaceSnapshotId: workspaceState.snapshotId,
              },
            }
          : {}),
      })
      result = result.map((part) =>
        part.type === 'json' && part.value === mutationValue
          ? { type: 'json' as const, value: enrichedMutation }
          : part,
      )
    }
    const event: FilesystemMutationEvent = {
      toolName,
      callId: action.requestId,
      operationId: mutationValue.operationId,
      ...(mutationValue.receiptId
        ? { receiptId: mutationValue.receiptId }
        : {}),
      workspaceRevision: workspaceState.revision,
      workspaceSnapshotId: workspaceState.snapshotId,
      actions: changedActions,
    }
    if (onFilesystemMutation) {
      try {
        await onFilesystemMutation(event)
      } catch (error) {
        logger?.warn({ error }, 'Filesystem mutation observer failed')
        try {
          await onFilesChanged?.()
        } catch (fallbackError) {
          logger?.warn(
            { error: fallbackError },
            'File-change fallback observer failed',
          )
        }
      }
    } else {
      try {
        await onFilesChanged?.()
      } catch (error) {
        logger?.warn({ error }, 'File-change observer failed')
      }
    }
  } else if (
    (shouldObserveUnknownMutation?.() ?? true) &&
    (toolName === 'run_terminal_command' ||
      Boolean(customToolDefinitions[toolName]) ||
      Boolean(action.mcpConfig))
  ) {
    try {
      await onFilesChanged?.()
    } catch (error) {
      logger?.warn({ error }, 'Unknown-mutation observer failed')
    }
  }
  if (canonicalReceipt && confirmedWorkspaceState) {
    // These coordinates come from the local confirmed workspace transition.
    // Keep independent authority evidence aligned with the enriched envelope
    // so reconciliation can retain its verified exact after-content.
    canonicalReceipt = {
      ...canonicalReceipt,
      workspaceRevision: confirmedWorkspaceState.revision,
      workspaceSnapshotId: confirmedWorkspaceState.snapshotId,
    }
  }
  return {
    output: result,
    ...(canonicalReceipt ? { canonicalReceipt } : {}),
  }
}

/**
 * Extracts an HTTP status code from an error message string.
 * Parses common error patterns to identify the underlying status code.
 * Returns the status code if found, undefined otherwise.
 */
export const extractStatusCodeFromMessage = (
  errorMessage: string,
): number | undefined => {
  const lowerMessage = errorMessage.toLowerCase()

  // AI SDK's built-in retry error (e.g., "Failed after 4 attempts. Last error: Service Unavailable")
  // The AI SDK already retried 4 times, but we still want our SDK wrapper to retry 3 more times
  if (
    lowerMessage.includes('failed after') &&
    lowerMessage.includes('attempts')
  ) {
    // Extract the underlying error type from the message
    if (lowerMessage.includes('service unavailable')) {
      return 503
    }
    if (lowerMessage.includes('timeout')) {
      return 408
    }
    if (lowerMessage.includes('connection refused')) {
      return 503
    }
    // Default to 500 for other AI SDK retry failures
    return 500
  }

  if (
    errorMessage.includes('503') ||
    lowerMessage.includes('service unavailable')
  ) {
    return 503
  }
  if (errorMessage.includes('504')) {
    return 504
  }
  if (errorMessage.includes('502')) {
    return 502
  }
  if (lowerMessage.includes('timeout') || errorMessage.includes('408')) {
    return 408
  }
  if (
    lowerMessage.includes('econnrefused') ||
    lowerMessage.includes('connection refused')
  ) {
    return 503
  }
  if (lowerMessage.includes('dns') || lowerMessage.includes('enotfound')) {
    return 503
  }
  if (lowerMessage.includes('server error') || errorMessage.includes('500')) {
    return 500
  }
  if (errorMessage.includes('429') || lowerMessage.includes('rate limit')) {
    return 429
  }
  if (
    lowerMessage.includes('network error') ||
    lowerMessage.includes('fetch failed')
  ) {
    return 503
  }

  return undefined
}

async function handlePromptResponse({
  action,
  resolve,
  onError,
  initialSessionState,
}: {
  action: ServerAction<'prompt-response'> | ServerAction<'prompt-error'>
  resolve: (value: RunReturnType) => any
  onError: (error: { message: string }) => void
  initialSessionState: SessionState
}) {
  if (action.type === 'prompt-error') {
    onError({ message: action.message })

    const statusCode = extractStatusCodeFromMessage(action.message)
    resolve({
      sessionState: initialSessionState,
      output: {
        type: 'error',
        message: action.message,
        ...(statusCode !== undefined && { statusCode }),
      },
    })
  } else if (action.type === 'prompt-response') {
    // Stop enforcing session state schema! It's a black box we will pass back to the server.
    // Only check the output schema.
    const parsedOutput = AgentOutputSchema.safeParse(action.output)
    if (!parsedOutput.success) {
      const message = [
        'Received invalid prompt response from server:',
        JSON.stringify(parsedOutput.error.issues),
        'If this issues persists, please contact support@openbuff.dev',
      ].join('\n')
      onError({ message })
      resolve({
        sessionState: initialSessionState,
        output: {
          type: 'error',
          message,
        },
      })
      return
    }
    const { sessionState, output } = action

    const state: RunState = {
      sessionState,
      output: output ?? {
        type: 'error',
        message: 'No output from agent',
      },
    }
    resolve(state)
  } else {
    action satisfies never
    onError({
      message: 'Internal error: prompt response type not handled',
    })
    resolve({
      sessionState: initialSessionState,
      output: {
        type: 'error',
        message: 'Internal error: prompt response type not handled',
      },
    })
  }
}
