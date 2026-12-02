import { expect, test } from 'bun:test'

import { createRunAgentMailbox } from '../services/run-agent-mailbox'
import { bindRunSteering, createRunSteering } from '../run-steering'

import type {
  AgentEnvelope,
  AgentInboxInput,
  BackgroundAgentLifecycle,
} from '@codebuff/common/types/agent-coordination'
import type { CoordinationPort } from '../services/coordination-session'

const root = { rootRunId: 'root', runId: 'root', agentId: 'main-agent' }
const one = { rootRunId: 'root', runId: 'child-one', agentId: 'one' }
const two = { rootRunId: 'root', runId: 'child-two', agentId: 'two' }

function fixture(session?: CoordinationPort) {
  const abort = new AbortController()
  const mailbox = createRunAgentMailbox({
    signal: abort.signal,
    session,
    authorizeTool: (_actor, id) => id !== 'forged',
  })
  for (const actor of [root, one, two]) mailbox.open(actor, 'Worker', true)
  let action = 0
  return {
    ...mailbox,
    abort,
    tool: async (
      actor: typeof root,
      input: AgentInboxInput,
      actionId = String(++action),
    ) =>
      (await mailbox.receive({ actor, op: 'tool', actionId, input })).toolReply,
  }
}

test('only an exact authenticated Lead root can delegate or park on a managed worker', async () => {
  let role: 'orchestrator' | 'lead' = 'orchestrator'
  const requests: unknown[] = []
  const session: CoordinationPort = {
    id: 'managed-lead', durable: true,
    async control() { return { status: 'ok', snapshot: { id: 'managed-lead', role, label: 'me', revision: 1, peers: [], inbox: [] } } },
    subscribe: () => () => {}, pending: () => [], acknowledge: () => {}, publish: () => true,
    recordLaunch: () => {}, bindLive: () => undefined,
    async sendAgentMail() { return { status: 'unavailable' } },
  }
  const controller = new AbortController()
  const mailbox = createRunAgentMailbox({ signal: controller.signal, session,
    managedWorkers: { leadSessionId: session.id, async execute(request, _signal, source) {
      requests.push({ action: request.action, source })
      return { status: request.action === 'delegate' ? 'capacity' : 'recorded' }
    } },
    authorizeTool: (_actor, id) => id === 'registered',
  })
  mailbox.open(root, 'Lead', true)
  mailbox.open(one, 'Worker', true)
  const input = { op: 'managed-task', managedTask: { action: 'list' } } as const
  const call = async (actor: typeof root, actionId = 'registered') => (await mailbox.receive({ op: 'tool', actor, input, actionId })).toolReply
  expect(await call(root)).toMatchObject({ status: 'unavailable' })
  role = 'lead'
  expect(await call(root, 'forged')).toMatchObject({ status: 'unavailable' })
  expect(await call(one)).toMatchObject({ status: 'unavailable' })
  expect(requests).toEqual([])
  expect(await call(root)).toEqual({ status: 'ok', managedTask: { status: 'recorded' } })
  const delegation = await mailbox.receive({ op: 'tool', actor: root, actionId: 'registered', input: {
    op: 'managed-task', managedTask: { action: 'delegate', grantId: crypto.randomUUID(), requestId: 'exact', agentId: 'worker', budgetUsdMicros: 100, prompt: 'Task' },
  } })
  expect(delegation.toolReply).toEqual({ status: 'ok', managedTask: { status: 'capacity' } })
  expect(requests).toEqual(['list', 'delegate'].map((action) => ({ action, source: { turnId: root.runId, actorId: root.agentId, actionId: 'registered' } })))
  controller.abort()
})

test('parent, child, and peer can address exact same-type instances without impersonation', async () => {
  const f = fixture()
  expect(
    (await f.tool(one, { op: 'list' }))?.targets?.map((row) => row.address),
  ).toEqual(['agent:main-agent', 'agent:two'])
  expect(
    await f.tool(
      one,
      { op: 'send', to: 'agent:two', kind: 'handoff', text: 'Peer note' },
      'forged',
    ),
  ).toMatchObject({ status: 'unavailable' })
  const pending = f.tool(two, { op: 'wait', timeout_seconds: 1 })
  const input = {
    op: 'send',
    to: 'agent:two',
    kind: 'handoff',
    text: 'Peer note',
  } as const
  const sent = await f.tool(one, input, 'once')
  expect(sent?.status).toBe('queued')
  expect(await f.tool(one, input, 'once')).toEqual(sent)
  expect(await pending).toEqual({ status: 'ready' })
  expect((await f.receive({ op: 'take', actor: root })).messages).toEqual([])
  expect(
    (await f.receive({ op: 'take', actor: { ...two, runId: 'foreign' } }))
      .messages,
  ).toBeUndefined()
  const batch = (await f.receive({ op: 'take', actor: two })).messages!
  expect(batch).toEqual([
    expect.objectContaining({
      from: 'agent:one',
      text: 'Peer note',
      kind: 'handoff',
    }),
  ])
  await f.receive({ op: 'ack', actor: two, ids: [batch[0]!.id] })
  expect((await f.receive({ op: 'take', actor: two })).messages).toEqual([])
  expect(
    await f.tool(root, {
      op: 'send',
      to: 'agent:one',
      kind: 'nudge',
      text: 'Parent guidance',
    }),
  ).toMatchObject({ status: 'queued' })
  expect(
    (await f.receive({ op: 'take', actor: one })).messages?.[0],
  ).toMatchObject({ from: 'agent:main-agent', text: 'Parent guidance' })
  expect(
    await f.tool(two, {
      op: 'send',
      to: 'agent:main-agent',
      kind: 'blocker',
      text: 'Need input',
    }),
  ).toMatchObject({ status: 'queued' })
  expect(
    (await f.receive({ op: 'take', actor: root })).messages?.[0],
  ).toMatchObject({ from: 'agent:two', kind: 'blocker' })
})

test('an ending recipient reports an unacknowledged handoff instead of silently discarding it', async () => {
  const f = fixture()
  const sent = await f.tool(root, { op: 'send', to: 'agent:one', kind: 'handoff', text: 'Use the new plan.' })
  expect(sent?.status).toBe('queued')
  await f.receive({ op: 'closed', actor: one })
  const messages = (await f.receive({ op: 'take', actor: root })).messages
  expect(messages).toEqual([expect.objectContaining({
    from: 'agent:one', kind: 'blocker', id: `undelivered:${sent?.id}`,
  })])
  expect((await f.receive({ op: 'take', actor: two })).messages).toEqual([])
})

test('discovery and send share topology, and root discovery can page past 64 eligible actors', async () => {
  const f = fixture()
  const nested = { ...one, agentId: 'nested', runId: 'nested-run' }
  const cousin = { ...two, agentId: 'cousin', runId: 'cousin-run' }
  const sibling = { ...one, agentId: 'sibling', runId: 'sibling-run' }
  f.open(nested, 'Nested', true, one.agentId)
  f.open(cousin, 'Cousin', true, two.agentId)
  f.open(sibling, 'Sibling', true, one.agentId)
  const canList = (await f.tool(nested, { op: 'list' }))?.targets?.map(({ address }) => address)
  expect(canList).toEqual(['agent:one', 'agent:sibling'])
  for (const to of ['agent:cousin', 'agent:main-agent']) {
    expect(await f.tool(nested, { op: 'send', to, kind: 'nudge', text: 'denied' })).toMatchObject({ status: 'unavailable' })
  }
  expect(await f.tool(root, { op: 'send', to: 'agent:nested', kind: 'nudge', text: 'allowed' })).toMatchObject({ status: 'queued' })
  for (let i = 0; i < 65; i++) f.open({ ...root, agentId: `worker-${i}`, runId: `run-${i}` }, 'Worker', false)
  const first = await f.tool(root, { op: 'list' })
  expect(first?.targets).toHaveLength(64)
  expect(first?.nextAfter).toBe(first?.targets?.at(-1)?.address)
  const second = await f.tool(root, { op: 'list', after: first?.nextAfter })
  expect(second?.targets).toHaveLength(6)
  expect(second?.nextAfter).toBeUndefined()
  await f.receive({ op: 'closed', actor: sibling })
  expect((await f.tool(nested, { op: 'list' }))?.targets?.map(({ address }) => address)).toEqual(['agent:one'])
})

test('a parked agent wakes for operator steering, but cannot take guidance withdrawn before delivery', async () => {
  const abort = new AbortController()
  const handle = createRunSteering()
  const steering = bindRunSteering(handle, abort.signal, () =>
    f.onOperatorSteering(),
  )!
  const f = createRunAgentMailbox({
    signal: abort.signal,
    authorizeTool: () => true,
    hasOperatorSteering: (actor) => steering.hasQueued(actor.agentId),
  })
  f.open(root, 'Root', true)
  steering.open(root)
  const waiting = f.receive({
    op: 'tool',
    actor: root,
    actionId: 'wait',
    input: { op: 'wait', timeout_seconds: 1 },
  })
  let allowed = true
  const guidance = steering.steerFromLinkedOperator(
    'one instruction',
    () => allowed,
  )
  expect((await waiting).toolReply).toEqual({ status: 'ready' })
  if (guidance.status !== 'queued') throw new Error('Guidance was not queued')
  allowed = false
  expect(steering.receive({ kind: 'take', actor: root })).toEqual([])
  expect(await guidance.settled).toBe('not-delivered')
  abort.abort()
})

test('cancel requests do not publish completion; only the joined receipt wakes the parent', async () => {
  const f = fixture()
  let cancelled = 0
  const launch: BackgroundAgentLifecycle = {
    parent: root,
    agentId: one.agentId,
    agentType: 'child',
    jobId: 'job-1',
    state: 'launched',
    cancel: () => {
      cancelled++
      return 'requested'
    },
  }
  f.onBackgroundLifecycle(launch)
  const waiting = f.tool(root, { op: 'wait', timeout_seconds: 1 })
  expect(
    await f.tool(two, { op: 'cancel', jobId: launch.jobId }),
  ).toMatchObject({ status: 'unavailable' })
  expect(
    await f.tool(root, { op: 'cancel', jobId: launch.jobId }),
  ).toMatchObject({ status: 'queued' })
  expect(cancelled).toBe(1)
  expect((await f.receive({ op: 'take', actor: root })).messages).toEqual([])
  f.onBackgroundLifecycle({
    ...launch,
    state: 'settled',
    outcome: {
      id: 'completion:job-1',
      kind: 'completion',
      from: 'agent:one',
      label: 'Worker',
      text: 'Cancelled',
      createdAt: 0,
      completion: { jobId: 'job-1', status: 'cancelled' },
    },
  })
  expect(await waiting).toEqual({ status: 'ready' })
  expect(
    (await f.receive({ op: 'take', actor: root })).messages?.[0]?.completion
      ?.status,
  ).toBe('cancelled')
  const next = f.tool(root, { op: 'wait', timeout_seconds: 1 })
  f.abort.abort()
  expect(await next).toEqual({ status: 'cancelled' })
})

const ownedJob = (jobId: string, parent = root): BackgroundAgentLifecycle => ({
  parent,
  agentId: two.agentId,
  agentType: 'child',
  jobId,
  state: 'launched',
})

const finished = (jobId: string): AgentEnvelope => ({
  id: `completion:${jobId}`,
  kind: 'completion',
  from: 'agent:two',
  label: 'child',
  text: 'Worked until the selected budget was exhausted.',
  createdAt: 5,
  completion: { jobId, status: 'partial', termination: 'budget_exhausted' },
})

const port = (overrides: Partial<CoordinationPort> = {}): CoordinationPort => ({
  id: 'fixture-session',
  durable: true,
  control: async () => ({ status: 'ok' }),
  subscribe: () => () => {},
  pending: () => [],
  acknowledge: () => {},
  publish: () => true,
  recordLaunch: () => {},
  bindLive: () => undefined,
  sendAgentMail: () => ({ status: 'queued' }),
  ...overrides,
})

test('completion has bounded reserved capacity independent of ordinary mail and is retained until ACK', async () => {
  const f = fixture()
  const launch = ownedJob('reserved')
  expect(await f.onBackgroundLifecycle(launch)).toBe(false)
  for (let i = 0; i < 32; i++) {
    expect(await f.tool(one, { op: 'send', to: 'agent:main-agent', kind: 'nudge', text: String(i) })).toMatchObject({ status: 'queued' })
  }
  expect(await f.tool(one, { op: 'send', to: 'agent:main-agent', kind: 'nudge', text: 'overflow' })).toMatchObject({ status: 'full' })
  await f.onBackgroundLifecycle({ ...launch, state: 'settled', outcome: finished(launch.jobId) })
  const batch = (await f.receive({ op: 'take', actor: root })).messages!
  expect(batch[0]).toEqual(finished(launch.jobId))
  expect((await f.receive({ op: 'take', actor: root })).messages?.[0]).toEqual(batch[0])
  await f.receive({ op: 'ack', actor: root, ids: [batch[0]!.id] })
  expect((await f.receive({ op: 'take', actor: root })).messages?.some((item) => item.kind === 'completion')).toBe(false)

  const slots = Array.from({ length: 32 }, (_, i) => ownedJob(`slot-${i}`))
  for (const job of slots) {
    await f.onBackgroundLifecycle(job)
    await f.onBackgroundLifecycle({ ...job, state: 'settled' })
  }
  await expect(f.onBackgroundLifecycle(ownedJob('no-space'))).rejects.toThrow('completion inbox is full')
  const fallback = (await f.receive({ op: 'take', actor: root })).messages![0]!
  expect(fallback.completion).toEqual({ jobId: 'slot-0', status: 'interrupted' })
  await f.receive({ op: 'ack', actor: root, ids: [fallback.id] })
  expect(await f.onBackgroundLifecycle(ownedJob('space'))).toBe(false)
})

test('await-owned wakes for progress without treating another actor’s settlement as its own', async () => {
  const f = fixture()
  const launch = ownedJob('owned')
  const siblingJob = ownedJob('not-owned', one)
  await f.onBackgroundLifecycle(launch)
  await f.onBackgroundLifecycle(siblingJob)
  expect(await f.receive({ op: 'await-owned', actor: two })).toEqual({})
  expect(await f.receive({ op: 'await-owned', actor: { ...root, runId: 'forged' } })).toEqual({})
  let woke = false
  const awaiting = Promise.resolve(f.receive({ op: 'await-owned', actor: root })).then((reply) => {
    woke = true
    return reply
  })
  await f.onBackgroundLifecycle({ ...siblingJob, state: 'settled' })
  expect(woke).toBe(false)
  await f.onBackgroundLifecycle({ ...launch, state: 'settled', outcome: finished(launch.jobId) })
  expect(await awaiting).toEqual({ outstandingOwned: true })
  // A completion racing the last take is ready even without a live job left.
  expect(await f.receive({ op: 'await-owned', actor: root })).toEqual({ outstandingOwned: true })
  const batch = (await f.receive({ op: 'take', actor: root })).messages!
  expect(batch[0]).toEqual(finished(launch.jobId))
  await f.receive({ op: 'ack', actor: root, ids: batch.map(({ id }) => id) })
  expect(await f.receive({ op: 'await-owned', actor: root })).toEqual({})
})

test('await-owned honors the request signal and actor retirement; close cancels live-only owned work', async () => {
  const f = fixture()
  let cancelled = 0
  const launch = { ...ownedJob('owned', one), cancel: () => { cancelled++; return 'requested' as const } }
  await f.onBackgroundLifecycle(launch)
  const controller = new AbortController()
  const scoped = f.receive({ op: 'await-owned', actor: one, signal: controller.signal })
  controller.abort()
  expect(await scoped).toEqual({})
  expect(cancelled).toBe(0)
  const retired = f.receive({ op: 'await-owned', actor: one })
  let closed = false
  const closing = Promise.resolve(f.receive({ op: 'closed', actor: one })).then(() => { closed = true })
  expect(await retired).toEqual({})
  expect(cancelled).toBe(1)
  expect(closed).toBe(false)
  await f.onBackgroundLifecycle({ ...launch, state: 'settled' })
  await closing
  await f.onBackgroundLifecycle(ownedJob('abort-root'))
  const aborted = f.receive({ op: 'await-owned', actor: root })
  f.abort.abort()
  expect(await aborted).toEqual({})
})

test('await-owned wakes for ordinary mail and steering even while the relay read is stalled', async () => {
  const never = Promise.withResolvers<readonly AgentEnvelope[]>()
  const f = fixture(port({ durable: false, pending: () => never.promise }))
  await f.onBackgroundLifecycle(ownedJob('live'))
  const waiting = f.receive({ op: 'await-owned', actor: root })
  await f.tool(one, { op: 'send', to: 'agent:main-agent', kind: 'nudge', text: 'wake' })
  expect(await waiting).toEqual({ outstandingOwned: true })
  expect((await f.receive({ op: 'take', actor: root })).messages?.[0]?.text).toBe('wake')
  never.resolve([])

  let queued = false
  const steered = createRunAgentMailbox({
    signal: f.abort.signal,
    authorizeTool: () => true,
    hasOperatorSteering: () => queued,
  })
  steered.open(root, 'Root', false)
  await steered.onBackgroundLifecycle(ownedJob('steered'))
  const waitingForSteering = steered.receive({ op: 'await-owned', actor: root })
  queued = true
  steered.onOperatorSteering()
  expect(await waitingForSteering).toEqual({ outstandingOwned: true })
})

test('a nested durable reservation is inspection-only and does not let its actor exit early', async () => {
  const publications: boolean[] = []
  const f = fixture(port({ publish: (_, forModel) => { publications.push(forModel!); return true } }))
  const launch = ownedJob('nested', one)
  expect(await f.onBackgroundLifecycle(launch)).toBe(false)
  let woke = false
  const awaiting = Promise.resolve(f.receive({ op: 'await-owned', actor: one })).then((result) => { woke = true; return result })
  await Promise.resolve()
  expect(woke).toBe(false)
  await f.onBackgroundLifecycle({ ...launch, state: 'settled', outcome: finished(launch.jobId) })
  expect(await awaiting).toEqual({ outstandingOwned: true })
  expect((await f.receive({ op: 'take', actor: one })).messages).toEqual([finished(launch.jobId)])
  expect((await f.receive({ op: 'take', actor: root })).messages).toEqual([])
  expect(publications).toEqual([false])
})

test('durable settlement retries rejection and refusal after the parent closes', async () => {
  const calls: [AgentEnvelope, boolean | undefined][] = []
  const second = Promise.withResolvers<void>()
  const f = fixture(port({
    publish(outcome, forModel) {
      calls.push([outcome, forModel])
      if (calls.length === 1) throw new Error('temporarily unavailable')
      if (calls.length === 2) { second.resolve(); return false }
      return true
    },
  }))
  const launch = ownedJob('durable')
  expect(await f.onBackgroundLifecycle(launch)).toBe(true)
  expect(await f.receive({ op: 'await-owned', actor: root })).toEqual({})
  await f.receive({ op: 'closed', actor: root })
  f.abort.abort()
  const outcome = finished(launch.jobId)
  await f.onBackgroundLifecycle({ ...launch, state: 'settled', outcome })
  await second.promise
  expect(calls).toEqual([[outcome, true], [outcome, true], [outcome, true]])
})

test('a local fallback ACK survives in-flight durable settlement without replay on a successor', async () => {
  const publication = Promise.withResolvers<boolean>()
  const entered = Promise.withResolvers<void>()
  const acknowledgements: string[][] = []
  const f = fixture(port({
    publish: () => { entered.resolve(); return publication.promise },
    acknowledge: (ids) => { acknowledgements.push([...ids]) },
  }))
  const launch = ownedJob('race')
  await f.onBackgroundLifecycle(launch)
  const outcome = finished(launch.jobId)
  const settled = f.onBackgroundLifecycle({ ...launch, state: 'settled', outcome })
  await entered.promise
  const batch = (await f.receive({ op: 'take', actor: root })).messages!
  expect(batch).toEqual([outcome])
  await f.receive({ op: 'ack', actor: root, ids: [outcome.id] })
  expect(acknowledgements).toEqual([])
  await f.receive({ op: 'closed', actor: root })
  publication.resolve(true)
  await settled
  expect(acknowledgements).toEqual([[outcome.id]])
})

test('wait excludes already offered relay entries before the relay applies its batch cap', async () => {
  const backlog = Array.from({ length: 13 }, (_, i) => finished(`remote-${i}`))
  const exclusions: (readonly string[] | undefined)[] = []
  const f = fixture(port({
    pending: (ids?: readonly string[]) => {
      exclusions.push(ids)
      return backlog.filter(({ id }) => !ids?.includes(id)).slice(0, 12)
    },
  }))
  const first = (await f.receive({ op: 'take', actor: root })).messages!
  expect(first).toHaveLength(12)
  expect(await f.tool(root, { op: 'wait', timeout_seconds: 1 })).toEqual({ status: 'ready' })
  expect(exclusions.at(-1)).toEqual(first.map(({ id }) => id))
})
