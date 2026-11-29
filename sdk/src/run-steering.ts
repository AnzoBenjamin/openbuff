import type {
  ReceiveRunSteering,
  RunSteeringMessage,
} from '@codebuff/common/types/contracts/agent-runtime'
import type {
  AgentCompletionStatus,
  DetachedWorkerIdentity,
} from '@codebuff/common/types/agent-coordination'
import type { ExecutionActor } from '@codebuff/common/types/contracts/client'

export type RunSteeringReceipt =
  | {
      status: 'queued'
      id: string
      /** 'applied' means included in a completed inference step, not obeyed by the model. */
      settled: Promise<'applied' | 'not-delivered'>
    }
  | { status: 'rejected'; reason: 'unavailable' | 'invalid-text' | 'full' }

export type RunSteering = Readonly<{
  /** Omit agentId to address the root. Child IDs are live instance IDs. */
  send(message: { text: string; agentId?: string }): RunSteeringReceipt
  canSend(agentId?: string): boolean
}>

export type RunSteeringGuard = () => boolean | Promise<boolean>

const guardedSends = new WeakMap<
  RunSteering,
  (
    text: string,
    agentId: string | undefined,
    allowed: RunSteeringGuard,
  ) => RunSteeringReceipt
>()

const steeringObservers = new WeakMap<RunSteering, Set<() => void>>()

export type DetachedWorkerActivity = Readonly<
  DetachedWorkerIdentity & {
    active: boolean
    steerable: boolean
    outcome?: AgentCompletionStatus
    text?: string
    truncated?: boolean
  }
>
const detachedViews = new WeakMap<RunSteering, () => DetachedWorkerActivity[]>()

export function readDetachedWorkers(
  handle: RunSteering,
): readonly DetachedWorkerActivity[] {
  return detachedViews.get(handle)?.() ?? []
}

export function watchRunSteering(
  handle: RunSteering,
  listener: () => void,
): () => void {
  const observers = steeringObservers.get(handle) ?? new Set()
  steeringObservers.set(handle, observers)
  observers.add(listener)
  return () => observers.delete(listener)
}

export function sendGuardedRunSteering(
  handle: RunSteering,
  text: string,
  agentId: string | undefined,
  allowed: RunSteeringGuard,
): RunSteeringReceipt {
  return (
    guardedSends.get(handle)?.(text, agentId, allowed) ??
    rejected('unavailable')
  )
}

type Pending = {
  message: RunSteeringMessage
  taken: boolean
  authorized?: true
  allowed?: RunSteeringGuard
  checking?: true
  resolve: (result: 'applied' | 'not-delivered') => void
}

type Destination = {
  actor: ExecutionActor
  pending: Map<string, Pending>
}

const MAX_TEXT_LENGTH = 4096
const MAX_TARGET_PENDING = 8
const MAX_RUN_PENDING = 32

const states = new WeakMap<RunSteering, { accept?: RunSteering }>()

/** A single-use run handle; an exactly retained worker can outlive its parent. */
export function createRunSteering(): RunSteering {
  const state: { accept?: RunSteering } = {}
  const handle: RunSteering = Object.freeze({
    send: (message) => state.accept?.send(message) ?? rejected('unavailable'),
    canSend: (agentId) => state.accept?.canSend(agentId) ?? false,
  })
  states.set(handle, state)
  return handle
}

function rejected(
  reason: Extract<RunSteeringReceipt, { status: 'rejected' }>['reason'],
): RunSteeringReceipt {
  return { status: 'rejected', reason }
}

export function bindRunSteering(
  handle: RunSteering | undefined,
  signal: AbortSignal,
  notify?: () => void,
) {
  const state = handle && states.get(handle)
  if (!handle || !state) return undefined
  states.delete(handle)
  if (signal.aborted) return undefined

  const destinations = new Map<string, Destination>()
  const workers = new Map<
    string,
    {
      identity: DetachedWorkerIdentity
      active: boolean
      outcome?: AgentCompletionStatus
      text?: string
      truncated?: boolean
    }
  >()
  let textNotification: ReturnType<typeof setTimeout> | undefined
  const workerIsActive = (id: string) => workers.get(id)?.active === true
  detachedViews.set(handle, () =>
    [...workers.values()].map(
      ({ identity, active, outcome, text, truncated }) => ({
        ...identity,
        active,
        steerable: active && destinations.has(identity.agentId),
        ...(outcome ? { outcome } : {}),
        ...(text ? { text } : {}),
        ...(truncated ? { truncated } : {}),
      }),
    ),
  )
  let turnEnded = false
  let rootId: string | undefined
  let pendingCount = 0
  let closed = false
  const destinationFor = (agentId = rootId) =>
    agentId === undefined ? undefined : destinations.get(agentId)
  const changedTargets = () => {
    for (const observer of steeringObservers.get(handle) ?? []) {
      try {
        observer()
      } catch {
        /* Projection is not run authority. */
      }
    }
  }
  const finish = (agentId: string) => {
    const destination = destinations.get(agentId)
    if (!destination) return
    destinations.delete(agentId)
    pendingCount -= destination.pending.size
    for (const item of destination.pending.values())
      item.resolve('not-delivered')
    changedTargets()
  }
  const close = () => {
    if (closed) return
    closed = true
    if (textNotification) clearTimeout(textNotification)
    for (const worker of workers.values()) {
      if (!worker.active) continue
      worker.active = false
      worker.outcome ??= 'interrupted'
    }
    state.accept = undefined
    guardedSends.delete(handle)
    signal.removeEventListener('abort', close)
    for (const agentId of destinations.keys()) finish(agentId)
    changedTargets()
  }
  const closeIfJoined = () => {
    if (turnEnded && ![...workers.values()].some((worker) => worker.active))
      close()
  }
  signal.addEventListener('abort', close, { once: true })
  const queue = (
    text: string,
    agentId?: string,
    allowed?: RunSteeringGuard,
  ): RunSteeringReceipt => {
    const destination = destinationFor(agentId)
    if (!destination) return rejected('unavailable')
    if (
      typeof text !== 'string' ||
      text.length > MAX_TEXT_LENGTH ||
      !text.trim()
    )
      return rejected('invalid-text')
    if (
      destination.pending.size >= MAX_TARGET_PENDING ||
      pendingCount >= MAX_RUN_PENDING
    )
      return rejected('full')
    const id = crypto.randomUUID()
    const message = Object.freeze({ id, text })
    let resolve!: Pending['resolve']
    const settled = new Promise<'applied' | 'not-delivered'>((settle) => {
      resolve = settle
    })
    destination.pending.set(id, { message, resolve, taken: false, allowed })
    pendingCount++
    notify?.()
    return { status: 'queued', id, settled }
  }
  guardedSends.set(handle, (text, agentId, allowed) =>
    queue(text, agentId, allowed),
  )
  state.accept = {
    canSend: (agentId) => !!destinationFor(agentId),
    send: ({ text, agentId }) => queue(text, agentId),
  }

  const receive: ReceiveRunSteering = ({ actor, ...request }) => {
    const destination = destinations.get(actor.agentId)
    if (
      !destination ||
      destination.actor.runId !== actor.runId ||
      destination.actor.rootRunId !== actor.rootRunId
    )
      return []
    if (request.kind === 'closed') {
      finish(actor.agentId)
      return []
    }
    if (request.kind === 'applied') {
      for (const id of request.ids) {
        const item = destination.pending.get(id)
        if (!item?.authorized) continue
        destination.pending.delete(id)
        pendingCount--
        item.resolve('applied')
      }
      return []
    }
    const authorizing = request.kind === 'authorize'
    const offeredIds = authorizing ? new Set(request.ids) : undefined
    const batch: RunSteeringMessage[] = []
    const accept = (id: string, item: Pending, okay: boolean) => {
      delete item.checking
      if (
        destinations.get(actor.agentId) !== destination ||
        destination.pending.get(id) !== item
      )
        return
      if (!okay) {
        destination.pending.delete(id)
        pendingCount--
        item.resolve('not-delivered')
      } else {
        item.taken = true
        if (authorizing) item.authorized = true
        batch.push(item.message)
      }
    }
    const checking: Promise<void>[] = []
    for (const [id, item] of destination.pending) {
      if (
        item.checking || item.taken !== authorizing ||
        (offeredIds !== undefined && !offeredIds.has(id))
      ) continue
      let allowed: boolean | Promise<boolean>
      try {
        allowed = item.allowed?.() ?? true
      } catch {
        allowed = false
      }
      if (typeof allowed === 'boolean') accept(id, item, allowed)
      else {
        item.checking = true
        checking.push(
          Promise.resolve(allowed).then(
            (okay) => accept(id, item, okay),
            () => accept(id, item, false),
          ),
        )
      }
    }
    const order = new Map(
      [...destination.pending.keys()].map((id, index) => [id, index]),
    )
    return checking.length
      ? Promise.all(checking).then(() =>
          batch.sort((a, b) => order.get(a.id)! - order.get(b.id)!),
        )
      : batch
  }

  return {
    open(actor: ExecutionActor) {
      if (
        closed ||
        destinations.has(actor.agentId) ||
        (turnEnded && !workerIsActive(actor.agentId))
      )
        return
      if (actor.runId === actor.rootRunId) rootId = actor.agentId
      destinations.set(actor.agentId, {
        actor: { ...actor },
        pending: new Map(),
      })
      changedTargets()
    },
    retainDetached(
      identity: DetachedWorkerIdentity,
      settled: Promise<unknown>,
    ) {
      if (
        closed ||
        workers.has(identity.agentId) ||
        rootId === identity.agentId
      )
        return
      if (workers.size >= 32) {
        const archive = [...workers].find(([, record]) => !record.active)
        if (archive) workers.delete(archive[0])
      }
      const record = {
        identity: { ...identity },
        active: true,
        outcome: undefined as AgentCompletionStatus | undefined,
      }
      workers.set(identity.agentId, record)
      const join = () => {
        if (!record.active) return
        record.active = false
        record.outcome ??= 'interrupted'
        finish(identity.agentId)
        changedTargets()
        closeIfJoined()
      }
      void settled.then(join, join)
      changedTargets()
    },
    recordDetachedText(agentId: string, chunk: string) {
      const record = workers.get(agentId)
      if (!record?.active || !chunk) return
      const limit = 8 * 1024
      const previous = record.text ?? ''
      record.truncated ||= previous.length + chunk.length > limit
      record.text = (previous + chunk.slice(-limit)).slice(-limit)
      if (textNotification === undefined) {
        textNotification = setTimeout(() => {
          textNotification = undefined
          changedTargets()
        }, 60)
        textNotification.unref?.()
      }
    },
    recordDetachedOutcome(agentId: string, outcome: AgentCompletionStatus) {
      const record = workers.get(agentId)
      if (!record?.active) return
      record.active = false
      record.outcome = outcome
      finish(agentId)
      changedTargets()
      closeIfJoined()
    },
    finishTurn() {
      if (closed || turnEnded) return
      turnEnded = true
      for (const id of destinations.keys()) if (!workerIsActive(id)) finish(id)
      closeIfJoined()
    },
    receive,
    hasQueued(agentId: string) {
      const destination = destinations.get(agentId)
      return (
        destination !== undefined &&
        [...destination.pending.values()].some(
          (item) => !item.taken && !item.checking,
        )
      )
    },
    steerFromLinkedOperator: (text: string, allowed?: RunSteeringGuard) =>
      queue(text, undefined, allowed),
    finish,
    close,
  }
}
