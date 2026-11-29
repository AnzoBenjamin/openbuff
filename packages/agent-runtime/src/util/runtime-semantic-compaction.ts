import { mapValues } from 'lodash'
import { realClock } from '@codebuff/common/deps/real-runtime-deps'

import { getAgentTemplate } from '../templates/agent-registry'
import {
  CONTEXT_PRUNER_AGENT_ID,
  isContextPrunerAgentId,
} from './context-pruner-identity'
import { beginParentCompaction } from './context-compaction-transaction'
import type { ParentCompactionPermit } from './context-compaction-transaction'

import type { executeSubagent } from '../tools/handlers/tool/spawn-agent-utils'
import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { ParamsExcluding } from '@codebuff/common/types/function-params'
import type { AgentState } from '@codebuff/common/types/session-state'
import type { ToolSet } from 'ai'

/**
 * Runtime-driven semantic context compaction for prompt-only agent templates.
 *
 * Invariant owned by this module: a template with no `handleSteps` generator
 * still gets a semantic pruner pass, built exactly the way `spawn_agent_inline`
 * builds the inline pruner (full parent transcript, inherited system prompt and
 * tool baseline, suppressed child output, transcript written back to the
 * parent) — including the same spawn-permission contract, so a template that
 * never declared `context-pruner` in `spawnableAgents` never pays for the pass.
 * The pass is strictly best-effort — it may never abort the agent turn,
 * because the mechanical emergency brake downstream is the real guarantee.
 *
 * The caller owns the `suppressSemanticCompaction` anti-thrash gate:
 * `run-agent-step.ts` excludes a suppressed iteration before calling this
 * helper (a suppressed iteration announces no semantic pass either), so this
 * helper deliberately does not re-check suppression and must not be called
 * from an un-gated site.
 */

/**
 * What the runtime pass actually did, so the caller can settle the announced
 * compaction card honestly (memory-context-06). `completed` means the pruner
 * ran and its transcript was written back; `skipped` and `failed` mean the
 * transcript is unchanged and only the mechanical brake remains.
 */
export type RuntimeSemanticCompactionOutcome =
  | { outcome: 'completed' }
  | { outcome: 'skipped' | 'failed'; reason: string }

export async function runRuntimeSemanticCompaction(
  params: {
    /** Parent state to compact. Its `messageHistory` is replaced in place. */
    agentState: AgentState
    /** Parent's resolved template, used only for the recursion guard. */
    agentTemplate: AgentTemplate
    localAgentTemplates: Record<string, AgentTemplate>
    logger: Logger
    /** Parent system prompt, inherited by the pruner child. */
    system: string
    /** Parent tool surface, inherited by the pruner child. */
    tools: ToolSet
    userInputId: string
    compactionPermit: ParentCompactionPermit
    /**
     * Best-effort progress reporter owned by the caller's announced pass. Called
     * once per observed pruner chunk; the caller clamps and enforces
     * monotonicity. Optional, and never load-bearing: the pass runs identically
     * without it.
     */
    onCompactionProgress?: (
      phase: 'analyzing' | 'summarizing' | 'applying',
      percent: number,
    ) => void
  } & ParamsExcluding<
    typeof executeSubagent,
    | 'agentState'
    | 'agentTemplate'
    | 'ancestorRunIds'
    | 'clearUserPromptMessagesAfterResponse'
    | 'onResponseChunk'
    | 'parentAgentState'
    | 'parentSystemPrompt'
    | 'parentTools'
    | 'prompt'
    | 'spawnParams'
    | 'userInputId'
  >,
): Promise<RuntimeSemanticCompactionOutcome> {
  const {
    agentState: parentAgentState,
    agentTemplate,
    localAgentTemplates,
    logger,
    system,
    tools,
    userInputId,
  } = params
  const runId = parentAgentState.runId ?? parentAgentState.agentId
  // Counts observed pruner chunks so the announced pass can report live
  // movement. The chunks themselves are still discarded (see the reporter passed
  // to `executeSubagent` below): only the bounded tick is surfaced.
  let prunerChunks = 0

  // Recursion guard: the pruner's own run evaluates this same semantic trigger,
  // so a run that IS the pruner must never drive a nested runtime pass. Matched
  // by pruner identity rather than string equality so a publisher-qualified or
  // version-pinned pruner still recognizes itself.
  if (
    isContextPrunerAgentId(agentTemplate.id) ||
    isContextPrunerAgentId(parentAgentState.agentType)
  ) {
    return { outcome: 'skipped', reason: 'The pruner does not compact its own run.' }
  }

  try {
    // Loaded at call time on purpose. `spawn-agent-utils` imports
    // `loopAgentSteps` from `run-agent-step`, and `run-agent-step` imports this
    // module, so a static import here closes a module cycle whose symptom is an
    // `undefined` binding at module init rather than a clean error. Do not
    // "clean this up" into a static import.
    const {
      createAgentState,
      executeSubagent,
      extractSubagentContextParams,
      getMatchingSpawn,
      isBaseAgent,
    } = await import('../tools/handlers/tool/spawn-agent-utils')

    // Same spawn-permission contract `validateAndGetAgentTemplate` applies to
    // the generator-driven `spawn_agent_inline` pruner: base agents may spawn
    // anything, every other template must declare `context-pruner` in
    // `spawnableAgents`. A consumer-authored agent that never declared it must
    // not silently pay for a child LLM run whose output rewrites this parent's
    // transcript.
    const parentIsBaseAgent = isBaseAgent(agentTemplate.id)
    const declaredPrunerSpawn = parentIsBaseAgent
      ? undefined
      : getMatchingSpawn(
          agentTemplate.spawnableAgents ?? [],
          CONTEXT_PRUNER_AGENT_ID,
        )
    if (!parentIsBaseAgent && !declaredPrunerSpawn) {
      logger.debug(
        {
          agentType: CONTEXT_PRUNER_AGENT_ID,
          parentAgentType: agentTemplate.id,
          runId,
        },
        'Skipped runtime semantic compaction: context-pruner is not declared in the parent template spawnableAgents',
      )
      return {
        outcome: 'skipped',
        reason: `Agent '${agentTemplate.id}' does not list '${CONTEXT_PRUNER_AGENT_ID}' in spawnableAgents, so only the emergency trim can reduce context. Add it to spawnableAgents to enable compaction.`,
      }
    }

    // Spawn exactly what the consumer declared. `getMatchingSpawn` grants
    // permission from the declaration, so the declared entry — including any
    // publisher and version pin — is the id that must be resolved and run;
    // resolving the bare `context-pruner` instead would silently ignore that pin
    // for the agent that rewrites this parent's transcript. Base agents have no
    // declaration to honor and keep the canonical bare id.
    const prunerAgentId = declaredPrunerSpawn ?? CONTEXT_PRUNER_AGENT_ID
    const prunerTemplate =
      localAgentTemplates[prunerAgentId] ??
      (await getAgentTemplate({ ...params, agentId: prunerAgentId }))
    if (!prunerTemplate) {
      logger.debug(
        { agentType: prunerAgentId, runId },
        'Skipped runtime semantic compaction: context-pruner template could not be resolved',
      )
      return {
        outcome: 'skipped',
        reason: `The compaction agent '${prunerAgentId}' could not be loaded, so only the emergency trim can reduce context.`,
      }
    }

    // Mirrors the pruner-specific inline setup: the context editor needs the
    // full parent transcript and the parent's system/tool baseline, otherwise it
    // cannot faithfully rewrite what the parent will send next.
    const prunerChildTemplate: AgentTemplate = {
      ...prunerTemplate,
      includeMessageHistory: true,
      messageHistoryMode: 'full',
      inheritParentSystemPrompt: true,
    }
    const childAgentState: AgentState = {
      ...createAgentState(
        prunerAgentId,
        prunerChildTemplate,
        parentAgentState,
        {},
      ),
      systemPrompt: system,
      toolDefinitions: mapValues(tools, (tool) => ({
        description: tool.description,
        inputSchema: tool.inputSchema as {},
      })),
    }

    const compaction = beginParentCompaction(parentAgentState, params.compactionPermit, (params.clock ?? realClock).now())
    const result = await executeSubagent({
      ...extractSubagentContextParams(params),
      executionIdentity: undefined,
      executionHostOperation: parentAgentState.runId ? {
        actor: { runId: parentAgentState.runId, rootRunId: parentAgentState.ancestorRunIds[0] ?? parentAgentState.runId,
          agentId: parentAgentState.agentId },
        purpose: 'semantic-compaction',
      } : undefined,

      ancestorRunIds: parentAgentState.ancestorRunIds,
      userInputId: `${userInputId}-inline-${prunerAgentId}${childAgentState.agentId}`,
      prompt: '',
      spawnParams: undefined,
      compactionEditor: compaction.editor,
      agentTemplate: prunerChildTemplate,
      parentAgentState,
      agentState: childAgentState,
      fingerprintId: params.fingerprintId,
      parentSystemPrompt: system,
      parentTools: tools,
      // The pruner is infrastructure, not conversation: its output stays
      // invisible, matching the inline path's pruner-identity suppression. The
      // chunk is dropped and only a bounded progress tick is reported, so the UI
      // can show real movement instead of a silent stall.
      onResponseChunk: () => {
        prunerChunks += 1
        params.onCompactionProgress?.(
          'summarizing',
          Math.min(85, 45 + prunerChunks * 5),
        )
      },
      clearUserPromptMessagesAfterResponse: false,
    })

    // executeSubagent degrades a pruner crash to an error output instead of
    // throwing, so the failure must be read from the result (memory-context-06).
    // A legacy pruner may have no displayable last_message despite completing
    // set_messages. Its terminal outcome and the confirmed proposal, not the
    // UI output format, decide whether the parent can commit.
    const committed = compaction.commit(result.agentState, params.signal)
    if (committed === 'committed') return { outcome: 'completed' }
    const output = result.output as { type?: unknown; message?: unknown } | undefined
    const termination = result.agentState.runOutcome?.termination
    if (termination !== 'completed') {
      const message =
        typeof output?.message === 'string'
          ? output.message
          : result.agentState.runOutcome?.cause?.message ?? 'unknown error'
      logger.warn(
        { agentType: prunerAgentId, runId, message },
        'Runtime-driven semantic compaction failed (non-fatal)',
      )
      return {
        outcome: 'failed',
        reason: `Compaction failed: ${message}`.slice(0, 400),
      }
    }
    return {
      outcome: 'skipped',
      reason: committed === 'stale'
        ? 'The parent transcript or memory changed during the pass.'
        : 'No smaller replacement transcript was confirmed.',
    }
  } catch (error) {
    // Non-fatal by design: a pruner failure must never abort the agent turn.
    // The deterministic mechanical brake still runs downstream.
    logger.warn(
      { error, agentType: CONTEXT_PRUNER_AGENT_ID, runId },
      'Runtime-driven semantic compaction failed (non-fatal)',
    )
    const message = error instanceof Error ? error.message : String(error)
    return {
      outcome: 'failed',
      reason: `Compaction failed: ${message}`.slice(0, 400),
    }
  }
}
