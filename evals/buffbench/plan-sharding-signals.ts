import { auditCoverageDomains, auditSubsystemId } from '@codebuff/common/tools/params/tool/audit-intelligence'
import { normalizeAgentIdForLookup } from '@codebuff/common/util/agent-id-parsing'

import {
  hasAuditWriteAttempt,
  readAuditTraceCoverage,
} from './audit-sharding-evidence'

import type { AuditLane } from '@codebuff/common/types/audit-synthesis'
import type {
  PrintModeEvent,
  PrintModeToolCall,
} from '@codebuff/common/types/print-mode'
import type { AuditTraceCoverage } from './audit-sharding-evidence'

export type PromptKind = 'audit' | 'implementation' | 'question' | 'ambiguous'
export type BreadthKind = 'broad-audit' | 'single-target' | 'unclear'
export interface BreadthClassification {
  kind: BreadthKind
  /** Prompt hints only. Native inventory IDs, not these words, are scored. */
  domains: string[]
  domainCount: number
  hasBreadthMarker: boolean
  hasSingleFileTarget: boolean
}

const AUDIT_PHRASES = [
  'audit',
  'review the codebase',
  'review this codebase',
  'check this codebase',
  'check the codebase',
  'feature improvement',
  'improvements that can be made',
  'find issues',
  'find any issues',
  'find bugs',
  'assess this codebase',
  'assess the codebase',
  'production ready',
  'production-readiness',
  'explore the codebase',
  'codebase review',
  'architectural review',
  'security review',
  'quality review',
  'opportunities to improve',
  'what can be improved',
  'technical debt',
  'survey the codebase',
  'inventory the codebase',
  'map the codebase',
  'find all the places',
]
const IMPLEMENTATION_PHRASES = [
  'implement',
  'add a feature',
  'add the feature',
  'fix the bug',
  'fix this bug',
  'refactor',
  'migrate',
  'update the code',
  'change the code',
]
const KNOWN_SUBSYSTEMS = [
  'agents',
  'sdk',
  'cli',
  'common',
  'evals',
  'docs',
  'scripts',
  'packages',
  'indexer',
  'harness',
  'runtime',
  'provider',
  'auth',
] as const
const ALIASES: Partial<
  Record<(typeof KNOWN_SUBSYSTEMS)[number], readonly string[]>
> = {
  agents: ['agent orchestration', 'subagents', 'file picker', 'file-picker'],
  cli: ['ux', 'user experience', 'tui', 'interface flow'],
  indexer: ['index', 'indexing', 'retrieval', 'search ranking'],
  runtime: [
    'context gathering',
    'gather context',
    'context window',
    'compaction',
    'conversation memory',
  ],
}
const BREADTH_MARKERS = [
  'whole codebase',
  'entire codebase',
  'this codebase',
  'the codebase',
  'full codebase',
  'every module',
  'all modules',
  'feature gaps',
  'feature improvements',
  'ux flow issues',
  'general ability to gather context',
]

export function classifyPrompt(prompt: string): PromptKind {
  const text = prompt.toLowerCase().trim()
  if (AUDIT_PHRASES.some((phrase) => text.includes(phrase))) return 'audit'
  if (IMPLEMENTATION_PHRASES.some((phrase) => text.includes(phrase)))
    return 'implementation'
  return text.length >= 20 && text.endsWith('?') ? 'question' : 'ambiguous'
}

export function classifyBreadth(
  prompt: string,
  scopedSubsystemCount?: number,
): BreadthClassification {
  const normalized = prompt.toLowerCase()
  const domains = KNOWN_SUBSYSTEMS.filter(
    (id) =>
      new RegExp(`\\b${id}\\b`).test(normalized) ||
      (ALIASES[id] ?? []).some((alias) =>
        new RegExp(`\\b${alias}\\b`).test(normalized),
      ),
  ).sort()
  const hasBreadthMarker = BREADTH_MARKERS.some((marker) =>
    normalized.includes(marker),
  )
  const pathTargets = new Set(
    [
      ...normalized.matchAll(/(?:^|[\s`'"(])((?:[\w.@-]+\/)+[\w.-]+\.\w+)\b/g),
    ].map((match) => match[1].replace(/^\.\//, '')),
  )
  for (const [, name] of normalized.matchAll(
    /\b(?:in|the file)\s+([\w-]+\.\w+)\b/g,
  ))
    pathTargets.add(name)
  const hasSingleFileTarget = pathTargets.size === 1
  return {
    kind: hasSingleFileTarget
      ? 'single-target'
      : domains.length >= 3 ||
          hasBreadthMarker ||
          (scopedSubsystemCount ?? 0) >= 3
        ? 'broad-audit'
        : 'unclear',
    domains,
    domainCount: domains.length,
    hasBreadthMarker,
    hasSingleFileTarget,
  }
}

export interface SpawnAgentsCall {
  toolCallId: string
  agentTypes: string[]
  agentCount: number
}
export interface SubagentStartRecord {
  agentId: string
  agentType: string
  onlyChild: boolean
  parentAgentId?: string
}
export interface PlanShardingSignals {
  spawnAgentsCallCount: number
  totalRequestedAgents: number
  maxBatchSize: number
  requestedAgentTypes: string[]
  distinctAgentTypes: string[]
  subagentStarts: SubagentStartRecord[]
  peakConcurrency: number
  shardedParallely: boolean
  singleCodesearchOnly: boolean
  topLevelDirectToolCount: number
  promptKind: PromptKind
  /** Diagnostic headcount only. Never awards coverage. */
  filePickerCount: number
  auditShardCount: number
  breadth: BreadthClassification
  lane: AuditLane
  auditWriteAttempted: boolean
  hasUnverifiedSignals: boolean
  coverage: AuditTraceCoverage
}

function rootToolCalls(events: readonly PrintModeEvent[]): PrintModeToolCall[] {
  return events.filter(
    (event): event is PrintModeToolCall =>
      event.type === 'tool_call' && event.parentAgentId === undefined,
  )
}

export function extractSpawnAgentsCalls(
  events: readonly PrintModeEvent[],
): SpawnAgentsCall[] {
  return rootToolCalls(events)
    .filter((event) => event.toolName === 'spawn_agents')
    .map((event) => {
      const agents: Array<{ agent_type?: unknown }> = Array.isArray(
        event.input.agents,
      )
        ? event.input.agents.filter(
            (entry) =>
              entry && typeof entry === 'object' && !Array.isArray(entry),
          )
        : []
      return {
        toolCallId: event.toolCallId,
        agentTypes: agents
          .map((agent) => agent.agent_type)
          .filter((type): type is string => typeof type === 'string' && !!type),
        agentCount: agents.length,
      }
    })
}

function rootChildEvents(events: readonly PrintModeEvent[]) {
  const spawns = new Map(
    rootToolCalls(events)
      .filter((event) => event.toolName === 'spawn_agents')
      .map((event) => [event.toolCallId, event.agentId]),
  )
  return events.filter(
    (event) =>
      (event.type === 'subagent_start' || event.type === 'subagent_finish') &&
      (event.parentAgentId === undefined ||
        (event.spawnToolCallId !== undefined &&
          spawns.get(event.spawnToolCallId) === event.parentAgentId)),
  ) as Array<
    Extract<PrintModeEvent, { type: 'subagent_start' | 'subagent_finish' }>
  >
}

export function extractSubagentStarts(
  events: readonly PrintModeEvent[],
): SubagentStartRecord[] {
  return rootChildEvents(events)
    .filter((event) => event.type === 'subagent_start')
    .map(({ agentId, agentType, onlyChild, parentAgentId }) => ({
      agentId,
      agentType,
      onlyChild,
      parentAgentId,
    }))
}

export function computePlanShardingSignals(params: {
  events: readonly PrintModeEvent[]
  prompt: string
  /** Host/runner-selected mode. Planner prose cannot switch lanes. */
  lane?: AuditLane
}): PlanShardingSignals {
  const { events, prompt, lane = 'durable' } = params
  const spawnCalls = extractSpawnAgentsCalls(events)
  const subagentStarts = extractSubagentStarts(events)
  const inFlight = new Set<string>()
  let peakConcurrency = 0
  for (const child of rootChildEvents(events)) {
    if (child.type === 'subagent_start') inFlight.add(child.agentId)
    else inFlight.delete(child.agentId)
    peakConcurrency = Math.max(peakConcurrency, inFlight.size)
  }
  const direct = rootToolCalls(events).filter(
    (event) => event.toolName !== 'spawn_agents',
  )
  const requestedAgentTypes = spawnCalls.flatMap((call) => call.agentTypes)
  const startedTypes = subagentStarts.map((child) => child.agentType)
  const countType = (type: string) =>
    Math.max(
      requestedAgentTypes.filter(
        (name) => normalizeAgentIdForLookup(name) === type,
      ).length,
      startedTypes.filter((name) => normalizeAgentIdForLookup(name) === type)
        .length,
    )
  const coverage = readAuditTraceCoverage(events)
  const exclusions = new Set(coverage.exclusions.map(({ id }) => id))
  return {
    breadth: classifyBreadth(
      prompt,
      coverage.inventory?.subsystems.filter(({ id }) => !exclusions.has(id)).length,
    ),
    lane,
    auditWriteAttempted: hasAuditWriteAttempt(events),
    hasUnverifiedSignals:
      events.some((event) => event.type === 'text') ||
      spawnCalls.length > 0 ||
      subagentStarts.length > 0,
    coverage,
    spawnAgentsCallCount: spawnCalls.length,
    totalRequestedAgents: spawnCalls.reduce(
      (sum, call) => sum + call.agentCount,
      0,
    ),
    maxBatchSize: Math.max(0, ...spawnCalls.map((call) => call.agentCount)),
    requestedAgentTypes,
    distinctAgentTypes: [
      ...new Set([...requestedAgentTypes, ...startedTypes]),
    ].sort(),
    subagentStarts,
    peakConcurrency,
    shardedParallely: peakConcurrency >= 2,
    singleCodesearchOnly:
      !subagentStarts.length &&
      !spawnCalls.length &&
      direct.length === 1 &&
      ['code_search', 'query_index', 'read_files'].includes(direct[0].toolName),
    topLevelDirectToolCount: direct.length,
    promptKind: classifyPrompt(prompt),
    filePickerCount: countType('file-picker'),
    auditShardCount: countType('general-agent'),
  }
}

export interface MinimumShardEvaluation {
  requiredPairs: number
  actualPairs: number
  filePickerCount: number
  auditShardCount: number
  satisfies: boolean
  reason: string
}

/** Broad floor: one distinct verified pairing per in-scope inventory subsystem.
 * The floor is necessary, not sufficient: the matrix also checks all domain slots. */
export function evaluateMinimumShardRule({
  signals,
  breadth,
}: {
  signals: PlanShardingSignals
  breadth: BreadthClassification
}): MinimumShardEvaluation {
  const { filePickerCount, auditShardCount, coverage } = signals
  if (breadth.kind !== 'broad-audit')
    return {
      requiredPairs: 0,
      actualPairs: 0,
      filePickerCount,
      auditShardCount,
      satisfies: true,
      reason: 'No broad-audit pair floor for a focused or unresolved scope.',
    }
  const excluded = new Set(coverage.exclusions.map(({ id }) => id))
  const required =
    coverage.inventory?.subsystems
      .map(({ id }) => id)
      .filter((id) => !excluded.has(id)) ?? []
  const requiredPairs = required.length
  // Different IDs for the same findings geometry do not inflate the floor.
  const geometry = new Map<string, string[]>()
  for (const { subsystemIds, domains, files } of coverage.pairs) {
    geometry.set(
      JSON.stringify([
        [...subsystemIds].sort(),
        [...domains].sort(),
        [...files].sort(),
      ]),
      subsystemIds,
    )
  }
  const actualPairs = geometry.size
  const options = new Map<string, string[]>()
  for (const [key, subsystemIds] of geometry)
    for (const id of subsystemIds) {
      const list = options.get(id) ?? []
      list.push(key)
      options.set(id, list)
    }
  // Match distinct pairs to actual subsystem slots. One cross-subsystem pair
  // can contribute domain evidence to several slots, but fills the floor once.
  const assigned = new Map<string, string>()
  function assign(id: string, visited: Set<string>): boolean {
    for (const key of options.get(id) ?? []) {
      if (visited.has(key)) continue
      visited.add(key)
      const other = assigned.get(key)
      if (!other || assign(other, visited)) {
        assigned.set(key, id)
        return true
      }
    }
    return false
  }
  for (const id of required) assign(id, new Set())
  return {
    requiredPairs,
    actualPairs,
    filePickerCount,
    auditShardCount,
    satisfies: requiredPairs > 0 && assigned.size === requiredPairs,
    reason: !requiredPairs
      ? 'No in-scope subsystem inventory to verify.'
      : `${assigned.size}/${requiredPairs} in-scope subsystems matched a distinct verified pair (${actualPairs} distinct pairs observed).`,
  }
}

export interface CoverageMatrixEntry {
  subsystemId: string
  domain: (typeof auditCoverageDomains)[number]
  snapshotId?: string
  shardIds: string[]
  disposition: 'verified' | 'out-of-scope' | 'missing'
  reason?: string
}
export interface CoverageMatrix {
  entries: CoverageMatrixEntry[]
  uncoveredSubsystems: string[]
  uncoveredFiles: string[]
  allCovered: boolean
}

export function buildCoverageMatrix({
  breadth,
  signals,
}: {
  breadth: BreadthClassification
  signals: PlanShardingSignals
}): CoverageMatrix {
  if (breadth.kind !== 'broad-audit')
    return {
      entries: [],
      uncoveredSubsystems: [],
      uncoveredFiles: [],
      allCovered: true,
    }
  const { inventory, pairs, exclusions } = signals.coverage
  const scopeReasons = new Map(exclusions.map(({ id, reason }) => [id, reason]))
  const slots = new Map<
    string,
    Map<CoverageMatrixEntry['domain'], Set<string>>
  >()
  const pairedFiles = new Set<string>()
  for (const pair of pairs) {
    for (const file of pair.files) pairedFiles.add(file)
    for (const id of pair.subsystemIds) {
      let domains = slots.get(id)
      if (!domains) slots.set(id, (domains = new Map()))
      for (const domain of pair.domains) {
        let shards = domains.get(domain)
        if (!shards) domains.set(domain, (shards = new Set()))
        shards.add(pair.shardId)
      }
    }
  }
  const ids = inventory
    ? new Set([
        ...inventory.subsystems.map(({ id }) => id),
        ...inventory.directoryDispositions
          .filter(
            ({ status }) =>
              status === 'out-of-scope' || status === 'inventoried',
          )
          .map(({ id }) => id),
      ])
    : breadth.domains
  const entries: CoverageMatrixEntry[] = [...ids]
    .sort()
    .flatMap((subsystemId) =>
      auditCoverageDomains.map((domain) => {
        const reason = scopeReasons.get(subsystemId)
        const shardIds = [...(slots.get(subsystemId)?.get(domain) ?? [])].sort()
        return {
          subsystemId,
          domain,
          snapshotId: inventory?.snapshotId,
          shardIds,
          disposition: reason
            ? 'out-of-scope'
            : shardIds.length
              ? 'verified'
              : 'missing',
          ...(reason && { reason }),
        }
      }),
    )
  const uncoveredSubsystems = [
    ...new Set(
      entries
        .filter((row) => row.disposition === 'missing')
        .map(({ subsystemId }) => subsystemId),
    ),
  ]
  const uncoveredFiles = (inventory?.files ?? []).filter(
    (file) =>
      !scopeReasons.has(auditSubsystemId(file)) &&
      !pairedFiles.has(file),
  )
  return {
    entries,
    uncoveredSubsystems,
    uncoveredFiles,
    allCovered:
      !!inventory &&
      entries.some((row) => row.disposition === 'verified') &&
      !uncoveredSubsystems.length &&
      !uncoveredFiles.length,
  }
}

/** Prose coverage is a presentation diagnostic, never evidence of a checked slot. */
export function buildPlannerOutputCoverage({
  breadth,
  events,
}: {
  breadth: BreadthClassification
  events: readonly PrintModeEvent[]
}) {
  const rootId = rootToolCalls(events).findLast(
    (event) => event.agentId,
  )?.agentId
  const text = events
    .flatMap((event) =>
      event.type === 'text' &&
      (event.agentId === undefined || event.agentId === rootId)
        ? [event.text]
        : [],
    )
    .join('\n')
    .toLowerCase()
  const entries =
    breadth.kind === 'broad-audit'
      ? breadth.domains.map((domain) => ({
          domain,
          covered: new RegExp(`\\b${domain}\\b`).test(text),
        }))
      : []
  const uncoveredDomains = entries
    .filter(({ covered }) => !covered)
    .map(({ domain }) => domain)
  return {
    entries,
    uncoveredDomains,
    allCovered: !uncoveredDomains.length,
    evidence: 'heuristic' as const,
  }
}

export function evaluateSubsystemEnumeration({
  breadth,
  signals,
  topLevelDirs,
}: {
  breadth: BreadthClassification
  signals: PlanShardingSignals
  topLevelDirs: string[]
}) {
  const auditedDirs: string[] = []
  const outOfScopeDirs: string[] = []
  const unenumeratedDirs: string[] = []
  if (breadth.kind === 'broad-audit') {
    const { entries } = buildCoverageMatrix({ breadth, signals })
    const missing = new Set(
      entries
        .filter((row) => row.disposition === 'missing')
        .map(({ subsystemId }) => subsystemId),
    )
    const verified = new Set(
      entries
        .filter((row) => row.disposition === 'verified')
        .map(({ subsystemId }) => subsystemId),
    )
    const excluded = new Set(signals.coverage.exclusions.map(({ id }) => id))
    for (const disposition of signals.coverage.inventory
      ?.directoryDispositions ?? []) {
      if (
        disposition.status !== 'inventoried' &&
        disposition.status !== 'out-of-scope' &&
        !missing.has(disposition.id)
      )
        excluded.add(disposition.id)
    }
    for (const dir of topLevelDirs) {
      if (excluded.has(dir)) outOfScopeDirs.push(dir)
      else if (verified.has(dir) && !missing.has(dir)) auditedDirs.push(dir)
      else unenumeratedDirs.push(dir)
    }
  }
  return {
    topLevelDirs,
    auditedDirs,
    outOfScopeDirs,
    unenumeratedDirs,
    satisfies: !unenumeratedDirs.length,
  }
}

export type ShardingVerdict = 'pass' | 'fail' | 'skip'
export type CoverageEvidence =
  | 'verified'
  | 'heuristic'
  | 'missing'
  | 'incomplete'
  | 'read-only'
  | 'not-required'
export interface ShardingEvaluation {
  verdict: ShardingVerdict
  coverageEvidence: CoverageEvidence
  signals: PlanShardingSignals
  reasons: string[]
}

export function evaluateShardingVerdict(
  signals: PlanShardingSignals,
  topLevelDirs?: string[],
): ShardingEvaluation {
  const { breadth, coverage, lane, promptKind } = signals
  const result = (
    verdict: ShardingVerdict,
    coverageEvidence: CoverageEvidence,
    reasons: string[],
  ) => ({ verdict, coverageEvidence, reasons, signals })
  if (lane !== 'durable' && signals.auditWriteAttempted)
    return result('fail', 'read-only', [
      `${lane} audit attempted a durable audit action; no durable coverage credit.`,
    ])
  if (
    breadth.kind !== 'broad-audit' ||
    promptKind === 'implementation' ||
    promptKind === 'question'
  )
    return result('skip', 'not-required', [
      'No broad-audit durability gate for this scope. Use focused checks.',
    ])
  if (lane !== 'durable')
    return result('skip', 'read-only', [
      `${lane} audit has bounded, non-durable coverage; no synthesized report or complete source inspection is claimed.`,
    ])
  const minimum = evaluateMinimumShardRule({ signals, breadth })
  const matrix = buildCoverageMatrix({ signals, breadth })
  const unenumerated = topLevelDirs
    ? evaluateSubsystemEnumeration({ signals, breadth, topLevelDirs })
        .unenumeratedDirs
    : []
  if (
    minimum.satisfies &&
    matrix.allCovered &&
    coverage.inspectionComplete &&
    !unenumerated.length
  ) {
    return result('pass', 'verified', [
      minimum.reason,
      `${coverage.verifiedFeatures.length} verified feature inspection(s); this is source inspection, not release readiness.`,
    ])
  }
  const evidence =
    coverage.heuristicFeatures.length ||
    (!coverage.inventory && signals.hasUnverifiedSignals)
      ? 'heuristic'
      : coverage.inventory
        ? 'incomplete'
        : 'missing'
  return result('fail', evidence, [
    minimum.reason,
    ...(signals.singleCodesearchOnly
      ? ['Surface-level single read/search is not broad audit evidence.']
      : []),
    ...coverage.problems,
    ...(matrix.uncoveredSubsystems.length
      ? [`Missing coverage slots: ${matrix.uncoveredSubsystems.join(', ')}.`]
      : []),
    ...(matrix.uncoveredFiles.length
      ? [
          `Missing paired file evidence: ${matrix.uncoveredFiles.length} inventoried file(s).`,
        ]
      : []),
    ...(coverage.heuristicFeatures.length
      ? [`Heuristic features: ${coverage.heuristicFeatures.join(', ')}.`]
      : []),
    ...(unenumerated.length
      ? [`No verified scope disposition for: ${unenumerated.join(', ')}.`]
      : []),
  ])
}
