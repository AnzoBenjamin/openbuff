import { expect, test } from 'bun:test'

import {
  bindRunSteering,
  createRunSteering,
  readDetachedWorkers,
  sendGuardedRunSteering,
} from '../run-steering'

const root = { agentId: 'main-agent', runId: 'root-1', rootRunId: 'root-1' }
const child = { agentId: 'child-a', runId: 'child-run-1', rootRunId: 'root-1' }

function queued(
  handle: ReturnType<typeof createRunSteering>,
  text: string,
  agentId?: string,
) {
  const result = handle.send({ text, agentId })
  if (result.status !== 'queued') throw new Error(`Unexpected ${result.reason}`)
  return result
}

test('routes by actor instance; reading does not acknowledge a message', async () => {
  const handle = createRunSteering()
  expect(handle.send({ text: 'before start' })).toEqual({
    status: 'rejected',
    reason: 'unavailable',
  })
  const run = bindRunSteering(handle, new AbortController().signal)!
  run.open(root)
  run.open(child)
  expect(handle.canSend()).toBe(true)
  expect(handle.canSend(child.agentId)).toBe(true)
  const guidance = queued(handle, '  Stay on the tests.\n', child.agentId)
  const next = queued(handle, 'and report failures only', child.agentId)
  const wrongActor = { ...child, runId: 'child-run-2' }
  expect(run.receive({ actor: wrongActor, kind: 'take' })).toEqual([])
  expect(run.receive({ actor: root, kind: 'take' })).toEqual([])
  const batch = await run.receive({ actor: child, kind: 'take' })
  expect(batch).toEqual([
    { id: guidance.id, text: '  Stay on the tests.\n' },
    { id: next.id, text: 'and report failures only' },
  ])
  expect(run.receive({ actor: child, kind: 'take' })).toEqual([])
  run.receive({ actor: root, kind: 'applied', ids: [guidance.id] })
  expect(await run.receive({ actor: child, kind: 'authorize', ids: [guidance.id] })).toEqual([batch[0]])
  run.receive({ actor: child, kind: 'applied', ids: [guidance.id] })
  expect(await guidance.settled).toBe('applied')
  run.finish(child.agentId)
  expect(await next.settled).toBe('not-delivered')
  expect(handle.canSend(child.agentId)).toBe(false)
  expect(handle.canSend()).toBe(true)
  run.close()
})

test('rechecks the operator lease for offered steering before it can be included', async () => {
  const handle = createRunSteering()
  const run = bindRunSteering(handle, new AbortController().signal)!
  run.open(root)
  let ownsLease = true
  const guarded = sendGuardedRunSteering(handle, 'withdraw after offer', undefined, async () => ownsLease)
  const local = queued(handle, 'still authorized')
  if (guarded.status !== 'queued') throw new Error('Expected queued guidance')
  expect((await run.receive({ actor: root, kind: 'take' })).map((m) => m.id)).toEqual([guarded.id, local.id])
  ownsLease = false
  expect(await run.receive({ actor: root, kind: 'authorize', ids: [guarded.id, local.id] })).toEqual([{ id: local.id, text: 'still authorized' }])
  expect(await guarded.settled).toBe('not-delivered')
  run.receive({ actor: root, kind: 'applied', ids: [local.id] })
  expect(await local.settled).toBe('applied')
  run.close()
})

test('cancellation settles queued and taken messages without replaying into another turn', async () => {
  const handle = createRunSteering()
  const controller = new AbortController()
  const run = bindRunSteering(handle, controller.signal)!
  run.open(root)
  const first = queued(handle, 'first')
  run.receive({ actor: root, kind: 'take' })
  const second = queued(handle, 'second')
  expect(bindRunSteering(handle, new AbortController().signal)).toBeUndefined()
  controller.abort()
  expect(await Promise.all([first.settled, second.settled])).toEqual([
    'not-delivered',
    'not-delivered',
  ])
  expect(run.receive({ actor: root, kind: 'take' })).toEqual([])
  expect(handle.canSend()).toBe(false)
  expect(bindRunSteering(handle, new AbortController().signal)).toBeUndefined()
})

test('retires the parent and ordinary children but keeps exact detached worker steering until custody joins', async () => {
  const handle = createRunSteering()
  const run = bindRunSteering(handle, new AbortController().signal)!
  const settled = Promise.withResolvers<void>()
  const other = { ...child, agentId: 'ordinary', runId: 'ordinary-run' }
  run.open(root)
  run.open(other)
  const rootGuidance = queued(handle, 'parent only')
  run.retainDetached(
    {
      agentId: child.agentId,
      agentType: 'worker',
      parentAgentId: root.agentId,
      jobId: 'job-1',
      label: 'Worker',
    },
    settled.promise,
  )
  run.finishTurn()
  expect(await rootGuidance.settled).toBe('not-delivered')
  expect(handle.canSend(other.agentId)).toBe(false)
  expect(handle.canSend()).toBe(false)
  // Registration may still be in flight when the parent returns.
  run.open(child)
  expect(readDetachedWorkers(handle)).toMatchObject([
    { agentId: child.agentId, active: true, steerable: true },
  ])
  const steer = queued(handle, 'stay on the retained task', child.agentId)
  expect(await run.receive({ actor: child, kind: 'take' })).toEqual([
    { id: steer.id, text: 'stay on the retained task' },
  ])
  const queuedSecond = queued(handle, 'must not replay', child.agentId)
  settled.resolve()
  expect(await steer.settled).toBe('not-delivered')
  expect(await queuedSecond.settled).toBe('not-delivered')
  expect(handle.canSend(child.agentId)).toBe(false)
  run.open(child)
  expect(handle.canSend(child.agentId)).toBe(false)
})

test('bounds text and pending capacity without dropping existing guidance', async () => {
  const handle = createRunSteering()
  const run = bindRunSteering(handle, new AbortController().signal)!
  run.open(root)
  for (const text of ['', '  \n', 'x'.repeat(4097)])
    expect(handle.send({ text })).toMatchObject({ reason: 'invalid-text' })
  const pending = Array.from({ length: 8 }, (_, index) =>
    queued(handle, `guidance ${index}`),
  )
  expect(handle.send({ text: 'overflow' })).toMatchObject({ reason: 'full' })
  expect(run.receive({ actor: root, kind: 'take' })).toHaveLength(8)
  expect(handle.send({ text: 'overflow' })).toMatchObject({ reason: 'full' })
  run.close()
  expect(await Promise.all(pending.map((entry) => entry.settled))).toEqual(
    Array(8).fill('not-delivered'),
  )
})
