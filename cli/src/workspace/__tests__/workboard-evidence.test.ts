import { expect, test } from 'bun:test'
import { inspectWorkboardItem } from '../workboard-evidence'
import { projectWorkboard } from '../workboard'
import type { WorkspaceReviewNote } from '../workspace-review'
import type { LocalWorkspaceJobs, WorkspaceJobSummary } from '@openbuff/sdk'

const assignments = { canObserve: false, canLink: false, control: async () => { throw new Error('No host calls expected') } }
const note: WorkspaceReviewNote = { id: 'review-id', path: 'src/a.ts', revision: 'file-revision', startLine: 2, endLine: 3,
  createdAt: 1, message: 'Check this line', patch: '-old\n+new', resolved: false }
const fixture = { scope: 'tree', assignments, sessions: [] }
const ports = { assignments, assignmentScope: 'chat', viewedAssignments: new Set<string>() }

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
