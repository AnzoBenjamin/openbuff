import { MAX_SPAWN_BATCH_SIZE } from '@codebuff/common/constants/agents'
import { endsAgentStepParam, toolNames } from '@codebuff/common/tools/constants'
import { normalizeToolInputAliases } from '@codebuff/common/tools/params/input-aliases'
import { toolParams } from '@codebuff/common/tools/list'
import { executionRefusalSchema } from '@codebuff/common/tools/params/execution-refusal'
import { recordDecisionDurabilitySchema, type RecordDecisionDurability } from '@codebuff/common/tools/params/tool/record-decision'
import { spawnAgentTypeSelectors } from '@codebuff/common/tools/params/tool/spawn-agents'
import { decodeJsonObjectString } from '@codebuff/common/util/model-payload-recovery'
import {
  detectTransportTruncation,
  describeTruncationRecovery,
  MAX_TRUNCATION_RECOVERY_BYTES,
  normalizeSpawnAgentList,
  parseJsonBounded,
  parseJsonStringWithRepair,
  postEditCapabilitiesPartSchema,
  PAYLOAD_TRUNCATED_ERROR_CODE,
  TRANSACTION_EDIT_TYPES,
  tryRecoverTruncatedToolArguments,
} from '@codebuff/common/tools/params/utils'
import {
  buildNativeToolResultErrorOutputV1,
  buildReadFilesResultV1,
  commitReceiptV1Schema,
  editTransactionRejectionSchema,
  fileMutationResultV1Schema,
  mutationResultExceedsCheapBoundsV1,
  nativeToolResultErrorOutputV1Schema,
  reconcileFileMutationResultV1,
  type ReadFilesItemV1,
} from '@codebuff/common/tools/results/filesystem'
import {
  getToolMetadata,
  removedToolNames,
} from '@codebuff/common/tools/metadata'
import { isAbortError } from '@codebuff/common/util/error'
import { resolveProjectRootOrEmpty } from '@codebuff/common/util/file'
import { jsonToolResult, userMessage } from '@codebuff/common/util/messages'
import { withSystemTags } from '../util/messages'
import {
  decodeReadCapabilityToken,
  readCapabilityMatchesScope,
} from '@codebuff/common/util/content-hash'
import { reanchorRawReadCapability } from '@codebuff/common/util/byte-text'
import { rawReadBasesMatch } from '@codebuff/common/util/raw-read-basis'
import {
  classifyActionOutput,
  hashActionInput,
} from '@codebuff/common/util/action-outcomes'
import { retainScopedAuditToolReceipt } from '@codebuff/common/util/audit-receipt'
import type { ActionOutcome } from '@codebuff/common/types/run-outcome'
import type { JSONObject } from '@codebuff/common/types/json'
import { withWriterMutationConstraint } from '@codebuff/common/types/writer-mutation-authority'
import {
  isExternalReadPath,
  isOwnedTempPath,
  resolveProjectPath,
  resolveProjectPathForRead,
} from '@codebuff/common/util/project-path-containment'
import { hasFilesystemSandbox } from '@codebuff/common/util/filesystem-sandbox'
import { generateCompactId } from '@codebuff/common/util/string'
import { cloneDeep } from 'lodash'
import z from 'zod/v4'
import * as path from 'path'
import { realpathSync } from 'node:fs'

import { getMCPToolData } from '../mcp'
import { evaluatePlaybookGate } from '../memory/playbook-gate'
import { reportPlaybookGateOutcome } from '../memory/playbook-outcome-reporter'
import {
  createSessionEvidenceLog,
  recordSessionEvidence,
  recordSessionValidationEvidence,
} from '../memory/session-evidence-log'
import {
  correlateCompliedAfterBlock,
  recordSessionGateOutcome,
  sessionGateHistoryFor,
} from '../memory/session-gate-history'
import {
  getModelSpawnCatalog,
  getPublishedDirectSpawnTarget,
  getPublishedGenericSpawnSelectors,
  resolveModelSpawnCatalog,
  spawnSelectorOmissionDiagnostic,
} from '../templates/prompts'
import type { ModelSpawnCatalog } from '../templates/prompts'
import { isContextPrunerAgentId } from '../util/context-pruner-identity'
import { getEffectiveAgentToolNames } from '../util/agent-tool-names'
import {
  normalizeScopedToolPath,
  scopePatternMatches,
} from '../util/filesystem-scope'
import {
  formatValidationIssues,
  type ValidationIssue,
} from '../util/format-validation-issues'
import { formatValueForError } from '../util/format-value'
import { isSelectorlessRead } from './read-files-recovery'
import { lifecycleTagsForToolResult } from '../util/tool-result-lifecycle'
import { codebuffToolHandlers } from './handlers/list'
import { getAvailableToolTiers } from './handlers/tool/base2-tool-disclosure'
import {
  beginRenderUIDelivery,
  pendingRenderUIDelivery,
} from './handlers/tool/render-ui'
import { checkPlanModeToolCall } from './plan-mode-guard'
import {
  bindWriterMutation,
  getWriterCeiling,
  isScopedWriterTool,
  WRITER_SCOPE_ERROR,
} from '../util/writer-scope'
import {
  getProgrammaticSpawnPolicy,
  getSpawnAgentIdentityName,
  SpawnTargetResolutionError,
  toolNotAgentError,
  validateAgentInput,
  validateAndGetAgentTemplate,
  type ResolvedSpawnTarget,
} from './handlers/tool/spawn-agent-utils'
import type { SpawnAgentReport } from './handlers/tool/spawn-agents'
import {
  bufferToolEvidenceForStep,
  recordToolEvidenceInTaskMemory,
} from '../util/task-memory'
import { realClock } from '@codebuff/common/deps/real-runtime-deps'
import {
  assertExternalToolInputSchema,
  projectZodSchema,
  type JsonSchema,
} from '@codebuff/common/util/json-schema'
import {
  ensureZodSchema,
  getAdvertisedExternalToolDefinitions,
} from './prompts'

import { applyHostWorkspaceState, findExecutionRefusal, recordExecutionRefusal } from '../util/execution-recovery'
import type { AgentTemplate } from '../templates/types'
import type { CodebuffToolHandlerFunction } from './handlers/handler-function-type'
import type { FileProcessingState } from './handlers/tool/write-file'
import type { SessionEvidenceLog } from '../memory/session-evidence-log'
import type { ToolName } from '@codebuff/common/tools/constants'
import type {
  ClientToolCall,
  ClientToolName,
  CodebuffToolCall,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'
import type {
  AgentRuntimeDeps,
  AgentRuntimeScopedDeps,
  JournalEvent,
  JournalWriter,
  NativeToolObservation,
} from '@codebuff/common/types/contracts/agent-runtime'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { MemoryPlaybook, ValidationEvidenceContext } from '@codebuff/common/types/memory-playbook'
import type { PlaybookApplicabilityContext } from '@codebuff/common/util/playbook-applicability'
import type { PlaybookTerminalAction } from '../memory/playbook-gate'
import type { ToolMessage } from '@codebuff/common/types/messages/codebuff-message'
import type { ToolResultOutput } from '@codebuff/common/types/messages/content-part'
import type { ProviderMetadata } from '@codebuff/common/types/messages/provider-metadata'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type {
  AgentState,
  Subgoal,
} from '@codebuff/common/types/session-state'
import type {
  CustomToolDefinitions,
  ProjectFileContext,
} from '@codebuff/common/util/file'
import type { ToolCallPart, ToolSet } from 'ai'
import type { LanguageModelV2StreamPart } from '@ai-sdk/provider'
import { getReadFilesSelectorRepairStats } from '@codebuff/common/tools/params/tool/read-files'

export type CustomToolCall = {
  toolName: string
  input: Record<string, unknown>
} & Omit<ToolCallPart, 'type'>

export type ToolCallError = {
  toolName?: string
  input: unknown
  error: string
  formattedInput?: string
  validationIssues?: Array<{ code: string; path: Array<string | number> }>
} & Pick<CodebuffToolCall, 'toolCallId'>

function makeAbortableBarrier(
  barrier: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(
      new DOMException(
        signal.reason instanceof Error ? signal.reason.message : 'Aborted',
        'AbortError',
      ),
    )
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (callback: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      callback()
    }
    const onAbort = () =>
      finish(() =>
        reject(
          new DOMException(
            signal.reason instanceof Error ? signal.reason.message : 'Aborted',
            'AbortError',
          ),
        ),
      )
    signal.addEventListener('abort', onAbort, { once: true })
    barrier.then(
      () => finish(resolve),
      (error) => finish(() => reject(error)),
    )
  })
}

// MIGRATION NOTE (spawn-failure errorMessage contract): the per-agent
// `errorMessage` intentionally no longer embeds the underlying handler error
// message. It used to be `Agent spawn failed: <error message>`; that format
// was retired because the raw handler error can carry internal detail that
// should not be echoed into agent-visible tool output. The contract uses a
// static safe string that distinguishes recognized validation failures from
// other handler failures, plus an optional sanitized
// per-agent `recoveryHint` derived only from the safe prefix of a
// validateAgentInput message (formatValidationIssues + exact params contract
// + Recovery:); the raw `Original params/prompt value` section and any
// non-validation internals are never echoed. The underlying error is still
// logged via logger.warn at the call site in executeToolCall. Do not
// reintroduce the interpolated format, and do not pin it in tests.
const SPAWN_HANDLER_FAILURE_MESSAGE =
  'Agent spawn failed because the handler could not validate the request.'
const SPAWN_HANDLER_EXECUTION_FAILURE_MESSAGE =
  'Agent spawn failed while processing the request. The underlying error was logged.'

const SPAWN_RECOVERY_HINT_MAX_CHARS = 2_000

function extractSanitizedSpawnRecoveryHint(error: unknown): string | undefined {
  const candidate: unknown =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : undefined
  // Normalize to a primitive string before any sanitizing. String() unboxes a
  // boxed String while preserving already-sanitized content; primitives hit
  // sanitizeJsonToolResultValue's early return, while boxed/non-primitive
  // values would take its object/toJSON branch and serialize as {}.
  const raw =
    typeof candidate === 'string'
      ? candidate
      : candidate instanceof String
        ? String(candidate)
        : undefined
  if (typeof raw !== 'string' || !raw) return undefined
  // Only validation-shaped messages are eligible; any other handler
  // internal (bridge failures, stack traces) stays log-only. The allowlist
  // also recognizes raw Zod-shaped validation text — a leading `Validation
  // failed`, the `expected X, received Y` pair, `Unrecognized key`, `Too
  // small`/`Too big`, and `Required` — so an issue dump is not silently
  // downgraded to the static failure string. This stays a message-TEXT
  // fallback only: the authoritative structural channel is
  // extractSpawnValidationIssues, which needs no text match at all.
  const isValidationHint =
    /Invalid (params|prompt) for agent|Editor agent requires|Invalid (versioned )?handoff|repair-editor requires|Missing required:|Exact params contract|Recovery:|^Validation failed|expected |received |Unrecognized key|Too small|Too big|Required/.test(
      raw,
    )
  if (!isValidationHint) return undefined
  let sanitized = raw
    .split('\n\nOriginal params value:')[0]
    .split('\n\nOriginal prompt value:')[0]
    .split('Original params value:')[0]
    .split('Original prompt value:')[0]
  sanitized = sanitized
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!sanitized) return undefined
  if (sanitized.length > SPAWN_RECOVERY_HINT_MAX_CHARS) {
    sanitized = `${sanitized.slice(0, SPAWN_RECOVERY_HINT_MAX_CHARS).trimEnd()}...[truncated]`
  }
  // String() is the identity on the already-sanitized primitive and unboxes
  // any boxed form, so the hint reaching jsonToolResult is always a primitive
  // string (preserved verbatim by sanitizeJsonToolResultValue's early return).
  return String(sanitized)
}

const SPAWN_VALIDATION_ISSUE_MAX_CHARS = 300
const SPAWN_VALIDATION_ISSUE_MAX_COUNT = 20

// Bounded, sanitized rendering of one Zod issue path segment or message. The
// same treatment the recovery hint gets: strip control characters, collapse
// whitespace, trim, and cap the length so a pathological issue string can
// never blow up the parent-visible payload.
function sanitizeSpawnValidationIssueText(value: string): string {
  let sanitized = value
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (sanitized.length > SPAWN_VALIDATION_ISSUE_MAX_CHARS) {
    sanitized = `${sanitized.slice(0, SPAWN_VALIDATION_ISSUE_MAX_CHARS).trimEnd()}...[truncated]`
  }
  return sanitized
}

/**
 * Second, ORTHOGONAL spawn diagnostic channel: extract a bounded, sanitized
 * issue list from a Zod-shaped validation error via duck typing.
 *
 * Deliberately independent of extractSanitizedSpawnRecoveryHint's
 * message-text allowlist: spawn params actually fail as a Zod issue LIST, and
 * the allowlist only sees the rendered message text (or nothing at all), so a
 * parent used to receive the static failure string with zero indication of
 * which field was wrong. Detection is structural (an `issues` array), so no
 * `zod` import is needed here.
 *
 * Safety: only structural schema paths and issue messages are surfaced —
 * never raw params/prompt values, never a stack trace.
 */
function extractSpawnValidationIssues(
  error: unknown,
): Array<{ path: string; message: string }> | undefined {
  if (
    !error ||
    typeof error !== 'object' ||
    !Array.isArray((error as { issues?: unknown }).issues)
  ) {
    return undefined
  }
  const extracted: Array<{ path: string; message: string }> = []
  for (const issue of (error as { issues: unknown[] }).issues) {
    if (extracted.length >= SPAWN_VALIDATION_ISSUE_MAX_COUNT) break
    if (!issue || typeof issue !== 'object') continue
    const record = issue as { path?: unknown; message?: unknown }
    if (typeof record.message !== 'string') continue
    const message = sanitizeSpawnValidationIssueText(record.message)
    if (!message) continue
    const path = Array.isArray(record.path)
      ? sanitizeSpawnValidationIssueText(record.path.join('.'))
      : ''
    extracted.push({ path, message })
  }
  return extracted.length > 0 ? extracted : undefined
}

// Static truncation hint for a serialized `agents` payload the classifier
// flagged as structurally incomplete (unbalanced JSON). The truncation
// signature is shared by two distinct causes — a genuine transport cut AND a
// malformed payload with missing/mismatched closers — so the hint states both
// recovery routes instead of asserting a shape error is impossible. Static
// text only — no payload values are interpolated (the same safety rule as the
// MIGRATION NOTE above) — and far below SPAWN_RECOVERY_HINT_MAX_CHARS.
const SPAWN_TRANSPORT_TRUNCATION_HINT =
  'The serialized agents payload is structurally incomplete (unbalanced JSON — cut in transport, or missing/mismatched closers). If it was cut, resending the identical payload will fail identically: re-emit with fewer agents per batch or a more compact handoff. If the JSON is malformed, fix the structure per the issues above.'

// One bounded clarifying sentence appended to an EXISTING recoveryHint when
// the stringified `agents` array was already auto-decoded by the preprocess
// layer (the spawn then failed for a different reason). Never used to
// fabricate a hint on its own.
const SPAWN_STRINGIFIED_DECODED_NOTE =
  'Note: a stringified agents array is auto-decoded before validation and is not itself a failure cause — the issues above are the real cause.'

// Bounds mirroring repairCommaSplitFragments in common: beyond these ceilings
// the fragment array is almost certainly a genuinely malformed payload, so
// the classifier fails closed (no signal) instead of doing unbounded
// join/scan work on a pathological array.
const MAX_TRUNCATION_FRAGMENT_COUNT = 256
const MAX_TRUNCATION_REJOINED_LENGTH = 65_536

/**
 * Bounded, fail-closed classification of the RAW `agents` field for the
 * handler-failure output. Distinguishes the two serialized-payload cases the
 * static failure string cannot speak to:
 *  - 'transport-truncated': structurally incomplete serialized JSON — either
 *    a string carrying the truncation signature, or a comma-split fragment
 *    array whose rejoined form carries it (mirrors
 *    repairCommaSplitFragments in common). The signature is shared by a
 *    genuine transport cut AND a malformed payload with missing/mismatched
 *    closers, and the classifier cannot tell the two apart, so the failure
 *    output keeps any error-derived zod guidance and appends the honest
 *    truncation classification instead of asserting a shape error is
 *    impossible.
 *  - 'stringified-decoded': a stringified array the preprocess layer already
 *    auto-decoded, so the spawn failed for a DIFFERENT reason.
 * Every other shape — non-string/non-array values, arrays with non-string
 * entries, and the absent-agents fallback — returns undefined.
 * detectTransportTruncation and parseJsonBounded are fail-safe and the shape
 * guards return early, so this never throws.
 */
function classifySerializedSpawnAgentsPayload(
  rawAgents: unknown,
): 'transport-truncated' | 'stringified-decoded' | undefined {
  if (typeof rawAgents === 'string') {
    if (detectTransportTruncation(rawAgents)) return 'transport-truncated'
    if (Array.isArray(parseJsonBounded(rawAgents))) {
      return 'stringified-decoded'
    }
    return undefined
  }
  if (
    Array.isArray(rawAgents) &&
    rawAgents.length <= MAX_TRUNCATION_FRAGMENT_COUNT &&
    rawAgents.every((entry) => typeof entry === 'string')
  ) {
    // Requiring EVERY entry to be a string plus a truncation signature on the
    // rejoined form keeps legitimate string arrays (prompts-style prose,
    // bracket-prefixed labels) unclassified: detectTransportTruncation
    // rejects balanced payloads. The would-be joined length is computed
    // arithmetically BEFORE joining — sum of entry lengths plus one
    // separator byte per gap — so join() only ever allocates a string
    // already known to be within MAX_TRUNCATION_REJOINED_LENGTH and a
    // pathological all-string fragment array cannot force a megabyte-scale
    // allocation before the cap rejects it (fail closed, no signal).
    let joinedLength = rawAgents.length - 1
    for (const entry of rawAgents) {
      joinedLength += entry.length
      if (joinedLength > MAX_TRUNCATION_REJOINED_LENGTH) return undefined
    }
    const rejoined = rawAgents.join(',')
    if (detectTransportTruncation(rejoined)) {
      return 'transport-truncated'
    }
  }
  return undefined
}

export function buildSpawnAgentsHandlerFailureOutput(
  input: unknown,
  // Retained for call-site symmetry with the generic failure-output builder
  // and for logging at the call site; only its sanitized validation prefix
  // (see extractSanitizedSpawnRecoveryHint) reaches agent-visible output.
  error: unknown,
  preflightRejections?: ReadonlyMap<number, SpawnAgentReport>,
): CodebuffToolOutput<'spawn_agents'> {
  const inputRecord =
    input && typeof input === 'object'
      ? (input as Record<string, unknown>)
      : undefined
  const agents =
    inputRecord && Array.isArray(inputRecord.agents) ? inputRecord.agents : []
  // RAW agents value (pre-array-coercion): the serialized-payload classifier
  // needs the original string / fragment-array shape, which the array coercion
  // above discards. undefined when the input has no agents field, in which
  // case the classifier no-ops.
  const rawAgents = inputRecord ? inputRecord.agents : undefined
  const payloadClassification = classifySerializedSpawnAgentsPayload(rawAgents)
  const recoveryHint = extractSanitizedSpawnRecoveryHint(error)
  const validationIssues = extractSpawnValidationIssues(error)
  const isValidationFailure =
    recoveryHint !== undefined ||
    validationIssues !== undefined ||
    payloadClassification === 'transport-truncated'

  // A comma-split fragment array classified as transport-truncated is ONE
  // serialized payload tokenized on commas: mapping per fragment would emit
  // N indistinguishable 'unknown'-typed reports each carrying the identical
  // hint (O(fragments) bloat), so emit EXACTLY ONE report for the whole
  // payload. Normal agent arrays and the decoded stringified case keep one
  // report per entry.
  const reportSources: unknown[] =
    payloadClassification === 'transport-truncated' && Array.isArray(rawAgents)
      ? [{}]
      : agents.length > 0
        ? agents
        : [{}]
  const reports = reportSources.map((agent, spawnIndex): JSONObject => {
    const rejection = preflightRejections?.get(spawnIndex)
    if (rejection) return rejection
    const agentType =
      agent &&
      typeof agent === 'object' &&
      typeof (agent as Record<string, unknown>).agent_type === 'string'
        ? String((agent as Record<string, unknown>).agent_type)
        : 'unknown'
    // The per-agent value is assembled additively so an ABSENT channel never
    // puts an `undefined` into the JSON payload (jsonToolResult<T extends
    // JSONValue> requires concrete values). `errorMessage` is a static safe
    // classification; diagnostic channels appear only when they have data.
    const value: JSONObject = {
      errorMessage: isValidationFailure
        ? SPAWN_HANDLER_FAILURE_MESSAGE
        : SPAWN_HANDLER_EXECUTION_FAILURE_MESSAGE,
      ...(preflightRejections && {
        status: isValidationFailure ? 'rejected' : 'failed',
        errorCode: isValidationFailure ? 'spawn_preflight_failed' : 'spawn_handler_failed',
      }),
    }
    if (typeof recoveryHint === 'string' && recoveryHint.length > 0) {
      // String() is the identity on the already-sanitized primitive and keeps
      // the property typed as string (not string|undefined).
      value.recoveryHint = String(recoveryHint)
    }
    if (payloadClassification === 'transport-truncated') {
      // Unbalanced JSON is the shared root cause: the payload was either cut
      // in transport or is genuinely malformed with missing/mismatched
      // closers, and the classifier cannot tell the two apart. `truncated`
      // stays the structural-incompleteness marker in both sub-cases, and an
      // error-derived hint is never discarded — its zod guidance is exactly
      // what fixes a malformed payload. Like the stringified-decoded branch
      // below, the BASE hint is capped (never the combined string) so the
      // appended truncation hint always survives in full within
      // SPAWN_RECOVERY_HINT_MAX_CHARS; only an error that produced no hint
      // falls back to the truncation hint alone. errorMessage and
      // validationIssues keep their existing contracts.
      value.truncated = true
      if (typeof recoveryHint === 'string' && recoveryHint.length > 0) {
        const truncationBudget =
          SPAWN_RECOVERY_HINT_MAX_CHARS -
          SPAWN_TRANSPORT_TRUNCATION_HINT.length -
          1
        const base =
          recoveryHint.length > truncationBudget
            ? `${recoveryHint
                .slice(0, truncationBudget - '...[truncated]'.length)
                .trimEnd()}...[truncated]`
            : recoveryHint
        value.recoveryHint = `${base} ${SPAWN_TRANSPORT_TRUNCATION_HINT}`
      } else {
        value.recoveryHint = SPAWN_TRANSPORT_TRUNCATION_HINT
      }
    } else if (
      payloadClassification === 'stringified-decoded' &&
      typeof recoveryHint === 'string' &&
      recoveryHint.length > 0
    ) {
      // The preprocess layer already auto-decoded the stringified array, so
      // stringification is NOT the failure cause. Append one bounded
      // clarifying sentence to the existing hint (never fabricate a hint
      // when the error produced none). The BASE hint is capped, never the
      // combined string: extractSanitizedSpawnRecoveryHint can already
      // return a hint at exactly SPAWN_RECOVERY_HINT_MAX_CHARS, and capping
      // the combination would slice the appended sentence off in precisely
      // the long-zod-issue case it exists for. Reserving the note's own
      // length plus its separator (and the truncation marker when the base
      // is cut) keeps the combined hint within the same bound while the
      // note always survives in full.
      const noteBudget =
        SPAWN_RECOVERY_HINT_MAX_CHARS -
        SPAWN_STRINGIFIED_DECODED_NOTE.length -
        1
      const base =
        recoveryHint.length > noteBudget
          ? `${recoveryHint.slice(0, noteBudget - '...[truncated]'.length).trimEnd()}...[truncated]`
          : recoveryHint
      value.recoveryHint = `${base} ${SPAWN_STRINGIFIED_DECODED_NOTE}`
    }
    if (validationIssues) {
      value.validationIssues = validationIssues.map((issue) => ({
        path: issue.path,
        message: issue.message,
      }))
    }
    return {
      agentType,
      agentName: agentType,
      value,
      ...(preflightRejections && { spawnIndex }),
    }
  })

  return jsonToolResult(reports) as CodebuffToolOutput<'spawn_agents'>
}

const GIT_COMMITTER_WITHHELD_MESSAGE =
  'git-committer withheld: GATE: PENDING (need GATE: PASSED / phase=final_response_allowed). End your turn; do not retry or predict gate progress. Spawn git-committer once after GATE: PASSED.'

/**
 * The playbook gate's per-session evidence ledger, held additively on agent
 * state. Created on first use so a session that never sees a playbook (or never
 * records an eligible tool) never allocates one. The ledger identity is stable
 * for the session, which is what lets the gate see evidence recorded on an
 * earlier step.
 */
function sessionEvidenceLogFor(agentState: AgentState): SessionEvidenceLog {
  const state = agentState as AgentState & {
    sessionEvidenceLog?: SessionEvidenceLog
  }
  state.sessionEvidenceLog ??= createSessionEvidenceLog()
  return state.sessionEvidenceLog
}

/**
 * True when a tool result payload carries a terminal failure. The result
 * contract has no single error field: native failures publish a json part with
 * an `errorMessage` string (see buildNativeToolResultErrorOutputV1), so any such
 * part marks the call as not-successful and it is never recorded as evidence.
 */
function outputCarriesToolError(output: readonly unknown[]): boolean {
  return output.some((part) => {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return false
    const record = part as Record<string, unknown>
    if (record.type !== 'json') return false
    const value = record.value
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return false
    return typeof (value as Record<string, unknown>).errorMessage === 'string'
  })
}

/**
 * Append one successful tool invocation to the session's playbook-gate evidence
 * ledger (see ../memory/session-evidence-log.ts).
 *
 * Deliberately narrow: only `run_terminal_command` with a string `command` is
 * recorded as legacy `toolSucceeded` evidence. This never manufactures a
 * validation receipt: only the trusted host registry can attest validation.
 * A result carrying an `errorMessage`
 * is a failure and records nothing, so a broken command can never satisfy a
 * playbook.
 *
 * Call site: the single post-dispatch output-finalization block in
 * `executeToolCall` (immediately after `toolResults.push(toolResult)`), which
 * runs exactly once per executed tool call with the validated output.
 */
export function recordToolEvidence<T extends ToolName>(params: {
  agentState: AgentState
  toolName: T
  input: Record<string, unknown>
  output: CodebuffToolOutput<T>
  /** Injected by executeToolCall so evidence timing is replayable in tests. */
  atMs?: number
}): void {
  const { agentState, toolName, input, output, atMs = realClock.now() } = params
  if (toolName !== 'run_terminal_command') return
  if (outputCarriesToolError(output)) return
  recordSessionEvidence(sessionEvidenceLogFor(agentState), {
    toolName,
    ...(typeof input.command === 'string'
      ? { commandText: input.command }
      : {}),
    atMs,
  })
}

export function normalizeNativeToolOutput<T extends ToolName>(params: {
  toolName: T
  toolCallId: string
  output: CodebuffToolOutput<T>
  canonicalReceipt?: unknown
  capabilityScope?: { projectId: string; runId: string }
  confirmedPostEditAnchorsByPath?: FileProcessingState['confirmedPostEditAnchorsByPath']
}):
  | { valid: true; output: CodebuffToolOutput<T>; issues: [] }
  | {
      valid: false
      output: CodebuffToolOutput<T>
      issues: ReadonlyArray<{ message: string }>
    } {
  const canonicalHandlerFailure = params.output.some((part) => {
    if (part.type !== 'json' || !part.value || typeof part.value !== 'object') {
      return false
    }
    const value = part.value as Record<string, unknown>
    const lifecycle = value.lifecycle
    return (
      value.kind === 'native_tool_result_error' &&
      value.version === 1 &&
      lifecycle !== null &&
      typeof lifecycle === 'object' &&
      (lifecycle as Record<string, unknown>).callId === params.toolCallId &&
      (lifecycle as Record<string, unknown>).state === 'failed'
    )
  })
  if (canonicalHandlerFailure && params.output.length === 1) {
    return { valid: true, output: params.output, issues: [] }
  }
  const oversizedMutationResult =
    getToolMetadata(params.toolName).resultContract === 'mutation_v1' &&
    params.output.some(
      (part) =>
        part.type === 'json' && mutationResultExceedsCheapBoundsV1(part.value),
    )
  if (oversizedMutationResult) {
    return {
      valid: false,
      output: buildNativeToolResultErrorOutputV1({
        toolName: params.toolName,
        callId: params.toolCallId,
        issueCount: 1,
        message:
          'The native mutation result exceeded bounded action, capability, or content limits. No mutation authority was accepted.',
      }) as CodebuffToolOutput<T>,
      issues: [{ message: 'mutation result exceeded cheap input bounds' }],
    }
  }
  const parsed = toolParams[params.toolName].outputSchema.safeParse(
    params.output,
  )
  if (parsed.success) {
    if (getToolMetadata(params.toolName).resultContract === 'mutation_v1') {
      const supplemental =
        params.output.length === 2
          ? postEditCapabilitiesPartSchema.safeParse(params.output[1])
          : undefined
      if (supplemental?.success) {
        const receipt = commitReceiptV1Schema.safeParse(params.canonicalReceipt)
        const first = params.output[0]
        const mutation = fileMutationResultV1Schema.safeParse(
          first?.type === 'json' ? first.value : undefined,
        )
        const scope = params.capabilityScope
        const authorityMatches =
          receipt.success &&
          receipt.data.status === 'committed' &&
          receipt.data.callId === params.toolCallId &&
          mutation.success &&
          mutation.data.outcome === 'applied' &&
          receipt.data.operationId === mutation.data.operationId &&
          scope !== undefined &&
          supplemental.data.value.postEditCapabilities.every((capability) => {
            const decoded = decodeReadCapabilityToken(capability.readCapability)
            if (
              typeof decoded === 'string' ||
              decoded.tokenVersion !== 'v4' ||
              decoded.rawBasis?.scope !== 'whole'
            )
              return false
            const rawHash = decoded.rawBasis.documentRawHash
            if (
              !readCapabilityMatchesScope(decoded, {
                ...scope,
                path: capability.path,
              }) ||
              receipt.data.finalHashes[capability.path] !== rawHash
            )
              return false
            const receiptActions = receipt.data.actions.filter(
              (action) =>
                action.status === 'committed' &&
                (action.destinationPath ?? action.path) === capability.path &&
                action.afterHash === rawHash,
            )
            for (const receiptAction of receiptActions) {
              const handlerActions = mutation.data.actions.filter(
                (action) =>
                  action.index === receiptAction.index &&
                  action.actionId === receiptAction.actionId &&
                  action.action === receiptAction.action &&
                  action.path === receiptAction.path &&
                  action.destinationPath === receiptAction.destinationPath &&
                  action.beforeHash === receiptAction.beforeHash &&
                  action.afterHash === receiptAction.afterHash,
              )
              if (handlerActions.length !== 1) continue
              const content = handlerActions[0]!.afterContent
              if (content !== undefined) {
                if (
                  reanchorRawReadCapability({ content, capability: decoded }).ok
                )
                  return true
                continue
              }
              // A bounded result can omit afterContent. The coordinator has
              // already verified its exact prepared bytes and minted this
              // local anchor; handler output cannot supply that trusted state.
              const anchor =
                params.confirmedPostEditAnchorsByPath?.[capability.path]
              if (
                anchor?.readCapability === capability.readCapability &&
                anchor.projectId === scope.projectId &&
                anchor.runId === scope.runId &&
                anchor.startLine === 1 &&
                anchor.endLine === decoded.endLine &&
                decoded.startLine === 1 &&
                anchor.contentHash === decoded.hash &&
                rawReadBasesMatch(anchor.rawBasis, decoded.rawBasis)
              )
                return true
            }
            return false
          })
        if (!authorityMatches) {
          return {
            valid: false,
            output: buildNativeToolResultErrorOutputV1({
              toolName: params.toolName,
              callId: params.toolCallId,
              issueCount: 1,
              message:
                'Post-edit capabilities lack matching canonical receipt and issuer evidence.',
            }) as CodebuffToolOutput<T>,
            issues: [
              {
                message:
                  'post-edit authority did not match the canonical committed after-state',
              },
            ],
          }
        }
      }
      const mutationPart = params.output.find(
        (part) =>
          part.type === 'json' &&
          fileMutationResultV1Schema.safeParse(part.value).success,
      )
      if (mutationPart?.type === 'json') {
        const mutation = fileMutationResultV1Schema.parse(mutationPart.value)
        const reconciled = reconcileFileMutationResultV1({
          lifecycle: {
            kind: 'tool_lifecycle',
            version: 1,
            callId: params.toolCallId,
            sequence: 0,
            state: 'succeeded',
          },
          operationId: mutation.operationId,
          handlerResult: mutation,
          receipt: params.canonicalReceipt,
          capabilityScope: params.capabilityScope,
        })
        // Unlike an ordinary unconfirmed result, this projection can certify
        // disk effects. The embedded receipt alone must not authorize them.
        const verifiedAcknowledgementPending =
          reconciled.mutation.authorityReceipt?.status ===
          'acknowledgement_pending'
        if (
          reconciled.mutation.outcome === 'unconfirmed' &&
          (mutation.outcome !== 'unconfirmed' ||
            (mutation.authorityReceipt?.status === 'acknowledgement_pending' &&
              !verifiedAcknowledgementPending))
        ) {
          return {
            valid: false,
            output: jsonToolResult(
              reconciled.mutation,
            ) as CodebuffToolOutput<T>,
            issues: [
              {
                message:
                  'mutation result lacked canonical receipt evidence for the active tool call',
              },
            ],
          }
        }
        if (
          reconciled.mutation.outcome !== 'unconfirmed' ||
          verifiedAcknowledgementPending
        ) {
          return {
            valid: true,
            output: [
              ...jsonToolResult(reconciled.mutation),
              ...(supplemental?.success ? [supplemental.data] : []),
            ] as CodebuffToolOutput<T>,
            issues: [],
          }
        }
      }
      const canonical = params.output.some((part) => {
        if (part.type !== 'json') return false
        const mutation = fileMutationResultV1Schema.safeParse(part.value)
        return mutation.success && mutation.data.outcome === 'unconfirmed'
      })
      if (!canonical) {
        const mismatchedCanonical = params.output.some(
          (part) =>
            part.type === 'json' &&
            fileMutationResultV1Schema.safeParse(part.value).success,
        )
        if (mismatchedCanonical) {
          return {
            valid: false,
            output: jsonToolResult(
              fileMutationResultV1Schema.parse({
                kind: 'file_mutation_result',
                version: 1,
                operationId: `${params.toolCallId}:unconfirmed`,
                outcome: 'unconfirmed',
                actions: [],
                authorityTier: null,
                errors: [
                  {
                    code: 'malformed_result',
                    message:
                      'Canonical mutation receipt did not correlate to the active tool call.',
                    retryable: false,
                    recovery: 'fix_result',
                  },
                ],
                freshCapabilities: [],
              }),
            ) as CodebuffToolOutput<T>,
            issues: [
              {
                message: 'mutation receipt callId did not match the tool call',
              },
            ],
          }
        }
        const diagnosticRecords = params.output
          .filter((part) => part.type === 'json')
          .map((part) => part.value)
          .filter(
            (value) =>
              value !== null &&
              typeof value === 'object' &&
              !Array.isArray(value),
          ) as Record<string, unknown>[]
        const diagnostic =
          diagnosticRecords.find(
            (value) => typeof value.errorMessage === 'string',
          ) ?? diagnosticRecords[0]
        const message =
          typeof diagnostic?.errorMessage === 'string'
            ? diagnostic.errorMessage
            : 'Legacy mutation output was accepted but could not be authority-verified.'
        const path =
          typeof diagnostic?.file === 'string'
            ? diagnostic.file
            : typeof diagnostic?.path === 'string'
              ? diagnostic.path
              : undefined
        const patch =
          typeof diagnostic?.patch === 'string'
            ? diagnostic.patch
            : typeof diagnostic?.unifiedDiff === 'string'
              ? diagnostic.unifiedDiff
              : undefined
        const operationId = `${params.toolCallId}:legacy`
        const hasError = typeof diagnostic?.errorMessage === 'string'
        const rejection = params.toolName === 'edit_transaction' && hasError
          ? editTransactionRejectionSchema.safeParse(diagnostic)
          : undefined
        const details = rejection?.success ? rejection.data : undefined
        const error = {
          code: details?.errorCode === 'stale_capability' || details?.errorCode === 'fresh_read_required'
            ? 'stale_read' as const
            : details?.errorCode === 'no_match' || details?.errorCode === 'occurrence_not_found'
              ? 'no_match' as const
              : 'application_rejected' as const,
          message,
          retryable: true,
          ...(details?.requiresFreshRead === undefined ? {} : { requiresFreshRead: details.requiresFreshRead }),
          recovery: details?.requiresFreshRead || details?.recovery?.requiresFreshRead
            ? 'read_again' as const
            : params.toolName === 'edit_transaction'
              ? 'change_edit_strategy' as const
              : 'read_again' as const,
        }
        return {
          valid: true,
          output: jsonToolResult(
            fileMutationResultV1Schema.parse({
              kind: 'file_mutation_result',
              version: 1,
              operationId,
              outcome: 'unconfirmed',
              actions: path
                ? [
                    {
                      actionId: `${operationId}:0`,
                      index: 0,
                      action: 'update',
                      path,
                      outcome: 'unconfirmed',
                      beforeHash: null,
                      afterHash: null,
                      ...(patch ? { patch } : {}),
                      ...(hasError
                        ? {
                            error,
                          }
                        : {}),
                    },
                  ]
                : [],
              authorityTier: null,
              errors: hasError ? [error] : [],
              ...details,
              freshCapabilities: [],
            }),
          ) as CodebuffToolOutput<T>,
          issues: [],
        }
      }
    }
    return { valid: true, output: params.output, issues: [] }
  }
  if (getToolMetadata(params.toolName).resultContract === 'mutation_v1') {
    const first = params.output[0]
    const raw = first?.type === 'json' ? first.value : undefined
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const record = raw as Record<string, unknown>
      const operationId =
        typeof record.operationId === 'string' ? record.operationId : undefined
      if (operationId) {
        const reconciled = reconcileFileMutationResultV1({
          lifecycle: {
            kind: 'tool_lifecycle',
            version: 1,
            callId: params.toolCallId,
            sequence: 0,
            state: 'succeeded',
          },
          operationId,
          handlerResult: raw,
          receipt: params.canonicalReceipt,
          capabilityScope: params.capabilityScope,
        })
        if (
          reconciled.mutation.outcome !== 'unconfirmed' ||
          reconciled.mutation.authorityReceipt?.status === 'acknowledgement_pending'
        ) {
          return {
            valid: false,
            output: jsonToolResult(
              reconciled.mutation,
            ) as CodebuffToolOutput<T>,
            issues: parsed.error.issues,
          }
        }
      }
    }
  }
  return {
    valid: false,
    output: buildNativeToolResultErrorOutputV1({
      toolName: params.toolName,
      callId: params.toolCallId,
      issueCount: parsed.error.issues.length,
    }) as CodebuffToolOutput<T>,
    issues: parsed.error.issues,
  }
}

const bareStringFieldRepairAllowlist: Partial<
  Record<string, readonly string[]>
> = {
  code_search: ['pattern'],
  find_files: ['prompt'],
  find_files_matching_content: ['pattern'],
  glob: ['pattern'],
  list_directory: ['path'],
  lookup_agent_info: ['agentId'],
  read_files: ['paths'],
  read_subtree: ['paths'],
  skill: ['name'],
  // spawn_agents is deliberately absent: its only top-level field `agents` is
  // an array the single-field regex can never match, and stringified-array
  // recovery already lives in normalizeSpawnAgentList plus the D21 coercion.
  spawn_agent_inline: ['agent_type', 'prompt'],
  web_search: ['query'],
}

function repairBareStringFieldObject(input: string, toolName: string): unknown {
  const allowedFields = bareStringFieldRepairAllowlist[toolName]
  if (!allowedFields) {
    return undefined
  }

  const match = input
    .trim()
    .match(
      /^\{\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*:\s*([^"{}\[\],][^{}\[\],]*)\s*\}$/,
    )
  if (!match) {
    return undefined
  }

  const [, field, rawValue] = match
  if (!allowedFields.includes(field)) {
    return undefined
  }

  const value = rawValue.trim()
  if (!value || value === 'null' || value === 'undefined') {
    return undefined
  }

  return { [field]: value }
}

// Bounded evidence about a truncated payload's recoverable prefix: byte count
// plus a capped preview. Summary metadata only — the recovered object itself is
// never used as tool-call input; it exists solely to enrich the error message.
type TruncationRecoverySummary = {
  recoveredBytes: number
  recoveredPreview: string
}

function parseStringifiedToolInput(
  input: unknown,
  toolName: string,
  providerReportedTruncation?: boolean,
): {
  input: unknown
  parseError?: string
  sawTransportTruncation?: boolean
  truncationRecovery?: TruncationRecoverySummary
  oversizedTruncationBytes?: number
} {
  let parsed = input
  let parseError: string | undefined
  let truncationRecovery: TruncationRecoverySummary | undefined
  let oversizedTruncationBytes: number | undefined

  // Some providers/models double-encode tool arguments, for example an input
  // value like "\"{\\\"path\\\":\\\"file.ts\\\"}\"". Repeated JSON.parse
  // handles that before falling back to narrow, tool-specific repairs.
  // Tracks truncation classification across the whole parse chain so the
  // stringInputError below can distinguish transport truncation from malformed.
  let sawTransportTruncation = false
  for (let i = 0; i < 3 && typeof parsed === 'string'; i++) {
    const stringInput = parsed
    try {
      parsed = parseJsonStringWithRepair(stringInput)
      parseError = undefined
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error)
      // The provider's finishReason === 'length' is authoritative: it is a KNOWN
      // max-token cut, so the JSON-parse heuristic is only the fallback used
      // when the provider reported nothing.
      if (
        providerReportedTruncation === true ||
        detectTransportTruncation(stringInput, errorMessage)
      ) {
        sawTransportTruncation = true
      }
      // Oversized cut: truncation was detected but THIS failed parse's
      // payload exceeds MAX_TRUNCATION_RECOVERY_BYTES, so recovery scanned
      // nothing and no clean-boundary resume cursor can exist. Record the
      // byte count so the error can honestly state WHY there is no cursor
      // (split the arguments) instead of leaving the model to guess between
      // a transport cut and malformed input.
      oversizedTruncationBytes =
        sawTransportTruncation &&
        stringInput.length > MAX_TRUNCATION_RECOVERY_BYTES
          ? stringInput.length
          : undefined
      // A truncated payload is NEVER silently converted into a partial tool
      // call: the recovered object is not assigned to `parsed` (the retired
      // behavior that silently dropped trailing selectors). The unparseable
      // string and the real JSON parse error are preserved so the call fails
      // closed on the stringInputError path; the recovery is EVIDENCE ONLY and
      // threads a resumable cursor (byte count + bounded preview) into the error.
      const recovery = sawTransportTruncation
        ? tryRecoverTruncatedToolArguments(stringInput)
        : undefined
      truncationRecovery = describeTruncationRecovery(recovery)
      const repairedField = repairBareStringFieldObject(stringInput, toolName)
      if (repairedField !== undefined) {
        parsed = repairedField
        parseError = undefined
      } else {
        parseError = errorMessage
      }
      break
    }
  }

  return {
    input: parsed,
    parseError,
    sawTransportTruncation,
    truncationRecovery,
    oversizedTruncationBytes,
  }
}

function detectHeredocPayload(rawInput: unknown): string | undefined {
  if (typeof rawInput !== 'string') return undefined
  if (/<<(['"]?)EOF\1/i.test(rawInput)) {
    return 'Payload was truncated in transport. If you embedded a file body or heredoc inside a basher command, split the work: create the file with write_file/edit_transaction, then run it via a short basher command.'
  }
  return undefined
}

function stringInputError(
  toolName: string,
  toolCallId: string,
  parseError?: string,
  rawInput?: unknown,
  transportTruncated = false,
  truncationRecovery?: TruncationRecoverySummary,
  oversizedTruncationBytes?: number,
): ToolCallError {
  const truncationNote = transportTruncated
    ? ` [${PAYLOAD_TRUNCATED_ERROR_CODE}] The argument payload was cut in transport — it ended mid-structure (unterminated string or unbalanced braces). This is a transport truncation, NOT a code syntax error: re-issue the same edit, ideally split so each edit's newString/content field stays well under the transport-safe band.`
    : ''
  // Resumable cursor: only ever present when truncation was detected AND a
  // clean container-close prefix was recoverable. The recovered object is never
  // applied as tool input and never echoed in full — the cursor reports only
  // its serialized byte count and the capped preview, so the caller knows how
  // much argument structure survived the cut and can continue from there.
  const cursorNote = truncationRecovery
    ? ` Resume cursor: ${truncationRecovery.recoveredBytes} bytes of leading argument structure survived the cut (capped preview, never applied: ${truncationRecovery.recoveredPreview}). Continue from where transmission cut off — re-issue the call with the arguments that follow that point, splitting them into a smaller follow-up call when needed.`
    : ''
  // No-cursor note: truncation was detected yet no clean container-close
  // prefix was recoverable, so the cursor above is absent. State WHY instead
  // of leaving the missing cursor unexplained — either the cut payload
  // exceeded the recovery scan bound (the only fix is to split the
  // arguments), or the cut landed mid-value (the whole call must be
  // re-issued). Appended after truncationNote/cursorNote so every
  // non-truncated and cursor-bearing message stays byte-identical.
  const noCursorNote =
    transportTruncated && !truncationRecovery
      ? oversizedTruncationBytes !== undefined
        ? ` The cut payload was ${oversizedTruncationBytes} bytes, beyond the ${MAX_TRUNCATION_RECOVERY_BYTES}-byte recovery scan bound, so no resume cursor is available: split the arguments so each call's largest string field stays well under that bound.`
        : ` The cut was not at a clean container boundary, so no resume cursor is available: re-issue the complete call.`
      : ''
  const parseDetails = parseError
    ? ` Parsing as JSON failed: ${parseError}. The arguments may be malformed or incomplete.${truncationNote}${cursorNote}${noCursorNote}`
    : ' Parsing succeeded, but the parsed value was still a string.'
  const heredocHint =
    toolName === 'spawn_agents' || toolName === 'basher'
      ? detectHeredocPayload(rawInput)
      : undefined
  const retryHint =
    heredocHint ??
    (toolName === 'set_output'
      ? ' Pass the result as an object directly, for example { "data": { "schemaVersion": 1, ... } }. Do not JSON.stringify the object. Keep findings and evidence compact enough to complete one tool call.'
      : ' Re-issue the tool call with the full arguments object and properly escaped string values.')
  return {
    toolName,
    toolCallId,
    input: {},
    error: `Invalid parameters for ${toolName}: expected the tool arguments to be an object, but received a string.${parseDetails}${retryHint}`,
  }
}

function repairSetOutputData(toolName: string, input: unknown): unknown {
  if (
    toolName !== 'set_output' ||
    input === null ||
    Array.isArray(input) ||
    typeof input !== 'object'
  ) {
    return input
  }
  const record = input as Record<string, unknown>
  if (typeof record.data !== 'string') return input
  const parsed = decodeJsonObjectString(record.data)
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
    return input
  }
  return { ...record, data: parsed }
}

// Narrow, fail-closed coercion for run_terminal_command scalar args that some
// providers emit as strings (e.g. { "detach": "false", "timeout_seconds": "60" }).
// Only unambiguous string scalars are coerced; anything else is left untouched
// so the strict schema still rejects it and the validation hint fires. Mirrors
// repairSetOutputData's narrow, tool-scoped, early-return style.
function repairTerminalCommandScalars(
  toolName: string,
  input: unknown,
): unknown {
  if (
    toolName !== 'run_terminal_command' ||
    input === null ||
    typeof input !== 'object' ||
    Array.isArray(input)
  ) {
    return input
  }
  const record = input as Record<string, unknown>
  let copy: Record<string, unknown> | undefined

  // detach: only the exact strings "true"/"false" coerce; "yes"/"1"/"" fail closed.
  if (record.detach === 'true') {
    copy = { ...record }
    copy.detach = true
  } else if (record.detach === 'false') {
    copy = { ...record }
    copy.detach = false
  }

  // timeout_seconds: only a strict finite integer/decimal string coerces;
  // "soon"/""/"NaN"/"Infinity"/"6e2" fail closed.
  if (typeof record.timeout_seconds === 'string') {
    const trimmed = record.timeout_seconds.trim()
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed) && Number.isFinite(Number(trimmed))) {
      copy = copy ?? { ...record }
      copy.timeout_seconds = Number(trimmed)
    }
  }

  return copy ?? input
}

// Narrow, fail-closed coercion for a stringified boolean scalar. Only the exact
// strings "true"/"false" coerce; "yes"/"1"/"" and any other value return
// undefined so the caller leaves the field untouched and the strict schema still
// rejects it (fail closed).
function coerceBooleanString(value: unknown): boolean | undefined {
  if (value === 'true') return true
  if (value === 'false') return false
  return undefined
}

// Narrow, fail-closed coercion for a stringified integer scalar. Only a strict
// integer string (/^\d+$/ after trimming) coerces; ""/"1.5"/"soon"/"NaN" return
// undefined so the caller leaves the field untouched (fail closed). When `min`
// is given, values below it also return undefined.
function coerceIntString(value: unknown, min?: number): number | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  if (min !== undefined && parsed < min) return undefined
  return parsed
}

// Generic, fail-closed, schema-driven scalar coercion for ALL native tools.
// Some providers emit boolean/integer/number tool args as strings (e.g.
// { "limit": "10" }, { "startLine": "105" }, { "detach": "false" }). This walks
// the tool's input JSON Schema once per call and coerces any field whose
// declared type is boolean/integer/number from an unambiguous string, without
// needing a per-tool helper. String-typed fields (oldString/newString/content/
// path/readCapability/diff/command/etc.) are never touched because coercion is
// keyed off the schema's declared type. Returns the original reference when
// nothing changed. Mirrors the narrow, fail-closed, early-return style of the
// per-tool repairs above.
//
// D21 slice 1 additionally unserializes a JSON-stringified value when the
// DECLARED schema type of the field is array/object (e.g. `ranges`, `edits`,
// per-entry objects), so a provider that stringifies a container is repaired
// the same way as stringified scalars. The declared type is the only key — no
// tool-name special-casing — so string-typed fields (oldString/newString/
// content/path/diff/command) can never reach the unserialize branch. Fail
// closed: an unparseable string, or one that parses to the wrong container
// shape, is returned unchanged so the strict schema still rejects it. Every
// successful unserialize is counted in toolArgNormalizationStats and logged
// (never silent).
//
// Known intentional gaps: `allOf` compositions are not traversed (no native
// tool schema relies on allOf for a coercible scalar), and negative integer
// strings (e.g. "-1") are not coerced here — those are handled by the
// tool-specific repairs above (e.g. repairTerminalCommandScalars for a negative
// run_terminal_command timeout).
/**
 * M3-T2: per-tool-name JSON Schema cache. The scalar-coercion walker used to
 * call `z.toJSONSchema` on EVERY tool call; that zod-to-JSON-Schema
 * conversion is by far the dominant per-call cost on this path and the
 * result is byte-stable for the process lifetime because a native tool's
 * `inputSchema` is a static zod schema (schemas are registered once per
 * process). Memoize per tool name; a failed conversion is cached too so a
 * schema that cannot be converted does not pay the conversion again per
 * call.
 */
const TOOL_JSON_SCHEMA_CACHE = new Map<
  string,
  Record<string, unknown> | undefined
>()

function toolInputJsonSchema(
  toolName: string,
): Record<string, unknown> | undefined {
  if (TOOL_JSON_SCHEMA_CACHE.has(toolName)) {
    return TOOL_JSON_SCHEMA_CACHE.get(toolName)
  }
  let jsonSchema: Record<string, unknown> | undefined
  try {
    jsonSchema = z.toJSONSchema(toolParams[toolName as ToolName].inputSchema, {
      io: 'input',
    }) as Record<string, unknown>
  } catch {
    // Fail closed for this tool: cache `undefined` so the failed conversion
    // is not re-attempted on every call.
    jsonSchema = undefined
  }
  TOOL_JSON_SCHEMA_CACHE.set(toolName, jsonSchema)
  return jsonSchema
}

// D21 slice 1 (PR-T3): module-level observability for schema-driven
// stringified array/object argument unserialize at the dispatch boundary.
// Every SUCCESSFUL unserialize increments `total` and the per-tool map and
// emits a diagnostic via the nearest available logger — a normalization
// repair must never be silent. Exported (plus a test-only reset) so tests can
// read and isolate counts without leaking state across files.
export const toolArgNormalizationStats: {
  total: number
  byTool: Record<string, number>
} = { total: 0, byTool: {} }

export function getToolArgNormalizationStats(): {
  total: number
  byTool: Record<string, number>
} {
  return toolArgNormalizationStats
}

export function __resetToolArgNormalizationStatsForTest(): void {
  toolArgNormalizationStats.total = 0
  toolArgNormalizationStats.byTool = {}
}

// Fail-closed unserialize of a JSON-stringified array/object FIELD value.
// Parses the trimmed string as JSON; any parse failure returns undefined so
// the caller leaves the original string untouched. Never throws and never
// repairs a truncated payload: partial JSON is never guessed into container
// structure, matching the fail-closed truncation policy in the parse pipeline.
function unserializeStringifiedJsonFieldValue(value: string): unknown {
  try {
    return JSON.parse(value.trim())
  } catch {
    return undefined
  }
}

function coerceInputScalarsBySchema(
  toolName: string,
  input: unknown,
  logger?: Logger,
): unknown {
  if (
    !Object.hasOwn(toolParams, toolName) ||
    input === null ||
    typeof input !== 'object' ||
    Array.isArray(input)
  ) {
    return input
  }

  const jsonSchema = toolInputJsonSchema(toolName)
  if (!jsonSchema) {
    return input
  }

  const defs = (jsonSchema.$defs ?? jsonSchema.definitions) as
    | Record<string, unknown>
    | undefined

  const resolveRef = (
    schema: Record<string, unknown>,
  ): Record<string, unknown> => {
    if (typeof schema.$ref !== 'string' || !defs) return schema
    const name = String(schema.$ref)
      .replace(/^#\/\$defs\//, '')
      .replace(/^#\/definitions\//, '')
    const resolved = defs[name]
    if (resolved && typeof resolved === 'object' && !Array.isArray(resolved)) {
      return resolved as Record<string, unknown>
    }
    return schema
  }

  // Count + log one successful schema-driven unserialize. The counter is the
  // always-on observability floor; the diagnostic rides the nearest available
  // logger (debug-level, matching the existing mis-braced-spawn repair seam).
  // Only metadata is logged — never payload values.
  const recordUnserialize = (kind: 'array' | 'object'): void => {
    toolArgNormalizationStats.total += 1
    toolArgNormalizationStats.byTool[toolName] =
      (toolArgNormalizationStats.byTool[toolName] ?? 0) + 1
    logger?.debug(
      { toolName, kind },
      'schema-driven tool-arg normalization: unserialized a stringified JSON array/object field before validation',
    )
  }

  const coerceNode = (
    schema: Record<string, unknown>,
    value: unknown,
  ): unknown => {
    const resolved = resolveRef(schema)

    // anyOf/oneOf: try each branch; use the first that yields a coercion.
    const branches = (resolved.anyOf ?? resolved.oneOf) as unknown
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        if (branch && typeof branch === 'object' && !Array.isArray(branch)) {
          const coerced = coerceNode(branch as Record<string, unknown>, value)
          if (coerced !== value) return coerced
        }
      }
      return value
    }

    const type = resolved.type

    if (type === 'boolean' && typeof value === 'string') {
      const coerced = coerceBooleanString(value)
      if (coerced !== undefined) return coerced
    }

    if (type === 'integer' && typeof value === 'string') {
      const coerced = coerceIntString(value)
      if (coerced !== undefined) return coerced
    }

    if (type === 'number' && typeof value === 'string') {
      const trimmed = value.trim()
      if (
        /^-?\d+(?:\.\d+)?$/.test(trimmed) &&
        Number.isFinite(Number(trimmed))
      ) {
        return Number(trimmed)
      }
    }

    // D21 slice 1: schema-driven unserialize of stringified containers. When
    // the DECLARED type is array/object and the provider sent a string, parse
    // the trimmed string as JSON and flow the parsed container into the normal
    // traversal branches below, so items/properties keep being visited against
    // the schema and nested object-strings unserialize too. The declared type
    // is the only key: string-typed fields (oldString/newString/content/path/
    // diff/command) never reach here and no tool name is special-cased. Fail
    // closed: a string that does not parse, or parses to the wrong container
    // shape, is left unchanged so the strict schema still rejects it — never
    // thrown, never guessed, and never silent (a success is counted and
    // logged via recordUnserialize).
    if (typeof value === 'string') {
      if (type === 'array') {
        const parsed = unserializeStringifiedJsonFieldValue(value)
        if (Array.isArray(parsed)) {
          recordUnserialize('array')
          value = parsed
        }
      } else if (type === 'object') {
        const parsed = unserializeStringifiedJsonFieldValue(value)
        if (
          parsed !== null &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed)
        ) {
          recordUnserialize('object')
          value = parsed
        }
      }
    }

    if (
      type === 'object' &&
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      const properties = resolved.properties
      if (
        !properties ||
        typeof properties !== 'object' ||
        Array.isArray(properties)
      ) {
        return value
      }
      const props = properties as Record<string, unknown>
      const record = value as Record<string, unknown>
      let copy: Record<string, unknown> | undefined
      for (const key of Object.keys(record)) {
        const propSchema = props[key]
        if (
          !propSchema ||
          typeof propSchema !== 'object' ||
          Array.isArray(propSchema)
        ) {
          continue
        }
        const coerced = coerceNode(
          propSchema as Record<string, unknown>,
          record[key],
        )
        if (coerced !== record[key]) {
          copy = copy ?? { ...record }
          copy[key] = coerced
        }
      }
      return copy ?? value
    }

    if (type === 'array' && Array.isArray(value)) {
      const itemsSchema = resolved.items
      if (
        !itemsSchema ||
        typeof itemsSchema !== 'object' ||
        Array.isArray(itemsSchema)
      ) {
        return value
      }
      let copy: unknown[] | undefined
      for (let i = 0; i < value.length; i++) {
        const coerced = coerceNode(
          itemsSchema as Record<string, unknown>,
          value[i],
        )
        if (coerced !== value[i]) {
          copy = copy ?? [...value]
          copy[i] = coerced
        }
      }
      return copy ?? value
    }

    return value
  }

  return coerceNode(jsonSchema, input)
}

// Coerce the stringified scalar fields on one replacement entry. allowMultiple
// and (optionally) skipIfMissing coerce only exact "true"/"false"; occurrenceIndex
// coerces only a strict integer string >= 1. Content strings (oldString/newString/
// basedOnRead) are never touched. Returns the original reference when nothing
// changed. edit_transaction keeps its prior narrower scope (no skipIfMissing) so
// its behavior stays identical; standalone str_replace coerces skipIfMissing too.
function coerceReplacementScalars(
  replacement: unknown,
  coerceSkipIfMissing: boolean,
): unknown {
  if (
    replacement === null ||
    typeof replacement !== 'object' ||
    Array.isArray(replacement)
  ) {
    return replacement
  }
  const replacementRecord = replacement as Record<string, unknown>
  let replacementCopy: Record<string, unknown> | undefined

  const allowMultiple = coerceBooleanString(replacementRecord.allowMultiple)
  if (allowMultiple !== undefined) {
    replacementCopy = replacementCopy ?? { ...replacementRecord }
    replacementCopy.allowMultiple = allowMultiple
  }

  const occurrenceIndex = coerceIntString(replacementRecord.occurrenceIndex, 1)
  if (occurrenceIndex !== undefined) {
    replacementCopy = replacementCopy ?? { ...replacementRecord }
    replacementCopy.occurrenceIndex = occurrenceIndex
  }

  if (coerceSkipIfMissing) {
    const skipIfMissing = coerceBooleanString(replacementRecord.skipIfMissing)
    if (skipIfMissing !== undefined) {
      replacementCopy = replacementCopy ?? { ...replacementRecord }
      replacementCopy.skipIfMissing = skipIfMissing
    }
  }

  return replacementCopy ?? replacement
}

// Coerce a replacements array, returning a new array only when at least one entry
// changed; otherwise undefined so the caller can preserve the original reference.
function coerceReplacementListScalars(
  replacements: unknown[],
  coerceSkipIfMissing: boolean,
): unknown[] | undefined {
  const replacementsCopy: unknown[] = []
  let replacementsChanged = false
  for (const replacement of replacements) {
    const coerced = coerceReplacementScalars(replacement, coerceSkipIfMissing)
    if (coerced !== replacement) {
      replacementsCopy.push(coerced)
      replacementsChanged = true
    } else {
      replacementsCopy.push(replacement)
    }
  }
  return replacementsChanged ? replacementsCopy : undefined
}

// Narrow, fail-closed coercion for the edit tools' scalar args that some providers
// emit as strings (e.g. { "atomic": "true", "allowMultiple": "false",
// "occurrenceIndex": "1", "startLine": "105" }). Covers edit_transaction,
// str_replace, and replace_range. Only unambiguous string scalars are coerced;
// anything else is left untouched so the strict schema still rejects it and the
// validation hint fires. Content-bearing strings (oldString/newString/newContent/
// path/readCapability/occurrence.match) are never touched. Mirrors
// repairTerminalCommandScalars' narrow, tool-scoped, early-return style.
function repairEditToolScalars(toolName: string, input: unknown): unknown {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return input
  }
  const record = input as Record<string, unknown>

  // str_replace: top-level atomic plus per-replacement allowMultiple/
  // occurrenceIndex/skipIfMissing. replacements live directly at input.replacements.
  if (toolName === 'str_replace') {
    let copy: Record<string, unknown> | undefined

    const atomic = coerceBooleanString(record.atomic)
    if (atomic !== undefined) {
      copy = copy ?? { ...record }
      copy.atomic = atomic
    }

    if (Array.isArray(record.replacements)) {
      const replacementsCopy = coerceReplacementListScalars(
        record.replacements,
        true,
      )
      if (replacementsCopy) {
        copy = copy ?? { ...record }
        copy.replacements = replacementsCopy
      }
    }

    return copy ?? input
  }

  // replace_range: top-level startLine/endLine plus nested occurrence.occurrence.
  // occurrence.match is a literal match string and is never coerced.
  if (toolName === 'replace_range') {
    let copy: Record<string, unknown> | undefined

    // startLine/endLine: only a strict integer string coerces; ""/"1.5"/"soon"
    // fail closed.
    for (const lineKey of ['startLine', 'endLine'] as const) {
      const coerced = coerceIntString(record[lineKey])
      if (coerced !== undefined) {
        copy = copy ?? { ...record }
        copy[lineKey] = coerced
      }
    }

    const occurrence = record.occurrence
    if (
      occurrence !== null &&
      typeof occurrence === 'object' &&
      !Array.isArray(occurrence)
    ) {
      const occurrenceRecord = occurrence as Record<string, unknown>
      const coercedOccurrence = coerceIntString(occurrenceRecord.occurrence, 1)
      if (coercedOccurrence !== undefined) {
        copy = copy ?? { ...record }
        copy.occurrence = { ...occurrenceRecord, occurrence: coercedOccurrence }
      }
    }

    return copy ?? input
  }

  // edit_transaction: per-edit startLine/endLine plus per-replacement
  // allowMultiple/occurrenceIndex, nested under input.edits[]. Behavior is
  // unchanged from the prior edit_transaction-only repair (no skipIfMissing).
  if (toolName !== 'edit_transaction' || !Array.isArray(record.edits)) {
    return input
  }

  const editsCopy: unknown[] = []
  let editsChanged = false

  for (const edit of record.edits) {
    if (edit === null || typeof edit !== 'object' || Array.isArray(edit)) {
      editsCopy.push(edit)
      continue
    }
    const editRecord = edit as Record<string, unknown>
    let editCopy: Record<string, unknown> | undefined

    // startLine/endLine: only a strict integer string coerces; ""/"1.5"/"soon"
    // fail closed.
    for (const lineKey of ['startLine', 'endLine'] as const) {
      const coerced = coerceIntString(editRecord[lineKey])
      if (coerced !== undefined) {
        editCopy = editCopy ?? { ...editRecord }
        editCopy[lineKey] = coerced
      }
    }

    // replacements[].allowMultiple / occurrenceIndex. edit_transaction keeps its
    // prior narrower scope (no skipIfMissing) so its behavior stays identical.
    if (Array.isArray(editRecord.replacements)) {
      const replacementsCopy = coerceReplacementListScalars(
        editRecord.replacements,
        false,
      )
      if (replacementsCopy) {
        editCopy = editCopy ?? { ...editRecord }
        editCopy.replacements = replacementsCopy
      }
    }

    if (editCopy) {
      editsCopy.push(editCopy)
      editsChanged = true
    } else {
      editsCopy.push(edit)
    }
  }

  if (!editsChanged) {
    return input
  }
  return { ...record, edits: editsCopy }
}

function levenshteinDistanceForToolSuggestion(a: string, b: string): number {
  const cols = b.length + 1
  // Two-row DP: only the previous and current rows are needed to compute the
  // edit distance, so reuse two buffers instead of allocating a full
  // (a.length+1)x(b.length+1) matrix. Tool names are short, but this keeps the
  // helper allocation-light on the suggestion path.
  let prev = Array.from({ length: cols }, (_, j) => j)
  let curr = new Array<number>(cols).fill(0)
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    const next = prev
    prev = curr
    curr = next
  }
  return prev[cols - 1]
}

function suggestClosestToolName(
  attempted: string,
  available: string[],
): string | undefined {
  let best: string | undefined
  let bestDistance = Infinity
  for (const candidate of available) {
    const distance = levenshteinDistanceForToolSuggestion(attempted, candidate)
    if (distance < bestDistance) {
      bestDistance = distance
      best = candidate
    }
  }
  if (best === undefined) return undefined
  // Only suggest a genuinely close match; scale with the longer name so short
  // names need a tight match and longer names tolerate a couple edits.
  const threshold = Math.max(
    2,
    Math.floor(Math.max(attempted.length, best.length) / 3),
  )
  return bestDistance <= threshold ? best : undefined
}

export function buildUnavailableToolMessage(params: {
  toolName: string
  agentId: string
  availableTools: string[]
  /** The agent's spawnable agent types, to recognize an agent called as a tool. */
  spawnableAgents?: readonly string[]
}): string {
  const { toolName, agentId, availableTools, spawnableAgents = [] } = params
  const availableList =
    availableTools.length > 0
      ? availableTools.map((name) => `\`${name}\``).join(', ')
      : '(none)'
  const base = `Tool \`${toolName}\` is not available for agent \`${agentId}\`. Available tools: ${availableList}. Use one of those tools or continue without a tool; do not retry the unavailable name.`
  // Case 0: a tool that was removed from the registry but still appears in
  // persisted histories. Name the replacement surface explicitly so a replayed
  // legacy call migrates instead of being treated as a typo.
  if ((removedToolNames as readonly string[]).includes(toolName)) {
    const replacement =
      toolName === 'read_slices' ? 'read_files' : 'edit_transaction'
    return `${base} \`${toolName}\` was removed; use \`${replacement}\` instead. Persisted history entries for \`${toolName}\` remain readable, but the tool can no longer be called.`
  }
  // Case 1: the name is a real registered tool this agent was simply not
  // granted. Point the model at the granted tools / spawnable agents instead
  // of letting it guess another unavailable name.
  if ((toolNames as readonly string[]).includes(toolName)) {
    // Concrete recovery for content-search tools: when `code_search` is already
    // granted, point at calling it directly, once per pattern. An ungranted
    // content-search tool falls through to the generic registered-but-not-
    // granted guidance below. This stays message-only; the tool remains
    // fail-closed and nothing is auto-spawned.
    if (
      (toolName === 'code_search' ||
        toolName === 'find_files_matching_content') &&
      availableTools.includes('code_search')
    ) {
      return `${base} Use the granted \`code_search\` tool directly (pattern/flags/cwd/maxResults). For several patterns, issue one \`code_search\` call per pattern.`
    }
    return `${base} \`${toolName}\` is a registered tool but is not granted to this agent; use one of the available tools above, or spawn an agent that provides that capability.`
  }
  // Case 1b: the name is one of this agent's spawnable agents (e.g. `basher`).
  // Agents are never tools; show the exact spawn_agents call instead of letting
  // the model guess another tool name.
  if (
    availableTools.includes('spawn_agents') &&
    spawnableAgents.some((agentType) =>
      spawnAgentTypeSelectors([agentType]).includes(toolName),
    )
  ) {
    const agentType = toolName.replaceAll('_', '-')
    const example =
      agentType === 'basher'
        ? `{ "agents": [{ "agent_type": "basher", "prompt": "Run the tests", "params": { "command": "bun test" } }] }`
        : `{ "agents": [{ "agent_type": "${agentType}", "prompt": "..." }] }`
    return `${base} \`${toolName}\` is an agent, not a tool: spawn it with spawn_agents, e.g. ${example}.`
  }
  // Case 2: likely a typo/near-miss of a granted tool.
  const suggestion = suggestClosestToolName(toolName, availableTools)
  if (suggestion) {
    return `${base} Did you mean \`${suggestion}\`?`
  }
  return base
}

function getFieldSpecificHint(
  toolName: string,
  issues: ValidationIssue[],
): string | undefined {
  // Fix D: when the model emits the wrong JS type for a known-typed field,
  // surface the exact expected shape so it can self-correct on the next attempt
  // instead of looping on a generic Zod message. This covers the three fields
  // most commonly emitted with the wrong type during edit-tool calls.
  if (toolName !== 'str_replace') {
    return undefined
  }

  const paths = new Set(
    issues
      .map((issue) => issue.path?.map((segment) => String(segment)).join('.'))
      .filter((p): p is string => Boolean(p)),
  )
  const fieldNames = new Set(
    issues.flatMap(
      (issue) => issue.path?.map((segment) => String(segment)) ?? [],
    ),
  )

  if (
    paths.has('atomic') ||
    fieldNames.has('atomic') ||
    // Equivalent fields on other edit tools, kept for forward symmetry.
    fieldNames.has('useAtomicBatch')
  ) {
    return [
      'Hint: `atomic` must be a boolean (true/false), not a string. Omit it entirely for the default (false).',
      'Example: { "path": "file.ts", "atomic": true, "replacements": [{ ... }] }',
    ].join('\n')
  }

  if (paths.has('basedOnRead') || fieldNames.has('basedOnRead')) {
    return [
      'Hint: `basedOnRead` must be an authenticated readCapability token string returned by read_files. Object-form anchors and wrapped objects like { "$text": "..." } are not accepted.',
      'Copy the `editAnchor.readCapability` value verbatim from the matching fresh read_files result.',
    ].join('\n')
  }

  if (paths.has('occurrenceIndex') || fieldNames.has('occurrenceIndex')) {
    return [
      'Hint: `occurrenceIndex` must be a positive integer (1-indexed), not a string. Omit it unless you need to target a specific duplicate.',
    ].join('\n')
  }

  return undefined
}

function isSpawnAgentHandoffIssue(issue: ValidationIssue): boolean {
  const path = issue.path ?? []
  return (
    path[0] === 'agents' &&
    (typeof path[1] === 'number' || /^\d+$/.test(String(path[1]))) &&
    path[2] === 'handoff'
  )
}

function getToolValidationHint(
  toolName: string,
  issues?: ValidationIssue[],
  input?: unknown,
): string | undefined {
  const fieldHint = issues ? getFieldSpecificHint(toolName, issues) : undefined

  if (
    toolName === 'get_build_targets' &&
    (issues ?? []).some(
      (issue) =>
        issue.code === 'too_small' &&
        issue.path?.length === 1 &&
        issue.path[0] === 'files',
    )
  ) {
    return [
      '`files` must be a non-empty array of changed project-relative file paths.',
      'Example: { "files": ["packages/agent-runtime/src/tools/tool-executor.ts"] }',
      'When there are no changed files, do not call `get_build_targets`; skip build-target discovery until a concrete changed-file list exists.',
    ].join('\n')
  }

  if (toolName === 'str_replace') {
    const base = [
      'Expected shape: { "path": string, "replacements": [{ "oldString": string, "newString": string, "allowMultiple"?: boolean }] }.',
      'If a previous edit failed, stop retrying from memory: re-read the exact current lines with read_files before issuing another replacement.',
    ].join('\n')
    return fieldHint ? `${base}\n\n${fieldHint}` : base
  }
  if (toolName === 'write_file') {
    const base =
      'Expected shape: { "path": string, "instructions": string, "content": string }. Quote string values and escape newlines/quotes inside content.'
    return fieldHint ? `${base}\n\n${fieldHint}` : base
  }
  if (toolName === 'set_output') {
    return [
      'Expected shape: { "data": { ...structured fields... } } (or the structured fields directly at top level).',
      'Pass a real object to set_output. Do not JSON.stringify it or place serialized JSON inside data. Keep findings and evidence concise enough to finish the tool call.',
    ].join('\n')
  }
  if (toolName === 'run_terminal_command') {
    return [
      'Expected shape: { "command": string, "process_type"?: "SYNC" | "BACKGROUND", "detach"?: boolean, "timeout_seconds"?: number, "cwd"?: string }.',
      '`detach` must be a boolean (true/false) and `timeout_seconds` a number (e.g. 60, or -1 for no timeout) — do not quote them as strings. `process_type` must be the bare enum SYNC or BACKGROUND.',
    ].join('\n')
  }
  if (toolName === 'read_files') {
    const fieldNames = new Set(
      (issues ?? []).flatMap(
        (issue) => issue.path?.map((segment) => String(segment)) ?? [],
      ),
    )
    const base = [
      'Provide at least one of the combinable selectors `paths`, `ranges`, `windows`, `around`, `symbol`, `symbols`. Simplest example: { "paths": ["src/file.ts"] }.',
      'Selector entries are objects, and `window`/`occurrence` are 1-indexed. A sole `paths` entry infers the path for selector entries that omit `path`.',
    ].join('\n')
    const targetedHints: string[] = []
    if (isSelectorlessRead(input)) {
      // Observed: a model announced a read, sent { "paths": [] }, then edited
      // as if the read had happened. Say plainly that nothing was read.
      targetedHints.push(
        'This call named no files, so nothing was read: do not rely on it. Resend it with the exact path(s) you meant, and put any `ranges`/`windows`/`around`/`symbols` selector in the same call.',
      )
    }
    if (fieldNames.has('around')) {
      targetedHints.push(
        [
          '`around` is an array of objects { "path": string, "match": string, "occurrence"?: number, "contextLines"?: number }; `match` is the literal anchor string, so a bare string is not accepted.',
          'Example: { "paths": ["src/file.ts"], "around": [{ "match": "function handleSpawnAgents" }] } — the sole `paths` entry infers the selector path.',
        ].join('\n'),
      )
    }
    if (fieldNames.has('symbols') || fieldNames.has('symbol')) {
      targetedHints.push(
        [
          '`symbols` entries are objects { "path": string, "names": string[] } and singular `symbol` entries are { "path": string, "name": string } — never bare strings.',
          'Example: { "symbols": [{ "path": "src/file.ts", "names": ["parseToolCallContent"] }] }.',
        ].join('\n'),
      )
    }
    if (fieldNames.has('windows')) {
      targetedHints.push(
        [
          '`windows` entries are objects { "path": string, "windowSize"?: number, "window"?: number }.',
          '`window` is 1-indexed: the first window is 1, not 0. Omit it to get the window manifest plus the first window.',
        ].join('\n'),
      )
    }
    return targetedHints.length > 0
      ? [base, ...targetedHints].join('\n\n')
      : base
  }
  if (toolName === 'spawn_agents') {
    const base = [
      'Expected shape: { "agents": [{ "agent_type": string, "prompt"?: string, "params"?: object, "handoff"?: object }] }.',
      'Pass agents as an array of objects. `prompt`, `params`, and `handoff` must be inside each agent object; check every brace and bracket when a field appears misplaced. Valid stringified or double-stringified JSON is repaired automatically, but ambiguous brace nesting, truncated JSON, and non-object entries are rejected without guessing or auto-repair. Do not stringify each agent entry.',
      'Corrected example: { "agents": [{ "agent_type": "basher", "prompt": "<task>", "params": { "command": "<shell>" } }] } — note prompt/params live INSIDE each agent object, and agents is a real array, not a JSON string.',
    ].join('\n')
    const hasHandoffIssue = (issues ?? []).some(isSpawnAgentHandoffIssue)
    if (!hasHandoffIssue) return base
    return [
      base,
      'A versioned handoff must be resent as one complete compact canonical `AgentHandoff` object with all required top-level fields: `schemaVersion`, `taskId`, `objective`, `role`, `requirements`, `acceptanceCriteria`, `context`, `nonGoals`, `findings`, and `permissions`.',
      'Truncated handoffs cannot be repaired safely. Keep evidence compact enough to resend the complete object; do not silently truncate authority-bearing arrays or objects.',
    ].join('\n\n')
  }
  if (toolName === 'edit_transaction') {
    const fieldNames = new Set(
      (issues ?? []).flatMap(
        (issue) => issue.path?.map((segment) => String(segment)) ?? [],
      ),
    )
    const targetedHints: string[] = []
    const hasRemovedExpectedHash = (issues ?? []).some(
      (issue) =>
        issue.code === 'unrecognized_keys' &&
        issue.keys?.includes('expectedHash'),
    )
    if (fieldNames.has('readCapability') || hasRemovedExpectedHash) {
      targetedHints.push(
        [
          'For replace_range, pass one authenticated readCapability copied from a fresh read_files editAnchor.',
          'Omit startLine/endLine to replace the full observed range, or provide both to target a contained sub-range within that capability.',
          'Never pass expectedHash or other separate hash fields.',
        ].join('\n'),
      )
    }
    if (fieldNames.has('skipIfMissing')) {
      targetedHints.push(
        [
          '`skipIfMissing` is deletion-only. Remove it when newString is non-empty.',
          'For an idempotent deletion use { "oldString": "...", "newString": "", "skipIfMissing": true }.',
        ].join('\n'),
      )
    }
    const hasTypeDiscriminatorIssue = (issues ?? []).some(
      (issue) =>
        issue.path?.[0] === 'edits' &&
        (issue.code === 'invalid_union' ||
          String(issue.path?.[issue.path.length - 1]) === 'type'),
    )
    if (hasTypeDiscriminatorIssue) {
      const namedBadTypes: string[] = []
      for (const issue of issues ?? []) {
        if (issue.path?.[0] !== 'edits') continue
        const index = issue.path[1]
        if (typeof index !== 'number') continue
        const editValue = valueAtPath(input, ['edits', index])
        if (
          editValue &&
          typeof editValue === 'object' &&
          !Array.isArray(editValue)
        ) {
          const editType = (editValue as Record<string, unknown>).type
          if (
            typeof editType === 'string' &&
            !(TRANSACTION_EDIT_TYPES as readonly string[]).includes(editType)
          ) {
            namedBadTypes.push(
              `edits[${index}].type ${JSON.stringify(editType)}`,
            )
          }
        }
      }
      const badTypeLead =
        namedBadTypes.length > 0
          ? `${namedBadTypes.join(', ')} is not a valid edit type. `
          : ''
      targetedHints.push(
        [
          `${badTypeLead}Each edit needs an explicit \`type\` discriminator. Valid types: "str_replace", "replace_range", "structured", "create", "delete", "move", "rewrite_symbol", "patch", "write_file".`,
          'Example: { "type": "str_replace", "path": "file.ts", "replacements": [{ "oldString": "a", "newString": "b" }] }.',
          'The type is inferred only when the payload shape is unambiguous (for example, `replacements` implies str_replace). A bare { path, content } is ambiguous between create and write_file, so set `type` explicitly.',
        ].join('\n'),
      )
    }
    if (targetedHints.length > 0) return targetedHints.join('\n\n')
    const hasEditsContainerIssue = (issues ?? []).some(
      (issue) => issue.path?.[0] === 'edits' && issue.path.length <= 1,
    )
    if (!hasEditsContainerIssue) return undefined
    return [
      'Expected shape: { "edits": [{ "id"?: string, "type": "str_replace" | "replace_range" | "structured" | "create" | "delete" | "move" | "rewrite_symbol" | "patch" | "write_file", "path": string, ... }] }.',
      'Pass `edits` as an actual array of objects. Do not JSON.stringify the array or its entries. Complete legacy JSON strings are decoded defensively, but malformed or truncated strings cannot be reconstructed without risking partial edits.',
      'Re-issue one complete tool call. If the payload is large, split independent edits into smaller transactions; keep edits that must remain atomic together.',
    ].join('\n')
  }
  return fieldHint
}

function valueAtPath(value: unknown, path: PropertyKey[]): unknown {
  let current = value
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<PropertyKey, unknown>)[segment]
  }
  return current
}

const MALFORMED_JSON_STRING_PREVIEW_CHARS = 120

/**
 * Echo an invalid value back to the model, except a JSON-looking string that
 * does not parse: quoting up to 1,600 characters of corrupted escaping back
 * into the next request invites the model to copy it (observed: a burst of
 * 13 consecutive broken spawn_agents/write_todos strings). Only the shape
 * problem is actionable, so show a short prefix and say what to send instead.
 */
export function formatExcerptValue(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trimStart()
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      let parses = true
      try {
        JSON.parse(trimmed)
      } catch {
        parses = false
      }
      if (!parses) {
        const omitted = value.length - MALFORMED_JSON_STRING_PREVIEW_CHARS
        return `${JSON.stringify(value.slice(0, MALFORMED_JSON_STRING_PREVIEW_CHARS))}${
          omitted > 0 ? ` [${omitted} more characters omitted]` : ''
        }\n(This value is a string of malformed JSON. Send the ${
          trimmed.startsWith('[') ? 'array' : 'object'
        } itself as the argument value, not as a string.)`
      }
    }
  }
  return formatValueForError(value, 1_600)
}

function formatInvalidInputExcerpts(
  input: unknown,
  issues: ValidationIssue[],
): string {
  const handoffIssues = issues.filter(isSpawnAgentHandoffIssue)
  if (handoffIssues.length > 0) {
    const labels = new Set(
      handoffIssues.map(
        (issue) => `agents[${String(issue.path?.[1])}].handoff`,
      ),
    )
    return [...labels]
      .map(
        (label) =>
          `${label}:\n[invalid handoff payload omitted; resend one complete canonical AgentHandoff object]`,
      )
      .join('\n\n')
  }

  const seen = new Set<string>()
  const excerpts: string[] = []
  for (const issue of issues) {
    const path = issue.path ?? []
    const excerptPath = path.length > 0 ? path.slice(0, -1) : path
    const label = excerptPath.length
      ? excerptPath
          .map((segment, index) =>
            typeof segment === 'number'
              ? `[${segment}]`
              : `${index > 0 ? '.' : ''}${String(segment)}`,
          )
          .join('')
      : '<root>'
    if (seen.has(label)) continue
    seen.add(label)
    excerpts.push(`${label}:\n${formatExcerptValue(valueAtPath(input, excerptPath))}`)
    if (excerpts.join('\n\n').length >= 6_000) break
  }
  return excerpts.join('\n\n') || formatValueForError(input, 2_000)
}

// Handle a mis-braced spawn_agents payload where `prompt`, `params`, or
// `handoff` appear as siblings of `agents` at the top level. These fields
// belong INSIDE each agent object; the non-strict top-level schema would
// otherwise silently drop the stray key, hiding the mistake. In the
// unambiguous single-agent case we fold the stray siblings into that one
// entry and return a repaired input for safeParse. Every ambiguous case
// (multi-entry arrays, unexpected sibling keys) still fails closed with the
// base spawn_agents guidance.
type DetectMisbracedSpawnResult =
  | { repairedInput: Record<string, unknown> }
  | { error: ToolCallError }

function detectMisbracedSpawnPayload(args: {
  input: unknown
  toolCallId: string
  rawInput: unknown
  logger?: Logger
}): DetectMisbracedSpawnResult | undefined {
  const { input, toolCallId, rawInput, logger } = args
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined
  }
  const record = input as Record<string, unknown>
  if (!Array.isArray(record.agents)) return undefined
  const foldableKeys = ['prompt', 'params', 'handoff'] as const
  const misplacedKeys = foldableKeys.filter((key) => Object.hasOwn(record, key))
  if (misplacedKeys.length === 0) return undefined

  // Unambiguous single-agent repair: fold the stray prompt/params/handoff
  // siblings INTO the single agent entry without overwriting existing in-entry
  // values, then hand the corrected shape back for safeParse (which reruns the
  // per-entry normalize preprocess). Never fold into a multi-entry array (it is
  // ambiguous which agent the sibling belongs to). Any sibling key outside
  // {prompt, params, handoff} other than the legitimate end-step param makes
  // the intent ambiguous, so those fall through to the fail-closed error below.
  const allowedSiblingKeys = new Set<string>([
    ...foldableKeys,
    endsAgentStepParam,
  ])
  const hasUnexpectedSibling = Object.keys(record).some(
    (key) => key !== 'agents' && !allowedSiblingKeys.has(key),
  )
  if (record.agents.length === 1 && !hasUnexpectedSibling) {
    const entry = parseJsonBounded(record.agents[0])
    if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      const entryRecord = entry as Record<string, unknown>
      const merged: Record<string, unknown> = { ...entryRecord }
      for (const key of foldableKeys) {
        if (Object.hasOwn(record, key) && !Object.hasOwn(entryRecord, key)) {
          merged[key] = record[key]
        }
      }
      const repairedInput: Record<string, unknown> = { agents: [merged] }
      // Preserve any legitimate non-agent top-level key the schema still
      // accepts (e.g. the end-step param); drop the folded stray siblings.
      for (const [key, value] of Object.entries(record)) {
        if (key === 'agents') continue
        if ((foldableKeys as readonly string[]).includes(key)) continue
        repairedInput[key] = value
      }
      // Log only the folded key names and the toolCallId; never the payload
      // values themselves, to avoid leaking prompt/params/handoff content.
      logger?.debug(
        { toolCallId, misplacedKeys },
        'spawn_agents: auto-repaired mis-braced single-agent payload by folding stray sibling field(s) into the agent entry',
      )
      return { repairedInput }
    }
  }

  const hint = getToolValidationHint('spawn_agents', undefined, input)
  const summary = `misplaced top-level field(s) ${misplacedKeys.join(', ')} alongside \`agents\``
  return {
    error: {
      toolName: 'spawn_agents',
      toolCallId,
      input: rawInput,
      error: `Invalid parameters for spawn_agents: ${summary}.${hint ? `\n\n${hint}` : ''}`,
      formattedInput: formatInvalidInputExcerpts(input, []),
    },
  }
}

function isFileChangingTool(toolName: string): boolean {
  return (
    toolName === 'apply_patch' ||
    toolName === 'apply_smart_patch' ||
    toolName === 'edit_transaction' ||
    toolName === 'replace_range' ||
    toolName === 'rewrite_symbol' ||
    toolName === 'str_replace' ||
    toolName === 'write_file' ||
    toolName === 'edit_3d_asset'
  )
}

const POST_FOLLOWUPS_ERROR_MESSAGE =
  'No tools are available after suggest_followups in the same step (except end_turn/task_completed). suggest_followups is the FINAL output of the turn: emit it only after your user-visible completion summary (and after git-committer if committing), then emit nothing further. Reorder so suggest_followups is your last tool call.'
const ALREADY_EMITTED_FOLLOWUPS_ERROR_MESSAGE =
  'suggest_followups already ended the actionable work for this turn. It is the FINAL output of the turn, so no further non-terminal tools may run (only end_turn/task_completed). End the turn now instead of calling more tools.'
// Concise, calm summary for the followups ordering/gate rejections. These are
// agent-facing control-flow diagnostics the model corrects on its own, so the
// CLI suppresses the visible banner (see `autoRecovering` in
// `common/src/types/print-mode.ts`); the full `message` still reaches the model.
const FOLLOWUPS_ORDERING_USER_MESSAGE =
  'The model called suggest_followups out of order and is correcting the ordering automatically. No action is needed.'
// Concise, calm summary for the pre-gate git-committer withhold. Like the
// followups ordering rejections, this is normal harness ordering the model
// resolves by ending its turn, so the CLI suppresses the visible banner while
// the full `message` still reaches the model.
const GIT_COMMITTER_WITHHELD_USER_MESSAGE =
  'Commit deferred until the validation/reviewer gate passes. No action is needed.'
// Single source for the malformed-tool-call user summary shared by the native
// (`executeToolCall`) and custom/MCP (`executeCustomToolCall`) parse-failure
// paths, so the two stay in sync.
const malformedToolCallUserMessage = (toolName: string): string =>
  `The model sent a malformed \`${toolName}\` tool call and is correcting it automatically. No action is needed.`
// Concise, calm summary for spawn pre-validation failures (the partial
// spawn_agents failure path and the spawn_agent_inline pre-publication check).
// Like the followups ordering rejections, this is normal agent self-correction
// resolved from the detailed contract in `message`, so the CLI suppresses the
// visible banner (see `autoRecovering` in `common/src/types/print-mode.ts`).
const SPAWN_INVALID_PARAMS_USER_MESSAGE =
  'One or more requested sub-agents could not be spawned due to invalid parameters. The agent received the detailed contract and is retrying with corrected parameters. No action is needed.'

function isTerminalFollowupCompanion(name: string): boolean {
  return (
    name === 'suggest_followups' ||
    name === 'end_turn' ||
    name === 'task_completed'
  )
}

function getPostSuggestFollowupsBlockReason(params: {
  // Accept AgentState and read the extra runtime flags via the same cast
  // pattern used by executeToolCall; these fields are intentionally not on
  // the public AgentState type.
  agentState: AgentState
  toolName: string
  toolCalls: { toolName: string }[]
}): string | null {
  const followupFlags = params.agentState as AgentState & {
    canSuggestFollowups?: boolean
    suggestFollowupsEmitted?: boolean
  }
  const canSuggestFollowups = followupFlags.canSuggestFollowups
  const suggestFollowupsEmitted = followupFlags.suggestFollowupsEmitted === true
  // Gate system is active for base2-style agents that publish canSuggestFollowups
  // (true or false). Non-base2/custom agents leave it undefined and keep prior
  // followups behavior unchanged unless they already set the emitted flag.
  const gateSystemActive = canSuggestFollowups !== undefined
  if (!(gateSystemActive || suggestFollowupsEmitted)) {
    return null
  }
  if (isTerminalFollowupCompanion(params.toolName)) {
    return null
  }
  if (suggestFollowupsEmitted) {
    return ALREADY_EMITTED_FOLLOWUPS_ERROR_MESSAGE
  }
  if (params.toolCalls.some((call) => call.toolName === 'suggest_followups')) {
    return POST_FOLLOWUPS_ERROR_MESSAGE
  }
  return null
}

export function sanitizePathSegment(segment: string): string {
  // Strip path separators (forward/back slash, null byte) and parent-directory
  // traversal (..) so an agent-supplied identifier (e.g. write_audit_findings
  // sessionSlug/shardId) cannot escape the intended findings directory via
  // ../../.. when no filesystemScope is configured.
  return segment.replace(/[\\/\u0000]/g, '').replace(/\.\./g, '')
}

type TransactionEndpoint = { editIndex: number; field: 'path' | 'destinationPath'; path: string }

export function getFilesystemToolPaths(
  toolName: string,
  input: Record<string, unknown>,
): { access: 'read' | 'write'; paths: string[]; editTargets?: TransactionEndpoint[] } | undefined {
  const strings = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : typeof value === 'string'
        ? [value]
        : []
  const objectPaths = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.flatMap((item) =>
          item && typeof item === 'object'
            ? strings((item as Record<string, unknown>).path)
            : [],
        )
      : []
  if (toolName === 'read_files') {
    return {
      access: 'read',
      paths: [
        ...strings(input.paths),
        ...objectPaths(input.ranges),
        ...objectPaths(input.windows),
        ...objectPaths(input.around),
        ...objectPaths(input.symbol),
        ...objectPaths(input.symbols),
      ],
    }
  }
  if (toolName === 'read_subtree' || toolName === 'read_image') {
    const paths = strings(input.paths)
    return {
      access: 'read',
      paths: toolName === 'read_subtree' && paths.length === 0 ? ['.'] : paths,
    }
  }
  if (
    toolName === 'read_outline' ||
    toolName === 'list_directory' ||
    toolName === 'inspect_3d_asset' ||
    toolName === 'render_3d_preview'
  ) {
    return { access: 'read', paths: strings(input.path) }
  }
  if (toolName === 'glob' || toolName === 'code_search') {
    return {
      access: 'read',
      paths: [
        ...strings(input.cwd ?? '.'),
        // code_search additionally accepts an explicit `paths` list whose
        // entries may be absolute, so those must be backstopped too. `glob`
        // has no `paths` input, so its behavior is unchanged.
        ...(toolName === 'code_search' ? strings(input.paths) : []),
      ],
    }
  }
  if (toolName === 'find_files_matching_content') {
    // Previously fell through and returned undefined, so this tool got NO
    // backstop at all while still resolving an arbitrary absolute cwd.
    return { access: 'read', paths: strings(input.cwd ?? '.') }
  }
  if (toolName === 'edit_transaction') {
    const edits = Array.isArray(input.edits) ? input.edits : []
    const editTargets: TransactionEndpoint[] = edits.flatMap((edit, editIndex) => {
      if (!edit || typeof edit !== 'object') return []
      return (['path', 'destinationPath'] as const).flatMap(field =>
        strings((edit as Record<string, unknown>)[field]).map(path => ({ editIndex, field, path })),
      )
    })
    return { access: 'write', paths: editTargets.map(target => target.path), editTargets }
  }
  if (toolName === 'write_audit_findings') {
    const sessionSlug = sanitizePathSegment(
      typeof input.sessionSlug === 'string' ? input.sessionSlug : '',
    )
    const shardId = sanitizePathSegment(
      typeof input.shardId === 'string' ? input.shardId : '',
    )
    return {
      access: 'write',
      paths: [`.agents/sessions/${sessionSlug}/findings/${shardId}.md`],
    }
  }
  if (isFileChangingTool(toolName)) {
    return { access: 'write', paths: strings(input.path) }
  }
  return undefined
}

export function canonicalScopedToolPath(
  normalizedPath: string,
  projectRoot: string,
): string {
  const root = realpathSync(projectRoot)
  const target = path.resolve(projectRoot, normalizedPath)
  const suffix: string[] = []
  let existing = target
  let canonicalExisting: string | undefined
  // Walk up to the nearest existing ancestor. Use a single realpathSync
  // call per iteration (instead of existsSync + realpathSync) to close the
  // TOCTOU window where a symlink could be swapped between the existence
  // check and the canonical resolution. If the path does not exist,
  // realpathSync throws and we defer that segment to lexical reattachment.
  // SDK handlers remain the authoritative containment layer; this is a
  // defense-in-depth symlink mitigation.
  while (canonicalExisting === undefined) {
    try {
      canonicalExisting = realpathSync(existing)
    } catch {
      const parent = path.dirname(existing)
      if (parent === existing) break
      suffix.unshift(path.basename(existing))
      existing = parent
    }
  }
  if (canonicalExisting === undefined) {
    // No existing ancestor resolved (e.g. projectRoot missing); fall back to
    // the lexical path so create operations are not falsely denied.
    return normalizedPath.replace(/\\/g, '/') || '.'
  }
  return (
    path
      .relative(root, path.join(canonicalExisting, ...suffix))
      .replace(/\\/g, '/') || '.'
  )
}

// A project-relative normalized path escapes the project root when it is
// `..`, starts with `../`, or is absolute (the absolute case is essentially
// the cross-drive Windows guard, since path.relative returns `../`-relative
// forms within the same drive).
function normalizedEscapesProject(normalized: string): boolean {
  return (
    normalized === '..' ||
    normalized.startsWith('../') ||
    path.isAbsolute(normalized)
  )
}

// Tools whose SDK handler is the authoritative containment layer for the
// owned-temp / allowlisted-external READ relaxation in executeToolCall.
//
// INVARIANT: a tool belongs here ONLY if its SDK handler resolves every
// caller-supplied path through `resolveFilePathForRead*Operation` (the
// read-only containment resolvers in `sdk/src/tools/path-utils.ts`). This
// backstop is deliberately NOT the authoritative containment layer — it defers
// to the handler — so exempting a tool whose handler does not contain removes
// the only check that exists for it. `code_search` and
// `find_files_matching_content` are deliberately absent: they resolve an
// arbitrary caller `cwd` and spawn ripgrep there with no containment
// resolution at all.
const EXTERNAL_READ_EXEMPT_TOOLS = new Set([
  'read_files',
  'read_logs',
  'read_image',
  'list_directory',
])

// Tools whose SDK handler is the authoritative containment layer for the
// owned-temp WRITE relaxation in executeToolCall (OS temp roots resolve as
// `scope: 'owned-temp'`).
//
// INVARIANT: a tool belongs here ONLY if its SDK handler routes every
// caller-supplied path through the write resolvers
// (`resolveFilePathFor*Operation` in `sdk/src/tools/path-utils.ts`, or
// `FilesystemAuthority.authorizePath`, which itself resolves through them).
// Those resolvers remain authoritative: they apply strictly-inside temp-root
// containment with a single realpath dereference, the fail-closed
// mandatory-sensitive refusal (so `<tmp>/.env` and `<tmp>/credentials.json`
// stay unwritable), `ownedTempMutationRefusal` (live background-job artifacts,
// tmux capture evidence, executable-extension basenames) and the same
// conditional-commit / expected-state revalidation project writes get. This
// backstop is NOT that layer — it defers to the handler — so exempting a tool
// whose handler does not contain would remove the only check that exists for
// it.
//
// `write_audit_findings` is DELIBERATELY ABSENT: it derives a project-relative
// `.agents/sessions/<slug>/findings/<shard>.md` path and never accepts an
// absolute one, so it has no temp path to exempt.
const OWNED_TEMP_WRITE_EXEMPT_TOOLS = new Set([
  'apply_patch',
  'apply_smart_patch',
  'edit_3d_asset',
  'edit_transaction',
  'replace_range',
  'rewrite_symbol',
  'str_replace',
  'write_file',
])

// Keep the published schema strict. At dispatch only, a mixed, bounded list
// can retain valid entries without treating an invalid entry as runnable.
function recoverMixedSpawnArguments(
  input: unknown,
  rejections: Map<number, SpawnAgentReport>,
): CodebuffToolCall<'spawn_agents'>['input'] | undefined {
  const normalized = normalizeToolInputAliases('spawn_agents', input)
  if (!normalized || typeof normalized !== 'object' || Array.isArray(normalized)) return
  const rawAgents = (normalized as Record<string, unknown>).agents
  if (rawAgents === undefined) return
  const entries = normalizeSpawnAgentList(rawAgents)
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_SPAWN_BATCH_SIZE) return

  const agents = Array.from(entries, (entry: unknown, spawnIndex) => {
    const result = toolParams.spawn_agents.inputSchema.safeParse({ agents: [entry] })
    if (result.success) return result.data.agents[0]
    const type = entry && typeof entry === 'object' ? (entry as Record<string, unknown>).agent_type : undefined
    const agentType = typeof type === 'string' && type ? type : 'unknown'
    const validationIssues = extractSpawnValidationIssues(result.error)
    rejections.set(spawnIndex, {
      spawnIndex,
      agentType,
      agentName: agentType,
      value: {
        status: 'rejected',
        errorCode: 'spawn_invalid_arguments',
        errorMessage: 'Invalid spawn entry.',
        ...(validationIssues && { validationIssues: validationIssues.map(issue => ({
          path: issue.path.replace(/^agents\.0(?=\.|$)/, `agents.${spawnIndex}`),
          message: issue.message,
        })) }),
      },
    })
    // Keep its wire position but do not advertise executable arguments for
    // a malformed request. Even by itself, this placeholder is not runnable.
    return { agent_type: '' }
  })
  if (rejections.size === 0 || rejections.size === agents.length) return
  return { agents }
}

export function parseRawToolCall<T extends ToolName = ToolName>(params: {
  rawToolCall: {
    toolName: T
    toolCallId: string
    input: unknown
    providerOptions?: ProviderMetadata
  }
  logger?: Logger
  /**
   * Provider-authoritative truncation fact for the response that produced this
   * call (finishReason === 'length'). Optional: absent means the JSON-parse
   * heuristic in `detectTransportTruncation` stays the only signal.
   */
  providerReportedTruncation?: boolean
}, spawnPreflightRejections?: Map<number, SpawnAgentReport>): CodebuffToolCall<T> | ToolCallError {
  const { rawToolCall, logger } = params
  const toolName = rawToolCall.toolName

  const processedParameters = parseStringifiedToolInput(
    rawToolCall.input,
    toolName,
    params.providerReportedTruncation,
  )
  const paramsSchema = toolParams[toolName].inputSchema

  if (typeof processedParameters.input === 'string') {
    return stringInputError(
      toolName,
      rawToolCall.toolCallId,
      processedParameters.parseError,
      rawToolCall.input,
      processedParameters.sawTransportTruncation,
      processedParameters.truncationRecovery,
      processedParameters.oversizedTruncationBytes,
    )
  }

  let repairedInput = coerceInputScalarsBySchema(
    toolName,
    repairEditToolScalars(
      toolName,
      repairTerminalCommandScalars(
        toolName,
        repairSetOutputData(toolName, processedParameters.input),
      ),
    ),
    logger,
  )
  if (toolName === 'spawn_agents') {
    const misbraced = detectMisbracedSpawnPayload({
      input: repairedInput,
      toolCallId: rawToolCall.toolCallId,
      rawInput: rawToolCall.input,
      logger,
    })
    if (misbraced) {
      if ('error' in misbraced) {
        return misbraced.error
      }
      repairedInput = misbraced.repairedInput
    }
  }
  // read_files selector-shape repair telemetry (counter-plus-diagnostic
  // contract, matching recordUnserialize above): the repair runs inside the
  // read_files input schema's z.preprocess chain DURING the safeParse below,
  // so a before/after snapshot of the module-global stats in common is the
  // per-call repair signal. Emitted regardless of result.success so a
  // repaired-but-still-rejected call still signals. Metadata only — never
  // paths, match strings, or symbol names. Stays synchronous: the diff is
  // O(kinds) over the bounded repair kinds. The snapshot copies VALUES (plus
  // a shallow byKind copy) because the getter returns the live stats object
  // the preprocess mutates in place — aliasing that reference would make the
  // before/after delta always zero.
  let repairStatsBefore:
    | { total: number; byKind: Record<string, number> }
    | undefined
  if (toolName === 'read_files') {
    const before = getReadFilesSelectorRepairStats()
    repairStatsBefore = { total: before.total, byKind: { ...before.byKind } }
  }
  const result = paramsSchema.safeParse(repairedInput)
  if (repairStatsBefore) {
    const afterStats = getReadFilesSelectorRepairStats()
    if (afterStats.total > repairStatsBefore.total) {
      const repairedKinds: Record<string, number> = {}
      for (const [kind, count] of Object.entries(afterStats.byKind)) {
        const delta = count - (repairStatsBefore.byKind[kind] ?? 0)
        if (delta > 0) {
          repairedKinds[kind] = delta
        }
      }
      logger?.debug(
        { toolName, toolCallId: rawToolCall.toolCallId, repairedKinds },
        'read_files: repaired selector entry shape(s) before schema validation',
      )
    }
  }

  if (!result.success) {
    if (toolName === 'spawn_agents' && spawnPreflightRejections && !params.providerReportedTruncation) {
      const mixed = recoverMixedSpawnArguments(repairedInput, spawnPreflightRejections)
      if (mixed) return {
        toolName,
        input: mixed,
        toolCallId: rawToolCall.toolCallId,
        ...(rawToolCall.providerOptions && { providerOptions: rawToolCall.providerOptions }),
      } as CodebuffToolCall<T>
    }
    // Keep the public set_output schema strict so providers are guided toward
    // object-valued data. If a model still stringifies data, publish the tool
    // call and let the handler return a recoverable validation result. This
    // gives the agent a chance to retry instead of terminating on a raw tool
    // parameter error. The handler never commits incomplete string data.
    if (
      toolName === 'set_output' &&
      repairedInput !== null &&
      typeof repairedInput === 'object' &&
      !Array.isArray(repairedInput) &&
      typeof (repairedInput as Record<string, unknown>).data === 'string'
    ) {
      const transportInput = {
        ...(repairedInput as Record<string, unknown>),
      }
      delete transportInput[endsAgentStepParam]
      return {
        toolName,
        input: transportInput,
        toolCallId: rawToolCall.toolCallId,
        ...(rawToolCall.providerOptions && {
          providerOptions: rawToolCall.providerOptions,
        }),
      } as CodebuffToolCall<T>
    }

    const issues = result.error.issues as ValidationIssue[]
    const hint = getToolValidationHint(toolName, issues, repairedInput)
    const summary = formatValidationIssues({ issues, toolName })
    const validationDetails = JSON.stringify(result.error.issues, null, 2)
    return {
      toolName,
      toolCallId: rawToolCall.toolCallId,
      input: rawToolCall.input,
      error: `Invalid parameters for ${toolName}: ${summary}\n\nRaw validation issues:\n${validationDetails}${hint ? `\n\n${hint}` : ''}`,
      formattedInput: formatInvalidInputExcerpts(repairedInput, issues),
      validationIssues: result.error.issues.slice(0, 8).map(({ code, path }) => ({
        code,
        path: path.slice(0, 12).filter((part): part is string | number =>
          typeof part === 'number' || (typeof part === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(part)),
        ),
      })),
    }
  }

  if (endsAgentStepParam in result.data) {
    delete result.data[endsAgentStepParam]
  }

  return {
    toolName,
    input: result.data,
    toolCallId: rawToolCall.toolCallId,
    ...(rawToolCall.providerOptions && {
      providerOptions: rawToolCall.providerOptions,
    }),
  } as CodebuffToolCall<T>
}

export type ExecuteToolCallParams<T extends string = ToolName> = {
  toolName: T
  input: Record<string, unknown>
  autoInsertEndStepParam?: boolean
  excludeToolFromMessageHistory?: boolean

  agentContext: Record<string, Subgoal>
  agentState: AgentState
  agentStepId: string
  ancestorRunIds: string[]
  agentTemplate: AgentTemplate
  clientSessionId: string
  fileContext: ProjectFileContext
  fileProcessingState: FileProcessingState
  fingerprintId: string
  fromHandleSteps?: boolean
  /** Bound runtime metadata, not part of model-controlled tool input. */
  modelSpawnCatalog?: ModelSpawnCatalog
  directSpawnToolName?: string
  /** Runtime-owned context editing authority; never taken from tool input. */
  takeParentCompactionPermit?: () => import('../util/context-compaction-transaction').ParentCompactionPermit | undefined
  compactionEditor?: import('../util/context-compaction-transaction').CompactionEditor
  fullResponse: string
  localAgentTemplates: Record<string, AgentTemplate>
  logger: Logger
  previousToolCallFinished: Promise<void>
  // True when a write is waiting behind an active read or write barrier.
  // Threaded through so the emitted `tool_call` event can carry `queued`, and
  // so a `tool_start` transition fires once the dependency resolves. This is
  // independent of whether a single target path can be extracted.
  queued?: boolean
  prompt: string | undefined
  providerOptions?: ProviderMetadata
  /**
   * Provider-authoritative truncation fact (finishReason === 'length') for the
   * response that emitted this tool call. Threaded to the JSON parser so a
   * provider-confirmed cut classifies as transport truncation regardless of the
   * error-message heuristic.
   */
  providerReportedTruncation?: boolean
  /** Spawn params threaded from the step loop to native tool handlers. */
  spawnParams?: Record<string, unknown>
  repoId: string | undefined
  repoUrl: string | undefined
  runId: string
  stepNumber?: number
  signal: AbortSignal
  system: string
  tools: ToolSet
  toolCallId: string | undefined
  toolCalls: (CodebuffToolCall | CustomToolCall)[]
  toolCallsToAddToMessageHistory: (CodebuffToolCall | CustomToolCall)[]
  toolResults: ToolMessage[]
  toolResultsToAddToMessageHistory: ToolMessage[]
  userId: string | undefined
  userInputId: string

  fetch: typeof globalThis.fetch
  onCostCalculated: (providerCostCents: number) => Promise<void>
  onResponseChunk: (chunk: string | PrintModeEvent) => void
} & AgentRuntimeDeps &
  AgentRuntimeScopedDeps

export async function executeToolCall<T extends ToolName>(
  params: ExecuteToolCallParams<T>,
): Promise<void> {
  return trackToolAttempt(params, (tracked) => executeNativeToolCall(tracked))
}

/** Correlate final validated input without changing the original B02 basis. */
export function nativeToolObservationInputHash(params: {
  input: unknown
  callId: string
  logger: Logger
}): string | undefined {
  try {
    const parsed = parseRawToolCall({
      rawToolCall: { toolName: 'record_decision', toolCallId: params.callId, input: params.input },
      logger: params.logger,
    })
    return 'error' in parsed ? undefined : hashActionInput('record_decision', parsed.input)
  } catch { return undefined }
}

// Same scale as Memory V2's 2s finalization: metadata, never productive work.
const NATIVE_TOOL_OBSERVATION_TIMEOUT_MS = 2_000
async function observeCompletedNativeTool(
  params: Pick<AgentRuntimeDeps, 'onNativeToolObservation' | 'logger'>,
  observation: NativeToolObservation,
): Promise<RecordDecisionDurability> {
  const observer = params.onNativeToolObservation
  if (!observer) return { status: 'unavailable' }
  const unconfirmed = { status: 'unconfirmed', reason: 'observer_unconfirmed' } as const
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const reply = await Promise.race([
      Promise.resolve().then(() => observer(observation)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Native tool observation metadata budget expired')), NATIVE_TOOL_OBSERVATION_TIMEOUT_MS)
        timer.unref?.()
      }),
    ])
    return recordDecisionDurabilitySchema.safeParse(reply).data ?? unconfirmed
  } catch (error) {
    // Promise.race observes late rejections too. Reporting cannot undo the local commit.
    try {
      params.logger.warn({ error, toolName: observation.toolName, callId: observation.callId },
        'Native tool observation is unconfirmed (non-fatal)')
    } catch { /* An observational logger is not tool authority either. */ }
    return unconfirmed
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

type ToolAttemptParams = {
  toolName: string
  input: unknown
  toolCallId?: string
  userInputId: string
  agentState: AgentState
  runId: string
  stepNumber?: number
  signal: AbortSignal
  toolResults: ToolMessage[]
  journalWriter?: JournalWriter
  logger: Logger
  onResponseChunk: (chunk: string | PrintModeEvent) => void
  requestToolCall?: import('@codebuff/common/types/contracts/client').RequestToolCallFn
  requestFiles?: import('@codebuff/common/types/contracts/client').RequestFilesFn
  requestOptionalFile?: import('@codebuff/common/types/contracts/client').RequestOptionalFileFn
  fileSystem?: import('@codebuff/common/types/filesystem').CodebuffFileSystem
  getFileSystemForActor?: (actor: import('@codebuff/common/types/contracts/client').ExecutionActor) => import('@codebuff/common/types/filesystem').CodebuffFileSystem
  authorizeToolRead?: import('@codebuff/common/types/contracts/client').AuthorizeToolRead
  onExecutionActionStart?: import('@codebuff/common/types/contracts/client').OnExecutionActionStart
  ancestorRunIds?: string[]
  fromHandleSteps?: boolean
  synchronizeWorkspace?: import('@codebuff/common/types/contracts/client').SynchronizeWorkspace
  fileProcessingState?: FileProcessingState
}

// Subagents inherit client callbacks. Unwrap our own attempt decorator so a
// parent attempt cannot overwrite the child's separately registered identity.
const originalToolRequest = new WeakMap<NonNullable<ToolAttemptParams['requestToolCall']>, NonNullable<ToolAttemptParams['requestToolCall']>>()
const originalFileRequest = new WeakMap<NonNullable<ToolAttemptParams['requestFiles']>, NonNullable<ToolAttemptParams['requestFiles']>>()
const originalOptionalFileRequest = new WeakMap<NonNullable<ToolAttemptParams['requestOptionalFile']>, NonNullable<ToolAttemptParams['requestOptionalFile']>>()

// An executor may publish an error for display after its handler throws. That
// is not a recovered tool result and must not settle the journaled effect.
const uncertainJournalHandlers = new WeakSet<object>()

async function persistToolBoundary(writer: JournalWriter, runId: string, event: JournalEvent): Promise<void> {
  if (writer.appendDurable) {
    await writer.appendDurable(runId, event)
    return
  }
  writer.append(runId, event)
  if (writer.forceFlush) await writer.forceFlush()
  else if (writer.flush) await writer.flush()
}

/** Keep failed attempts after recovery, including refusals before dispatch. */
async function trackToolAttempt<P extends ToolAttemptParams>(
  params: P,
  execute: (tracked: P) => Promise<void>,
): Promise<void> {
  const toolCallId = params.toolCallId ?? generateCompactId()
  const attemptId = generateCompactId()
  const capturedInput = cloneDeep(params.input)
  const capturedUserInputId = params.userInputId
  // Capture before setup/preflight awaits. A later concurrent workspace change
  // must still refuse this exact attempt, rather than silently renewing it.
  params.signal.throwIfAborted()
  if (params.agentState.runOutcome && params.agentState.runOutcome.termination !== 'completed')
    throw new Error(params.agentState.runOutcome.cause?.message ?? 'Execution has stopped')
  const actor = Object.freeze({ runId: params.runId, rootRunId: params.ancestorRunIds?.[0] ?? params.runId, agentId: params.agentState.agentId })
  if (params.synchronizeWorkspace) {
    applyHostWorkspaceState(params.agentState, await params.synchronizeWorkspace(actor), params.fileProcessingState)
  }
  const basis: ActionOutcome['basis'] = Object.freeze({
    inputHash: hashActionInput(params.toolName, capturedInput),
    ...(params.agentState.workspaceState
      ? { workspaceRevision: params.agentState.workspaceState.revision }
      : {}),
  })
  const workspaceSnapshotId = params.agentState.workspaceState?.snapshotId
  const executionIdentity = Object.freeze({
    ...actor, actionId: toolCallId, attemptId,
    basis,
    ...(workspaceSnapshotId ? { workspaceSnapshotId } : {}),
    basisId: hashActionInput('openbuff.execution-b02-basis.v1', { basis, workspaceSnapshotId: workspaceSnapshotId ?? null }),
  })
  let dispatched = false
  let refusal: string | undefined
  let retained: ActionOutcome | undefined
  const retain = (
    result: Pick<ActionOutcome, 'outcome' | 'effect' | 'cause'>,
  ): ActionOutcome => {
    if (retained) return retained
    retained = {
      actionId: toolCallId,
      attemptId,
      runId: params.runId,
      toolName: params.toolName,
      basis,
      ...result,
    }
    params.agentState.actionOutcomes = [
      ...(params.agentState.actionOutcomes ?? []),
      retained,
    ]
    return retained
  }
  const unavailable = (
    outcome: ActionOutcome['outcome'],
    code: string,
    message: string,
  ) =>
    retain({
      outcome,
      cause: { code, message: message.slice(0, 4_000) },
      effect: { status: 'unobserved', receiptIds: [], confirmedPaths: [] },
    })
  const originalRequest = params.requestToolCall && (originalToolRequest.get(params.requestToolCall) ?? params.requestToolCall)
  const trackedRequest: ToolAttemptParams['requestToolCall'] = originalRequest ? async request => {
    const result = await originalRequest({
      ...request, callId: request.callId ?? toolCallId, executionIdentity,
      executionRequestHash: hashActionInput(request.toolName, request.input),
    })
    applyHostWorkspaceState(params.agentState, result.workspaceState, params.fileProcessingState)
    const refusal = findExecutionRefusal(result.output)
    if (refusal) {
      retain(classifyActionOutput(params.toolName, result.output))
      let refreshed = false
      if (refusal.reason === 'stale-authority' && params.synchronizeWorkspace) {
        try {
          const workspace = await params.synchronizeWorkspace(actor)
          applyHostWorkspaceState(params.agentState, workspace, params.fileProcessingState)
          refreshed = workspace !== undefined
        } catch { /* A failed refresh consumes the recovery budget and stops the run. */ }
      }
      const feedback = recordExecutionRefusal(params.agentState, refusal, refreshed)
      params.agentState.messageHistory = [...params.agentState.messageHistory,
        userMessage({ content: withSystemTags(feedback), tags: ['EXECUTION_REFUSAL'] })]
    }
    return result
  } : undefined
  if (trackedRequest && originalRequest) originalToolRequest.set(trackedRequest, originalRequest)
  const originalFiles = params.requestFiles && (originalFileRequest.get(params.requestFiles) ?? params.requestFiles)
  const trackedFiles: ToolAttemptParams['requestFiles'] = originalFiles ? request => originalFiles({
    ...request, executionActor: actor, executionIdentity,
  }) : undefined
  if (trackedFiles && originalFiles) originalFileRequest.set(trackedFiles, originalFiles)
  const originalOptional = params.requestOptionalFile && (originalOptionalFileRequest.get(params.requestOptionalFile) ?? params.requestOptionalFile)
  const trackedOptional: ToolAttemptParams['requestOptionalFile'] = originalOptional ? request => originalOptional({
    ...request, executionActor: actor, executionIdentity,
  }) : undefined
  if (trackedOptional && originalOptional) originalOptionalFileRequest.set(trackedOptional, originalOptional)
  const journal = params.journalWriter
  const journalPayload = { toolName: params.toolName, attemptId, basis }
  const journalBoundary = (eventType: 'tool_call' | 'tool_result', value: Record<string, unknown>) => {
    return journal ? persistToolBoundary(journal, params.runId, {
      eventType, stepNumber: params.stepNumber ?? 0, correlation: toolCallId,
      payload: { ...journalPayload, ...value },
    }) : undefined
  }
  const tracked = {
    ...params,
    toolCallId,
    input: capturedInput,
    userInputId: capturedUserInputId,
    executionIdentity,
    executionHostOperation: undefined,
    ...(trackedRequest ? { requestToolCall: trackedRequest } : {}),
    ...(trackedFiles ? { requestFiles: trackedFiles } : {}),
    ...(trackedOptional ? { requestOptionalFile: trackedOptional } : {}),
    ...(params.getFileSystemForActor ? { fileSystem: params.getFileSystemForActor(actor) } : {}),
    onResponseChunk: (chunk: string | PrintModeEvent) => {
      if (typeof chunk !== 'string') {
        if (chunk.type === 'tool_call' && chunk.toolCallId === toolCallId) {
          dispatched = true
        }
        if (chunk.type === 'error' && !dispatched)
          refusal ??= chunk.userMessage ?? chunk.message
        if (chunk.type === 'tool_result' && chunk.toolCallId === toolCallId) {
          const actionOutcome = retain(
            classifyActionOutput(params.toolName, chunk.output),
          )
          params.onResponseChunk({ ...chunk, actionOutcome })
          return
        }
      }
      params.onResponseChunk(chunk)
    },
  } as P
  try {
    params.signal.throwIfAborted()
    // Capture the original B02 attempt before any setup/preflight await. The
    // parent registers synchronously; supervised peers await its RPC barrier.
    const started = params.onExecutionActionStart?.({
      identity: executionIdentity,
      toolName: params.toolName,
      input: cloneDeep(capturedInput),
      signal: params.signal,
      ...(params.toolName === 'spawn_agents' && params.fromHandleSteps
        ? { fromHandleSteps: true }
        : {}),
    })
    if (started) await started
    params.signal.throwIfAborted()
    const readAccess = await params.authorizeToolRead?.({ identity: executionIdentity, toolName: params.toolName })
    if (readAccess?.allowed === false) {
      refusal = readAccess.reason
      unavailable('refused', 'strict_project_reads_unavailable', readAccess.reason)
      params.onResponseChunk({ type: 'error', message: readAccess.reason })
    } else {
      const firstResult = params.toolResults.length
      if (journal) {
        try {
          await journalBoundary('tool_call', { input: capturedInput })
        } catch (error) {
          const message = 'Cannot dispatch this tool: the run journal could not retain its request.'
          unavailable('refused', 'journal_request_unconfirmed', message)
          throw new Error(message, { cause: error })
        }
      }
      params.signal.throwIfAborted()
      await execute(tracked)
      params.signal.throwIfAborted()
      const result = journal ? params.toolResults.slice(firstResult)
        .findLast((message) => message.toolCallId === toolCallId) : undefined
      const outcome = result && (retained?.outcome ?? (!dispatched && refusal ? 'refused' : classifyActionOutput(params.toolName, result.content).outcome))
      if (result && !uncertainJournalHandlers.has(tracked) && outcome !== 'uncertain') {
        try {
          await journalBoundary('tool_result', { result: result.content, outcome })
        } catch (error) {
          // The live result remains visible; lack of a durable result must
          // not trigger a new execution or pretend the effect was undone.
          try {
            params.logger.warn({ error, toolCallId, runId: params.runId }, 'Tool result could not be retained in the journal')
          } catch { /* Diagnostic observers cannot change the effect. */ }
        }
      }
    }
    params.signal.throwIfAborted()
  } catch (error) {
    const executionRefusal = executionRefusalSchema.safeParse(
      error && typeof error === 'object' && 'refusal' in error ? error.refusal : undefined)
    if (executionRefusal.success) {
      retain({ outcome: 'refused', cause: { code: `execution_${executionRefusal.data.reason}`, message: executionRefusal.data.cause },
        effect: { status: 'unobserved', receiptIds: [], confirmedPaths: [] } })
      recordExecutionRefusal(params.agentState, executionRefusal.data)
    }
    unavailable(
      params.signal.aborted || isAbortError(error) ? 'cancelled' : 'failed',
      params.signal.aborted || isAbortError(error)
        ? 'action_cancelled'
        : 'action_execution_error',
      error instanceof Error ? error.message : String(error),
    )
    throw error
  }
  if (!retained) {
    if (params.signal.aborted)
      unavailable(
        'cancelled',
        'action_cancelled',
        'Action cancelled before a result was confirmed.',
      )
    else if (refusal) unavailable('refused', 'action_refused', refusal)
    else
      unavailable(
        'uncertain',
        'action_result_unavailable',
        dispatched
          ? 'Action dispatched without a confirmed result.'
          : 'Action produced no dispatch or result evidence.',
      )
  }
}

async function executeNativeToolCall<T extends ToolName>(
  params: ExecuteToolCallParams<T>,
): Promise<void> {
  const {
    toolName,
    input,
    excludeToolFromMessageHistory = false,
    fromHandleSteps = false,

    agentState,
    agentTemplate,
    logger,
    previousToolCallFinished,
    toolCalls,
    toolCallsToAddToMessageHistory,
    toolResults,
    toolResultsToAddToMessageHistory,
    userInputId,

    onCostCalculated,
    onResponseChunk,
    requestToolCall,
    queued,
    providerReportedTruncation,
  } = params
  const toolCallId = params.toolCallId ?? generateCompactId()
  const abortablePreviousToolCallFinished = makeAbortableBarrier(
    previousToolCallFinished,
    params.signal,
  )

  // A refused call is still an owned attempt/result. Only handleSteps with
  // structured history already added an assistant call to pair with it.
  const recordPreDispatchResult = (content: ToolResultOutput[]) => {
    const result: ToolMessage = {
      role: 'tool',
      toolName,
      toolCallId,
      content,
      sentAt: (params.clock ?? realClock).now(),
    }
    toolResults.push(result)
    if (fromHandleSteps && !excludeToolFromMessageHistory) {
      toolResultsToAddToMessageHistory.push(result)
    }
  }

  // Availability must be decided BEFORE parsing, for every caller. A removed or
  // otherwise unregistered native name has no `toolParams` entry, so
  // `parseRawToolCall` would dereference `undefined` and throw. Model-emitted
  // calls are additionally filtered below, but programmatic (handleSteps)
  // callers deliberately bypass that filter, so an external custom agent that
  // still declares a removed name (e.g. `apply_patch`) in `toolNames` /
  // `programmaticToolNames` reached the parse first and crashed instead of
  // receiving the documented removed-tool migration guidance. Emitting
  // `buildUnavailableToolMessage` here keeps that guidance the single failure
  // contract for both paths.
  if (!Object.hasOwn(toolParams, toolName)) {
    logger.debug(
      { toolName, agentId: agentTemplate.id, fromHandleSteps },
      `Blocked unregistered tool ${toolName} before parsing its input`,
    )
    const message = buildUnavailableToolMessage({
      toolName,
      agentId: agentTemplate.id,
      spawnableAgents: agentTemplate.spawnableAgents,
      availableTools: getEffectiveAgentToolNames(agentTemplate),
    })
    onResponseChunk({ type: 'error', message })
    recordPreDispatchResult(jsonToolResult({ errorCode: 'tool_unavailable', errorMessage: message }))
    return abortablePreviousToolCallFinished
  }

  const spawnPreflightRejections = new Map<number, SpawnAgentReport>()
  const toolCall: CodebuffToolCall<T> | ToolCallError = parseRawToolCall<T>({
    rawToolCall: {
      toolName,
      toolCallId,
      input,
      providerOptions: params.providerOptions,
    },
    logger,
    providerReportedTruncation,
  }, spawnPreflightRejections)

  // Plan mode is read-only (N03). Enforced here for every caller, including
  // handleSteps (which skips the tool-list check below), so a plan lineage
  // cannot reach a mutating tool through any template or programmatic step.
  const planModeRefusal = checkPlanModeToolCall({
    toolName,
    // Mutating names are refused regardless of parse success; a job can
    // pass the ownership check only with a validated, canonical jobId.
    input: 'error' in toolCall ? undefined : toolCall.input,
    agentTemplate,
    agentState,
    clientSessionId: params.clientSessionId,
  })
  if (planModeRefusal) {
    logger.warn(
      { toolName, agentId: agentTemplate.id, fromHandleSteps },
      'Refused mutating tool call in plan-mode lineage',
    )
    onResponseChunk({
      type: 'error',
      message: planModeRefusal.message,
      userMessage: planModeRefusal.userMessage,
      errorCode: planModeRefusal.errorCode,
    } as PrintModeEvent & { errorCode: typeof planModeRefusal.errorCode })
    recordPreDispatchResult(jsonToolResult({
      errorCode: planModeRefusal.errorCode,
      errorMessage: planModeRefusal.message,
      permissionDenied: true,
    }))
    return abortablePreviousToolCallFinished
  }

  const spawnAgents = toolName === 'spawn_agents' && !('error' in toolCall)
    ? (toolCall.input as CodebuffToolCall<'spawn_agents'>['input']).agents
    : undefined
  const indices = new Map(spawnAgents?.map((agent, spawnIndex) => [agent, spawnIndex]))
  const rejectSpawnAgent = (
    agent: CodebuffToolCall<'spawn_agents'>['input']['agents'][number],
    errorCode: string,
    errorMessage: string,
    diagnostics?: JSONObject,
  ) => {
    const spawnIndex = indices.get(agent)!
    spawnPreflightRejections.set(spawnIndex, {
      spawnIndex,
      agentType: agent.agent_type,
      agentName: agent.agent_type,
      value: { ...diagnostics, status: 'rejected', errorCode, errorMessage },
    })
  }
  const recordSpawnRejections = () => {
    recordPreDispatchResult(jsonToolResult(
      [...spawnPreflightRejections.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, report]) => report),
    ))
  }

  const publishedSpawnCatalog = getModelSpawnCatalog(params.tools)
  const externalDefinitions = getAdvertisedExternalToolDefinitions(params.tools)
  const modelSpawnCatalog = toolName === 'spawn_agents' && !fromHandleSteps
    ? publishedSpawnCatalog ?? params.modelSpawnCatalog ?? await resolveModelSpawnCatalog({
        ...params,
        spawnableAgents: agentTemplate.spawnableAgents,
        spawnableAgentToolMode: agentTemplate.spawnableAgentToolMode,
        agentTemplates: params.localAgentTemplates,
      })
    : undefined
  // An explicit direct alias must itself be published. It cannot fall back to
  // the generic grant, and the model's payload cannot pick a different child.
  const directSpawnToolName = params.directSpawnToolName
  const directSpawnTarget = directSpawnToolName !== undefined &&
    !Object.hasOwn(externalDefinitions ?? {}, directSpawnToolName)
    ? getPublishedDirectSpawnTarget(params.tools, publishedSpawnCatalog, directSpawnToolName)
    : undefined
  const availableTools = getEffectiveAgentToolNames(agentTemplate)
  const hasPublishedGenericSpawn = params.tools && Object.hasOwn(params.tools, 'spawn_agents') &&
    !Object.hasOwn(externalDefinitions ?? {}, 'spawn_agents')
  // Compatibility for low-level callers without a provider ToolSet: only the
  // registered generic tool may use the declaration as its publication.
  const legacyGenericSpawn = !publishedSpawnCatalog && !externalDefinitions &&
    (!params.tools || Object.keys(params.tools).length === 0)
  const genericSpawnGranted = publishedSpawnCatalog
    ? hasPublishedGenericSpawn && publishedSpawnCatalog.targets.length > 0
    : availableTools.includes('spawn_agents') && (hasPublishedGenericSpawn || legacyGenericSpawn)
  const fallbackGenericSelectors = toolName === 'spawn_agents' && !fromHandleSteps &&
    !directSpawnTarget && !publishedSpawnCatalog && hasPublishedGenericSpawn
    ? getPublishedGenericSpawnSelectors(params.tools)
    : undefined
  const directSpawnGranted = directSpawnToolName !== undefined && directSpawnTarget !== undefined
  const toolGranted = toolName === 'spawn_agents'
    ? (directSpawnToolName !== undefined ? directSpawnGranted : genericSpawnGranted)
    : toolName !== 'spawn_agent_inline' && availableTools.includes(toolName)
  const getTargetForPublishedSelector = (selector: string) => {
    const target = modelSpawnCatalog?.bySelector.get(selector)
    if (target && fallbackGenericSelectors && (
      !fallbackGenericSelectors.has(selector) || !fallbackGenericSelectors.has(target.agentType)
    )) return undefined
    return target
  }
  const getModelTargetForSelector = (selector: string) => {
    const target = getTargetForPublishedSelector(selector)
    if (directSpawnTarget && (spawnAgents?.length !== 1 || target !== directSpawnTarget)) return undefined
    return target
  }
  const describeOmittedSpawn = (selector: string) => {
    const reason = modelSpawnCatalog?.omittedSelectors.get(selector) ??
      (isContextPrunerAgentId(selector) ? 'internal_only' : undefined)
    return reason && spawnSelectorOmissionDiagnostic(reason)
  }
  const recordRefusedSpawn = (errorCode: string, message: string, includeOmissions = false) => {
    if (!spawnAgents) {
      if (spawnPreflightRejections.size > 0) recordSpawnRejections()
      else if (toolName === 'spawn_agents' || toolName === 'spawn_agent_inline') {
        recordPreDispatchResult(jsonToolResult({ errorCode, errorMessage: message }))
      }
      return
    }
    for (const [index, agent] of spawnAgents.entries()) {
      if (spawnPreflightRejections.has(index)) continue
      const omission = includeOmissions ? describeOmittedSpawn(agent.agent_type) : undefined
      rejectSpawnAgent(agent, omission?.errorCode ?? errorCode, omission?.errorMessage ?? message,
        omission && { reason: omission.reason })
    }
    recordSpawnRejections()
  }

  // Refused model calls stay out of the provider transcript; the stream
  // parser supplies its existing recovery message from the error event.
  if (!fromHandleSteps && !toolGranted) {
    const lockedTier = availableTools.includes('tool_load') && toolName !== 'spawn_agents' &&
      getAvailableToolTiers(agentTemplate)?.find(({ tier, tools }) =>
        !agentState.unlockedToolTiers?.includes(tier) && tools.some(name => name === toolName),
      )
    if (lockedTier) {
      const message = `Tool \`${toolName}\` is allowed but not loaded for agent \`${agentTemplate.id}\`. Call tool_load({"tier":"${lockedTier.tier}"}) on its own, then use \`${toolName}\` on the next model step. The current call was not executed.`
      onResponseChunk({ type: 'error', message, autoRecovering: true })
      recordPreDispatchResult(jsonToolResult({
        errorCode: 'tool_tier_required', errorMessage: message, tier: lockedTier.tier,
      }))
      return abortablePreviousToolCallFinished
    }
    const message = buildUnavailableToolMessage({
      toolName: directSpawnToolName ?? toolName,
      agentId: agentTemplate.id,
      spawnableAgents: agentTemplate.spawnableAgents,
      availableTools: (publishedSpawnCatalog && (toolName === 'spawn_agents' || toolName === 'spawn_agent_inline')
        ? Object.keys(params.tools)
        : availableTools).filter(name => name !== 'spawn_agent_inline'),
    })
    onResponseChunk({ type: 'error', message })
    if (toolName === 'spawn_agents') recordRefusedSpawn('tool_not_granted', message, true)
    else recordPreDispatchResult(jsonToolResult({
      errorCode: 'tool_not_granted', errorMessage: message, permissionDenied: true,
    }))
    return abortablePreviousToolCallFinished
  }

  if ('error' in toolCall) {
    const formattedInput = toolCall.formattedInput ?? formatValueForError(input)
    const inputLabel = toolCall.formattedInput
      ? 'Relevant invalid input excerpts'
      : 'Original tool call input'
    // Structured invalid-arguments marker: every parseRawToolCall validation
    // failure (string-input, schema-validation, or misbraced-payload
    // rejection) funnels through this ToolCallError emission, so the
    // repeated-invalid-call degeneration guard in stream-parser.ts arms its
    // signature from this flag instead of matching `message` prose, which is
    // free to reword or localize.
    onResponseChunk({
      type: 'error',

      message: `${toolCall.error}\n\n${inputLabel}:\n${formattedInput}`,
      userMessage: malformedToolCallUserMessage(toolName),
      autoRecovering: true,
      invalidArgumentsValidation: true,
    } as PrintModeEvent & { invalidArgumentsValidation?: true })
    logger.debug(
      { toolCall, error: toolCall.error },
      `${toolName} error: ${toolCall.error}`,
    )
    if (spawnPreflightRejections.size > 0) {
      recordSpawnRejections()
    } else {
      recordPreDispatchResult(jsonToolResult({
        errorCode: 'invalid_tool_arguments',
        errorMessage: malformedToolCallUserMessage(toolName),
        ...(toolCall.validationIssues && { validationIssues: toolCall.validationIssues }),
      }))
    }
    return abortablePreviousToolCallFinished
  }

  const filesystemAccess = getFilesystemToolPaths(
    toolName,
    toolCall.input as Record<string, unknown>,
  )
  const allowedPatterns = filesystemAccess
    ? agentTemplate.filesystemScope?.[filesystemAccess.access]
    : undefined
  // Containment is evaluated for EVERY filesystem tool call whose paths we can
  // statically determine — not only when the agent declared a filesystemScope.
  // The project root is the real security boundary, so the escape check below
  // is a universal runtime backstop; SDK handlers remain the authoritative
  // containment layer. The declared-scope mismatch warning only applies when
  // the agent actually configured a scope for this access type.
  // Containment needs a project root to compare against. Without one we cannot
  // prove any path stays inside the project, and `path.resolve('', p)` would
  // silently resolve against `process.cwd()` — re-anchoring the check on the
  // wrong boundary rather than failing. Skip the backstop instead; the SDK
  // handlers remain the authoritative containment layer either way.
  const scopeProjectRoot = resolveProjectRootOrEmpty(params.fileContext)
  const writerCeiling = getWriterCeiling(agentTemplate)
  const refuseScopedWriter = (detail: string, denial?: {
    reason: string
    editIndex?: number
    field?: TransactionEndpoint['field']
  }) => {
    const message = `${WRITER_SCOPE_ERROR}: ${detail}`
    onResponseChunk({
      type: 'error',
      message,
      errorCode: WRITER_SCOPE_ERROR,
    } as PrintModeEvent)
    if (toolName === 'spawn_agents' || toolName === 'spawn_agent_inline') {
      recordRefusedSpawn(WRITER_SCOPE_ERROR, message)
    } else {
      recordPreDispatchResult(jsonToolResult({
        errorCode: WRITER_SCOPE_ERROR,
        errorMessage: message,
        permissionDenied: true,
        ...(denial && { writeScopeDenial: denial }),
      }))
    }
  }
  if (writerCeiling && !isScopedWriterTool(toolName)) {
    refuseScopedWriter(`\`${toolName}\` is unavailable to this scoped writer.`)
    return abortablePreviousToolCallFinished
  }
  const writerBinding =
    writerCeiling && filesystemAccess?.access === 'write'
      ? await bindWriterMutation({
          ceiling: writerCeiling,
          projectRoot: scopeProjectRoot,
          fileSystem: params.fileSystem,
          paths: filesystemAccess.paths,
        })
      : undefined
  const writerMutation = writerBinding?.allowed ? writerBinding.constraint : undefined
  if (writerCeiling && isFileChangingTool(toolName) && !writerMutation) {
    if (toolName === 'edit_transaction' && writerBinding && !writerBinding.allowed) {
      const { reason } = writerBinding
      const target = 'targetIndex' in writerBinding
        ? filesystemAccess?.editTargets?.[writerBinding.targetIndex]
        : undefined
      // Identify the model's argument without echoing protected, absolute or
      // otherwise unverified filesystem paths in the UI or recovery prompt.
      const endpoint = target ? `edits[${target.editIndex}].${target.field}` : 'The edit target'
      const detail = reason === 'outside_admitted_scope'
        ? `${endpoint} is outside the admitted write scope. Use only approved targets. If this endpoint is required, report it to the caller for a corrected handoff; both ends of a move must be admitted.`
        : reason === 'project_path_unverified'
          ? `${endpoint} is not a verified project path. Check for a missing parent directory or a filesystem alias before retrying.`
          : reason === 'no_write_targets'
            ? 'No write targets were supplied.'
            : 'The runtime could not verify the project workspace for this writer.'
      refuseScopedWriter(`No edits applied. ${detail}`, {
        reason,
        ...(target && { editIndex: target.editIndex, field: target.field }),
      })
    } else {
      refuseScopedWriter(`\`${toolName}\` requires every target (including both ends of a move) to be in the admitted write scope and have a verified project path.`)
    }
    return abortablePreviousToolCallFinished
  }
  if (filesystemAccess && scopeProjectRoot === '') {
    logger.warn(
      { toolName, agentId: agentTemplate.id },
      'Skipping the filesystem-scope containment backstop: no project root is available for this call.',
    )
  }
  if (filesystemAccess && scopeProjectRoot !== '') {
    const evaluatedPaths = filesystemAccess.paths.map((rawPath) => {
      const normalized = normalizeScopedToolPath(rawPath, scopeProjectRoot)
      let canonical = normalized
      if (params.fileContext?.fileTreeSource !== 'virtual') {
        try {
          canonical = canonicalScopedToolPath(normalized, scopeProjectRoot)
        } catch {
          // SDK handlers remain the authoritative containment layer. Keep
          // lexical scope for missing paths so create operations still work.
        }
      }
      // READ-ONLY owned-temp and external-read exceptions, plus the WRITE-side
      // owned-temp exception. The SDK deliberately permits reads under the OS
      // temp roots (see read-files.ts `authorizeReadTarget` and read-logs.ts):
      // that is how a parent agent reads back tmux capture evidence and
      // background-job logs, and since containment widened to the whole temp
      // root it is also how an agent reads an ordinary `<tmp>/notes.txt`. It
      // equally permits reads strictly inside a root the user explicitly
      // allowlisted (the openbuff config directory for logs/state, plus any
      // `readableRoots` entry in openbuff.json). This backstop has no notion of
      // either namespace, so without the exceptions it refuses reads the SDK is
      // designed to allow.
      //
      // The SDK handlers of the EXEMPT tools (see EXTERNAL_READ_EXEMPT_TOOLS
      // and OWNED_TEMP_WRITE_EXEMPT_TOOLS) remain AUTHORITATIVE: they run the
      // real containment resolution (symlink dereferencing, strictly-inside
      // checks, and the fail-closed mandatory-sensitive refusal that keeps
      // `credentials.json` unreadable and unwritable), and the write handlers
      // additionally apply `ownedTempMutationRefusal` plus the usual
      // conditional-commit revalidation. This layer only stops pre-dispatch
      // refusal of paths those handlers will validate themselves, so a tool
      // whose handler does NOT contain (e.g. code_search, glob,
      // find_files_matching_content — they resolve an arbitrary caller `cwd`
      // and spawn a search there) is never exempted, for reads or writes.
      //
      // Access-scoped AND tool-scoped:
      //  - `isExternalReadPath` MUST NOT be consulted for writes. The external
      //    allowlist is READ-only by construction (there is no
      //    `external-write` scope), so a write into an allowlisted root stays
      //    hard-blocked here.
      //  - the owned-temp write exemption is tool-scoped for exactly the same
      //    reason the read one is: membership in the Set is a claim about the
      //    handler, not about the path.
      //
      // Every predicate gets the RAW caller path: each resolves its own input
      // and refuses any raw `..` segment itself, which is exactly the guard we
      // want. The project-relative `normalized` form would be a meaningless
      // `../..`-style string here.
      const externalReadAllowed =
        filesystemAccess.access === 'read' &&
        EXTERNAL_READ_EXEMPT_TOOLS.has(toolName) &&
        (isOwnedTempPath(rawPath) || isExternalReadPath(rawPath))
      // Ordering is deliberate on this hot path: the cheap access/Set checks
      // short-circuit before the filesystem-touching predicate, and
      // `isOwnedTempPath` only runs for paths that already failed the
      // in-project check.
      const ownedTempWriteAllowed =
        filesystemAccess.access === 'write' &&
        OWNED_TEMP_WRITE_EXEMPT_TOOLS.has(toolName) &&
        isOwnedTempPath(rawPath)
      const containmentExempt =
        !writerCeiling && (externalReadAllowed || ownedTempWriteAllowed)
      // A path "escapes" the project when it traverses above the root or is
      // absolute (either lexically or after canonicalization). Escapes are the
      // real containment boundary: an agent must never read or write outside
      // the project, so these are always hard-blocked — except for the exempt
      // owned-temp / allowlisted-external cases above.
      const outsideWriterProject =
        writerCeiling !== undefined &&
        (normalizedEscapesProject(normalized) || normalizedEscapesProject(canonical))
      const escapesProject =
        outsideWriterProject ||
        (hasFilesystemSandbox(params.fileSystem?.hostReadPolicy)
          ? (filesystemAccess.access === 'read'
              ? resolveProjectPathForRead(scopeProjectRoot, rawPath, params.fileSystem?.hostReadPolicy)
              : resolveProjectPath(scopeProjectRoot, rawPath)) === null
          : !containmentExempt &&
            (normalizedEscapesProject(normalized) || normalizedEscapesProject(canonical)))
      // An in-project path is a scope mismatch when it stays inside the project
      // but does not match the agent's declared filesystemScope patterns. Only
      // meaningful when the agent declared a scope for this access type. An
      // exempt owned-temp or allowlisted-external path is not in-project, so it
      // is never pattern-matched against filesystemScope globs: it is neither
      // hard-blocked above nor spuriously warned about below.
      const scopeMismatch =
        allowedPatterns !== undefined &&
        !escapesProject &&
        !containmentExempt &&
        !allowedPatterns.some(
          (pattern) =>
            scopePatternMatches(normalized, pattern) &&
            scopePatternMatches(canonical, pattern),
        )
      return { rawPath, normalized, canonical, escapesProject, scopeMismatch }
    })
    const escapedPaths = evaluatedPaths.filter(
      ({ escapesProject }) => escapesProject,
    )
    // Hard-block policy:
    //   - Escapes above the project root are always hard-blocked (read and
    //     write), for every agent regardless of configured filesystemScope.
    //     The project root is the real containment boundary and SDK handlers
    //     are authoritative.
    //   - In-project scope mismatches are NOT hard-blocked for either access.
    //     They proceed with a non-blocking warning below so a legitimate
    //     in-project operation is not stopped merely because the path was not
    //     pre-declared in the agent's filesystem scope.
    if (escapedPaths.length > 0) {
      if (writerCeiling) {
        refuseScopedWriter(`\`${toolName}\` requires paths in the admitted project workspace.`)
        return abortablePreviousToolCallFinished
      }
      const allowedSuffix = allowedPatterns
        ? ` Allowed patterns: ${allowedPatterns.join(', ')}.`
        : ''
      onResponseChunk({
        type: 'error',
        message: `Tool \`${toolName}\` was blocked by the ${agentTemplate.id} filesystem ${filesystemAccess.access} scope. Disallowed path(s): ${escapedPaths.map(({ rawPath }) => rawPath).join(', ')}.${allowedSuffix}`,
      })
      return abortablePreviousToolCallFinished
    }
    // Softened scope policy: an in-project read or write outside the declared
    // scope proceeds, but is surfaced as a non-blocking warning so the boundary
    // stays observable for diagnostics without hard-stopping legitimate work.
    // Only applies when the agent declared a scope for this access type.
    const scopeMismatchPaths = evaluatedPaths.filter(
      ({ scopeMismatch }) => scopeMismatch,
    )
    if (allowedPatterns && scopeMismatchPaths.length > 0) {
      logger.warn(
        {
          toolName,
          agentId: agentTemplate.id,
          outOfScopePaths: scopeMismatchPaths.map(({ rawPath }) => rawPath),
          allowedPatterns,
        },
        `Tool \`${toolName}\` accessed paths outside the ${agentTemplate.id} declared filesystem ${filesystemAccess.access} scope; proceeding with a warning.`,
      )
    }
  }

  const canSuggestFollowups = (agentState as { canSuggestFollowups?: boolean })
    .canSuggestFollowups
  // Gate system is active for base2-style agents that publish canSuggestFollowups
  // (true or false). Non-base2/custom agents leave it undefined and keep prior
  // followups behavior unchanged unless they already set the emitted flag.
  const gateSystemActive = canSuggestFollowups !== undefined

  // Last-tool enforcement: once followups have been emitted (or already appear
  // earlier in this step's toolCalls), only terminal companions may run. This
  // broadens the old file-edit-only block so spawn/search/validation cannot
  // continue after followups mid-turn. Shared with executeCustomToolCall so
  // custom/MCP tools cannot skip the same-step last-tool + emitted-flag check.
  const postFollowupsBlockReason = getPostSuggestFollowupsBlockReason({
    agentState,
    toolName,
    toolCalls,
  })
  if (postFollowupsBlockReason) {
    onResponseChunk({
      type: 'error',
      message: postFollowupsBlockReason,
      userMessage: FOLLOWUPS_ORDERING_USER_MESSAGE,
      autoRecovering: true,
    })
    recordRefusedSpawn('spawn_followups_blocked', postFollowupsBlockReason)
    return abortablePreviousToolCallFinished
  }

  if (toolName === 'suggest_followups') {
    if (
      canSuggestFollowups === false ||
      toolCalls.some((call) => isFileChangingTool(call.toolName))
    ) {
      onResponseChunk({
        type: 'error',
        message:
          'Tool `suggest_followups` is not available yet. GATE: PENDING (or final summary not written). End your turn so the runtime gate can clear. Call it only after GATE: PASSED, and only as the FINAL output of that turn: user-visible completion summary first, then git-committer if committing, then suggest_followups with nothing after it.',
        userMessage: FOLLOWUPS_ORDERING_USER_MESSAGE,
        autoRecovering: true,
      })
      return abortablePreviousToolCallFinished
    }
    // Mark followups as emitted only on the allow path (not early returns) so
    // later tool-call batches in the same step cannot run non-terminal work.
    // Only set when the gate system is active so custom agents stay free.
    if (gateSystemActive) {
      ;(
        agentState as { suggestFollowupsEmitted?: boolean }
      ).suggestFollowupsEmitted = true
    }
  }

  // Retract suggest_followups permission for the remainder of this step as
  // soon as a file-changing tool executes. canSuggestFollowups is computed
  // once at the top of the orchestrator's loop from the prior gate state;
  // without this, an LLM could make edits in one tool-call batch and then
  // call suggest_followups in a later batch of the same step (before the
  // post-step edits-detected block re-evaluates the gate), bypassing the
  // validation/reviewer gate. The same-batch case is already covered by the
  // toolCalls.some(isFileChangingTool) check above; this covers cross-batch.
  // Only retract when the gate system is active (canSuggestFollowups is
  // defined); non-base2/custom agents that never opted into the gate are
  // unaffected.
  if (
    isFileChangingTool(toolName) &&
    canSuggestFollowups !== undefined &&
    canSuggestFollowups !== false
  ) {
    ;(agentState as { canSuggestFollowups?: boolean }).canSuggestFollowups =
      false
  }

  // Preserve the submitted order for receipts, child events and the CLI's
  // optimistic cards. Only the gate's own input view excludes entries it
  // already refused. The handler receives refusals out of band, not from
  // model-controlled tool arguments.
  const resolvedSpawnTargets = new Map<number, ResolvedSpawnTarget>()
  let resolvedInlineSpawnTarget: ResolvedSpawnTarget | undefined
  const spawnPolicy = toolName === 'spawn_agents' || toolName === 'spawn_agent_inline'
    ? getProgrammaticSpawnPolicy({ ...params, fromHandleSteps })
    : 'declared'
  const initialSpawnCandidates = spawnAgents?.filter((_, index) => !spawnPreflightRejections.has(index))
  const runtimeSpawnLookups = new Map<number, PromiseSettledResult<ResolvedSpawnTarget>>()
  if (fromHandleSteps && initialSpawnCandidates) {
    const lookups = await Promise.allSettled(initialSpawnCandidates.map(agent =>
      validateAndGetAgentTemplate({
        ...params, agentTypeStr: agent.agent_type, parentAgentTemplate: agentTemplate, spawnPolicy,
      }),
    ))
    for (const [index, lookup] of lookups.entries()) {
      runtimeSpawnLookups.set(indices.get(initialSpawnCandidates[index])!, lookup)
    }
  }
  const isCommitterSpawn = (agent: NonNullable<typeof spawnAgents>[number]) => {
    const lookup = runtimeSpawnLookups.get(indices.get(agent)!)
    const resolved = lookup?.status === 'fulfilled' ? lookup.value : getModelTargetForSelector(agent.agent_type)
    const identities = resolved ? [resolved.agentType, resolved.agentTemplate.id] :
      legacyGenericSpawn && !fromHandleSteps ? [agent.agent_type] : []
    return identities.some(type => getSpawnAgentIdentityName(type) === 'git-committer')
  }
  const canonicalInput = toolCall.input as Record<string, unknown>
  let effectiveInput = initialSpawnCandidates
    ? { ...canonicalInput, agents: initialSpawnCandidates }
    : canonicalInput

  if (initialSpawnCandidates && canSuggestFollowups === false) {
    const eligibleAgents = initialSpawnCandidates.filter((agent) => {
      if (!isCommitterSpawn(agent)) return true
      rejectSpawnAgent(agent, 'spawn_gate_blocked', GIT_COMMITTER_WITHHELD_MESSAGE)
      return false
    })
    if (eligibleAgents.length !== initialSpawnCandidates.length) {
      onResponseChunk({
        type: 'error',
        message: GIT_COMMITTER_WITHHELD_MESSAGE,
        userMessage: GIT_COMMITTER_WITHHELD_USER_MESSAGE,
        autoRecovering: true,
      })
      if (eligibleAgents.length === 0) {
        recordSpawnRejections()
        return abortablePreviousToolCallFinished
      }
      effectiveInput = { ...effectiveInput, agents: eligibleAgents }
    }
  }

  // Deterministic playbook gate (memory playbook Phase 1). Deliberately placed
  // OUTSIDE the `canSuggestFollowups === false` condition ABOVE: a learned
  // playbook applies whether or not the validation/reviewer gate is open, so its
  // refusal is never conditional on the gate state. It covers the three tools a
  // playbook may target, is skipped entirely when the coordinator never
  // installed playbookContext (the common case), and is wrapped in try/catch so
  // a gate bug can never break tool dispatch (fail OPEN): only a 'blocked'
  // verdict — which requires BOTH an operator-opted 'block' mode AND a playbook
  // enforcing 'block' — aborts the call, through the existing abort barrier.
  const playbookContext = (
    agentState as AgentState & { playbookContext?: MemoryPlaybook[] }
  ).playbookContext
  if (
    playbookContext &&
    playbookContext.length > 0 &&
    (toolName === 'spawn_agents' ||
      toolName === 'spawn_agent_inline' ||
      toolName === 'run_terminal_command')
  ) {
    try {
      // The host's captured mode follows the actor into supervised children.
      // Legacy callers can still supply the gate's string environment key.
      const playbookGateEnv: Record<string, string | undefined> = {}
      for (const [key, value] of Object.entries(params.clientEnv)) {
        if (typeof value === 'string') playbookGateEnv[key] = value
      }
      if (params.playbookGateMode !== undefined) {
        playbookGateEnv.OPENBUFF_PLAYBOOK_GATE = params.playbookGateMode
      }
      const evidenceLog = sessionEvidenceLogFor(agentState)
      let validationEvidence: ValidationEvidenceContext | undefined
      if (params.getPlaybookValidationEvidence) {
        try {
          validationEvidence = await params.getPlaybookValidationEvidence({
            runId: params.runId,
            rootRunId: params.ancestorRunIds?.[0] ?? params.runId,
            agentId: agentState.agentId,
          })
          // Receipt ingestion is exclusively from the host callback. Neither
          // input, model output nor native tool-result JSON can attest a check.
          for (const receipt of validationEvidence?.receipts ?? []) {
            if (
              !evidenceLog.entries.some(
                (entry) =>
                  entry.kind === 'validationSucceeded' &&
                  entry.receipt.receiptId === receipt.receiptId,
              )
            ) {
              recordSessionValidationEvidence(evidenceLog, receipt)
            }
          }
        } catch (error) {
          // Unavailable validation evidence must remain unsatisfied even in
          // block mode; do not let this reach the dispatch fail-open catch.
          validationEvidence = undefined
          logger.debug(
            { error, toolName },
            'Validation receipt lookup failed; required evidence remains unsatisfied',
          )
        }
      }
      let terminalActions: readonly PlaybookTerminalAction[] | undefined
      if (
        toolName === 'run_terminal_command' &&
        typeof effectiveInput.command === 'string' &&
        params.classifyPlaybookTerminalActions
      ) {
        try {
          terminalActions = await params.classifyPlaybookTerminalActions(
            effectiveInput.command,
          )
        } catch (error) {
          // The action is unknown on classifier failure. Preserve potential
          // obligations conservatively without parsing shell text ourselves.
          terminalActions = ['git-commit', 'git-push', 'git-stage']
          logger.debug(
            { error, toolName },
            'Terminal classification failed; retaining potentially applicable procedures',
          )
        }
      }
      // One clock read shared by the gate evaluation and the verdict history
      // below, so every recorded verdict is stamped with exactly the time the
      // gate evaluated it.
      const gateNowMs = (params.clock ?? realClock).now()
      const verdicts = evaluatePlaybookGate({
        toolName,
        input: effectiveInput,
        playbooks: playbookContext,
        evidenceLog,
        nowMs: gateNowMs,
        env: playbookGateEnv,
        applicability: {
          ...(
            agentState as AgentState & {
              playbookApplicability?: PlaybookApplicabilityContext
            }
          ).playbookApplicability,
          actorAgentType: agentTemplate.id,
          nowMs: gateNowMs,
        },
        terminalActions,
        validationEvidence,
      })
      const gateHistory = sessionGateHistoryFor(agentState)
      let playbookBlocked = false
      for (const verdict of verdicts) {
        // Phase 4 comply detection: every verdict the gate produced lands in
        // the per-agent-state gate history FIRST, so a later satisfied call
        // can correlate blocked(sig) → allowed(sig) within the session.
        recordSessionGateOutcome(gateHistory, {
          playbookId: verdict.playbook.playbookId,
          triggerSignature: verdict.playbook.triggerSignature,
          outcome: verdict.outcome,
          atMs: gateNowMs,
        })
        if (verdict.outcome === 'allowed') {
          // An `allowed` verdict is behavior-invisible: no error chunk, no
          // dispatch change, and NO store report for the allowed outcome
          // itself (the outcome mapping's counter effect is '—'). Its only
          // effects are the history entry above and, when this same trigger
          // signature was BLOCKED earlier in the session, exactly ONE
          // 'compliedAfterBlock' report through the same isolation seam —
          // never for a heeded warn.
          if (
            correlateCompliedAfterBlock(gateHistory, {
              triggerSignature: verdict.playbook.triggerSignature,
            })
          ) {
            reportPlaybookGateOutcome({
              deps: {
                onPlaybookGateOutcome: params.onPlaybookGateOutcome,
                logger,
              },
              event: {
                playbookId: verdict.playbook.playbookId,
                triggerSignature: verdict.playbook.triggerSignature,
                outcome: 'compliedAfterBlock',
              },
            })
          }
          continue
        }
        onResponseChunk({
          type: 'error',
          message: verdict.message,
          autoRecovering: true,
        })
        // Producer outcome report (Phase 4 counter seam): fires for every
        // warned/blocked verdict, immediately after its error chunk and inside
        // the SAME loop iteration — never after the abort return below. The
        // reporter isolates the emission, so a throwing or rejecting producer
        // can never reach this block's fail-open catch and let a BLOCKED call
        // proceed. Additive-optional: an absent dep reports nothing.
        reportPlaybookGateOutcome({
          deps: {
            onPlaybookGateOutcome: params.onPlaybookGateOutcome,
            logger,
          },
          event: {
            playbookId: verdict.playbook.playbookId,
            triggerSignature: verdict.playbook.triggerSignature,
            outcome: verdict.outcome,
          },
        })
        // A 'warned' verdict is advisory only: it must never abort dispatch.
        if (verdict.outcome === 'blocked') playbookBlocked = true
      }
      if (playbookBlocked) {
        recordRefusedSpawn('spawn_playbook_blocked', 'Spawn was refused by the active playbook.')
        return abortablePreviousToolCallFinished
      }
    } catch (error) {
      logger.debug(
        { error, toolName },
        'Playbook gate failed internally; proceeding with tool dispatch (fail-open)',
      )
    }
  }

  // Independent of the canSuggestFollowups === false block above: even when the
  // finalization gate is otherwise open (canSuggestFollowups !== false), a turn
  // can end green on file A (validated + reviewed) while an unrelated dirty file
  // B was never validated. base2 publishes uncommittedUnvalidatedFiles (dirty
  // working-tree files not covered by a green gate pass); refuse to stage any of
  // them via git-committer. Only applies when the gate system is active
  // (canSuggestFollowups !== undefined); non-base2/custom agents leave it
  // undefined and are unaffected.
  //
  // Durable COMMIT ANYWAY bypass: once base2 publishes
  // commitScopeBypassAuthorized === true (the user replied with the exact
  // standalone phrase "COMMIT ANYWAY"), this uncommitted-unvalidated-files
  // guard is skipped for the rest of the session — but ONLY for git-committer
  // spawns whose owned_paths stay within the file set recorded in
  // commitScopeBypassRecord.unvalidatedFiles at authorization time. A file
  // that becomes dirty AFTER authorization is not in the recorded set, so a
  // commit claiming it is still blocked below. The bypass affects ONLY this
  // guard: the earlier canSuggestFollowups === false gate-not-green guard
  // above stays fully in force, so COMMIT ANYWAY never lets a commit land
  // while validation/review is still pending or failing.
  const commitScopeBypassAuthorized =
    (agentState as { commitScopeBypassAuthorized?: unknown })
      .commitScopeBypassAuthorized === true
  const commitScopeBypassRecord = (
    agentState as { commitScopeBypassRecord?: unknown }
  ).commitScopeBypassRecord
  if (toolName === 'spawn_agents' && canSuggestFollowups !== undefined) {
    const hasUncommittedUnvalidatedFiles = Object.hasOwn(
      agentState,
      'uncommittedUnvalidatedFiles',
    )
    const uncommittedUnvalidatedFiles = (
      agentState as { uncommittedUnvalidatedFiles?: unknown }
    ).uncommittedUnvalidatedFiles
    const metadataMalformed =
      hasUncommittedUnvalidatedFiles &&
      !Array.isArray(uncommittedUnvalidatedFiles)
    const agents = effectiveInput.agents as typeof spawnAgents
    if (
      (metadataMalformed ||
        (Array.isArray(uncommittedUnvalidatedFiles) &&
          uncommittedUnvalidatedFiles.length > 0)) &&
      Array.isArray(agents)
    ) {
      // Canonicalize both sides before comparison. The base steps mirror
      // agents/base2/gate-paths.ts normalizeGateFilePath (which base2 uses to
      // build the published dirty set): trim + backslashes -> '/', reject any
      // '..' segment (uncanonicalizable), strip a leading 'file://', strip a
      // leading-slash drive prefix ('/C:/'), collapse an in-cwd absolute path
      // to its repo-relative form (and reject absolute paths outside cwd),
      // strip ALL leading './', strip trailing '/'. This copy then ALSO
      // collapses interior '/./' and '//' segments, which
      // normalizeGateFilePath and the base2 handleSteps inline copy do NOT do.
      // That extra collapse is safe here because this function normalizes BOTH
      // the dirty set and the owned_paths, so both sides get the same canonical
      // form; it only makes the coverage matcher robust to interior-segment
      // aliases. Replicated inline (no cross-package import) so an absolute or
      // non-canonical owned_path can't evade the relative dirty entries.
      const normalizeCoveragePath = (value: string): string => {
        let normalized = String(value).trim().replace(/\\/g, '/')
        if (!normalized) return ''
        if (normalized.split('/').includes('..')) return ''
        if (normalized.startsWith('file://')) {
          normalized = normalized.slice('file://'.length)
        }
        if (/^\/[A-Za-z]:\//.test(normalized)) {
          normalized = normalized.slice(1)
        }
        const rawRoot = params.fileContext?.projectRoot
        const cwd = (
          typeof rawRoot === 'string' && rawRoot.trim().length > 0
            ? rawRoot
            : typeof process === 'object' &&
                process !== null &&
                typeof process.cwd === 'function'
              ? process.cwd()
              : ''
        )
          .replace(/\\/g, '/')
          .replace(/\/+$/, '')
        const isAbsolute =
          normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)
        if (
          isAbsolute &&
          (!cwd || (normalized !== cwd && !normalized.startsWith(`${cwd}/`)))
        ) {
          return ''
        }
        if (cwd && (normalized === cwd || normalized.startsWith(`${cwd}/`))) {
          normalized = normalized.slice(cwd.length).replace(/^\/+/, '')
        }
        while (normalized.startsWith('./')) {
          normalized = normalized.slice(2)
        }
        normalized = normalized.replace(/\/+$/, '')
        // Collapse into git-pathspec-canonical form: git resolves interior
        // '/./' and '//' and a bare '.'/'./' the same as the collapsed path,
        // so drop every empty and '.' segment. This makes '.' and './' collapse
        // to '' (fail closed via ownedPathCoversDirtyFile's `if (!p) return
        // true`), canonicalizes 'src/./b.ts' and 'src//b.ts' to 'src/b.ts', and
        // leaves normal paths like 'src/b.ts' unchanged.
        normalized = normalized
          .split('/')
          .filter((segment) => segment !== '' && segment !== '.')
          .join('/')
        return normalized.trim()
      }
      const publishedDirtyFiles = Array.isArray(uncommittedUnvalidatedFiles)
        ? uncommittedUnvalidatedFiles
        : undefined
      const dirtyFiles = (publishedDirtyFiles ?? [])
        .filter((file): file is string => typeof file === 'string')
        .map(normalizeCoveragePath)
        .filter((file) => file.length > 0)
      // Fail-closed guard (RF-3): malformed metadata is inherently uncertain;
      // otherwise the outer `length > 0` check ran on the RAW published list,
      // but entries can drop out during canonicalization
      // (non-string, empty, '..' traversal, or absolute-outside-cwd all map to
      // ''). If the surviving clean dirty set is smaller than the raw published
      // list, there is at least one dirty file we cannot reason about, so we
      // cannot prove any owned_path misses it. Treat the dirty set as covering
      // everything so git-committer is blocked rather than silently allowed to
      // stage an unvalidated change.
      const dirtySetUncertain =
        metadataMalformed ||
        (publishedDirtyFiles !== undefined &&
          dirtyFiles.length < publishedDirtyFiles.length)
      // Coverage rule: owned_path `p` covers dirty file `f` iff f === p OR f
      // starts with `p + '/'` (segment-boundary directory prefix). A bare
      // startsWith is deliberately avoided so `src` does not match `src2/x.ts`.
      // Fail closed: an uncertain dirty set (see above) blocks every
      // git-committer, and an owned_path that cannot be canonicalized to a
      // clean repo-relative path (absolute-outside-cwd, '..' traversal, etc.)
      // is treated as covering a dirty file so it can't evade the gate.
      const ownedPathCoversDirtyFile = (ownedPath: string): boolean => {
        if (dirtySetUncertain) return true
        const p = normalizeCoveragePath(ownedPath)
        if (!p) return true
        return dirtyFiles.some((f) => f === p || f.startsWith(`${p}/`))
      }
      // The specific normalized dirty files an owned_path covers. Fails closed
      // alongside ownedPathCoversDirtyFile: an uncertain dirty set or an
      // uncanonicalizable owned_path counts as covering the whole known dirty
      // set. Used to name the blocking file(s) in the refusal error below.
      const dirtyFilesCoveredByOwnedPath = (ownedPath: string): string[] => {
        if (dirtySetUncertain) return dirtyFiles
        const p = normalizeCoveragePath(ownedPath)
        if (!p) return dirtyFiles
        return dirtyFiles.filter((f) => f === p || f.startsWith(`${p}/`))
      }
      // The normalized file set the durable COMMIT ANYWAY bypass was recorded
      // against (commitScopeBypassRecord.unvalidatedFiles at authorization
      // time). Canonicalized with the same normalizeCoveragePath helper as the
      // dirty set and the owned_paths so all three sides compare in the same
      // form; entries that cannot be canonicalized drop out, so an
      // uncanonicalizable owned_path can never match the recorded set here and
      // still fails closed through ownedPathCoversDirtyFile below.
      const recordedBypassFileList =
        commitScopeBypassRecord !== null &&
        typeof commitScopeBypassRecord === 'object'
          ? (commitScopeBypassRecord as Record<string, unknown>)
              .unvalidatedFiles
          : undefined
      const recordedBypassFiles: string[] = (
        Array.isArray(recordedBypassFileList) ? recordedBypassFileList : []
      )
        .filter((file): file is string => typeof file === 'string')
        .map(normalizeCoveragePath)
        .filter((file) => file.length > 0)
      // The unvalidated dirty files that refused git-committer agents tried to
      // stage; surfaced in the block error below so the refusal names the
      // specific file(s) instead of a generic "not available yet" message.
      const blockingDirtyFiles = new Set<string>()
      const filteredAgents = agents.filter((agent) => {
        if (!isCommitterSpawn(agent)) return true
        const agentParams = (agent as Record<string, unknown>).params
        const ownedPaths =
          agentParams && typeof agentParams === 'object'
            ? (agentParams as Record<string, unknown>).owned_paths
            : undefined
        // Missing/empty/non-array owned_paths covers nothing here; the existing
        // gate-state guard and git-committer's own required owned_paths schema
        // handle that path. Do not block on it. An EMPTY array ([]) instead
        // falls through to the scoped-bypass `every` check (vacuously true for
        // []) and then the dirty-coverage check — so an authorized bypass with
        // owned_paths: [] is allowed while a non-bypassed one is handled by the
        // normal dirty-file filter.
        if (!Array.isArray(ownedPaths)) {
          return true
        }
        // Scoped COMMIT ANYWAY bypass: keep this git-committer only when the
        // bypass was authorized AND every owned_path (canonicalized the same
        // way as the recorded set) is contained in the recorded bypass file
        // set. An empty recorded set contains nothing, and an owned_path that
        // canonicalizes away can never match it, so both cases fall through
        // to the normal dirty-file filtering below (which fails closed on an
        // uncanonicalizable owned_path).
        if (
          commitScopeBypassAuthorized &&
          ownedPaths.every(
            (ownedPath) =>
              typeof ownedPath === 'string' &&
              recordedBypassFiles.includes(normalizeCoveragePath(ownedPath)),
          )
        ) {
          return true
        }
        const coversDirty = ownedPaths.some((ownedPath) => {
          if (
            typeof ownedPath !== 'string' ||
            !ownedPathCoversDirtyFile(ownedPath)
          ) {
            return false
          }
          for (const file of dirtyFilesCoveredByOwnedPath(ownedPath)) {
            blockingDirtyFiles.add(file)
          }
          return true
        })
        if (coversDirty) {
          rejectSpawnAgent(agent, 'spawn_commit_scope_blocked', 'The requested commit scope covers unvalidated dirty files.')
        }
        return !coversDirty
      })
      if (filteredAgents.length < agents.length) {
        const blockedFiles =
          blockingDirtyFiles.size > 0
            ? Array.from(blockingDirtyFiles).join(', ')
            : dirtyFiles.length > 0
              ? dirtyFiles.join(', ')
              : '(unknown files)'
        onResponseChunk({
          type: 'error',
          message: `git-committer blocked by unvalidated dirty file(s): ${blockedFiles}. These working-tree files were left pending and have not passed the validation/reviewer gate, so the committer will not stage them. Either wait for the gate to pass for those files, or reply "COMMIT ANYWAY" to authorize committing despite them.`,
        })
        if (filteredAgents.length === 0) {
          recordSpawnRejections()
          return abortablePreviousToolCallFinished
        }
        effectiveInput = { ...effectiveInput, agents: filteredAgents }
      }
    }
  }
  if (spawnAgents) {
    const agents = effectiveInput.agents as typeof spawnAgents
    if (agents) {
      // Pre-flight size warning: a single agent entry whose serialized form
      // exceeds 4KB is likely carrying a large file body or heredoc inside
      // params.command — the canonical truncation anti-pattern. Surface a
      // non-blocking logger.warn so the signal is observable without
      // disrupting the call. The prompt guard (Fix A) is the primary
      // prevention; this is the safety net.
      const MAX_SINGLE_AGENT_PAYLOAD_CHARS = 4_000
      // Conservative pre-screen threshold: JSON.stringify adds structural
      // overhead (quotes, braces, commas, escaping) on top of the raw
      // string/key content, so an entry whose raw content is somewhat below the
      // limit can still serialize past it. Trigger the exact serialized-length
      // check at half the limit so near-boundary oversized entries are not
      // missed, while still skipping truly small entries on the hot spawn path.
      const PAYLOAD_PRESCREEN_CHARS = Math.floor(
        MAX_SINGLE_AGENT_PAYLOAD_CHARS / 2,
      )
      // Depth cap guards against pathological/cyclic object graphs if this
      // walk is ever reused on untrusted (non-JSON) input. Parsed JSON is
      // acyclic and agent payloads are shallow, so the cap is never hit in
      // practice; beyond it we stop descending (treated as not-oversized).
      const MAX_PAYLOAD_WALK_DEPTH = 64
      const couldExceedPayloadLimit = (value: unknown): boolean => {
        let total = 0
        const walk = (node: unknown, depth: number): boolean => {
          if (depth > MAX_PAYLOAD_WALK_DEPTH) return false
          if (typeof node === 'string') {
            total += node.length
            return total >= PAYLOAD_PRESCREEN_CHARS
          }
          if (Array.isArray(node)) {
            for (const item of node) {
              if (walk(item, depth + 1)) return true
            }
            return false
          }
          if (node && typeof node === 'object') {
            for (const [key, val] of Object.entries(node)) {
              total += key.length
              if (total >= PAYLOAD_PRESCREEN_CHARS) return true
              if (walk(val, depth + 1)) return true
            }
          }
          return false
        }
        return walk(value, 0)
      }
      for (const agent of agents) {
        if (!couldExceedPayloadLimit(agent)) continue
        let serialized: string
        try {
          serialized = JSON.stringify(agent)
        } catch {
          continue
        }
        if (serialized.length > MAX_SINGLE_AGENT_PAYLOAD_CHARS) {
          const agentType =
            agent &&
            typeof agent === 'object' &&
            typeof (agent as Record<string, unknown>).agent_type === 'string'
              ? String((agent as Record<string, unknown>).agent_type)
              : 'unknown'
          logger.warn(
            {
              agentType,
              serializedLength: serialized.length,
              limit: MAX_SINGLE_AGENT_PAYLOAD_CHARS,
            },
            'spawn_agents entry exceeds the soft payload size limit; the transport may truncate it. Consider authoring large file bodies with write_file/edit_transaction and running them via a short basher command.',
          )
        }
      }
      const errors: string[] = []
      for (const agent of agents) {
        const { agent_type: selector, prompt, params: spawnParams } = agent
        const index = indices.get(agent)!
        const reject = (code: string, message: string, extra?: JSONObject, hint?: string) => {
          rejectSpawnAgent(agent, code, message, extra)
          errors.push(hint ?? message)
        }
        if (!selector) {
          reject('spawn_invalid_arguments', 'Agent entry missing agent_type')
          continue
        }
        const omission = describeOmittedSpawn(selector)
        if (omission) {
          reject(omission.errorCode, omission.errorMessage, { reason: omission.reason })
          continue
        }
        if (fallbackGenericSelectors && (
          !fallbackGenericSelectors.has(selector) ||
          (modelSpawnCatalog?.bySelector.has(selector) && !getTargetForPublishedSelector(selector))
        )) {
          reject('spawn_not_allowed', 'The selector or its resolved target was not advertised by the generic spawn tool.', { reason: 'not_advertised' })
          continue
        }
        const modelTarget = getModelTargetForSelector(selector)
        const runtimeLookup = runtimeSpawnLookups.get(index)
        if (runtimeLookup?.status === 'rejected') {
          const error = runtimeLookup.reason
          if (error instanceof SpawnTargetResolutionError) reject(error.code, error.message)
          else {
            logger.warn({ error, toolName, toolCallId, spawnIndex: index }, 'Agent lookup failed during spawn preflight')
            reject('spawn_unavailable', 'Agent could not be loaded.')
          }
          continue
        }
        const target = modelTarget ?? runtimeLookup?.value
        if (!target) {
          reject('spawn_not_allowed', toolNames.includes(selector as ToolName)
            ? toolNotAgentError(selector)
            : `Agent "${selector}" is not available to spawn`)
          continue
        }
        if (isContextPrunerAgentId(target.agentTemplate.id) || isContextPrunerAgentId(target.agentType)) {
          const internal = spawnSelectorOmissionDiagnostic('internal_only')
          reject(internal.errorCode, internal.errorMessage, { reason: internal.reason })
          continue
        }
        try {
          validateAgentInput(target.agentTemplate, target.agentType, prompt, spawnParams)
          resolvedSpawnTargets.set(index, target)
        } catch (error) {
          logger.warn({ error, toolName, toolCallId, spawnIndex: index }, 'Agent input rejected during spawn preflight')
          const recoveryHint = extractSanitizedSpawnRecoveryHint(error)
          const validationIssues = extractSpawnValidationIssues(error)
          reject('spawn_invalid_arguments', SPAWN_HANDLER_FAILURE_MESSAGE, {
            ...(recoveryHint && { recoveryHint }),
            ...(validationIssues && { validationIssues }),
          }, recoveryHint)
        }
      }
      if (errors.length > 0) {
        const allFailed = resolvedSpawnTargets.size === 0
        onResponseChunk({
          type: 'error',
          message: allFailed
            ? `All agents could not be spawned: ${errors.join('; ')}`
            : `Some agents could not be spawned: ${errors.join('; ')}. Proceeding with valid agents only.`,
          userMessage: SPAWN_INVALID_PARAMS_USER_MESSAGE,
          autoRecovering: true,
        })
      }
    }
  } else if (toolName === 'spawn_agent_inline') {
    const inlineInput = effectiveInput as {
      agent_type?: unknown
      prompt?: unknown
      params?: unknown
    }
    if (typeof inlineInput.agent_type === 'string') {
      try {
        const validated = await validateAndGetAgentTemplate({
          ...params,
          agentTypeStr: inlineInput.agent_type,
          parentAgentTemplate: agentTemplate,
          spawnPolicy,
        })
        validateAgentInput(
          validated.agentTemplate,
          validated.agentType,
          typeof inlineInput.prompt === 'string'
            ? inlineInput.prompt
            : undefined,
          inlineInput.params,
        )
        resolvedInlineSpawnTarget = validated
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        onResponseChunk({
          type: 'error',
          message,
          userMessage: SPAWN_INVALID_PARAMS_USER_MESSAGE,
          autoRecovering: true,
        })
        logger.debug(
          { toolName, error: message },
          'spawn_agent_inline input failed pre-publication validation',
        )
        recordPreDispatchResult(jsonToolResult({
          errorCode: 'spawn_preflight_failed',
          errorMessage: 'Inline spawn failed preflight. Check the agent type and arguments.',
        }))
        return abortablePreviousToolCallFinished
      }
    }
  }

  // Only emit tool_call event after permission check passes. Give a local
  // interactive host a capability tied to this exact event, not to an id or input field.
  const renderDelivery = toolName === 'render_ui' && params.awaitRenderUIDelivery
    ? beginRenderUIDelivery(params.signal)
    : undefined
  onResponseChunk({
    type: 'tool_call',
    toolCallId,
    toolName,
    input: canonicalInput,
    agentId: agentState.agentId,
    parentAgentId: agentState.parentId,
    includeToolCall: !excludeToolFromMessageHistory,
    ...(queued !== undefined && { queued }),
    ...(renderDelivery && { [pendingRenderUIDelivery]: renderDelivery.offer }),
  })

  // When this write is queued behind a prior same-path write, emit a
  // `tool_start` transition once the barrier resolves so the CLI can flip the
  // block from "queued" to "pending". This is non-blocking: we do NOT await
  // `previousToolCallFinished` here (the handler still awaits it internally;
  // double-resolution is harmless). Attach the `.then` immediately after the
  // `tool_call` emit so ordering vs `tool_result` is guaranteed.
  if (queued === true) {
    abortablePreviousToolCallFinished.then(
      () => onResponseChunk({ type: 'tool_start', toolCallId }),
      () => {},
    )
  }

  // Cast to any to avoid type errors
  const handler = codebuffToolHandlers[
    toolName
  ] as unknown as CodebuffToolHandlerFunction<T>

  const finalToolCall = toolCall

  toolCalls.push(finalToolCall)
  // Dispatch, journaling and events use the canonical spawn batch. Replay to
  // the model uses the name and argument envelope that it could actually call.
  if (!excludeToolFromMessageHistory) {
    if (directSpawnTarget && spawnAgents?.length === 1) {
      const { agent_type: _selector, ...providerInput } = spawnAgents[0]
      toolCallsToAddToMessageHistory.push({
        ...finalToolCall, toolName: directSpawnTarget.toolName, input: providerInput,
      })
    } else {
      toolCallsToAddToMessageHistory.push(finalToolCall)
    }
  }

  let canonicalReceipt: unknown
  let handlerSucceeded = false
  let clientDelegated = false
  const toolResultPromise = Promise.resolve().then(() => {
    params.signal.throwIfAborted()
    return handler({
      ...params,
      toolCall: finalToolCall,
      ...(spawnAgents && {
        spawnPreflightRejections,
        resolvedSpawnTargets,
      }),
      ...(resolvedInlineSpawnTarget && { resolvedInlineSpawnTarget }),
      renderUIAcknowledgement: renderDelivery?.acknowledgement,
      previousToolCallFinished: abortablePreviousToolCallFinished,
      writeToClient: onResponseChunk,
      requestClientToolCall: (async (
        clientToolCall: ClientToolCall<T extends ClientToolName ? T : never>,
      ) => {
        clientDelegated = true
        if (params.signal.aborted) {
          return []
        }

        const dispatch = () => requestToolCall({
          userInputId,
          callId: clientToolCall.toolCallId,
          toolName: clientToolCall.toolName,
          input: clientToolCall.input,
          signal: params.signal,
        })
        // Carry the exact actor-scoped path constraint to the host's native
        // filesystem authority. It rechecks the actual resolved paths before
        // any commit; these are not input fields a model can forge or omit.
        const clientToolResult = await (writerMutation
          ? withWriterMutationConstraint(writerMutation, dispatch)
          : dispatch())
        canonicalReceipt = clientToolResult.canonicalReceipt
        const clientOutput = clientToolResult.output as CodebuffToolOutput<T>
        if (getToolMetadata(toolName).resultContract !== 'mutation_v1') {
          return clientOutput
        }
        if (writerMutation && canonicalReceipt === undefined) {
          const refusal = nativeToolResultErrorOutputV1Schema.safeParse(clientOutput)
          const value = refusal.data?.[0].value
          if (value?.error.code === 'blocked' && value.toolName === toolName &&
            value.lifecycle.callId === toolCall.toolCallId)
            return clientOutput
        }
        const mutationPart = clientOutput.find(
          (part) => part.type === 'json' && part.value,
        )
        const receiptRecord =
          canonicalReceipt && typeof canonicalReceipt === 'object'
            ? (canonicalReceipt as Record<string, unknown>)
            : undefined
        const mutationRecord =
          mutationPart?.type === 'json' &&
          mutationPart.value &&
          typeof mutationPart.value === 'object'
            ? (mutationPart.value as Record<string, unknown>)
            : undefined
        const operationId =
          typeof mutationRecord?.operationId === 'string'
            ? mutationRecord.operationId
            : typeof receiptRecord?.operationId === 'string'
              ? receiptRecord.operationId
              : `${clientToolCall.toolCallId}:unconfirmed`
        const reconciled = reconcileFileMutationResultV1({
          lifecycle: {
            kind: 'tool_lifecycle',
            version: 1,
            callId: clientToolCall.toolCallId,
            sequence: 0,
            state: 'succeeded',
          },
          operationId,
          handlerResult: mutationRecord,
          receipt: canonicalReceipt,
          capabilityScope: {
            // Empty projectId is intended: readCapabilityMatchesScope then fails to match, so the pass reports "unconfirmed" instead of throwing.
            projectId: resolveProjectRootOrEmpty(params.fileContext),
            runId: params.runId,
          },
        })
        return jsonToolResult(reconciled.mutation) as CodebuffToolOutput<T>
      }) as any,
    })
  }).then(result => {
    handlerSucceeded = true
    return result
  })

  // NOTE (spawn-failure MIGRATION NOTE sync, RF-5): the underlying handler
  // error MUST be logged here via logger.warn. `buildSpawnAgentsHandlerFailureOutput`
  // intentionally does NOT interpolate the raw error into agent-visible output
  // (see its MIGRATION NOTE), so this call site is the single logging point for
  // that error. If this `.catch` is ever refactored, preserve the
  // `logger.warn({ error, toolName, toolCallId }, ...)` contract or the error
  // becomes silently lost for spawned agents.
  const recoverableToolResultPromise = toolResultPromise.catch((error) => {
    uncertainJournalHandlers.add(params)
    params.signal.throwIfAborted()
    if (isAbortError(error)) throw error
    logger.warn(
      { error, toolName, toolCallId: toolCall.toolCallId },
      'Native tool handler failed after tool-call publication; returning a terminal failure result',
    )
    return {
      output:
        toolName === 'spawn_agents'
          ? buildSpawnAgentsHandlerFailureOutput(finalToolCall.input, error, spawnPreflightRejections)
          : (buildNativeToolResultErrorOutputV1({
              toolName,
              callId: toolCall.toolCallId,
              issueCount: 1,
              message: `The ${toolName} handler failed after the tool call started: ${error instanceof Error ? error.message : String(error)}. No successful result is confirmed.`,
            }) as CodebuffToolOutput<T>),
    } as Awaited<ReturnType<typeof handler>>
  })

  return recoverableToolResultPromise.then(async ({ output, creditsUsed }) => {
    const completedLocalRecord = toolName === 'record_decision' && handlerSucceeded && !clientDelegated
    // A completed local record must be validated/retained before cancellation
    // stops the run. Failed, recovered and delegated results keep the old guard.
    if (!completedLocalRecord) params.signal.throwIfAborted()
    let nativeOutputValid = false
    let validatedOutput = output
    if (toolName === 'read_files') {
      const parsed = toolParams.read_files.outputSchema.safeParse(output)
      if (!parsed.success) {
        logger.error(
          {
            toolCallId: toolCall.toolCallId,
            issues: parsed.error.issues,
          },
          'Native read_files output failed schema validation',
        )
        const input = finalToolCall.input as {
          paths?: string[]
          ranges?: Array<{ path: string }>
          symbols?: Array<{ path: string }>
        }
        const selectors = [
          ...(input.paths ?? []).map((path) => ({
            selector: 'file' as const,
            path,
          })),
          ...(input.ranges ?? []).map((range) => ({
            selector: 'range' as const,
            path: range.path,
          })),
          ...(input.symbols ?? []).map((symbol) => ({
            selector: 'symbols' as const,
            path: symbol.path,
          })),
        ]
        const results: ReadFilesItemV1[] = (
          selectors.length > 0
            ? selectors
            : [{ selector: 'file' as const, path: '<read_files>' }]
        ).map((selector, requestIndex) => ({
          ...selector,
          requestIndex,
          status: 'error' as const,
          error: {
            code: 'io_error' as const,
            message:
              'The read_files harness produced a malformed result. Retry the read; no read authorization was granted.',
            retryable: true,
            recovery: 'read_again' as const,
          },
        }))
        for (const { path } of selectors) {
          delete params.fileProcessingState.readAuthorizationsByPath?.[path]
          delete params.fileProcessingState.readAuthorizationHashesByPath?.[
            path
          ]
          delete params.fileProcessingState.rawReadAuthorizationHashesByPath?.[
            path
          ]
          delete params.fileProcessingState
            .modelVisibleReadAuthorizationHashesByPath?.[path]
          delete params.fileProcessingState
            .modelVisibleRawReadAuthorizationHashesByPath?.[path]
          delete params.fileProcessingState.confirmedPostEditAnchorsByPath?.[
            path
          ]
          params.fileProcessingState.failedEditRequiresReadByPath[path] = true
        }
        validatedOutput = jsonToolResult(
          buildReadFilesResultV1(results),
        ) as typeof output
      }
    } else {
      const normalized = normalizeNativeToolOutput({
        toolName,
        toolCallId: toolCall.toolCallId,
        output,
        canonicalReceipt,
        capabilityScope: {
          // Empty projectId is intended: readCapabilityMatchesScope then fails to match, so the pass reports "unconfirmed" instead of throwing.
          projectId: resolveProjectRootOrEmpty(params.fileContext),
          runId: params.runId,
        },
        confirmedPostEditAnchorsByPath:
          params.fileProcessingState.confirmedPostEditAnchorsByPath,
      })
      validatedOutput = normalized.output
      nativeOutputValid = normalized.valid
      if (!normalized.valid) {
        logger.error(
          {
            toolCallId: toolCall.toolCallId,
            toolName,
            issueCount: normalized.issues.length,
            issues: normalized.issues.map((issue) => issue.message),
          },
          'Native tool output failed schema validation',
        )
      }
    }
    if (toolName === 'write_audit_findings' && handlerSucceeded && nativeOutputValid) {
      retainScopedAuditToolReceipt(agentState, validatedOutput)
    }
    const completedSuccessfulRecord = completedLocalRecord && nativeOutputValid && !outputCarriesToolError(output) && !outputCarriesToolError(validatedOutput)
    if (!completedSuccessfulRecord) params.signal.throwIfAborted()
    if (completedSuccessfulRecord) {
      const local = toolParams.record_decision.outputSchema.safeParse(validatedOutput).data
      const value = local?.[0].value
      if (local && value && !('errorMessage' in value)) {
        const identity = params.executionIdentity
        const durability = identity
          ? await observeCompletedNativeTool(params, {
              actor: Object.freeze({ runId: identity.runId, rootRunId: identity.rootRunId, agentId: identity.agentId }),
              executionIdentity: identity,
              toolName: 'record_decision',
              callId: toolCall.toolCallId,
              userInputId,
              input: cloneDeep(finalToolCall.input) as NativeToolObservation['input'],
              output: cloneDeep(local),
              signal: params.signal,
            })
          : { status: 'unavailable' as const }
        validatedOutput = jsonToolResult({ ...value, durability }) as typeof output
      }
    }
    const lifecycleTags = lifecycleTagsForToolResult(toolName)
    const toolResult: ToolMessage = {
      role: 'tool',
      toolName,
      toolCallId: toolCall.toolCallId,
      content: validatedOutput,
      sentAt: (params.clock ?? realClock).now(),
      ...(lifecycleTags.length > 0 && { tags: lifecycleTags }),
    }

    onResponseChunk({
      type: 'tool_result',
      toolCallId: toolResult.toolCallId,
      toolName: toolResult.toolName,
      output: toolResult.content,
      agentId: agentState.agentId,
      parentAgentId: agentState.parentId,
    })

    toolResults.push(toolResult)

    // Playbook-gate evidence: this is the single post-dispatch finalization
    // point for a native tool result, so the ledger records exactly one entry
    // per successful call (failures carry an `errorMessage` and record nothing).
    recordToolEvidence({
      agentState,
      toolName,
      input: toolCall.input as Record<string, unknown>,
      output: validatedOutput,
      atMs: (params.clock ?? realClock).now(),
    })

    // Record this agent's own reads/edits as task-memory evidence. Only child
    // agents report through mergeAgentReceiptIntoTaskMemory, so without this the
    // root agent's exploration is never remembered. This runs for whichever
    // agentState owns the call (child agents record their own tool calls here),
    // and never reaches into parentAgentState, so nothing double-counts.
    //
    // Two writer semantics, chosen so no evidence can be silently lost:
    //  - Model-emitted calls run CONCURRENTLY within one step, so each result is
    //    only derived and buffered here; run-agent-step performs exactly one
    //    commit per step via flushBufferedToolEvidenceIntoTaskMemory. A single
    //    writer per step means two calls can never both derive revision N+1 and
    //    have the second assignment clobber the first, and the whole-memory
    //    normalize+checksum runs once instead of once per tool result.
    //  - Programmatic (handleSteps) calls are awaited one at a time, so they are
    //    their own single writer and commit immediately against the live
    //    agentState.taskMemory.
    try {
      if (fromHandleSteps) {
        const nextTaskMemory = recordToolEvidenceInTaskMemory({
          current: agentState.taskMemory,
          toolName,
          callId: toolCall.toolCallId,
          output: validatedOutput,
          workspaceState: agentState.workspaceState,
          now: (params.clock ?? realClock).now(),
        })
        // Identity result means the derived evidence is byte-identical to what
        // is already stored, so the commit was skipped: assigning would be a
        // no-op write and only a genuinely new revision is stored.
        if (nextTaskMemory && nextTaskMemory !== agentState.taskMemory) {
          agentState.taskMemory = nextTaskMemory
        }
      } else {
        bufferToolEvidenceForStep({
          owner: agentState,
          toolName,
          callId: toolCall.toolCallId,
          output: validatedOutput,
          workspaceState: agentState.workspaceState,
          now: (params.clock ?? realClock).now(),
        })
      }
    } catch (error) {
      // Best-effort bookkeeping: a malformed payload (or a revision conflict on
      // the sequential programmatic path) must never fail the tool call.
      logger.debug(
        { error, toolName, toolCallId: toolCall.toolCallId },
        'Failed to record tool evidence in task memory',
      )
    }

    if (!excludeToolFromMessageHistory) {
      toolResultsToAddToMessageHistory.push(directSpawnTarget
        ? { ...toolResult, toolName: directSpawnTarget.toolName }
        : toolResult)
    }

    // After tool completes, resolve any pending creditsUsed promise
    if (creditsUsed) {
      onCostCalculated(creditsUsed)
      logger.debug(
        { credits: creditsUsed, totalCredits: agentState.creditsUsed },
        `Added ${creditsUsed} credits from ${toolName} to agent state`,
      )
    }
  })
}

export function parseRawCustomToolCall(params: {
  customToolDefs: CustomToolDefinitions
  rawToolCall: {
    toolName: string
    toolCallId: string
    input: unknown
    providerOptions?: ProviderMetadata
  }
  autoInsertEndStepParam?: boolean
  /** See `parseRawToolCall`'s `providerReportedTruncation`. */
  providerReportedTruncation?: boolean
}): CustomToolCall | ToolCallError {
  const { customToolDefs, rawToolCall } = params
  const toolName = rawToolCall.toolName

  // MCP server membership alone is not permission to invoke an arbitrary
  // server tool: only tools discovered for this agent are exposed. Requiring
  // a real own entry also prevents inherited property names from bypassing
  // discovery or validation.
  if (!Object.prototype.hasOwnProperty.call(customToolDefs, toolName)) {
    return {
      toolName,
      toolCallId: rawToolCall.toolCallId,
      input: rawToolCall.input,
      error: `Tool ${toolName} not found`,
    }
  }

  const parsedInput = parseStringifiedToolInput(
    rawToolCall.input,
    toolName,
    params.providerReportedTruncation,
  )

  if (typeof parsedInput.input === 'string') {
    return stringInputError(
      toolName,
      rawToolCall.toolCallId,
      parsedInput.parseError,
      undefined,
      parsedInput.sawTransportTruncation,
      parsedInput.truncationRecovery,
      parsedInput.oversizedTruncationBytes,
    )
  }

  const value = parsedInput.input
  const plainObject =
    value !== null &&
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  // The step-control field is transport metadata, not part of the tool's
  // authoritative input contract (including additionalProperties:false).
  // Preserve the actual root: an array or null must not validate as an object.
  const processedParameters = plainObject
    ? Object.fromEntries(
        Object.entries(value).filter(([key]) => key !== endsAgentStepParam),
      )
    : value
  const definition = customToolDefs[toolName]
  const rawSchema = definition.inputSchema
  // A host custom tool's original async Zod schema is enforced by SDK dispatch.
  // Its provider projection cannot reproduce all Zod semantics (for example
  // UTF-16 string lengths), so it must not reject inputs before that validator.
  if (rawSchema !== undefined) {
    try {
      const isZod =
        rawSchema &&
        typeof (rawSchema as { safeParse?: unknown }).safeParse === 'function'
      assertExternalToolInputSchema(
        isZod
          ? projectZodSchema(rawSchema as z.ZodType, 'input')
          : (rawSchema as JsonSchema),
      )
      const result =
        definition.identity?.kind === 'custom'
          ? undefined
          : ensureZodSchema(rawSchema).safeParse(processedParameters)
      if (result && !result.success) {
        const issues = result.error.issues as ValidationIssue[]
        return {
          toolName,
          toolCallId: rawToolCall.toolCallId,
          input: rawToolCall.input,
          error: `Invalid parameters for ${toolName}: ${formatValidationIssues({ issues, toolName })}`,
        }
      }
    } catch (error) {
      return {
        toolName,
        toolCallId: rawToolCall.toolCallId,
        input: rawToolCall.input,
        error: `Unsupported input schema for ${toolName}: ${String(error)}`,
      }
    }
  }

  let input: CustomToolCall['input']
  try {
    input = JSON.parse(
      JSON.stringify(processedParameters, (_key, member: unknown) => {
        if (typeof member === 'number' && !Number.isFinite(member))
          throw new TypeError('Tool parameters require finite JSON numbers')
        return member
      }),
    )
  } catch (error) {
    return {
      toolName,
      toolCallId: rawToolCall.toolCallId,
      input: rawToolCall.input,
      error: `Invalid JSON parameters for ${toolName}: ${String(error)}`,
    }
  }
  return {
    toolName: toolName,
    input,
    toolCallId: rawToolCall.toolCallId,
    ...(rawToolCall.providerOptions && {
      providerOptions: rawToolCall.providerOptions,
    }),
  }
}

export async function executeCustomToolCall(
  params: ExecuteToolCallParams<string>,
): Promise<void> {
  return trackToolAttempt(params, (tracked) => executeExternalToolCall(tracked))
}

async function executeExternalToolCall(
  params: ExecuteToolCallParams<string>,
): Promise<void> {
  const {
    toolName,
    input,
    autoInsertEndStepParam = false,
    excludeToolFromMessageHistory = false,
    fromHandleSteps = false,

    agentState,
    agentTemplate,
    fileContext,
    logger,
    onResponseChunk,
    previousToolCallFinished,
    requestToolCall,
    toolCallId,
    toolCalls,
    toolCallsToAddToMessageHistory,
    toolResults,
    toolResultsToAddToMessageHistory,
    userInputId,
    queued,
  } = params
  const abortablePreviousToolCallFinished = makeAbortableBarrier(
    previousToolCallFinished,
    params.signal,
  )
  const planModeRefusal = checkPlanModeToolCall({
    toolName,
    input,
    agentTemplate,
    agentState,
    clientSessionId: params.clientSessionId,
    externalTool: true,
  })
  if (planModeRefusal) {
    onResponseChunk({
      type: 'error',
      message: planModeRefusal.message,
      userMessage: planModeRefusal.userMessage,
      errorCode: planModeRefusal.errorCode,
    } as PrintModeEvent & { errorCode: typeof planModeRefusal.errorCode })
    if (fromHandleSteps) {
      const result: ToolMessage = {
        role: 'tool',
        toolName,
        toolCallId: toolCallId ?? generateCompactId(),
        content: jsonToolResult({ errorCode: planModeRefusal.errorCode, errorMessage: planModeRefusal.message }),
        sentAt: (params.clock ?? realClock).now(),
      }
      toolResults.push(result)
      if (!excludeToolFromMessageHistory) toolResultsToAddToMessageHistory.push(result)
    }
    return abortablePreviousToolCallFinished
  }
  if (getWriterCeiling(agentTemplate)) {
    onResponseChunk({
      type: 'error',
      message: `${WRITER_SCOPE_ERROR}: custom and MCP callbacks are unavailable to scoped writers.`,
      errorCode: WRITER_SCOPE_ERROR,
    } as PrintModeEvent)
    return abortablePreviousToolCallFinished
  }
  // Same last-tool / emitted-flag enforcement as executeToolCall. Custom and
  // MCP tools are never terminal companions, so they must not run after
  // same-step suggest_followups (or after the emitted flag is already set).
  const postFollowupsBlockReason = getPostSuggestFollowupsBlockReason({
    agentState,
    toolName,
    toolCalls,
  })
  if (postFollowupsBlockReason) {
    onResponseChunk({
      type: 'error',
      message: postFollowupsBlockReason,
      userMessage: FOLLOWUPS_ORDERING_USER_MESSAGE,
      autoRecovering: true,
    })
    return abortablePreviousToolCallFinished
  }
  const published = getAdvertisedExternalToolDefinitions(params.tools)
  const advertised =
    !fromHandleSteps || Object.hasOwn(published ?? {}, toolName)
      ? published
      : undefined
  const externalToolNames = [
    ...getEffectiveAgentToolNames(agentTemplate),
    ...(fromHandleSteps ? (agentTemplate.programmaticToolNames ?? []) : []),
  ]
  const catalogs: NonNullable<ProjectFileContext['mcpCatalogs']> = {}
  const definitions =
    advertised ??
    (await getMCPToolData({
      ...params,
      executionActor: { runId: params.runId, rootRunId: params.ancestorRunIds[0] ?? params.runId, agentId: agentState.agentId },
      toolNames: externalToolNames,
      mcpServers: agentTemplate.mcpServers,
      mcpAllTools: agentTemplate.mcpAllTools,
      mcpAgentId: agentTemplate.id,
      mcpServerReferences: agentTemplate.mcpServerReferences,
      reservedAliases: Object.keys(fileContext.customToolDefinitions ?? {}),
      writeCatalogTo: catalogs,
      writeTo: cloneDeep(
        Object.fromEntries(
          Object.entries(fileContext.customToolDefinitions ?? {}).filter(
            ([alias, definition]) =>
              externalToolNames.includes(alias) ||
              (definition.identity?.kind === 'custom' &&
                externalToolNames.includes(definition.identity.toolName)),
          ),
        ),
      ),
    }))
  if (!advertised)
    fileContext.mcpCatalogs = { ...fileContext.mcpCatalogs, ...catalogs }
  let dispatchAlias = toolName
  if (fromHandleSteps && !Object.hasOwn(definitions, toolName)) {
    const matches = Object.entries(definitions).filter(([, definition]) =>
      definition.identity?.kind === 'custom'
        ? definition.identity.toolName === toolName
        : definition.identity?.kind === 'mcp' &&
          `${definition.identity.serverName}/${definition.identity.toolName}` ===
            toolName,
    )
    if (matches.length > 1)
      throw new Error(`Ambiguous external tool selector: ${toolName}`)
    if (matches.length === 1) dispatchAlias = matches[0][0]
  }
  const toolCall: CustomToolCall | ToolCallError = parseRawCustomToolCall({
    customToolDefs: definitions,
    rawToolCall: {
      toolName: dispatchAlias,
      toolCallId: toolCallId ?? generateCompactId(),
      input,
      providerOptions: params.providerOptions,
    },
    autoInsertEndStepParam,
    providerReportedTruncation: params.providerReportedTruncation,
  })
  const identity = toolCall.toolName
    ? definitions[toolCall.toolName]?.identity
    : undefined

  // Filter out restricted tools - emit error instead of tool call/result
  // This prevents the CLI from showing tool calls that the agent doesn't have permission to use
  if (
    toolCall.toolName &&
    !getEffectiveAgentToolNames(agentTemplate).includes(toolCall.toolName) &&
    !(
      identity?.kind === 'custom' &&
      getEffectiveAgentToolNames(agentTemplate).includes(identity.toolName)
    ) &&
    !fromHandleSteps &&
    identity?.kind !== 'mcp'
  ) {
    const availableTools = getEffectiveAgentToolNames(agentTemplate)
    // Emit an error event instead of tool call/result pair
    // The stream parser will convert this to a user message for proper API compliance
    onResponseChunk({
      type: 'error',
      message: buildUnavailableToolMessage({
        toolName,
        agentId: agentTemplate.id,
        spawnableAgents: agentTemplate.spawnableAgents,
        availableTools,
      }),
    })
    return abortablePreviousToolCallFinished
  }

  if ('error' in toolCall) {
    const formattedInput = toolCall.formattedInput ?? formatValueForError(input)
    const inputLabel = toolCall.formattedInput
      ? 'Relevant invalid input excerpts'
      : 'Original tool call input'
    // Structured invalid-arguments marker for custom/MCP tool validation
    // failures (mirrors the native emission above): the repeated-invalid-call
    // degeneration guard in stream-parser.ts arms its signature from this
    // flag instead of matching `message` prose.
    onResponseChunk({
      type: 'error',
      message: `${toolCall.error}\n\n${inputLabel}:\n${formattedInput}`,
      userMessage: malformedToolCallUserMessage(toolName),
      autoRecovering: true,
      invalidArgumentsValidation: true,
    } as PrintModeEvent & { invalidArgumentsValidation?: true })
    logger.debug(
      { toolCall, error: toolCall.error },

      `${toolName} error: ${toolCall.error}`,
    )
    if (fromHandleSteps) {
      const refusalResult: ToolMessage = {
        role: 'tool', toolName, toolCallId: toolCall.toolCallId,
        content: jsonToolResult({ errorMessage: toolCall.error }),
        sentAt: (params.clock ?? realClock).now(),
      }
      toolResults.push(refusalResult)
      if (!excludeToolFromMessageHistory) toolResultsToAddToMessageHistory.push(refusalResult)
    }
    return abortablePreviousToolCallFinished
  }

  // Filesystem effects are declared by the host tool definition and checked
  // against the parsed handler input at the SDK boundary. Ordinary routes,
  // regexes and separator strings carry no filesystem authority.

  // Only emit tool_call event after permission check passes
  onResponseChunk({
    type: 'tool_call',
    toolCallId: toolCall.toolCallId,
    toolName,
    input: toolCall.input,
    agentId: agentState.agentId,
    parentAgentId: agentState.parentId,
    // Include includeToolCall flag if explicitly set to false
    ...(excludeToolFromMessageHistory && { includeToolCall: false }),
    ...(queued !== undefined && { queued }),
  })

  // When this write is queued behind a prior same-path write, emit a
  // `tool_start` transition once the barrier resolves so the CLI can flip the
  // block from "queued" to "pending". Non-blocking: do NOT await
  // `previousToolCallFinished` here (the handler still awaits it internally).
  //
  // Reachability (RF-1): `queued` is threaded through `ExecuteToolCallParams`
  // for any serialized same-path write, and a custom/MCP tool has no statically
  // determinable target path, so stream-parser.ts marks it `queued` whenever an
  // outstanding write barrier or in-flight read exists — this branch is
  // genuinely reachable, not dead defensive code. Pinned at the runtime level
  // by 'emits tool_start for a custom/MCP tool queued behind an in-flight write
  // (RF-1)' in __tests__/run-agent-step-tools.test.ts, which drives a custom
  // tool through processStream behind a gated write_file and asserts the
  // tool_start chunk for that call id. The downstream CLI flip is covered
  // separately by the queued-block tool_start tests in
  // sdk-event-handlers.test.ts (including the nested-agent case).
  if (queued === true) {
    abortablePreviousToolCallFinished.then(
      () => {
        onResponseChunk({
          type: 'tool_start',
          toolCallId: toolCall.toolCallId,
        })
      },
      () => {},
    )
  }

  toolCalls.push(toolCall)
  if (!excludeToolFromMessageHistory) {
    toolCallsToAddToMessageHistory.push(toolCall)
  }

  return abortablePreviousToolCallFinished
    .then(async () => {
      params.signal.throwIfAborted()

      const clientToolResult = await requestToolCall({
        userInputId,
        toolName: identity?.toolName ?? toolCall.toolName,
        input: toolCall.input,
        mcpConfig:
          identity?.kind === 'mcp'
            ? agentTemplate.mcpServers[identity.serverName]
            : undefined,
        ...(identity?.kind === 'mcp'
          ? {
              mcpReference: identity.reference,
              mcpAgentId: agentTemplate.id,
              mcpServerName: identity.serverName,
              mcpCatalogGeneration: identity.generation,
            }
          : {}),
        signal: params.signal,
      })
      return clientToolResult.output satisfies ToolResultOutput[]
    })
    .catch((error) => {
      uncertainJournalHandlers.add(params)
      params.signal.throwIfAborted()
      if (isAbortError(error) || fromHandleSteps) throw error
      logger.warn(
        { error, toolName, toolCallId: toolCall.toolCallId },
        'Custom tool handler failed after tool-call publication; returning a terminal failure result',
      )
      return buildNativeToolResultErrorOutputV1({
        toolName,
        callId: toolCall.toolCallId,
        issueCount: 1,
        message: `The ${toolName} handler failed after the tool call started: ${error instanceof Error ? error.message : String(error)}. No successful result is confirmed.`,
      })
    })
    .then((result) => {
      params.signal.throwIfAborted()
      if (!result) {
        return
      }
      const lifecycleTags = lifecycleTagsForToolResult(toolName)
      const toolResult = {
        role: 'tool',
        toolName,
        toolCallId: toolCall.toolCallId,
        content: result,
        sentAt: (params.clock ?? realClock).now(),
        ...(lifecycleTags.length > 0 && { tags: lifecycleTags }),
      } satisfies ToolMessage
      logger.debug(
        { input, toolResult },
        `${toolName} custom tool call & result (${toolResult.toolCallId})`,
      )
      onResponseChunk({
        type: 'tool_result',
        toolName: toolResult.toolName,
        toolCallId: toolResult.toolCallId,
        output: toolResult.content,
        agentId: agentState.agentId,
        parentAgentId: agentState.parentId,
      })

      toolResults.push(toolResult)

      if (!excludeToolFromMessageHistory) {
        toolResultsToAddToMessageHistory.push(toolResult)
      }

      return
    })
}

/** Build canonical arguments for an already-authorized direct spawn target. */
export function wrapDirectAgentToolInput(params: {
  agentType: string
  input: unknown
}): { toolName: 'spawn_agents'; input: Record<string, unknown> } | null {
  const parsedInput = parseJsonBounded(params.input)
  if (
    parsedInput === null ||
    typeof parsedInput !== 'object' ||
    Array.isArray(parsedInput)
  ) {
    return null
  }
  const input = parsedInput as Record<string, unknown>

  const repairMalformedNestedValue = (value: unknown): unknown => {
    if (typeof value !== 'string') return value
    try {
      JSON.parse(value)
      return value
    } catch {
      return parseJsonBounded(value)
    }
  }

  // Convert to spawn_agents call - input already has prompt and params as top-level fields
  // (consistent with spawn_agents schema)
  const agentEntry: Record<string, unknown> = {
    agent_type: params.agentType,
  }
  if (Object.hasOwn(input, 'prompt')) {
    agentEntry.prompt = input.prompt
  }
  if (Object.hasOwn(input, 'params')) {
    agentEntry.params = repairMalformedNestedValue(input.params)
  }
  if (Object.hasOwn(input, 'handoff')) {
    agentEntry.handoff = repairMalformedNestedValue(input.handoff)
  }
  if (Object.hasOwn(input, 'background')) {
    agentEntry.background = input.background
  }
  const spawnAgentsInput = {
    agents: [agentEntry],
  }

  return { toolName: 'spawn_agents', input: spawnAgentsInput }
}
