import { expect, test } from 'bun:test'
import { nextWorkboardItem, projectWorkboard, sameWorkboardItem, selectWorkboardItems } from '../workboard'
import type { WorkspaceAttentionSource } from '../../utils/workspace-attention'
import type { WorkspaceJobSummary } from '@openbuff/sdk'
import type { CoordinationTaskView } from '@codebuff/common/types/coordination-tasks'

const earliest: CoordinationTaskView = { id: 'aa', lead: 'lead', worker: 'self', status: 'offered', createdAt: 2, updatedAt: 2, title: 'Same task' }
const offer = { ...earliest, id: 'bb', createdAt: 8, updatedAt: 8 }
const completion: CoordinationTaskView = { ...earliest, id: 'cc', lead: 'self', worker: 'peer', status: 'completed', createdAt: 1, updatedAt: 5 }
const snapshot = (tasks: CoordinationTaskView[] = [offer, completion, earliest]): WorkspaceAttentionSource => ({ canObserve: true, canLink: true,
  snapshot: { id: 'self', label: 'Inbox', role: 'lead', revision: 7, inbox: [], peers: [], tasks },
  control: async () => { throw new Error('A projection must not contact a host') },
})
const failed: WorkspaceJobSummary = { jobId: 'build', label: 'Same task', state: 'error', runId: 'run-1', agentId: 'agent', createdAt: 1, completedAt: 6, canStop: false }
const board = ({ scope = 'a', assignments = snapshot(), jobsLive = true, viewed = new Set<string>() } = {}) => projectWorkboard({ scope, sessions: [], assignments, jobs: [failed], jobsLive, viewed })

test('waiting offers precede exact failures and completions; oldest eligible waits win, never display titles', () => {
  const rows = board()
  expect(rows.map(row => row.target.kind === 'assignment' ? row.target.task.id : row.target.kind)).toEqual(['aa', 'bb', 'job', 'cc'])
  expect(nextWorkboardItem(rows)).toBe(rows[0])
  expect(nextWorkboardItem(board({ viewed: new Set([rows[0]!.stamp]) }))).toMatchObject({ key: rows[0]!.key }) // An offer is not settled by viewing.
  const sorted = board({ assignments: snapshot([earliest, completion, offer]) })
  expect(sorted.map(row => row.key)).toEqual(rows.map(row => row.key))
})

test('last-seen and ambiguous observations cannot dispatch attention; exact failures can be inspected once per generation', () => {
  const all = board({ jobsLive: false, assignments: { ...snapshot(), error: 'offline' } })
  expect(all).toHaveLength(1)
  expect(all[0]).toMatchObject({ freshness: 'last-seen' })
  expect(nextWorkboardItem(all)).toBeUndefined()
  const active = board({ assignments: snapshot([earliest, { ...earliest, worker: 'other' }]) })
  expect(active).toHaveLength(1)
  expect(nextWorkboardItem(board({ assignments: snapshot([]), viewed: new Set([active[0]!.stamp]) }))).toBeUndefined()
})

test('each blocked or failed turn is inspectable once while the session pin stays put', () => {
  for (const status of ['Blocked', 'Failed'] as const) {
    const sessions = [{ kind: 'current' as const, key: 'session:chat', id: 'chat', title: 'Same chat', status, available: true }]
    const turn = (currentTurnId: string, viewed?: ReadonlySet<string>) => projectWorkboard({
      scope: 'tree', assignments: snapshot([]), sessions, currentTurnId, viewed,
    })
    const first = turn('turn-a')[0]!
    const viewed = new Set([first.stamp])
    expect(nextWorkboardItem(turn('turn-a', viewed))).toBeUndefined()
    const second = turn('turn-b', viewed)
    expect(nextWorkboardItem(second)?.key).toBe(first.key)
    expect(sameWorkboardItem(first, second[0])).toBe(false)
    expect(selectWorkboardItems(second, 'pinned', '', [first.key])).toEqual(second)
  }
})

test('selection identity survives status changes, but inspection requires the exact version and scope', () => {
  const first = board({ assignments: snapshot([earliest]) })[0]!
  const next = board({ assignments: snapshot([{ ...earliest, status: 'running', updatedAt: 9 }]) }).find(row => row.key === first.key)
  expect(next).toBeDefined()
  expect(sameWorkboardItem(first, next)).toBe(false)
  expect(sameWorkboardItem(first, board({ scope: 'other', assignments: snapshot([earliest]) })[0])).toBe(false)
  const filtered = selectWorkboardItems(board(), 'pinned', 'same', [first.key])
  expect(filtered.map(row => row.key)).toEqual([first.key])
})
