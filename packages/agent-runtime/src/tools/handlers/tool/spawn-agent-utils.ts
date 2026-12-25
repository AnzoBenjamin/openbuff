import { selectAgentStepBudget } from '@codebuff/common/util/agent-limits'
import { isPlaybookApplicable } from '@codebuff/common/util/playbook-applicability'
import { realClock } from '@codebuff/common/deps/real-runtime-deps'
import { bindMcpSession } from '@codebuff/common/mcp/provenance'
import {
  MAX_AGENT_STEPS_DEFAULT,
  MAX_SPAWN_DEPTH_DEFAULT,
} from '@codebuff/common/constants/agents'
import { serializeAgentTemplatesForTransport } from '@codebuff/common/templates/agent-validation'
import { toolNames } from '@codebuff/common/tools/constants'
import {
  normalizeAgentIdForLookup,
  parseAgentId,
} from '@codebuff/common/util/agent-id-parsing'
import { generateCompactId } from '@codebuff/common/util/string'
import { hasScopedAuditToolReceipt } from '@codebuff/common/util/audit-receipt'
import { MODEL_PAYLOAD_JSON_CHAR_LIMIT } from '@codebuff/common/util/model-payload-recovery'
import {
  agentHandoffSchema,
  agentReceiptSchema,
  agentRoleSchema,
} from '@codebuff/common/types/agent-handoff'
import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createSessionEvidenceLog,
  recordSessionEvidence,
} from '../../../memory/session-evidence-log'
import { isMcpToolSelector } from '../../../mcp'
import { loopAgentSteps } from '../../../run-agent-step'
import { getAgentTemplate } from '../../../templates/agent-registry'
import { inheritPlanLineage, isPlanLineage } from '../../plan-mode-guard'
import { isContextPrunerAgentId } from '../../../util/context-pruner-identity'
import { formatValidationIssues } from '../../../util/format-validation-issues'
import { formatValueForError } from '../../../util/format-value'
import { getEffectiveAgentToolNames } from '../../../util/agent-tool-names'
import { deriveWriterCeiling, getWriterCeiling, shippedWriterRole } from '../../../util/writer-scope'
import { narrowFilesystemPatterns } from '../../../util/filesystem-scope'
import { holdForSubagentCleanup } from '../../../util/workspace-path-leases'
import { finalizeOwnedLibrarianClone as finalizeLibrarianCustody, prepareOwnedLibrarianClone } from './spawn-agent-librarian-custody'
import {
  isPartialExhaustion,
  SUPERVISED_CLEANUP_UNCONFIRMED,
} from '../../../util/agent-coordination'
import { mergeAgentReceiptIntoTaskMemory } from '../../../util/task-memory'
import { appendOrchestrationEvent } from '../../../util/orchestration-ledger'
import {
  extractPinnedContextBlocks,
  filterUnfinishedToolCalls,
  withSystemTags,
} from '../../../util/messages'
import {
  hashOversizeArtifactPayload,
  PARENT_AGENT_OUTPUT_HIGH_FIDELITY_STRING_CHARS,
  PARENT_AGENT_OUTPUT_MAX_CHARS,
  PARENT_AGENT_OUTPUT_STRING_CHARS,
  persistOversizeArtifact as persistOversizeArtifactShared,
  releaseLiveArtifactsForOwner,
} from './oversize-artifact'

import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import type { MemoryPlaybook } from '@codebuff/common/types/memory-playbook'
import type { TaskMemoryV1 } from '@codebuff/common/types/task-memory'
import type { WorkspaceStateV1 } from '@codebuff/common/types/workspace-state'
import type {
  AgentHandoff,
  AgentReceipt,
  AgentRole,
} from '@codebuff/common/types/agent-handoff'
import type {
  AgentRuntimeDeps,
  AgentRuntimeScopedDeps,
} from '@codebuff/common/types/contracts/agent-runtime'
import type { SessionEvidenceLog } from '../../../memory/session-evidence-log'
import type { ReceiptOutcome } from '../../../supervision/process-supervisor'
// TYPE-ONLY import (erased at compile time — the supervision module is still
// loaded lazily by the seam on the flag-on path, never statically here).
import type { SpawnSupervisedFn } from '../../../supervision/supervised-spawn'
import type { ProcessSupervisionSetting, SubagentSupervision, SupervisionUnavailableReason } from '@codebuff/common/types/process-supervision'
import type {
  SettledSubagentResult,
  SupervisedSpawnRequest,
} from '@codebuff/common/types/contracts/agent-runtime'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type {
  ParamsExcluding,
  OptionalFields,
} from '@codebuff/common/types/function-params'
import type { Message } from '@codebuff/common/types/messages/codebuff-message'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type {
  AgentOutput,
  AgentState,
  AgentTemplateType,
  Subgoal,
} from '@codebuff/common/types/session-state'
import type { ProjectFileContext } from '@codebuff/common/util/file'
import type { ToolSet } from 'ai'
import { z } from 'zod/v4'
import {
  commitReceiptV1Schema,
  fileMutationResultV1Schema,
  getConfirmedAppliedActionsV1,
} from '@codebuff/common/tools/results/filesystem'

/**
 * Module boundaries (RF-1 / RF-5):
 * This file currently aggregates three independent concerns that are candidates
 * for future extraction into narrower modules to reduce blast radius and import
 * coupling:
 *  1. Receipt / reconciliation — buildRuntimeAgentReceipt, reconcileAgentReceiptIntoParent, extractMutationAttestations, etc. → candidate: spawn-agent-receipt.ts
 *  2. Librarian clone cleanup — finalizeOwnedLibrarianClone → candidate: spawn-agent-librarian-cleanup.ts
 *  3. Output compaction — normalizeSpawnedAgentOutput, compactAgentOutputValue, boundAgentOutputForParent, etc. → candidate: spawn-agent-output-compaction.ts
 * Splitting is deferred while the pending gate file set restricts writes to
 * this single file (writablePaths: [spawn-agent-utils.ts]); sections below are grouped and annotated
 * to make a future split mechanical. When the gate allows, extract to spawn-agent-receipt /
 * librarian-cleanup / output-compaction modules as noted in RF-5.
 */

/**
 * Common context params needed for spawning subagents.
 * These are the params that don't change between different spawn calls
 * and are passed through from the parent agent runtime.
 */
export type SubagentContextParams = AgentRuntimeDeps &
  AgentRuntimeScopedDeps & {
    clientSessionId: string
    costMode?: string
    extraCodebuffMetadata?: Record<string, string>
    fileContext: ProjectFileContext
    localAgentTemplates: Record<string, AgentTemplate>
    repoId: string | undefined
    repoUrl: string | undefined
    signal: AbortSignal
    userId: string | undefined
    /**
     * P2-T8: injectable supervised-spawn seam. When
     * `AgentRuntimeDeps.processSupervision` is on, `executeSubagent`
     * delegates to this seam (backed by supervision/process-supervisor.ts)
     * instead of calling `loopAgentSteps` in-process. The seam is seeded at
     * the SDK impl entry seam; tests inject a stub here. Default undefined
     * ⇒ off ⇒ the in-process path is byte-identical. cancel-softlock fix:
     * the seam accepts an optional per-call `{ signal }` second argument
     * ({@link SpawnSupervisedCallOptions}) so the supervisor group-kills the
     * child when the parent aborts.
     */
    spawnSupervised?: SpawnSupervisedFn
  }

/**
 * Extracts the common context params needed for spawning subagents.
 * This avoids bugs from spreading all params with `...params` which can
 * accidentally pass through params that should be overridden.
 */
export function extractSubagentContextParams(
  params: SubagentContextParams,
): SubagentContextParams {
  return {
    // AgentRuntimeDeps - Environment
    clientEnv: params.clientEnv,
    ciEnv: params.ciEnv,
    // AgentRuntimeDeps - Database
    getUserInfoFromApiKey: params.getUserInfoFromApiKey,
    fetchAgentFromDatabase: params.fetchAgentFromDatabase,
    startAgentRun: params.startAgentRun,
    finishAgentRun: params.finishAgentRun,
    addAgentStep: params.addAgentStep,
    // AgentRuntimeDeps - Billing
    consumeCreditsWithFallback: params.consumeCreditsWithFallback,
    // AgentRuntimeDeps - LLM
    promptAiSdkStream: params.promptAiSdkStream,
    promptAiSdk: params.promptAiSdk,
    promptAiSdkStructured: params.promptAiSdkStructured,
    resolveModelContextWindow: params.resolveModelContextWindow,
    // AgentRuntimeDeps - Mutable State
    databaseAgentCache: params.databaseAgentCache,
    // AgentRuntimeDeps - Analytics
    trackEvent: params.trackEvent,
    // AgentRuntimeDeps - Other
    logger: params.logger,
    fetch: params.fetch,
    // AgentRuntimeDeps - Durable run journal (P2-T2): children journal their
    // own streams under their own runId through the shared guarded write
    // points in run-agent-step.ts / run-programmatic-step.ts.
    journalWriter: params.journalWriter,
    journalReader: params.journalReader,
    retainDetachedAgent: params.retainDetachedAgent,
    detachedAgentUnavailable: params.detachedAgentUnavailable,
    // AgentRuntimeDeps - Process supervision (P2-T8): the flag plus the
    // injectable supervised-spawn seam ride the context params into
    // executeSubagent; the flag-off path is unchanged.
    processSupervision: params.processSupervision,
    supervisionUnavailableReason: params.supervisionUnavailableReason,
    spawnSupervised: params.spawnSupervised,
    onExecutionActionStart: params.onExecutionActionStart,
    synchronizeWorkspace: params.synchronizeWorkspace,
    playbookGateMode: params.playbookGateMode,
    prepareRepositoryContext: params.prepareRepositoryContext,
    receiveRunSteering: params.receiveRunSteering,
    agentMailbox: params.agentMailbox,
    backgroundAgentLifecycle: params.backgroundAgentLifecycle,
    resolveMemoryAuthority: params.resolveMemoryAuthority,
    classifyPlaybookTerminalActions: params.classifyPlaybookTerminalActions,
    getPlaybookValidationEvidence: params.getPlaybookValidationEvidence,
    executionIdentity: params.executionIdentity,
    executionHostOperation: params.executionHostOperation,
    fileSystem: params.fileSystem,
    getFileSystemForActor: params.getFileSystemForActor,
    authorizeToolRead: params.authorizeToolRead,

    // AgentRuntimeScopedDeps - Client (WebSocket)
    handleStepsLogChunk: params.handleStepsLogChunk,
    requestToolCall: params.requestToolCall,
    requestMcpToolData: params.requestMcpToolData,
    requestFiles: params.requestFiles,
    requestOptionalFile: params.requestOptionalFile,
    sendAction: params.sendAction,
    sendSubagentChunk: params.sendSubagentChunk,
    apiKey: params.apiKey,

    // Core context params
    clientSessionId: params.clientSessionId,
    costMode: params.costMode,
    extraCodebuffMetadata: params.extraCodebuffMetadata,
    fileContext: params.fileContext,
    localAgentTemplates: params.localAgentTemplates,
    repoId: params.repoId,
    repoUrl: params.repoUrl,
    signal: params.signal,
    userId: params.userId,
  }
}

/** Canonicalizes only mechanical aliases in the agent-name segment. */
export function normalizeSpawnAgentType(agentTypeStr: string): string {
  return normalizeAgentIdForLookup(agentTypeStr)
}

export function getSpawnAgentIdentityName(agentType: string): string | undefined {
  return parseAgentId(normalizeSpawnAgentType(agentType)).agentId
}

/**
 * Checks if a parent agent is allowed to spawn a child agent
 */
export function getMatchingSpawn(
  spawnableAgents: AgentTemplateType[],
  childFullAgentId: string,
) {
  const normalizedChildAgentId = normalizeSpawnAgentType(childFullAgentId)
  const {
    publisherId: childPublisherId,
    agentId: childAgentId,
    version: childVersion,
  } = parseAgentId(normalizedChildAgentId)

  if (!childAgentId) return null
  if (spawnableAgents.includes(childFullAgentId)) return childFullAgentId

  let matched: string | null = null
  for (const spawnableAgent of spawnableAgents) {
    const {
      publisherId: spawnablePublisherId,
      agentId: spawnableAgentId,
      version: spawnableVersion,
    } = parseAgentId(normalizeAgentIdForLookup(spawnableAgent))

    if (!spawnableAgentId) {
      continue
    }

    // Single normalized comparison: agentId must always match; publisherId
    // and version only constrain the match when the child explicitly specifies
    // them. This collapses the previous 4-branch duplication while preserving
    // the same semantics for all combinations of publisher/version presence.
    if (spawnableAgentId !== childAgentId) continue
    if (childPublisherId && spawnablePublisherId !== childPublisherId) continue
    if (childVersion && spawnableVersion !== childVersion) continue
    if (matched !== null && matched !== spawnableAgent) return null
    matched = spawnableAgent
  }
  return matched
}

/** Legacy root IDs; the ID alone is not a spawn grant. */
export const BASE_AGENT_IDS = [
  'base',
  'base-free',
  'base-max',
  'base-experimental',
] as const

const BASE_AGENT_ID_SET = new Set<string>(BASE_AGENT_IDS as readonly string[])

export function isBaseAgent(agentId: string): boolean {
  return BASE_AGENT_ID_SET.has(agentId)
}

type ProgrammaticSpawnPolicy = 'declared' | 'legacy-unrestricted-root'

/** Selected by the executor, never by tool input or a template configuration field. */
export function getProgrammaticSpawnPolicy(params: {
  fromHandleSteps: boolean
  agentTemplate: AgentTemplate
  agentState: Pick<AgentState, 'parentId' | 'ancestorRunIds'>
  ancestorRunIds: readonly string[]
}): ProgrammaticSpawnPolicy {
  const { agentTemplate, agentState } = params
  return params.fromHandleSteps && isBaseAgent(agentTemplate.id) &&
    !agentTemplate.spawnableAgents.length && !agentState.parentId &&
    !agentState.ancestorRunIds?.length && !params.ancestorRunIds?.length &&
    !isPlanLineage(agentTemplate) && !getWriterCeiling(agentTemplate)
    ? 'legacy-unrestricted-root'
    : 'declared'
}

export type ResolvedSpawnTarget = { agentTemplate: AgentTemplate; agentType: string }

export class SpawnTargetResolutionError extends Error {
  constructor(readonly code: 'spawn_not_allowed' | 'spawn_unavailable', message: string) {
    super(message)
  }
}

/**
 * Canonical error message when a requested spawn target is a tool rather than
 * an agent. Centralized so wording stays consistent across every callsite that
 * rejects a tool-name being passed to `spawn_agents` / `spawn_agent_inline`.
 * When the caller's spawnable agents are known, pass them so the message can
 * list valid recovery targets; omitting the list (or passing an empty one)
 * keeps the legacy prefix-only message byte-identical.
 */
export function toolNotAgentError(
  agentTypeStr: string,
  availableAgents?: readonly string[],
): string {
  const message = `"${agentTypeStr}" is a tool, not an agent. Call it directly as a tool instead of wrapping it in spawn_agents.`
  if (!availableAgents || availableAgents.length === 0) {
    return message
  }
  return `${message} Available agents to spawn: ${availableAgents.join(', ')}.`
}

/**
 * Validates agent template and permissions
 */
export async function validateAndGetAgentTemplate(
  params: {
    agentTypeStr: string
    parentAgentTemplate: AgentTemplate
    spawnPolicy?: ProgrammaticSpawnPolicy
    localAgentTemplates: Record<string, AgentTemplate>
    logger: Logger
  } & ParamsExcluding<typeof getAgentTemplate, 'agentId'>,
): Promise<ResolvedSpawnTarget> {
  const { agentTypeStr, parentAgentTemplate } = params
  const agentType = params.spawnPolicy === 'legacy-unrestricted-root'
    ? normalizeSpawnAgentType(agentTypeStr)
    : getMatchingSpawn(parentAgentTemplate.spawnableAgents, agentTypeStr)
  const toolError = toolNames.includes(agentTypeStr as any)
    ? toolNotAgentError(agentTypeStr, parentAgentTemplate.spawnableAgents)
    : undefined
  if (!agentType) {
    throw new SpawnTargetResolutionError('spawn_not_allowed', toolError ??
      `Agent type ${parentAgentTemplate.id} is not allowed to spawn child agent type ${agentTypeStr}.`)
  }

  const agentTemplate = await getAgentTemplate({ ...params, agentId: agentType })
  if (!agentTemplate) {
    throw new SpawnTargetResolutionError('spawn_unavailable', toolError ?? `Agent type ${agentTypeStr} not found.`)
  }

  return { agentTemplate, agentType }
}

export function buildSpawnParamsWithHandoff(params: {
  agentType: string
  handoff?: unknown
  spawnParams?: Record<string, unknown>
}): Record<string, unknown> | undefined {
  const { agentType, handoff, spawnParams } = params

  if (handoff === undefined) {
    return spawnParams
  }

  if (
    spawnParams &&
    Object.prototype.hasOwnProperty.call(spawnParams, 'handoff')
  ) {
    throw new Error(
      `Invalid handoff for agent ${agentType}: use the top-level handoff field, not params.handoff.`,
    )
  }

  const normalizedHandoff =
    handoff && typeof handoff === 'object' && !Array.isArray(handoff)
      ? (() => {
          const record = handoff as Record<string, unknown>
          return typeof record.context === 'string'
            ? { ...record, context: { text: record.context } }
            : record
        })()
      : handoff

  const compactValue = (value: unknown, depth = 0): unknown => {
    if (typeof value === 'string') {
      if (value.length <= 4_000) return value
      return `${value.slice(0, 3_000)}...[truncated handoff]...${value.slice(-800)}`
    }
    if (value === null || typeof value !== 'object') return value
    if (depth >= 6) return '[truncated nested handoff]'
    if (Array.isArray(value)) {
      return value.slice(0, 64).map((entry) => compactValue(entry, depth + 1))
    }
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 64)
        .map(([key, entry]) => [key, compactValue(entry, depth + 1)]),
    )
  }

  return {
    ...(spawnParams ?? {}),
    handoff: compactValue(normalizedHandoff),
  }
}

export function validateVersionedAgentHandoff(params: {
  agentType: string
  handoff: unknown
}): void {
  const record = params.handoff as Record<string, unknown> | undefined
  const isRepair = shippedWriterRole(params.agentType) === 'repair-editor'
  if (!record) {
    if (isRepair) {
      throw new Error(
        'repair-editor requires a versioned handoff with schemaVersion: 1, taskId, objective, at least one finding, and explicit permissions.',
      )
    }
    return
  }
  // M2-T2 (fail closed): ANY provided handoff must be a complete v1 envelope.
  // Unversioned/legacy objects used to be accepted silently here and then
  // flowed into consumers that dereference `handoff.permissions` (a bare
  // TypeError) and stamp raw taskId/role into agent receipts. The tool-input
  // schemas still accept the legacy SHAPE so model calls fail HERE with an
  // actionable message instead of opaque zod output or a TypeError.
  if (record.schemaVersion === undefined) {
    throw new Error(
      `Invalid handoff for agent ${params.agentType}: handoffs must be complete schemaVersion 1 envelopes (taskId, role, objective, requirements, acceptanceCriteria, context, nonGoals, findings, permissions). Legacy unversioned handoff objects are not accepted; pass prompt/params instead.`,
    )
  }
  if (
    record.schemaVersion !== 1 ||
    typeof record.taskId !== 'string' ||
    typeof record.role !== 'string' ||
    typeof record.objective !== 'string'
  ) {
    throw new Error(
      `Invalid versioned handoff for agent ${params.agentType}: schemaVersion 1 requires taskId, role, and objective.`,
    )
  }

  const parsed = agentHandoffSchema.safeParse(record)
  if (!parsed.success) {
    throw new Error(
      `Invalid versioned handoff for agent ${params.agentType}: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'handoff'} ${issue.message}`)
        .join('; ')}.`,
    )
  }

  if (!isRepair) return
  const findings = record?.findings
  if (
    record?.schemaVersion !== 1 ||
    typeof record.taskId !== 'string' ||
    typeof record.objective !== 'string' ||
    !Array.isArray(findings) ||
    findings.length === 0 ||
    !record.permissions
  ) {
    throw new Error(
      'repair-editor requires a versioned handoff with schemaVersion: 1, taskId, objective, at least one finding, and explicit permissions.',
    )
  }
}

/**
 * Read-only discovery tools a handoff may grant to a child agent even when the
 * child's static template does not already expose them. These add no mutation,
 * process, network, delegation, or filesystem-write authority, so widening to
 * include them is safe for a repair/read-only child.
 *
 * Keep this list closed and explicit — never derive it from a broad category
 * check that could later admit a mutation tool. In particular, do NOT add
 * `read_files` here: it issues read authorizations that edit tools can consume,
 * which is outside the discovery carve-out.
 */
const HANDOFF_GRANTABLE_READ_ONLY_TOOLS: readonly string[] = [
  'code_search',
  'glob',
  'read_outline',
  'read_subtree',
  'list_directory',
  'query_index',
  'find_files',
  'find_files_matching_content',
]

const HANDOFF_GRANTABLE_READ_ONLY_TOOL_SET: ReadonlySet<string> = new Set(
  HANDOFF_GRANTABLE_READ_ONLY_TOOLS,
)

export function deriveSpawnTemplateCapabilities(params: {
  agentTemplate: AgentTemplate
  parentAgentTemplate: AgentTemplate
  handoff: AgentHandoff | undefined
  projectRoot: string
}): AgentTemplate {
  const { agentTemplate, parentAgentTemplate, handoff, projectRoot } = params
  // Plan lineage (N03): the child is marked plan-only, loses every
  // plan-refused tool, and runs terminal commands under `read-only`. The
  // dispatch guard in tool-executor enforces the same rule per call.
  const inheritedTemplate = deriveWriterCeiling({
    child: inheritPlanLineage({ child: agentTemplate, parent: parentAgentTemplate }),
    parent: parentAgentTemplate,
    handoff,
    projectRoot,
  })
  if (!handoff) return inheritedTemplate

  const staticTools = getEffectiveAgentToolNames(inheritedTemplate)
  // M2-T2 empty-permission semantics: an empty `allowedTools` list means "no
  // change" to the child's static tool set — the same convention as empty
  // readablePaths/writablePaths (preserve static scope) — never a zero-tool
  // child that burns a full spawn cycle and fails downstream. Only a
  // non-empty list narrows (to requested ∩ static) or grants read-only tools.
  const requestedTools = new Set(
    handoff.permissions.allowedTools.length > 0
      ? handoff.permissions.allowedTools
      : staticTools,
  )
  const grantableReadOnlyTools = HANDOFF_GRANTABLE_READ_ONLY_TOOL_SET
  // A handoff may grant the closed allowlist of read-only discovery tools even
  // when they are absent from the child's static tool set. Any other requested
  // tool outside the static set is a genuine authority widening and still
  // throws (mutation/network/process/delegation tools are never grantable).
  const disallowedTools = [...requestedTools].filter(
    (toolName) =>
      !staticTools.includes(toolName) && !grantableReadOnlyTools.has(toolName),
  )
  if (disallowedTools.length > 0) {
    throw new Error(
      `Handoff attempted to widen ${inheritedTemplate.id} tool authority with: ${disallowedTools.join(', ')}.`,
    )
  }

  // Legacy advisory hints narrow only when the handoff listed paths. Scoped
  // writer write ceilings have already applied their explicit-empty semantics.
  const read =
    handoff.permissions.readablePaths.length > 0
      ? narrowFilesystemPatterns({
          requested: handoff.permissions.readablePaths,
          staticPatterns: inheritedTemplate.filesystemScope?.read,
          projectRoot,
          access: 'read',
          agentId: inheritedTemplate.id,
        })
      : inheritedTemplate.filesystemScope?.read

  // Scoped writers intersect the admitted predicates at dispatch. Testing one
  // glob string against another is not a subset check (e.g. package/**).
  // Keep the advisory view for scheduler compatibility; it grants no writes.
  const write = getWriterCeiling(inheritedTemplate)
    ? handoff.permissions.writablePaths
    : handoff.permissions.writablePaths.length > 0
      ? narrowFilesystemPatterns({
          requested: handoff.permissions.writablePaths,
          staticPatterns: inheritedTemplate.filesystemScope?.write,
          projectRoot,
          access: 'write',
          agentId: inheritedTemplate.id,
        })
      : inheritedTemplate.filesystemScope?.write

  // The downstream requiredTools check (selectAgentAttempt) only *requires*
  // each granted tool to be present; it never adds one. The toolNames filter
  // below keeps only tools already on the template, so surface the granted
  // read-only discovery tools explicitly to make them callable by the child.
  // Build a fresh array rather than mutating the shared template's toolNames.
  const grantedReadOnlyTools = handoff.permissions.allowedTools.filter(
    (toolName) =>
      grantableReadOnlyTools.has(toolName) &&
      !inheritedTemplate.toolNames.includes(toolName),
  )

  // Only set filesystemScope fields that are defined so we do not invent empty
  // arrays. When both remain undefined, keep the inherited scope (typically
  // undefined = unrestricted) rather than emitting {}.
  const filesystemScope =
    read !== undefined || write !== undefined
      ? {
          ...(read !== undefined ? { read } : {}),
          ...(write !== undefined ? { write } : {}),
        }
      : inheritedTemplate.filesystemScope

  return {
    ...inheritedTemplate,
    toolNames: [
      ...inheritedTemplate.toolNames.filter((toolName) =>
        requestedTools.has(toolName),
      ),
      ...grantedReadOnlyTools,
    ],
    // A nonempty handoff is a narrowing. Broad attachment is not a static
    // selector, and generator-only MCP declarations outside this handoff do
    // not survive it. Keep the legacy treatment of native programmatic tools.
    ...(handoff.permissions.allowedTools.length > 0 && Object.keys(inheritedTemplate.mcpServers).length > 0
      ? {
          mcpAllTools: [],
          programmaticToolNames: inheritedTemplate.programmaticToolNames?.filter((name) =>
            requestedTools.has(name) || !isMcpToolSelector(name, Object.keys(inheritedTemplate.mcpServers)),
          ),
        }
      : {}),
    // KEEP child's static spawnableAgents (getMatchingSpawn already enforces ceiling)
    spawnableAgents: inheritedTemplate.spawnableAgents,
    ...(filesystemScope !== undefined ? { filesystemScope } : {}),
  }
}

// ── Output compaction ──────────────────────────────────────────────────
// Candidate module: spawn-agent-output-compaction.ts
// Pure output-bounding helpers with no filesystem or receipt coupling.
// ───────────────────────────────────────────────────────────────────────────

/**
 * Upper size bound for JSON-parsing reviewer payload strings, both the
 * whole-receipt `structuredOutput.value` branches in normalizeSpawnedAgentOutput
 * and the per-field coercion in coerceReviewerPayloadFields. Reviewer-family
 * children sometimes deliver their entire receipt as ONE JSON-encoded string;
 * the bound keeps a pathological multi-megabyte string from being parsed on
 * the hot spawn-settle path while every realistic receipt still parses.
 * Oversize or malformed strings stay on the unchanged fallback path.
 *
 * C3 (json-overhaul): previously 2_000_000 here while the shared module
 * (set-output.ts via model-payload-recovery.ts) used 1M. Unified onto the
 * single MODEL_PAYLOAD_JSON_CHAR_LIMIT bound source — no pinned test relies
 * on this file's bound accepting anything in the 1M–2M band, so the tighter
 * (still multi-megabyte-sized-claims-defeating) shared bound is safe.
 */
const MAX_REVIEWER_JSON_VALUE_CHARS = MODEL_PAYLOAD_JSON_CHAR_LIMIT

/**
 * C3 (json-overhaul): the single bounded parse previously inlined THREE times
 * inside normalizeSpawnedAgentOutput (the keyless `jsonKey` envelope branch,
 * the `structuredOutput` string-value branch, and the nested
 * `value.output`-string branch). Each branch parsed the candidate string with
 * its own `try { JSON.parse } catch { undefined }` inside a length guard;
 * this helper replaces those unrolled blocks while keeping every branch's
 * condition, accept-check, and return shape byte-identical.
 *
 * Behavior contract (must match the old inline blocks exactly):
 *  - non-string or oversize candidates → undefined (branch falls through to
 *    its unchanged wrapper path);
 *  - malformed JSON → undefined (never throws onto the hot settle path);
 *  - valid JSON → the parsed value verbatim (null/arrays are NOT filtered
 *    here because the callers' subsequent `typeof X === 'object' &&
 *    !Array.isArray(X)` accept-checks handle them — returning them verbatim
 *    preserves the old parsed-value semantics exactly).
 *
 * WHY not `isReceiptShape`/`unwrapArbitraryEnvelope` from the shared module:
 * the branches intentionally accept a verdict-BEARING object even when
 * `snapshotFingerprint` is absent (the reviewer-verdict guard downstream
 * classifies those), while `isReceiptShape` additionally requires a string
 * snapshotFingerprint — adopting it would drop currently-accepted payloads
 * (observable drift). The local `verdict === 'string'` accept-checks stay in
 * the branches; only the duplicated bounded-parse mechanics unified here.
 */
function parseBoundedReceiptCandidate(
  raw: unknown,
  maxChars: number,
): unknown | undefined {
  if (typeof raw !== 'string' || raw.length > maxChars) return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}
/**
 * Whole-payload budget for one child's output on its way to the parent.
 * EXPORTED because it is the denominator `boundAgentOutputForParent` actually
 * compares against, and consumers that must fit a record inside it (the
 * `set_output` salvage pointer) import it instead of keeping a numeric copy.
 *
 * COST NOTE (measured, not asserted). This bound was raised 256_000 -> 1_000_000
 * (4x) in the reviewed change, so the raise ships with the measurement that
 * justifies it, taken with the fixed baseline in
 * `__tests__/set-output.test.ts` ('pins the serialized bytes and clone count of
 * boundAgentOutputForParent at the budget boundary'):
 *
 *  - serialized parent payload at the boundary: 1_000_000 chars (the denominator
 *    itself; the receipt the parent receives is <= this by construction);
 *  - compaction work at that boundary: O(nodes + leaf chars) in ONE forward pass
 *    after the identity memo landed — a shared reference is rebuilt once, so the
 *    measured rebuild count for a payload reusing one 250k-char object four times
 *    is 1, not 4 (baseline: `expectedRebuilds: 1`);
 *  - the pre-raise 256_000 boundary measured 4x less serialized payload for the
 *    same rebuild count, i.e. the raise multiplies wire bytes, not CPU per byte.
 *
 * Anything above the boundary is truncated AND persisted, and the persist is
 * write-bound (the TTL sweep is detached — see `oversize-artifact.ts`), so the
 * per-settle tail cost is one 1M-char write, never a write plus a 50-stat sweep.
 */
export { PARENT_AGENT_OUTPUT_MAX_CHARS }
/**
 * Default per-string-leaf cap.
 *
 * COST NOTE: raised 4_000 -> 16_000 (4x) with the whole-payload raise above.
 * The measured effect is on retained answer text per leaf, not on call count:
 * one 16k leaf costs one `truncateReviewerText` pass O(len) and adds at most
 * 16k serialized chars, and the boundary measurement above covers the composed
 * payload. Pinned to its own literal in `__tests__/set-output.test.ts` so a
 * further raise fails the suite instead of silently widening the payload.
 */
export { PARENT_AGENT_OUTPUT_STRING_CHARS }
/**
 * Answer-bearing fields get a much larger cap than incidental metadata: these
 * are the channels a child agent actually reports through (assistant text,
 * set_output summaries, captured command output), so clipping them at the
 * default 16k is what made long basher logs and long agent answers arrive
 * truncated. Everything else keeps the default cap.
 *
 * EXPORTED for the same reason as the whole-payload budget above: a record
 * built by another module must keep each string leaf under this cap so
 * compaction cannot clip it.
 *
 * COST NOTE: raised 32_000 -> 128_000 (4x). The measured constraint is the
 * composed payload, not this leaf in isolation: a single 128k answer leaf plus
 * the `set_output` salvage record beside it still fits the 1M parent budget (that
 * composition is pinned by 'keeps the salvage record inside the real nested
 * parent budget'), so the raise is bounded by the same denominator the fixture
 * measures. Pinned to its own literal in the fixture.
 */
export { PARENT_AGENT_OUTPUT_HIGH_FIDELITY_STRING_CHARS }
const HIGH_FIDELITY_STRING_FIELDS = new Set([
  'text',
  'message',
  'summary',
  'answer',
  'report',
  'digest',
  'stdout',
  'stderr',
  // Basher long-log verbatim pointers: the parent reads back via
  // read_logs/read_files using these fields, so they must survive
  // compaction verbatim (they are short identifiers, never truncated).
  'fullLogPath',
  'logFile',
  'jobId',
  // PR-T2 (D20): oversize-fallback artifact pointer — a short verbatim scratch
  // path the parent reads back via read_files. Same contract as
  // fullLogPath/logFile: never truncated, so compaction cannot clip the
  // pointer out of the receipt.
  'artifactPath',
])
const PARENT_AGENT_OUTPUT_ARRAY_ITEMS = 48
// extractedLines is control-plane: the basher 80-line extract must survive
// (not clipped to the 48-item default). Overall output stays bounded by the
// 1M PARENT_AGENT_OUTPUT_MAX_CHARS check with a truncation receipt.
const CONTROL_PLANE_ARRAY_FIELDS = new Set([
  'reviewedFiles',
  'requirementCoverage',
  'findings',
  'changedFiles',
  'requirementsAddressed',
  'acceptanceCriteriaAddressed',
  'findingsAddressed',
  'findingOutcomes',
  'mutationReceipts',
  'recovery',
  'errors',
  'unresolved',
  'requestedValidation',
  'extractedLines',
])

function truncateReviewerText(value: unknown, maxChars: number): unknown {
  if (typeof value !== 'string' || value.length <= maxChars) return value
  const suffixChars = Math.min(96, Math.floor(maxChars * 0.25))
  const prefixChars = maxChars - suffixChars - 24
  return `${value.slice(0, prefixChars)}...[truncated]...${value.slice(-suffixChars)}`
}

/**
 * Coerces reviewer-family payload fields that arrive as JSON-encoded STRINGS
 * into their native shapes: findings/reviewedFiles/requirementCoverage/
 * advisories → arrays, dimensions → plain object, schemaVersion → number.
 *
 * WHY: reviewer-family children (e.g. compatibility-reviewer) sometimes
 * string-encode these fields — or the entire receipt — instead of emitting
 * native JSON. Left as strings, the payload reads as a verdict-less degenerate
 * receipt, so buildRuntimeAgentReceipt classifies it as retryable
 * schema_invalid and the parent re-reviews forever even though the payload
 * carries a real verdict.
 *
 * Pure and conservative: returns a NEW object, never mutates the input. Every
 * candidate string stays within MAX_REVIEWER_JSON_VALUE_CHARS, is parsed
 * inside try/catch, and is used ONLY when the parsed value matches the
 * expected shape (a non-null, non-array array for the array keys; a plain
 * object for `dimensions`) — otherwise the original value is kept. `verdict`,
 * `coverage`, `snapshotFingerprint`, and unknown keys are never touched.
 *
 * Retention (reliability-reviewer: shared-reviewer-parse-memo-bounded-retention):
 * the bounded parse memo is scoped to a SINGLE call (created per invocation,
 * never module-scope), so at most one call's memo of parsed payloads is alive
 * at any moment and nothing is retained for the process lifetime between
 * settles.
 */
const REVIEWER_JSON_PARSE_MEMO_LIMIT = 64

function coerceReviewerPayloadFields(
  output: Record<string, unknown>,
): Record<string, unknown> {
  // Bounded parse memo: compactReviewerOutput may repeatedly parse the SAME
  // stringified payload across the settle chain (value branch + attestation-
  // core extraction), so repeated JSON.parses are wasted work. Bounded and
  // call-scoped: capped LRU-style (cleared whole when over the bound), miss
  // never caches, a rejected parse is not memoized so one bad string never
  // poisons the cache, and the map dies with this call instead of living at
  // module scope.
  const reviewerJsonParseMemo = new Map<string, unknown>()
  const parseBoundedJsonString = (raw: unknown): unknown => {
    if (typeof raw !== 'string' || raw.length > MAX_REVIEWER_JSON_VALUE_CHARS) {
      return undefined
    }
    if (reviewerJsonParseMemo.has(raw)) return reviewerJsonParseMemo.get(raw)
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return undefined
    }
    if (reviewerJsonParseMemo.size >= REVIEWER_JSON_PARSE_MEMO_LIMIT) {
      reviewerJsonParseMemo.clear()
    }
    reviewerJsonParseMemo.set(raw, parsed)
    return parsed
  }
  const coerced: Record<string, unknown> = { ...output }
  for (const key of [
    'findings',
    'reviewedFiles',
    'requirementCoverage',
    'runtimeEvidenceRequests',
    'runtimeEvidenceAssessments',
    'advisories',
  ]) {
    const parsed = parseBoundedJsonString(output[key])
    if (Array.isArray(parsed)) coerced[key] = parsed
  }
  const parsedDimensions = parseBoundedJsonString(output.dimensions)
  if (
    parsedDimensions &&
    typeof parsedDimensions === 'object' &&
    !Array.isArray(parsedDimensions)
  ) {
    coerced.dimensions = parsedDimensions
  }
  if (
    typeof output.schemaVersion === 'string' &&
    /^\d+$/.test(output.schemaVersion)
  ) {
    coerced.schemaVersion = Number(output.schemaVersion)
  }
  return coerced
}

function compactReviewerOutput(
  output: Record<string, unknown>,
  agentType?: string,
) {
  const isReviewer =
    output.family === 'reviewer' ||
    agentType?.toLowerCase().includes('reviewer')
  if (!isReviewer) {
    return output
  }
  // Coerce stringified reviewer payload fields BEFORE the verdict guard:
  // reviewer receipts sometimes arrive with findings/reviewedFiles/
  // requirementCoverage/dimensions/schemaVersion as JSON-encoded strings;
  // without coercion such a payload reads as a verdict-less degenerate
  // receipt and the parent re-reviews forever.
  const coerced = coerceReviewerPayloadFields(output)
  // The shared parent-output budget handles oversized receipts and persists
  // the full value when it clips. Truncating evidence here would discard it
  // before that recovery path can see or save the original.
  return coerced
}

/**
 * Per-call memo for compaction.
 *
 * `rebuilds` de-duplicates by IDENTITY: a shared object/array reference is
 * compacted ONCE and every other occurrence reuses that same rebuilt value.
 * Without it a payload that reuses references (a receipt quoted in several
 * fields, an array of the same evidence object) was rebuilt once per occurrence,
 * so the work was (occurrences x subtree size) — the quadratic shape that got
 * much worse when the parent payload budget went from 256k to 1M chars.
 *
 * `summaries` does the same for the depth-collapse summaries, whose
 * `summarizeNestedAgentOutput` walk re-traversed the SAME subtree on every
 * occurrence.
 *
 * Call-scoped on purpose: it dies with the settle that created it, so nothing is
 * retained between settles and the key set can never outlive its payload.
 */
type CompactAgentOutputMemo = {
  rebuilds: Map<object, unknown>
  summaries: Map<object, unknown>
}

function compactAgentOutputValue(
  value: unknown,
  depth = 0,
  fieldName?: string,
  truncation: { omittedItems: number; omittedChars: number } = {
    omittedItems: 0,
    omittedChars: 0,
  },
  preserveStrings = false,
  memo?: CompactAgentOutputMemo,
): unknown {
  if (typeof value === 'string') {
    if (preserveStrings) return value
    const compacted = truncateReviewerText(
      value,
      fieldName && HIGH_FIDELITY_STRING_FIELDS.has(fieldName)
        ? PARENT_AGENT_OUTPUT_HIGH_FIDELITY_STRING_CHARS
        : PARENT_AGENT_OUTPUT_STRING_CHARS,
    )
    if (typeof compacted === 'string') {
      truncation.omittedChars += Math.max(0, value.length - compacted.length)
    }
    return compacted
  }
  if (value === null || typeof value !== 'object') return value
  // Identity de-duplication: a shared reference is rebuilt at most once per
  // settle, so a payload that references the same object N times pays O(size)
  // instead of O(N x size).
  const alreadyRebuilt = memo?.rebuilds.get(value)
  if (alreadyRebuilt !== undefined) return alreadyRebuilt
  if (depth >= 7) {
    truncation.omittedItems += 1
    const memoizedSummary = memo?.summaries.get(value)
    if (memoizedSummary !== undefined) return memoizedSummary
    const summary = summarizeNestedAgentOutput(value)
    if (memo?.summaries && typeof summary === 'object' && summary !== null) {
      memo.summaries.set(value, summary)
    }
    return summary
  }
  if (Array.isArray(value)) {
    const preserveAll = fieldName
      ? CONTROL_PLANE_ARRAY_FIELDS.has(fieldName)
      : false
    const entries = preserveAll
      ? value
      : value.slice(0, PARENT_AGENT_OUTPUT_ARRAY_ITEMS)
    truncation.omittedItems += Math.max(0, value.length - entries.length)
    const compactedArray = entries.map((entry) =>
      compactAgentOutputValue(
        entry,
        depth + 1,
        undefined,
        truncation,
        preserveStrings,
        memo,
      ),
    )
    if (preserveAll) memo?.rebuilds.set(value, compactedArray)
    return compactedArray
  }
  const record = value as Record<string, unknown>
  // Single forward pass over the OWN enumerable keys: no intermediate
  // `Object.entries` array plus a second `slice().map()` array for the same
  // entries, and the 64-key cap is applied while iterating.
  const compacted: Record<string, unknown> = {}
  let keptKeys = 0
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue
    if (keptKeys >= 64) {
      truncation.omittedItems += 1
      continue
    }
    keptKeys += 1
    compacted[key] = compactAgentOutputValue(
      record[key],
      depth + 1,
      key,
      truncation,
      preserveStrings,
      memo,
    )
  }
  memo?.rebuilds.set(value, compacted)
  return compacted
}

/**
 * Locate the reviewer attestation core — schemaVersion, verdict,
 * snapshotFingerprint, reviewedFiles, coverage — inside an arbitrarily nested
 * child output, depth-first. Only a FULLY attestation-shaped review qualifies
 * (a verdict string plus a snapshotFingerprint string or a reviewedFiles
 * array), so a verdict-shaped quoted example without attestation payload never
 * qualifies.
 *
 * WHY: the lossy fallback in boundAgentOutputForParent used to destroy these
 * fields; the gate's walker then found zero structured entries and parked the
 * run with "reviewer did not return the required structured snapshot
 * attestation" despite a complete review. Preservation only — the gate's
 * fingerprint/coverage checks are unchanged and still run on the entry the
 * walker resolves.
 */
function extractReviewerAttestationCore(
  value: unknown,
  depth = 0,
): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || depth > 8) return undefined
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = extractReviewerAttestationCore(entry, depth + 1)
      if (found) return found
    }
    return undefined
  }
  const record = value as Record<string, unknown>
  if (
    typeof record.verdict === 'string' &&
    (typeof record.snapshotFingerprint === 'string' ||
      Array.isArray(record.reviewedFiles))
  ) {
    return {
      ...(typeof record.schemaVersion === 'number'
        ? { schemaVersion: record.schemaVersion }
        : {}),
      verdict: record.verdict,
      ...(typeof record.snapshotFingerprint === 'string'
        ? { snapshotFingerprint: record.snapshotFingerprint }
        : {}),
      ...(Array.isArray(record.reviewedFiles)
        ? { reviewedFiles: record.reviewedFiles }
        : {}),
      ...(typeof record.coverage === 'string'
        ? { coverage: record.coverage }
        : {}),
      ...(Array.isArray(record.runtimeEvidenceRequests)
        ? { runtimeEvidenceRequests: compactAgentOutputValue(record.runtimeEvidenceRequests.slice(0, 4)) }
        : {}),
      ...(Array.isArray(record.runtimeEvidenceAssessments)
        ? { runtimeEvidenceAssessments: compactAgentOutputValue(record.runtimeEvidenceAssessments.slice(0, 4)) }
        : {}),
      ...(Array.isArray(record.findings)
        ? {
            // Bounded copy (code-reviewer:spawn-agent-utils.ts:
            // attestation-core-raw-findings-unbounded): the RAW findings
            // array used to be copied verbatim, and the oversize
            // agentReceipt fallbacks in boundAgentOutputForParent spread
            // this core into the parent-visible receipt, so megabytes of
            // raw findings could ride past PARENT_AGENT_OUTPUT_MAX_CHARS.
            // The copy now runs through the module's standard compaction
            // (item cap + per-string truncation); the full untruncated
            // payload stays recoverable via the persisted artifact.
            findings: compactAgentOutputValue(record.findings),
          }
        : {}),
    }
  }
  if (record.type === 'json' || record.type === 'structuredOutput') {
    const found = extractReviewerAttestationCore(record.value, depth + 1)
    if (found) return found
  }
  for (const nested of Object.values(record)) {
    const found = extractReviewerAttestationCore(nested, depth + 1)
    if (found) return found
  }
  return undefined
}

function summarizeNestedAgentOutput(value: unknown): unknown {
  const strings = new Map<string, string>()
  const artifacts = new Set<string>()
  const interestingStringFields = new Set([
    'agentType',
    'agentName',
    'status',
    'message',
    'digest',
    'summary',
    'errorMessage',
    'artifactPath',
  ])
  const visit = (item: unknown, depth = 0): void => {
    if (!item || depth > 6) return
    if (Array.isArray(item)) {
      for (const nested of item.slice(0, 12)) visit(nested, depth + 1)
      return
    }
    if (typeof item !== 'object') return
    const record = item as Record<string, unknown>
    for (const [key, nested] of Object.entries(record)) {
      if (
        interestingStringFields.has(key) &&
        typeof nested === 'string' &&
        nested.trim() &&
        !strings.has(key)
      ) {
        const compacted = truncateReviewerText(nested, 1_000)
        strings.set(
          key,
          typeof compacted === 'string' ? compacted : nested.slice(0, 1_000),
        )
      }
      if (key === 'artifacts' && Array.isArray(nested)) {
        for (const artifact of nested) {
          if (typeof artifact === 'string' && artifact.trim()) {
            artifacts.add(artifact.trim())
          }
        }
      }
      visit(nested, depth + 1)
    }
  }
  visit(value)
  return {
    type: 'truncatedNestedAgentOutput',
    truncated: true,
    // Gate-crash fix: the depth-7 collapse must not swallow a complete
    // reviewer attestation nested inside; re-locate it and hoist the core to
    // the surface so the walker still resolves a shaped entry.
    ...(extractReviewerAttestationCore(value) ?? {}),
    ...Object.fromEntries(strings),
    ...(artifacts.size > 0 ? { artifacts: [...artifacts].slice(0, 16) } : {}),
  }
}

/**
 * PR-T2 (D20) Part B: best-effort persistence of the FULL untruncated child
 * output when the parent-visible shape must fall back to a truncated receipt.
 *
 * Delegates to the shared `oversize-artifact` primitive, which is the single
 * implementation of this capability in the package (0o700 directory / 0o600
 * files under the OS temp dir, bounded 24h TTL sweep with an asynchronous
 * capped window, and the live-path registry that keeps a returned pointer
 * readable). `set-output.ts` uses the same primitive for its salvage
 * artifacts, so a fix to the TTL, the window, the permissions or the retention
 * bookkeeping applies to both consumers at once instead of drifting.
 *
 * Naming is `content-addressed` here, deliberately unlike the `set_output`
 * salvage: this consumer must report a failure to persist rather than silently
 * overwrite an existing path.
 */
const OVERSIZE_ARTIFACT_DIR_NAME = 'openbuff-spawn-output'

/**
 * Bind each output object and its validated receipt copies to the actual write
 * result. Weak keys keep this bookkeeping tied to output lifetime, while the
 * per-agent pending buckets below provide the publication boundary.
 */
const artifactOutputWrites = new WeakMap<object, Promise<string | undefined>>()

function trackArtifactOutput<T extends Record<string, unknown>>(
  output: T,
  write: Promise<string | undefined>,
): T {
  artifactOutputWrites.set(output, write)
  void write.then((artifactPath) => {
    const record: Record<string, unknown> = output
    delete record.artifactPending
    record.artifactPersisted = artifactPath !== undefined
    if (artifactPath) {
      record.artifactPath = artifactPath
      record.artifact =
        'Full untruncated output persisted; read with read_files.'
    } else {
      delete record.artifactPath
      delete record.artifactBytes
      delete record.artifact
      record.artifactError =
        'The full output could not be persisted. The truncated inline output is not fully recoverable via read_files; no recovery file is available.'
    }
  })
  return output
}

// Receipt validation clones JSON objects. Keep those copies bound to the same
// write outcome so a failed write cannot leave a stale pointer in the receipt.
function bindArtifactOutputCopies(
  source: unknown,
  target: unknown,
  depth = 0,
): void {
  if (source === target) return
  if (
    depth > 8 ||
    !source ||
    !target ||
    typeof source !== 'object' ||
    typeof target !== 'object'
  )
    return
  const write = artifactOutputWrites.get(source)
  if (write) trackArtifactOutput(target as Record<string, unknown>, write)
  for (const key of Object.keys(source)) {
    bindArtifactOutputCopies(
      (source as Record<string, unknown>)[key],
      (target as Record<string, unknown>)[key],
      depth + 1,
    )
  }
}

async function persistOversizeArtifactAsync(
  serialized: string,
): Promise<string | undefined> {
  const contentHash = await hashOversizeArtifactPayload(serialized)
  if (!contentHash) return undefined
  const persisted = await persistOversizeArtifactShared(
    serialized,
    contentHash,
    {
      dirName: OVERSIZE_ARTIFACT_DIR_NAME,
      naming: 'content-addressed',
      now: realClock.now(),
    },
  )
  return persisted?.artifactPath
}

/**
 * PER-SETTLE pending write buckets, keyed by the settling child's agent id.
 *
 * The registry was previously ONE process-global `Set`, so every settle in a
 * fan-out drained every sibling's in-flight artifact write: a single slow
 * filesystem write hung unrelated, already-finished siblings' receipts and
 * turned the documented aggregate latency from max(write_i) into sum(write_i).
 * Keying by the settling child's identity (`agentId`, which the receipt build
 * already carries) makes each join cover only the writes started on behalf of
 * that child, so one slow write can delay exactly one receipt.
 *
 * Writes with no owner (a caller that never supplied an agent identity) land in
 * `UNSCOPED_OVERSIZE_ARTIFACT_WRITE_KEY` and are joined by an unscoped flush, so
 * no write is ever left unjoined by construction.
 */
const pendingOversizeArtifactWrites = new Map<string, Set<Promise<unknown>>>()
const UNSCOPED_OVERSIZE_ARTIFACT_WRITE_KEY = ''

/**
 * Start the persist for `serialized` and track it under `ownerAgentId`.
 *
 * The tracked promise is `persistOversizeArtifactAsync` ITSELF, i.e. it
 * resolves only after the shared primitive has written the file, so awaiting it is a real join — not merely a join on the
 * hash computation that precedes the write.
 */
function queueOversizeArtifactWrite(
  serialized: string,
  ownerAgentId?: string,
): Promise<string | undefined> {
  const key = ownerAgentId ?? UNSCOPED_OVERSIZE_ARTIFACT_WRITE_KEY
  const bucket = pendingOversizeArtifactWrites.get(key) ?? new Set()
  pendingOversizeArtifactWrites.set(key, bucket)
  const write = persistOversizeArtifactAsync(serialized).catch(() => undefined)
  bucket.add(write)
  void write.finally(() => {
    bucket.delete(write)
    // Drop the empty bucket so the map stays proportional to the settles that
    // still have work in flight rather than to process history.
    if (
      bucket.size === 0 &&
      pendingOversizeArtifactWrites.get(key) === bucket
    ) {
      pendingOversizeArtifactWrites.delete(key)
    }
  })
  return write
}

/**
 * Await the oversized-output artifact writes started on behalf of ONE settle.
 *
 * Called at the spawn settle boundary (`executeSubagent`) so a truncated receipt
 * naming `artifactPath` is not handed to the parent while its file is still
 * being written, WITHOUT serializing siblings: only the `ownerAgentId` bucket
 * is joined, so N concurrent settles pay max(write_i) — the shared primitive's
 * own stated design goal — instead of sum(write_i).
 *
 * The bucket is snapshotted ONCE. Nothing on this path starts a new write for
 * the same owner while the join is awaiting (the receipt is already built), so
 * the previous re-snapshotting loop — which kept every waiter spinning whenever
 * ANY settle started another tracked write — is unnecessary and is gone.
 *
 * `ownerAgentId` is optional for callers that only ever track unscoped writes;
 * passing it joins that child's bucket exclusively.
 */
export async function flushOversizeArtifactWrites(
  ownerAgentId?: string,
): Promise<void> {
  const key = ownerAgentId ?? UNSCOPED_OVERSIZE_ARTIFACT_WRITE_KEY
  const writes = [...(pendingOversizeArtifactWrites.get(key) ?? [])]
  if (writes.length === 0) return
  await Promise.allSettled(writes)
}

/**
 * The scratch path the shared primitive writes for `serialized`, computed
 * SYNCHRONOUSLY.
 *
 * WHY a synchronous pointer is required (PR-T2 D20 Part B):
 * `boundAgentOutputForParent` is synchronous — every settle path calls it, and
 * converting it to `async` would ripple through the whole receipt chain — yet
 * the receipt it returns must carry `artifactPath` so the parent can
 * `read_files` the untruncated child output. The primitive's
 * `content-addressed` naming makes that path a pure function of the payload
 * (`<sha256>.json` under `oversizeArtifactDir(tmpdir(), dirName)`), so the
 * receipt can name the artifact without awaiting the write that produces it.
 * The write itself is tracked (`trackOversizeArtifactWrite`) and joined via
 * `flushOversizeArtifactWrites()` before the receipt is handed to the parent.
 *
 * NO filesystem call happens here: this is the same pure
 * `tmpdir()`/`join()`/sha256 computation the primitive performs, so it can
 * never re-introduce a synchronous artifact write (mkdir/write/stat/unlink).
 * `tmpdir()` is resolved per call so a TMPDIR override resolves to the same
 * directory the primitive will use.
 *
 * Returns `undefined` when the path cannot be computed at all (no Node
 * built-ins, or a pathological payload); the receipt then takes the explicit
 * `artifactPersisted: false` diagnostic instead of naming a path.
 */
function oversizeArtifactPathForSerialized(
  serialized: string,
): string | undefined {
  try {
    const contentHash = createHash('sha256').update(serialized).digest('hex')
    return join(tmpdir(), OVERSIZE_ARTIFACT_DIR_NAME, `${contentHash}.json`)
  } catch {
    return undefined
  }
}

function boundAgentOutputForParent(
  value: unknown,
  agentType?: string,
  /** Settling child's identity; scopes the artifact write join to it. */
  ownerAgentId?: string,
): unknown {
  const truncation = { omittedItems: 0, omittedChars: 0 }
  // A leaf cap should not destroy useful content that already fits the total
  // parent budget. Keep structural bounds, and clip strings only when the full
  // serialized output exceeds that budget or cannot be serialized.
  let preserveStrings = false
  try {
    const raw = JSON.stringify(value)
    preserveStrings =
      typeof raw === 'string' && raw.length <= PARENT_AGENT_OUTPUT_MAX_CHARS
  } catch {
    // The existing bounded fallback handles unserializable output.
  }
  // One identity memo for this settle: a shared reference (a receipt quoted in
  // several fields, an array repeating the same evidence object) is compacted
  // ONCE instead of once per occurrence, which is what kept this path
  // superlinear now that the parent budget is 1M chars.
  const compactionMemo: CompactAgentOutputMemo = {
    rebuilds: new Map(),
    summaries: new Map(),
  }
  const rawCompacted = compactAgentOutputValue(
    value,
    0,
    undefined,
    truncation,
    preserveStrings,
    compactionMemo,
  )
  // Did compaction actually lose anything? This ledger is the ONLY honest
  // signal that the parent-visible payload is a fragment: it is set by every
  // clipped string leaf, array, object key, and depth≥7 collapse. Structural
  // clipping can still occur under the size budget, so track it independently.
  const clipped = truncation.omittedItems > 0 || truncation.omittedChars > 0
  const compacted =
    rawCompacted &&
    typeof rawCompacted === 'object' &&
    !Array.isArray(rawCompacted) &&
    clipped
      ? {
          ...(rawCompacted as Record<string, unknown>),
          truncation: {
            omittedItems: truncation.omittedItems,
            omittedChars: truncation.omittedChars,
          },
        }
      : rawCompacted
  // Gate-crash fix: locate the reviewer attestation core ONCE so the lossy
  // fallbacks below preserve it instead of destroying the only surviving
  // structured verdict.
  const attestationCore = extractReviewerAttestationCore(value)
  let serialized = ''
  try {
    serialized = JSON.stringify(compacted)
  } catch {
    return {
      type: 'agentReceipt',
      agentType,
      truncated: true,
      ...(attestationCore ?? {}),
      summary: 'Agent output was not serializable.',
    }
  }
  const oversize = serialized.length > PARENT_AGENT_OUTPUT_MAX_CHARS
  // Untouched output (no leaf clipped, within the whole-payload budget): the
  // historical fast path — no artifact, no truncation marker. It returns the
  // ORIGINAL value, not the rebuilt copy: `clipped` is false exactly when
  // compaction lost nothing, so `compacted` is structurally identical to `value`
  // and returning it only paid for a full tree rebuild of output that is handed
  // to the parent untouched.
  if (!oversize && !clipped) return value
  // PR-T2 (D20) Part B: persist the FULL serialized payload so the truncated
  // parent-visible shape below stays recoverable via read_files. When
  // persistence fails, the receipt carries an explicit, bounded diagnostic
  // (reliability-reviewer: oversize-review-fallback-silent-data-loss) so the
  // parent knows the data is no longer fully recoverable via the artifact —
  // the loss is never silent.
  // The artifact contract is the FULL UNTRUNCATED original output: the
  // compacted payload loses vines of string/array content, and persisting
  // the already-compacted fallback shape would make every artifact claim
  // ('Full untruncated output persisted') a lie. Serialize the RAW value
  // first and only fall back to the compacted serialization when the raw
  // form is not serializable (e.g. a circular reference throws under
  // JSON.stringify).
  let fullSerialized: string
  try {
    fullSerialized = JSON.stringify(value) ?? serialized
  } catch {
    fullSerialized = serialized
  }
  // The persist primitive is asynchronous, but this compaction path is
  // synchronous. Queue the write under THIS child's identity so the settle
  // boundary join (`flushOversizeArtifactWrites(agentId)`) covers only this
  // child's artifacts, not a sibling's — and await the persist itself, so the
  // tracked promise resolves only after the file is on disk.
  const artifactWrite = queueOversizeArtifactWrite(fullSerialized, ownerAgentId)
  // The receipt's pointer is the deterministic content-addressed path that
  // SAME tracked write produces (`<sha256>.json` under the shared artifact
  // directory), computed synchronously so this body never has to depend on the
  // not-yet-resolved write. Awaiting the write up here is structurally
  // impossible without making this function (and the whole receipt chain)
  // async, and deliberately omitting the pointer would silently downgrade a
  // receipt whose artifact does land on disk — exactly the data-loss shape
  // (reliability-reviewer: oversize-review-fallback-silent-data-loss) the
  // artifact fields exist to prevent.
  const artifactPath = oversizeArtifactPathForSerialized(fullSerialized)
  // Honest provenance for the pointer: the write is tracked, not awaited (this
  // body is synchronous), so the receipt says whether the file is ALREADY on
  // disk. `artifactPending: true` means the artifact is being written and is
  // joined at the spawn settle boundary (`flushOversizeArtifactWrites()`), so a
  // parent that reads immediately may need to retry rather than silently
  // finding nothing.
  const artifactPending = artifactPath !== undefined
  const artifactFields = artifactPath
    ? {
        artifactPath,
        artifactBytes: fullSerialized.length,
        ...(artifactPending ? { artifactPending: true } : {}),
        artifact: artifactPending
          ? 'Full untruncated output is being persisted to artifactPath by this settle and is joined before the receipt is delivered; read it with read_files.'
          : 'Full untruncated output persisted; read with read_files.',
      }
    : {
        artifactPersisted: false,
        artifactError:
          'Oversize agent output could NOT be persisted to the oversize artifact directory (tmp unwritable); the parent-visible payload below is truncated and not fully recoverable via read_files.',
      }
  // Structurally clipped but WITHIN the whole-payload budget: keep the caller's
  // own shape (so the
  // structured `value` wrapper every consumer walks survives untouched), but
  // stamp `truncated: true` on the envelope root — the D19 outcome classifier
  // only inspects the normalized output ROOT, so leaf-level clipping would
  // otherwise be reported as an honest-looking `outcome: 'ok'` — and attach
  // the artifact pointer so `read_files` can recover the full output.
  if (!oversize) {
    const compactedRecord =
      compacted && typeof compacted === 'object' && !Array.isArray(compacted)
        ? (compacted as Record<string, unknown>)
        : undefined
    return trackArtifactOutput(
      {
        ...(compactedRecord ?? { value: compacted }),
        truncated: true,
        ...artifactFields,
      },
      artifactWrite,
    )
  }
  if (compacted && typeof compacted === 'object' && !Array.isArray(compacted)) {
    const record = compacted as Record<string, unknown>
    const valueRecord =
      record.value &&
      typeof record.value === 'object' &&
      !Array.isArray(record.value)
        ? (record.value as Record<string, unknown>)
        : record
    // Reviewer-family gate (reliability-reviewer:
    // oversize-review-fallback-silent-data-loss): the review-shaped collapse
    // below keeps ONLY the fixed reviewer receipt fields, so it must apply
    // ONLY to reviewer-family payloads — a verdict/reviewedFiles/
    // requirementCoverage shape on its own is not enough (a non-reviewer
    // agent could carry arbitrary additional payload fields that would then
    // be dropped when the persisted artifact is the only recovery path).
    const isReviewerFamilyPayload =
      valueRecord.family === 'reviewer' ||
      agentType?.toLowerCase().includes('reviewer')
    if (
      isReviewerFamilyPayload &&
      (typeof valueRecord.verdict === 'string' ||
        Array.isArray(valueRecord.reviewedFiles) ||
        Array.isArray(valueRecord.requirementCoverage))
    ) {
      return trackArtifactOutput(
        {
          ...(record.type ? { type: record.type } : {}),
          ...artifactFields,
          value: {
            schemaVersion: valueRecord.schemaVersion,
            verdict: valueRecord.verdict,
            snapshotFingerprint: valueRecord.snapshotFingerprint,
            reviewedFiles: valueRecord.reviewedFiles,
            findings: valueRecord.findings,
            coverage: valueRecord.coverage,
            dimensions: valueRecord.dimensions,
            requirementCoverage: valueRecord.requirementCoverage,
            truncation: {
              omittedItems: truncation.omittedItems,
              omittedChars:
                truncation.omittedChars +
                Math.max(0, serialized.length - PARENT_AGENT_OUTPUT_MAX_CHARS),
            },
          },
        },
        artifactWrite,
      )
    }
  }
  return trackArtifactOutput(
    {
      type: 'agentReceipt',
      agentType,
      truncated: true,
      // Preserve the reviewer attestation core (verdict, snapshotFingerprint,
      // reviewedFiles, coverage) when the oversize fallback replaces the real
      // payload: without it the gate's walker finds zero structured entries and
      // parks the run on "did not return the required structured snapshot
      // attestation" despite a complete review.
      ...(attestationCore ?? {}),
      ...artifactFields,
      summary: `${serialized.slice(0, 48_000)}...[truncated child output]...${serialized.slice(-8_000)}`,
    },
    artifactWrite,
  )
}

/**
 * PR-T2 (D20) Part A: providers often split one logical assistant answer into
 * dozens of token-sized assistant messages under `lastMessage` mode; naive
 * compaction then reports 100+ omittedItems and clips the answer mid-sentence.
 * Conservatively collapse ONLY an unambiguous shape: a `lastMessage` wrapper
 * whose value is 2+ assistant messages, each carrying exclusively
 * `{ type: 'text', text: string }` content parts. The texts are concatenated
 * in order with blank-line separators into a single assistant message. Extra
 * message fields (e.g. `tags`) are ignored, and the first message's role is
 * carried over. Any other shape — single message, mixed roles, non-text
 * parts, wrong envelope — is returned UNCHANGED. Never mutates the input.
 */
function mergeLastMessageFragments(output: unknown): unknown {
  if (!output || typeof output !== 'object' || Array.isArray(output)) {
    return output
  }
  const record = output as Record<string, unknown>
  if (record.type !== 'lastMessage' || !Array.isArray(record.value)) {
    return output
  }
  const messages = record.value
  if (messages.length <= 1) return output
  const isTextOnlyAssistantMessage = (
    message: unknown,
  ): message is {
    role: string
    content: Array<{ type: 'text'; text: string }>
  } => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return false
    }
    const entry = message as Record<string, unknown>
    if (entry.role !== 'assistant' || !Array.isArray(entry.content)) {
      return false
    }
    return entry.content.every(
      (part) =>
        !!part &&
        typeof part === 'object' &&
        (part as Record<string, unknown>).type === 'text' &&
        typeof (part as Record<string, unknown>).text === 'string',
    )
  }
  const texts: string[] = []
  for (const message of messages) {
    if (!isTextOnlyAssistantMessage(message)) return output
    for (const part of message.content) texts.push(part.text)
  }
  const firstMessage = messages[0] as { role: string }
  return {
    type: 'lastMessage',
    value: [
      {
        role: firstMessage.role,
        content: [{ type: 'text', text: texts.join('\n\n') }],
      },
    ],
  }
}

export function normalizeSpawnedAgentOutput(
  output: any,
  agentType?: string,
  /** Settling child's identity; scopes the artifact write join to it. */
  ownerAgentId?: string,
): any {
  // PR-T2 (D20) Part A: collapse fragmented lastMessage assistant runs FIRST,
  // before the undefined/error/structured branches, so the merged single
  // message flows through the normal compaction path. A no-op for every other
  // shape (the helper returns its input unchanged).
  output = mergeLastMessageFragments(output)
  // M0-T3 output durability: a child that never called set_output must never
  // surface as an undefined/null/empty value that the parent cannot
  // distinguish from real (possibly compact) output. Emit an explicit partial
  // marker with a diagnostic instead. Additive fields only — every existing
  // return shape keeps its fields.
  if (
    output === undefined ||
    output === null ||
    (typeof output === 'string' && !output.trim())
  ) {
    return {
      summary: '',
      partial: true,
      errorMessage: `${agentType ?? 'subagent'} ended without calling set_output`,
    }
  }
  if (
    output &&
    typeof output === 'object' &&
    !Array.isArray(output) &&
    (output as Record<string, unknown>).type === 'error'
  ) {
    const message = (output as Record<string, unknown>).message
    return {
      errorMessage:
        typeof message === 'string' && message.trim()
          ? message
          : 'Subagent failed before producing output',
      // A run-level error means the run ended before the child produced its
      // real result: mark it explicitly partial so the parent sees the
      // failure mode without inferring it from a bare errorMessage.
      partial: true,
    }
  }
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const record = output as Record<string, unknown>
    // Some reviewer-family children deliver the receipt inside a KEYLESS
    // json-part envelope: { jsonKey: 'output', value: '<JSON string (or
    // native object) of the full receipt>' } — no `type` discriminator at all
    // (observed live on compatibility-reviewer). Neither structuredOutput
    // branch below matches it (they require record.type), so the verdict
    // riding inside stays invisible to the reviewer verdict guard and the
    // parent re-reviews forever. Recognize it ONLY when the receipt shape is
    // confirmed by a string `verdict` inside the parsed/native value,
    // which keeps generic json-part envelopes that are NOT receipts
    // untouched. Bounded and conservative: malformed JSON, an array, an
    // oversize string, or a verdict-less value fall through unchanged.
    if (
      typeof record.jsonKey === 'string' &&
      typeof record.verdict !== 'string' &&
      !record.type
    ) {
      let unwrapped: unknown = undefined
      if (typeof record.value === 'string') {
        // C3 (json-overhaul): shared bounded-receipt-candidate parse replaces
        // the inlined bound + try/catch JSON.parse block (behavior identical:
        // oversize/malformed → undefined → fall through unchanged).
        unwrapped = parseBoundedReceiptCandidate(
          record.value,
          MAX_REVIEWER_JSON_VALUE_CHARS,
        )
      } else if (
        record.value &&
        typeof record.value === 'object' &&
        !Array.isArray(record.value)
      ) {
        unwrapped = record.value
      }
      if (
        unwrapped &&
        typeof unwrapped === 'object' &&
        !Array.isArray(unwrapped) &&
        typeof (unwrapped as Record<string, unknown>).verdict === 'string'
      ) {
        return boundAgentOutputForParent(
          {
            type: 'structuredOutput',
            value: compactReviewerOutput(
              unwrapped as Record<string, unknown>,
              agentType,
            ),
          },
          agentType,
          ownerAgentId,
        )
      }
    }
    // Some reviewer-family children deliver the receipt as a single
    // JSON-encoded STRING value (observed live on compatibility-reviewer).
    // Such a string can never qualify for the object branch below, so the
    // verdict riding inside it is invisible to the reviewer verdict guard
    // and the parent re-reviews forever. Parse it FIRST (bounded, in
    // try/catch, never throwing) and flow a parsed non-null non-array object
    // through the EXISTING object-value branch unchanged. Anything else —
    // malformed JSON, a parsed array, an oversize string — falls through to
    // the unchanged wrapper path below.
    if (
      record.type === 'structuredOutput' &&
      typeof record.value === 'string'
    ) {
      // C3 (json-overhaul): shared bounded-receipt-candidate parse replaces
      // the inlined bound + try/catch JSON.parse block (behavior identical:
      // oversize/malformed → undefined → fall through unchanged).
      const parsed = parseBoundedReceiptCandidate(
        record.value,
        MAX_REVIEWER_JSON_VALUE_CHARS,
      )
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return boundAgentOutputForParent(
          {
            ...record,
            value: compactReviewerOutput(
              parsed as Record<string, unknown>,
              agentType,
            ),
          },
          agentType,
          ownerAgentId,
        )
      }
    }
    // Some reviewer-family children wrap the receipt ONE level deeper: the
    // structuredOutput value is an OBJECT whose `output` key holds the
    // whole receipt as a JSON-encoded STRING (observed live on
    // compatibility-reviewer). Without unwrapping, the verdict inside that
    // string is invisible to the reviewer verdict guard and the parent
    // re-reviews forever. Recognize the receipt-level wrapper only, bounded
    // and conservative: value must be a non-null non-array object WITHOUT a
    // string verdict (a verdict-shaped wrapper is already handled above),
    // and value.output must be a string within the parse bound. The parsed
    // object then flows through the EXISTING object-value branch unchanged;
    // the gate's own walker already recognizes verdict-shaped quoted JSON
    // inside leaf strings, so a malformed/oversize/array parse simply falls
    // through to the unchanged wrapper path below.
    if (
      record.type === 'structuredOutput' &&
      record.value &&
      typeof record.value === 'object' &&
      !Array.isArray(record.value) &&
      typeof (record.value as Record<string, unknown>).verdict !== 'string'
    ) {
      const nestedOutput = (record.value as Record<string, unknown>).output
      if (typeof nestedOutput === 'string') {
        // C3 (json-overhaul): shared bounded-receipt-candidate parse replaces
        // the inlined bound + try/catch JSON.parse block (behavior identical:
        // oversize/malformed → undefined → fall through unchanged).
        const parsedOutput = parseBoundedReceiptCandidate(
          nestedOutput,
          MAX_REVIEWER_JSON_VALUE_CHARS,
        )
        if (
          parsedOutput &&
          typeof parsedOutput === 'object' &&
          !Array.isArray(parsedOutput)
        ) {
          return boundAgentOutputForParent(
            {
              ...record,
              value: compactReviewerOutput(
                parsedOutput as Record<string, unknown>,
                agentType,
              ),
            },
            agentType,
            ownerAgentId,
          )
        }
      }
    }
    if (
      record.type === 'structuredOutput' &&
      record.value &&
      typeof record.value === 'object' &&
      !Array.isArray(record.value)
    ) {
      return boundAgentOutputForParent(
        {
          ...record,
          value: compactReviewerOutput(
            record.value as Record<string, unknown>,
            agentType,
          ),
        },
        agentType,
        ownerAgentId,
      )
    }
    return boundAgentOutputForParent(
      compactReviewerOutput(record, agentType),
      agentType,
      ownerAgentId,
    )
  }
  return boundAgentOutputForParent(output, agentType, ownerAgentId)
}

/**
 * Remove a Librarian clone once its answer has been captured unless the spawn
 * contract explicitly requested retention. The deletion target is derived
 * from both the validated repository URL and the child output, so model output
 * alone cannot select an arbitrary /tmp path.
 */
// ── Librarian clone cleanup ──────────────────────────────────────────────
// Candidate module: spawn-agent-librarian-cleanup.ts
// Isolated side-effect: validated /tmp clone removal.
// ───────────────────────────────────────────────────────────────────────────

export async function finalizeOwnedLibrarianClone(params: {
  agentType: string
  spawnParams?: Record<string, unknown>
  messageHistory?: Message[]
  output: unknown
  logger: Logger
}): Promise<unknown> {
  if (normalizeAgentIdForLookup(params.agentType) !== 'librarian') {
    return params.output
  }

  const wrapper =
    params.output &&
    typeof params.output === 'object' &&
    !Array.isArray(params.output)
      ? (params.output as Record<string, unknown>)
      : undefined
  const value =
    wrapper?.type === 'structuredOutput' &&
    wrapper.value &&
    typeof wrapper.value === 'object' &&
    !Array.isArray(wrapper.value)
      ? (wrapper.value as Record<string, unknown>)
      : wrapper
  if (!value) return params.output

  // RF-3: only trust clone path from tool or system-tagged messages, not
  // arbitrary assistant text that could be model-injected. Primary source is
  // role='tool' or explicitly system-tagged content (<system> wrapper or
  // tags containing 'system'). For backwards compat with existing callers
  // that record the clone banner as a user message (see librarian-cleanup
  // tests), fall back to user messages when no tool/system entry exists —
  // assistant content is never trusted via fallback.
  const tagsContainSystem = (tags?: string[]) =>
    Boolean(tags?.some((tag) => tag.toLowerCase().includes('system')))
  const isSystemTagged = (message: Message & { tags?: string[] }) =>
    Boolean(tagsContainSystem(message.tags)) ||
    (Array.isArray(message.content) &&
      message.content.some(
        (part) =>
          part.type === 'text' &&
          typeof (part as { text?: unknown }).text === 'string' &&
          (part as { text: string }).text.includes('<system>'),
      ))
  const extractCloneDir = (messages: Message[] | undefined) =>
    messages
      ?.flatMap((message) =>
        Array.isArray(message.content)
          ? message.content.flatMap((part) =>
              part.type === 'text' && typeof part.text === 'string'
                ? [part.text]
                : [],
            )
          : [],
      )
      .map(
        (text) =>
          text.match(/The repository has been cloned to `([^`]+)`\./)?.[1],
      )
      .filter((path): path is string => typeof path === 'string')
      .at(-1)
  const systemTrustedMessages = params.messageHistory?.filter(
    (m) =>
      (m as Message & { tags?: string[] }).role === 'tool' ||
      isSystemTagged(m as Message & { tags?: string[] }),
  ) as Message[] | undefined
  const trustedCloneDir =
    extractCloneDir(systemTrustedMessages) ??
    extractCloneDir(
      params.messageHistory?.filter((m) => (m as Message).role === 'user') as
        | Message[]
        | undefined,
    )
  const retainClone = params.spawnParams?.retainClone === true
  if (retainClone) {
    const retainedValue = {
      ...value,
      ...(trustedCloneDir ? { cloneDir: trustedCloneDir } : {}),
      cloneRetained: true,
    }
    return wrapper?.type === 'structuredOutput'
      ? { ...wrapper, value: retainedValue }
      : retainedValue
  }

  const repoUrl = params.spawnParams?.repoUrl
  if (typeof repoUrl !== 'string' || !trustedCloneDir) {
    return params.output
  }
  // RF-1: validate repoUrl shape before deriving prefix to prevent crafted
  // encoded slashes or other URL tricks from influencing the tmp prefix.
  const GITHUB_REPO_URL_RE =
    /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?\/?$/
  if (!GITHUB_REPO_URL_RE.test(repoUrl)) {
    params.logger.warn(
      { cloneDir: trustedCloneDir, repoUrl },
      'Refusing Librarian clone cleanup for invalid repoUrl shape',
    )
    return params.output
  }
  const cloneDir = trustedCloneDir
  const repoName = repoUrl
    .replace(/\/+$/, '')
    .split('/')
    .pop()
    ?.replace(/\.git$/, '')
  const expectedPrefix = repoName ? `/tmp/librarian-${repoName}-` : ''
  const suffix = expectedPrefix ? cloneDir.slice(expectedPrefix.length) : ''
  if (
    !expectedPrefix ||
    !cloneDir.startsWith(expectedPrefix) ||
    !/^\d+$/.test(suffix)
  ) {
    params.logger.warn(
      { cloneDir, repoUrl },
      'Refusing Librarian clone cleanup for an unowned path',
    )
    return params.output
  }

  try {
    await rm(cloneDir, { recursive: true, force: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      // Transient filesystem race: the clone was already removed (e.g. by a
      // concurrent finalize); the ownership goal holds, so the receipt may
      // still report the clone as cleaned up.
      params.logger.debug(
        { cloneDir, code },
        'Librarian clone already removed during cleanup — treating as cleaned',
      )
    } else {
      // reliability-reviewer: librarian-cleanup-reports-cleaned-on-failed-rm —
      // a non-transient rm failure must NOT be reported as cleaned up, or the
      // receipt misreports ownership state while the clone silently leaks on
      // disk. Keep the trusted cloneDir, mark the clone as retained, and
      // surface an explicit cleanup-failure marker for the parent.
      params.logger.warn(
        { cloneDir, code, error: String(error) },
        'Librarian clone cleanup failed — reporting the clone as retained',
      )
      const retainedValue = {
        ...value,
        cloneDir,
        cloneRetained: true,
        cloneCleanupFailed: true,
      }
      return wrapper?.type === 'structuredOutput'
        ? { ...wrapper, value: retainedValue }
        : retainedValue
    }
  }
  const cleanedValue = { ...value, cloneDir: '', cloneRetained: false }
  return wrapper?.type === 'structuredOutput'
    ? { ...wrapper, value: cleanedValue }
    : cleanedValue
}

function inferAgentRole(agentType: string, handoff?: AgentHandoff): AgentRole {
  // Free-form handoffs may arrive loosely typed (cast through `any` at spawn
  // boundaries); only trust handoff.role when it is a valid agentRoleSchema
  // value, otherwise fall through to the agentType inference below instead of
  // emitting a role that fails the strict receipt parse.
  if (
    handoff &&
    agentRoleSchema.safeParse((handoff as { role?: unknown }).role).success
  ) {
    return handoff.role
  }
  if (agentType === 'repair-editor') return 'repair-editor'
  if (agentType.includes('editor')) return 'editor'
  if (agentType === 'test-writer') return 'test-writer'
  if (agentType === 'doc-writer') return 'doc-writer'
  if (agentType === 'dependency-manager') return 'dependency-manager'
  if (agentType === 'debugger') return 'debugger'
  if (agentType === 'security-reviewer') return 'security-reviewer'
  if (agentType.includes('reviewer')) return 'reviewer'
  if (agentType === 'git-committer') return 'committer'
  if (agentType === 'thinker') return 'thinker'
  if (agentType === 'synthesizer') return 'synthesizer'
  if (
    agentType.includes('picker') ||
    agentType.includes('searcher') ||
    agentType.includes('explorer')
  ) {
    return 'explorer'
  }
  return 'specialist'
}

function extractReceiptStringArray(output: unknown, key: string): string[] {
  const found: string[] = []
  const visit = (value: unknown, depth = 0): void => {
    if (!value || depth > 8) return
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    if (typeof value !== 'object') return
    const record = value as Record<string, unknown>
    const candidate = record[key]
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        if (typeof item === 'string' && item.trim()) found.push(item.trim())
        else if (item && typeof item === 'object') {
          const nested = item as Record<string, unknown>
          const text = nested.path ?? nested.id ?? nested.text
          if (typeof text === 'string' && text.trim()) found.push(text.trim())
        }
      }
    }
    for (const nested of Object.values(record)) visit(nested, depth + 1)
  }
  visit(output)
  return [...new Set(found)]
}

// ── Receipt / reconciliation ─────────────────────────────────────────────
// Candidate module: spawn-agent-receipt.ts
// Mutation attestation and parent reconciliation helpers.
// ───────────────────────────────────────────────────────────────────────────

function extractRuntimeMutationToolMessages(
  messageHistory: unknown,
): unknown[] {
  if (!Array.isArray(messageHistory)) return []
  return messageHistory.filter((message) => {
    if (!message || typeof message !== 'object') return false
    const record = message as Record<string, unknown>
    return record.role === 'tool' && record.toolName === 'edit_transaction'
  })
}

function extractMutationAttestations(value: unknown): Array<{
  path: string
  beforeHash?: string
  afterHash?: string
  mutationReceiptId?: string
  workspaceRevision?: number
  workspaceSnapshotId?: string
}> {
  const byPath = new Map<
    string,
    ReturnType<typeof extractMutationAttestations>[number]
  >()
  if (!Array.isArray(value)) return []

  const attest = (params: {
    path: string
    destinationPath?: string
    beforeHash: string | null
    afterHash: string | null
    receiptId: string
    workspaceRevision?: number
    workspaceSnapshotId?: string
  }): void => {
    const paths = [
      params.path,
      ...(params.destinationPath ? [params.destinationPath] : []),
    ]
    for (const path of paths) {
      byPath.set(path, {
        path,
        ...(params.beforeHash ? { beforeHash: params.beforeHash } : {}),
        ...(params.afterHash ? { afterHash: params.afterHash } : {}),
        mutationReceiptId: params.receiptId,
        ...(params.workspaceRevision !== undefined
          ? { workspaceRevision: params.workspaceRevision }
          : {}),
        ...(params.workspaceSnapshotId
          ? { workspaceSnapshotId: params.workspaceSnapshotId }
          : {}),
      })
    }
  }

  for (const message of value) {
    if (!message || typeof message !== 'object') continue
    const messageRecord = message as Record<string, unknown>
    const content = messageRecord.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      const partRecord = part as Record<string, unknown>
      if (partRecord.type !== 'json') continue

      const parsedResult = fileMutationResultV1Schema.safeParse(
        partRecord.value,
      )
      if (
        parsedResult.success &&
        parsedResult.data.authorityReceipt &&
        parsedResult.data.authorityReceipt.callId === messageRecord.toolCallId
      ) {
        for (const action of getConfirmedAppliedActionsV1(parsedResult.data)) {
          attest({
            path: action.path,
            destinationPath: action.destinationPath,
            beforeHash: action.beforeHash,
            afterHash: action.afterHash,
            receiptId: parsedResult.data.authorityReceipt.receiptId,
            workspaceRevision: parsedResult.data.workspaceRevision,
            workspaceSnapshotId: parsedResult.data.workspaceSnapshotId,
          })
        }
        continue
      }

      const parsedReceipt = commitReceiptV1Schema.safeParse(partRecord.value)
      if (
        !parsedReceipt.success ||
        typeof messageRecord.toolCallId !== 'string' ||
        parsedReceipt.data.callId !== messageRecord.toolCallId ||
        parsedReceipt.data.status !== 'committed'
      ) {
        continue
      }
      for (const action of parsedReceipt.data.actions) {
        if (action.status !== 'committed') continue
        attest({
          path: action.path,
          destinationPath: action.destinationPath,
          beforeHash: action.beforeHash,
          afterHash: action.afterHash,
          receiptId: parsedReceipt.data.receiptId,
          workspaceRevision: parsedReceipt.data.workspaceRevision,
          workspaceSnapshotId: parsedReceipt.data.workspaceSnapshotId,
        })
      }
    }
  }
  return [...byPath.values()]
}

/**
 * Runtime-recorded changed-file credit for children whose messageHistory never
 * reached the parent. `trackToolAttempt` appends durable ActionOutcomes to
 * agentState.actionOutcomes at tool-result time, and a committed mutation's
 * outcome carries effect.confirmedPaths plus effect.receiptIds derived from
 * the same schema-validated authority receipts the messageHistory
 * attestations use — so a cancelled (or context-evicted) editor that already
 * committed edits still attests them after the attestation-bearing
 * edit_transaction tool messages were lost in transit.
 *
 * Fail-closed preserved: only effect.status 'confirmed' or 'partial'
 * contributes — 'unobserved' (and any unknown value) yields nothing — and
 * this is runtime-recorded evidence, never model self-report (forged receipts
 * embedded in child OUTPUT never reach agentState.actionOutcomes). Returns
 * path -> that outcome's first receiptId (undefined when none was recorded);
 * the first outcome recording a path wins.
 */
function extractActionOutcomeConfirmedPaths(
  actionOutcomes: unknown,
): Map<string, string | undefined> {
  const confirmedPaths = new Map<string, string | undefined>()
  if (!Array.isArray(actionOutcomes)) return confirmedPaths
  for (const outcome of actionOutcomes) {
    if (!outcome || typeof outcome !== 'object') continue
    const record = outcome as Record<string, unknown>
    if (record.effect === null || typeof record.effect !== 'object') continue
    const effect = record.effect as Record<string, unknown>
    if (effect.status !== 'confirmed' && effect.status !== 'partial') continue
    if (!Array.isArray(effect.confirmedPaths)) continue
    const receiptId = Array.isArray(effect.receiptIds)
      ? (effect.receiptIds.find(
          (id): id is string => typeof id === 'string' && id.trim().length > 0,
        )?.trim() ?? undefined)
      : undefined
    for (const candidate of effect.confirmedPaths) {
      if (typeof candidate !== 'string') continue
      const path = candidate.trim()
      if (!path || confirmedPaths.has(path)) continue
      confirmedPaths.set(path, receiptId)
    }
  }
  return confirmedPaths
}

function findReceiptStatus(
  output: unknown,
): AgentReceipt['status'] | undefined {
  if (!output || typeof output !== 'object' || Array.isArray(output))
    return undefined
  const envelope = output as Record<string, unknown>
  // Only the final report owns the agent's status. Bootstrap inventories,
  // inspected-system findings and nested child results carry independent
  // statuses; recursively scanning those mislabels completed work as partial.
  const payload = envelope.type === 'structuredOutput' ? envelope.value : envelope
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    return undefined
  const status = (payload as Record<string, unknown>).status
  return status === 'completed' || status === 'partial' || status === 'blocked' ||
    status === 'failed' || status === 'cancelled' ? status : undefined
}

function containsToolCall(value: unknown, toolName: string): boolean {
  let found = false
  const visit = (item: unknown, depth = 0): void => {
    if (found || !item || depth > 12) return
    if (Array.isArray(item)) {
      for (const nested of item) visit(nested, depth + 1)
      return
    }
    if (typeof item !== 'object') return
    const record = item as Record<string, unknown>
    if (record.toolName === toolName) {
      found = true
      return
    }
    for (const nested of Object.values(record)) visit(nested, depth + 1)
  }
  visit(value)
  return found
}

function extractReceiptEvidence(params: {
  output: unknown
  agentType: string
  workspaceRevision?: number
}): AgentReceipt['evidence'] {
  const evidence: AgentReceipt['evidence'] = []
  const kind = params.agentType.includes('reviewer')
    ? 'review'
    : params.agentType.includes('editor') || params.agentType.includes('writer')
      ? 'edit'
      : 'decision'
  const seen = new Set<string>()
  const add = (summary: string, source?: string, freshnessHash?: string) => {
    const normalized = summary.trim()
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    evidence.push({
      id: `evidence-${generateCompactId()}`,
      kind,
      summary: normalized.slice(0, 2_000),
      source,
      freshnessHash,
      workspaceRevision: params.workspaceRevision,
    })
  }
  const visit = (value: unknown, depth = 0): void => {
    if (!value || depth > 8) return
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    if (typeof value !== 'object') return
    const record = value as Record<string, unknown>
    if (Array.isArray(record.evidence)) {
      for (const item of record.evidence) {
        if (typeof item === 'string') add(item)
        else if (item && typeof item === 'object') {
          const entry = item as Record<string, unknown>
          const summary = entry.summary ?? entry.text ?? entry.reason
          if (typeof summary === 'string') {
            add(
              summary,
              typeof entry.source === 'string' ? entry.source : undefined,
              typeof entry.freshnessHash === 'string'
                ? entry.freshnessHash
                : undefined,
            )
          }
        }
      }
    }
    for (const nested of Object.values(record)) visit(nested, depth + 1)
  }
  visit(params.output)
  for (const file of extractReceiptStringArray(
    params.output,
    'reviewedFiles',
  )) {
    add(`Reviewed ${file}`, file)
  }
  return evidence.slice(-128)
}

/**
 * Observational context telemetry for the parent: how much of its window the
 * finished child actually used. Built only from fields the child state already
 * carries (`contextTokenCount` / `contextWindowTokens`) — there is no
 * compaction counter on AgentState, so `compactionCount` is never invented.
 * Omitted entirely when the token count is not a finite non-negative number,
 * and `percentOfWindow` is clamped to 100 so a child that overran its declared
 * window still yields a receipt that validates.
 */
function buildReceiptContextUsage(
  agentState?: AgentState,
): AgentReceipt['contextUsage'] {
  const rawTokens = agentState?.contextTokenCount
  if (
    typeof rawTokens !== 'number' ||
    !Number.isFinite(rawTokens) ||
    rawTokens < 0
  ) {
    return undefined
  }
  const tokens = Math.round(rawTokens)
  const rawWindow = agentState?.contextWindowTokens
  const windowTokens =
    typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0
      ? Math.round(rawWindow)
      : undefined
  return {
    tokens,
    ...(windowTokens === undefined
      ? {}
      : {
          windowTokens,
          percentOfWindow: Math.min(
            100,
            Math.round((tokens / windowTokens) * 100),
          ),
        }),
  }
}

/**
 * Models/runtimes can emit explicitly-undefined keys inside structured output;
 * agentReceiptSchema.parse rejects them, killing the inline spawn before its
 * terminal receipt. JSON.stringify drops undefined keys identically, so
 * stripping them here keeps the receipt build total without changing any
 * serialized shape.
 */
function stripUndefinedValuedKeys(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value))
    return value.map((item) => stripUndefinedValuedKeys(item, depth + 1))
  const out: Record<string, unknown> = Object.create(null)
  for (const [key, nested] of Object.entries(
    value as Record<string, unknown>,
  )) {
    if (nested === undefined) continue
    out[key] = stripUndefinedValuedKeys(nested, depth + 1)
  }
  const write = artifactOutputWrites.get(value)
  if (write) trackArtifactOutput(out, write)
  return out
}

/**
 * Conservative "did this general agent produce a usable final answer?" signal
 * for the relaxed completion contract (buildRuntimeAgentReceiptOrThrow). True
 * when params.output carries real non-empty answer text — a non-empty string,
 * or a non-empty summary/answer/text/message/report field (including inside a
 * structuredOutput wrapper or a text-only lastMessage) — or the most recent
 * assistant message in the history has non-empty text. The empty placeholder
 * normalizeSpawnedAgentOutput emits (`{ summary: '', partial: true }`) and the
 * answerless / step-capped harvest placeholder never qualify: an explicit
 * `partial` marker is rejected and blank fields do not count, so an answerless
 * run stays a retryable missing-completion miss.
 */
const FINAL_ANSWER_TEXT_FIELDS = [
  'summary',
  'answer',
  'text',
  'message',
  'report',
] as const

function recordHasNonEmptyAnswerText(record: Record<string, unknown>): boolean {
  // Never credit an explicit partial placeholder as a real final answer.
  if (record.partial === true) return false
  return FINAL_ANSWER_TEXT_FIELDS.some(
    (field) =>
      typeof record[field] === 'string' &&
      (record[field] as string).trim().length > 0,
  )
}

function lastMessageValueHasNonEmptyAssistantText(value: unknown): boolean {
  if (!Array.isArray(value)) return false
  return value.some((message) => {
    if (!message || typeof message !== 'object') return false
    const entry = message as Record<string, unknown>
    if (entry.role !== 'assistant') return false
    const content = entry.content
    if (typeof content === 'string') return content.trim().length > 0
    if (!Array.isArray(content)) return false
    return content.some(
      (part) =>
        !!part &&
        typeof part === 'object' &&
        (part as Record<string, unknown>).type === 'text' &&
        typeof (part as Record<string, unknown>).text === 'string' &&
        ((part as Record<string, unknown>).text as string).trim().length > 0,
    )
  })
}

function hasNonEmptyFinalAnswerText(
  output: unknown,
  messageHistory: unknown,
): boolean {
  if (typeof output === 'string') return output.trim().length > 0
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const record = output as Record<string, unknown>
    if (
      record.type === 'structuredOutput' &&
      record.value &&
      typeof record.value === 'object' &&
      !Array.isArray(record.value) &&
      recordHasNonEmptyAnswerText(record.value as Record<string, unknown>)
    ) {
      return true
    }
    if (
      record.type === 'lastMessage' &&
      lastMessageValueHasNonEmptyAssistantText(record.value)
    ) {
      return true
    }
    if (recordHasNonEmptyAnswerText(record)) return true
  }
  // Fallback: the most recent assistant message's text in the history.
  if (Array.isArray(messageHistory)) {
    for (let i = messageHistory.length - 1; i >= 0; i -= 1) {
      const message = messageHistory[i]
      if (!message || typeof message !== 'object') continue
      if ((message as Record<string, unknown>).role !== 'assistant') continue
      return lastMessageValueHasNonEmptyAssistantText([message])
    }
  }
  return false
}

function buildRuntimeAgentReceiptOrThrow(params: {
  agentType: string
  agentId: string
  handoff?: AgentHandoff
  spawnParams?: Record<string, unknown>
  output: unknown
  agentState?: AgentState
  status?: AgentReceipt['status']
  error?: unknown
}): AgentReceipt {
  const receiptSources = [params.output, params.agentState?.messageHistory]
  const runOutcome = params.agentState?.runOutcome
  const nonCompletedRun =
    runOutcome !== undefined && runOutcome.termination !== 'completed'
  const isGeneralAgent =
    normalizeAgentIdForLookup(params.agentType) === 'general-agent'
  const sessionSlug = params.spawnParams?.sessionSlug
  const shardId = params.spawnParams?.shardId
  const snapshotId = params.spawnParams?.snapshotId
  const trimmedSnapshotId =
    typeof snapshotId === 'string' && snapshotId.trim() ? snapshotId.trim() : ''
  const auditRequested =
    isGeneralAgent &&
    typeof sessionSlug === 'string' &&
    sessionSlug.trim().length > 0 &&
    typeof shardId === 'string' &&
    shardId.trim().length > 0 &&
    trimmedSnapshotId.length > 0
  // Relaxed general-agent completion contract: an explicit task_completed
  // call is no longer required when the agent produced a usable final answer.
  // A harvest that recovered REAL answer text, OR non-empty final answer text
  // in the output / last assistant message, credits completion. Only a
  // genuinely answerless / step-capped run — which marks its harvested output
  // with noHarvestedAnswer (a placeholder summary) and carries no recoverable
  // answer text — stays a retryable missing-completion partial the parent can
  // re-spawn. The audit-shard requirement below is unaffected: audit shards
  // still MUST emit a write_audit_findings structuralReceipt.
  const harvestedOutput = params.agentState?.output
  // An answerless / step-capped harvest marks itself with noHarvestedAnswer:
  // its placeholder summary is diagnostic text, not a real final answer, so
  // neither the harvest flag nor the answer-text path may credit completion.
  const answerlessHarvest =
    harvestedOutput !== undefined && harvestedOutput.noHarvestedAnswer === true
  const hasHarvestedFallback =
    harvestedOutput !== undefined &&
    harvestedOutput.harvestedFromFallback === true &&
    !answerlessHarvest
  const hasRecoverableFinalAnswer =
    !answerlessHarvest &&
    hasNonEmptyFinalAnswerText(params.output, params.agentState?.messageHistory)
  const hasExplicitCompletionOrHarvest =
    containsToolCall(receiptSources, 'task_completed') ||
    hasHarvestedFallback ||
    hasRecoverableFinalAnswer
  const missingExplicitCompletion =
    isGeneralAgent && !hasExplicitCompletionOrHarvest
  const missingAuditReceipt =
    auditRequested &&
    !hasScopedAuditToolReceipt(params.agentState?.messageHistory, {
      sessionSlug: sessionSlug.trim(), shardId: shardId.trim(), snapshotId: trimmedSnapshotId,
    }, params.agentState)
  const completionContractFailed =
    missingExplicitCompletion || missingAuditReceipt
  const runtimeMutationToolMessages = extractRuntimeMutationToolMessages(
    params.agentState?.messageHistory,
  )
  const mutationAttestations = extractMutationAttestations(
    runtimeMutationToolMessages,
  )
  const claimedChangedFiles = extractReceiptStringArray(
    params.output,
    'changedFiles',
  )
  // Cancelled-child rescue: trackToolAttempt records durable ActionOutcomes on
  // agentState.actionOutcomes at tool-result time — BEFORE cancellation can
  // lose the attestation-bearing edit_transaction tool messages. Merge those
  // runtime-recorded confirmed/partial effect paths into the attestation-backed
  // set ahead of the overclaim computation so an editor that genuinely
  // committed edits, then settled cancelled with its claimed changedFiles in
  // the harvested output, is not misreported as an overclaim. messageHistory
  // attestations still win per path in `changedFiles` below and remain the
  // only authority for hasMutationProgress / latestMutation /
  // mutationsComplete. Children with no actionOutcomes are unaffected.
  const actionOutcomeConfirmedPaths = extractActionOutcomeConfirmedPaths(
    params.agentState?.actionOutcomes,
  )
  const actualChangedPaths = new Set([
    ...mutationAttestations.map((entry) => entry.path),
    ...actionOutcomeConfirmedPaths.keys(),
  ])
  const overclaimedPaths = claimedChangedFiles.filter(
    (path) => !actualChangedPaths.has(path),
  )
  const errors = [
    ...(nonCompletedRun && runOutcome.cause
      ? [
          {
            code: runOutcome.cause.code,
            message: runOutcome.cause.message,
            retryable: false,
          },
        ]
      : []),
    ...(params.error
      ? [
          {
            message:
              params.error instanceof Error
                ? params.error.message
                : String(params.error),
            retryable: false,
          },
        ]
      : []),
    ...(overclaimedPaths.length > 0
      ? [
          {
            message: `Child output claimed changed files without mutation receipts: ${overclaimedPaths.join(', ')}.`,
            retryable: false,
          },
        ]
      : []),
    ...(overclaimedPaths.length > 0 &&
    mutationAttestations.length === 0 &&
    runtimeMutationToolMessages.length > 0
      ? [
          {
            message: `${runtimeMutationToolMessages.length} edit_transaction tool result${runtimeMutationToolMessages.length === 1 ? '' : 's'} ${runtimeMutationToolMessages.length === 1 ? 'was' : 'were'} present but none yielded a parseable mutation receipt (evicted/truncated or callId-correlation mismatch); unbacked claimed paths: ${overclaimedPaths.join(', ')}.`,
            retryable: false,
          },
        ]
      : []),
    ...(missingExplicitCompletion
      ? [
          {
            message:
              'General agent ended without calling task_completed after producing its requested final answer.',
            retryable: true,
          },
        ]
      : []),
    ...(missingAuditReceipt
      ? [
          {
            message:
              'General audit agent ended without a successful write_audit_findings structuralReceipt bound to the requested snapshot.',
            retryable: true,
          },
        ]
      : []),
  ]
  const historyAttestedChangedFiles = mutationAttestations.map(
    ({ path, beforeHash, afterHash, mutationReceiptId }) => ({
      path,
      ...(beforeHash ? { beforeHash } : {}),
      ...(afterHash ? { afterHash } : {}),
      ...(mutationReceiptId ? { mutationReceiptId } : {}),
    }),
  )
  // Append lean entries for outcome-backed paths with no messageHistory
  // attestation: beforeHash/afterHash exist only on those attestations, so an
  // outcome-backed entry carries just the path plus the outcome's first
  // receiptId. No path is emitted twice (messageHistory wins per path).
  const historyAttestedPaths = new Set(
    historyAttestedChangedFiles.map((entry) => entry.path),
  )
  const changedFiles = [
    ...historyAttestedChangedFiles,
    ...[...actionOutcomeConfirmedPaths.entries()]
      .filter(([path]) => !historyAttestedPaths.has(path))
      .map(([path, mutationReceiptId]) => ({
        path,
        ...(mutationReceiptId ? { mutationReceiptId } : {}),
      })),
  ]
  const latestMutation = mutationAttestations
    .filter((entry) => entry.workspaceRevision !== undefined)
    .sort(
      (left, right) =>
        (right.workspaceRevision ?? -1) - (left.workspaceRevision ?? -1),
    )[0]
  const inferredRole = inferAgentRole(params.agentType, params.handoff)
  const shippedRole = shippedWriterRole(params.agentType)
  const deliverableWriter =
    inferredRole === 'test-writer' || inferredRole === 'doc-writer' ||
    shippedRole === 'test-writer' || shippedRole === 'doc-writer'
  const mutationAgent = [
    'editor',
    'repair-editor',
    'test-writer',
    'doc-writer',
    'dependency-manager',
  ].includes(inferredRole)
  const claimedFindingIds = extractReceiptStringArray(
    params.output,
    'findingsAddressed',
  )
  // Partial-overclaim credit: one unbacked changed-file claim must not wipe
  // the credit of OTHER findings whose files ARE receipt-backed. A claimed
  // finding id is credited iff the handoff finding exists AND its files
  // intersect the receipt-backed path set (fail closed per finding).
  // Handoff-less spawns keep passing claimedFindingIds through unchanged.
  const attestedFindingIds = params.handoff
    ? claimedFindingIds.filter((id) => {
        const finding = params.handoff?.findings?.find((item) => item.id === id)
        return !!finding?.files.some((path) => actualChangedPaths.has(path))
      })
    : claimedFindingIds
  // Mutation custody and requested deliverable completion are separate. An
  // editor's retained work still feeds review; auxiliary writers cannot turn
  // a partial/blocked or missing report into a completed deliverable.
  const hasMutationProgress = mutationAttestations.length > 0
  const foundOutputStatus = findReceiptStatus(params.output)
  const partialRepair = inferredRole === 'repair-editor' &&
    (foundOutputStatus === 'partial' || foundOutputStatus === 'blocked') &&
    extractReceiptStringArray(params.output, 'findingOutcomes').length > 0
  const mutationsComplete =
    !deliverableWriter &&
    !partialRepair &&
    mutationAgent &&
    hasMutationProgress &&
    errors.length === 0 &&
    !nonCompletedRun
  // D19/PR-T1: derive the typed handoff outcome from runtime evidence.
  // crashed/missing_output/schema_invalid read the RAW params.output (and the
  // set_output rejection recorded on agent state); truncated reads the
  // NORMALIZED output. One normalization pass total, reused below as the
  // receipt's `normalizedOutput`. Precedence when multiple apply:
  // crashed > missing_output > schema_invalid > truncated > ok.
  const rawOutputRecord =
    params.output &&
    typeof params.output === 'object' &&
    !Array.isArray(params.output)
      ? (params.output as Record<string, unknown>)
      : undefined
  const crashEnvelopeMessage =
    rawOutputRecord &&
    rawOutputRecord.type === 'error' &&
    typeof rawOutputRecord.message === 'string' &&
    rawOutputRecord.message.startsWith('Subagent ') &&
    rawOutputRecord.message.includes(' crashed: ')
      ? rawOutputRecord.message
      : undefined
  const rawOutputMissing =
    params.output === undefined ||
    params.output === null ||
    (typeof params.output === 'string' && !params.output.trim())
  const lastSetOutputError = params.agentState?.lastSetOutputError
  const lastSetOutputErrorText =
    typeof lastSetOutputError === 'string' && lastSetOutputError.trim()
      ? lastSetOutputError.trim()
      : undefined
  const normalizedOutput = normalizeSpawnedAgentOutput(
    params.output,
    params.agentType,
    // Scope this receipt's oversize-artifact write to the settled child, so the
    // settle-boundary join covers exactly this child's artifact.
    params.agentId,
  )
  const normalizedOutputRecord =
    normalizedOutput &&
    typeof normalizedOutput === 'object' &&
    !Array.isArray(normalizedOutput)
      ? (normalizedOutput as Record<string, unknown>)
      : undefined
  const normalizedTruncationRecord =
    normalizedOutputRecord?.truncation &&
    typeof normalizedOutputRecord.truncation === 'object'
      ? (normalizedOutputRecord.truncation as Record<string, unknown>)
      : undefined
  const normalizedOutputTruncated =
    normalizedOutputRecord?.truncated === true ||
    (typeof normalizedTruncationRecord?.omittedItems === 'number' &&
      normalizedTruncationRecord.omittedItems > 0) ||
    (typeof normalizedTruncationRecord?.omittedChars === 'number' &&
      normalizedTruncationRecord.omittedChars > 0)
  // PR-T1 supervised-outcome threading: honor the explicit structured
  // `supervisedOutcome` stamped on the supervised error envelope so
  // missing_output / schema_invalid / truncated settles keep their PR-T1
  // classification (retryable) instead of collapsing into 'crashed'.
  // params.error still wins: a genuine crash is never downgraded by the
  // transport-level classification, and an unknown field value fails closed
  // to the legacy message-shape derivation below.
  const supervisedOutcomeRaw =
    rawOutputRecord?.type === 'error' && !params.error
      ? rawOutputRecord.supervisedOutcome
      : undefined
  const supervisedOutcome =
    supervisedOutcomeRaw === 'missing_output' ||
    supervisedOutcomeRaw === 'schema_invalid' ||
    supervisedOutcomeRaw === 'truncated'
      ? supervisedOutcomeRaw
      : undefined
  // Empty-output guard (receipt regression): a child that never called
  // set_output and produced no harvested answer must never settle as
  // 'completed' with null output. The empty placeholder
  // normalizeSpawnedAgentOutput emits — and a blank lastMessage wrapper —
  // used to read as outcome 'ok' here, so the final status fallback resolved
  // 'completed' and the parent saw completed-with-null instead of a
  // retryable failure.
  const endedWithoutSetOutputOrHarvest =
    harvestedOutput === undefined || harvestedOutput.noHarvestedAnswer === true
  // A recoverable final answer in the history (the relaxed early-exit
  // contract) is real output: the empty-output guard below must not classify
  // such a run as missing_output. The answerless-harvest case is excluded
  // upstream by hasNonEmptyFinalAnswerText's noHarvestedAnswer handling.
  const hasRecoverableOutputAnswer = hasNonEmptyFinalAnswerText(
    params.output,
    params.agentState?.messageHistory,
  )
  const normalizedOutputIsEmptyPlaceholder =
    normalizedOutputRecord?.partial === true &&
    normalizedOutputRecord.summary === ''
  const blankLastMessageOutput =
    rawOutputRecord?.type === 'lastMessage' &&
    Array.isArray(rawOutputRecord.value) &&
    (rawOutputRecord.value as unknown[]).every((message) => {
      if (!message || typeof message !== 'object') return false
      const content = (message as Record<string, unknown>).content
      return (
        Array.isArray(content) &&
        content.every((part) => {
          if (!part || typeof part !== 'object') return false
          const text = (part as Record<string, unknown>).text
          return (
            (part as Record<string, unknown>).type === 'text' &&
            (typeof text !== 'string' || text.trim().length === 0)
          )
        })
      )
    })
  const missingOutputEvidence =
    (rawOutputMissing && !hasRecoverableOutputAnswer) ||
    (endedWithoutSetOutputOrHarvest &&
      !hasRecoverableOutputAnswer &&
      (normalizedOutputIsEmptyPlaceholder || blankLastMessageOutput))
  // Reviewer-family verdict guard: a reviewer child whose structured payload
  // is degenerate — an object with no verdict field (e.g. just echoed params
  // plus a snapshotFingerprint) — used to settle as outcome 'ok' and hand the
  // parent garbage. Classify it as retryable schema_invalid instead. The
  // guard keys on the structuredOutput payload when present (reviewer
  // receipts arrive wrapped), falling back to the normalized record itself;
  // family === 'advisory' specialists (no verdict) stay outcome 'ok', and
  // non-reviewer agents are untouched (their agentType strings do not contain
  // 'reviewer').
  const reviewerOutputRecord =
    normalizedOutputRecord &&
    normalizedOutputRecord.type === 'structuredOutput' &&
    normalizedOutputRecord.value &&
    typeof normalizedOutputRecord.value === 'object' &&
    !Array.isArray(normalizedOutputRecord.value)
      ? (normalizedOutputRecord.value as Record<string, unknown>)
      : normalizedOutputRecord
  // The advisory exclusion runs FIRST so the OR-chain below narrows `family`
  // to 'reviewer' | undefined for TypeScript (comparing that narrowed type
  // against 'advisory' afterwards is flagged as TS2367); the semantics are
  // identical: an advisory-family payload is never reviewer-family output.
  const isReviewerFamilyOutput =
    reviewerOutputRecord?.family !== 'advisory' &&
    (reviewerOutputRecord?.family === 'reviewer' ||
      (reviewerOutputRecord?.family === undefined &&
        typeof params.agentType === 'string' &&
        params.agentType.toLowerCase().includes('reviewer')))
  const reviewerMissingVerdict =
    isReviewerFamilyOutput === true &&
    typeof reviewerOutputRecord?.verdict !== 'string'
  // A rejected tool call never installed a receipt. Prefer the concrete
  // rejection over a missing-verdict symptom from the null/placeholder output.
  const schemaInvalidDetail = lastSetOutputErrorText ?? (reviewerMissingVerdict
    ? `${params.agentType} returned a reviewer-family receipt without a verdict field; the review cannot be accepted.`
    : crashEnvelopeMessage ?? 'set_output failed schema validation')
  const outcome:
    | 'ok'
    | 'missing_output'
    | 'schema_invalid'
    | 'truncated'
    | 'crashed' =
    runOutcome?.termination === 'failed' || params.error
      ? 'crashed'
      : (supervisedOutcome ??
        (crashEnvelopeMessage
          ? 'crashed'
          : missingOutputEvidence
            ? 'missing_output'
            : lastSetOutputErrorText || reviewerMissingVerdict
              ? 'schema_invalid'
              : normalizedOutputTruncated
                ? 'truncated'
                : 'ok'))
  // D24 fail-closed: a runtime-derived non-ok outcome must never yield a
  // completed receipt unless runtime-attested mutations are the completion
  // authority (RF-2). `truncated` stays visible via the outcome field without
  // downgrading — reviewer receipts legitimately complete while truncated in
  // transit, and the attestation-core rescue already preserves their verdict.
  const envelopeUnderminesCompletion =
    outcome !== 'ok' &&
    outcome !== 'truncated' &&
    !mutationsComplete &&
    params.status === undefined
  const writerPayload = rawOutputRecord?.type === 'structuredOutput' &&
    rawOutputRecord.value && typeof rawOutputRecord.value === 'object' &&
    !Array.isArray(rawOutputRecord.value)
    ? rawOutputRecord.value as Record<string, unknown>
    : undefined
  const writerStatus = writerPayload?.status
  const settledWriterStatus =
    writerStatus === 'partial' || writerStatus === 'blocked' ||
    writerStatus === 'failed' || writerStatus === 'cancelled'
      ? writerStatus
      : writerStatus === 'completed' && outcome === 'ok' &&
          !(Array.isArray(writerPayload?.unresolved) && writerPayload.unresolved.length > 0) &&
          (params.status === undefined || params.status === 'completed')
        ? 'completed'
        : changedFiles.length > 0 ? 'partial' : 'blocked'
  const resolvedStatus = nonCompletedRun
    ? runOutcome.termination === 'cancelled'
      ? 'cancelled'
      : runOutcome.termination === 'paused' && params.agentType === 'git-committer' && runOutcome.cause?.code.startsWith('commit_')
        ? 'blocked'
      : isPartialExhaustion(runOutcome.termination) ? 'partial' : 'failed'
    : completionContractFailed
      ? 'partial'
      : errors.length > 0
        ? 'failed'
        : deliverableWriter
          ? settledWriterStatus
          : mutationsComplete
            ? 'completed'
            : envelopeUnderminesCompletion
              ? 'partial'
              : ((partialRepair ? foundOutputStatus : params.status) ??
                foundOutputStatus ??
                (mutationAgent ? 'blocked' : 'completed'))
  if (envelopeUnderminesCompletion) {
    if (outcome === 'crashed') {
      // Dedupe: params.error already contributed an equivalent crash error
      // entry above; only the degrade-envelope crash needs its own diagnostic.
      if (!params.error && runOutcome?.termination !== 'failed') {
        errors.push({
          message: `${params.agentType} receipt outcome 'crashed': ${crashEnvelopeMessage}`,
          retryable: false,
        })
      }
    } else if (outcome === 'missing_output') {
      errors.push({
        message: `${params.agentType} receipt outcome 'missing_output': ${params.agentType} ended without calling set_output`,
        retryable: true,
      })
    } else if (outcome === 'schema_invalid') {
      errors.push({
        message: `${params.agentType} receipt outcome 'schema_invalid': ${schemaInvalidDetail}`,
        retryable: true,
      })
    }
  }
  // mutationsComplete requires errors.length === 0, so a mutationAgent blocked due to
  // missing permission (which surfaces as a receipt error) cannot be coerced to completed
  // here; this only reconciles stale blocked/null child output when runtime-attested mutations exist.
  const reconciledOutput = mutationsComplete
    ? normalizedOutput &&
      typeof normalizedOutput === 'object' &&
      !Array.isArray(normalizedOutput) &&
      normalizedOutput.type === 'structuredOutput' &&
      normalizedOutput.value &&
      typeof normalizedOutput.value === 'object' &&
      !Array.isArray(normalizedOutput.value)
      ? {
          ...normalizedOutput,
          value: {
            ...normalizedOutput.value,
            status: 'completed',
            changedFiles: changedFiles.map((file) => file.path),
          },
        }
      : {
          type: 'structuredOutput',
          value: {
            status: 'completed',
            changedFiles: changedFiles.map((file) => file.path),
          },
        }
    : normalizedOutput
  const contextUsage = buildReceiptContextUsage(params.agentState)
  const reviewCore = extractReviewerAttestationCore(reconciledOutput)
  // Attach the compact reviewer attestation core as the receipt's `review`
  // field so the gate's walker can attest even when the bulky structured
  // result payload was truncated in transit. Built explicitly (no spread) so
  // extractReviewerAttestationCore's extra keys (schemaVersion, findings)
  // never reach the strict review schema, and the verdict is filtered to the
  // three schema-allowed values so a junk verdict is omitted instead of
  // failing the parse. Omitted entirely when the child produced no review.
  const reviewVerdict = reviewCore?.verdict
  const reviewCoreRecord =
    reviewVerdict === 'LOOKS_GOOD' ||
    reviewVerdict === 'NON_BLOCKING' ||
    reviewVerdict === 'BLOCKING'
      ? {
          verdict: reviewVerdict,
          ...(typeof reviewCore?.snapshotFingerprint === 'string'
            ? { snapshotFingerprint: reviewCore.snapshotFingerprint }
            : {}),
          ...(Array.isArray(reviewCore?.reviewedFiles)
            ? {
                reviewedFiles: reviewCore.reviewedFiles.filter(
                  (file): file is string => typeof file === 'string',
                ),
              }
            : {}),
          ...(reviewCore?.coverage === 'covered' ||
          reviewCore?.coverage === 'missing' ||
          reviewCore?.coverage === 'n/a'
            ? { coverage: reviewCore.coverage }
            : {}),
        }
      : undefined
  bindArtifactOutputCopies(normalizedOutput, reconciledOutput)
  const cleanOutput = stripUndefinedValuedKeys(reconciledOutput)
  // Zod accepts explicitly undefined optional fields, but the native JSON
  // boundary does not. Normalize the entire envelope, not just child output.
  const receipt = agentReceiptSchema.parse(stripUndefinedValuedKeys({
    schemaVersion: 1,
    supervision: params.agentState ? supervisionByState.get(params.agentState) : undefined,
    receiptId: generateCompactId(),
    taskId: params.handoff?.taskId ?? `spawn-${params.agentId}`,
    role: inferredRole,
    agentId: params.agentId,
    status: resolvedStatus,
    outcome,
    ...(runOutcome ? { runOutcome } : {}),
    taskAcceptance: params.agentState?.taskAcceptance ?? { status: 'unknown' },
    actionOutcomes: params.agentState?.actionOutcomes ?? [],
    workspaceRevision:
      latestMutation?.workspaceRevision ??
      params.agentState?.workspaceState?.revision ??
      params.handoff?.workspaceRevision,
    workspaceSnapshotId:
      latestMutation?.workspaceSnapshotId ??
      params.agentState?.workspaceState?.snapshotId ??
      params.handoff?.workspaceSnapshotId,
    changedFiles,
    requirementsAddressed: extractReceiptStringArray(
      params.output,
      'requirementsAddressed',
    ),
    acceptanceCriteriaAddressed: extractReceiptStringArray(
      params.output,
      'acceptanceCriteriaAddressed',
    ),
    findingsAddressed: attestedFindingIds,
    evidence: extractReceiptEvidence({
      output: params.output,
      agentType: params.agentType,
      workspaceRevision:
        params.agentState?.workspaceState?.revision ??
        params.handoff?.workspaceRevision,
    }),
    assumptions: extractReceiptStringArray(params.output, 'assumptions'),
    unresolved: extractReceiptStringArray(params.output, 'unresolved'),
    requestedValidation: extractReceiptStringArray(
      params.output,
      'requestedValidation',
    ),
    artifacts: extractReceiptStringArray(receiptSources, 'artifacts'),
    errors,
    output: cleanOutput as any,
    ...(reviewCoreRecord ? { review: reviewCoreRecord } : {}),
    ...(contextUsage ? { contextUsage } : {}),
  }))
  bindArtifactOutputCopies(cleanOutput, receipt.output)
  return receipt
}

/** Build and join this receipt's artifact writes before publishing it. */
export async function buildRuntimeAgentReceiptWithArtifacts(
  params: Parameters<typeof buildRuntimeAgentReceipt>[0],
): Promise<AgentReceipt> {
  const receipt = buildRuntimeAgentReceipt(params)
  await flushOversizeArtifactWrites(params.agentId)
  return receipt
}

/**
 * R2 total receipt build: the receipt build must NEVER throw. Previously a
 * strict `agentReceiptSchema.parse` failure or a deref into a malformed
 * handoff escaped the spawn handler and killed the entire agent run. Any
 * failure in the core build now falls back to a minimal, field-complete,
 * schema-valid failed receipt that preserves the original error message.
 */
export function buildRuntimeAgentReceipt(params: {
  agentType: string
  agentId: string
  handoff?: AgentHandoff
  spawnParams?: Record<string, unknown>
  output: unknown
  agentState?: AgentState
  status?: AgentReceipt['status']
  error?: unknown
}): AgentReceipt {
  try {
    return buildRuntimeAgentReceiptOrThrow(params)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const rawTaskId = params.handoff?.taskId ?? `spawn-${params.agentId}`
    const taskId =
      typeof rawTaskId === 'string' && rawTaskId.trim().length > 0
        ? rawTaskId
        : 'unknown-task'
    const agentId =
      typeof params.agentId === 'string' && params.agentId.trim().length > 0
        ? params.agentId
        : 'unknown-agent'
    return agentReceiptSchema.parse({
      schemaVersion: 1,
      receiptId: generateCompactId(),
      taskId,
      role: 'specialist',
      agentId,
      ...(params.agentState && supervisionByState.has(params.agentState)
        ? { supervision: supervisionByState.get(params.agentState) } : {}),
      status: 'failed',
      runOutcome: {
        termination: 'failed',
        cause: { code: 'receipt_build_failed', message: detail },
      },
      taskAcceptance: { status: 'unknown' },
      actionOutcomes: params.agentState?.actionOutcomes ?? [],
      changedFiles: [],
      requirementsAddressed: [],
      acceptanceCriteriaAddressed: [],
      findingsAddressed: [],
      evidence: [],
      assumptions: [],
      unresolved: [],
      requestedValidation: [],
      artifacts: [],
      errors: [
        {
          message: `Receipt build failed: ${detail}`,
          retryable: false,
        },
      ],
    })
  }
}

export function reconcileAgentReceiptIntoParent(params: {
  parentAgentState: AgentState
  receipt: AgentReceipt
  agentType: string
  objective?: string
  /**
   * Parent-side spawn id the ledger pairing keys on (the `spawn_started`
   * event's spawnId). Defaults to `receipt.agentId` — identical on the
   * in-process path, where the runtime builds the receipt from the child
   * state it created. A SUPERVISED spawn's receipt carries the child's own
   * self-declared agentId instead, so the caller must pass the parent-side
   * id explicitly or the `spawn_finished` event never pairs with its
   * `spawn_started` and the spawn dangles in the ledger.
   */
  spawnId?: string
}): void {
  params.parentAgentState.taskMemory = mergeAgentReceiptIntoTaskMemory({
    current: params.parentAgentState.taskMemory,
    receipt: params.receipt,
    objective: params.objective,
  })
  appendOrchestrationEvent({
    state: params.parentAgentState,
    event: {
      type: 'receipt_reconciled',
      runId: params.parentAgentState.runId ?? params.parentAgentState.agentId,
      receiptId: params.receipt.receiptId,
      taskId: params.receipt.taskId,
      agentType: params.agentType,
      status: params.receipt.status,
      workspaceRevision: params.parentAgentState.workspaceState?.revision,
      workspaceSnapshotId: params.parentAgentState.workspaceState?.snapshotId,
    },
  })
  appendOrchestrationEvent({
    state: params.parentAgentState,
    event: {
      type: 'spawn_finished',
      runId: params.parentAgentState.runId ?? params.parentAgentState.agentId,
      spawnId: params.spawnId ?? params.receipt.agentId,
      agentType: params.agentType,
      status: params.receipt.status,
      receiptId: params.receipt.receiptId,
      workspaceRevision: params.parentAgentState.workspaceState?.revision,
      workspaceSnapshotId: params.parentAgentState.workspaceState?.snapshotId,
    },
  })
}

/**
 * Folds a settled child's in-process playbook-gate evidence ledger into the
 * parent's, closing the basher-delegation blind spot: a child (e.g. basher)
 * that ran a gated command such as `npm run check:ci-local` records the
 * success on its OWN additive ledger, which otherwise dies with the child
 * state — so a parent-level rule ("CI ran before spawn") never sees work the
 * parent delegated. Called at every spawn settle, immediately before
 * reconcileAgentReceiptIntoParent.
 *
 * The ledger is read through the same additive `sessionEvidenceLog` cast
 * tool-executor.ts uses, reimplemented locally — importing it from
 * tool-executor would create a cycle (tool-executor imports this module).
 * Children keep their OWN ledger while they run; only this settle merge
 * crosses.
 *
 * SUPERVISED children close the same gap through the RECEIPT transport: the
 * subprocess serializes the LAST ≤50 entries of its own ledger into the
 * receipt's `sessionEvidence` (child-entry.ts buildSupervisedSuccessReceipt)
 * and mergeSupervisedEvidenceIntoParent folds them into the parent at the
 * supervised acceptance point — the same never-throw contract as here. This
 * state-ledger merge still no-ops for a supervised settle by construction
 * (`result.agentState` is the parent-built state carrying no ledger); both
 * routes land the child's evidence on the parent's ledger.
 *
 * Never throws: settle bookkeeping must never fail the spawn settle chain.
 * recordSessionEvidence enforces the SESSION_EVIDENCE_LOG_MAX_ENTRIES cap,
 * and entries are re-recorded as copies so later child-ledger mutation
 * cannot reach the parent's ledger.
 */
export function mergeChildEvidenceIntoParent(params: {
  parentAgentState: AgentState
  childAgentState: AgentState
}): void {
  try {
    const childLog = (
      params.childAgentState as AgentState & {
        sessionEvidenceLog?: SessionEvidenceLog
      }
    ).sessionEvidenceLog
    if (
      !childLog ||
      !Array.isArray(childLog.entries) ||
      childLog.entries.length === 0
    ) {
      return
    }
    const parentState = params.parentAgentState as AgentState & {
      sessionEvidenceLog?: SessionEvidenceLog
    }
    parentState.sessionEvidenceLog ??= createSessionEvidenceLog()
    const parentLog = parentState.sessionEvidenceLog
    for (const entry of childLog.entries) {
      recordSessionEvidence(parentLog, { ...entry })
    }
  } catch {
    // Never throws (contract): the evidence merge is best-effort settle
    // bookkeeping and must never fail the spawn settle chain.
  }
}

/**
 * Folds a SUPERVISED child's receipt-carried evidence snapshot into the
 * parent's ledger — the receipt-transport leg of the child-gating evidence
 * merge. A supervised child runs in a subprocess whose in-memory ledger
 * dies with it, so the child serializes the LAST ≤50 entries of its own
 * ledger into the receipt's `sessionEvidence` (child-entry.ts
 * buildSupervisedSuccessReceipt) and this fold lands them on the parent.
 * Wired at the supervised acceptance point inside runSupervisedSubagent —
 * immediately after the settled receipt validates, before the result rides
 * into every downstream settle path (spawn-agents background/foreground,
 * inline) — so all handlers inherit the folded evidence regardless of
 * settle site. Entries arrive schema-validated: the fold runs only for a
 * receipt that passed agentReceiptSchema.safeParse.
 *
 * The parent ledger is created lazily through the same additive
 * `sessionEvidenceLog` cast mergeChildEvidenceIntoParent uses. Never
 * throws: settle bookkeeping must never fail the spawn settle chain — the
 * same contract. recordSessionEvidence enforces the
 * SESSION_EVIDENCE_LOG_MAX_ENTRIES cap, and entries are re-recorded as
 * copies so later receipt mutation cannot reach the parent's ledger.
 */
export function mergeSupervisedEvidenceIntoParent(params: {
  parentAgentState: AgentState
  receipt: AgentReceipt
}): void {
  try {
    const sessionEvidence = params.receipt.sessionEvidence ?? []
    if (sessionEvidence.length === 0) return
    const parentState = params.parentAgentState as AgentState & {
      sessionEvidenceLog?: SessionEvidenceLog
    }
    parentState.sessionEvidenceLog ??= createSessionEvidenceLog()
    const parentLog = parentState.sessionEvidenceLog
    for (const entry of sessionEvidence) {
      recordSessionEvidence(parentLog, { ...entry })
    }
  } catch {
    // Never throws (contract): the evidence merge is best-effort settle
    // bookkeeping and must never fail the spawn settle chain.
  }
}

const REQUIRED_EDITOR_BRIEF_FIELDS = [
  'Requirements',
  'Target files',
  'Constraints/non-goals',
  'Patterns',
  'Risks',
] as const

const EMPTY_EDITOR_SECTION_VALUES = new Set([
  '',
  'n/a',
  'na',
  'none',
  'none.',
  'not applicable',
  'tbd',
  'unknown',
  '-',
])

function findMissingEditorBriefFields(prompt: string): string[] {
  // Accept both compact labels (`Requirements:`) and ordinary Markdown
  // headings (`## Requirements`). Models frequently choose the latter even
  // when the handoff prompt shows colon labels.
  const headingPattern =
    /^\s*(?:(?:#{1,4}\s+)([^:\n]+?)(?::\s*(.*))?|([^:\n]+):\s*(.*))$/gm
  const matches = [...prompt.matchAll(headingPattern)]
  const values = new Map<string, string>()
  for (const [index, match] of matches.entries()) {
    const start = (match.index ?? 0) + match[0].length
    const end = matches[index + 1]?.index ?? prompt.length
    const label = (match[1] ?? match[3] ?? '').trim().toLowerCase()
    const inlineValue = (match[2] ?? match[4] ?? '').trim()
    const followingLines = prompt.slice(start, end).trim()
    values.set(
      label,
      [inlineValue, followingLines].filter(Boolean).join('\n').trim(),
    )
  }
  const valueFor = (label: (typeof REQUIRED_EDITOR_BRIEF_FIELDS)[number]) => {
    const aliases =
      label === 'Constraints/non-goals'
        ? ['constraints/non-goals', 'constraints', 'non-goals']
        : label === 'Patterns'
          ? ['patterns', 'relevant patterns']
          : label === 'Risks'
            ? ['risks', 'code-level risks']
            : [label.toLowerCase()]
    return aliases
      .map((alias) => values.get(alias)?.trim())
      .find(
        (value) =>
          value !== undefined &&
          !EMPTY_EDITOR_SECTION_VALUES.has(value.toLowerCase()),
      )
  }
  return REQUIRED_EDITOR_BRIEF_FIELDS.filter((label) => !valueFor(label))
}

const AGENT_PARAMS_CONTRACT_MAX_CHARS = 2_400

function formatAgentParamsContract(schema: unknown): string {
  try {
    const rendered = z.toJSONSchema(schema as z.ZodType, {
      io: 'input',
    }) as Record<string, unknown>
    const compact = (value: unknown, depth = 0): unknown => {
      if (depth > 8 || value === null || typeof value !== 'object') return value
      if (Array.isArray(value)) {
        return value.slice(0, 64).map((entry) => compact(entry, depth + 1))
      }
      const omittedMetadata = new Set([
        '$schema',
        'description',
        'examples',
        'title',
      ])
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([key]) => !omittedMetadata.has(key))
          .slice(0, 64)
          .map(([key, entry]) => [key, compact(entry, depth + 1)]),
      )
    }
    const serialized = JSON.stringify(compact(rendered))
    if (serialized.length <= AGENT_PARAMS_CONTRACT_MAX_CHARS) return serialized

    const properties = rendered.properties
    const propertyNames =
      properties && typeof properties === 'object' && !Array.isArray(properties)
        ? Object.keys(properties).slice(0, 64)
        : []
    const required = Array.isArray(rendered.required)
      ? rendered.required.filter(
          (key): key is string => typeof key === 'string',
        )
      : []
    return JSON.stringify({
      type: rendered.type ?? 'object',
      required,
      properties: propertyNames,
      truncated: true,
    })
  } catch {
    return '{"schema":"unavailable"}'
  }
}

/**
 * Validates prompt and params against agent schema
 */
export function validateAgentInput(
  agentTemplate: AgentTemplate,
  agentType: string,
  prompt?: string,
  params?: any,
): void {
  const { inputSchema } = agentTemplate

  // Validate prompt requirement
  if (inputSchema.prompt) {
    const result = inputSchema.prompt.safeParse(prompt ?? '')
    if (!result.success) {
      throw new Error(
        `Invalid prompt for agent ${agentType}: ${formatValidationIssues({ issues: result.error.issues })}\n\nOriginal prompt value:\n${formatValueForError(prompt ?? '')}`,
      )
    }
  }

  if (
    agentTemplate.id === 'editor' ||
    normalizeAgentIdForLookup(agentType) === 'editor'
  ) {
    const trimmedPrompt = (prompt ?? '').trim()
    const missingFields = findMissingEditorBriefFields(trimmedPrompt)
    const header =
      'Editor agent requires a concrete implementation brief in the prompt.'
    if (!trimmedPrompt) {
      // Empty prompt: list ALL required fields so the caller knows the full
      // expected shape.
      throw new Error(
        [
          header,
          'Missing brief fields/sections:',
          ...REQUIRED_EDITOR_BRIEF_FIELDS.map((field) => `- ${field}`),
          'Do not rely on parent conversation history.',
        ].join('\n'),
      )
    }
    if (missingFields.length > 0) {
      const hasConcreteTargetPath =
        /(?:^|[\s`'"(])(?:\.\.?\/)?[\w@.-]+(?:\/[\w@.-]+)+\.[A-Za-z][\w.-]*/m.test(
          trimmedPrompt,
        )
      const hasActionableImplementationRequest =
        trimmedPrompt.length >= 80 &&
        /\b(?:add|build|change|create|edit|fix|implement|update|wire)\b/i.test(
          trimmedPrompt,
        )

      // Models frequently produce a concrete prose implementation brief rather
      // than the preferred five labeled sections. Accept that equivalent shape
      // when it names at least one real target file and contains a substantive
      // implementation action; keep rejecting vague/incidental prompts.
      if (!hasConcreteTargetPath || !hasActionableImplementationRequest) {
        // Non-empty but incomplete: list ONLY the actually-missing fields so
        // the error is actionable rather than a generic “include everything”.
        throw new Error(
          [
            header,
            'Missing brief fields/sections:',
            ...missingFields.map((label) => `- ${label}`),
            'Re-spawn the editor with a prompt that includes all of the above as labeled sections, or provide a concrete prose implementation brief naming the exact target files. Do not rely on parent conversation history.',
          ].join('\n'),
        )
      }
    }
  }

  // Validate params if schema exists
  if (inputSchema.params) {
    const result = inputSchema.params.safeParse(params ?? {})
    if (!result.success) {
      const issuePaths = new Set(
        result.error.issues.map((issue) =>
          issue.path.map((segment) => String(segment)).join('.'),
        ),
      )
      const normalizedAgentType = normalizeAgentIdForLookup(agentType)
      const reviewerFamilyRequiredSnapshotIds = new Set([
        'product-reviewer',
        'performance-specialist',
        'reliability-reviewer',
        'migration-reviewer',
        'compatibility-reviewer',
        'accessibility-reviewer',
        'ux-visual-reviewer',
        'dependency-reviewer',
        'evaluator',
      ])
      const paramsRecord =
        params && typeof params === 'object' && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : undefined
      // Branch the recovery hint on whether the caller actually supplied a
      // snapshot_id key, so exactly one directive is emitted per situation.
      const snapshotIdSupplied = Object.hasOwn(
        paramsRecord ?? {},
        'snapshot_id',
      )
      const recoveryHint =
        normalizedAgentType === 'basher' && issuePaths.has('command')
          ? '\n\nRecovery: spawn Basher with { "agent_type": "basher", "params": { "command": "<shell command>" } }. A command mentioned only in prompt prose is never executed.'
          : reviewerFamilyRequiredSnapshotIds.has(normalizedAgentType) &&
              issuePaths.has('snapshot_id')
            ? snapshotIdSupplied
              ? `\n\nRecovery: the supplied params.snapshot_id is invalid — the gate-assigned opaque v3:… token is minted only for runtime-owned programmatic spawns, and no caller-side call can obtain or derive one. Bare hex from get_change_review_bundle.snapshotId is evidence-only and will fail attestation; never invent or reuse a stale fingerprint, and never use a truncated 16-char display prefix from gate blocks or telemetry. A manual spawn cannot supply a valid token: omit params.snapshot_id entirely — put the scoped file list in params.files and the review question in the prompt — and end the turn to wait for the runtime-owned gate. Only security-reviewer accepts params.snapshot_fingerprint; reviewer-family agents never do.`
              : `\n\nRecovery: manual spawns omit \`params.snapshot_id\` entirely — put the scoped file list in \`params.files\` and the review question in the prompt. Post-edit reviewer-family spawns are runtime-owned: end the turn and wait for the gate instead of spawning manually. Only security-reviewer accepts \`params.snapshot_fingerprint\`; reviewer-family agents never do.`
            : normalizedAgentType === 'security-reviewer' &&
                (issuePaths.has('snapshot_fingerprint') ||
                  Object.hasOwn(paramsRecord ?? {}, 'snapshot_id'))
              ? '\n\nRecovery: security-reviewer is the documented exception to the omit-for-manual contract — its schema still requires params.changed_files and params.snapshot_fingerprint on manual spawns too. Replace params.snapshot_id with params.snapshot_fingerprint, or add params.snapshot_fingerprint with the stable fingerprint value to echo exactly; the schema imposes no v3: pattern on that key, so no gate-owned token is needed. Retain params.changed_files and preserve both canonical field names exactly.'
              : normalizedAgentType === 'dependency-manager' &&
                  (issuePaths.has('manager') || issuePaths.has('operation'))
                ? '\n\nRecovery: place both canonical keys in params, for example { "agent_type": "dependency-manager", "params": { "manager": "npm", "operation": "add" } }. manager must come from repository manifest/environment evidence. operation must be one of add, remove, sync, restore, or update. Do not infer dependency mutation authorization from a validation failure.'
                : normalizedAgentType === 'librarian' &&
                    issuePaths.has('repoUrl')
                  ? '\n\nRecovery: set params.repoUrl to a GitHub URL, for example { "agent_type": "librarian", "params": { "repoUrl": "https://github.com/<owner>/<repo>" } }. params.repoUrl must have the form https://github.com/<owner>/<repo>; a URL only in prompt prose is not used.'
                  : normalizedAgentType === 'thinker'
                    ? '\n\nRecovery: prompt is required for thinker — pass a self-contained decision packet in prompt (decision, confirmed evidence, constraints, options, risks, unknowns). params accepts only depth and outputSchemaHint; do not place files or commands in params.'
                    : normalizedAgentType === 'general-agent'
                      ? '\n\nRecovery: prompt is required for general-agent — pass a self-contained prompt plus params.filePaths/params.directoryPaths. Use filePaths/directoryPaths, not files/directories; preserve both canonical field names exactly.'
                      : normalizedAgentType === 'architect' ||
                          normalizedAgentType === 'docs-architect'
                        ? '\n\nRecovery: spawn the architect/advisory specialist with the review question in prompt and the scoped file list in params.files. params.snapshot_id is optional — omit it on manual spawns; put the scoped file list in params.files and the review question in the prompt.'
                        : normalizedAgentType === 'editor'
                          ? '\n\nRecovery: spawn editor with a 5-section brief (Requirements, Target files, Constraints/non-goals, Patterns, Risks) or concrete prose naming the exact target path plus the implementation action. Do not rely on parent conversation history.'
                          : ''
      const paramsContract = formatAgentParamsContract(inputSchema.params)
      throw new Error(
        `Invalid params for agent ${agentType}: ${formatValidationIssues({ issues: result.error.issues })}\n\nExact params contract (from the child agent schema): ${paramsContract}\nPreserve params field names exactly.${recoveryHint}\n\nOriginal params value:\n${formatValueForError(params ?? {})}`,
      )
    }
  }
}

/**
 * Per-spawn-batch memo slots for the structuredClone calls inside
 * {@link createAgentState}. Each optional slot holds the source object it was
 * cloned FROM alongside the clone, so a caller that REPLACES the parent's
 * taskMemory/workspaceState object mid-batch gets a fresh
 * clone instead of a stale memo (slots are keyed by source identity).
 */
export type SharedSpawnCloneCache = {
  taskMemory?: { source?: TaskMemoryV1; clone?: TaskMemoryV1 }
  workspaceState?: { source?: WorkspaceStateV1; clone?: WorkspaceStateV1 }
}

type CloneSlot<T extends object> = { source?: T; clone?: T }

/**
 * Defense-in-depth runtime guard at the spawn-batch isolation boundary
 * (spawn-batch-shared-clone-isolation): ONE memoized structuredClone is
 * handed to EVERY sibling child of a batch, so structural isolation between
 * siblings rests entirely on the copy-on-write convention — a child's first
 * memory commit REPLACES the property on its own AgentState instead of
 * mutating the shared clone in place. A writer that violates that convention
 * (user agent template code, or future runtime code assigning into a nested
 * row/array before its first COW assignment) would otherwise leak mutations
 * across siblings of the batch and back into the parent-shared snapshot, and
 * a second child observes exactly what the first child wrote.
 *
 * Deep-freezing the memoized clone makes any in-place nested write from such
 * a writer fail loudly (frozen-object TypeError in strict mode) or no-op
 * silently, instead of silently cross-contaminating siblings. Legitimate
 * copy-on-write writers are unaffected: they assign the owning property on
 * the child's AgentState, never inside the shared node.
 *
 * DEV AND TEST ONLY: under NODE_ENV=production the traversal is skipped so
 * the hot spawn path pays no per-batch O(clone-graph) freeze cost; the
 * mutation-attempt test below exercises the dev/test behavior.
 */
function deepFreezeSharedClone<T extends object>(value: T): T {
  if (process.env.NODE_ENV === 'production') {
    return value
  }
  const seen = new Set<object>()
  const freezeDeep = (node: unknown): void => {
    if (node === null || typeof node !== 'object') return
    const obj = node as object
    if (seen.has(obj)) return
    seen.add(obj)
    Object.freeze(obj)
    for (const key of Object.keys(obj)) {
      freezeDeep((obj as Record<string, unknown>)[key])
    }
  }
  freezeDeep(value)
  return value
}

/**
 * structuredClone memoized for one spawn batch: reuses the slot's clone while
 * the source object is unchanged, and re-clones when the slot is cold or the
 * parent node was replaced between two children of the same batch. The cache
 * object must be created fresh per spawn-handler invocation — it is never
 * reused across batches, and no module-level mutable state exists here.
 */
function memoizedStructuredClone<T extends object>(
  slot: CloneSlot<T>,
  source: T,
): T {
  if (slot.source === source && slot.clone !== undefined) {
    return slot.clone
  }
  // The clone is shared across every sibling of the batch, so it crosses the
  // isolation boundary deep-frozen (dev/test only — see
  // deepFreezeSharedClone).
  const clone = deepFreezeSharedClone(structuredClone(source))
  slot.source = source
  slot.clone = clone
  return clone
}

/**
 * Creates a new agent state for spawned agents.
 *
 * `sharedSpawnCloneCache` (optional) memoizes the parent's taskMemory and
 * workspaceState structured clones for ONE spawn handler invocation. The
 * playbook context is filtered and cloned separately for each child. A fresh
 * cache object must be created per invocation.
 */
export function createAgentState(
  agentType: string,
  agentTemplate: AgentTemplate,
  parentAgentState: AgentState,
  agentContext: Record<string, Subgoal>,
  sharedSpawnCloneCache?: SharedSpawnCloneCache,
): AgentState {
  const cloneCache: SharedSpawnCloneCache = sharedSpawnCloneCache ?? {}
  const agentId = generateCompactId()

  // When including message history, filter out any tool calls that don't have
  // corresponding tool responses. This prevents the spawned agent from seeing
  // unfinished tool calls which throw errors in the Anthropic API.
  let messageHistory: Message[] = []

  const messageHistoryMode =
    agentTemplate.messageHistoryMode ??
    (agentTemplate.includeMessageHistory ? 'full' : 'none')

  if (messageHistoryMode === 'full') {
    messageHistory = filterUnfinishedToolCalls(parentAgentState.messageHistory)
  } else if (messageHistoryMode === 'pinned') {
    const pinnedBlocks = extractPinnedContextBlocks(
      parentAgentState.messageHistory,
    )
    if (pinnedBlocks.length > 0) {
      messageHistory = [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: withSystemTags(
                [
                  'Bounded parent operational context for this subagent:',
                  ...pinnedBlocks,
                ].join('\n\n'),
              ),
            },
          ],
          tags: ['SUBAGENT_CONTEXT'],
          keepDuringTruncation: true,
        },
      ]
    }
  }

  if (messageHistoryMode !== 'none') {
    messageHistory.push({
      role: 'user',
      content: [
        {
          type: 'text',
          text: withSystemTags(`Subagent ${agentType} has been spawned.`),
        },
      ],
      tags: ['SUBAGENT_SPAWN'],
    })
  }

  return {
    agentId,
    agentType,
    agentContext,
    ancestorRunIds: [
      ...parentAgentState.ancestorRunIds,
      parentAgentState.runId ?? 'NULL',
    ],
    subagents: [],
    childRunIds: [],
    messageHistory,
    stepsRemaining: selectAgentStepBudget(MAX_AGENT_STEPS_DEFAULT, agentTemplate.maxSteps, true),
    creditsUsed: 0,
    directCreditsUsed: 0,
    cacheInputTokens: 0,
    cacheTotalInputTokens: 0,
    output: undefined,
    parentId: parentAgentState.agentId,
    systemPrompt: '',
    toolDefinitions: {},
    contextTokenCount: parentAgentState.contextTokenCount,
    // A child may route to a different model/provider than its parent. Do not
    // inherit the parent's resolved window: the child's first model request
    // resolves its own value through onModelContextResolved. Until then the
    // context-pruning policy uses its conservative unknown-window fallback.
    contextWindowTokens: undefined,
    // Operational memory is structured state, not transcript inheritance.
    // Transfer it only when the selected parent-history mode permits bounded
    // context, and clone so children cannot mutate the parent's source of
    // truth. Every runtime writer of taskMemory is copy-on-write
    // (commitTaskMemory / recordToolEvidenceInTaskMemory /
    // mergeAgentReceiptIntoTaskMemory return fresh revisions that are
    // ASSIGNED, never mutated in place), so within ONE spawn batch the
    // memoized clone is safe to share across sibling children: a child's
    // first memory commit replaces this property on its own state instead of
    // writing into the shared clone. A threaded cache turns N deep clones
    // into 1; callers without a cache keep exactly one clone per child.
    taskMemory:
      messageHistoryMode === 'none'
        ? undefined
        : parentAgentState.taskMemory
          ? memoizedStructuredClone(
              (cloneCache.taskMemory ??= {}),
              parentAgentState.taskMemory,
            )
          : undefined,
    // Host preparation replaces this fallback with the child's independently
    // resolved complete procedure set before execution, even without history.
    playbookContext: parentAgentState.playbookContext
      ? structuredClone(
          parentAgentState.playbookContext.filter((rule) =>
            isPlaybookApplicable(rule, {
              ...parentAgentState.playbookApplicability,
              actorAgentType: agentType,
            }),
          ),
        )
      : undefined,
    playbookApplicability: { ...parentAgentState.playbookApplicability, actorAgentType: agentType },
    workspaceState: parentAgentState.workspaceState
      ? memoizedStructuredClone(
          (cloneCache.workspaceState ??= {}),
          parentAgentState.workspaceState,
        )
      : undefined,
    backgroundAgentJobs: [],
  }
}

/**
 * Logs agent spawn information
 */
export function logAgentSpawn(params: {
  agentTemplate: AgentTemplate
  agentType: string
  agentId: string
  parentId: string | undefined
  prompt?: string
  spawnParams?: any
  inline?: boolean
  logger: Logger
}): void {
  const {
    agentTemplate,
    agentType,
    agentId,
    parentId,
    prompt,
    spawnParams,
    inline = false,
    logger,
  } = params
  logger.debug(
    {
      agentTemplate: {
        id: agentTemplate.id,
        displayName: agentTemplate.displayName,
        model: agentTemplate.model,
        toolNames: getEffectiveAgentToolNames(agentTemplate),
        programmaticToolNames: agentTemplate.programmaticToolNames,
        spawnableAgents: agentTemplate.spawnableAgents,
        mcpServerNames: Object.keys(agentTemplate.mcpServers ?? {}),
      },
      promptMetadata: {
        length: prompt?.length ?? 0,
        supplied: Boolean(prompt),
      },
      spawnMetadata: {
        keys:
          spawnParams && typeof spawnParams === 'object'
            ? Object.keys(spawnParams)
            : [],
        handoffTaskId:
          spawnParams?.handoff &&
          typeof spawnParams.handoff === 'object' &&
          typeof (spawnParams.handoff as Record<string, unknown>).taskId ===
            'string'
            ? (spawnParams.handoff as Record<string, unknown>).taskId
            : undefined,
      },
      agentId,
      parentId,
    },
    `Spawning agent${inline ? ' inline' : ''} — ${agentType} (${agentId})`,
  )
}

// ── Process-supervised spawn (P2-T8 adoption slice) ─────────────────────
// Flag-gated: reached ONLY when `processSupervision` is on AND an injectable
// `spawnSupervised` seam is present (see the branch in executeSubagent). The
// default flag-off path never touches these helpers, so it stays
// byte-identical. The supervisor module itself is loaded lazily by the seam
// (never a top-level import in this hot path).

/**
 * PR-T1: additive structured outcome field on the supervised error envelope.
 * The crash-envelope MESSAGE deliberately keeps its legacy shape (it is the
 * conservative fallback if the field is ever lost in transit), but the field
 * lets buildRuntimeAgentReceiptOrThrow classify missing_output /
 * schema_invalid / truncated settles per the PR-T1 precedence instead of
 * collapsing them into 'crashed'. Additive only: consumers that ignore the
 * field see the byte-identical envelope they saw before.
 */
type SupervisedErrorOutput = AgentOutput & {
  supervisedOutcome?: 'missing_output' | 'schema_invalid' | 'truncated'
}

/**
 * Maps a transport-level settle failure (crashed / missing_output /
 * schema_invalid / truncated) to the structured error output the in-process
 * catch path produces, with the bounded stderr tail folded into the message
 * for diagnosability. The settle chain's buildRuntimeAgentReceipt then
 * classifies the receipt outcome from this envelope (crashed >
 * missing_output > schema_invalid > truncated > ok) exactly like an
 * in-process failure, and the stderrTail rides errors[] via the
 * crash-envelope path — so the orchestration ledger pairing and lease
 * release run unchanged.
 *
 * PR-T1: the non-crash outcomes additionally stamp the explicit
 * `supervisedOutcome` field on the envelope so the receipt derivation honors
 * the transport-level classification (retryable missing_output /
 * schema_invalid) instead of reporting a crashed, non-retryable settle.
 * The schemaError param (surfaces SettledSubagentResult.schemaError) leads
 * the detail when present, with the stderr tail appended after
 * ' | stderr: ' — a schema_invalid settle names the real agentReceiptSchema
 * failure instead of only benign stderr diagnostics.
 */
function mapSettledOutcomeToAgentOutput(params: {
  agentType: string
  outcome: ReceiptOutcome
  stderrTail: string
  /**
   * The supervisor's structured settle detail (SettledSubagentResult.schemaError):
   * the actual agentReceiptSchema issue dump, or the no-complete-line
   * classification. Leads the message detail when present so the
   * parent-visible error names the REAL failure; the bounded stderr tail
   * follows as secondary diagnostics (stderr is never parsed into the
   * receipt, so without this the only visible detail was benign child
   * logging such as the template re-coercion notice).
   */
  schemaError?: string
  crashReason?: string
}): SupervisedErrorOutput {
  const schemaErrorDetail = params.schemaError?.trim() ?? ''
  const stderrDetail = params.stderrTail.trim().slice(0, 2_000)
  const detail =
    schemaErrorDetail.length > 0
      ? `${schemaErrorDetail.slice(0, 2_000)}${stderrDetail.length > 0 ? ` | stderr: ${stderrDetail}` : ''}`
      : stderrDetail
  const detailSuffix = detail.length > 0 ? `: ${detail}` : ''
  // The message deliberately reuses the in-process crash envelope shape
  // (`Subagent <type> crashed: ...`) as the conservative fallback, while the
  // structured `supervisedOutcome` field carries the PR-T1 classification to
  // buildRuntimeAgentReceiptOrThrow. That is how the bounded stderrTail ends
  // up folded into the synthesized failed receipt's errors[] without any
  // settle-chain change.
  switch (params.outcome) {
    case 'crashed': {
      if (params.crashReason === 'timeout') {
        return {
          type: 'error',
          message: `Subagent ${params.agentType} crashed: supervised child exceeded its activity deadline and was killed (timeout)${detailSuffix}`,
        }
      }
      // Any other transport crash reason (spawn_failed / internal_error /
      // nonzero_exit, or a free-form reason) stays on the conservative
      // "exited before emitting a valid receipt" fallback, but names the
      // reason so the specific transport failure is visible.
      const reasonSuffix =
        typeof params.crashReason === 'string' && params.crashReason.length > 0
          ? ` (${params.crashReason})`
          : ''
      return {
        type: 'error',
        message: `Subagent ${params.agentType} crashed: supervised child exited before emitting a valid receipt${reasonSuffix}${detailSuffix}`,
      }
    }
    case 'missing_output':
      return {
        type: 'error',
        message: `Subagent ${params.agentType} crashed: supervised child produced no receipt (missing_output)${detailSuffix}`,
        supervisedOutcome: 'missing_output',
      }
    case 'schema_invalid':
      return {
        type: 'error',
        message: `Subagent ${params.agentType} crashed: supervised receipt failed agentReceiptSchema (schema_invalid)${detailSuffix}`,
        supervisedOutcome: 'schema_invalid',
      }
    case 'truncated':
      return {
        type: 'error',
        message: `Subagent ${params.agentType} crashed: supervised receipt exceeded the supervisor's 8 MiB stdout capture cap (truncated)${detailSuffix}`,
        supervisedOutcome: 'truncated',
      }
    case 'ok':
      // Unreachable through the callers below; kept total for the enum.
      return {
        type: 'error',
        message: `Subagent ${params.agentType} crashed: supervised child settled as 'ok' without a receipt${detailSuffix}`,
      }
  }
}

/**
 * cancel-softlock fix (reliability-reviewer:
 * supervised-cancel-softlock-parent-abort-kill): the cancellation error a
 * supervised spawn settles with when the PARENT signal aborted mid-child.
 * The parent's abort listener group-kills the supervised child, so the
 * settle surfaces the killed child's exit-code error rather than a clean
 * abort; name/message mirror the in-process cancellation path exactly so
 * executeSubagent's supervised catch rethrows genuine cancellation the same
 * way (finish event + parent-signal-gated rethrow) and the killed-child
 * settle can never be misclassified as a crash outcome downstream.
 */
function createSupervisedCancellationError(agentType: string): Error {
  const error = new Error(`Subagent ${agentType} was cancelled`)
  error.name = 'AbortError'
  return error
}

// Host-only, by function identity: neither an injected seam nor a result or
// flag on the wire can opt into the built-in supervisor's join contract.
const joinedSupervisedSpawns = new WeakSet<SpawnSupervisedFn>()
const supervisionByState = new WeakMap<AgentState, SubagentSupervision>()

export function selectSubagentSupervision(options: {
  agentTemplate: AgentTemplate
  processSupervision?: ProcessSupervisionSetting
  supervisionUnavailableReason?: SupervisionUnavailableReason
  spawnSupervised?: SpawnSupervisedFn
  compactionEditor?: unknown
}): SubagentSupervision {
  const mode = options.processSupervision === 'require' ? 'require'
    : options.processSupervision === true || options.processSupervision === 'prefer' ? 'prefer' : 'off'
  if (mode === 'off') return { mode, backend: 'in-process', reason: 'disabled' }
  if (isContextPrunerAgentId(options.agentTemplate.id)) {
    // Only the private, permit-backed parent compaction operation is exempt
    // from a required policy; an ordinary spawn cannot claim this route.
    if (mode === 'require' && !options.compactionEditor) {
      return { mode, backend: 'refused', reason: 'internal-pruner-permit-missing' }
    }
    return { mode, backend: 'in-process', reason: 'internal-parent-compaction' }
  }
  const decline = getWriterCeiling(options.agentTemplate) !== undefined
    ? 'writer-authority-not-transportable'
    : !options.spawnSupervised ? options.supervisionUnavailableReason ?? 'launcher-unavailable'
    : mode === 'require' && !joinedSupervisedSpawns.has(options.spawnSupervised) ? 'adapter-unverified'
    : undefined
  if (decline) return mode === 'require'
    ? { mode, backend: 'refused', reason: decline }
    : { mode, backend: 'in-process', reason: decline }
  if (mode === 'prefer' && !joinedSupervisedSpawns.has(options.spawnSupervised!)) {
    return { mode, backend: 'supervised-adapter' }
  }
  return { mode, backend: 'supervised-process' }
}

/** Register the SDK-owned default seam, which awaits process and bridge cleanup. */
export function registerJoinedSupervisedSpawn(
  spawn: SpawnSupervisedFn,
): SpawnSupervisedFn {
  joinedSupervisedSpawns.add(spawn)
  return spawn
}

/**
 * Runs one subagent through the supervised-spawn seam and maps the result
 * into the same shape as `loopAgentSteps`, plus the validated receipt.
 *
 * Pre-abort prevents launch, and mid-abort is forwarded to the supervisor.
 * Join the SDK-owned seam before classifying cancellation: its promise
 * includes the bounded process-scope cleanup and transport teardown. An
 * injected seam might ignore abort, so only those seams use the local race.
 *
 * Receipt mapping contract (P2-T8):
 *  - settle outcome 'ok' (or 'truncated', which still carries the validated
 *    envelope) → `supervisedReceipt` is the child's own validated receipt;
 *    the settle chains prefer it over a rebuilt one.
 *  - crashed / missing_output / schema_invalid / truncated-without-envelope →
 *    a structured error output; the settle chain synthesizes the
 *    field-complete failed receipt via buildRuntimeAgentReceipt with the
 *    stderr tail folded into errors[].
 *  - a child-declared failure (its receipt says failed/crashed, e.g. the
 *    honest 'unsupported-deps' degradation) still settles as 'ok' at the
 *    transport level; its failed receipt is carried through verbatim and the
 *    parent-visible output becomes the failure message.
 */
async function runSupervisedSubagent(params: {
  playbookGateMode?: 'off' | 'warn' | 'block'
  executionIdentity?: SupervisedSpawnRequest['executionIdentity']
  executionHostOperation?: SupervisedSpawnRequest['executionHostOperation']
  processSupervision: 'prefer' | 'require'
  detached: boolean
  spawnSupervised: SpawnSupervisedFn
  /** Parent or combined parent/background-job signal; forwarded per call. */
  parentSignal?: AbortSignal
  agentState: AgentState
  logger: Logger
  onResponseChunk: (chunk: string | PrintModeEvent) => void
  agentTemplate: AgentTemplate
  parentAgentState: AgentState
  ancestorRunIds: string[]
  prompt: string | undefined
  spawnParams: Record<string, unknown> | undefined
  userInputId: string
  fingerprintId: string
  clientSessionId: string
  userId: string | undefined
  parentSystemPrompt: string | undefined
  fileContext: ProjectFileContext
  localAgentTemplates: Record<string, AgentTemplate>
  resolveModelContextWindow?: (params: {
    agentId?: string
    model?: string
  }) => number | undefined
}): Promise<{
  agentState: AgentState
  output: AgentOutput
  supervisedReceipt?: AgentReceipt
}> {
  const {
    spawnSupervised,
    parentSignal,
    agentState,
    logger,
    agentTemplate,
    parentAgentState,
    prompt,
    spawnParams,
  } = params

  // Supervised children have no bridged resolveModelContextWindow dep
  // (functions cannot cross the JSON transport), so the parent stamps the
  // resolved window into the request's child slice here; without it the
  // child falls back to the unknown-window compaction policy regardless of
  // the configured route.
  const contextWindowTokens = params.resolveModelContextWindow?.({
    agentId: agentTemplate.id,
    model: agentTemplate.model,
  })

  // Recheck the live signal after the seam; transport failures observed after
  // parent abort are cancellation, not a crashed child receipt.
  const isParentAborted = (): boolean => parentSignal?.aborted === true

  let supervisedTemplate = agentTemplate
  if (Object.keys(agentTemplate.mcpServers ?? {}).length) {
    const projectRoot = params.fileContext?.projectRoot
    if (!projectRoot) {
      throw new Error('Supervised MCP tools require a project root.')
    }
    const bound = bindMcpSession({
      projectRoot,
      sessionReference: params.fileContext.mcpSessionReference,
      templates: { [agentTemplate.id]: agentTemplate },
      templateScope: 'subset',
    })
    supervisedTemplate = bound.templates[agentTemplate.id] as AgentTemplate
    params.fileContext.mcpSessionReference = bound.sessionReference
  }
  const {
    scopedLocalAgentTemplates,
    scopedFileContext,
  } = scopeTemplatesForSupervisedSpawn({
    rootTemplate: supervisedTemplate,
    localAgentTemplates: {
      ...params.localAgentTemplates,
      [agentTemplate.id]: supervisedTemplate,
    },
    fileContext: params.fileContext,
  })
  const request: SupervisedSpawnRequest = {
    processSupervision: params.processSupervision,
    ...(params.detached ? { detached: true } : {}),
    ...(params.executionIdentity ? { executionIdentity: params.executionIdentity } : {}),
    ...(params.executionHostOperation ? { executionHostOperation: params.executionHostOperation } : {}),
    agentType: agentTemplate.id,
    prompt,
    spawnParams,
    // No implicit supervised duration. A caller-selected timeoutMs, parent
    // deadline or cancellation may still bound the actual child process.
    child: {
      agentId: agentState.agentId,
      stepsRemaining: selectAgentStepBudget(agentState.stepsRemaining, agentTemplate.maxSteps, true),
      ...(agentState.messageHistory
        ? { messageHistory: agentState.messageHistory }
        : {}),
      ...(agentState.systemPrompt
        ? { systemPrompt: agentState.systemPrompt }
        : {}),
      ...(agentState.taskMemory !== undefined
        ? { taskMemory: agentState.taskMemory }
        : {}),
      ...(agentState.playbookContext !== undefined
        ? { playbookContext: agentState.playbookContext }
        : {}),
      ...(agentState.workspaceState !== undefined
        ? { workspaceState: agentState.workspaceState }
        : {}),
      ...(agentState.contextTokenCount !== undefined
        ? { contextTokenCount: agentState.contextTokenCount }
        : {}),
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    },
    fileContext: scopedFileContext,
    localAgentTemplates:
      // The JSON request file is a transport boundary: schemas/handleSteps
      // must cross in round-trip-safe form (child re-coerces/materializes).
      serializeAgentTemplatesForTransport(scopedLocalAgentTemplates),
    userId: params.userId,
    clientSessionId: params.clientSessionId,
    userInputId: params.userInputId,
    playbookGateMode: params.playbookGateMode,
    fingerprintId: params.fingerprintId,
    // parentAgentState.runId may be unset (top-level orchestrators, tests,
    // some programmatic runs). An empty string is not a valid runId and would
    // persist as such into the serialized SupervisedSpawnRequest's
    // ancestorRunIds, so fall back to the parent's stable agentId — the same
    // convention createAgentState (parentAgentState.runId ?? 'NULL') and
    // reconcileAgentReceiptIntoParent (parentAgentState.runId ??
    // parentAgentState.agentId) already use.
    ancestorRunIds: [
      ...params.ancestorRunIds,
      parentAgentState.runId ?? parentAgentState.agentId,
    ],
    parentSystemPrompt: params.parentSystemPrompt,
  }

  // cancel-softlock fix: an already-aborted PARENT signal must never spawn
  // a child. This sits AFTER the pure prologue above so a prologue throw
  // during genuine cancellation keeps its pinned contract (executeSubagent
  // rethrows the ORIGINAL error, not this one).
  if (isParentAborted()) {
    throw createSupervisedCancellationError(agentTemplate.id)
  }

  // Only unknown seams get a logical cancellation gate. Racing the trusted
  // seam here would let the caller release a live child's workspace lease.
  let removeCancellationGate: (() => void) | undefined
  let cancellationGate: Promise<never> | undefined
  if (parentSignal && !joinedSupervisedSpawns.has(spawnSupervised)) {
    cancellationGate = new Promise<never>((_, reject) => {
      const onParentAbort = () =>
        reject(createSupervisedCancellationError(agentTemplate.id))
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
      removeCancellationGate = () =>
        parentSignal.removeEventListener('abort', onParentAbort)
    })
  }

  let settled: SettledSubagentResult
  try {
    // The async closure catches a synchronous seam throw without leaving
    // an unobserved cancellation gate behind. The race also observes late
    // rejections after cancellation wins.
    const spawn = async () =>
      spawnSupervised(
        request,
        parentSignal ? { signal: parentSignal } : undefined,
      )
    settled = await (cancellationGate
      ? Promise.race([spawn(), cancellationGate])
      : spawn())
  } catch (error) {
    if (isParentAborted()) {
      throw createSupervisedCancellationError(agentTemplate.id)
    }
    // A seam that throws is a supervisor-transport failure, not a child
    // crash: degrade to the same structured error output the in-process
    // catch path produces instead of failing the whole parent turn.
    const errorMessage = error instanceof Error ? error.message : String(error)
    logger.warn(
      { agentType: agentTemplate.id, error: errorMessage },
      'Supervised spawn seam threw; degrading to structured error output',
    )
    return {
      agentState,
      // Same crash-envelope shape the in-process catch path emits, so
      // buildRuntimeAgentReceiptOrThrow classifies it as outcome 'crashed'
      // and the settle chain synthesizes a failed receipt.
      output: {
        type: 'error',
        message: `Subagent ${agentTemplate.id} crashed: supervised spawn seam threw: ${errorMessage}`,
      },
    }
  } finally {
    removeCancellationGate?.()
  }

  if (settled.childRunId) agentState.runId = settled.childRunId
  if (settled.cleanup && settled.cleanup.status !== 'complete') {
    holdForSubagentCleanup(agentState, settled.whenCleanupConfirmed)
    const message = 'Supervised child cleanup is not verified; recovery is required before releasing its workspace scope.'
    agentState.runOutcome = {
      termination: 'cleanup_failure',
      cause: { code: SUPERVISED_CLEANUP_UNCONFIRMED, message },
    }
    agentState.taskAcceptance = { status: 'unknown' }
    return { agentState, output: { type: 'error', message } }
  }

  if (isParentAborted()) {
    throw createSupervisedCancellationError(agentTemplate.id)
  }

  if (settled.outcome !== 'ok' && settled.outcome !== 'truncated') {
    agentState.runOutcome = {
      termination: 'failed',
      cause: {
        code: `supervised_${settled.outcome}`,
        message:
          settled.crashReason ??
          settled.schemaError ??
          `Supervised child settled as ${settled.outcome}`,
      },
    }
    agentState.taskAcceptance = { status: 'unknown' }
    return {
      agentState,
      output: mapSettledOutcomeToAgentOutput({
        agentType: agentTemplate.id,
        outcome: settled.outcome,
        stderrTail: settled.stderrTail,
        schemaError: settled.schemaError,
        crashReason: settled.crashReason,
      }),
    }
  }

  // Validate the settled envelope through the canonical receipt schema so an
  // ok/truncated outcome can never carry a malformed receipt into the settle
  // chains (an injected or buggy seam degrades to the crashed mapping
  // instead).
  const parsedEnvelope = agentReceiptSchema.safeParse(settled.receipt)
  if (!parsedEnvelope.success) {
    agentState.runOutcome = {
      termination: 'failed',
      cause: {
        code: 'invalid_supervised_receipt',
        message: 'Supervised child returned an invalid receipt',
      },
    }
    agentState.taskAcceptance = { status: 'unknown' }
    return {
      agentState,
      output: mapSettledOutcomeToAgentOutput({
        agentType: agentTemplate.id,
        outcome: 'crashed',
        stderrTail: settled.stderrTail,
        schemaError: settled.schemaError,
      }),
    }
  }
  const receipt = parsedEnvelope.data
  agentState.runOutcome = receipt.runOutcome
  agentState.taskAcceptance = receipt.taskAcceptance ?? { status: 'unknown' }
  agentState.actionOutcomes = receipt.actionOutcomes ?? []

  // Acceptance-point evidence fold: the validated supervised receipt carries
  // the child's serialized ledger snapshot (`sessionEvidence`), and folding
  // it HERE — immediately after validation, before the result rides into
  // every downstream settle path (spawn-agents background/foreground,
  // inline) — means parent-level rules see work performed in the subprocess
  // regardless of handler. Never throws, and runs ONLY for a validated
  // accepted receipt: the crashed/invalid settles returned above.
  mergeSupervisedEvidenceIntoParent({ parentAgentState, receipt })

  const childReportsFailure =
    (receipt.runOutcome !== undefined &&
      receipt.runOutcome.termination !== 'completed') ||
    receipt.status === 'failed' ||
    receipt.outcome === 'crashed' ||
    receipt.outcome === 'missing_output' ||
    receipt.outcome === 'schema_invalid'
  // The parent-visible crash envelope carries the child's first error CODE
  // (e.g. 'unsupported-deps') alongside its message so the structured
  // degradation reason survives into the settle chain's errors[] diagnostic
  // instead of living only on the receipt's code field.
  const firstChildError = receipt.errors[0]
  const childFailureDetail = firstChildError
    ? `${firstChildError.code ? `${firstChildError.code}: ` : ''}${firstChildError.message}`
    : `child receipt status '${receipt.status}'`
  const output: AgentOutput = childReportsFailure
    ? {
        type: 'error',
        message: `Subagent ${agentTemplate.id} crashed: supervised child reported failure: ${childFailureDetail}`,
      }
    : {
        type: 'structuredOutput',
        value:
          receipt.output &&
          typeof receipt.output === 'object' &&
          !Array.isArray(receipt.output)
            ? (receipt.output as Record<string, unknown>)
            : {
                message:
                  typeof receipt.output === 'string'
                    ? receipt.output
                    : `Supervised subagent ${agentTemplate.id} completed.`,
              },
      }
  return { agentState, output, supervisedReceipt: receipt }
}

/**
 * Executes a subagent using loopAgentSteps
 */
export async function executeSubagent(
  options: OptionalFields<
    {
      agentTemplate: AgentTemplate
      parentAgentState: AgentState
      parentTools?: ToolSet
      onResponseChunk: (chunk: string | PrintModeEvent) => void
      isOnlyChild?: boolean
      ancestorRunIds: string[]
      spawnToolCallId?: string
      spawnIndex?: number
      /** Detached work cannot claim a joined checkout lifetime. */
      detached?: boolean
      processSupervision?: ProcessSupervisionSetting
      supervisionUnavailableReason?: SupervisionUnavailableReason
      // cancel-softlock fix: SpawnSupervisedFn carries the optional per-call
      // `{ signal }` options so the supervisor can group-kill the child when
      // the parent aborts.
      spawnSupervised?: SpawnSupervisedFn
    } & ParamsExcluding<typeof loopAgentSteps, 'agentType' | 'ancestorRunIds'>,
    'isOnlyChild' | 'clearUserPromptMessagesAfterResponse'
  >,
): Promise<{
  agentState: AgentState
  output: unknown
  supervision: SubagentSupervision
  supervisedReceipt?: AgentReceipt
}> {
  const withDefaults = {
    isOnlyChild: false,
    clearUserPromptMessagesAfterResponse: true,
    ...options,
  }
  const {
    onResponseChunk,
    agentTemplate,
    parentAgentState,
    isOnlyChild,
    ancestorRunIds,
    prompt,
    spawnParams,
    spawnToolCallId,
    spawnIndex,
  } = withDefaults

  // Enforce a max spawn depth to prevent unbounded subagent recursion
  // (e.g. file-picker -> file-picker -> ...). The root orchestrator runs at
  // depth 0; each spawn increments depth by 1. ancestorRunIds accumulates one
  // entry per ancestor, so its length equals the current parent's depth.
  const currentDepth = parentAgentState.ancestorRunIds.length
  const maxSpawnDepth = (agentTemplate.maxSpawnDepth ??
    MAX_SPAWN_DEPTH_DEFAULT) as number
  if (currentDepth + 1 > maxSpawnDepth) {
    throw new Error(
      `Maximum spawn depth (${maxSpawnDepth}) reached: cannot spawn agent "${agentTemplate.id}" at depth ${currentDepth + 1}. ` +
        `Re-evaluate whether this subagent is necessary, or perform the work directly in the current agent. ` +
        `Configure "maxSpawnDepth" on the agent template (or MAX_SPAWN_DEPTH_DEFAULT in common/src/constants/agents.ts) to raise the limit.`,
    )
  }

  const supervision = selectSubagentSupervision(withDefaults)
  const isLibrarian = normalizeAgentIdForLookup(agentTemplate.id).split('@')[0]?.split('/').at(-1) === 'librarian'
  const librarianCustody = isLibrarian ? await prepareOwnedLibrarianClone({
    startAgentRun: withDefaults.startAgentRun,
    idGen: withDefaults.idGen,
    agentId: withDefaults.agentState.agentId,
    ...(parentAgentState.runId && { parentActor: {
      agentId: parentAgentState.agentId,
      runId: parentAgentState.runId,
      rootRunId: ancestorRunIds[0] ?? parentAgentState.runId,
    } }),
    ...(withDefaults.executionIdentity && { executionIdentity: withDefaults.executionIdentity }),
    repoUrl: spawnParams?.repoUrl,
    planOnly: agentTemplate.programmaticConfig?.planOnly === true,
    joinedInProcess: supervision.backend === 'in-process' && withDefaults.detached !== true,
    signal: withDefaults.signal,
  }) : undefined
  if (librarianCustody?.status !== undefined && librarianCustody.status !== 'ready') {
    withDefaults.agentState.runOutcome = {
      termination: librarianCustody.status === 'cancelled' ? 'cancelled' : 'failed',
      cause: { code: librarianCustody.status === 'refused' && agentTemplate.programmaticConfig?.planOnly === true
        ? 'plan_mode_read_only' : `librarian_checkout_${librarianCustody.status}`, message: librarianCustody.error },
    }
    return {
      agentState: withDefaults.agentState, supervision,
      output: await finalizeLibrarianCustody(librarianCustody, undefined, { retain: false, signal: withDefaults.signal }),
    }
  }
  if (librarianCustody?.status === 'ready') {
    withDefaults.agentTemplate = {
      ...agentTemplate, programmaticConfig: { ...agentTemplate.programmaticConfig, librarianCheckout: librarianCustody.receipt },
    }
  }
  supervisionByState.set(withDefaults.agentState, supervision)
  const startEvent = {
    type: 'subagent_start' as const,
    supervision,
    agentId: withDefaults.agentState.agentId,
    agentType: agentTemplate.id,
    displayName: agentTemplate.displayName,
    onlyChild: isOnlyChild,
    parentAgentId: parentAgentState.agentId,
    prompt,
    params: spawnParams,
    spawnToolCallId,
    spawnIndex,
  }
  onResponseChunk(startEvent)

  // The subagent runs on the parent's signal (carried by ...withDefaults), so
  // user/parent cancellation still propagates. There is no wall-clock deadline:
  // productive subagents are bounded only by cancellation, the configured step
  // cap and budget enforcement, spawn depth, and cost/token budgets.
  // `output` is `unknown` (not AgentOutput) on purpose: the post-loop spread
  // through finalizeOwnedLibrarianClone widens it, and the un-annotated let
  // previously relied on TS's evolving-let union — freezing AgentOutput here
  // would reject that reassignment.
  let result: {
    agentState: AgentState
    output: unknown
    supervisedReceipt?: AgentReceipt
  }
  let failed = false
  const spawnSupervised = supervision.backend === 'supervised-process' || supervision.backend === 'supervised-adapter'
    ? withDefaults.spawnSupervised
    : undefined
  if (supervision.backend === 'refused') {
    const message = `Required process supervision declined for ${agentTemplate.id}: ${supervision.reason}`
    withDefaults.agentState.runOutcome = {
      termination: 'failed', cause: { code: 'supervision_required', message },
    }
    withDefaults.agentState.taskAcceptance = { status: 'unknown' }
    result = { agentState: withDefaults.agentState, output: { type: 'error', message } }
  } else if (spawnSupervised !== undefined) {
    try {
      result = await runSupervisedSubagent({
        playbookGateMode: withDefaults.playbookGateMode,
        executionIdentity: withDefaults.executionIdentity,
        executionHostOperation: withDefaults.executionHostOperation,
        processSupervision: supervision.mode === 'require' ? 'require' : 'prefer',
        detached: withDefaults.detached === true || withDefaults.backgroundJobLink !== undefined,
        spawnSupervised,
        // cancel-softlock fix: the parent's own signal gates the supervised
        // spawn (abort group-kills the child and the await settles as
        // cancellation) — the same signal the in-process branch reads below.
        parentSignal: (withDefaults as { signal?: AbortSignal }).signal,
        agentState: withDefaults.agentState,
        logger: withDefaults.logger,
        onResponseChunk,
        agentTemplate,
        parentAgentState,
        ancestorRunIds,
        prompt,
        spawnParams,
        userInputId: withDefaults.userInputId,
        fingerprintId: withDefaults.fingerprintId,
        clientSessionId: withDefaults.clientSessionId,
        userId: withDefaults.userId,
        parentSystemPrompt: withDefaults.parentSystemPrompt,
        fileContext: withDefaults.fileContext,
        localAgentTemplates: withDefaults.localAgentTemplates,
        resolveModelContextWindow: withDefaults.resolveModelContextWindow,
      })
    } catch (error) {
      // code-reviewer:supervised-branch-unguarded-throw — the supervised
      // branch previously had NO catch: a throw from the unguarded prologue
      // (params.resolveModelContextWindow, or
      // serializeAgentTemplatesForTransport on a user-authored template
      // schema) propagated out of executeSubagent AFTER the subagent_start
      // event was already emitted — skipping the subagent_finish event (the
      // UI shows a started-but-never-finished subagent) and failing the whole
      // parent turn, the exact failure mode the in-process branch's catch
      // below was hardened against. Mirror that contract: emit the finish
      // event, rethrow ONLY on genuine parent cancellation (the parent signal
      // actually being aborted), and otherwise degrade to the structured
      // error output the settle chain classifies as outcome 'crashed'.
      failed = true
      const errorMessage =
        error instanceof Error ? error.message : String(error)
      const parentSignalAborted =
        (withDefaults as { signal?: AbortSignal }).signal?.aborted === true
      withDefaults.agentState.runOutcome = {
        termination: parentSignalAborted ? 'cancelled' : 'failed',
        cause: {
          code: parentSignalAborted
            ? 'parent_cancelled'
            : 'subagent_execution_error',
          message: errorMessage,
        },
      }
      withDefaults.agentState.taskAcceptance ??= { status: 'unknown' }
      onResponseChunk({
        type: 'subagent_finish',
        agentId: withDefaults.agentState.agentId,
        agentType: agentTemplate.id,
        displayName: agentTemplate.displayName,
        onlyChild: isOnlyChild,
        parentAgentId: parentAgentState.agentId,
        prompt,
        params: spawnParams,
        spawnToolCallId,
        spawnIndex,
        supervision,
        error: errorMessage,
        runOutcome: withDefaults.agentState.runOutcome,
        taskAcceptance: withDefaults.agentState.taskAcceptance,
      })
      if (parentSignalAborted) {
        // Preserve child-run correlation when cancellation unwinds the
        // parent. The SDK-owned seam has already joined its cleanup here.
        if (withDefaults.agentState.runId) {
          parentAgentState.childRunIds.push(withDefaults.agentState.runId)
        }
        throw error
      }
      result = {
        agentState: withDefaults.agentState,
        output: {
          type: 'error' as const,
          message: `Subagent ${agentTemplate.id} crashed: supervised spawn prologue threw: ${errorMessage}`,
        },
      }
    }
  } else {
    // Useful for direct runtime embedders without the SDK readiness warning.
    if (supervision.backend === 'in-process' && supervision.reason === 'launcher-unavailable' &&
        !withDefaults.supervisionUnavailableReason) {
      withDefaults.logger.warn({ agentType: agentTemplate.id },
        'processSupervision is enabled but no spawnSupervised seam is wired; running the subagent in-process')
    }
    try {
      result = await loopAgentSteps({
        ...withDefaults,
        onResponseChunk,
        // Don't propagate parent's image content to subagents.
        // If subagents need to see images, they get them through includeMessageHistory,
        // not by creating new image-containing messages for their prompts.
        content: undefined,
        // Same fallback contract as the supervised branch above: an unset
        // parentAgentState.runId must not leak an empty string (not a valid
        // runId) into the child's ancestorRunIds.
        ancestorRunIds: [
          ...ancestorRunIds,
          parentAgentState.runId ?? parentAgentState.agentId,
        ],
        agentType: agentTemplate.id,
      })
    } catch (error) {
      // Any subagent failure (cancellation, budget exhaustion, thrown error) must
      // still emit a finish event so the UI never shows a subagent that started
      // but never finished.
      failed = true
      const errorMessage =
        error instanceof Error ? error.message : String(error)
      const parentSignalAborted =
        (withDefaults as { signal?: AbortSignal }).signal?.aborted === true
      withDefaults.agentState.runOutcome = {
        termination: parentSignalAborted ? 'cancelled' : 'failed',
        cause: {
          code: parentSignalAborted
            ? 'parent_cancelled'
            : 'subagent_execution_error',
          message: errorMessage,
        },
      }
      withDefaults.agentState.taskAcceptance ??= { status: 'unknown' }
      onResponseChunk({
        type: 'subagent_finish',
        agentId: withDefaults.agentState.agentId,
        agentType: agentTemplate.id,
        displayName: agentTemplate.displayName,
        onlyChild: isOnlyChild,
        parentAgentId: parentAgentState.agentId,
        prompt,
        params: spawnParams,
        spawnToolCallId,
        spawnIndex,
        supervision,
        error: errorMessage,
        runOutcome: withDefaults.agentState.runOutcome,
        taskAcceptance: withDefaults.agentState.taskAcceptance,
      })
      // Only GENUINE parent/user cancellation must keep propagating so the run
      // aborts. Gate this on the PARENT signal actually being aborted — never on
      // error.name === 'AbortError'/'TimeoutError' alone. A child-internal abort
      // (an aborted sub-operation, a timed-out provider fetch, or an abort
      // raised while the settle tail processes a large set_output payload plus
      // receipt reconciliation) surfaces as an AbortError while the parent
      // signal is still live. The previous guard re-threw on the error NAME
      // regardless of the parent signal, so a mutating child (editor /
      // repair-editor) that had ALREADY committed its edits crashed the entire
      // parent turn at receipt-delivery time with 'Error executing handleSteps
      // for agent base2: The operation was aborted'. Reviewers rarely tripped it
      // because they settle a tiny attestation object fast; the long mutating
      // settle tail is what widened the window. When the parent signal is NOT
      // aborted we degrade to the structured error output below instead of
      // taking down the session.
      if (parentSignalAborted) {
        if (librarianCustody) {
          const cleanup = await finalizeLibrarianCustody(librarianCustody, undefined, { retain: false, signal: withDefaults.signal, incomplete: true })
          if (cleanup.value.cloneCustody === 'unconfirmed') {
            withDefaults.logger.warn({ agentId: withDefaults.agentState.agentId, cleanup: cleanup.value },
              'Librarian checkout cleanup remains unconfirmed after cancellation')
          }
        }
        // reliability-reviewer: cancel-rethrow-skips-librarian-clone-cleanup —
        // the cancelled/abandoned child runId must still land in the parent's
        // childRunIds chain (the journal/step-boundary spawn-intent machinery
        // keys on it) even when this catch path rethrows before the normal
        // settle tail below would have registered it.
        if (withDefaults.agentState.runId) {
          parentAgentState.childRunIds.push(withDefaults.agentState.runId)
        }
        // Cancellation disposes this child's record set: release the artifact
        // liveness registered on its behalf, so a cancelled agent cannot pin
        // up-to-1M-char artifacts the TTL sweep is entitled to reclaim. This is
        // the PRODUCTION release path the retention bookkeeping depends on.
        releaseLiveArtifactsForOwner(withDefaults.agentState.agentId)
        throw error
      }
      // Degrade instead of throwing: a re-raised error previously propagated
      // through Promise.allSettled as a rejected settlement and failed the whole
      // parent turn — including the common case where the child had already
      // committed its edits and only the final receipt delivery crashed. A
      // structured error output keeps the failure visible to the parent (the
      // spawned-output normalizer maps it to an explicit partial diagnostic;
      // covered by spawn-agent-utils-output.test.ts) without taking down the
      // session.
      result = {
        agentState: withDefaults.agentState,
        output: {
          type: 'error' as const,
          message: `Subagent ${agentTemplate.id} crashed: ${errorMessage}`,
        },
      }
    }
  } // end flag-off in-process branch (P2-T8 supervised alternative above)

  if (librarianCustody) {
    const settled = await finalizeLibrarianCustody(librarianCustody, result.output, {
      retain: spawnParams?.retainClone === true,
      signal: withDefaults.signal,
      incomplete: failed || result.agentState.runOutcome?.termination !== 'completed',
    })
    result = { ...result, output: settled }
    if (settled.value.cloneCustody === 'unconfirmed' && result.agentState.runOutcome?.termination === 'completed') {
      result.agentState.runOutcome = { termination: 'cleanup_failure', cause: {
        code: 'librarian_checkout_cleanup_unconfirmed', message: 'The host could not confirm cleanup of the owned Librarian checkout.',
      } }
    }
  }
  supervisionByState.set(result.agentState, supervision)
  if (result.supervisedReceipt) {
    // A child's wire envelope cannot choose the parent's backend report.
    result.supervisedReceipt = { ...result.supervisedReceipt, supervision }
  }
  if (!failed) {
    onResponseChunk({
      type: 'subagent_finish',
      supervision,
      agentId: result.agentState.agentId,
      agentType: agentTemplate.id,
      displayName: agentTemplate.displayName,
      onlyChild: isOnlyChild,
      parentAgentId: parentAgentState.agentId,
      prompt,
      params: spawnParams,
      spawnToolCallId,
      spawnIndex,
      runOutcome: result.agentState.runOutcome,
      taskAcceptance: result.agentState.taskAcceptance,
    })
  }

  if (result.agentState.runId) {
    parentAgentState.childRunIds.push(result.agentState.runId)
  }

  // Settle boundary JOIN, scoped to THIS settle: only the oversized-output
  // artifact writes started on behalf of this child are awaited BEFORE the
  // result leaves this function, so a receipt naming `artifactPath` is never
  // delivered while its file is still being written while a SIBLING's slow
  // write can no longer delay this receipt. The aggregate cost stays
  // max(write_i) across a fan-out instead of sum(write_i); identical content
  // still dedupes onto one content-addressed path, so siblings sharing output
  // pay one write. This is the join for BOTH settle branches: the supervised
  // branch builds its receipt (and therefore its artifact write) inside
  // `runSupervisedSubagent` and falls through to here.
  await flushOversizeArtifactWrites(result.agentState.agentId)
  // NOTE: a FAILED/degraded settle deliberately does NOT release the child's
  // artifact liveness. The degraded path still returns a receipt to the parent
  // (it degrades to a structured error instead of throwing), and that receipt
  // may name an `artifactPath` this settle just persisted; releasing here made
  // the file eligible for the very next TTL sweep while the parent was still
  // entitled to read it, and `releasedArtifactOwners` then pre-evicted EVERY
  // later pointer for that identity. Release happens only where no receipt
  // reaches the parent (the cancellations above, which rethrow).

  return { ...result, supervision }
}

/**
 * Fallback combiner for runtimes without AbortSignal.any (Node < 20, very old
 * Bun). Returns an AbortSignal that fires as soon as EITHER input signal fires.
 * Aborts with the reason from whichever signal fired first. Used only when
 * AbortSignal.any is unavailable at runtime.
 *
 * RF-2: keeps handler refs and removes the sibling listener when one signal
 * fires first to avoid lingering listeners on long-lived parent signals.
 */
export function createCombinedAbortSignal(
  a: AbortSignal,
  b: AbortSignal,
): AbortSignal & { cleanup: () => void } {
  const controller = new AbortController()
  const doAbort = (reason?: unknown) => {
    if (!controller.signal.aborted) {
      try {
        controller.abort(reason)
      } catch {
        // ignore — never let the bridge throw
      }
    }
  }
  // If either source is already aborted, abort immediately without installing
  // lingering listeners on the other (potentially long-lived) parent signal.
  if (a.aborted || b.aborted) {
    doAbort(a.aborted ? a.reason : b.reason)
    const early = controller.signal as AbortSignal & { cleanup: () => void }
    early.cleanup = () => {}
    return early
  }
  const onAbortA = () => {
    b.removeEventListener('abort', onAbortB)
    doAbort(a.reason)
  }
  const onAbortB = () => {
    a.removeEventListener('abort', onAbortA)
    doAbort(b.reason)
  }
  a.addEventListener('abort', onAbortA, { once: true })
  b.addEventListener('abort', onAbortB, { once: true })
  const signal = controller.signal as AbortSignal & { cleanup: () => void }
  signal.cleanup = () => {
    a.removeEventListener('abort', onAbortA)
    b.removeEventListener('abort', onAbortB)
  }
  return signal
}

function extractBareAgentId(ref: string): string {
  const afterSlash = ref.includes('/') ? ref.slice(ref.lastIndexOf('/') + 1) : ref
  const atIdx = afterSlash.indexOf('@')
  return atIdx === -1 ? afterSlash : afterSlash.slice(0, atIdx)
}

/**
 * Computes the minimal reachable template subset for a supervised child spawn
 * (the child's own template, the transitive closure of its `spawnableAgents`,
 * and `context-pruner` if present in the catalog) and filters both
 * `localAgentTemplates` and `fileContext.agentTemplates` to that subset.
 *
 * Leaf supervised children (editor, basher, reviewers) have no `spawnableAgents`,
 * so scoping avoids serializing ~20+ MiB of unrelated repo templates into the
 * spawn request file and avoids re-coercing dozens of unused Zod schemas on
 * every spawn.
 */
export function scopeTemplatesForSupervisedSpawn(params: {
  rootTemplate: AgentTemplate
  localAgentTemplates: Record<string, AgentTemplate>
  fileContext: ProjectFileContext
}): {
  scopedLocalAgentTemplates: Record<string, AgentTemplate>
  scopedFileContext: ProjectFileContext
} {
  const { rootTemplate, localAgentTemplates, fileContext } = params
  const byExact = new Map<string, Array<[string, AgentTemplate]>>()
  const byBare = new Map<string, Array<[string, AgentTemplate]>>()

  const addIndex = (
    map: Map<string, Array<[string, AgentTemplate]>>,
    k: string,
    entry: [string, AgentTemplate],
  ) => {
    let list = map.get(k)
    if (!list) {
      list = []
      map.set(k, list)
    }
    list.push(entry)
  }

  for (const entry of Object.entries(localAgentTemplates)) {
    const [key, tpl] = entry
    addIndex(byExact, key, entry)
    addIndex(byExact, tpl.id, entry)
    addIndex(byBare, extractBareAgentId(key), entry)
    addIndex(byBare, extractBareAgentId(tpl.id), entry)
  }

  const includedKeys = new Set<string>()
  const includedIds = new Set<string>()
  const visitedTemplates = new Set<AgentTemplate>()
  const queue: AgentTemplate[] = []

  const enqueueEntry = (key: string, tpl: AgentTemplate) => {
    includedKeys.add(key)
    includedIds.add(tpl.id)
    includedIds.add(extractBareAgentId(key))
    includedIds.add(extractBareAgentId(tpl.id))
    if (!visitedTemplates.has(tpl)) {
      visitedTemplates.add(tpl)
      queue.push(tpl)
    }
  }

  const enqueueRef = (ref: string) => {
    const exactMatches = byExact.get(ref)
    if (exactMatches) {
      for (const [k, tpl] of exactMatches) enqueueEntry(k, tpl)
    }
    const bare = extractBareAgentId(ref)
    includedIds.add(ref)
    includedIds.add(bare)
    const bareMatches = byBare.get(bare)
    if (bareMatches) {
      for (const [k, tpl] of bareMatches) enqueueEntry(k, tpl)
    }
  }

  enqueueEntry(rootTemplate.id, rootTemplate)
  enqueueRef('context-pruner')

  while (queue.length > 0) {
    const current = queue.shift()!
    for (const ref of current.spawnableAgents ?? []) {
      enqueueRef(ref)
    }
  }

  const scopedLocalAgentTemplates: Record<string, AgentTemplate> = {
    [rootTemplate.id]: rootTemplate,
  }
  for (const key of includedKeys) {
    const tpl = localAgentTemplates[key]
    if (tpl) {
      scopedLocalAgentTemplates[key] = tpl
    }
  }

  let scopedFileContext = fileContext
  if (
    fileContext &&
    fileContext.agentTemplates &&
    typeof fileContext.agentTemplates === 'object'
  ) {
    const filteredRaw: typeof fileContext.agentTemplates = {}
    for (const [key, raw] of Object.entries(fileContext.agentTemplates)) {
      const rawId =
        raw && typeof raw === 'object' && 'id' in raw && typeof raw.id === 'string'
          ? raw.id
          : undefined
      if (
        includedKeys.has(key) ||
        includedIds.has(key) ||
        includedIds.has(extractBareAgentId(key)) ||
        (rawId !== undefined &&
          (includedIds.has(rawId) ||
            includedIds.has(extractBareAgentId(rawId))))
      ) {
        filteredRaw[key] = raw
      }
    }
    scopedFileContext = {
      ...fileContext,
      agentTemplates: filteredRaw,
    }
  }

  return {
    scopedLocalAgentTemplates,
    scopedFileContext,
  }
}
