import { toolNames } from '@codebuff/common/tools/constants'
import { toolMetadata } from '@codebuff/common/tools/metadata'
import { buildArray } from '@codebuff/common/util/array'
import { AbortError } from '@codebuff/common/util/error'
import { assistantMessage, userMessage } from '@codebuff/common/util/messages'
import { generateCompactId } from '@codebuff/common/util/string'
import { toToolCallStreamChunkPayload } from '@codebuff/common/types/contracts/llm'

import { processStreamWithTools } from '../tool-stream-parser'
import { DEFAULT_INCLUDE_REASONING_IN_MESSAGE_HISTORY } from '../constants'
import {
  getModelSpawnCatalog,
  getPublishedDirectSpawnTarget,
  isPatchCompatibilityAlias,
  resolveModelSpawnCatalog,
  spawnSelectorOmissionDiagnostic,
} from '../templates/prompts'
import {
  executeCustomToolCall,
  executeToolCall,
  wrapDirectAgentToolInput,
} from './tool-executor'
import { getAdvertisedExternalToolDefinitions } from './prompts'
import { getUnresolvedLiteralReadPath, isSelectorlessRead, takeReadFilesRecoveryWindow, type ReadFilesRecoveryState } from './read-files-recovery'
import { remintConfirmedPostEditAnchors } from '../util/read-authorization'
import { withSystemTags } from '../util/messages'
import { WRITER_SCOPE_ERROR } from '../util/writer-scope'
import { resolveProjectPath } from '@codebuff/common/util/project-path-containment'
import { normalizeToolPath } from './handlers/tool/write-file'
import { createHash } from 'node:crypto'

import type { CustomToolCall, ExecuteToolCallParams } from './tool-executor'
import type { ResolveModelReadReferences } from './model-read-references'
import type { AgentTemplate } from '../templates/types'
import type { FileProcessingState } from './handlers/tool/write-file'
import type { ToolName } from '@codebuff/common/tools/constants'
import type { CodebuffToolCall } from '@codebuff/common/tools/list'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { ParamsExcluding } from '@codebuff/common/types/function-params'
import type {
  Message,
  ToolMessage,
} from '@codebuff/common/types/messages/codebuff-message'
import type { ProviderMetadata } from '@codebuff/common/types/messages/provider-metadata'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { Subgoal } from '@codebuff/common/types/session-state'
import type { ProjectFileContext } from '@codebuff/common/util/file'

// Structured invalid-arguments marker on the error event emitted by
// tool-executor's validation failure paths when publishing a ToolCallError.
// The shared PrintModeEvent contract is additive-optional, so the marker is
// typed locally here (the sole consumption point: the degeneration guard in
// createResponseHandler) rather than widening the shared event types.
type InvalidArgumentsValidationError = PrintModeEvent & {
  invalidArgumentsValidation?: boolean
}

/**
 * Tools that only perform read operations and are safe to run concurrently with
 * each other. These tools only mutate idempotent bookkeeping in fileProcessingState
 * (e.g. read auth grants, clearing stale promise refs) and do not modify file
 * contents. Concurrent reads on the same path are safe because the mutations are
 * idempotent and write tools are serialized after all in-flight reads.
 */
const READ_ONLY_TOOLS = new Set<string>(
  toolNames.filter(
    (toolName) => toolMetadata[toolName].scheduling === 'read_only',
  ),
)

export async function processStream(
  params: {
    agentContext: Record<string, Subgoal>
    agentTemplate: AgentTemplate
    ancestorRunIds: string[]
    fileContext: ProjectFileContext
    fingerprintId: string
    fullResponse: string
    logger: Logger
    messages: Message[]
    repoId: string | undefined
    runId: string
    signal: AbortSignal
    userId: string | undefined

    onCostCalculated: (providerCostCents: number) => Promise<void>
    onResponseChunk: (chunk: string | PrintModeEvent) => void
    /** Per-run read follow-up state for live inference only. */
    readFilesRecovery?: ReadFilesRecoveryState
    /** Expand projected references before native parsing, journaling and dispatch. */
    resolveModelReadReferences?: ResolveModelReadReferences
    /** Monotonic attempt barrier; called before publication or dispatch. */
    /**
     * `reasoning-output`: only reasoning has streamed so far. It commits like
     * visible output, but the caller may still replay the generation after a
     * transport failure, because no answer text or tool dispatch exists yet.
     */
    commitStreamAttempt?: (reason: 'visible-output' | 'reasoning-output' | 'tool-dispatch') => void
    /** Settled provider text and paired tool results, independent of replay/request history. */
    onSettledTranscript?: (delta: Message[]) => void
  } & Omit<
    ExecuteToolCallParams<any>,
    | 'fileProcessingState'
    | 'fromHandleSteps'
    | 'fullResponse'
    | 'input'
    | 'previousToolCallFinished'
    | 'state'
    | 'toolCallId'
    | 'toolCalls'
    | 'toolCallsToAddToMessageHistory'
    | 'toolName'
    | 'toolResults'
    | 'toolResultsToAddToMessageHistory'
  > &
    ParamsExcluding<
      typeof processStreamWithTools,
      'processors' | 'defaultProcessor' | 'loggerOptions' | 'executeXmlToolCall'
    >,
) {
  const {
    agentState,
    agentTemplate,
    ancestorRunIds,
    fileContext,
    fullResponse,
    logger,
    onCostCalculated,
    onResponseChunk: sendResponseChunk,
    runId,
    signal,
    userId,
  } = params
  const onResponseChunk: typeof sendResponseChunk = (chunk) => {
    // Text has two delivery channels; either may be visible before history
    // finalizes. Non-text events here are reasoning and tool/parser results.
  if (typeof chunk === 'string' || chunk.type === 'text' || chunk.type === 'reasoning_delta') {
      if ((typeof chunk === 'string' ? chunk : chunk.text).length > 0) {
        params.commitStreamAttempt?.(
          typeof chunk !== 'string' && chunk.type === 'reasoning_delta'
            ? 'reasoning-output'
            : 'visible-output',
        )
      }
    } else {
      params.commitStreamAttempt?.('visible-output')
    }
    sendResponseChunk(chunk)
  }
  const publishedSpawnCatalog = getModelSpawnCatalog(params.tools)
  const advertisedExternalTools = getAdvertisedExternalToolDefinitions(params.tools)
  let fallbackSpawnCatalog: ReturnType<typeof resolveModelSpawnCatalog> | undefined
  const getSpawnCatalog = () => publishedSpawnCatalog ?? (fallbackSpawnCatalog ??= resolveModelSpawnCatalog({
    ...params,
    spawnableAgents: agentTemplate.spawnableAgents,
    spawnableAgentToolMode: agentTemplate.spawnableAgentToolMode,
    agentTemplates: params.localAgentTemplates,
  }))
  const fullResponseChunks: string[] = [fullResponse]
  const includeReasoningInMessageHistory =
    agentTemplate.includeReasoningInMessageHistory ??
    DEFAULT_INCLUDE_REASONING_IN_MESSAGE_HISTORY

  // === MUTABLE STATE ===
  const toolResults: ToolMessage[] = []
  const toolResultsToAddToMessageHistory: ToolMessage[] = []
  const toolCalls: (CodebuffToolCall | CustomToolCall)[] = []
  const toolCallsToAddToMessageHistory: (CodebuffToolCall | CustomToolCall)[] =
    []
  const assistantMessages: Message[] = []
  let hadToolCallError = false
  // Only verified argument-validation failures may arm the repeated-call
  // guard. Provider/transport/policy errors are also emitted as `error`
  // events, but are not evidence that an identical invalid call was made.
  let selectorlessReadErrors = 0
  const invalidCallSignatures: string[] = []
  const invalidCallToolNames = new Set<string>()
  const errorMessages: Message[] = []
  // Per-path write barriers. Writes on DIFFERENT paths run concurrently;
  // writes on the SAME path serialize via the barrier slot for that path (plus
  // the handler's own fileProcessingState.promisesByPath[path] chain, which is
  // the fine-grained correctness mechanism). The first write on a given path
  // has no prior barrier (the Map has no entry), so it begins immediately —
  // this unblocks the "pending" stall the old single global
  // `lastWriteFinished = streamDonePromise` chain caused, where every write's
  // `previousToolCallFinished` was blocked on a promise that only resolved at
  // stream end.
  // Per-path write barriers and in-flight reads are pruned on settle (see
  // settledToolPromise handlers below) so Maps/Sets remain bounded to active
  // operations; without pruning, distinct-path growth would be unbounded per
  // turn (RF-5).
  const writeBarriersByPath = new Map<string, Promise<void>>()
  // Custom/MCP tools and any write whose target path cannot be statically
  // determined serialize against each other AND against all named-path writes
  // via this global barrier (they might touch any path, so they are treated
  // conservatively as cross-path writes).
  let customToolBarrier: Promise<void> = Promise.resolve()
  let activeGlobalWrite: Promise<void> | undefined
  // Read-only tools only mutate idempotent bookkeeping in fileProcessingState
  // (read auth grants, clearing stale promise refs) and are safe to run
  // concurrently with each other. Active reads remain in this set until they
  // settle so every subsequently issued write observes the same read barrier.
  // Pruned on settle to bound growth (RF-5).
  const inFlightReads = new Set<Promise<void>>()

  // Returns the outstanding write barrier for a path, or a resolved promise if
  // this is the first write on that path (it has no prior barrier and may begin
  // immediately).
  const getWriteBarrierForPath = (path: string): Promise<void> =>
    writeBarriersByPath.get(path) ?? Promise.resolve()
  const setWriteBarrierForPath = (
    path: string,
    barrier: Promise<void>,
  ): void => {
    writeBarriersByPath.set(path, barrier)
  }
  const waitForOutstandingTools = () =>
    Promise.all([
      ...writeBarriersByPath.values(),
      customToolBarrier,
      ...inFlightReads,
    ]).then(() => {})

  // Extracts the normalized target path from a write tool's input, for the
  // purpose of selecting the per-path write barrier. Returns `undefined` when
  // the tool is a custom/unknown-path write (no statically determinable single
  // target path), so the caller falls back to the global custom-tool barrier.
  // Canonicalizes via resolveProjectPath (when projectRoot is available) so
  // absolute vs relative forms for the same file (e.g. "/project/src/foo.ts"
  // vs "src/foo.ts") map to the same barrier key; otherwise falls back to
  // lexical normalizeToolPath which strips leading "./" and rejects ".."
  // traversal. An empty/missing path also falls back to the custom-tool
  // barrier.
  const canonicalizePathForBarrier = (raw: string): string | undefined => {
    if (typeof raw !== 'string' || raw.length === 0) return undefined
    const projectRoot = fileContext.projectRoot ?? ''
    if (!projectRoot) {
      // Without a project root we cannot reliably canonicalize absolute vs
      // relative forms for the same file (e.g. "/project/src/foo.ts" vs
      // "src/foo.ts") — lexical normalizeToolPath would map them to different
      // barrier keys and allow concurrent writes on the same inode (RF-6).
      // Conservatively serialize via the global barrier.
      return undefined
    }
    const resolved = resolveProjectPath(projectRoot, raw)
    if (resolved) {
      const canonical = resolved.relativePath.replace(/\\/g, '/')
      return canonical.length > 0 ? canonical : undefined
    }
    const normalized = normalizeToolPath(raw)
    return normalized.length > 0 ? normalized : undefined
  }
  const extractWritePath = (
    name: string,
    toolInput: Record<string, unknown>,
  ): string | undefined => {
    if (
      name === 'str_replace' ||
      name === 'write_file' ||
      name === 'create_plan' ||
      name === 'replace_range'
    ) {
      const raw = toolInput.path
      if (typeof raw !== 'string' || raw.length === 0) return undefined
      return canonicalizePathForBarrier(raw)
    }
    if (name === 'edit_transaction') {
      const edits = toolInput.edits
      if (!Array.isArray(edits)) return undefined
      const paths: string[] = []
      for (const edit of edits) {
        if (
          edit &&
          typeof edit === 'object' &&
          typeof (edit as { path?: unknown }).path === 'string'
        ) {
          const canonical = canonicalizePathForBarrier(
            (edit as { path: string }).path,
          )
          if (canonical !== undefined) {
            paths.push(canonical)
          } else {
            return undefined
          }
        } else {
          return undefined
        }
      }
      if (paths.length === 0) return undefined
      // If all edits target the SAME path, treat as a single-path write so it
      // can run concurrently with writes on other paths. If edits target
      // multiple distinct paths, the handler processes them as one atomic batch
      // touching multiple paths, so serialize against the custom-tool barrier
      // (return undefined).
      if (paths.every((p) => p === paths[0])) {
        return paths[0]
      }
      return undefined
    }
    return undefined
  }

  // Hydrate cross-turn read authorization from agentState. Each processStream
  // invocation creates a fresh fileProcessingState, so any read auth granted
  // by read_files or write_file in a prior turn would otherwise be lost. The
  // agentState.readAuthorizationsByPath registry survives across LLM turns
  // because agentState is the durable per-run state object.
  const fileProcessingState: FileProcessingState = {
    promisesByPath: {},
    allPromises: [],
    fileChangeErrors: [],
    fileChanges: [],
    firstFileProcessed: false,
    failedEditRequiresReadByPath: {},
    consecutiveStrReplaceFailuresByPath: {},
    strictReadBeforeEdit: true,
    readAuthorizationsByPath: {
      ...(agentState.readAuthorizationsByPath ?? {}),
    },
    readAuthorizationHashesByPath: {
      ...(agentState.readAuthorizationHashesByPath ?? {}),
    },
    rawReadAuthorizationHashesByPath: {
      ...(agentState.rawReadAuthorizationHashesByPath ?? {}),
    },
    confirmedPostEditAnchorsByPath: remintConfirmedPostEditAnchors({
      anchors: agentState.confirmedPostEditAnchorsByPath,
      projectId: fileContext.projectRoot ?? '',
      runId,
      // Opt-in (M1-T4b): the stamps live in durable per-run agentState on the
      // user's own machine; tampering with them implies local write access,
      // so the issuer-stamp restart path stays available across turns.
      allowUnauthenticatedIssuerRestamp: true,
    }),
    // Only authorizations already present before this provider generation are
    // epistemically usable by edit arguments authored in this response. A
    // read_files call emitted earlier in the same response still executes
    // before the write, but its bytes were not visible when the model chose the
    // write arguments; its authorization becomes usable on the next step.
    modelVisibleReadAuthorizationHashesByPath: Object.fromEntries(
      Object.entries(agentState.readAuthorizationHashesByPath ?? {}).filter(
        ([path]) => agentState.readAuthorizationsByPath?.[path] === true,
      ),
    ),
    modelVisibleRawReadAuthorizationHashesByPath: Object.fromEntries(
      Object.entries(agentState.rawReadAuthorizationHashesByPath ?? {}).filter(
        ([path]) => agentState.readAuthorizationsByPath?.[path] === true,
      ),
    ),
    editRereadRequirementsByPath: {
      ...(agentState.editRereadRequirementsByPath ?? {}),
    },
  }

  // === RESPONSE HANDLER ===
  // Creates a response handler that captures tool events into assistantMessages.
  // When isXmlMode=true, also captures tool_result events for interleaved ordering.
  function createResponseHandler(toolName: string, input: unknown) {
    return (chunk: string | PrintModeEvent) => {
      if (typeof chunk !== 'string') {
        if (chunk.type === 'error') {
          hadToolCallError = true
          // Arm the repeated-invalid-call degeneration guard ONLY on the
          // structured flag emitted by tool-executor's validation failure
          // paths (both native and custom executors set it for every
          // ToolCallError). Never key this on `message` prose: the human text
          // may be reworded, localized, or varied per tool, and prose drift
          // would silently disarm the three-identical-invalid-calls break in
          // loopAgentSteps without any failure signal. Provider/transport/
          // policy errors also arrive as `error` events but carry no flag, so
          // they cannot falsely arm an identical-invalid-calls count, which
          // matches the prior prose rule's scope.
          if (
            (chunk as InvalidArgumentsValidationError)
              .invalidArgumentsValidation === true
          ) {
            if (/^[a-zA-Z0-9_.-]{1,80}$/.test(toolName)) {
              invalidCallToolNames.add(toolName)
            }
            try {
              const serialized = JSON.stringify([toolName, input])
              invalidCallSignatures.push(
                createHash('sha256').update(serialized).digest('hex'),
              )
              if (toolName === 'read_files' && isSelectorlessRead(input)) selectorlessReadErrors++
            } catch {
              // Unserializable inputs cannot be compared safely. Preserve the
              // feedback, but do not claim that repeated calls were identical.
            }
          }
          errorMessages.push(
            userMessage({
              content: withSystemTags(
                'errorCode' in chunk && chunk.errorCode === WRITER_SCOPE_ERROR
                  ? `Error during tool call: ${chunk.message} Do not repeat the same call. If the denied target is required, report the block to the caller.`
                  : `Error during tool call: ${chunk.message}. Please check the tool name and arguments and try again.`,
              ),
              tags: ['TOOL_CALL_ERROR'],
            }),
          )
        }
      }
      return onResponseChunk(chunk)
    }
  }

  // === TOOL EXECUTION ===
  // Unified callback factory for both native and custom tools.
  function createToolExecutionCallback(toolName: string, isXmlMode: boolean) {
    return {
      onTagStart: () => {},
      onTagEnd: async (
        _: string,
        input: Record<string, string>,
        context?: {
          toolCallId?: string
          providerOptions?: ProviderMetadata
          providerReportedTruncation?: boolean
        },
      ) => {
        if (signal.aborted) {
          return
        }
        const toolCallId = context?.toolCallId ?? generateCompactId()
        const responseHandler = createResponseHandler(toolName, input)
        // Deprecated compatibility shim: `apply_patch` was removed from the native registry but
        // retained in the exported ToolName/ToolParamsMap as @deprecated for type-compat.
        // Keep a runtime alias so existing callers still succeed with a deprecation warning
        // and migration guidance instead of a type-only success / runtime failure.
        // See `common/src/tools/params/tool/write-file.ts` for the migration guide.
        const isApplyPatchAlias = isPatchCompatibilityAlias(toolName)
        let effectiveToolName = toolName
        let effectiveInput: Record<string, unknown> = input as Record<
          string,
          unknown
        >
        const readFollowUp = toolName === 'read_files' && Object.hasOwn(params.tools, 'read_files')
          ? takeReadFilesRecoveryWindow(params.readFilesRecovery, input)
          : undefined
        if (readFollowUp) {
          // Retry the previous explicitly named, unresolved file, not a target
          // inferred from an empty request or model prose. A window preserves
          // scoped read authority; the native executor still checks policy.
          effectiveInput = readFollowUp
          errorMessages.push(userMessage({
            content: withSystemTags('The empty read named no file. The runtime made one bounded window read for the previous explicit read whose literal selector did not match. Use that result; do not repeat an empty read.'),
            keepDuringTruncation: true,
          }))
          logger.debug({ path: readFollowUp.windows[0].path, toolCallId }, 'Retrying previous explicit read as a bounded window')
        }
        if (isApplyPatchAlias) {
          logger.warn(
            '`apply_patch` is deprecated and will be removed in a future major version. Use `write_file` (full content) or `edit_transaction` (`str_replace`/`replace_range`/`patch`) instead. `apply_patch({ path, diff })` or `apply_patch({ operation: { path, diff } })` is being handled via `edit_transaction` patch for compatibility.',
          )
          // Surface a model-visible warning as well so the turn can self-correct.
          onResponseChunk({
            type: 'text',
            text: '⚠️ `apply_patch` is deprecated — use `write_file` or `edit_transaction` instead (migration: `apply_patch({ path, diff })` → `write_file({ path, instructions, content })` or `edit_transaction` with `patch`/`str_replace`). Legacy `operation` envelope (`{operation:{path,diff}}` or `{operation:[{path,diff}]}`) is also handled for persisted history replay and will be removed in the next major version.\n',
          } as unknown as PrintModeEvent)
          const raw = input as Record<string, unknown>
          const operation = (raw as Record<string, unknown>).operation
          const rawInputAlias = (raw as Record<string, unknown>).input
          const fallbackPath =
            raw.path ??
            (raw as Record<string, unknown>).file ??
            (raw as Record<string, unknown>).filePath
          const fallbackDiff =
            raw.diff ??
            (raw as Record<string, unknown>).content ??
            (raw as Record<string, unknown>).patch
          const fallbackBasedOnRead = (raw as Record<string, unknown>)
            .basedOnRead as unknown
          const coercePath = (
            rec: Record<string, unknown>,
            fallback: unknown,
          ): string | null => {
            const p =
              rec.path ??
              rec.file ??
              (rec as Record<string, unknown>).filePath ??
              (rec as Record<string, unknown>).file_path ??
              (rec as Record<string, unknown>).destinationPath ??
              fallback
            return typeof p === 'string' && p.length > 0 ? p : null
          }
          const coerceDiff = (
            rec: Record<string, unknown>,
            fallback: unknown,
          ): string => {
            const d =
              rec.diff ??
              rec.content ??
              (rec as Record<string, unknown>).patch ??
              (rec as Record<string, unknown>).unifiedDiff ??
              fallback
            return typeof d === 'string' ? d : d != null ? String(d) : ''
          }
          const coerceBasedOnRead = (
            rec: Record<string, unknown>,
            fallback: unknown,
          ): string | undefined => {
            const b =
              rec.basedOnRead ??
              (rec as Record<string, unknown>).basedOnRead ??
              fallback
            return typeof b === 'string' && b.length > 0 ? b : undefined
          }
          const toDeleteEdit = (
            entry: unknown,
            pathFallback: unknown,
          ): { type: 'delete'; path: string } | null => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry))
              return null
            const rec = entry as Record<string, unknown>
            const p = coercePath(rec, pathFallback)
            if (!p) return null
            const t = typeof rec.type === 'string' ? rec.type : undefined
            if (t === 'delete_file' || t === 'delete')
              return { type: 'delete' as const, path: p }
            return null
          }
          const toPatchEdit = (
            entry: unknown,
            pathFallback: unknown,
            diffFallback: unknown,
            basedOnReadFallback: unknown,
          ): {
            type: 'patch'
            path: string
            diff: string
            basedOnRead?: string
          } | null => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry))
              return null
            const rec = entry as Record<string, unknown>
            const t = typeof rec.type === 'string' ? rec.type : undefined
            if (t === 'delete_file' || t === 'delete') return null
            const p = coercePath(rec, pathFallback)
            if (!p) return null
            const diffStr = coerceDiff(rec, diffFallback)
            const basedOnRead = coerceBasedOnRead(rec, basedOnReadFallback)
            const edit: {
              type: 'patch'
              path: string
              diff: string
              basedOnRead?: string
            } = {
              type: 'patch' as const,
              path: p,
              diff: diffStr,
            }
            if (basedOnRead) edit.basedOnRead = basedOnRead
            return edit
          }
          let edits: Array<
            | {
                type: 'patch'
                path: string
                diff: string
                basedOnRead?: string
              }
            | { type: 'delete'; path: string }
          > = []
          const collectEntry = (entry: unknown) => {
            const del = toDeleteEdit(entry, fallbackPath)
            if (del) {
              edits.push(del)
              return
            }
            const pat = toPatchEdit(
              entry,
              fallbackPath,
              fallbackDiff,
              fallbackBasedOnRead,
            )
            if (pat) edits.push(pat)
          }
          if (operation !== undefined) {
            if (Array.isArray(operation)) {
              for (const op of operation) collectEntry(op)
            } else if (operation && typeof operation === 'object') {
              collectEntry(operation)
            }
          }
          if (edits.length === 0 && Array.isArray(rawInputAlias)) {
            for (const op of rawInputAlias as unknown[]) collectEntry(op)
          }
          if (edits.length === 0) {
            const depPath = coercePath(
              raw as Record<string, unknown>,
              undefined,
            )
            const depDiff = fallbackDiff
            const depBasedOnRead = fallbackBasedOnRead as string | undefined
            const rawType =
              typeof (raw as Record<string, unknown>).type === 'string'
                ? ((raw as Record<string, unknown>).type as string)
                : undefined
            if (rawType === 'delete_file' || rawType === 'delete') {
              if (typeof depPath === 'string' && depPath.length > 0) {
                edits = [{ type: 'delete' as const, path: depPath }]
              } else {
                edits = [
                  {
                    type: 'delete' as const,
                    path:
                      typeof depPath === 'string'
                        ? depPath
                        : String(depPath ?? ''),
                  },
                ]
              }
            } else if (typeof depPath === 'string' && depPath.length > 0) {
              const patch: {
                type: 'patch'
                path: string
                diff: string
                basedOnRead?: string
              } = {
                type: 'patch' as const,
                path: depPath,
                diff:
                  typeof depDiff === 'string'
                    ? depDiff
                    : depDiff != null
                      ? String(depDiff)
                      : '',
              }
              if (
                typeof depBasedOnRead === 'string' &&
                depBasedOnRead.length > 0
              )
                patch.basedOnRead = depBasedOnRead
              edits = [patch]
            } else {
              const patch: {
                type: 'patch'
                path: string
                diff: string
                basedOnRead?: string
              } = {
                type: 'patch' as const,
                path:
                  typeof depPath === 'string' ? depPath : String(depPath ?? ''),
                diff:
                  typeof depDiff === 'string'
                    ? depDiff
                    : depDiff != null
                      ? String(depDiff)
                      : '',
              }
              if (
                typeof depBasedOnRead === 'string' &&
                depBasedOnRead.length > 0
              )
                patch.basedOnRead = depBasedOnRead
              edits = [patch]
            }
          }
          effectiveToolName = 'edit_transaction'
          effectiveInput = {
            edits,
          }
        }
        const isNativeTool =
          toolNames.includes(effectiveToolName as ToolName) || isApplyPatchAlias
        if (isNativeTool && params.resolveModelReadReferences) {
          effectiveInput = params.resolveModelReadReferences(effectiveToolName, effectiveInput)
        }

        // Both native and legacy XML calls use the exact published alias.
        // An unknown name is never interpreted as a generic spawn selector.
        const externalName = Object.hasOwn(advertisedExternalTools ?? {}, effectiveToolName)
        const catalog = effectiveToolName === 'spawn_agents'
          ? await getSpawnCatalog()
          : publishedSpawnCatalog
        // Only the bound catalog identifies the child behind a direct schema.
        // An unbound name alone cannot prove which target was published.
        const directTarget = !isNativeTool && !externalName
          ? getPublishedDirectSpawnTarget(params.tools, publishedSpawnCatalog, effectiveToolName)
          : undefined
        const omission = !isNativeTool && !externalName && !directTarget
          ? catalog?.omittedSelectors.get(effectiveToolName)
          : undefined
        if (omission) {
          const { errorCode, errorMessage } = spawnSelectorOmissionDiagnostic(omission)
          responseHandler({ type: 'error', message: `Spawn alias \`${effectiveToolName}\` was omitted (${omission}): ${errorMessage}`, errorCode } as PrintModeEvent)
          return
        }
        const transformed = directTarget ? wrapDirectAgentToolInput({
          agentType: directTarget.agentType,
          input: effectiveInput,
        }) : null
        if (directTarget && !transformed) {
          responseHandler({ type: 'error', message: `Invalid parameters for ${effectiveToolName}: expected a complete object.`, invalidArgumentsValidation: true } as InvalidArgumentsValidationError)
          return
        }

        // Determine if this is a read-only tool. Read-only tools only mutate
        // idempotent bookkeeping in fileProcessingState (read auth grants,
        // clearing stale promise refs) and are safe to run concurrently with
        // each other. Write tools (and custom/MCP tools, which are treated as
        // writes since we cannot prove they are side-effect-free) must wait for
        // all in-flight reads AND prior writes to complete.
        const resolvedToolName = transformed
          ? transformed.toolName
          : (effectiveToolName as string)
        const isReadOnlyTool =
          isNativeTool && READ_ONLY_TOOLS.has(resolvedToolName)

        // Determine the target path for this write tool, so it can be assigned
        // a per-path barrier. Named-path writes (str_replace / write_file /
        // edit_transaction / create_plan / replace_range) serialize only against prior
        // writes to the SAME path; writes on DIFFERENT paths run concurrently.
        // Custom/MCP tools and any write whose path cannot be statically
        // determined (including a multi-path edit_transaction) serialize against
        // the global custom-tool barrier, which also serializes against every
        // named-path write (conservative: they might touch any path).
        const writePath = !isReadOnlyTool
          ? extractWritePath(resolvedToolName, effectiveInput)
          : undefined

        // Compute the `queued` runtime signal for this write. A named-path write
        // is "queued" when a prior write to the SAME normalized path is still in
        // flight — i.e. its per-path barrier slot is present in
        // `writeBarriersByPath`. Read-only tools and custom/unknown-path writes
        // (writePath === undefined) omit `queued` (treated as not-queued). Only
        // `true` is emitted; the field is absent otherwise to keep event
        // objects minimal and avoid breaking exact-shape test assertions.
        const queued = !isReadOnlyTool
          ? writePath !== undefined
            ? writeBarriersByPath.has(writePath) ||
              activeGlobalWrite !== undefined ||
              inFlightReads.size > 0
              ? true
              : undefined
            : activeGlobalWrite !== undefined ||
                writeBarriersByPath.size > 0 ||
                inFlightReads.size > 0
              ? true
              : undefined
          : undefined

        // Compute the dependency promise for this tool.
        // - Read-only tools: wait for ALL outstanding writes (every path's last
        //   write barrier + the custom-tool barrier) so reads see committed
        //   state from any path, but do NOT wait for other in-flight reads
        //   (reads stay concurrent with each other) and do NOT advance any
        //   write barrier.
        // - Named-path writes: wait for prior global/unknown-path work, prior
        //   writes to the SAME path, and all active reads. They do not wait on
        //   unrelated named paths.
        // - Custom/unknown-path writes: wait for ALL outstanding writes + all
        //   in-flight reads (conservative, since they might touch any path).
        let previousPromise: Promise<void>
        if (isReadOnlyTool) {
          const allWriteBarriers = [
            customToolBarrier,
            ...writeBarriersByPath.values(),
          ]
          previousPromise = Promise.all(allWriteBarriers).then(() => {})
        } else if (writePath !== undefined) {
          const pathBarrier = getWriteBarrierForPath(writePath)
          previousPromise = Promise.all([
            customToolBarrier,
            pathBarrier,
            ...inFlightReads,
          ]).then(() => {})
        } else {
          const allWriteBarriers = [
            customToolBarrier,
            ...writeBarriersByPath.values(),
          ]
          previousPromise =
            inFlightReads.size > 0
              ? Promise.all([...allWriteBarriers, ...inFlightReads]).then(
                  () => {},
                )
              : Promise.all(allWriteBarriers).then(() => {})
        }

        // Dispatch can run inline, hide its result, or fail after entry.
        // None of those cases can be inferred from retained message pairs.
        params.commitStreamAttempt?.('tool-dispatch')
        let toolPromise: Promise<void>
        if (isNativeTool || transformed) {
          if (agentTemplate.id === 'git-committer' && resolvedToolName === 'run_terminal_command') {
            // The workspace revision is captured when executeToolCall starts,
            // before the handler waits on its dependency. Queue this actor's
            // shell calls before admission so its own preceding command cannot
            // invalidate the next call's basis.
            await previousPromise
            signal.throwIfAborted()
          }
          // Use executeToolCall for native tools or transformed agent calls
          toolPromise = executeToolCall({
            ...params,
            toolName: transformed
              ? transformed.toolName
              : (effectiveToolName as ToolName),
            input: transformed ? transformed.input : effectiveInput,
            fromHandleSteps: false,
            modelSpawnCatalog: catalog,
            directSpawnToolName: transformed ? effectiveToolName : undefined,

            fileProcessingState,
            fullResponse: fullResponseChunks.join(''),
            previousToolCallFinished: previousPromise,
            providerOptions: context?.providerOptions,
            providerReportedTruncation: context?.providerReportedTruncation,
            toolCallId,
            toolCalls,
            toolCallsToAddToMessageHistory,
            toolResults,
            toolResultsToAddToMessageHistory,
            excludeToolFromMessageHistory: false,
            onCostCalculated,
            queued,
            onResponseChunk: responseHandler,
          })
        } else {
          // Use executeCustomToolCall for custom/MCP tools
          toolPromise = executeCustomToolCall({
            ...params,
            toolName,
            input,

            fileProcessingState,
            fullResponse: fullResponseChunks.join(''),
            previousToolCallFinished: previousPromise,
            providerOptions: context?.providerOptions,
            providerReportedTruncation: context?.providerReportedTruncation,
            toolCallId,
            toolCalls,
            toolCallsToAddToMessageHistory,
            toolResults,
            toolResultsToAddToMessageHistory,
            excludeToolFromMessageHistory: false,
            queued,
            onResponseChunk: responseHandler,
          })
        }

        // Update the dependency chains.
        // - Read-only tools: tracked in inFlightReads (concurrent with each
        //   other); they do NOT advance any write barrier.
        // - Named-path writes: advance only that path's barrier slot. Other
        //   paths remain concurrent, while active reads self-remove on settle.
        // - Custom/unknown-path writes: advance the global barrier. All later
        //   named writes wait for it, regardless of path extraction.
        const settledToolPromise = toolPromise.then(
          () => {},
          () => {},
        )
        if (isReadOnlyTool) {
          inFlightReads.add(settledToolPromise)
          settledToolPromise.then(() =>
            inFlightReads.delete(settledToolPromise),
          )
        } else if (writePath !== undefined) {
          setWriteBarrierForPath(writePath, settledToolPromise)
          // Clean up the per-path barrier entry once this write settles, so
          // `writeBarriersByPath.has(writePath)` accurately reflects in-flight
          // writes (and the finalization join only awaits outstanding entries).
          // Guard by promise identity: only delete if the Map still points at
          // THIS settled promise, so a newer same-path write's barrier is never
          // wrongly removed.
          settledToolPromise.then(() => {
            if (writeBarriersByPath.get(writePath) === settledToolPromise) {
              writeBarriersByPath.delete(writePath)
            }
          })
        } else {
          customToolBarrier = settledToolPromise
          activeGlobalWrite = settledToolPromise
          settledToolPromise.then(() => {
            if (activeGlobalWrite === settledToolPromise) {
              activeGlobalWrite = undefined
            }
          })
        }

        // For XML mode, await execution so results appear inline before stream continues
        if (isXmlMode) {
          await toolPromise
        }
      },
    }
  }

  // === STREAM PROCESSING ===
  const streamWithTags = processStreamWithTools({
    ...params,
    processors: Object.assign(Object.create(null), Object.fromEntries([
      ...toolNames.map((name) => [
        name,
        createToolExecutionCallback(name, false),
      ]),
      ...Object.keys(fileContext.customToolDefinitions ?? {}).map((name) => [
        name,
        createToolExecutionCallback(name, false),
      ]),
    ])),
    defaultProcessor: (name: string) =>
      createToolExecutionCallback(name, false),
    onParserError: (error) => {
      if (error.rawExcerptComplete && error.rawExcerpt !== undefined) {
        invalidCallSignatures.push(
          createHash('sha256')
            .update(JSON.stringify([error.code, error.rawExcerpt]))
            .digest('hex'),
        )
      }
    },
    loggerOptions: {
      userId,
      model: agentTemplate.model,
      agentName: agentTemplate.id,
    },
    onResponseChunk: (chunk) => {
      if (chunk.type === 'text') {
        // Dual-channel text delivery is intentional; each client consumes
        // exactly one form, so nothing renders twice. Print mode renders
        // this event form (its handleEvent prints {type:'text'} and it
        // passes no handleStreamChunk), while the TUI renders the string
        // form the consumption loop emits below (handleStreamChunk) and
        // drops this event form (its createEventHandler has no 'text'
        // case). Do not remove either channel (reviewer advisory on
        // double-delivery: confirmed intended, pinned here).
        if (chunk.text) {
          assistantMessages.push(assistantMessage(chunk.text))
        }
      } else if (chunk.type === 'error') {
        // Streaming XML parser errors (invalid_tool_call_json /
        // missing_tool_name / tool_call_buffer_exceeded) reach the model only
        // through this callback: emitParserErrors never yields them into the
        // stream, so the consumption loop's error branch never fires for them
        // and a dropped malformed call was indistinguishable from a
        // successful one — the model repeated the identical malformed shape
        // indefinitely. Record it exactly as that branch and
        // createResponseHandler already do, so the finally block persists a
        // TOOL_CALL_ERROR user message the next model turn can see and retry
        // from, and hadToolCallError arms the turn-control retry safety net.
        // .agents/sessions/degeneration-followups-2026-10/findings/error-feedback-loop.md
        hadToolCallError = true
        errorMessages.push(
          userMessage({
            content: withSystemTags(
              `Error during tool call: ${chunk.message}. Please check the tool name and arguments and try again.`,
            ),
            tags: ['TOOL_CALL_ERROR'],
          }),
        )
      } else {
        chunk satisfies never
        throw new Error(
          `Internal error: unhandled chunk type: ${(chunk as { type: unknown }).type}`,
        )
      }
      return onResponseChunk(chunk)
    },
    // Execute XML-parsed tool calls immediately during streaming
    executeXmlToolCall: async ({ toolName, toolCallId, input }) => {
      if (signal.aborted) {
        return
      }
      const callback = createToolExecutionCallback(toolName, true)
      await callback.onTagEnd(toolName, input as Record<string, string>, { toolCallId })
    },
  })

  // === STREAM CONSUMPTION LOOP ===
  let messageId: string | null = null

  // Wrap in try/finally so that the finalization (message history update) always
  // runs even when the stream throws an AbortError mid-iteration.
  let completedStream = false
  try {
    while (true) {
      if (signal.aborted) {
        break
      }
      const { value: chunk, done } = await streamWithTags.next()
      if (done) {
        // Handle PromptResult: extract value if success, null if aborted
        if (chunk && typeof chunk === 'object' && 'aborted' in chunk) {
          messageId = chunk.aborted ? null : chunk.value
        } else {
          messageId = chunk
        }
        completedStream = !signal.aborted && messageId !== null
        break
      }

      if (chunk.type === 'reasoning') {
        if (
          (includeReasoningInMessageHistory || chunk.replayRequired) &&
          chunk.text
        ) {
          const last = assistantMessages[assistantMessages.length - 1]
          const lastPart =
            last?.role === 'assistant' && Array.isArray(last.content)
              ? last.content[last.content.length - 1]
              : undefined
          if (lastPart && lastPart.type === 'reasoning') {
            lastPart.text += chunk.text
          } else {
            assistantMessages.push(
              assistantMessage({ type: 'reasoning', text: chunk.text }),
            )
          }
        }
        if (!chunk.suppressDisplay) {
          onResponseChunk({
            type: 'reasoning_delta',
            text: chunk.text,
            ancestorRunIds,
            runId,
            agentId: agentState.agentId,
          })
        }
      } else if (chunk.type === 'text') {
        onResponseChunk(chunk.text)
        fullResponseChunks.push(chunk.text)
      } else if (chunk.type === 'error') {
        onResponseChunk(chunk)
        hadToolCallError = true
        errorMessages.push(
          userMessage({
            content: withSystemTags(
              `Error during tool call: ${chunk.message}. Please check the tool name and arguments and try again.`,
            ),
            tags: ['TOOL_CALL_ERROR'],
          }),
        )
      } else if (chunk.type === 'tool-call') {
      } else {
        chunk satisfies never
        throw new Error(
          `Unhandled chunk type: ${(chunk as { type: unknown }).type}`,
        )
      }
    }
  } finally {
    // === FINALIZATION ===
    // Trigger cleanup of the processStreamWithTools generator so it flushes any
    // remaining buffered text to assistantMessages before we build the history.
    // On path B (AbortError thrown mid-stream) the generator is already completed
    // so .return() is a no-op. On path A (cooperative signal.aborted break) the
    // generator is still suspended and .return() triggers its finally → flush().
    try {
      await streamWithTags.return({ aborted: true })
    } catch {
      // Generator cleanup failed; assistantMessages may be incomplete but
      // we must not swallow the original error.
    }

    // Cancellation stops new dispatch, but terminal publication waits for all
    // already-started cooperative tools to unwind. SDK legacy overrides are
    // raced against the shared signal, so a non-cooperative external promise
    // cannot hold this cleanup barrier open or publish a late result.
    await waitForOutstandingTools()

    // Persist authorization only AFTER every in-flight read/edit has settled.
    // Writing this state before the barrier captured the pre-tool hash (or no
    // authorization at all) even though the UI later showed the tool as
    // complete, causing the next model step to reject a freshly read/edited
    // file as stale.
    agentState.readAuthorizationsByPath = {
      ...(fileProcessingState.readAuthorizationsByPath ?? {}),
    }
    agentState.readAuthorizationHashesByPath = {
      ...(fileProcessingState.readAuthorizationHashesByPath ?? {}),
    }
    agentState.rawReadAuthorizationHashesByPath = {
      ...(fileProcessingState.rawReadAuthorizationHashesByPath ?? {}),
    }
    agentState.confirmedPostEditAnchorsByPath = {
      ...(fileProcessingState.confirmedPostEditAnchorsByPath ?? {}),
    }
    agentState.editRereadRequirementsByPath = {
      ...(fileProcessingState.editRereadRequirementsByPath ?? {}),
    }

    // This runs even when the stream throws (e.g., AbortError mid-iteration).
    // Build message history from the current agentState.messageHistory so that
    // inline agent modifications (e.g. set_messages) are preserved, while
    // tool_calls and tool_results are still appended in deterministic order.
    //
    // When the signal was aborted, tool calls are added synchronously but tool
    // results arrive asynchronously via .then(). Because we skip awaiting
    // previousToolCallFinished on abort, some tool calls may not have matching
    // tool results yet. Including orphaned tool calls in the message history
    // causes provider errors ("unexpected tool_use_id found in tool_result
    // blocks"). Filter them out so every tool_call has a corresponding
    // tool_result.
    const completedToolCallIds = new Set(
      toolResultsToAddToMessageHistory.map((r) => r.toolCallId),
    )
    const filteredToolCalls = toolCallsToAddToMessageHistory.filter((tc) =>
      completedToolCallIds.has(tc.toolCallId),
    )

    agentState.messageHistory = buildArray<Message>([
      ...agentState.messageHistory,
      ...assistantMessages,
      ...filteredToolCalls.map((toolCall) =>
        // Strip at every boundary into message history: the shared helper is
        // the enforcement point, so a stream-only transport marker can never
        // reach persisted history even if a future producer adds one.
        assistantMessage(toToolCallStreamChunkPayload(toolCall)),
      ),
      ...toolResultsToAddToMessageHistory,
      ...errorMessages,
    ])
    if (params.onSettledTranscript) {
      try {
        params.onSettledTranscript([
          ...(completedStream ? assistantMessages : []),
          ...toolResultsToAddToMessageHistory.filter((result) => filteredToolCalls.some((call) => call.toolCallId === result.toolCallId)),
        ])
      } catch {
        logger.warn('Could not retain a settled transcript batch')
      }
    }
  }

  if (signal.aborted) {
    throw new AbortError()
  }

  const recovery = params.readFilesRecovery
  if (recovery && !recovery.attempted) {
    // Replace, never accumulate: unrelated subsequent work expires the cue.
    recovery.pendingPath = getUnresolvedLiteralReadPath(toolCalls, toolResults)
  }
  return {
    fullResponse: fullResponseChunks.join(''),
    fullResponseChunks,
    hadToolCallError,
    // Only error-only generations count toward the loop guard. A generation
    // that also performed a valid tool call made progress and resets it.
    toolCallErrorSignature:
      invalidCallSignatures.length > 0 && toolCalls.length === 0
        ? JSON.stringify([...new Set(invalidCallSignatures)].sort())
        : undefined,
    selectorlessReadOnlyErrors: toolCalls.length === 0 && selectorlessReadErrors > 0 &&
      selectorlessReadErrors === invalidCallSignatures.length,
    toolCallErrorTools:
      invalidCallSignatures.length > 0 && toolCalls.length === 0
        ? [...invalidCallToolNames].sort()
        : [],
    messageId,
    toolCalls,
    toolResults,
  }
}
