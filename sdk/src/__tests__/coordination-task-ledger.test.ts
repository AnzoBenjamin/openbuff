import { expect, test } from 'bun:test'

import { MAX_COORDINATION_TEXT } from '@codebuff/common/types/agent-coordination'
import {
  MAX_COORDINATION_TASKS,
  coordinationTaskCommandSchema,
  coordinationTaskReplySchema,
  coordinationTaskRunSchema,
  type CoordinationTaskCommand,
} from '@codebuff/common/types/coordination-tasks'

import {
  MAX_COORDINATION_TASKS_PER_WORKER,
  applyCoordinationTaskCommand,
  coordinationTaskEntrySchema,
  interruptCoordinationTasks,
  matchesCoordinationTaskCustody,
  revokeCoordinationTasks,
  type CoordinationTaskEntry,
} from '../services/coordination-task-ledger'

type Entries = readonly CoordinationTaskEntry[]
type Context = Parameters<typeof applyCoordinationTaskCommand>[2]

const lead = 'lead'
const worker = 'worker'
const asLead = { role: 'lead' } as const
const revoked = { canAssign: () => false }
const live = { isLive: () => true }
const action = (
  action: 'accept' | 'claim' | 'status' | 'cancel',
  id = 'a',
): CoordinationTaskCommand => ({ action, id })

function apply(
  entries: Entries,
  actor: string,
  request: CoordinationTaskCommand,
  overrides: Partial<Context> = {},
) {
  return applyCoordinationTaskCommand(entries, request, {
    actor,
    role: 'orchestrator',
    canAssign: () => true,
    now: 20,
    ...overrides,
  })
}

function offer(
  entries: Entries,
  {
    id = 'a',
    from = lead,
    to = worker,
    requestId = id,
    text = 'Please examine the build.',
    now = 10,
  } = {},
) {
  return apply(
    entries,
    from,
    { action: 'offer', peer: to, text, requestId },
    { ...asLead, now, newId: () => id },
  )
}

function accept(entries: Entries, id = 'a', actor = worker) {
  return apply(entries, actor, action('accept', id)).entries
}

function claim(entries: Entries, id = 'a', actor = worker) {
  const result = apply(entries, actor, action('claim', id), { now: 30 })
  const run = result.reply.taskRun
  if (result.reply.status !== 'ok' || !run) throw new Error('Expected a claim')
  return { ...result, run }
}

function finish(
  token: string,
  outcome: Extract<CoordinationTaskCommand, { action: 'finish' }>['outcome'],
  id = 'a',
) {
  return { action: 'finish', id, token, outcome } as const
}

function unchanged(
  entries: Entries,
  result: ReturnType<typeof applyCoordinationTaskCommand>,
  status: typeof result.reply.status = 'denied',
) {
  expect(result.reply.status).toBe(status)
  expect(result.entries).toBe(entries)
  expect(result.notify).toEqual([])
  expect(result.reply.taskRun).toBeUndefined()
}

const taskStatus = (entries: Entries, id = 'a') =>
  entries.find((entry) => entry.id === id)?.status
const statuses = (entries: Entries) => entries.map((entry) => entry.status)

test('strict commands bound task text and keep exact request IDs', () => {
  const request = {
    action: 'offer',
    requestId: ' retry-Key ',
    peer: worker,
    text: 'x'.repeat(MAX_COORDINATION_TEXT),
  } as const
  expect(coordinationTaskCommandSchema.parse(request)).toEqual(request)
  for (const invalid of [
    { ...request, text: request.text + 'x' },
    { ...request, text: '  ' },
    { ...request, requestId: '' },
    { action: 'list', actor: lead },
    { action: 'finish', id: 'a', token: 'a'.repeat(64), outcome: 'running' },
  ]) {
    expect(coordinationTaskCommandSchema.safeParse(invalid).success).toBe(false)
  }
})

test('only Lead can offer with a grant, and exact retries never enqueue twice', () => {
  const empty = Object.freeze([])
  const request = {
    action: 'offer',
    peer: worker,
    text: ' keep exact whitespace ',
    requestId: ' retry ',
  } as const
  const noGrant = { ...asLead, ...revoked }
  unchanged(empty, apply(empty, lead, request))
  unchanged(empty, apply(empty, lead, request, noGrant))
  unchanged(empty, apply(empty, worker, request, asLead))
  const grant = (from: string, to: string) => from === lead && to === worker
  const first = apply(empty, lead, request, {
    ...asLead,
    canAssign: grant,
    newId: () => 'a',
  })
  expect(first.reply).toMatchObject({
    status: 'queued',
    task: { id: 'a', status: 'offered' },
  })
  expect(first.notify).toEqual([lead, worker])
  const saved = accept(first.entries)
  const again = apply(saved, lead, request, {
    ...asLead,
    canAssign: grant,
    newId: () => {
      throw new Error('retry requested a new identity')
    },
  })
  unchanged(saved, again, 'queued')
  expect(again.reply.task).toMatchObject({ id: 'a', status: 'accepted' })
  unchanged(saved, apply(saved, lead, request, noGrant))
  for (const change of [{ text: request.text.trim() }, { peer: 'other' }]) {
    unchanged(saved, apply(saved, lead, { ...request, ...change }, asLead))
  }
  unchanged(saved, offer(saved, { requestId: 'retry' }), 'unavailable')
  expect(offer(saved, { id: 'b', requestId: 'retry' }).reply.status).toBe(
    'queued',
  )
  const other = offer(saved, { id: 'c', from: 'other', requestId: ' retry ' })
  expect(other.reply.status).toBe('queued')
})

test('views list newest first and only project bounded participant-visible data', () => {
  const text = `build\u001b\n${'x'.repeat(256)}\nfull-prompt-only`
  const first = offer([], { text }).entries
  const entries = offer(first, { id: 'b', to: 'other-worker', now: 11 }).entries
  const list = apply(entries, lead, { action: 'list' })
  unchanged(entries, list, 'ok')
  expect(list.reply.tasks?.map((task) => task.id)).toEqual(['b', 'a'])
  expect(JSON.stringify(list.reply)).not.toContain('full-prompt-only')
  expect(JSON.stringify(list.reply)).not.toContain('\\u001b')
  expect(list.reply).toEqual(coordinationTaskReplySchema.parse(list.reply))
  expect(apply(entries, 'other', { action: 'list' }).reply.tasks).toEqual([])
  for (const verb of ['status', 'cancel', 'accept', 'claim'] as const) {
    unchanged(entries, apply(entries, 'other', action(verb)))
  }
  for (const verb of ['accept', 'claim'] as const) {
    unchanged(entries, apply(entries, lead, action(verb)))
  }
  const running = claim(accept(entries))
  expect(coordinationTaskRunSchema.parse(running.run).prompt).toBe(text)
  const { reply } = apply(running.entries, worker, action('status'))
  expect(reply).toEqual(coordinationTaskReplySchema.parse(reply))
  expect(reply.task?.status).toBe('running')
  expect(JSON.stringify(reply)).not.toContain(running.run.token)
})

test('claims require acceptance and a grant and conflict with active tasks or a normal run', () => {
  const first = offer([]).entries
  unchanged(first, apply(first, worker, action('claim')))
  const both = accept(
    offer(accept(first), { id: 'b', from: 'other' }).entries,
    'b',
  )
  unchanged(both, apply(both, worker, action('accept')), 'ok')
  unchanged(both, apply(both, worker, action('claim'), revoked))
  unchanged(both, apply(both, worker, action('claim'), live), 'unavailable')
  const { entries, run, notify } = claim(both)
  expect(notify).toEqual([lead, worker])
  expect(taskStatus(entries)).toBe('running')
  unchanged(entries, apply(entries, worker, action('claim')))
  unchanged(
    entries,
    apply(entries, worker, action('claim', 'b')),
    'unavailable',
  )
  const cancel = apply(entries, lead, action('cancel'))
  const cancelling = cancel.entries
  expect(cancel.notify).toEqual([lead, worker])
  expect(cancel.reply.task?.status).toBe('cancelling')
  unchanged(cancelling, apply(cancelling, worker, action('cancel')), 'ok')
  const conflict = apply(cancelling, worker, action('claim', 'b'))
  unchanged(cancelling, conflict, 'unavailable')
  const joined = apply(cancelling, worker, finish(run.token, 'completed'))
  expect(joined.reply.task?.status).toBe('completed')
  const second = claim(joined.entries, 'b')
  const wrongTask = finish(run.token, 'failed', 'b')
  unchanged(second.entries, apply(second.entries, worker, wrongTask))
  expect(second.run.token).not.toBe(run.token)
})

test('only exact worker proof and receipts are accepted after persistence', () => {
  const { entries, run } = claim(accept(offer([]).entries))
  const summary = '  joined result  '
  const receipt = { ...finish(run.token, 'partial'), summary }
  const wrong = (run.token[0] === 'a' ? 'b' : 'a') + run.token.slice(1)
  const wrongProof = { ...receipt, token: wrong }
  unchanged(entries, apply(entries, lead, receipt))
  unchanged(entries, apply(entries, worker, wrongProof))
  for (const invalid of [
    { tokenDigest: undefined },
    { token: run.token },
    { noticeAcknowledged: true },
  ]) {
    expect(
      coordinationTaskEntrySchema.safeParse({ ...entries[0], ...invalid })
        .success,
    ).toBe(false)
  }
  const result = apply(entries, worker, receipt, { now: 40 })
  expect(result.notify).toEqual([lead, worker])
  expect(result.reply.task).toMatchObject({
    status: 'partial',
    summary,
    updatedAt: 40,
  })
  const stored = JSON.stringify(
    result.entries.map((entry) => ({ ...entry, noticeAcknowledged: true })),
  )
  expect(stored).not.toContain(run.token)
  const restored = coordinationTaskEntrySchema.array().parse(JSON.parse(stored))
  expect(restored[0]?.noticeAcknowledged).toBe(true)
  const retry = apply(restored, worker, receipt)
  unchanged(restored, retry, 'ok')
  expect(retry.reply).toEqual(result.reply)
  for (const invalid of [
    { ...receipt, summary: summary.trim() },
    { ...receipt, outcome: 'completed' } as const,
    wrongProof,
  ]) {
    unchanged(restored, apply(restored, worker, invalid))
  }
})

test('bind admission reserves the seat for exact running custody, not cancelling custody', () => {
  const accepted = accept(offer([]).entries)
  const { entries, run } = claim(accepted)
  const custody = { id: 'a', token: run.token }
  expect(matchesCoordinationTaskCustody(accepted, worker)).toBe(true)
  expect(matchesCoordinationTaskCustody(entries, worker)).toBe(false)
  expect(matchesCoordinationTaskCustody(entries, worker, custody)).toBe(true)
  expect(matchesCoordinationTaskCustody(entries, lead, custody)).toBe(false)
  expect(matchesCoordinationTaskCustody(entries, lead)).toBe(true)
  for (const change of [{ id: 'b' }, { token: 'invalid' }]) {
    expect(
      matchesCoordinationTaskCustody(entries, worker, {
        ...custody,
        ...change,
      }),
    ).toBe(false)
  }
  const cancelling = apply(entries, worker, action('cancel')).entries
  expect(matchesCoordinationTaskCustody(cancelling, worker, custody)).toBe(
    false,
  )
  expect(matchesCoordinationTaskCustody(cancelling, worker)).toBe(false)
  const interrupted = interruptCoordinationTasks(cancelling, 42, worker)
  expect(matchesCoordinationTaskCustody(interrupted, worker, custody)).toBe(
    false,
  )
  expect(matchesCoordinationTaskCustody(interrupted, worker)).toBe(true)
})

test('seat loss and restart invalidate active proofs and do not replay or drop pending work', () => {
  const first = claim(accept(offer([]).entries))
  const other = 'other-worker'
  const offered = offer(first.entries, { id: 'b', to: other }).entries
  const second = claim(accept(offered, 'b', other), 'b', other)
  const pending = offer(second.entries, { id: 'c' }).entries
  const cancelling = apply(pending, lead, action('cancel')).entries
  expect(interruptCoordinationTasks(cancelling, 50, 'unrelated')).toBe(
    cancelling,
  )
  const seatLoss = interruptCoordinationTasks(cancelling, 50, worker)
  expect(statuses(seatLoss)).toEqual(['interrupted', 'running', 'offered'])
  expect(seatLoss[0]?.tokenDigest).toBeUndefined()
  expect(seatLoss[1]).toBe(cancelling[1])
  expect(interruptCoordinationTasks(seatLoss, 51, worker)).toBe(seatLoss)
  const stored = coordinationTaskEntrySchema
    .array()
    .parse(JSON.parse(JSON.stringify(seatLoss)))
  const restored = interruptCoordinationTasks(stored, 60)
  expect(statuses(restored)).toEqual(['interrupted', 'interrupted', 'offered'])
  expect(restored[1]?.updatedAt).toBe(60)
  expect(interruptCoordinationTasks(restored, 61)).toBe(restored)
  unchanged(restored, apply(restored, worker, action('claim')))
  const lateReceipt = finish(second.run.token, 'completed', 'b')
  unchanged(restored, apply(restored, other, lateReceipt))
})

test('unlink revokes both directions of pending work and cancels only the matching active task', () => {
  const { entries, run } = claim(accept(offer([]).entries))
  const queued = accept(offer(entries, { id: 'b' }).entries, 'b')
  const reversed = offer(queued, { id: 'c', from: worker, to: lead }).entries
  const unrelated = offer(reversed, { id: 'd', from: 'other' }).entries
  const unlinked = revokeCoordinationTasks(unrelated, 40, worker, lead)
  expect(statuses(unlinked)).toEqual([
    'cancelling',
    'cancelled',
    'cancelled',
    'offered',
  ])
  expect(unlinked[0]?.tokenDigest).toBe(entries[0]?.tokenDigest)
  expect(unlinked[3]).toBe(unrelated[3])
  expect(revokeCoordinationTasks(unlinked, 41, lead, worker)).toBe(unlinked)
  unchanged(unlinked, apply(unlinked, worker, action('claim', 'b')))
  unchanged(unlinked, apply(unlinked, worker, action('accept', 'b')))
  const joined = apply(unlinked, worker, finish(run.token, 'failed'), revoked)
  expect(joined.reply.task?.status).toBe('failed')
  const terminal = apply(joined.entries, lead, action('cancel'))
  unchanged(joined.entries, terminal, 'ok')
  expect(terminal.reply.task?.status).toBe('failed')
  const cancelled = apply(joined.entries, worker, action('cancel', 'd'))
  expect(cancelled.reply.task?.status).toBe('cancelled')
  expect(cancelled.entries[3]?.tokenDigest).toBeUndefined()
})

test('per-worker capacity evicts acknowledged terminal work, never unobserved, active, or pending work', () => {
  const ids = Array.from(
    { length: MAX_COORDINATION_TASKS_PER_WORKER },
    (_, i) => `${i}`,
  )
  const entries = ids.reduce<Entries>(
    (current, id) => offer(current, { id }).entries,
    [],
  )
  const active = claim(accept(entries, '0'), '0').entries
  unchanged(active, offer(active, { id: 'extra' }), 'full')
  const one = apply(active, lead, action('cancel', '1'), { now: 31 }).entries
  const two = apply(one, lead, action('cancel', '2'), { now: 32 }).entries
  unchanged(two, offer(two, { id: 'extra' }), 'full')
  unchanged(two, apply(two, worker, { action: 'archive', id: '1' }))
  const acknowledged = apply(two, lead, { action: 'archive', id: '1' }).entries
  const admitted = offer(acknowledged, { id: 'extra', now: 33 })
  expect(admitted.reply.status).toBe('queued')
  expect(admitted.entries.map((entry) => entry.id)).toEqual(
    ids.filter((id) => id !== '1').concat('extra'),
  )
  expect(taskStatus(admitted.entries, '0')).toBe('running')
  expect(taskStatus(admitted.entries, '2')).toBe('cancelled')
})

test('host capacity evicts only terminal work and notifies its participants too', () => {
  let entries: Entries = []
  for (let i = 0; i < MAX_COORDINATION_TASKS; i++) {
    entries = offer(entries, {
      id: `${i}`,
      from: 'old-lead',
      to: `worker-${i}`,
    }).entries
  }
  unchanged(entries, offer(entries), 'full')
  const cancelled = apply(entries, 'old-lead', action('cancel', '0')).entries
  unchanged(cancelled, offer(cancelled), 'full')
  const archived = apply(cancelled, 'old-lead', {
    action: 'archive',
    id: '0',
  }).entries
  const next = offer(archived)
  expect(next.entries).toHaveLength(MAX_COORDINATION_TASKS)
  expect(taskStatus(next.entries, '0')).toBeUndefined()
  expect(next.notify).toEqual([lead, worker, 'old-lead', 'worker-0'])
})
