import { normalizeAgentIdForLookup } from '@codebuff/common/util/agent-id-parsing'
import {
  describePlaybookScope,
  isPlaybookApplicable,
  playbookAgentTypeMatches,
} from '@codebuff/common/util/playbook-applicability'
import {
  sessionEvidenceMatches,
  validationEvidenceMatches,
} from './session-evidence-log'

import type {
  MemoryPlaybook,
  PlaybookTrigger,
  ValidationEvidenceContext,
} from '@codebuff/common/types/memory-playbook'
import type { PlaybookApplicabilityContext } from '@codebuff/common/util/playbook-applicability'
import type { SessionEvidenceLog } from './session-evidence-log'

/**
 * Playbook gate (memory playbook Phase 1 + Phase 4 comply detection).
 *
 * Deterministically gates a small set of high-consequence tool calls behind a
 * learned procedural rule: when an active playbook's trigger matches the call
 * and a required piece of evidence is missing, the gate produces a `warned`
 * (default) or `blocked` verdict; when every required evidence entry is
 * satisfied it produces an `allowed` verdict carrying the playbook. `allowed`
 * verdicts feed the comply-detection correlation (blocked(sig) → allowed(sig)
 * in-session → 'compliedAfterBlock', see ./session-gate-history.ts); they
 * never surface to the user and never abort dispatch. No model call, no I/O,
 * no prose parsing, and no regex built from playbook-supplied strings — every
 * match is an exact string or argv-token comparison.
 */
export type PlaybookGateVerdict =
  | { outcome: 'allowed'; playbook: MemoryPlaybook }
  | { outcome: 'warned' | 'blocked'; playbook: MemoryPlaybook; message: string }

const PLAYBOOK_GATE_ENV_KEY = 'OPENBUFF_PLAYBOOK_GATE'

/**
 * Resolve the session-wide gate mode from the environment.
 *
 * The default is 'warn': Phase 1 never aborts a dispatch unless the operator
 * explicitly opts into 'block'. `playbook.enforcement` can only DOWNGRADE the
 * resolved mode (a 'block' playbook under 'warn' mode still only warns) — a
 * playbook can never escalate itself into a hard block.
 */
export const resolvePlaybookGateMode = (
  env: Record<string, string | undefined>,
): 'off' | 'warn' | 'block' => {
  const raw = (env[PLAYBOOK_GATE_ENV_KEY] ?? '').trim().toLowerCase()
  if (raw === 'off') return 'off'
  if (raw === 'block') return 'block'
  return 'warn'
}

/** Canonical captured execution facts supplied by the host's SDK classifier. */
export type PlaybookTerminalAction = 'git-push' | 'git-commit' | 'git-stage'

/**
 * The normalized agent types an input requests to spawn.
 *
 * `spawn_agents` carries `agents: [{ agent_type }]`; `spawn_agent_inline`
 * carries a single top-level `agent_type`. Both are run through
 * normalizeAgentIdForLookup — the same canonicalizer the spawn gate and the tool
 * executor use — so an alias spelling (`git_committer`) cannot slip past a
 * playbook.
 */
const spawnedAgentTypes = (input: Record<string, unknown>): string[] => {
  const agentTypes: string[] = []
  const collect = (agentType: string) => {
    if (agentType.length > 0)
      agentTypes.push(normalizeAgentIdForLookup(agentType))
  }
  const agents = input.agents
  if (Array.isArray(agents)) {
    for (const agent of agents) {
      if (!agent || typeof agent !== 'object' || Array.isArray(agent)) continue
      const agentType = (agent as Record<string, unknown>).agent_type
      if (typeof agentType === 'string') collect(agentType)
    }
  }
  const inlineAgentType = input.agent_type
  if (typeof inlineAgentType === 'string') collect(inlineAgentType)
  return agentTypes
}

/**
 * Trigger match: does this playbook apply to this tool call? Every comparison
 * is deterministic and exact — no prose is ever parsed.
 */
const playbookTriggerMatches = (params: {
  playbook: MemoryPlaybook
  toolName: string
  input: Record<string, unknown>
  terminalActions?: readonly PlaybookTerminalAction[]
}): boolean => {
  const { playbook, toolName, input } = params
  const { trigger } = playbook
  if (trigger.tool !== toolName) return false

  if (toolName === 'spawn_agents' || toolName === 'spawn_agent_inline') {
    if (!trigger.spawnAgentType) return false
    return spawnedAgentTypes(input).some((requestedAgentType) =>
      playbookAgentTypeMatches(
        requestedAgentType,
        trigger.spawnAgentType as string,
      ),
    )
  }

  if (toolName === 'run_terminal_command') {
    const command = typeof input.command === 'string' ? input.command : ''
    const terminalAction = trigger.terminalAction
    if (!command || !terminalAction) return false
    // 'any' is an explicit, opt-in wildcard. Every other action must match the
    // host-classified git action, so an unrelated command never matches a
    // git-* playbook (and vice versa).
    if (terminalAction === 'any') return true
    return params.terminalActions?.includes(terminalAction) ?? false
  }

  return false
}

type RequiredEvidence = PlaybookTrigger['requireEvidence'][number]

/**
 * Is one required-evidence entry satisfied by the session ledger?
 *
 * Only `toolSucceeded` is implemented in Phase 1. The Phase 2 kinds
 * (`fileDigestUnchanged`, `claimPinned`, `observationPresent`) return NOT
 * satisfied: the gate then fails CLOSED (warns or blocks) instead of silently
 * allowing a call whose playbook demanded evidence this runtime cannot verify.
 * Implement each kind together with its evidence producer rather than
 * defaulting to allow.
 */
const evidenceIsSatisfied = (params: {
  evidence: RequiredEvidence
  trigger: PlaybookTrigger
  evidenceLog: SessionEvidenceLog
  nowMs: number
  validationEvidence?: ValidationEvidenceContext
  workspaceId: string
}): boolean => {
  const { evidence, trigger, evidenceLog, nowMs } = params
  if (evidence.kind === 'toolSucceeded') {
    return sessionEvidenceMatches(evidenceLog, {
      tool: evidence.tool ?? trigger.tool,
      commandPattern: evidence.commandPattern,
      withinMs: evidence.withinMs,
      nowMs,
    })
  }
  if (evidence.kind === 'validationSucceeded') {
    if (params.validationEvidence?.workspaceId !== params.workspaceId) return false
    return validationEvidenceMatches(params.validationEvidence, {
      validationKinds: evidence.validationKinds,
      withinMs: evidence.withinMs,
      nowMs,
    })
  }
  // Kinds without a trusted producer remain unsatisfied.
  return false
}

/**
 * Agent-facing description of one required-evidence entry, e.g.
 * "a successful run_terminal_command matching *check:ci-local*".
 */
export const describeRequiredEvidence = (params: {
  evidence: RequiredEvidence
  trigger: PlaybookTrigger
}): string => {
  const { evidence, trigger } = params
  const freshness =
    evidence.withinMs !== undefined ? ` within ${evidence.withinMs}ms` : ''
  if (evidence.kind === 'toolSucceeded') {
    const tool = evidence.tool ?? trigger.tool
    return evidence.commandPattern
      ? `a successful ${tool} matching ${evidence.commandPattern}${freshness}`
      : `a successful ${tool}${freshness}`
  }
  if (evidence.kind === 'validationSucceeded') {
    return `a host-verified validation receipt${evidence.validationKinds ? ` for ${evidence.validationKinds.join(' or ')}` : ''}${freshness} (same workspace/root run; unchanged dependency fingerprint)`
  }
  return `a ${evidence.kind} assertion ${JSON.stringify(evidence)} (not yet verifiable by this runtime)`
}

/**
 * Agent-facing description of the trigger a playbook applies to, e.g.
 * "spawn_agents spawning agent git-committer" or "run_terminal_command
 * git-push". Shared with the compiled active-playbooks band
 * (./playbook-context.ts) so the band's "Applies to" line describes a rule
 * in exactly the words the gate's verdict message implies — one normalized
 * description per rule, never two competing ones.
 */
export const describePlaybookTrigger = (playbook: MemoryPlaybook): string => {
  const { trigger } = playbook
  if (
    trigger.tool === 'spawn_agents' ||
    trigger.tool === 'spawn_agent_inline'
  ) {
    return trigger.spawnAgentType
      ? `${trigger.tool} spawning agent ${trigger.spawnAgentType}`
      : trigger.tool
  }
  if (trigger.tool === 'run_terminal_command') {
    return trigger.terminalAction
      ? `${trigger.tool} ${trigger.terminalAction}`
      : trigger.tool
  }
  return trigger.tool
}

const formatPlaybookVerdictMessage = (params: {
  playbook: MemoryPlaybook
  toolName: string
  missing: string[]
}): string => {
  const { playbook, toolName, missing } = params
  return [
    `Playbook "${playbook.title}" requires ${missing.join(' and ')} before ${toolName}.`,
    `Applies to: ${describePlaybookTrigger(playbook)}; ${describePlaybookScope(playbook)}; enforcement=${playbook.enforcement}.`,
    `Instruction: ${playbook.instruction}`,
    'Use a valid host receipt if already available; otherwise satisfy the requirement with a real tool call, then retry.',
  ].join(' ')
}

/**
 * Evaluate every installed playbook against one tool call. An applicable
 * playbook whose required evidence is fully satisfied yields an `allowed`
 * verdict carrying the playbook; missing evidence yields `warned`/`blocked`.
 * `allowed` verdicts feed the comply-detection correlation (see
 * ./session-gate-history.ts) — they never surface to the user and never abort
 * dispatch, so a caller that ignores them behaves exactly as before. An empty
 * array means "proceed silently": no playbook applied. Inject-only, expired,
 * and retired playbooks stay entirely skipped — they are invisible to the
 * gate and never yield any verdict.
 */
export type PlaybookShadowObservation = {
  playbook: MemoryPlaybook
  applicable: true
  wouldWarn: boolean
  missing: string[]
}

export const evaluatePlaybookGate = (params: {
  toolName: string
  input: Record<string, unknown>
  playbooks: readonly MemoryPlaybook[] | undefined
  evidenceLog: SessionEvidenceLog
  nowMs: number
  env: Record<string, string | undefined>
  applicability?: PlaybookApplicabilityContext
  terminalActions?: readonly PlaybookTerminalAction[]
  /** Only the trusted host registry may supply this, never tool-output JSON. */
  validationEvidence?: ValidationEvidenceContext
  /** Optional non-enforcing shadow observation sink for inject-only playbooks. */
  onShadowObservation?: (observation: PlaybookShadowObservation) => void
}): PlaybookGateVerdict[] => {
  const { toolName, input, playbooks, evidenceLog, nowMs } = params
  // Zero-cost fast path: no playbooks installed (the common case) or the gate
  // is switched off. The mode is resolved only once playbooks exist.
  if (!playbooks || playbooks.length === 0) return []
  const mode = resolvePlaybookGateMode(params.env)
  if (mode === 'off') return []

  const verdicts: PlaybookGateVerdict[] = []
  for (const playbook of playbooks) {
    if (!isPlaybookApplicable(playbook, { ...params.applicability, nowMs }))
      continue
    if (
      !playbookTriggerMatches({
        playbook,
        toolName,
        input,
        terminalActions: params.terminalActions,
      })
    )
      continue

    const missing = playbook.trigger.requireEvidence
      .filter(
        (evidence) =>
          !evidenceIsSatisfied({
            evidence,
            trigger: playbook.trigger,
            evidenceLog,
            nowMs,
            validationEvidence: params.validationEvidence,
            workspaceId: playbook.workspaceId,
          }),
      )
      .map((evidence) =>
        describeRequiredEvidence({ evidence, trigger: playbook.trigger }),
      )

    // An inject-only playbook emits a pure, non-enforcing shadow observation
    // for graduation accounting, and surfaces NO gate verdict so dispatch is
    // unaffected in every mode.
    if (playbook.enforcement === 'inject-only') {
      params.onShadowObservation?.({
        playbook,
        applicable: true,
        wouldWarn: missing.length > 0,
        missing,
      })
      continue
    }
    if (missing.length === 0) {
      // Phase 4 comply detection: a satisfied applicable playbook yields an
      // `allowed` verdict so the caller can correlate blocked(sig) →
      // allowed(sig) within one session. The verdict never surfaces to the
      // user and never aborts dispatch.
      verdicts.push({ outcome: 'allowed', playbook })
      continue
    }

    verdicts.push({
      // Downgrade-only: a 'block' enforcement aborts ONLY in 'block' mode.
      outcome:
        playbook.enforcement === 'block' && mode === 'block'
          ? 'blocked'
          : 'warned',
      playbook,
      message: formatPlaybookVerdictMessage({ playbook, toolName, missing }),
    })
  }
  return verdicts
}
