import {
  BASE2_CORE_TOOL_NAMES,
  BASE2_TIER_TOOL_NAMES,
  type UnlockedToolTier,
} from '@codebuff/agent-runtime/util/base2-tool-tiers'

import type { AllToolNames } from '../types/secret-agent-definition'

/**
 * Tier membership and the progressive tool-disclosure contract are owned by
 * packages/agent-runtime/src/util/base2-tool-tiers.ts; this module only
 * resolves the template's mode-gated surface from them.
 */

/** Alias of the runtime tier type so one contract keeps one name. */
export type { UnlockedToolTier }

/**
 * Canonical non-core tier order. The public resolver keeps the historical
 * full-surface default; createBase2 explicitly starts progressive mode at CORE.
 */
const NON_CORE_TIERS = Object.keys(BASE2_TIER_TOOL_NAMES) as UnlockedToolTier[]

type ModePolicyToolName = AllToolNames | 'tool_load' | 'tool_search'

type ModeGates = {
  isFast: boolean
  planOnly: boolean
  executePlan: boolean
  noAskUser: boolean
}

/**
 * Tools whose availability never depends on mode. This is an EXPLICIT
 * allow-list, not a fallback: `modeAllowsTool` denies anything that is neither
 * listed here nor handled by a mode-gated case, so a ToolName added to common
 * without extending this policy is denied (fail closed) until a reviewer
 * deliberately widens one of the two lists. The coverage test in
 * agents/__tests__/base2-progressive-tool-disclosure.test.ts asserts
 * MODE_NEUTRAL_TOOL_NAMES ∪ MODE_GATED_TOOL_NAMES == toolNames.
 */
export const MODE_NEUTRAL_TOOL_NAMES = [
  'add_subgoal',
  'add_message',
  // The host supplies the coordination scope and enforces per-operation ownership.
  // Mode selection alone cannot enable the tool or authorize a message or cancellation.
  'agent_inbox',
  'browser_logs',
  'check_background_agent',
  'check_job',
  'code_search',
  'end_turn',
  'find_files',
  'find_files_matching_content',
  'find_references',
  'git_status',
  'go_to_definition',
  'get_task',
  'get_change_review_bundle',
  'inspect_workspace',
  'inspect_environment',
  'inspect_3d_asset',
  'get_affected_tests',
  'get_build_targets',
  'inspect_codebase_structure',
  'inspect_feature_completeness',
  'evaluate_audit_coverage',
  'glob',
  'list_directory',
  'list_jobs',
  'lookup_agent_info',
  'query_index',
  'hover_type',
  'recall_context',
  'read_docs',
  'read_files',
  'read_image',
  'render_3d_preview',
  'read_logs',
  'read_outline',
  'read_subtree',
  'render_ui',
  'set_messages',
  'set_output',
  'skill',
  'spawn_agents',
  'spawn_agent_inline',
  'suggest_followups',
  'task_completed',
  // Discovery controls are mode-neutral; searched/loaded tools still pass
  // through the mode-resolved fullToolSurface ceiling downstream.
  'tool_load',
  'tool_search',
  'think_deeply',
  'update_subgoal',
  'web_search',
  'workspace_symbol',
  // Plan artifact sink (runtime-derived .agents/sessions/*/findings path),
  // allowed in plan mode like create_plan.
  'write_audit_findings',
] as const satisfies readonly ModePolicyToolName[]

/**
 * The only tools whose availability depends on mode rather than on tier.
 * Mode-gated tools are hardcoded here; see
 * agents/__tests__/base2-progressive-tool-disclosure.test.ts.
 */
export const MODE_GATED_TOOL_NAMES = [
  'ask_user',
  'create_plan',
  'update_plan_status',
  'write_todos',
  'record_decision',
  'edit_transaction',
  'edit_3d_asset',
  'run_targeted_validation',
  'run_terminal_command',
  // Plan mode is read-only (N03): every plan-refused tool from
  // common/src/tools/plan-mode-policy.ts, plus kill_job (the plan root starts
  // no jobs, and the runtime refuses killing jobs outside the plan lineage).
  'code_action',
  'extract_symbol',
  'git_branch',
  'kill_job',
  'replace_range',
  'rename_symbol',
  'rewrite_symbol',
  'run_file_change_hooks',
  'str_replace',
  'write_file',
] as const satisfies readonly AllToolNames[]

const MODE_NEUTRAL_ALLOWED: ReadonlySet<ModePolicyToolName> = new Set(
  MODE_NEUTRAL_TOOL_NAMES,
)

/** Exported for the exhaustiveness/fail-closed coverage test. */
export function modeAllowsTool(name: ModePolicyToolName, gates: ModeGates): boolean {
  switch (name) {
    case 'create_plan':
      return gates.planOnly
    case 'update_plan_status':
      return gates.planOnly || gates.executePlan
    case 'ask_user':
      return !gates.noAskUser
    case 'write_todos':
      return !gates.isFast && !gates.planOnly
    case 'record_decision':
    case 'edit_transaction':
    case 'edit_3d_asset':
    case 'run_targeted_validation':
      return !gates.planOnly
    case 'run_terminal_command':
      return !gates.planOnly && gates.executePlan
    case 'code_action':
    case 'extract_symbol':
    case 'git_branch':
    case 'kill_job':
    case 'replace_range':
    case 'rename_symbol':
    case 'rewrite_symbol':
    case 'run_file_change_hooks':
    case 'str_replace':
    case 'write_file':
      return !gates.planOnly
    // M1-T6 fail-closed default: only names with an explicit MODE_NEUTRAL
    // policy pass. An unlisted tool (e.g. a future ToolName added to common
    // without updating this policy) is denied in every mode.
    default:
      return MODE_NEUTRAL_ALLOWED.has(name)
  }
}

type ResolveModelToolNamesParams = {
  mode: 'default' | 'fast'
  planOnly?: boolean
  executePlan?: boolean
  noAskUser?: boolean
  /**
   * Tiers beyond CORE to expose. Defaults to every non-core tier; pass `[]`
   * for a CORE-only surface. This is a set, not an ordering: the emitted list
   * follows the canonical tier order.
   *
   * Reached through createBase2's identically named public option; see
   * docs/configuration.md.
   */
  unlockedTiers?: UnlockedToolTier[]
}

/**
 * Resolve createBase2's model-visible list: CORE first, then unlocked tiers,
 * minus mode-gated tools. Plan/execute-plan move catalog-dependent
 * `spawn_agents` behind the shared provider-schema prefix; other modes retain
 * the canonical order.
 *
 * Mode gates are applied before tier filtering. The runtime tier ceiling is
 * then used to expose only loaded tools from this mode-resolved full surface.
 * See packages/agent-runtime/src/util/base2-tool-tiers.ts.
 */
export function resolveModelToolNames(
  params: ResolveModelToolNamesParams,
): AllToolNames[] {
  const {
    mode,
    planOnly = false,
    executePlan = false,
    noAskUser = false,
    unlockedTiers = NON_CORE_TIERS,
  } = params

  const resolveForMode = (
    currentPlanOnly: boolean,
    currentExecutePlan: boolean,
  ) => {
    const gates: ModeGates = {
      isFast: mode === 'fast',
      planOnly: currentPlanOnly,
      executePlan: currentExecutePlan,
      noAskUser,
    }
    const unlocked = new Set<UnlockedToolTier>(unlockedTiers)
    // Deduped so a name listed in both CORE and a tier surfaces exactly once.
    // The source name arrays are `as const` readonly literal tuples; a readonly
    // array cannot spread into a mutable AllToolNames[], and the flatMap union
    // defeats the Set constructor overload. Concatenate instead: concat widens
    // each readonly ToolName tuple to AllToolNames cleanly, and Set dedupes.
    const planModeCore: readonly AllToolNames[] = currentPlanOnly
      ? ['create_plan', 'update_plan_status']
      : currentExecutePlan
        ? ['update_plan_status']
        : []
    const combined = (BASE2_CORE_TOOL_NAMES as readonly ModePolicyToolName[]).concat(
      ...planModeCore,
      // Single pass over the canonical tier order: no intermediate filtered
      // array, and locked tiers contribute nothing.
      ...NON_CORE_TIERS.flatMap((tier): readonly AllToolNames[] =>
          unlocked.has(tier) ? BASE2_TIER_TOOL_NAMES[tier] : [],
        ),
    )
    return [...new Set<ModePolicyToolName>(combined)].filter(
      // The runtime injects disclosure controls dynamically. Classifying them
      // as mode-neutral must not add them to authored/full static surfaces.
      (name): name is AllToolNames =>
        name !== 'tool_search' && name !== 'tool_load' && modeAllowsTool(name, gates),
    )
  }

  const names = resolveForMode(planOnly, executePlan)
  if (planOnly === executePlan) return names

  const pairedNames = resolveForMode(executePlan, planOnly)
  if (
    !names.includes('spawn_agents') ||
    !pairedNames.includes('spawn_agents')
  ) {
    return names
  }

  // The provider schema for spawn_agents is built from the live spawnable-agent
  // catalog, which intentionally differs between plan and execute-plan. Move
  // it after their actual shared tool-name prefix so it cannot poison the
  // cacheable provider-schema prefix. Ordinary modes retain their exact order.
  const namesWithoutSpawn = names.filter((name) => name !== 'spawn_agents')
  const pairedNamesWithoutSpawn = pairedNames.filter(
    (name) => name !== 'spawn_agents',
  )
  let sharedPrefixLength = 0
  while (
    sharedPrefixLength < namesWithoutSpawn.length &&
    sharedPrefixLength < pairedNamesWithoutSpawn.length &&
    namesWithoutSpawn[sharedPrefixLength] ===
      pairedNamesWithoutSpawn[sharedPrefixLength]
  ) {
    sharedPrefixLength++
  }

  return [
    ...namesWithoutSpawn.slice(0, sharedPrefixLength),
    'spawn_agents',
    ...namesWithoutSpawn.slice(sharedPrefixLength),
  ]
}
