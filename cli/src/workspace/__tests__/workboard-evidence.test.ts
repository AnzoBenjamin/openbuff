import { expect, test } from 'bun:test'
import { inspectWorkboardItem } from '../workboard-evidence'
import { projectWorkboard } from '../workboard'
import type { WorkspaceAttentionSource } from '../../utils/workspace-attention'
import type { CoordinationTaskView } from '@codebuff/common/types/coordination-tasks'
import type { WorkspaceReviewNote } from '../workspace-review'
import type { LocalWorkspaceJobs, WorkspaceJobSummary } from '@openbuff/sdk'

const assignments = { canObserve: false, canLink: false, control: async () => { throw new Error('No host calls expected') } }
const note: WorkspaceReviewNote = { id: 'review-id', path: 'src/a.ts', revision: 'file-revision', startLine: 2, endLine: 3,
  createdAt: 1, message: 'Check this line', patch: '-old\n+new', resolved: false }
const fixture = { scope: 'tree', assignments, sessions: [] }
const ports = { assignments, assignmentScope: 'chat', viewedAssignments: new Set<string>() }

const completion: CoordinationTaskView = { id: 'done', lead: 'me', worker: 'other', createdAt: 1, updatedAt: 3, title: 'Review', status: 'completed' }
const offer: CoordinationTaskView = { ...completion, id: 'new', lead: 'other', worker: 'me', status: 'offered', createdAt: 5, updatedAt: 5 }
function inbox(shown: CoordinationTaskView[], fresh: CoordinationTaskView[]): WorkspaceAttentionSource {
  const snapshot = { id: 'me', role: 'lead' as const, label: 'Inbox', revision: 1, inbox: [], peers: [], tasks: shown }
  return { canLink: true, canObserve: true, snapshot, control: async request => {
    if (request.op !== 'snapshot') throw new Error('Unexpected detail request')
    return { status: 'ok', snapshot: { ...snapshot, revision: 2, tasks: fresh } }
  } }
}

test('Next refuses a displaced completion without marking a view, Enter still inspects the exact selection', async () => {
  for (const higher of [offer, { ...completion, id: 'failure', status: 'failed' as const }]) {
    const assignments = inbox([completion], [completion, higher])
    const item = projectWorkboard({ ...fixture, assignments })[0]!
    const viewedAssignments = new Set<string>()
    const source = { ...ports, assignments, viewedAssignments }
    expect(await inspectWorkboardItem(item, source, () => true, 'next')).toBeUndefined()
    expect(viewedAssignments.size).toBe(0)
    expect((await inspectWorkboardItem(item, source, () => true, 'selected'))?.text).toContain('Task: done')
    expect(viewedAssignments.size).toBe(1)
  }
})

test('fresh assignment waits preempt Next for failures and notes without replacing an explicit selection', async () => {
  const failure = { ...completion, status: 'failed' as const }
  for (const tasks of [[], [failure]]) {
    const assignments = inbox(tasks, [...tasks, offer])
    const item = projectWorkboard({ ...fixture, assignments, notes: [note] })[0]!
    const source = { ...ports, assignments, review: { list: async () => [note] } }
    expect(await inspectWorkboardItem(item, source, () => true, 'next')).toBeUndefined()
    expect(await inspectWorkboardItem(item, source, () => true, 'selected')).toBeDefined()
  }
})

test('private review attention rechecks the original note without resolving, even at a reused ID', async () => {
  const item = projectWorkboard({ ...fixture, notes: [note] })[0]!
  for (const invalid of [{ ...note, resolved: true }, { ...note, patch: '-other\n+different' }])
    expect(await inspectWorkboardItem(item, { ...ports, review: { list: async () => [invalid] } }, () => true)).toBeUndefined()
  expect(await inspectWorkboardItem(item, { ...ports, review: { list: async () => [note, note] } }, () => true)).toBeUndefined()
  const exact = await inspectWorkboardItem(item, { ...ports, review: { list: async () => [note] } }, () => true)
  expect(exact?.text).toContain('file-revision')
  expect(note.resolved).toBe(false)
})

test('Jobs lens reads only the current, exact process tail, never dispatches Stop or uses a replacement generation', async () => {
  const job: WorkspaceJobSummary = { label: 'build', jobId: 'job', runId: 'run-1', state: 'error', agentId: 'agent', canStop: false, createdAt: 1 }
  const item = projectWorkboard({ ...fixture, jobs: [job], jobsLive: true })[0]!
  let row = { ...job, runId: 'run-2' }, calls = 0
  const jobs: LocalWorkspaceJobs = { snapshot: () => ({ jobs: [row], omitted: 0 }), subscribe: () => () => {}, output: () => { calls++; return { text: 'exact log', truncated: false } },
    stop: () => { throw new Error('Workboard is read-only') } }
  expect(await inspectWorkboardItem(item, { ...ports, jobs }, () => true)).toBeUndefined()
  row = job
  expect(await inspectWorkboardItem(item, { ...ports, jobs }, () => false)).toBeUndefined()
  expect(calls).toBe(0)
  expect((await inspectWorkboardItem(item, { ...ports, jobs }, () => true))?.text).toBe('exact log')
  expect(calls).toBe(1)
})
