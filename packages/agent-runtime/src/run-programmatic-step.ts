import { HandleStepsYieldValueSchema } from '@codebuff/common/types/agent-template'
import { selectSpecialistReviewers } from '@codebuff/common/agents/specialist-risk-router'
import { buildReviewImpactPacket, resolveReviewImpact } from '@codebuff/common/agents/review-impact'
import {
  defaultTrustedBundleStore,
  resolveTrustedBundleHandleSteps,
} from '@codebuff/common/templates/trusted-bundle'
import { getSourceLanguageIdentityForPath } from '@codebuff/common/util/language-profiles'
import { planDiscoveryBatch } from './orchestration/discovery-coordinator'
import { createGateTelemetryRecorder } from './orchestration/gate-telemetry-sink'
import {
  transitionBase2Gate,
  transitionBase2GateSafe,
} from './orchestration/workflow-engine'
import { getErrorObject, isAbortError } from '@codebuff/common/util/error'
import { assistantMessage, userMessage } from '@codebuff/common/util/messages'
import { CHECK_SELECTED_TESTS } from '@codebuff/common/util/gate-workspace'

import { toolNames } from '@codebuff/common/tools/constants'
import { getAdvertisedExternalToolDefinitions } from './tools/prompts'
import { executeCustomToolCall, executeToolCall } from './tools/tool-executor'
import { parseTextWithToolCalls } from './util/parse-tool-calls-from-text'
import {
  MISSING_TOOL_NAME_GUIDANCE,
  MISSING_TOOL_NAME_REASON,
} from './util/tool-name-key'
import {
  getEffectiveAgentToolNames,
  PROGRAMMATIC_CONTEXT_MANAGEMENT_TOOLS,
} from './util/agent-tool-names'
import {
  getModelContextMessageLimit,
  getSemanticCompactionBudget,
} from './util/context-pruning'
import { remintConfirmedPostEditAnchors } from './util/read-authorization'
import { CONTEXT_PRUNER_AGENT_ID, isContextPrunerAgentId } from './util/context-pruner-identity'
import { inlineCompactionOutcome } from './util/programmatic-compaction-outcome'
import type { RuntimeSemanticCompactionOutcome } from './util/runtime-semantic-compaction'
import { createWarnLatch } from './util/warn-latch'
import { withSystemTags } from './util/messages'
import { beginProgrammaticReplayObservation, type ProgrammaticReplayRecorder } from './util/programmatic-replay-observation'

import type { FileProcessingState } from './tools/handlers/tool/write-file'
import type { ExecuteToolCallParams } from './tools/tool-executor'
import type { ParsedSegment } from './util/parse-tool-calls-from-text'
import type { CodebuffToolCall } from '@codebuff/common/tools/list'
import type {
  AgentTemplate,
  StepGenerator,
  PublicAgentState,
} from '@codebuff/common/types/agent-template'
import type {
  HandleStepsLogChunkFn,
  SendActionFn,
} from '@codebuff/common/types/contracts/client'
import type { AddAgentStepFn } from '@codebuff/common/types/contracts/database'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { ParamsExcluding } from '@codebuff/common/types/function-params'
import type {
  Message,
  ToolMessage,
} from '@codebuff/common/types/messages/codebuff-message'
import type {
  ToolCallPart,
  ToolResultOutput,
} from '@codebuff/common/types/messages/content-part'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { AgentState } from '@codebuff/common/types/session-state'
import { realIdGen } from '@codebuff/common/deps/real-runtime-deps'

/**
 * Cap on how many DISTINCT base2 template ids the blank-projectRoot warning
 * latch ever tracks: template ids are caller-controlled, so this is handed to
 * `createWarnLatch` as its `maxKeys` to keep that key space finite. Exported so
 * the wiring test derives its loop count from the cap.
 */
export const MISSING_BASE2_PROJECT_ROOT_WARN_KEY_CAP = 8

// Maintains generator state for all agents. Generator state can't be
// serialized, so we store it in memory. The three pieces of per-run state
// (the cached generator, the STEP_ALL latch, and the owner-agent-id used for
// collision detection) are encapsulated in a single managed registry so the
// module-level state has one explicit lifecycle and one place to audit.
// See C2.4 (per-run context encapsulation).
class AgentRunContextRegistry {
  private readonly runIdToGenerator: Record<string, StepGenerator | undefined> =
    {}
  private readonly runIdToStepAll: Set<string> = new Set()
  // Tracks which agent instance (agentState.agentId) created the generator
  // cached for a given runId. Used to detect a runId collision between two
  // distinct agent runs (which would otherwise silently resume each other's
  // generator).
  private readonly runIdToOwnerAgentId = new Map<string, string>()
  // P2-T2-DESIGN §5 (replay requires reproducible ids): per-run ordered
  // consumption counts for the replay short-circuit. Keyed by
  // `${toolName}\u0000${occurrenceScopeInput}`-style strings built in
  // executeSingleToolCall; the value is the number of journaled tool_call
  // matches already consumed for that key, so the same tool called twice with
  // an identical input in one run resolves deterministically in seq order.
  private readonly runIdToReplayConsumed = new Map<
    string,
    Map<string, number>
  >()
  // Latch for the "base2 run has no projectRoot" warning (a missing root makes
  // the gate-telemetry sink a silent no-op), keyed by template id so a second,
  // differently-misconfigured base2 variant stays diagnosable. Registry-owned
  // so `clearAll` doubles as its re-arm hook.
  private readonly missingBase2ProjectRootWarnLatch = createWarnLatch({
    maxKeys: MISSING_BASE2_PROJECT_ROOT_WARN_KEY_CAP,
  })

  getGenerator(runId: string): StepGenerator | undefined {
    return this.runIdToGenerator[runId]
  }

  setGenerator(
    runId: string,
    generator: StepGenerator,
    ownerAgentId: string,
  ): void {
    this.runIdToGenerator[runId] = generator
    this.runIdToOwnerAgentId.set(runId, ownerAgentId)
  }

  getOwnerAgentId(runId: string): string | undefined {
    return this.runIdToOwnerAgentId.get(runId)
  }

  hasStepAll(runId: string): boolean {
    return this.runIdToStepAll.has(runId)
  }

  addStepAll(runId: string): void {
    this.runIdToStepAll.add(runId)
  }

  deleteStepAll(runId: string): void {
    this.runIdToStepAll.delete(runId)
  }

  /**
   * True the first time `templateId` is seen without a projectRoot, then false
   * until `clearAll` re-arms it — and false once
   * `MISSING_BASE2_PROJECT_ROOT_WARN_KEY_CAP` distinct ids have warned.
   */
  shouldWarnMissingBase2ProjectRoot(templateId: string): boolean {
    return this.missingBase2ProjectRootWarnLatch.shouldWarn(templateId)
  }

  /**
   * Ordered replay consumption for one (runId, toolName+input) key: returns
   * the occurrence index this dispatch should consume, then increments it.
   * Registry-owned so clearRun/clearAll cannot leak replay state across runs.
   */
  nextReplayOccurrence(runId: string, key: string): number {
    let counters = this.runIdToReplayConsumed.get(runId)
    if (!counters) {
      counters = new Map()
      this.runIdToReplayConsumed.set(runId, counters)
    }
    const occurrence = counters.get(key) ?? 0
    counters.set(key, occurrence + 1)
    return occurrence
  }

  /** Per-run teardown: drop the generator, STEP_ALL latch, and owner mapping. */
  clearRun(runId: string): void {
    delete this.runIdToGenerator[runId]
    this.runIdToStepAll.delete(runId)
    this.runIdToOwnerAgentId.delete(runId)
    this.runIdToReplayConsumed.delete(runId)
  }

  /** Process-wide teardown: drop every run's state. */
  clearAll(): void {
    for (const key in this.runIdToGenerator) {
      delete this.runIdToGenerator[key]
    }
    this.runIdToStepAll.clear()
    this.runIdToOwnerAgentId.clear()
    this.runIdToReplayConsumed.clear()
    this.missingBase2ProjectRootWarnLatch.clear()
  }
}

const agentRunContextRegistry = new AgentRunContextRegistry()
const replayObservationByGenerator = new WeakMap<StepGenerator, ProgrammaticReplayRecorder>()

// Function to clear the generator cache for testing purposes. Also re-arms the
// per-template-id "base2 run has no projectRoot" warning latch, so tests
// asserting on that warning do not depend on execution order.
//
// Takes no arguments: the reset logs nothing, so the signature advertises no
// logger it would ignore.
export function clearAgentGeneratorCache() {
  agentRunContextRegistry.clearAll()
}

/**
 * Clear all in-memory programmatic-step state for a single run: the cached
 * generator, STEP_ALL latch, and owner identity.
 *
 * `runProgrammaticStep` only tears down this state in its own `finally` when
 * the turn ends. But when a generator yields 'STEP'/'STEP_ALL' it is
 * intentionally retained, and control returns to `loopAgentSteps`. If the
 * subsequent LLM step throws (network error, abort, etc.), the run never
 * re-enters `runProgrammaticStep`, so without this the generator/latch/content
 * would leak for the lifetime of the process and a recycled runId could even
 * resume a stale generator. `loopAgentSteps` calls this in a `finally` to
 * guarantee per-run cleanup on every exit path. All operations are idempotent.
 */
export function clearAgentGeneratorForRun(runId: string): void {
  agentRunContextRegistry.clearRun(runId)
}

// Safety bound on how many tool calls a single handleSteps invocation may
// execute before yielding 'STEP'/'STEP_ALL' or ending. This is far above any
// real generator and exists only to prevent a buggy generator that yields tool
// calls forever from becoming an unbounded infinite loop (the per-LLM-turn
// budget in runAgentStep does not cover the programmatic tool-call loop).
const MAX_PROGRAMMATIC_TOOL_CALLS = 10_000

// executionSource values for which a STRING handleSteps may be materialized
// with `new Function`. Only locally-installed, explicitly-trusted templates
// qualify: 'bundled' (the shipped agents package) and 'local' (a trusted
// local agents directory). Templates from the local loader that predate the
// field carry no executionSource at all and are treated as local (see the
// guard below). 'database' and any other/unrecognized provenance are denied.
const TRUSTED_STRING_HANDLE_STEPS_EXECUTION_SOURCES = new Set([
  'bundled',
  'local',
])

// Function to handle programmatic agents
export async function runProgrammaticStep(
  params: {
    addAgentStep: AddAgentStepFn
    agentState: AgentState
    clientSessionId: string
    fingerprintId: string
    handleStepsLogChunk: HandleStepsLogChunkFn
    localAgentTemplates: Record<string, AgentTemplate>
    logger: Logger
    nResponses?: string[]
    onResponseChunk: (chunk: string | PrintModeEvent) => void
    /** Non-consuming view of this iteration's runtime-owned permit. */
    hasParentCompactionPermit?: () => boolean
    /** Internal telemetry for generator-driven inline pruner attempts. */
    onCompactionOutcome?: (outcome: RuntimeSemanticCompactionOutcome) => void
    onSettledProgrammaticTranscript?: (messages: ToolMessage[]) => void
    prompt: string | undefined
    repoId: string | undefined
    repoUrl: string | undefined
    stepNumber: number
    stepsComplete: boolean
    // True when stepsComplete is due to an explicit fixed step cap
    // (stepsRemaining === 0).
    // Forwarded to the generator so orchestrators (e.g. base2) can break out
    // instead of falling through to the validation/reviewer gate, which would
    // re-yield STEP and re-trigger the step-cap, causing an infinite loop.
    hitStepCap?: boolean
    template: AgentTemplate
    toolCallParams: Record<string, any> | undefined
    sendAction: SendActionFn
    system: string | undefined
    userId: string | undefined
    userInputId: string
  } & Omit<
    ExecuteToolCallParams,
    | 'toolName'
    | 'input'
    | 'autoInsertEndStepParam'
    | 'excludeToolFromMessageHistory'
    | 'agentContext'
    | 'agentStepId'
    | 'agentTemplate'
    | 'fullResponse'
    | 'previousToolCallFinished'
    | 'fileProcessingState'
    | 'toolCallId'
    | 'toolCalls'
    | 'toolCallsToAddToMessageHistory'
    | 'toolResults'
    | 'toolResultsToAddToMessageHistory'
  > &
    ParamsExcluding<
      AddAgentStepFn,
      | 'agentRunId'
      | 'stepNumber'
      | 'credits'
      | 'childRunIds'
      | 'status'
      | 'startTime'
      | 'messageId'
    >,
): Promise<{
  agentState: AgentState
  endTurn: boolean
  stepNumber: number
  generateN?: number
  hitStepCap?: boolean
}> {
  const {
    agentState,
    template,
    clientSessionId: _clientSessionId,
    prompt,
    toolCallParams,
    nResponses,
    system: _system,
    userId: _userId,
    userInputId,
    repoId: _repoId,
    fingerprintId: _fingerprintId,
    onResponseChunk,
    fileContext,
    localAgentTemplates: _localAgentTemplates,
    stepsComplete,
    hitStepCap,
    handleStepsLogChunk,
    sendAction,
    addAgentStep,
    logger,
  } = params
  let { stepNumber } = params

  // Resolve the injectable id generator once at the runtime entry so replay
  // (P2-T2) can reproduce identity ids deterministically.
  const idGen = params.idGen ?? realIdGen

  const program = template.handleSteps
  if (!program) {
    throw new Error('No step handler found for agent template ' + template.id)
  }

  if (!agentState.runId) {
    throw new Error('Agent state has no run ID')
  }

  // Run with either a generator or a sandbox.
  let generator = agentRunContextRegistry.getGenerator(agentState.runId)

  // Detect a runId collision: a cached generator for this runId that was
  // created by a *different* agent instance means two overlapping runs share a
  // runId, and we'd be resuming the wrong run's generator. This should never
  // happen if startAgentRun returns globally-unique runIds; warn loudly if it
  // does so the underlying id-generation bug can be found.
  if (generator) {
    const ownerAgentId = agentRunContextRegistry.getOwnerAgentId(
      agentState.runId,
    )
    if (ownerAgentId !== undefined && ownerAgentId !== agentState.agentId) {
      logger.warn(
        {
          runId: agentState.runId,
          ownerAgentId,
          currentAgentId: agentState.agentId,
          template: template.id,
        },
        'Resuming a programmatic-step generator for a runId owned by a different agent instance; possible runId collision',
      )
    }
  }

  // Single hoisted project root for this run: bound into the base2
  // gate-telemetry sink below and reused when reminting confirmed post-edit
  // anchors.
  // `fileContext` is declared on the param type, but keep the optional chain:
  // a caller that omits it must still degrade to a disabled sink rather than
  // throw here.
  const projectRoot = fileContext?.projectRoot ?? ''

  // Check if we need to initialize a generator
  if (!generator) {
    const createLogMethod =
      (level: 'debug' | 'info' | 'warn' | 'error') =>
      (data: any, msg?: string) => {
        logger[level](data, msg) // Log to backend
        handleStepsLogChunk({
          userInputId,
          runId: agentState.runId ?? 'undefined',
          level,
          data,
          message: msg,
        })
      }

    const streamingLogger = {
      debug: createLogMethod('debug'),
      info: createLogMethod('info'),
      warn: createLogMethod('warn'),
      error: createLogMethod('error'),
    }

    // Materialize a stringified handleSteps generator into a callable
    // function. We deliberately use `new Function` instead of direct `eval`:
    //   - `new Function` evaluates in the global scope, so the materialized
    //     generator cannot capture (or mutate) this function's local closure,
    //     which includes `agentState`, `params`, `toolCallParams`, `template`,
    //     and the module-level `agentRunContextRegistry` registry.
    //   - Direct `eval` runs in the enclosing lexical scope and could read or
    //     rewrite those bindings, which is an RCE vector if a template string
    //     is ever loaded from an untrusted source (DB, upload, remote agent
    //     store).
    // This mirrors the serialization convention used by the agent test suite
    // (agents/__tests__/context-pruner.test.ts, base2.test.ts), so the same
    // stringification contract exercised by tests is what runs in prod.
    // String materialization is an ALLOWLIST, not a denylist: a string
    // handleSteps may only be handed to `new Function` when the template's
    // executionSource marks it as locally-installed and explicitly trusted —
    // 'bundled' (the shipped agents package), 'local' (a trusted local
    // agents directory), or undefined (legacy local templates from the local
    // loader, which predate the field). Any other value — including
    // 'database' — is rejected before `new Function` ever sees the string.
    // Function-typed handleSteps are unchanged: they were compiled
    // in-process from code the caller already trusted, not deserialized from
    // a stored string.
    // A content-addressed bundle replaces the declared source with the exact
    // generator that was built from the entrypoint and its imports. The bytes
    // are re-hashed against the reference here, in this process, and any
    // failure refuses the run: there is no fallback to the source text, which
    // would execute the same agent with its imports missing.
    let activeProgram: typeof program = program
    let activeBundle: { sha256: string; exportName: string } | undefined
    if (template.trustedBundleRef !== undefined) {
      if (template.executionSource === 'database') {
        throw new Error(
          `Executable bundles are disabled for agent ${template.id} loaded from executionSource 'database'.`,
        )
      }
      if (!projectRoot) {
        throw new Error(
          `Agent ${template.id} declares a trusted bundle but the run has no fileContext.projectRoot to locate the bundle store.`,
        )
      }
      activeProgram = resolveTrustedBundleHandleSteps(
        template.trustedBundleRef,
        defaultTrustedBundleStore(projectRoot),
      ) as unknown as typeof program
      activeBundle = template.trustedBundleRef
    }
    if (
      typeof activeProgram === 'string' &&
      template.executionSource !== undefined &&
      !TRUSTED_STRING_HANDLE_STEPS_EXECUTION_SOURCES.has(
        template.executionSource,
      )
    ) {
      throw new Error(
        `Executable handleSteps are disabled for agent ${template.id} loaded from executionSource '${template.executionSource}'. Install and explicitly trust the agent locally, or publish it as a prompt-only agent.`,
      )
    }
    // The context-pruner generator is serialized and cannot import runtime
    // helpers. Inject the authoritative model-aware policy so production does
    // not depend on a second copy of the budget arithmetic embedded in the
    // agent template. Keep the caller's explicit fields additive.
    const { maxContextLength: requestedLimit, ...remainingToolParams } = toolCallParams ?? {}
    const requestedContextLimit =
      typeof requestedLimit === 'number' && Number.isFinite(requestedLimit) && requestedLimit > 0
        ? requestedLimit
        : undefined
    const modelMessageLimit =
      agentState.contextWindowTokens === undefined
        ? undefined
        : getModelContextMessageLimit(agentState.contextWindowTokens)
    const clampedContextLimit =
      requestedContextLimit === undefined
        ? undefined
        : modelMessageLimit === undefined
          ? requestedContextLimit
          : Math.min(requestedContextLimit, modelMessageLimit)
    // Pruner identity is an agent-id question, not a string-equality one: a
    // consumer may declare the pruner bare, publisher-qualified, or
    // version-pinned, and both spawn paths resolve and run exactly what was
    // declared. Matching by bare id here keeps the operative pruner contract
    // (`semanticBudget`, `taskMemory`, `workspaceState`, and the clamped
    // `maxContextLength`) identical for every spelling. Without it a pinned
    // pruner receives none of them, falls back to its embedded compatibility
    // budget arithmetic, and publishes `expectedTaskMemoryRevision: -1`, so
    // `commitTaskMemory` raises a revision conflict and the transactional
    // `set_messages` rejects the transcript replacement whenever the parent
    // already has task memory — the announced compaction would silently not
    // happen. `agentState.agentType` is checked too, mirroring the recursion
    // guard in `runtime-semantic-compaction`, so a resolved template that kept
    // a bare `id` while being spawned under a pinned type still matches.
    const isContextPruner =
      isContextPrunerAgentId(template.id) ||
      isContextPrunerAgentId(agentState.agentType)
    // Hoisted so the blank-root warning and the control-plane injection below
    // can never diverge on what counts as a base2 run.
    const isBase2 = template.programmaticConfig?.base2TurnContext === true || template.id.startsWith('base2')
    const triageTemplate = _localAgentTemplates?.['review-triage']
    const canTriageReview = isBase2 && !!projectRoot && template.spawnableAgents?.includes('review-triage') &&
      triageTemplate?.toolNames?.length === 1 && triageTemplate.toolNames[0] === 'set_output' &&
      !triageTemplate.spawnableAgents?.length && triageTemplate.outputMode === 'structured_output'
    // The latch check is last, so only an actual blank-root base2 run consumes
    // the warning for this template id.
    if (
      !projectRoot &&
      isBase2 &&
      agentRunContextRegistry.shouldWarnMissingBase2ProjectRoot(template.id)
    ) {
      logger.warn(
        { template: template.id, runId: agentState.runId },
        `No fileContext.projectRoot for a base2 run: gate telemetry sink disabled, so no gate telemetry will be recorded. Warning once per base2 template id per process, for at most ${MISSING_BASE2_PROJECT_ROOT_WARN_KEY_CAP} ids.`,
      )
    }
    const editor = isContextPruner ? params.compactionEditor : undefined
    const generatorParams = isContextPruner
      ? {
          ...remainingToolParams,
          ...(!editor && clampedContextLimit !== undefined
            ? { maxContextLength: clampedContextLimit }
            : {}),
          ...(editor ? {
            archivePointers: editor.archivePointers,
            // The governed target must not be inflated by spawn arguments.
            assistantToolBudget: undefined,
            userBudget: undefined,
            toolFactsBudget: undefined,
          } : {}),
          forceCompaction: editor !== undefined,
          activeRequest: editor?.activeRequest,
          semanticBudget: editor?.budget ?? getSemanticCompactionBudget(agentState.contextWindowTokens),
          taskMemory: agentState.taskMemory,
          workspaceState: agentState.workspaceState,
        }
      : isBase2
        ? {
            ...(toolCallParams ?? {}),
            orchestrationControlPlane: {
              selectSpecialistReviewers,
              // Captured by the runtime, never taken from a spawn/model payload.
              gateProjectRoot: projectRoot ?? null,
              gateWorkspace: (() => {
                const workspace = params.resolveGateWorkspace?.({
                  actor: { runId: params.runId, rootRunId: params.ancestorRunIds[0] ?? params.runId, agentId: agentState.agentId },
                  userInputId,
                })
                if (!workspace?.verifyProject) return workspace ?? null
                const { verifyProject: _privateOperation, ...exposed } = workspace
                return Object.freeze(exposed)
              })(),
              ...(canTriageReview
                ? { reviewImpact: { buildReviewImpactPacket, resolveReviewImpact, getSourceLanguageIdentityForPath } }
                : {}),
              planDiscoveryBatch,
              transitionBase2Gate,
              transitionBase2GateSafe,
              // Durable JSONL sink for base2's gate telemetry. Injected here
              // because handleSteps is serialized and cannot import it. The
              // key is dropped entirely without a projectRoot — base2
              // type-guards the field — so the disabled case the warning
              // above reports is explicit instead of a recorder whose every
              // append is a no-op.
              // Deliberately the raw backend `logger`, not `streamingLogger`:
              // a sink failure is a backend filesystem diagnostic, not
              // generator output, so it is not streamed to the client log.
              ...(projectRoot
                ? {
                    recordGateTelemetry: createGateTelemetryRecorder({
                      projectRoot,
                      logger,
                    }),
                  }
                : {}),
            },
          }
        : toolCallParams

    const observation = params.journalWriter?.captureProgrammaticReplay === true
      ? await beginProgrammaticReplayObservation({
          writer: params.journalWriter,
          runId: agentState.runId,
          agentId: agentState.agentId,
          templateId: template.id,
          stepNumber,
          program: activeProgram,
          trustedReference:
            typeof activeProgram === 'function' &&
            typeof template.trustedHandleStepsRef === 'string',
          trustedBundle: activeBundle,
          runtimeSource: Function.prototype.toString.call(runProgrammaticStep),
          configuration: template.programmaticConfig ?? null,
          input: { prompt: prompt ?? null, params: generatorParams ?? null },
        })
      : undefined
    if (params.journalWriter?.captureProgrammaticReplay) params.signal.throwIfAborted()
    // Observe the exact retained source before materializing it.
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const generatorFn = typeof activeProgram === 'string' ? new Function(`return (${activeProgram})`)() : activeProgram
    const initializedGenerator = generatorFn({
      agentState,
      prompt,
      params: generatorParams,
      logger: streamingLogger,
      config: template.programmaticConfig,
    })
    generator = initializedGenerator
    if (observation) replayObservationByGenerator.set(initializedGenerator, observation)
    agentRunContextRegistry.setGenerator(
      agentState.runId,
      initializedGenerator,
      agentState.agentId,
    )
  }

  // Check if we're in STEP_ALL mode
  if (agentRunContextRegistry.hasStepAll(agentState.runId)) {
    if (stepsComplete) {
      // Clear the STEP_ALL mode. Stepping can continue if handleSteps doesn't return.
      agentRunContextRegistry.deleteStepAll(agentState.runId)
    } else {
      return { agentState, endTurn: false, stepNumber }
    }
  }

  const agentStepId = idGen.uuid()

  // Initialize state for tool execution
  const toolCalls: CodebuffToolCall[] = []
  const toolResults: ToolMessage[] = []
  // Hydrate cross-turn read authorization from agentState. Each
  // runProgrammaticStep invocation creates a fresh fileProcessingState, so
  // any read auth granted by read_files or write_file in a prior turn would
  // otherwise be lost. The agentState.readAuthorizationsByPath registry
  // survives across LLM turns because agentState is the durable per-run
  // state object.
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
    // `projectRoot` is '' only when the caller omitted `fileContext`, and that
    // fails closed rather than widening anchor scoping: an empty projectId
    // makes `hasAuthoritativeReadCapabilityScope` reject every scope, so each
    // stored anchor is dropped instead of being reminted under a looser scope.
    confirmedPostEditAnchorsByPath: remintConfirmedPostEditAnchors({
      anchors: agentState.confirmedPostEditAnchorsByPath,
      projectId: projectRoot,
      runId: agentState.runId ?? '',
      // Opt-in (M1-T4b): the stamps live in durable per-run agentState on the
      // user's own machine; tampering with them implies local write access,
      // so the issuer-stamp restart path stays available across turns.
      allowUnauthenticatedIssuerRestamp: true,
    }),
    editRereadRequirementsByPath: {
      ...(agentState.editRereadRequirementsByPath ?? {}),
    },
  }
  const agentContext = agentState.agentContext

  let toolResult: ToolResultOutput[] | undefined = undefined
  let endTurn = false
  let generateN: number | undefined = undefined
  const pendingProgrammaticContextMessages: Message[] = []
  const addProgrammaticToolResultContext = (message: Message) => {
    pendingProgrammaticContextMessages.push(message)
  }
  const flushProgrammaticToolResultContext = () => {
    if (pendingProgrammaticContextMessages.length === 0) {
      return
    }
    agentState.messageHistory = [
      ...agentState.messageHistory,
      ...pendingProgrammaticContextMessages,
    ]
    pendingProgrammaticContextMessages.length = 0
  }

  let startTime = new Date()
  let creditsBefore = agentState.directCreditsUsed
  let childrenBefore = agentState.childRunIds.length

  const retainedObservation = replayObservationByGenerator.get(generator!)
  const observation = retainedObservation && retainedObservation.runId === agentState.runId &&
    retainedObservation.agentId === agentState.agentId &&
    retainedObservation.writer === params.journalWriter && params.journalWriter?.captureProgrammaticReplay
    ? retainedObservation
    : undefined
  let programmaticIterations = 0

  try {
    // Execute tools synchronously as the generator yields them
    do {
      params.signal.throwIfAborted()
      if (agentState.runOutcome) {
        flushProgrammaticToolResultContext()
        endTurn = true
        break
      }
      if (programmaticIterations++ >= MAX_PROGRAMMATIC_TOOL_CALLS) {
        throw new Error(
          `handleSteps for agent ${template.id} exceeded ${MAX_PROGRAMMATIC_TOOL_CALLS} iterations ` +
            `without yielding STEP/STEP_ALL or ending; aborting to prevent an infinite loop`,
        )
      }

      startTime = new Date()
      creditsBefore = agentState.directCreditsUsed
      childrenBefore = agentState.childRunIds.length

      const nextInput = { toolResult: toolResult ?? [], stepsComplete, hitStepCap, nResponses }
      if (observation) {
        await observation.beforeNext(stepNumber, nextInput)
        params.signal.throwIfAborted()
      }
      const result = generator!.next({
        agentState: getPublicAgentState(
          agentState as AgentState & Required<Pick<AgentState, 'runId'>>,
        ),
        ...nextInput,
      })
      // A generator can catch its own cancellation or return naturally after
      // an awaited tool aborts. Its return is not authority to complete the run.
      params.signal.throwIfAborted()

      if (result.done) {
        if (observation) {
          await observation.returned(stepNumber, result.value)
          params.signal.throwIfAborted()
        }
        endTurn = true
        break
      }

      // A generator may settle the result of its last permitted STEP, but
      // newly yielded work cannot bypass an exhausted inference-step limit.
      // The loop records and streams the single authoritative stop.
      if (agentState.stepsRemaining === 0) {
        return { agentState, endTurn: false, stepNumber, hitStepCap: true }
      }

      // Validate the yield value from handleSteps
      const parseResult = HandleStepsYieldValueSchema.safeParse(result.value)
      if (!parseResult.success) {
        if (observation) await observation.gap(stepNumber, 'invalid_yield')
        throw new Error(
          `Invalid yield value from handleSteps in agent ${template.id}: ${parseResult.error.message}. ` +
            `Received: ${JSON.stringify(result.value)}`,
        )
      }

      if (observation) {
        await observation.yielded(stepNumber, result.value)
        params.signal.throwIfAborted()
      }
      if (result.value === 'STEP') {
        flushProgrammaticToolResultContext()
        break
      }
      if (result.value === 'STEP_ALL') {
        agentRunContextRegistry.addStepAll(agentState.runId)
        flushProgrammaticToolResultContext()
        break
      }

      if ('type' in result.value && result.value.type === 'STEP_TEXT') {
        const parsed = parseResult.data
        if (typeof parsed !== 'string' && 'type' in parsed && parsed.type === 'STEP_TEXT' && parsed.blocked) {
          flushProgrammaticToolResultContext()
          // A diagnostic from a process is text, even if it contains tool-call syntax.
          const text = result.value.text
          onResponseChunk(text)
          agentState.messageHistory = [...agentState.messageHistory, assistantMessage(text)]
          agentState.runOutcome = { termination: 'paused', cause: parsed.blocked }
          endTurn = true
          break
        }
        // Parse text and tool calls, preserving interleaved order
        const segments = parseTextWithToolCalls(result.value.text)

        if (segments.length > 0) {
          // Execute segments (text and tool calls) in order
          toolResult = await executeSegmentsArray(segments, {
            ...params,
            agentContext,
            agentStepId,
            agentTemplate: template,
            agentState,
            fileProcessingState,
            fullResponse: '',
            previousToolCallFinished: Promise.resolve(),
            toolCalls,
            toolResults,
            addProgrammaticToolResultContext,
            onResponseChunk,
          })
        } else {
          // Zero segments (e.g. a whitespace-only STEP_TEXT) executed
          // nothing: reset toolResult so generator.next() receives the
          // results of exactly the previous yield, per the StepGenerator
          // contract. Leaving the prior iteration's results in place
          // replayed stale output for a yield that ran no tools (reviewer
          // advisory: stale toolResult fed to generator.next() on a
          // zero-segment STEP_TEXT).
          toolResult = []
        }
        continue
      }

      if ('type' in result.value && result.value.type === 'GENERATE_N') {
        logger.info({ resultValue: result.value }, 'GENERATE_N yielded')
        // Handle GENERATE_N: generate n responses using the LLM
        generateN = result.value.n
        endTurn = false
        flushProgrammaticToolResultContext()
        break
      }

      // Process tool calls yielded by the generator
      const yieldedCall = result.value as ToolCallToExecute
      // Base2's hidden pruner poll is a maintenance hint, not an explicit
      // spawn. With no live permit (including one already consumed in this
      // drive), resume with the normal no-tool-results input. Do not dispatch
      // or invent a tool receipt/compaction outcome. Keep custom generators and
      // explicit spawn calls on the existing, fully validated tool path.
      if (
        template.programmaticConfig?.base2TurnContext === true &&
        yieldedCall.toolName === 'spawn_agent_inline' &&
        yieldedCall.includeToolCall === false &&
        yieldedCall.input.agent_type === CONTEXT_PRUNER_AGENT_ID &&
        template.programmaticToolNames?.includes('spawn_agent_inline') &&
        template.spawnableAgents.includes(CONTEXT_PRUNER_AGENT_ID) &&
        Object.keys(yieldedCall.input).every((key) => key === 'agent_type' || key === 'params') &&
        params.hasParentCompactionPermit?.() === false
      ) {
        toolResult = []
        continue
      }
      if (String(yieldedCall.toolName) === 'verify_project') {
        // No provider dispatch, replay, custom tool expansion or descendant authority.
        const verify = params.ancestorRunIds.length === 0 && template.programmaticConfig?.base2TurnContext === true &&
          template.programmaticConfig.planOnly !== true && template.programmaticConfig.automaticValidation === true &&
          params.resolveGateWorkspace?.({ actor: { runId: params.runId, rootRunId: params.runId, agentId: agentState.agentId }, userInputId })?.verifyProject
        if (observation) await observation.gap(stepNumber, 'unrecordable_data')
        params.signal.throwIfAborted()
        const result = verify ? await verify(yieldedCall.input, params.signal)
          : { status: 'refused', changedFiles: [], reason: 'Verification is unavailable in this run.' }
        params.signal.throwIfAborted()
        toolResult = [{ type: 'json', value: result }]
        continue
      }
      if (yieldedCall.toolName === CHECK_SELECTED_TESTS) {
        // Private generator operation; STEP_TEXT/provider/custom tool dispatch
        // cannot reach it. Re-resolve the host capability for this exact actor.
        const check = params.ancestorRunIds.length === 0 &&
          template.programmaticConfig?.base2TurnContext === true &&
          template.programmaticConfig.planOnly !== true &&
          template.programmaticConfig.automaticValidation === true &&
          params.resolveGateWorkspace?.({
            actor: { runId: params.runId, rootRunId: params.runId, agentId: agentState.agentId },
            userInputId,
          })?.checkSelectedTests
        if (observation) {
          // This private process operation is intentionally not replayable.
          // A source observation cannot be used to run it a second time.
          await observation.gap(stepNumber, 'unrecordable_data')
        }
        const outcome = check
          ? await check(yieldedCall.input, params.signal)
          : { status: 'inconclusive', reason: 'Selected test evidence is unavailable in this run.' }
        params.signal.throwIfAborted()
        toolResult = [{ type: 'json', value: outcome }]
        continue
      }
      // Gate snapshots must carry a live comparison basis and complete path
      // membership. This opt-in is host-owned and does not change fixture or
      // standalone generator behavior without an admitted gate workspace.
      const toolCall = yieldedCall.toolName === 'git_status' &&
        template.programmaticConfig?.base2TurnContext === true && params.resolveGateWorkspace
        ? { ...yieldedCall, input: { ...yieldedCall.input, capture_basis: true } }
        : yieldedCall

      toolResult = await executeSingleToolCall(toolCall, {
        ...params,
        // A single generator drive can yield more than one tool. Journal
        // each attempt at the current step, not the drive's entry step.
        stepNumber,
        agentContext,
        agentStepId,
        agentTemplate: template,
        agentState,
        fileProcessingState,
        fullResponse: '',
        previousToolCallFinished: Promise.resolve(),
        toolCalls,
        toolResults,
        addProgrammaticToolResultContext,
        onResponseChunk,
      })
      params.signal.throwIfAborted()

      if (agentState.runId) {
        await addAgentStep({
          ...params,
          agentRunId: agentState.runId,
          stepNumber,
          credits: agentState.directCreditsUsed - creditsBefore,
          childRunIds: agentState.childRunIds.slice(childrenBefore),
          status: 'completed',
          startTime,
          messageId: null,
        })
      } else {
        logger.error('No runId found for agent state after finishing agent run')
      }

      // P2-T2 slice 1: journal the step boundary + one spawn event per newly
      // spawned child run (P2-T2-DESIGN §2). Additive and guarded on runId.
      if (agentState.runId && params.journalWriter) {
        const newChildRunIds = agentState.childRunIds.slice(childrenBefore)
        params.journalWriter.append(agentState.runId, {
          eventType: 'step_boundary',
          stepNumber,
          correlation: agentStepId,
          payload: {
            status: 'completed',
            terminal: false,
            childRunIds: newChildRunIds,
          },
        })
        for (const childRunId of newChildRunIds) {
          params.journalWriter.append(agentState.runId, {
            eventType: 'spawn',
            stepNumber,
            correlation: childRunId,
            payload: { childRunId },
          })
        }
      }
      stepNumber++

      if (toolCall.toolName === 'end_turn') {
        endTurn = true
        break
      }
    } while (true)

    return {
      agentState,
      endTurn,
      stepNumber,
      generateN,
    }
  } catch (error) {
    if (observation) await observation.gap(stepNumber, 'exception')
    endTurn = true

    const errorMessage = `Error executing handleSteps for agent ${template.id}: ${
      error instanceof Error ? error.message : 'Unknown error'
    }`
    // A terminal generator failure is not a normal generator return. Keep
    // any partial output and tool results, but carry the authoritative run
    // termination to the loop and receipt consumers.
    agentState.runOutcome ??= {
      termination:
        params.signal.aborted || isAbortError(error) ? 'cancelled' : 'failed',
      cause: { code: 'programmatic_execution_error', message: errorMessage },
    }
    logger.error(
      { error: getErrorObject(error), template: template.id },
      errorMessage,
    )

    onResponseChunk(errorMessage)

    // Recreate the array rather than push in place: messageHistory is treated
    // as readonly elsewhere in this file, and mutating it can break referential
    // change detection for callers holding the same reference.
    agentState.messageHistory = [
      ...agentState.messageHistory,
      assistantMessage(errorMessage),
    ]
    // Spread is undefined-safe and preserves any already-set output fields
    // while recording the error.
    agentState.output = {
      ...agentState.output,
      error: errorMessage,
    }

    if (agentState.runId) {
      await addAgentStep({
        ...params,
        agentRunId: agentState.runId,
        stepNumber,
        credits: agentState.directCreditsUsed - creditsBefore,
        childRunIds: agentState.childRunIds.slice(childrenBefore),
        status: 'skipped',
        startTime,
        errorMessage,
        messageId: null,
        logger,
      })
    } else {
      logger.error('No runId found for agent state after failed agent run')
    }
    stepNumber++

    return {
      agentState,
      endTurn,
      stepNumber,
      generateN: undefined,
    }
  } finally {
    // Write back cross-turn read authorization. Any path that read_files or
    // write_file granted auth on during this programmatic step must be
    // persisted on agentState so the next runProgrammaticStep invocation
    // (or the next processStream call) can hydrate it. Running in finally
    // ensures the write-back fires on both the success and the error paths,
    // so a successful read_files followed by a downstream error still
    // carries its auth to the next turn. The read-back half of the fix
    // is the hydration in the fileProcessingState initializer above.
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

    if (endTurn) {
      agentRunContextRegistry.clearRun(agentState.runId)
    }
  }
}

export const getPublicAgentState = (
  agentState: AgentState & Required<Pick<AgentState, 'runId'>>,
): PublicAgentState => {
  const {
    agentId,
    runId,
    parentId,
    messageHistory,
    output,
    systemPrompt,
    toolDefinitions,
    contextTokenCount,
  } = agentState
  return {
    agentId,
    runId,
    parentId,
    messageHistory: messageHistory as any as PublicAgentState['messageHistory'],
    output,
    systemPrompt,
    toolDefinitions,
    contextTokenCount,
    repositoryContext: agentState.repositoryContext ? structuredClone(agentState.repositoryContext) : undefined,
  }
}

/**
 * Represents a tool call to be executed.
 * Programmatic tool calls are not model-generated tool calls. By default their
 * results are recorded as provider-neutral user context. Use
 * `includeToolCall: true` only when the target provider can accept synthetic
 * assistant tool calls in prompt history.
 */
type ToolCallToExecute = {
  toolName: string
  input: Record<string, unknown>
  includeToolCall?: boolean
}

function formatProgrammaticToolResultMessage(params: {
  toolName: string
  input: Record<string, unknown>
  toolResult: ToolResultOutput[]
}): string {
  const resultText = params.toolResult
    .map((result) => {
      if (result.type === 'json') {
        return JSON.stringify(result.value, null, 2)
      }
      if (result.type === 'media') {
        return `[media result: ${result.mediaType}, ${result.data.length} bytes]`
      }
      result satisfies never
      return ''
    })
    .filter(Boolean)
    .join('\n\n')

  return [
    '<programmatic_tool_result>',
    `Tool: ${params.toolName}`,
    '',
    'Input JSON:',
    JSON.stringify(params.input, null, 2),
    '',
    'Output:',
    resultText || '(no output)',
    '</programmatic_tool_result>',
  ].join('\n')
}

/**
 * Parameters for executing an array of tool calls.
 */
type ExecuteToolCallsArrayParams = Omit<
  ExecuteToolCallParams,
  | 'toolName'
  | 'input'
  | 'autoInsertEndStepParam'
  | 'excludeToolFromMessageHistory'
  | 'toolCallId'
  | 'toolCallsToAddToMessageHistory'
  | 'toolResultsToAddToMessageHistory'
> & {
  agentState: AgentState
  addProgrammaticToolResultContext?: (message: Message) => void
  onCompactionOutcome?: (outcome: RuntimeSemanticCompactionOutcome) => void
  onSettledProgrammaticTranscript?: (messages: ToolMessage[]) => void
  onResponseChunk: (chunk: string | PrintModeEvent) => void
  // P2-T2: real step index from runProgrammaticStep's params (both internal
  // call sites spread {...params}, so the parent value flows through).
  stepNumber: number
}

/**
 * Executes a single tool call.
 * Adds provider-native tool-call history only for explicit opt-in calls.
 *
 * @returns The tool result from the executed tool call.
 */
async function executeSingleToolCall(
  toolCallToExecute: ToolCallToExecute,
  params: ExecuteToolCallsArrayParams,
): Promise<ToolResultOutput[] | undefined> {
  const prunerCall =
    toolCallToExecute.toolName === 'spawn_agent_inline' &&
    typeof toolCallToExecute.input.agent_type === 'string' &&
    isContextPrunerAgentId(toolCallToExecute.input.agent_type)
  if (!prunerCall) return executeSingleToolCallInner(toolCallToExecute, params)
  try {
    const output = await executeSingleToolCallInner(toolCallToExecute, params)
    params.onCompactionOutcome?.(inlineCompactionOutcome(output))
    return output
  } catch (error) {
    params.onCompactionOutcome?.({
      outcome: 'failed',
      reason: (error instanceof Error ? error.message : String(error)).slice(0, 400),
    })
    throw error
  }
}

async function executeSingleToolCallInner(
  toolCallToExecute: ToolCallToExecute,
  params: ExecuteToolCallsArrayParams,
): Promise<ToolResultOutput[] | undefined> {
  const {
    addProgrammaticToolResultContext,
    agentTemplate,
    agentState,
    onResponseChunk,
    toolResults,
  } = params

  const published = getAdvertisedExternalToolDefinitions(params.tools)
  const definition = Object.hasOwn(published ?? {}, toolCallToExecute.toolName)
    ? published![toolCallToExecute.toolName]
    : Object.hasOwn(
          params.fileContext.customToolDefinitions ?? {},
          toolCallToExecute.toolName,
        )
      ? params.fileContext.customToolDefinitions[toolCallToExecute.toolName]
      : undefined
  const canonicalName =
    definition?.identity?.kind === 'custom'
      ? definition.identity.toolName
      : definition?.identity?.kind === 'mcp'
        ? `${definition.identity.serverName}/${definition.identity.toolName}`
        : undefined
  const declaredNames = [
    ...getEffectiveAgentToolNames(agentTemplate),
    ...(agentTemplate.programmaticToolNames ?? []),
  ]
  const programmaticToolAllowed =
    PROGRAMMATIC_CONTEXT_MANAGEMENT_TOOLS.has(toolCallToExecute.toolName) ||
    getEffectiveAgentToolNames(agentTemplate).includes(
      toolCallToExecute.toolName,
    ) ||
    (agentTemplate.programmaticToolNames ?? []).includes(
      toolCallToExecute.toolName,
    ) ||
    (canonicalName !== undefined && declaredNames.includes(canonicalName))
  if (!programmaticToolAllowed) {
    throw new Error(
      `Programmatic tool ${toolCallToExecute.toolName} is not available for agent ${agentTemplate.id}. ` +
        `Declare it in toolNames or programmaticToolNames.`,
    )
  }

  const idGen = params.idGen ?? realIdGen
  const toolCallId = idGen.uuid()

  // This is live dispatch. The journal records evidence; a historical result
  // with equal input is not authority to substitute for this invocation.
  const includeStructuredToolCall = toolCallToExecute.includeToolCall === true
  const excludeToolFromMessageHistory = !includeStructuredToolCall

  // Add assistant message with the tool call before executing it
  if (!excludeToolFromMessageHistory) {
    const toolCallPart: ToolCallPart = {
      type: 'tool-call',
      toolCallId,
      toolName: toolCallToExecute.toolName,
      input: toolCallToExecute.input,
    }
    // onResponseChunk({
    //   ...toolCallPart,
    //   type: 'tool_call',
    //   agentId: agentState.agentId,
    //   parentAgentId: agentState.parentId,
    // })
    // NOTE(James): agentState.messageHistory is readonly for some reason (?!). Recreating the array is a workaround.
    agentState.messageHistory = [...agentState.messageHistory]
    agentState.messageHistory.push(assistantMessage(toolCallPart))
    // Optional call handles both top-level and nested agents
    // sendSubagentChunk({
    //   userInputId,
    //   agentId: agentState.agentId,
    //   agentType: agentState.agentType!,
    //   chunk: toolCallString,
    //   forwardToPrompt: !agentState.parentId,
    // })
  }

  const toolResultsToAddToMessageHistory: ToolMessage[] = []

  // Programmatic calls share the native/custom authorities and journal
  // boundary used by model dispatch.
  const execute = toolNames.includes(toolCallToExecute.toolName as any)
    ? executeToolCall
    : executeCustomToolCall
  const firstInvocationResult = toolResults.length
  await execute({
    ...params,
    toolName: toolCallToExecute.toolName as any,
    input: toolCallToExecute.input,
    autoInsertEndStepParam: true,
    excludeToolFromMessageHistory,
    fromHandleSteps: true,
    toolCallId,
    toolCalls: [],
    toolCallsToAddToMessageHistory: [],
    toolResultsToAddToMessageHistory,

    onResponseChunk: (chunk: string | PrintModeEvent) => {
      if (typeof chunk === 'string') {
        onResponseChunk(chunk)
        return
      }
      let chunkForClient = chunk
      if (
        chunk.type === 'tool_call' &&
        toolCallToExecute.includeToolCall === undefined &&
        chunk.includeToolCall === false
      ) {
        const { includeToolCall: _includeToolCall, ...rest } = chunk
        chunkForClient = rest
      }

      // Add lineage to nested programmatic events so the CLI can attach them
      // to the correct child agent block. Subagents spawned by this agent are
      // parented under the current agent; this agent's own tool calls/results
      // are parented under its real parent.
      if (agentState.parentId) {
        const childSubagentParentId = agentState.agentId
        const toolEventParentId = agentState.parentId

        switch (chunkForClient.type) {
          case 'subagent_start':
          case 'subagent_finish':
            if (!chunkForClient.parentAgentId) {
              onResponseChunk({
                ...chunkForClient,
                parentAgentId: childSubagentParentId,
              })
              return
            }
            break
          case 'tool_call':
          case 'tool_result': {
            if (
              !chunkForClient.parentAgentId ||
              !('agentId' in chunkForClient) ||
              !chunkForClient.agentId
            ) {
              onResponseChunk({
                ...chunkForClient,
                agentId:
                  'agentId' in chunkForClient && chunkForClient.agentId
                    ? chunkForClient.agentId
                    : agentState.agentId,
                parentAgentId:
                  chunkForClient.parentAgentId ?? toolEventParentId,
              })
              return
            }
            break
          }
          default:
            break
        }
      }

      // For other events or top-level spawns, send as-is
      onResponseChunk(chunkForClient)
    },
  })

  agentState.messageHistory = [...agentState.messageHistory]
  agentState.messageHistory.push(...toolResultsToAddToMessageHistory)
  if (toolResultsToAddToMessageHistory.length && params.onSettledProgrammaticTranscript) {
    try { params.onSettledProgrammaticTranscript(toolResultsToAddToMessageHistory) }
    catch { params.logger.warn('Could not retain settled programmatic tool results') }
  }

  // Only this invocation can supply its generator result.
  const latestToolResult = toolResults.slice(firstInvocationResult)
    .findLast(result => result.toolCallId === toolCallId)?.content

  if (
    toolCallToExecute.includeToolCall === undefined &&
    latestToolResult &&
    !PROGRAMMATIC_CONTEXT_MANAGEMENT_TOOLS.has(toolCallToExecute.toolName)
  ) {
    addProgrammaticToolResultContext?.(
      userMessage(
        formatProgrammaticToolResultMessage({
          toolName: toolCallToExecute.toolName,
          input: toolCallToExecute.input,
          toolResult: latestToolResult,
        }),
      ),
    )
  }

  return latestToolResult
}

/**
 * Executes an array of segments (text and tool calls) sequentially.
 * Text segments are added as assistant messages.
 * Tool calls are added as assistant messages and then executed.
 *
 * @returns The tool result from the last executed tool call.
 */
async function executeSegmentsArray(
  segments: ParsedSegment[],
  params: ExecuteToolCallsArrayParams,
): Promise<ToolResultOutput[] | undefined> {
  const { agentState, onResponseChunk } = params

  let toolResults: ToolResultOutput[] = []

  for (const segment of segments) {
    params.signal.throwIfAborted()
    if (segment.type === 'text') {
      // Add text as an assistant message
      agentState.messageHistory = [...agentState.messageHistory]
      agentState.messageHistory.push(assistantMessage(segment.text))

      // Stream assistant text
      onResponseChunk(segment.text)
    } else if (segment.type === 'parse_error') {
      // Compose the same excerpt-annotated message the streaming emission
      // boundary (tool-stream-parser emitParserErrors) builds, and persist it
      // into the transcript too: streaming it alone leaves a silent hole in
      // the model's own history where the tool call was, so it cannot
      // self-correct the malformed JSON on the next turn. Follows this file's
      // readonly messageHistory convention (recreate the array, then push).
      // .agents/sessions/degeneration-followups-2026-10/findings/error-feedback-loop.md
      let message =
        segment.rawExcerpt !== undefined
          ? `${segment.message}\n\nOriginal tool call input (excerpt): ${segment.rawExcerpt}`
          : segment.message
      if (
        segment.message ===
        `Ignored codebuff_tool_call content because ${MISSING_TOOL_NAME_REASON}`
      ) {
        message += `\n\n${MISSING_TOOL_NAME_GUIDANCE}`
      }
      onResponseChunk({ type: 'error', message })
      agentState.messageHistory = [...agentState.messageHistory]
      agentState.messageHistory.push(
        userMessage({
          content: withSystemTags(message),
          tags: ['TOOL_CALL_ERROR'],
        }),
      )
    } else {
      // Handle tool call segment
      const toolResult = await executeSingleToolCall(segment, params)
      params.signal.throwIfAborted()
      if (toolResult) {
        toolResults.push(...toolResult)
      }
    }
  }

  return toolResults
}
