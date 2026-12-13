import { createTextDocument } from './output-document'

import type { CoordinationControlReply, CoordinationSnapshot } from '@codebuff/common/types/agent-coordination'
import type { CoordinationTaskView } from '@codebuff/common/types/coordination-tasks'
import type { OutputDocument } from './output-document'

type Observation = {
  snapshot?: CoordinationSnapshot
  canObserve: boolean
  canLink: boolean
  error?: string
}

// Deliberately no accept, archive, mark-read, claim, cancel, or send port.
export type WorkspaceAttentionSource = Observation & {
  control(request: { op: 'snapshot' } | { op: 'task'; command: { action: 'detail'; id: string } }): Promise<CoordinationControlReply>
}

export type WorkspaceAttentionItem = Readonly<{
  key: string
  kind: 'offer' | 'completion'
  task: Readonly<CoordinationTaskView>
}>

const taskKey = (scope: string, owner: string, task: CoordinationTaskView) => JSON.stringify([
  'coordination-task', scope, owner, task.id, task.lead, task.worker, task.createdAt, task.status, task.updatedAt,
])

/** The task ledger, not titles, activity text, or a last-seen session badge, owns these states. */
export function projectWorkspaceAttention(scope: string, source: Observation): WorkspaceAttentionItem[] {
  const { snapshot } = source
  if (!source.canObserve || source.error || !snapshot?.id || !snapshot.tasks) return []
  const items: WorkspaceAttentionItem[] = []
  const ids = new Set<string>(), ambiguous = new Set<string>()
  for (const task of snapshot.tasks) {
    if (ids.has(task.id)) ambiguous.add(task.id)
    ids.add(task.id)
    if (!task.id || !task.worker || !task.lead || task.worker === task.lead || !Number.isSafeInteger(task.createdAt) ||
        task.createdAt < 0 || !Number.isSafeInteger(task.updatedAt) || task.updatedAt < task.createdAt) continue
    const kind = task.status === 'offered' && task.worker === snapshot.id && source.canLink ? 'offer'
      : task.status === 'completed' && task.lead === snapshot.id ? 'completion' : undefined
    if (kind) items.push({ kind, key: taskKey(scope, snapshot.id, task), task })
  }
  const time = (item: WorkspaceAttentionItem) => item.kind === 'offer' ? item.task.createdAt : item.task.updatedAt
  return items.filter(item => !ambiguous.has(item.task.id)).sort((a, b) =>
    Number(a.kind === 'completion') - Number(b.kind === 'completion') || time(a) - time(b) || (a.key < b.key ? -1 : 1))
}

export function nextWorkspaceAttention(items: readonly WorkspaceAttentionItem[], viewed: ReadonlySet<string>) {
  return items.find(item => item.kind === 'offer' || !viewed.has(item.key))
}

// Keep real IDs intact. Quote unusual IDs rather than clipping or normalizing two IDs to the same label.
const printableId = (id: string) => /^[\w.:-]+$/.test(id) ? id : JSON.stringify(id).replace(/[\p{Cf}\u007f-\u009f\u2028\u2029]/gu, ch => `\\u{${ch.codePointAt(0)!.toString(16)}}`)

function capture(item: WorkspaceAttentionItem, prompt?: string) {
  const { task } = item
  const offer = item.kind === 'offer'
  return createTextDocument({
    id: item.key, title: offer ? 'Incoming assignment offer' : 'Completed assignment report',
    notice: 'Read-only assignment snapshot · Esc back to Workspace',
    provenance: { source: 'capture', identity: item.key, freshness: 'captured', exact: true },
    text: [task.title, `Task: ${printableId(task.id)}`, `Lead: ${printableId(task.lead)}`, `Worker: ${printableId(task.worker)}`,
      `Status at open: ${task.status}`, '',
      ...(offer ? ['Offer instructions:', prompt!, '', 'Looking does not accept or start this assignment.', 'To respond, open Sessions & inbox → Tasks.']
        : ['Worker report:', task.summary || 'No summary was reported.', '', 'Completed is a ledger outcome, not human acceptance or validation.', 'Viewed in this chat only. The result was not acknowledged.']),
    ].join('\n'),
  })
}

/** Recheck the displayed target, including its priority. Never substitute the new head of the list. */
export async function inspectWorkspaceAttention({ scope, source, item, viewed, isCurrent, open, pick = 'next', stillFirst }: {
  scope: string; source: WorkspaceAttentionSource; item: WorkspaceAttentionItem; viewed: Set<string>
  isCurrent(): boolean; open(document: OutputDocument): void; pick?: 'next' | 'selected'
  /** The Workboard also ranks failures and other sources against this fresh ledger. */
  stillFirst?(snapshot: CoordinationSnapshot): boolean
}): Promise<boolean> {
  const select = (items: readonly WorkspaceAttentionItem[]) => pick === 'next' ? nextWorkspaceAttention(items, viewed) : items.find(candidate => candidate.key === item.key)
  const original = source.snapshot
  if (!original || !isCurrent() || select(projectWorkspaceAttention(scope, source))?.key !== item.key) return false
  let prompt: string | undefined
  try {
    // Check ownership and priority before requesting any private offer instructions.
    const reply = await source.control({ op: 'snapshot' })
    if (!isCurrent() || reply.status !== 'ok' || reply.snapshot?.id !== original.id || reply.snapshot.revision < original.revision) return false
    const items = projectWorkspaceAttention(scope, { ...source, snapshot: reply.snapshot })
    const exact = select(items)
    if (exact?.key !== item.key || exact.task.title !== item.task.title || exact.task.summary !== item.task.summary) return false
    if (pick === 'next' && stillFirst && !stillFirst(reply.snapshot)) return false
    if (exact.kind === 'offer') {
      const detail = await source.control({ op: 'task', command: { action: 'detail', id: exact.task.id } })
      if (!isCurrent() || detail.status !== 'ok' || !detail.task || !detail.taskPrompt ||
          taskKey(scope, original.id, detail.task) !== exact.key || detail.task.title !== exact.task.title) return false
      prompt = detail.taskPrompt
    }
    open(capture(exact, prompt))
    if (exact.kind === 'completion') {
      // This is transient view history, not a host acknowledgement. The authenticated
      // snapshot contains the whole bounded task ledger for these participants.
      const retained = new Set(items.filter(item => item.kind === 'completion').map(item => item.key))
      for (const key of viewed) if (!retained.has(key)) viewed.delete(key)
      viewed.add(exact.key)
    }
    return true
  } catch { return false }
}
