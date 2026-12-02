import { createHash } from 'node:crypto'

import { MAX_COORDINATION_BATCH } from '@codebuff/common/types/agent-coordination'
import { agentInboxInputSchema } from '@codebuff/common/tools/params/tool/agent-inbox'

import type {
  AgentAddress,
  AgentEnvelope,
  AgentInboxInput,
  AgentInboxReply,
  AgentMailboxFn,
  AgentMailboxReply,
  BackgroundAgentLifecycle,
} from '@codebuff/common/types/agent-coordination'
import type { ExecutionActor } from '@codebuff/common/types/contracts/client'
import type { CoordinationPort } from './coordination-session'
import type { WorkspaceWorkerLeadDispatchPort } from './workspace-worker-run-policy'
import type { AgentWorkspaceJobsController } from './agent-workspace-jobs'

type Actor = {
  identity: ExecutionActor
  label: string
  active: boolean
  linkAllowed: boolean
  parentAgentId?: string
  mail: Map<string, AgentEnvelope>
  offered: Set<string>
  acknowledged: Set<string>
}

type OwnedJob = {
  owner: Actor
  launch: BackgroundAgentLifecycle
  fallback: AgentEnvelope
  settled: { promise: Promise<void>; resolve: () => void }
  reserved: boolean
  retained: boolean
  outcome?: AgentEnvelope
  consumed?: boolean
  published?: boolean
  modelPublicationAttempted?: boolean
  needsDurableAck?: boolean
  persistence?: Promise<void>
}

const MAX_LOCAL_MAIL = 32
const MAX_OWNED_COMPLETIONS = 32
const MAX_DEDUPE = 128
const MAX_PENDING_EXCLUSIONS = 64
const MAX_TARGETS = 64
const unavailable = (
  errorMessage = 'This coordination target is unavailable.',
): AgentInboxReply => ({ status: 'unavailable', errorMessage })
const identityKey = (actor: ExecutionActor) =>
  JSON.stringify([actor.rootRunId, actor.runId, actor.agentId])
const isRoot = (actor: ExecutionActor) => actor.runId === actor.rootRunId

export function createRunAgentMailbox(options: {
  signal: AbortSignal
  session?: CoordinationPort
  /** Managed assignment turns cannot report completion while descendants are detached. */
  retainRootJobs?: boolean
  workspaceJobs?: AgentWorkspaceJobsController
  managedWorkers?: WorkspaceWorkerLeadDispatchPort
  authorizeTool(
    actor: ExecutionActor,
    actionId: string,
    input: AgentInboxInput,
  ): boolean
  hasOperatorSteering?(actor: ExecutionActor): boolean
  warn?: () => void
}) {
  const { signal, session } = options
  const actors = new Map<string, Actor>()
  const activeActors = new Set<Actor>()
  const jobs = new Map<string, OwnedJob>()
  const listeners = new Set<() => void>()
  const sent = new Map<string, AgentInboxReply>()
  let root: Actor | undefined

  const changed = () => {
    for (const listener of [...listeners]) listener()
  }
  const get = (candidate: ExecutionActor) => {
    const actor = actors.get(candidate.agentId)
    return actor && identityKey(actor.identity) === identityKey(candidate)
      ? actor
      : undefined
  }
  const warn = () => {
    try { options.warn?.() } catch { /* Observation must not affect custody. */ }
  }
  const owned = (actor: Actor) => [...jobs.values()].filter((job) => job.owner === actor)
  const completions = (actor: Actor) => owned(actor).flatMap((job) =>
    job.outcome && !job.consumed ? [job.outcome] : [],
  )
  const local = (actor: Actor) => [...completions(actor), ...actor.mail.values()]
  const isNew = (actor: Actor, item: AgentEnvelope) =>
    !actor.acknowledged.has(item.id) && !actor.offered.has(item.id)
  const pending = async (actor: Actor, excludeOffered: boolean): Promise<readonly AgentEnvelope[]> => {
    if (actor !== root || !session) return []
    // Exclude before the relay caps its page, including recently ACKed IDs
    // whose remote ACK may not have landed yet.
    const excluded = [...new Set([
      ...actor.acknowledged,
      ...(excludeOffered ? actor.offered : []),
    ])].slice(-MAX_PENDING_EXCLUSIONS)
    try {
      return await session.pending(excluded)
    } catch {
      warn()
      return []
    }
  }
  const read = async (actor: Actor): Promise<AgentEnvelope[]> => {
    const available = local(actor)
    const external = available.length ? [] : await pending(actor, false)
    if (!actor.active || signal.aborted) return []
    const batch = new Map<string, AgentEnvelope>()
    let textSize = 0
    for (const item of [...local(actor), ...external]) {
      if (actor.acknowledged.has(item.id) || batch.has(item.id)) continue
      if (
        batch.size >= MAX_COORDINATION_BATCH ||
        textSize + item.text.length > 14_000
      )
        break
      batch.set(item.id, item)
      textSize += item.text.length
    }
    return [...batch.values()]
  }
  const publish = async (
    actor: Actor | undefined,
    envelope: AgentEnvelope,
    durable: boolean,
  ): Promise<boolean> => {
    if (durable && session) {
      try {
        const retained = await session.publish(envelope, actor === root)
        // A worker-addressed handoff is retained for inspection but is not
        // replayed into a replacement worker or the root's model context.
        if (retained && (actor === root || !actor?.active)) return true
      } catch {
        warn()
      }
    }
    if (!actor?.active || actor.mail.size >= MAX_LOCAL_MAIL) return false
    actor.mail.set(envelope.id, envelope)
    changed()
    return true
  }
  const watch = <T>(actor: Actor, options: {
    actionSignal?: AbortSignal
    timeout?: { seconds: number; result: T }
    cancelled: T
    failed: T
    ready(): T | undefined
    query?(): Promise<T | undefined>
  }): Promise<T> => {
    const { actionSignal, timeout } = options
    const inactive = () => !actor.active || signal.aborted || actionSignal?.aborted
    if (inactive()) return Promise.resolve(options.cancelled)
    return new Promise((resolve) => {
      let unsubscribe: (() => void) | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      let done = false
      let checking = false
      let dirty = false
      const finish = (reply: T) => {
        if (done) return
        done = true
        clearTimeout(timer)
        listeners.delete(onChange)
        signal.removeEventListener('abort', onAbort)
        actionSignal?.removeEventListener('abort', onAbort)
        unsubscribe?.()
        resolve(reply)
      }
      const onAbort = () => finish(options.cancelled)
      const pump = async () => {
        checking = true
        try {
          while (dirty && !done) {
            dirty = false
            if (inactive()) { onAbort(); return }
            const result = await options.query?.()
            if (inactive()) { onAbort(); return }
            if (result !== undefined) finish(result)
          }
        } catch {
          finish(options.failed)
        } finally {
          checking = false
        }
      }
      const onChange = () => {
        if (done) return
        if (inactive()) { onAbort(); return }
        try {
          const result = options.ready()
          if (result !== undefined) { finish(result); return }
        } catch {
          finish(options.failed)
          return
        }
        if (!options.query) return
        dirty = true
        if (!checking) void pump()
      }
      if (timeout) timer = setTimeout(() => finish(timeout.result), timeout.seconds * 1000)
      listeners.add(onChange)
      signal.addEventListener('abort', onAbort, { once: true })
      actionSignal?.addEventListener('abort', onAbort, { once: true })
      if (actor === root) {
        try { unsubscribe = session?.subscribe(onChange) } catch { warn() }
      }
      if (done) unsubscribe?.()
      onChange()
    })
  }

  const readyLocally = (actor: Actor) =>
    options.hasOperatorSteering?.(actor.identity) || local(actor).some((item) => isNew(actor, item))
  const readyRemotely = async (actor: Actor) =>
    (await pending(actor, true)).some((item) => isNew(actor, item))
  const wait = (actor: Actor, timeoutSeconds: number, actionSignal?: AbortSignal) =>
    watch<AgentInboxReply>(actor, {
      actionSignal,
      timeout: { seconds: timeoutSeconds, result: { status: 'timeout' } },
      cancelled: { status: 'cancelled' },
      failed: unavailable('The coordination inbox is unavailable.'),
      ready: () => readyLocally(actor) ? { status: 'ready' } : undefined,
      query: actor === root && session
        ? async () => await readyRemotely(actor) ? { status: 'ready' } : undefined
        : undefined,
    })

  const awaitOwned = (actor: Actor, actionSignal?: AbortSignal) => {
    const outstanding = { outstandingOwned: true } as const
    const hasLiveWork = () => owned(actor).some((job) => !job.retained && !job.outcome)
    if (actionSignal?.aborted) return {}
    // An already arrived completion may have raced the caller's last take.
    if (!hasLiveWork()) return completions(actor).some((item) => isNew(actor, item)) ? outstanding : {}
    return watch<AgentMailboxReply>(actor, {
      actionSignal,
      cancelled: {},
      failed: {},
      ready: () => !hasLiveWork() || readyLocally(actor) ? outstanding : undefined,
      query: actor === root && session
        ? async () => await readyRemotely(actor) ? outstanding : undefined
        : undefined,
    })
  }

  const canAddress = (actor: Actor, destination: Actor) =>
    destination !== actor && destination.identity.rootRunId === actor.identity.rootRunId &&
    (actor === root || destination.parentAgentId === actor.identity.agentId ||
      actor.parentAgentId === destination.identity.agentId ||
      (actor.parentAgentId !== undefined && actor.parentAgentId === destination.parentAgentId))

  const list = async (actor: Actor, after?: string): Promise<AgentInboxReply> => {
    const targets: { address: AgentAddress; label: string; active: boolean }[] = []
    const addLocal = (destination: Actor) => {
      if (!canAddress(actor, destination)) return
      targets.push({
        address: `agent:${destination.identity.agentId}`,
        label: destination.label,
        active: destination.active,
      })
    }
    for (const destination of activeActors) addLocal(destination)
    if (root && !root.active && session) addLocal(root)
    if (actor === root && actor.linkAllowed && session) {
      const view = await session.control({ op: 'snapshot' }, signal)
      for (const peer of view.snapshot?.peers ?? []) {
        if (peer.grants.includes('message') || peer.grants.includes('assign'))
          targets.push({
            address: `session:${peer.id}`,
            label: `${peer.label}${peer.role === 'lead' ? ' (lead)' : ''}${peer.grants.includes('assign') ? ' (assign)' : ''}`,
            active: peer.active ?? false,
          })
      }
    }
    const remaining = targets.filter(({ address }) => after === undefined || address > after)
      .sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0)
    const page = remaining.slice(0, MAX_TARGETS)
    return {
      status: 'ok',
      targets: page,
      ...(remaining.length > page.length ? { nextAfter: page.at(-1)!.address } : {}),
      pendingJobs: owned(actor)
        .filter((job) => !job.outcome)
        .map(({ launch: { jobId, agentType } }) => ({ jobId, label: agentType })),
    }
  }

  const execute = async (
    actor: Actor,
    actionId: string,
    input: AgentInboxInput,
    actionSignal?: AbortSignal,
  ): Promise<AgentInboxReply> => {
    if (input.op === 'list') return list(actor, input.after)
    if (input.op === 'workspace') {
      return options.workspaceJobs?.control(actor.identity, actionId, input.workspace, actionSignal ?? signal, !actor.linkAllowed)
        ?? unavailable('Workspace Jobs are unavailable on this host.')
    }
    if (input.op === 'managed-task') {
      const port = options.managedWorkers
      if (!port || actor !== root || !actor.linkAllowed || !session?.durable || port.leadSessionId !== session.id) return unavailable()
      const scope = actionSignal ? AbortSignal.any([actionSignal, signal]) : signal
      try {
        const owned = await session.control({ op: 'snapshot' }, scope)
        if (!actor.active || scope.aborted || owned.status !== 'ok' || owned.snapshot?.id !== port.leadSessionId || owned.snapshot.role !== 'lead') return unavailable()
        return { status: 'ok', managedTask: await port.execute(input.managedTask, scope, {
          turnId: actor.identity.runId, actorId: actor.identity.agentId, actionId,
        }) }
      } catch { return unavailable('Managed workers are not available for this Lead.') }
    }
    if (input.op === 'task') {
      if (actor !== root || !actor.linkAllowed || !session?.durable) return unavailable()
      const task = input.task
      const command = task.action === 'offer' ? {
        action: 'offer' as const,
        peer: task.to.slice('session:'.length),
        text: task.text,
        requestId: createHash('sha256').update(JSON.stringify([actor.identity.runId, actionId])).digest('hex'),
      } : task
      const reply = await session.control({ op: 'task', command }, actionSignal ?? signal)
      if (reply.status !== 'ok' && reply.status !== 'queued')
        return reply.status === 'full' ? { status: 'full', errorMessage: reply.message } : unavailable(reply.message)
      return { status: reply.status, task: reply.task, tasks: reply.tasks, id: reply.task?.id }
    }
    if (input.op === 'wait')
      return wait(actor, input.timeout_seconds ?? 300, actionSignal)
    if (input.op === 'cancel') {
      const job = jobs.get(input.jobId)
      if (!job || job.owner !== actor) return unavailable()
      const result = job.outcome ? 'too-late' : job.launch.cancel?.()
      if (result === 'too-late') return { status: 'too-late', id: input.jobId }
      if (result === 'requested') return { status: 'queued', id: input.jobId }
      return unavailable()
    }
    const id =
      'mail:' +
      createHash('sha256')
        .update(JSON.stringify([actor.identity.runId, actionId]))
        .digest('hex')
    const replay = sent.get(id)
    if (replay) return replay
    let result: AgentInboxReply
    if (input.to.startsWith('session:')) {
      if (actor !== root || !actor.linkAllowed || !session) return unavailable()
      const relay = await session.sendAgentMail(input.to.slice('session:'.length), {
        id,
        kind: input.kind,
        text: input.text,
      })
      result =
        relay.status === 'queued' || relay.status === 'ok'
          ? { status: 'queued', id }
          : relay.status === 'full'
            ? { status: 'full', errorMessage: relay.message }
            : unavailable(relay.message)
    } else {
      const target = actors.get(input.to.slice('agent:'.length))
      if (
        !target ||
        !canAddress(actor, target) ||
        (!target.active &&
          (input.kind === 'nudge' || target !== root || !session))
      )
        return unavailable()
      const notice: AgentEnvelope = {
        id,
        kind: input.kind,
        from: `agent:${actor.identity.agentId}`,
        label: actor.label,
        text: input.text,
        createdAt: Date.now(),
      }
      if (!(await publish(target, notice, input.kind !== 'nudge')))
        return { status: 'full' }
      result = { status: 'queued', id }
    }
    if (result.status === 'queued') {
      sent.set(id, result)
      if (sent.size > MAX_DEDUPE) sent.delete(sent.keys().next().value!)
    }
    return result
  }

  const releaseObserved = (job: OwnedJob) => {
    if ((job.consumed || !job.owner.active) &&
        (!job.reserved || (job.published && !job.needsDurableAck))) {
      jobs.delete(job.launch.jobId)
    }
  }
  const persist = (job: OwnedJob): Promise<void> => {
    if (!session || !job.reserved || !job.outcome) return Promise.resolve()
    if (job.published && !job.needsDurableAck) return Promise.resolve()
    if (job.persistence) return job.persistence
    const outcome = job.outcome
    job.persistence = Promise.resolve().then(async () => {
      // The reservation remains a recoverable interrupted marker if the host
      // dies. While it is alive, keep retrying the same result even if its
      // actor closed, the run aborted, or the model already used the fallback.
      let retryIn = 25
      while (!job.published || job.needsDurableAck) {
        try {
          if (!job.published) {
            const forModel = job.owner === root && !job.consumed
            job.modelPublicationAttempted ||= forModel
            if (!(await session.publish(outcome, forModel))) throw new Error('Not retained')
            job.published = true
            // Even a failed transport response may have committed a pending
            // entry. ACK it after success if the model used the local copy.
            job.needsDurableAck = job.modelPublicationAttempted && job.consumed === true
          }
          if (job.needsDurableAck) {
            await session.acknowledge([outcome.id])
            job.needsDurableAck = false
          }
        } catch {
          if (retryIn === 25) warn()
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, retryIn)
            timer.unref?.()
          })
          retryIn = Math.min(retryIn * 2, 2_000)
        }
      }
    }).finally(() => {
      job.persistence = undefined
      releaseObserved(job)
      // An ACK can arrive after the loop exits but before this cleanup runs.
      if (job.needsDurableAck) void persist(job)
    })
    return job.persistence
  }

  const receive: AgentMailboxFn = async (request) => {
    const actor = get(request.actor)
    if (!actor) return {}
    if (request.op === 'closed') {
      actor.active = false
      activeActors.delete(actor)
      const abandoned = [...actor.mail.values()]
      actor.mail.clear()
      actor.offered.clear()
      if (!signal.aborted) for (const item of abandoned) {
        if (item.kind === 'nudge' || item.id.startsWith('undelivered:') || !item.from.startsWith('agent:')) continue
        const sender = actors.get(item.from.slice('agent:'.length))
        if (!sender?.active) continue
        const receipt: AgentEnvelope = {
          id: `undelivered:${item.id}`, kind: 'blocker',
          from: `agent:${actor.identity.agentId}`, label: actor.label,
          text: `The recipient ended its turn before acknowledging ${item.id}. Do not assume it received your ${item.kind}.`,
          createdAt: Date.now(),
        }
        void publish(sender, receipt, true).then((accepted) => { if (!accepted) warn() }, warn)
      }
      const liveWork: Promise<void>[] = []
      if (options.workspaceJobs) liveWork.push(options.workspaceJobs.closeActor(actor.identity))
      for (const job of owned(actor)) {
        if (job.outcome) releaseObserved(job)
        else if (!job.retained) {
          job.launch.cancel?.()
          liveWork.push(job.settled.promise)
        }
      }
      changed()
      // Hard limits and generator returns cannot re-enter inference to consume
      // mail. Cancel and join actual child settlement before releasing live custody.
      await Promise.all(liveWork)
      return {}
    }
    if (!actor.active || signal.aborted) return {}
    if (request.op === 'await-owned') return awaitOwned(actor, request.signal)
    if (request.op === 'capabilities') {
      const role =
        actor === root && actor.linkAllowed
          ? (await session?.control({ op: 'snapshot' }, signal))?.snapshot?.role
          : undefined
      return { enabled: true, role }
    }
    if (request.op === 'take') {
      const messages = await read(actor)
      for (const item of messages) actor.offered.add(item.id)
      return { messages }
    }
    if (request.op === 'ack') {
      const ids = request.ids.filter((id) => actor.offered.delete(id))
      const completionJobs = new Map(owned(actor).map((job) => [job.outcome?.id, job]))
      const external = []
      for (const id of ids) {
        actor.mail.delete(id)
        actor.acknowledged.add(id)
        const job = completionJobs.get(id)
        if (!job) external.push(id)
        else {
          job.consumed = true
          if (actor === root && job.published) {
            job.needsDurableAck = true
            void persist(job)
          }
          releaseObserved(job)
        }
      }
      while (actor.acknowledged.size > MAX_DEDUPE)
        actor.acknowledged.delete(actor.acknowledged.values().next().value!)
      if (actor === root && external.length) {
        try {
          await session?.acknowledge(external)
        } catch {
          warn()
        }
      }
      return {}
    }
    if (request.op !== 'tool') return {}
    const input = agentInboxInputSchema.safeParse(request.input)
    if (
      !input.success ||
      request.signal?.aborted ||
      !options.authorizeTool(actor.identity, request.actionId, input.data)
    )
      return { toolReply: unavailable() }
    return {
      toolReply: await execute(
        actor,
        request.actionId,
        input.data,
        request.signal,
      ),
    }
  }

  const onBackgroundLifecycle = async (
    event: BackgroundAgentLifecycle,
  ): Promise<boolean | undefined> => {
    const owner = get(event.parent)
    if (!owner) return
    if (event.state === 'launched') {
      if (!owner.active || signal.aborted) throw new Error('The parent inbox is no longer active.')
      if (jobs.has(event.jobId) || jobs.size >= MAX_OWNED_COMPLETIONS) {
        throw new Error('The completion inbox is full. Read older outcomes or use a joined spawn.')
      }
      const job: OwnedJob = {
        owner,
        launch: event,
        settled: Promise.withResolvers(),
        reserved: false,
        retained: false,
        fallback: {
          id: `completion:${event.jobId}`,
          kind: 'completion',
          from: `agent:${event.agentId}`,
          label: event.agentType.slice(0, 128),
          text: 'No joined worker receipt was retained. Do not assume the work finished.',
          createdAt: Date.now(),
          completion: { jobId: event.jobId, status: 'interrupted' },
        },
      }
      jobs.set(event.jobId, job)
      if (session?.durable) {
        try {
          await session.recordLaunch(job.fallback)
          job.reserved = true
          // Root notices can be replayed to a successor turn. A worker has
          // no successor inbox: its durable row is inspection-only.
          job.retained = options.retainRootJobs !== false && owner === root && owner.active && !signal.aborted
        } catch {
          warn()
          jobs.delete(event.jobId)
          job.settled.resolve()
          changed()
          throw new Error(
            'Detached launch refused: the durable inbox could not reserve a receipt. Read older notices or use a joined spawn.',
          )
        }
      }
      changed()
      return job.retained
    }
    const job = jobs.get(event.jobId)
    if (!job || job.owner !== owner || job.launch.agentId !== event.agentId) return
    if (!job.outcome) {
      job.outcome = event.outcome ?? job.fallback
      job.settled.resolve()
      releaseObserved(job)
      changed()
    }
    await persist(job)
    return undefined
  }

  return {
    open(identity: ExecutionActor, label: string, linkAllowed: boolean, parentAgentId?: string) {
      if (signal.aborted || actors.has(identity.agentId)) return
      const actor: Actor = {
        identity,
        label: label.slice(0, 128),
        active: true,
        linkAllowed,
        parentAgentId: isRoot(identity) ? undefined : (parentAgentId ?? root?.identity.agentId),
        mail: new Map(),
        offered: new Set(),
        acknowledged: new Set(),
      }
      actors.set(identity.agentId, actor)
      activeActors.add(actor)
      if (isRoot(identity)) root = actor
      changed()
    },
    receive,
    onOperatorSteering: changed,
    onBackgroundLifecycle,
  }
}
