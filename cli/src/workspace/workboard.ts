import { cleanActivityText } from '../utils/agent-activity'
import { projectWorkspaceAttention, type WorkspaceAttentionSource } from '../utils/workspace-attention'
import type { WorkspaceSessionRow } from '../utils/workspace-navigation'
import type { WorkspaceReviewNote } from './workspace-review'
import type { CoordinationTaskView } from '@codebuff/common/types/coordination-tasks'
import type { WorkspaceJobSummary } from '@openbuff/sdk'

export type WorkboardTarget =
  | { kind: 'session'; session: WorkspaceSessionRow }
  | { kind: 'assignment'; task: CoordinationTaskView; inbox: string }
  | { kind: 'note'; note: WorkspaceReviewNote }
  | { kind: 'job'; job: WorkspaceJobSummary }

export type WorkboardLane = 'attention' | 'running' | 'recent'
export type WorkboardFilter = 'all' | WorkboardLane | 'pinned'
export type WorkboardItem = Readonly<{
  key: string
  /** The exact observation, independent of the stable row and its pin. */
  stamp: string
  scope: string
  target: WorkboardTarget
  source: 'Chat' | 'Linked' | 'Worker' | 'Assignment' | 'Review note' | 'Job'
  lane: WorkboardLane
  title: string
  status: string
  detail?: string
  freshness: 'live' | 'last-seen' | 'retained' | 'unavailable'
  priority?: 0 | 1 | 2
  at?: number
  inspected?: boolean
}>

type WorkboardInputs = {
  scope: string
  sessions: readonly WorkspaceSessionRow[]
  assignments: Pick<WorkspaceAttentionSource, 'snapshot' | 'canObserve' | 'canLink' | 'error'>
  jobs?: readonly WorkspaceJobSummary[]
  jobsLive?: boolean
  notes?: readonly WorkspaceReviewNote[]
  sessionTimes?: ReadonlyMap<string, number>
  currentTurnId?: string
  assignmentScope?: string
  viewedAssignments?: ReadonlySet<string>
  viewed?: ReadonlySet<string>
}

const line = (value: string) => cleanActivityText(value.slice(0, 512)).replace(/[\p{Cf}\s]+/gu, ' ').trim()
const time = (value: number | undefined) => Number.isSafeInteger(value) && value! >= 0 ? value : undefined
const compare = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1
const laneRank = { attention: 0, running: 1, recent: 2 } as const
const taskLabel = (status: CoordinationTaskView['status']) => status.charAt(0).toUpperCase() + status.slice(1)
const attentionSession = new Set(['Blocked', 'Interrupted', 'Failed', 'Partial', 'Cleanup unconfirmed'])
const activeSession = new Set(['Active', 'Admitted', 'Reserved', 'Stopping'])
const failedJob = new Set(['error', 'lost'])

function rank(a: WorkboardItem, b: WorkboardItem) {
  return laneRank[a.lane] - laneRank[b.lane] || (a.priority ?? 3) - (b.priority ?? 3) ||
    (a.lane === 'recent' ? (b.at ?? 0) - (a.at ?? 0) : (a.at ?? Infinity) < (b.at ?? Infinity) ? -1 : (a.at ?? Infinity) > (b.at ?? Infinity) ? 1 : 0) ||
    compare(a.key, b.key)
}

/** Pure, bounded projection. Neither moving a row nor refreshing it grants an action. */
export function projectWorkboard(input: WorkboardInputs): WorkboardItem[] {
  const { scope, sessions, assignments, jobs, jobsLive, notes, sessionTimes, viewed } = input
  const entries: WorkboardItem[] = []
  const put = (identity: readonly unknown[], version: readonly unknown[], row: Omit<WorkboardItem, 'scope' | 'key' | 'stamp' | 'inspected'>, viewedElsewhere = false) => {
    const key = JSON.stringify([scope, ...identity]), stamp = JSON.stringify([key, version])
    const inspected = row.priority !== 0 && (viewedElsewhere || viewed?.has(stamp) === true)
    entries.push({ ...row, scope, key, stamp, title: line(row.title) || row.source, detail: row.detail && line(row.detail), inspected })
  }
  for (const session of sessions.slice(0, 112)) {
    const freshness = session.lastSeen ? 'last-seen' : !session.available ? 'unavailable' : session.kind === 'saved' ? 'retained' : 'live'
    const priority = freshness === 'live' && session.status === 'Waiting for input' ? 0
      : freshness !== 'unavailable' && session.kind !== 'saved' && attentionSession.has(session.status) &&
        (freshness !== 'last-seen' || session.status === 'Cleanup unconfirmed') ? 1 : undefined
    const turn = session.kind === 'current' ? input.currentTurnId : undefined
    put(['session', session.key], [session.status, session.available, freshness, session.runId, turn], {
      target: { kind: 'session', session }, source: session.kind === 'managed' ? 'Worker' : session.kind === 'linked' ? 'Linked' : 'Chat',
      lane: priority !== undefined ? 'attention' : freshness === 'live' && activeSession.has(session.status) ? 'running' : 'recent',
      title: session.title, status: session.status, detail: session.detail, freshness, priority, at: time(sessionTimes?.get(session.key)),
    })
  }
  const inbox = assignments.snapshot
  const attention = new Map(projectWorkspaceAttention(input.assignmentScope ?? scope, assignments).map(entry => [entry.task.id, entry]))
  const ids = new Map<string, number>()
  for (const task of inbox?.tasks?.slice(0, 128) ?? []) ids.set(task.id, (ids.get(task.id) ?? 0) + 1)
  if (assignments.canObserve && inbox && !assignments.error) for (const task of inbox.tasks?.slice(0, 128) ?? []) {
    if (ids.get(task.id) !== 1 || (task.lead !== inbox.id && task.worker !== inbox.id)) continue
    const entry = attention.get(task.id)
    const priority = entry?.kind === 'offer' ? 0 : ['failed', 'interrupted'].includes(task.status) ? 1 : entry?.kind === 'completion' ? 2 : undefined
    put(['assignment', inbox.id, task.id, task.createdAt, task.lead, task.worker], [task.status, task.updatedAt, task.title, task.summary ?? null], {
      target: { kind: 'assignment', inbox: inbox.id, task }, source: 'Assignment', title: task.title, status: taskLabel(task.status), detail: task.summary,
      lane: priority !== undefined ? 'attention' : ['offered', 'accepted', 'running', 'cancelling'].includes(task.status) ? 'running' : 'recent',
      freshness: 'live', priority, at: time(task.status === 'offered' || task.status === 'running' || task.status === 'accepted' ? task.createdAt : task.updatedAt),
    }, entry?.kind === 'completion' && input.viewedAssignments?.has(entry.key))
  }
  for (const job of jobs?.slice(0, 128) ?? []) {
    const priority = jobsLive && (failedJob.has(job.state) || job.cleanup === 'unconfirmed') ? 1 : undefined
    put(['job', job.jobId, job.runId, job.createdAt], [job.state, job.completedAt, job.exitCode, job.cleanup, !!jobsLive], {
      target: { kind: 'job', job }, source: 'Job', title: job.label, freshness: jobsLive ? 'live' : 'last-seen',
      status: job.cleanup === 'unconfirmed' ? 'Cleanup unconfirmed' : job.state === 'error' ? 'Failed' : job.state,
      lane: priority !== undefined ? 'attention' : jobsLive && ['queued', 'running', 'stopping'].includes(job.state) ? 'running' : 'recent',
      priority, at: time(job.completedAt ?? job.createdAt),
    })
  }
  for (const note of notes?.slice(0, 128) ?? []) {
    if (note.resolved) continue
    put(['note', note.id, note.createdAt], [note.revision, note.message, note.replies?.length ?? 0], {
      target: { kind: 'note', note }, source: 'Review note', title: note.path, detail: note.message,
      freshness: 'retained', lane: 'attention', priority: 2, status: 'Unresolved', at: time(note.createdAt),
    })
  }
  // Ambiguous supplied identities do not silently open one of two targets.
  const counts = new Map<string, number>()
  const assignmentIds = new Map<string, number>()
  for (const row of entries) {
    counts.set(row.key, (counts.get(row.key) ?? 0) + 1)
    if (row.target.kind === 'assignment') assignmentIds.set(row.target.task.id, (assignmentIds.get(row.target.task.id) ?? 0) + 1)
  }
  return entries.filter(row => counts.get(row.key) === 1 && (row.target.kind !== 'assignment' || assignmentIds.get(row.target.task.id) === 1)).sort(rank)
}

export const mergeWorkboardScopes = (...sections: ReadonlyArray<readonly WorkboardItem[]>) => sections.flat().sort(rank)

export const nextWorkboardItem = (items: readonly WorkboardItem[]) =>
  items.find(row => row.priority !== undefined && !row.inspected)

export const sameWorkboardItem = (expected: WorkboardItem, observed: WorkboardItem | undefined) => observed?.stamp === expected.stamp

export function selectWorkboardItems(items: readonly WorkboardItem[], filter: WorkboardFilter, query: string, pins: readonly string[]) {
  const terms = query.slice(0, 160).toLocaleLowerCase().trim().split(/\s+/).filter(Boolean)
  const order = new Map(pins.map((key, index) => [key, index]))
  const filtered = items.filter(row => (filter === 'all' || (filter === 'pinned' ? order.has(row.key) : row.lane === filter)) &&
    terms.every(term => `${row.title} ${row.status} ${row.source}`.toLocaleLowerCase().includes(term)))
  return filter === 'pinned' ? filtered.sort((a, b) => order.get(a.key)! - order.get(b.key)!) : filtered
}
