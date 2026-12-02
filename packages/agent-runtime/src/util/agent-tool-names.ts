import {
  ALLOW_ALL_TIER_TOOLS,
  filterByUnlockedTiers,
  type TierToolCeiling,
} from './base2-tool-tiers'
import { getWriterCeiling, isScopedWriterTool } from './writer-scope'

import type { AgentTemplate } from '../templates/types'
import type { AgentState } from '@codebuff/common/types/session-state'

/** Implicit native grants of the generator, not a model tool surface. */
export const PROGRAMMATIC_CONTEXT_MANAGEMENT_TOOLS: ReadonlySet<string> = new Set([
  'add_message',
  'set_messages',
  'set_output',
  'end_turn',
])

/** Reset per-turn progressive grants without invalidating an interrupted resume. */
export function prepareUnlockedToolTiersForTurn(params: {
  agentState: Pick<AgentState, 'unlockedToolTiers'>
  agentTemplate: AgentTemplate
  resumeInterruptedTurn?: boolean
}): void {
  const config = params.agentTemplate.programmaticConfig as
    | { progressiveToolDisclosure?: unknown }
    | undefined
  if (
    config?.progressiveToolDisclosure === true &&
    params.resumeInterruptedTurn !== true
  ) {
    params.agentState.unlockedToolTiers = []
  }
}

/**
 * Resolve a template's published `programmaticConfig.fullToolSurface` into the
 * `templateAllows` ceiling `filterByUnlockedTiers` requires. A missing or
 * unrecognized value fails CLOSED; allow-all must be the explicit
 * `ALLOW_ALL_TIER_TOOLS` sentinel (see ./base2-tool-tiers.ts).
 */
function resolveTierCeiling(rawSurface: unknown): TierToolCeiling {
  if (rawSurface === ALLOW_ALL_TIER_TOOLS) return ALLOW_ALL_TIER_TOOLS
  if (!Array.isArray(rawSurface)) return () => false
  // Set (built once) rather than a per-candidate array scan: the append loop in
  // filterByUnlockedTiers membership-tests every unlocked tier tool.
  const fullSurface = new Set<string>(
    rawSurface.filter((name): name is string => typeof name === 'string'),
  )
  return (name) => fullSurface.has(name)
}

/**
 * Return the tools an agent is actually allowed to expose at runtime.
 *
 * Structured-output agents need `set_output` to publish their declared result
 * schema. Some older/dynamic templates declared `outputMode` without listing
 * that reporting tool, which left the model unable to finish and caused the
 * executor to reject an otherwise valid `set_output` call. This derived
 * capability is intentionally narrow: it adds no filesystem, process, network,
 * or delegation authority.
 *
 * Progressive tool disclosure: ./base2-tool-tiers.ts owns that contract (CORE
 * membership, keep-vs-append behaviour, and the fail-closed `templateAllows`
 * ceiling). This caller only decides *whether* to filter at all:
 *   - `programmaticConfig.progressiveToolDisclosure === false` → return the
 *     template's toolNames unchanged, even when a prior canary-on run persisted
 *     unlocks, so resume/canary-off cannot permanently shrink a full-surface
 *     template.
 *   - progressive disclosure enabled → inject the two internal control tools
 *     into the runtime-only core surface, then append only mode-ceiling tier
 *     tools from `unlockedToolTiers`.
 *   - absent OR empty `agentState.unlockedToolTiers` → no non-core tier tools.
 *   - non-empty `unlockedToolTiers` → delegate to `filterByUnlockedTiers` with
 *     the ceiling resolved from `programmaticConfig.fullToolSurface`.
 *
 * Callers that gate model tool *execution* without agentState (notably the
 * tool executor) must pass a template whose `toolNames` already reflect this
 * effective surface for the current step — see run-agent-step.
 */
export function getEffectiveAgentToolNames(
  agentTemplate: {
    id?: string
    toolNames?: readonly string[]
    programmaticToolNames?: readonly string[]
    outputMode?: string
    programmaticConfig?: unknown
  },
  agentState?: { unlockedToolTiers?: string[] },
): string[] {
  const names = [...(agentTemplate.toolNames ?? [])]
  const constrain = getWriterCeiling(agentTemplate)
    ? (candidates: string[]) => candidates.filter(isScopedWriterTool)
    : (candidates: string[]) => candidates
  const programmaticToolNames = agentTemplate.programmaticToolNames ?? []
  if (
    agentTemplate.outputMode === 'structured_output' &&
    !names.includes('set_output') &&
    !programmaticToolNames.includes('set_output')
  ) {
    names.push('set_output')
  }
  const programmaticConfig = agentTemplate.programmaticConfig as
    | { progressiveToolDisclosure?: unknown; fullToolSurface?: unknown }
    | undefined
  if (programmaticConfig?.progressiveToolDisclosure === false) {
    return constrain(names)
  }
  if (
    programmaticConfig?.progressiveToolDisclosure === true &&
    Array.isArray(programmaticConfig.fullToolSurface)
  ) {
    for (const controlTool of ['tool_search', 'tool_load'] as const) {
      if (!names.includes(controlTool)) names.push(controlTool)
    }
  }
  const unlockedTiers = agentState?.unlockedToolTiers
  if (!Array.isArray(unlockedTiers) || unlockedTiers.length === 0) {
    return constrain(names)
  }
  return constrain(filterByUnlockedTiers(
    names,
    unlockedTiers,
    resolveTierCeiling(programmaticConfig?.fullToolSurface),
  ))
}
