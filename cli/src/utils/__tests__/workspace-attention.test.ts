import { expect, test } from 'bun:test'

import { inspectWorkspaceAttention, nextWorkspaceAttention, projectWorkspaceAttention, type WorkspaceAttentionSource } from '../workspace-attention'

import type { CoordinationSnapshot } from '@codebuff/common/types/agent-coordination'
import type { CoordinationTaskView } from '@codebuff/common/types/coordination-tasks'
import type { OutputDocument } from '../output-document'

const scope = 'worktree-one/chat-one'
const offer: CoordinationTaskView = { id: 'a', lead: 'sender', worker: 'mine', status: 'offered', createdAt: 20, updatedAt: 20, title: 'Same label' }
const result: CoordinationTaskView = { ...offer, id: 'b', lead: 'mine', worker: 'sender', status: 'completed', createdAt: 1, updatedAt: 5, summary: 'Needs approval! (worker text only)' }
const snapshot = (...tasks: CoordinationTaskView[]): CoordinationSnapshot => ({ id: 'mine', label: 'Inbox', role: 'lead', revision: 1, inbox: [], peers: [], tasks })
const source = (...tasks: CoordinationTaskView[]) => ({ snapshot: snapshot(...tasks), canObserve: true, canLink: true })

test('assignment decisions sort before earlier completions, oldest first, with a stable ID tie-break', () => {
  const oldest = { ...offer, id: 'z', createdAt: 10, updatedAt: 10 }
  const tied = { ...oldest, id: 'c' }
  for (const tasks of [[offer, result, oldest, tied], [tied, oldest, result, offer]]) {
    const items = projectWorkspaceAttention(scope, source(...tasks))
    expect(items.map(({ kind, task }) => [kind, task.id])).toEqual([['offer', 'c'], ['offer', 'z'], ['offer', 'a'], ['completion', 'b']])
    expect(nextWorkspaceAttention(items, new Set(items.map(({ key }) => key)))?.task.id).toBe('c') // Looking cannot settle an offer.
  }
})

test('only live participant records count: observer-only offers, stale reports, status prose and ambiguous IDs are not actionable', () => {
  const live = source(offer, result, { ...offer, id: 'own-offer', worker: 'sender', lead: 'mine' }, { ...result, id: 'other', lead: 'other' },
    { ...offer, id: 'not-waiting', status: 'accepted' }, { ...result, id: 'unknown', status: 'interrupted', summary: 'Completed and approved' })
  expect(projectWorkspaceAttention(scope, live).map(item => item.task.id)).toEqual(['a', 'b'])
  expect(projectWorkspaceAttention(scope, { ...live, canLink: false }).map(item => item.task.id)).toEqual(['b'])
  for (const flags of [{ canObserve: false }, { error: 'Last seen' }, { snapshot: undefined }])
    expect(projectWorkspaceAttention(scope, { ...live, ...flags })).toEqual([])
  expect(projectWorkspaceAttention(scope, source(offer, { ...offer, lead: 'replacement', status: 'accepted' }))).toEqual([])
})

test('view keys bind the worktree/chat, inbox, task, participant pair, creation and terminal observation', () => {
  const key = projectWorkspaceAttention(scope, source(result))[0]!.key
  const variants = [
    projectWorkspaceAttention('other worktree/chat', source(result)),
    projectWorkspaceAttention(scope, { ...source(), snapshot: { ...snapshot({ ...result, lead: 'other' }), id: 'other' } }),
    ...[{ id: 'other' }, { worker: 'another' }, { createdAt: 2 }, { updatedAt: 6 }]
      .map(change => projectWorkspaceAttention(scope, source({ ...result, ...change }))),
  ]
  for (const items of variants) {
    expect(items).toHaveLength(1)
    expect(nextWorkspaceAttention(items, new Set([key]))?.key).not.toBe(key)
  }
  expect(nextWorkspaceAttention(projectWorkspaceAttention(scope, source(result)), new Set([key]))).toBeUndefined()
})

test('opening needs a fresh exact record; a reused ID, changed priority, or lost owner never opens a neighbor or records a view', async () => {
  for (const [shown, fresh] of [
    [source(result), source({ ...result, worker: 'replacement' })],
    [source(result), source({ ...result, createdAt: 4 })],
    [source(result), source({ ...result, id: 'new' })],
    [source(result), source(offer, result)],
    [source(offer), source({ ...offer, status: 'accepted' })],
    [source(offer), { ...source(offer), snapshot: { ...snapshot(offer), id: 'wrong-inbox' } }],
  ] as const) {
    const item = projectWorkspaceAttention(scope, shown)[0]!
    const requests: string[] = [], opened: OutputDocument[] = [], viewed = new Set<string>()
    const control: WorkspaceAttentionSource['control'] = async req => {
      requests.push(req.op === 'snapshot' ? req.op : req.command.action)
      return req.op === 'snapshot' ? { status: 'ok', snapshot: fresh.snapshot } : { status: 'ok', task: offer, taskPrompt: 'Exact instructions' }
    }
    expect(await inspectWorkspaceAttention({ scope, source: { ...shown, control }, item, viewed, isCurrent: () => true, open: doc => opened.push(doc) })).toBe(false)
    expect(opened).toHaveLength(0)
    expect(viewed.size).toBe(0)
    expect(requests).toEqual(['snapshot']) // Don't fetch private details for a substituted item.
  }
})

test('an offer detail from a different worker generation cannot supply instructions for the selected task', async () => {
  const observed = source(offer), item = projectWorkspaceAttention(scope, observed)[0]!
  const opened: OutputDocument[] = [], viewed = new Set<string>()
  const control: WorkspaceAttentionSource['control'] = async req => req.op === 'snapshot' ? { status: 'ok', snapshot: observed.snapshot }
    : { status: 'ok', task: { ...offer, worker: 'replacement' }, taskPrompt: 'Not mine' }
  expect(await inspectWorkspaceAttention({ scope, source: { ...observed, control }, item, viewed, isCurrent: () => true, open: doc => opened.push(doc) })).toBe(false)
  expect(opened).toEqual([])
  expect(viewed.size).toBe(0)
})

test('losing the input owner while an exact read is pending never opens or marks the result', async () => {
  const observed = source(result), item = projectWorkspaceAttention(scope, observed)[0]!
  const read = Promise.withResolvers<Awaited<ReturnType<WorkspaceAttentionSource['control']>>>()
  const opened: OutputDocument[] = [], viewed = new Set<string>()
  let active = true
  const pending = inspectWorkspaceAttention({ scope, source: { ...observed, control: () => read.promise }, item, viewed,
    isCurrent: () => active, open: doc => opened.push(doc) })
  active = false
  read.resolve({ status: 'ok', snapshot: observed.snapshot })
  expect(await pending).toBe(false)
  expect(opened).toEqual([])
  expect(viewed.size).toBe(0)
})

test('a confirmed inspection opens exact IDs and bounded evidence, without accepting an offer, acknowledging or replaying a result', async () => {
  const requests: string[] = [], opened: OutputDocument[] = [], viewed = new Set<string>()
  let tasks = [offer, result]
  const control: WorkspaceAttentionSource['control'] = async req => {
    requests.push(req.op === 'snapshot' ? req.op : `${req.command.action}:${req.command.id}`)
    return req.op === 'snapshot' ? { status: 'ok', snapshot: snapshot(...tasks) } : { status: 'ok', task: offer, taskPrompt: 'Full instructions beyond the label' }
  }
  const inspect = async () => {
    const current = { ...source(...tasks), control }, item = nextWorkspaceAttention(projectWorkspaceAttention(scope, current), viewed)
    return item && inspectWorkspaceAttention({ scope, source: current, item, viewed, isCurrent: () => true, open: doc => opened.push(doc) })
  }
  expect(await inspect()).toBe(true)
  expect(opened[0]?.text).toContain('Full instructions beyond the label')
  expect(opened[0]?.text).toContain('Task: a')
  expect(opened[0]?.text).toContain('Lead: sender')
  expect(opened[0]?.text).toContain('Worker: mine')
  expect(viewed.size).toBe(0)
  expect(offer.status).toBe('offered')
  tasks = [result]
  expect(await inspect()).toBe(true)
  expect(opened[1]?.text).toContain('Task: b')
  expect(opened[1]?.text).toContain(result.summary!)
  expect(opened[1]?.text).toContain('not human acceptance')
  expect(await inspect()).toBeUndefined()
  expect(viewed.size).toBe(1)
  expect(requests).toEqual(['snapshot', 'detail:a', 'snapshot'])
})
