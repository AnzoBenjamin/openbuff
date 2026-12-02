import {
  BASE2_TIER_TOOL_NAMES,
  type Base2TierToolName,
  type UnlockedToolTier,
} from '../../../util/base2-tool-tiers'

import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import type { AgentState } from '@codebuff/common/types/session-state'

export type ToolDiscoveryDetail = {
  name: Base2TierToolName
  purpose: string
  aliases: string[]
}

export interface AvailableToolTier {
  tier: UnlockedToolTier
  summary: string
  tools: Base2TierToolName[]
  toolDetails: ToolDiscoveryDetail[]
}

const TIER_SUMMARIES: Record<UnlockedToolTier, string> = {
  implement:
    'Plan tasks, edit or refactor code, inspect the workspace, and run focused validation where allowed.',
  audit:
    'Read codebase structure, feature completeness, audit coverage, review evidence, and current plan tasks.',
  media_3d:
    'Read images, inspect or render 3D assets, and edit 3D assets where allowed.',
  job_extra: 'Stop an eligible background job.',
}

// Short catalogue hints, not provider schemas. Adding a tier member requires
// providing its purpose and search aliases here.
const TOOL_DISCOVERY: Record<
  Base2TierToolName,
  Omit<ToolDiscoveryDetail, 'name'>
> = {
  record_decision: {
    purpose: 'Record a decision with read-backed citations as an unverified memory observation.',
    aliases: ['record decision', 'decision memory', 'save rationale'],
  },
  edit_transaction: {
    purpose: 'Apply a guarded batch of file and text edits as a transaction.',
    aliases: ['edit files', 'apply patch', 'edit transaction'],
  },
  rename_symbol: {
    purpose: 'Rename a code symbol with a language-server workspace edit.',
    aliases: ['rename symbol', 'rename identifier'],
  },
  code_action: {
    purpose: 'Organize imports using a guarded language-server edit.',
    aliases: ['organize imports', 'sort imports'],
  },
  extract_symbol: {
    purpose: 'Extract a symbol into a separate file and update its source.',
    aliases: ['extract symbol', 'move symbol to a file'],
  },
  create_plan: {
    purpose: 'Create durable plan artifacts for the current task.',
    aliases: ['write a plan', 'create plan'],
  },
  update_plan_status: {
    purpose: 'Update a saved plan’s progress, task status, or artifacts.',
    aliases: ['update plan', 'record task progress'],
  },
  inspect_workspace: {
    purpose: 'Read the worktree identity, branch, HEAD, and dirty status.',
    aliases: ['worktree status', 'current branch'],
  },
  inspect_environment: {
    purpose:
      'Inspect local toolchains, package managers, and lockfiles without executing project code.',
    aliases: ['inspect toolchain', 'package manager'],
  },
  get_affected_tests: {
    purpose:
      'Find existing test candidates for changed files without running them.',
    aliases: ['find affected tests', 'which tests'],
  },
  get_build_targets: {
    purpose:
      'Find build, lint, test, and typecheck targets without executing them.',
    aliases: ['find build targets', 'list package scripts'],
  },
  run_targeted_validation: {
    purpose:
      'Run configured checks for selected files against the expected workspace snapshot.',
    aliases: ['run tests', 'validate changes', 'targeted checks'],
  },
  run_terminal_command: {
    purpose:
      'Run a shell command under the current approval and sandbox rules.',
    aliases: ['run shell command', 'terminal command'],
  },
  inspect_codebase_structure: {
    purpose:
      'Inventory codebase subsystems, entry points, and capabilities for a snapshot.',
    aliases: ['codebase inventory', 'map subsystems'],
  },
  inspect_feature_completeness: {
    purpose:
      'Trace a feature from entry point through implementation and tests.',
    aliases: ['feature completeness', 'coverage'],
  },
  evaluate_audit_coverage: {
    purpose: 'Compare audit receipts against the inspected codebase inventory.',
    aliases: ['audit coverage', 'coverage'],
  },
  get_change_review_bundle: {
    purpose:
      'Read the current diff, changed files, and review or validation evidence.',
    aliases: ['show diff', 'review evidence'],
  },
  get_task: {
    purpose: 'Read a saved plan’s current task, dependencies, and readiness.',
    aliases: ['current plan task', 'plan status'],
  },
  read_image: {
    purpose: 'Read a local image or screenshot for visual inspection.',
    aliases: ['read screenshot', 'open image'],
  },
  inspect_3d_asset: {
    purpose: 'Inspect the contents and structure of a local 3D asset.',
    aliases: ['inspect 3d asset', 'inspect blender scene'],
  },
  render_3d_preview: {
    purpose: 'Render a preview image of a local 3D asset.',
    aliases: ['render 3d preview', 'preview blender scene'],
  },
  edit_3d_asset: {
    purpose: 'Apply authorized changes to a local 3D asset.',
    aliases: ['edit 3d asset', 'edit blender scene'],
  },
  kill_job: {
    purpose: 'Stop an eligible background job.',
    aliases: ['stop background job', 'cancel background job'],
  },
}

const TIER_ORDER = Object.keys(BASE2_TIER_TOOL_NAMES) as UnlockedToolTier[]

export function getAvailableToolTiers(
  agentTemplate: AgentTemplate,
): AvailableToolTier[] | null {
  const config = agentTemplate.programmaticConfig as
    | {
        progressiveToolDisclosure?: unknown
        fullToolSurface?: unknown
      }
    | undefined
  if (
    config?.progressiveToolDisclosure !== true ||
    !Array.isArray(config.fullToolSurface)
  ) {
    return null
  }

  const fullSurface = new Set(
    config.fullToolSurface.filter(
      (name): name is string => typeof name === 'string',
    ),
  )
  return TIER_ORDER.map((tier) => {
    const tools = BASE2_TIER_TOOL_NAMES[tier].filter((name) =>
      fullSurface.has(name),
    )
    return {
      tier,
      summary: TIER_SUMMARIES[tier],
      tools,
      toolDetails: tools.map((name) => ({
        name,
        purpose: TOOL_DISCOVERY[name].purpose,
        aliases: [...TOOL_DISCOVERY[name].aliases],
      })),
    }
  }).filter((entry) => entry.tools.length > 0)
}

/** Change schema visibility through the same mode ceiling for search and explicit loads. */
export function stageToolTier(
  agentTemplate: AgentTemplate,
  agentState: Pick<AgentState, 'unlockedToolTiers'>,
  tier: UnlockedToolTier,
) {
  const availableTiers = getAvailableToolTiers(agentTemplate)
  const availableTier = availableTiers?.find((entry) => entry.tier === tier)
  const availableTierNames = new Set(
    availableTiers?.map((entry) => entry.tier) ?? [],
  )
  const previous = Array.isArray(agentState.unlockedToolTiers)
    ? agentState.unlockedToolTiers
    : []
  const unlockedToolTiers = TIER_ORDER.filter(
    (candidate) =>
      availableTierNames.has(candidate) &&
      (previous.includes(candidate) || candidate === availableTier?.tier),
  )
  if (
    availableTier &&
    (unlockedToolTiers.length !== previous.length ||
      unlockedToolTiers.some(
        (candidate, index) => candidate !== previous[index],
      ))
  ) {
    agentState.unlockedToolTiers = unlockedToolTiers
  }
  return {
    status: availableTier ? ('ok' as const) : ('unavailable' as const),
    tier,
    unlockedToolTiers,
    loadedTools: availableTier?.tools ?? [],
    available: availableTier !== undefined,
  }
}
