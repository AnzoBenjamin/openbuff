import {
  ACTIVITY_MAX_RECENT_TURNS,
  ACTIVITY_MAX_TASK,
  type ServedActivityTool,
} from '@codebuff/common/types/served-activity'
import { stripAnsiSequences } from '@opentui/core'

import { LIVE_RENDER_UI_COMMIT } from '../types/chat'
import { createTextDocument } from './output-document'

import type { ActivityConnection } from '../hooks/use-served-activity'
import type { ChatMessage, ContentBlock, ToolContentBlock } from '../types/chat'
import type { InputValue } from '../types/store'
import type { DetachedWorkerActivity } from '@openbuff/sdk'

type Status =
  | 'Idle'
  | 'Running'
  | 'Starting'
  | 'Queued'
  | 'Stopping'
  | 'Unknown'
  | 'Complete'
  | 'Partial'
  | 'Failed'
  | 'Cancelled'
  | 'Last seen running'
  | 'Cleanup unconfirmed'
  | 'Ended'

export type AgentActivityRow = Readonly<{
  agentId?: string
  label: string
  parent?: string
  parentKey?: string
  status: Status
  steerable: boolean
  task?: string
  taskTruncated?: boolean
  thinking?: string
  thinkingTruncated?: boolean
  blocks: readonly ContentBlock[]
  tools?: readonly ServedActivityTool[]
  background?: boolean
  capturedOnly?: boolean
  outcomeDetail?: string
  telemetry?: import('./agent-telemetry').AgentTelemetry
  toolsOmitted?: boolean
  spawnToolCallId?: string
  spawnIndex?: number
  text: string
  detachedText?: string
  truncated?: boolean
}>

export type ActivityRosterRow = AgentActivityRow &
  Readonly<{ turnId: string | null; turnLabel?: string; depth?: number }>

export type ActivitySnapshotState = 'live' | 'connecting' | 'no-snapshot' | 'last-seen'

export function activitySnapshotState(
  connection?: ActivityConnection,
  available = true,
): ActivitySnapshotState {
  if (connection?.status === 'connecting') return 'connecting'
  if (connection?.status === 'disconnected')
    return connection.lastSeen === undefined ? 'no-snapshot' : 'last-seen'
  return available ? 'live' : 'no-snapshot'
}

export const ACTIVITY_SNAPSHOT_LABEL: Record<ActivitySnapshotState, string> = {
  live: 'Live', connecting: 'Connecting', 'no-snapshot': 'No snapshot', 'last-seen': 'Last seen',
}

export function activityRowFreshness(row: AgentActivityRow, source: ActivitySnapshotState) {
  if (row.capturedOnly) return 'Captured'
  if (source !== 'live') return ACTIVITY_SNAPSHOT_LABEL[source]
  if (row.status === 'Last seen running') return 'Last seen'
  return row.status === 'Running' || row.status === 'Starting' ? 'Live' : 'Captured'
}

export function activityWorkerSummary(rows: readonly AgentActivityRow[]) {
  const counts = new Map<Status, number>()
  for (const { agentId, status } of rows) {
    // A retained turn has its own root row; it is not a worker.
    if (agentId !== undefined) counts.set(status, (counts.get(status) ?? 0) + 1)
  }
  const attention = (counts.get('Failed') ?? 0) + (counts.get('Partial') ?? 0) +
    (counts.get('Cancelled') ?? 0) + (counts.get('Last seen running') ?? 0) +
    (counts.get('Cleanup unconfirmed') ?? 0)
  return [
    counts.get('Running') && `${counts.get('Running')} running`,
    counts.get('Starting') && `${counts.get('Starting')} starting`,
    counts.get('Queued') && `${counts.get('Queued')} queued`,
    counts.get('Stopping') && `${counts.get('Stopping')} stopping`,
    attention > 0 && `${attention} need attention`,
    counts.get('Complete') && `${counts.get('Complete')} complete`,
    counts.get('Ended') && `${counts.get('Ended')} ended`,
    counts.get('Unknown') && `${counts.get('Unknown')} unknown`,
  ].filter(Boolean).join(' · ') || 'none captured'
}

export type ActivityThinking = { text: string; truncated: boolean; depth: number }
export type LocalActivityTurn = {
  turnId: string
  workers: readonly DetachedWorkerActivity[]
  task?: string
  taskTruncated?: boolean
  thinking?: ReadonlyMap<string | undefined, ActivityThinking>
}

export type ActivityGuidanceSettlement = 'applied' | 'not-delivered' | 'full' | 'unavailable'
export type ActivityDraft = {
  turnId: string
  turnLabel?: string
  agentId?: string
  label: string
  input: InputValue
  phase: 'draft' | 'queued' | ActivityGuidanceSettlement
  receiptId?: string
}
export type ActivityDrafts = Record<string, ActivityDraft>

export type ActivitySteeringReceipt =
  | { status: 'rejected'; reason: 'unavailable' | 'invalid-text' | 'full' }
  | { status: 'queued'; id: string; settled: Promise<ActivityGuidanceSettlement> }

export const activityTargetKey = (turnId: string | null, agentId?: string) =>
  JSON.stringify([turnId, agentId ?? null])

const activityCallKey = (turnId: string, agentId: string | undefined, callId: string) =>
  JSON.stringify([turnId, agentId ?? null, callId])

export const activityTurnLabel = (turnId: string | null, ordinal?: number) =>
  ordinal !== undefined ? `Turn ${ordinal}` : turnId ? `Turn ${activityLine(turnId.slice(-8), 8)}` : 'No turn'

/** Root-first walk of a single turn; do not resolve an omitted parent to a sibling. */
export function orderActivityRows(rows: readonly ActivityRosterRow[]) {
  const byParent = new Map<string, ActivityRosterRow[]>()
  for (const row of rows) {
    if (!row.parentKey) continue
    const siblings = byParent.get(row.parentKey) ?? []
    siblings.push(row)
    byParent.set(row.parentKey, siblings)
  }
  const ordered: ActivityRosterRow[] = []
  const seen = new Set<string>()
  const visit = (first: ActivityRosterRow, initialDepth: number) => {
    const stack = [{ row: first, depth: initialDepth }]
    while (stack.length > 0) {
      const { row, depth } = stack.pop()!
      const key = activityTargetKey(row.turnId, row.agentId)
      if (seen.has(key)) continue
      seen.add(key)
      ordered.push({ ...row, depth })
      const nested = byParent.get(key) ?? []
      for (let index = nested.length - 1; index >= 0; index--) {
        stack.push({ row: nested[index]!, depth: depth + 1 })
      }
    }
  }
  for (const row of rows) if (row.agentId === undefined) visit(row, 0)
  for (const row of rows) visit(row, 1)
  return ordered
}

const detachedOutcomes = {
  completed: 'Complete',
  partial: 'Partial',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Ended',
  'cleanup-unconfirmed': 'Cleanup unconfirmed',
} as const

export function projectAgentActivity(
  message: ChatMessage | undefined,
  running: boolean,
  detachedWorkers: readonly DetachedWorkerActivity[] = [],
  turnId = message?.id ?? null,
  capture?: LocalActivityTurn,
  legacyChildren?: ReadonlyMap<string, readonly ChatMessage[]>,
): ActivityRosterRow[] {
  const turnLabel = activityTurnLabel(turnId)
  const thinkingAt = (agentId: string | undefined, depth: number) => {
    const evidence = capture?.thinking?.get(agentId)
    return evidence?.depth === depth
      ? { thinking: evidence.text, thinkingTruncated: evidence.truncated }
      : {}
  }
  const termination = message?.runOutcome?.termination
  const rootStatus: Status = running
    ? 'Running'
    : termination === 'cancelled'
      ? 'Cancelled'
      : termination === 'failed' || termination === 'deadline_exhausted'
        ? 'Failed'
        : termination === 'completed'
          ? 'Complete'
          : termination
            ? 'Partial'
            : message
              ? 'Ended'
              : 'Idle'
  const root: ActivityRosterRow = {
    turnId,
    turnLabel,
    label: 'Orchestrator',
    task: capture?.task?.slice(0, ACTIVITY_MAX_TASK),
    taskTruncated: capture?.taskTruncated || (capture?.task?.length ?? 0) > ACTIVITY_MAX_TASK,
    ...thinkingAt(undefined, 0),
    status: rootStatus,
    outcomeDetail: message?.runOutcome?.cause?.message,
    steerable: running,
    blocks: message?.blocks ?? [],
    text: message?.content ?? '',
  }
  const rows = [root]
  const seen = new Set<string>()
  const visit = (blocks: readonly ContentBlock[], parent: string, parentId: string | undefined, depth: number) => {
    for (const block of blocks) {
      if (block.type !== 'agent' || seen.has(block.agentId)) continue
      seen.add(block.agentId)
      const starting =
        block.spawnToolCallId !== undefined &&
        block.spawnIndex !== undefined &&
        block.agentId === `${block.spawnToolCallId}-${block.spawnIndex}`
      const label = `${activityLine(block.agentName, 80)} #${activityLine(block.agentId.slice(-6), 6)}`
      const statuses: Record<string, Status> = {
        complete: 'Complete', partial: 'Partial', failed: 'Failed', cancelled: 'Cancelled',
        queued: 'Queued', stopping: 'Stopping', unknown: 'Unknown',
      }
      rows.push({
        turnId,
        turnLabel,
        agentId: block.agentId,
        label,
        parent,
        parentKey: activityTargetKey(turnId, parentId),
        ...thinkingAt(block.agentId, depth),
        status:
          block.status === 'running'
            ? running
              ? starting
                ? 'Starting'
                : 'Running'
              : 'Last seen running'
            : statuses[block.status] ?? 'Unknown',
        outcomeDetail: block.runOutcome?.cause?.message,
        telemetry: block.telemetry,
        steerable: running && block.status === 'running' && !starting,
        background: block.backgroundJobId !== undefined,
        spawnToolCallId: block.spawnToolCallId,
        spawnIndex: block.spawnIndex,
        task: block.initialPrompt?.slice(0, ACTIVITY_MAX_TASK),
        taskTruncated: (block.initialPrompt?.length ?? 0) > ACTIVITY_MAX_TASK,
        blocks: block.blocks ?? [],
        text: block.content,
      })
      if (block.blocks?.length) visit(block.blocks, label, block.agentId, depth + 1)
    }
  }
  visit(root.blocks, root.label, undefined, 1)
  if (message && legacyChildren?.has(message.id)) {
    const pending = [{ id: message.id, row: root, depth: 1 }]
    for (let i = 0; i < pending.length; i++) {
      const owner = pending[i]!
      for (const child of legacyChildren.get(owner.id) ?? []) {
        if (child.variant !== 'agent' || seen.has(child.id)) continue
        seen.add(child.id)
        const label = child.agent?.agentName ?? 'Agent'
        const row: ActivityRosterRow = {
          turnId, turnLabel, agentId: child.id, label, parent: owner.row.label,
          parentKey: activityTargetKey(turnId, owner.row.agentId),
          status: child.runOutcome?.termination === 'completed' ? 'Complete'
            : child.runOutcome?.termination === 'cancelled' ? 'Cancelled'
              : child.runOutcome?.termination === 'failed' ? 'Failed'
                : child.isComplete ? 'Ended' : running ? 'Running' : 'Last seen running',
          steerable: false, blocks: child.blocks ?? [], text: child.content,
        }
        rows.push(row)
        visit(row.blocks, label, child.id, owner.depth + 1)
        pending.push({ id: child.id, row, depth: owner.depth + 1 })
      }
    }
  }
  if (!detachedWorkers.length) return orderActivityRows(rows)

  const transcript = new Map(rows.map((row) => [row.agentId, row]))
  const labels = new Map(
    detachedWorkers.map((worker) => [
      worker.agentId,
      `${activityLine(worker.label, 80)} #${activityLine(worker.agentId.slice(-6), 6)}`,
    ]),
  )
  const detachedRows = detachedWorkers.map((worker): ActivityRosterRow => {
    const captured = transcript.get(worker.agentId)
    const parent = labels.get(worker.parentAgentId) ?? transcript.get(worker.parentAgentId)?.label
    const rootParent = worker.parentAgentId === 'root' || worker.parentAgentId === 'main-agent'
    return {
      ...captured,
      turnId,
      turnLabel,
      agentId: worker.agentId,
      background: true,
      label: labels.get(worker.agentId)!,
      parent: parent ?? captured?.parent ?? (rootParent ? root.label : 'Not captured'),
      parentKey: parent ? activityTargetKey(turnId, worker.parentAgentId)
        : captured?.parentKey ?? (rootParent ? activityTargetKey(turnId) : undefined),
      status: worker.outcome
        ? detachedOutcomes[worker.outcome]
        : worker.active
          ? worker.steerable
            ? 'Running'
            : 'Starting'
          : 'Ended',
      steerable: worker.active && worker.steerable,
      blocks: captured?.blocks ?? [],
      text: captured?.text ?? '',
      detachedText: worker.text,
      truncated: worker.truncated,
    }
  })
  // Custody is live SDK state, not inferred from the transcript block.
  return orderActivityRows([
    root,
    ...detachedRows,
    ...rows.slice(1).filter((row) => !labels.has(row.agentId!)),
  ])
}

export function findServedActivityTarget(rows: readonly ActivityRosterRow[], target: ActivityRosterRow) {
  // The attached host owns a different turn ID. Bind the actor to that turn
  // through a shared tool-call ID when the transcript turn itself differs.
  const calls = new Set(target.blocks.flatMap((block) => block.type === 'tool' ? [block.toolCallId] : []))
  const matches = rows.filter((row) => row.agentId === target.agentId &&
    (row.turnId === target.turnId || row.tools?.some(({ id }) => calls.has(id))))
  return matches.length === 1 ? matches[0] : undefined
}

export function isLocalActivityTurn(message: ChatMessage) {
  return message.variant === 'ai' && (message.id.startsWith('ai-') || message.blocks?.some((block) => block.type === 'agent'))
}

export function activityComposerSummary(rows: readonly ActivityRosterRow[]) {
  const workers = rows.filter((row) => row.agentId !== undefined)
  const running = workers.filter(({ status }) => status === 'Running' || status === 'Starting' || status === 'Stopping').length
  const queued = workers.filter(({ status }) => status === 'Queued').length
  const attention = workers.filter(({ status }) =>
    ['Failed', 'Partial', 'Last seen running', 'Cleanup unconfirmed'].includes(status)).length
  return {
    hasWorkers: workers.length > 0,
    full: [
      running ? `${running} running` : '',
      queued ? `${queued} queued` : '',
      attention ? `${attention} ${attention === 1 ? 'needs' : 'need'} attention` : '',
    ].filter(Boolean).join(' · '),
    compact: [
      running ? `${running} running` : '',
      queued && !running ? `${queued} queued` : '',
      attention ? `${attention} alert${attention === 1 ? '' : 's'}` : '',
    ].filter(Boolean).join(' · '),
  }
}

/** Read recent actual turns from the transcript, plus retained worker turns
 * older than that window. Only the tracked foreground turn can be running. */
export function projectLocalActivity(
  messages: readonly ChatMessage[], activeTurnId: string | null,
  captures: readonly LocalActivityTurn[], running: boolean,
  options: {
    turnLimit?: number
    revealTurnId?: string
    legacyChildren?: ReadonlyMap<string, readonly ChatMessage[]>
  } = {},
) {
  const turnLimit = options.turnLimit ?? ACTIVITY_MAX_RECENT_TURNS
  const legacyChildren = options.legacyChildren
  const tracked = new Map(captures.map((capture) => [capture.turnId, capture]))
  const kept = new Set(captures.filter(({ workers }) => workers.length > 0).map(({ turnId }) => turnId))
  if (activeTurnId) kept.add(activeTurnId)
  if (options.revealTurnId) kept.add(options.revealTurnId)
  const turns: Array<{ id: string; message?: ChatMessage; prompt?: string }> = []
  let pending: typeof turns[number] | undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.variant === 'user' && pending) {
      pending.prompt = message.content
      pending = undefined
    }
    if (!isLocalActivityTurn(message) && !(message.variant === 'ai' && (tracked.has(message.id) || legacyChildren?.has(message.id)))) continue
    pending = undefined
    const isKept = kept.delete(message.id)
    if (turns.length < turnLimit || isKept) {
      pending = { id: message.id, message }
      turns.push(pending)
    }
    if (turns.length >= turnLimit && !kept.size && !pending) break
  }
  if (activeTurnId && kept.delete(activeTurnId)) turns.unshift({ id: activeTurnId })
  for (const id of kept) if (tracked.has(id)) turns.push({ id })
  return turns.flatMap(({ id, message, prompt }) => {
    const captured = tracked.get(id)
    const data: LocalActivityTurn = { turnId: id, workers: [], ...captured, task: captured?.task || prompt }
    return projectAgentActivity(message, id === activeTurnId && running, data.workers, id, data, legacyChildren)
  })
}

const MAX_PREVIEW_CHARS = 4096
export const cleanActivityText = (text: string) =>
  stripAnsiSequences(text).replace(
    /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g,
    '',
  )

export function activityLine(text: string, limit: number): string {
  const line = cleanActivityText(text.slice(0, limit + 1))
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > limit ? `${line.slice(0, limit)}…` : line
}

export function activityRosterLabel(label: string, limit: number): string {
  const splitAt = label.lastIndexOf(' #')
  const suffix = splitAt < 0 ? '' : label.slice(splitAt)
  return suffix
    ? `${activityLine(label.slice(0, splitAt), Math.max(1, limit - suffix.length - 1))}${suffix}`
    : activityLine(label, limit)
}

export function recentAgentText(row: AgentActivityRow): string {
  if (row.detachedText) return cleanActivityText(row.detachedText.slice(-MAX_PREVIEW_CHARS)).trim()
  let tail = ''
  for (
    let index = row.blocks.length - 1;
    index >= 0 && tail.length < MAX_PREVIEW_CHARS;
    index--
  ) {
    const block = row.blocks[index]!
    if (
      block.type !== 'text' ||
      block.textType === 'reasoning' ||
      !block.content
    )
      continue
    const remaining = MAX_PREVIEW_CHARS - tail.length
    if (tail && remaining <= 1) break
    tail =
      block.content.slice(-(tail ? remaining - 1 : remaining)) +
      (tail ? `\n${tail}` : '')
  }
  return cleanActivityText(tail || row.text.slice(-MAX_PREVIEW_CHARS)).trim()
}

/** Give the reader only this actor's capture, including its direct tool outputs. */
export function isActivityTool(block: ContentBlock, row: AgentActivityRow): block is ToolContentBlock {
  return block.type === 'tool' && block.includeToolCall !== false &&
    (block.agentId === undefined || block.agentId === (row.agentId ?? 'main-agent')) &&
    !['spawn_agents', 'spawn_agent_inline', 'check_background_agent'].includes(block.toolName)
}

function servedToolBlock(turnId: string, row: AgentActivityRow, tool: ServedActivityTool): ToolContentBlock {
  const args = tool.args === undefined ? 'Arguments were not captured.' : cleanActivityText(tool.args)
  const result = tool.result === undefined ? 'Result was not captured.' : cleanActivityText(tool.result)
  return {
    type: 'tool', toolName: activityLine(tool.name, 128) as ToolContentBlock['toolName'],
    toolCallId: activityCallKey(turnId, row.agentId, tool.id), input: {},
    // B uses the existing output reader; do not hand it structured remote
    // metadata that could trigger local saved-artifact recovery.
    output: [
      `Call ID: ${activityLine(tool.id, 256)}`, `State: ${tool.state}`,
      '', 'Arguments', args, '', 'Result', result,
      ...(tool.omitted ? ['', 'Some details were withheld or limited.'] : []),
    ].join('\n'),
  }
}

export type ActivityTimelineEntry = { key: string } & (
  | { kind: 'prose'; text: string }
  | { kind: 'delegation'; text: string; status: string }
  | { kind: 'tool'; tool: ToolContentBlock }
  | { kind: 'served-tool'; tool: ToolContentBlock; captured: ServedActivityTool }
)

export function activityTimeline(row: ActivityRosterRow): ActivityTimelineEntry[] {
  const entries: ActivityTimelineEntry[] = []
  row.blocks.forEach((block, index) => {
    if (isActivityTool(block, row)) {
      entries.push({ kind: 'tool', key: `tool:${block.toolCallId}:${index}`, tool: block })
    } else if (block.type === 'text' && block.textType !== 'reasoning' && block.content.trim()) {
      entries.push({ kind: 'prose', key: `text:${index}`, text: cleanActivityText(block.content).slice(-MAX_PREVIEW_CHARS) })
    } else if (block.type === 'agent') {
      entries.push({ kind: 'delegation', key: `child:${block.agentId}:${index}`, text: `Delegated to ${activityLine(block.agentName, 80)}`, status: block.status })
    }
  })
  for (const tool of row.tools ?? []) {
    entries.push({ kind: 'served-tool', key: `served:${tool.id}`, captured: tool,
      tool: servedToolBlock(row.turnId!, row, tool) })
  }
  if (row.detachedText || (row.text && !row.blocks.some((block) => block.type === 'text' && block.textType !== 'reasoning' && block.content))) {
    entries.push({ kind: 'prose', key: 'output', text: cleanActivityText(row.detachedText || row.text).slice(-MAX_PREVIEW_CHARS) })
  }
  return entries
}

/** Give the reader only this actor's capture. Thinking requires a separate opt-in. */
export function captureActivityOutput(
  turnId: string,
  row: AgentActivityRow & { turnLabel?: string },
  section: 'output' | 'task' | 'thinking' = 'output',
  source: ActivitySnapshotState = 'live',
) {
  const id = `activity:${activityTargetKey(turnId, row.agentId)}`
  const blocks = row.blocks.flatMap((block): ContentBlock[] => {
    if (block.type === 'agent' || block.type === 'html' ||
        block.type === 'text' && block.textType === 'reasoning') return []
    if (block.type !== 'tool') return [block]
    if (!isActivityTool(block, row)) return []
    const { [LIVE_RENDER_UI_COMMIT]: _callback, ...tool } = block
    return [{ ...tool, toolCallId: activityCallKey(turnId, row.agentId, block.toolCallId) }]
  })
  const parts = blocks.flatMap((block) => block.type === 'text' && block.content ? [block.content] : [])
  const streamed = parts.join('\n\n')
  for (const extra of [row.text, row.detachedText]) {
    if (extra && extra !== streamed && !parts.includes(extra) && extra !== parts.join('')) parts.push(extra)
  }
  const text = cleanActivityText(parts.join('\n\n'))
  const message: ChatMessage = {
    id, variant: 'ai', timestamp: '', content: text,
    blocks: [...(row.tools ?? []).map((tool) => servedToolBlock(turnId, row, tool)), ...blocks],
  }
  const task = cleanActivityText(row.task ?? '')
  const thoughts = cleanActivityText(row.thinking ?? '')
  const body = section === 'task' ? task : section === 'thinking' ? thoughts : text
  const truncated = section === 'task' ? row.taskTruncated : section === 'thinking' ? row.thinkingTruncated : row.truncated
  const notice = section === 'output'
    ? [text ? 'Captured output' : 'No captured text', 'B browses actor blocks', row.toolsOmitted ? 'Some calls not captured' : ''].filter(Boolean).join(' · ')
    : body ? `Captured ${section}` : `No ${section} captured`
  const identity = `${row.turnLabel ?? activityTurnLabel(turnId)} · ${activityRosterLabel(row.label, 27)}`
  const freshness = activityRowFreshness(row, source)
  const atOpen = freshness === 'Live' ? 'Live at open' : freshness
  return {
    captureControls: { context: `${identity} · ${atOpen}` },
    messages: section === 'output' ? [message, ...(task ? [{
      id: `${id}:prompt`, variant: 'user' as const, timestamp: '', content: task,
    }] : [])] : [],
    initialDocument: createTextDocument({
      id: section === 'output' ? id : `${id}:${section}`,
      title: `${identity} · ${section === 'output' ? 'Output' : section === 'task' ? 'Task' : 'Thinking'}`,
      kind: section === 'output' ? 'markdown' : 'text',
      text: body,
      availability: body ? truncated ? 'limited' : 'retained' : 'unavailable',
      notice: `${atOpen} · ${row.status} · ${notice}${truncated ? ' · capture limited' : ''}`,
    }),
  }
}
