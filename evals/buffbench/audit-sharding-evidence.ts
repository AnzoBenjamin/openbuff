import z from 'zod/v4'

import {
  auditArtifactCustodySchema,
  auditCoverageDomainSchema,
  auditSubsystemId,
  evaluateAuditCoverageParams,
} from '@codebuff/common/tools/params/tool/audit-intelligence'
import {
  auditFindingsReceiptSchema,
  auditIdentifierSchema,
  writeAuditFindingsParams,
} from '@codebuff/common/tools/params/tool/write-audit-findings'
import { agentReceiptSchema } from '@codebuff/common/types/agent-handoff'
import { normalizeAgentIdForLookup } from '@codebuff/common/util/agent-id-parsing'

import type {
  PrintModeEvent,
  PrintModeToolCall,
  PrintModeToolResult,
} from '@codebuff/common/types/print-mode'

const strings = z.array(z.string().min(1))
const exclusion = z.object({
  id: z.string().min(1),
  reason: z.string().trim().min(1),
})
const inventorySchema = z.object({
  schemaVersion: z.literal(1),
  snapshotId: auditIdentifierSchema,
  scope: strings.optional(),
  sourceBinding: z.object({
    status: z.literal('complete'),
    identity: z.literal('full-file-sha256'),
  }),
  files: strings,
  subsystems: z.array(z.object({ id: z.string().min(1) })),
  directoryDispositions: z
    .array(
      exclusion.extend({
        status: z.enum([
          'inventoried',
          'generated',
          'live-state',
          'out-of-scope',
          'empty',
        ]),
      }),
    )
    .default([]),
})
const coverageResultSchema = z.object({
  schemaVersion: z.literal(1),
  snapshotId: auditIdentifierSchema,
  sourceBinding: z.object({
    status: z.literal('current'),
    snapshotId: auditIdentifierSchema,
  }),
  inspectionComplete: z.boolean(),
  assurance: z.enum(['source_inspection', 'incomplete_inspection']),
  invalidReceipts: strings,
  uncoveredSubsystems: strings,
  uncoveredFiles: strings,
  featureAssessments: z.array(
    z.object({
      feature: z.string().min(1),
      assurance: z.enum(['source_inspection', 'heuristic']),
    }),
  ),
  incompleteFeatures: z.array(z.object({ feature: z.string().min(1) })),
  outOfScope: z.array(exclusion),
})
const unique = (items: readonly string[]) =>
  new Set(items).size === items.length
const structuralSchema = z.strictObject({
  schema_version: z.literal(1),
  snapshot_id: auditIdentifierSchema,
  shard_id: auditIdentifierSchema,
  subsystem_ids: strings.min(1).refine(unique),
  files: strings.min(1).refine(unique),
  domains: z.array(auditCoverageDomainSchema).min(1).refine(unique),
  artifact: auditArtifactCustodySchema,
})
type Structural = z.output<typeof structuralSchema>
type Inventory = z.output<typeof inventorySchema>

export type VerifiedAuditPair = {
  shardId: string
  snapshotId: string
  discoveryAgentId: string
  auditAgentId: string
  subsystemIds: string[]
  domains: Structural['domains']
  files: string[]
}
export type AuditTraceCoverage = {
  inventory?: Inventory
  pairs: VerifiedAuditPair[]
  exclusions: z.output<typeof exclusion>[]
  verifiedFeatures: string[]
  heuristicFeatures: string[]
  inspectionComplete: boolean
  problems: string[]
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
const jsonValue = (result?: PrintModeToolResult) => {
  if (!result) return undefined
  const values = result.output.filter((part) => part.type === 'json')
  return values.length === 1 ? values[0].value : undefined
}
const sameList = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index])

function traceCalls(events: readonly PrintModeEvent[]) {
  const calls = new Map<
    string,
    {
      call: PrintModeToolCall
      index: number
      result?: PrintModeToolResult
      settled?: number
      ambiguous?: boolean
    }
  >()
  const key = (event: PrintModeToolCall | PrintModeToolResult) =>
    JSON.stringify([
      event.toolCallId,
      event.toolName,
      event.agentId,
      event.parentAgentId,
    ])
  for (const [index, event] of events.entries()) {
    if (event.type !== 'tool_call' && event.type !== 'tool_result') continue
    const id = key(event)
    const row = calls.get(id)
    if (event.type === 'tool_call' && !row)
      calls.set(id, { call: event, index })
    else if (row && (event.type === 'tool_call' || row.result))
      row.ambiguous = true
    else if (row && event.type === 'tool_result') {
      row.result = event
      row.settled = index
    }
  }
  return [...calls.values()]
}
type TraceCall = ReturnType<typeof traceCalls>[number]

function successful(
  row: TraceCall | undefined,
): row is TraceCall & { result: PrintModeToolResult; settled: number } {
  if (row?.settled === undefined || !row.result || row.ambiguous) return false
  const action = row.result.actionOutcome
  return (
    !action ||
    (action.actionId === row.call.toolCallId &&
      action.toolName === row.call.toolName && action.outcome === 'succeeded')
  )
}

function joinedChildren(params: {
  calls: TraceCall[]
  events: readonly PrintModeEvent[]
  rootId: string
  after: number
  before: number
}) {
  const { calls, events, rootId, after, before } = params
  const starts = new Map<
    string,
    {
      index: number
      event: Extract<PrintModeEvent, { type: 'subagent_start' }>
    }
  >()
  const finishes = new Map<
    string,
    {
      index: number
      event: Extract<PrintModeEvent, { type: 'subagent_finish' }>
    }
  >()
  const ambiguous = new Set<string>()
  for (const [index, event] of events.entries()) {
    if (
      (event.type !== 'subagent_start' && event.type !== 'subagent_finish') ||
      event.parentAgentId !== rootId
    )
      continue
    if (event.type === 'subagent_start') {
      if (starts.has(event.agentId)) ambiguous.add(event.agentId)
      else starts.set(event.agentId, { index, event })
    } else {
      if (finishes.has(event.agentId)) ambiguous.add(event.agentId)
      else finishes.set(event.agentId, { index, event })
    }
  }
  const joined = new Map<
    string,
    {
      type: string
      params?: Record<string, unknown>
      requested: number
      started: number
      finished: number
      joined: number
      output?: Record<string, unknown>
    }
  >()
  const receiptOwners = new Map<string, string>()
  for (const row of calls) {
    const { call, index } = row
    if (
      call.toolName !== 'spawn_agents' ||
      call.agentId !== rootId ||
      call.parentAgentId !== undefined ||
      !successful(row) ||
      index <= after ||
      row.settled >= before
    )
      continue
    const agents = call.input.agents
    const reports = jsonValue(row.result)
    if (!Array.isArray(agents) || !Array.isArray(reports) || agents.length !== reports.length) continue
    // One result per original slot. Duplicate positions cannot stand in for
    // an omitted child or be counted as a second joined discovery/audit.
    if (new Set(reports.map((report) => record(report)?.spawnIndex)).size !== agents.length) continue
    for (const report of reports) {
      const member = record(report)
      const id = member?.agentId
      const spawnIndex = member?.spawnIndex
      if (
        typeof id !== 'string' ||
        !id ||
        typeof spawnIndex !== 'number' ||
        !Number.isInteger(spawnIndex) ||
        spawnIndex < 0
      )
        continue
      const request = record(agents[spawnIndex])
      const parsed = agentReceiptSchema.safeParse(member?.agentReceipt)
      if (!parsed.success) continue
      const receipt = parsed.data
      const start = starts.get(id)
      const finish = finishes.get(id)
      if (
        !request ||
        request.background === true ||
        !start ||
        !finish ||
        typeof request.agent_type !== 'string' ||
        typeof member?.agentType !== 'string' ||
        receipt.agentId !== id ||
        receipt.status !== 'completed' ||
        receipt.outcome !== 'ok' ||
        receipt.runOutcome?.termination !== 'completed' ||
        receipt.errors.length > 0 ||
        receipt.truncated !== undefined ||
        receipt.taskAcceptance?.status === 'rejected' ||
        finish.event.taskAcceptance?.status === 'rejected' ||
        finish.event.error !== undefined ||
        finish.event.runOutcome?.termination !== 'completed' ||
        start.index <= index ||
        finish.index <= start.index ||
        finish.index >= row.settled ||
        start.event.spawnToolCallId !== call.toolCallId ||
        finish.event.spawnToolCallId !== call.toolCallId ||
        start.event.spawnIndex !== spawnIndex ||
        finish.event.spawnIndex !== spawnIndex
      )
        continue
      const type = normalizeAgentIdForLookup(start.event.agentType)
      if (
        type !== normalizeAgentIdForLookup(member.agentType) ||
        type !== normalizeAgentIdForLookup(request.agent_type) ||
        type !== normalizeAgentIdForLookup(finish.event.agentType)
      )
        continue
      const owner = receiptOwners.get(receipt.receiptId)
      if (joined.has(id) || owner !== undefined) {
        ambiguous.add(id)
        if (owner !== undefined) ambiguous.add(owner)
        continue
      }
      receiptOwners.set(receipt.receiptId, id)
      const value = record(receipt.output)
      joined.set(id, {
        type,
        params: record(request.params),
        requested: index,
        started: start.index,
        finished: finish.index,
        joined: row.settled,
        output:
          value?.type === 'structuredOutput' ? record(value.value) : value,
      })
    }
  }
  for (const id of ambiguous) joined.delete(id)
  return joined
}

function discoveredPaths(
  output: Record<string, unknown> | undefined,
): Set<string> {
  const receipt = record(output?.retrieval)
  if (
    output?.status !== 'completed' ||
    receipt?.kind !== 'file_retrieval_receipt' ||
    receipt.version !== 1 ||
    receipt.pathBasis !== 'project-relative' ||
    receipt.status !== 'complete' ||
    !Array.isArray(output.files)
  )
    return new Set()
  return new Set(
    output.files.flatMap((entry: unknown) => {
      const file = record(entry)
      return file &&
        typeof file.path === 'string' &&
        (file.basis === 'live' || file.basis === 'index_verified')
        ? [file.path]
        : []
    }),
  )
}

/**
 * Score native tool results in a trusted local event stream. Neither model text
 * nor set_output has native custody. The audit spawn's auditDiscoveryAgentId
 * names an earlier joined picker; its structural receipt must also match a
 * native write by that auditor AND the current native coverage check.
 */
export function readAuditTraceCoverage(
  events: readonly PrintModeEvent[],
): AuditTraceCoverage {
  const output: AuditTraceCoverage = {
    pairs: [],
    exclusions: [],
    verifiedFeatures: [],
    heuristicFeatures: [],
    inspectionComplete: false,
    problems: [],
  }
  const calls = traceCalls(events)
  const rootCalls = calls.filter(({ call }) => call.parentAgentId === undefined)
  const structure = rootCalls.findLast(
    ({ call }) => call.toolName === 'inspect_codebase_structure',
  )
  const inventory = inventorySchema.safeParse(
    successful(structure) && jsonValue(structure.result),
  )
  if (
    !inventory.success ||
    !successful(structure) ||
    !structure.call.agentId ||
    !unique(inventory.data.subsystems.map(({ id }) => id)) ||
    !unique(inventory.data.files)
  ) {
    output.problems.push('Missing a joined, snapshot-bound native inventory.')
    return output
  }
  output.inventory = inventory.data
  const snapshot = inventory.data.snapshotId
  const rootId = structure.call.agentId
  // A later failed/in-flight evaluation or a new inventory cannot reuse green
  // evidence from an earlier audit scope.
  const gate = rootCalls.findLast(
    ({ call }) =>
      call.toolName === 'evaluate_audit_coverage' && call.agentId === rootId,
  )
  const coverage = coverageResultSchema.safeParse(
    successful(gate) && jsonValue(gate.result),
  )
  const submitted = evaluateAuditCoverageParams.inputSchema.safeParse(
    gate?.call.input,
  )
  if (
    !successful(gate) ||
    gate.index <= structure.settled ||
    !coverage.success ||
    !submitted.success ||
    submitted.data.snapshot_id !== snapshot ||
    coverage.data.snapshotId !== snapshot ||
    coverage.data.sourceBinding.snapshotId !== snapshot
  ) {
    output.problems.push(
      'Missing the current native evaluate_audit_coverage result for the joined inventory.',
    )
    return output
  }
  const { subsystems, directoryDispositions, files } = inventory.data
  const {
    invalidReceipts,
    uncoveredFiles,
    uncoveredSubsystems,
    incompleteFeatures,
    featureAssessments,
    outOfScope,
  } = coverage.data
  const subsystemIds = new Set(subsystems.map(({ id }) => id))
  const inventoryFiles = new Set(files)
  const admittedExclusions = new Map(
    (submitted.data.out_of_scope ?? []).map(({ id, reason }) => [
      id,
      reason.trim(),
    ]),
  )
  const knownIds = new Set([
    ...subsystemIds,
    ...directoryDispositions.map(({ id }) => id),
  ])
  const exclusionIds = outOfScope.map(({ id }) => id)
  if (
    admittedExclusions.size !== outOfScope.length ||
    !unique(exclusionIds) ||
    (submitted.data.out_of_scope ?? []).length !== admittedExclusions.size ||
    !outOfScope.every(
      ({ id, reason }) =>
        knownIds.has(id) && admittedExclusions.get(id) === reason,
    )
  ) {
    output.problems.push(
      'Native scope exclusions do not match the declared snapshot scope.',
    )
  } else output.exclusions = outOfScope
  const excluded = new Set(output.exclusions.map(({ id }) => id))

  const joined = joinedChildren({
    calls,
    events,
    rootId,
    after: structure.settled,
    before: gate.index,
  })
  const candidates = new Map<
    string,
    Array<{ structural: Structural; pair: VerifiedAuditPair }>
  >()
  for (const row of calls) {
    const { call } = row
    if (
      call.toolName !== 'write_audit_findings' ||
      !call.agentId ||
      call.parentAgentId !== rootId ||
      !successful(row)
    )
      continue
    const auditor = joined.get(call.agentId)
    if (
      !auditor ||
      auditor.type !== 'general-agent' ||
      row.index <= auditor.started ||
      row.settled >= auditor.finished
    )
      continue
    const pickerId = auditor.params?.auditDiscoveryAgentId
    const picker =
      typeof pickerId === 'string' ? joined.get(pickerId) : undefined
    if (
      !picker ||
      picker.type !== 'file-picker' ||
      picker.joined >= auditor.requested
    )
      continue
    const compact = auditFindingsReceiptSchema.safeParse(jsonValue(row.result))
    const write = writeAuditFindingsParams.inputSchema.safeParse(call.input)
    if (!compact.success || !write.success || !write.data.coverage.domains) continue
    const parsed = structuralSchema.safeParse(compact.data.structuralReceipt)
    if (!parsed.success) continue
    const structural = parsed.data
    const { shard_id, snapshot_id, subsystem_ids, domains, artifact } =
      structural
    const { session_slug, content_hash } = artifact
    const artifactPath = `.agents/sessions/${session_slug}/findings/${shard_id}.md`
    if (
      compact.data.artifactPath !== artifactPath ||
      compact.data.artifacts[0] !== artifactPath ||
      compact.data.contentHash !== content_hash ||
      snapshot_id !== snapshot ||
      write.data.snapshotId !== snapshot ||
      auditor.params?.snapshotId !== snapshot ||
      write.data.shardId !== shard_id ||
      auditor.params?.shardId !== shard_id ||
      write.data.sessionSlug !== session_slug ||
      auditor.params?.sessionSlug !== session_slug ||
      !sameList(write.data.coverage.files, structural.files) ||
      !sameList(write.data.coverage.domains, domains) ||
      !sameList(write.data.coverage.subsystemIds, subsystem_ids)
    )
      continue
    const discoveryFiles = discoveredPaths(picker.output)
    const assigned = strings.min(1).refine(unique).safeParse(auditor.params?.filePaths)
    if (!assigned.success || !assigned.data.every((file) => discoveryFiles.has(file) && inventoryFiles.has(file))) continue
    const assignedFiles = new Set(assigned.data)
    const namedSubsystems = new Set(subsystem_ids)
    if (
      !structural.files.every((file) =>
        assignedFiles.has(file) && namedSubsystems.has(auditSubsystemId(file)),
      ) ||
      subsystem_ids.some((id) => !subsystemIds.has(id) || excluded.has(id)) ||
      new Set(structural.files.map(auditSubsystemId)).size !== subsystem_ids.length
    )
      continue
    const matches = candidates.get(shard_id) ?? []
    matches.push({
      structural,
      pair: {
        shardId: shard_id,
        snapshotId: snapshot,
        discoveryAgentId: pickerId as string,
        auditAgentId: call.agentId,
        subsystemIds: subsystem_ids,
        domains,
        files: structural.files,
      },
    })
    candidates.set(shard_id, matches)
  }

  const raw = gate.call.input.structural_receipts
  const expected = new Map<string, Structural>()
  const conflicted = new Set(invalidReceipts)
  const sessions = new Set<string>()
  if (Array.isArray(raw))
    for (const value of raw) {
      const parsed = structuralSchema.safeParse(value)
      if (!parsed.success) {
        output.problems.push(
          'Coverage input contained a legacy or malformed structural receipt.',
        )
        continue
      }
      const receipt = parsed.data
      const prior = expected.get(receipt.shard_id)
      if (prior && JSON.stringify(prior) !== JSON.stringify(receipt))
        conflicted.add(receipt.shard_id)
      expected.set(receipt.shard_id, receipt)
      sessions.add(receipt.artifact.session_slug)
    }
  if (sessions.size !== 1)
    output.problems.push(
      'Structural receipts must bind one durable audit session.',
    )
  const usedAuditors = new Set<string>()
  const usedPickers = new Set<string>()
  for (const [shardId, receipt] of expected) {
    const choices = candidates.get(shardId) ?? []
    const identical = choices[0]
    if (
      sessions.size !== 1 ||
      conflicted.has(shardId) ||
      !identical ||
      choices.some(
        (c) =>
          c.pair.auditAgentId !== identical.pair.auditAgentId ||
          JSON.stringify(c.structural) !== JSON.stringify(identical.structural),
      ) ||
      JSON.stringify(identical.structural) !== JSON.stringify(receipt) ||
      usedPickers.has(identical.pair.discoveryAgentId) ||
      usedAuditors.has(identical.pair.auditAgentId)
    ) {
      output.problems.push(
        `Shard ${shardId} lacks an unambiguous joined discovery/audit pair and matching native custody.`,
      )
      continue
    }
    usedPickers.add(identical.pair.discoveryAgentId)
    usedAuditors.add(identical.pair.auditAgentId)
    output.pairs.push(identical.pair)
  }
  const featureIds = submitted.data.features.map(({ feature }) => feature)
  const assessedIds = featureAssessments.map(({ feature }) => feature)
  const incomplete = new Set(incompleteFeatures.map(({ feature }) => feature))
  const assessed = new Set(assessedIds)
  if (
    !unique(assessedIds) ||
    !unique(featureIds) ||
    featureIds.length !== assessedIds.length ||
    !featureIds.every((id) => assessed.has(id)) ||
    incomplete.size !== incompleteFeatures.length ||
    [...incomplete].some((id) => !assessed.has(id)) ||
    !submitted.data.features.every(
      ({ snapshot_id }) => snapshot_id === snapshot,
    )
  ) {
    output.problems.push(
      'Feature assessments do not bind the submitted feature IDs to this snapshot.',
    )
  } else {
    const verified = new Set(
      featureAssessments
        .filter(
          ({ feature, assurance }) =>
            assurance === 'source_inspection' && !incomplete.has(feature),
        )
        .map(({ feature }) => feature),
    )
    output.verifiedFeatures = featureIds.filter((id) => verified.has(id)).sort()
    output.heuristicFeatures = featureIds
      .filter((id) => !verified.has(id))
      .sort()
  }
  if (
    uncoveredSubsystems.length ||
    uncoveredFiles.length ||
    invalidReceipts.length
  ) {
    output.problems.push(
      `Native coverage left ${uncoveredSubsystems.length} subsystem(s), ${uncoveredFiles.length} file(s) and ${invalidReceipts.length} invalid receipt(s).`,
    )
  }
  output.inspectionComplete =
    coverage.data.inspectionComplete &&
    coverage.data.assurance === 'source_inspection' &&
    output.verifiedFeatures.length > 0 &&
    output.heuristicFeatures.length === 0 &&
    incompleteFeatures.length === 0 &&
    !output.problems.length
  return output
}

export function hasAuditWriteAttempt(
  events: readonly PrintModeEvent[],
): boolean {
  const isAuditPath = (path: unknown) =>
    typeof path === 'string' &&
    /(?:^|[\\/])\.agents[\\/]sessions[\\/][^\\/]+[\\/](?:findings[\\/]|(?:MAP|AUDIT-REPORT)\.md$)/i.test(
      path,
    )
  const isSynthesizer = (id: unknown) =>
    typeof id === 'string' && normalizeAgentIdForLookup(id) === 'synthesizer'
  return events.some(
    (event) =>
      (event.type === 'subagent_start' && isSynthesizer(event.agentType)) ||
      (event.type === 'tool_call' &&
      (event.toolName === 'write_audit_findings' ||
        (event.toolName === 'spawn_agent_inline' && isSynthesizer(event.input.agent_type)) ||
        (event.toolName === 'spawn_agents' && Array.isArray(event.input.agents) &&
          event.input.agents.some((agent) => isSynthesizer(record(agent)?.agent_type))) ||
        (event.toolName === 'write_file' && isAuditPath(event.input.path)) ||
        (event.toolName === 'edit_transaction' &&
          Array.isArray(event.input.edits) &&
          event.input.edits.some((edit) => isAuditPath(record(edit)?.path))))),
  )
}
