import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto'

import { z } from 'zod/v4'

import {
  MAX_COORDINATION_TASKS,
  MAX_COORDINATION_TASK_TITLE,
  coordinationTaskCommandSchema,
  coordinationTaskOfferSchema,
  coordinationTaskRunSchema,
  coordinationTaskViewSchema,
  type CoordinationTaskCommand,
  type CoordinationTaskReply,
  type CoordinationTaskRun,
  type CoordinationTaskView,
} from '@codebuff/common/types/coordination-tasks'

export const MAX_COORDINATION_TASKS_PER_WORKER = 8

const isPending = ({ status }: CoordinationTaskView) =>
  status === 'offered' || status === 'accepted'
const isActive = ({ status }: CoordinationTaskView) =>
  status === 'running' || status === 'cancelling'
const isTerminal = (task: CoordinationTaskView) =>
  !isPending(task) && !isActive(task)

export const coordinationTaskEntrySchema = coordinationTaskViewSchema
  .extend({
    requestId: coordinationTaskOfferSchema.shape.requestId,
    text: coordinationTaskOfferSchema.shape.text,
    tokenDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    noticeAcknowledged: z.literal(true).optional(),
  })
  .refine((task) => {
    if (task.lead === task.worker || task.updatedAt < task.createdAt)
      return false
    if (!isTerminal(task)) {
      return (
        task.summary === undefined &&
        task.noticeAcknowledged === undefined &&
        isActive(task) === (task.tokenDigest !== undefined)
      )
    }
    // Host interruption and cancellation before claim have no worker proof.
    return (
      task.tokenDigest !== undefined ||
      task.status === 'cancelled' ||
      task.status === 'interrupted'
    )
  }, 'Inconsistent coordination task entry')
export type CoordinationTaskEntry = z.infer<typeof coordinationTaskEntrySchema>

const participants = ({ lead, worker }: CoordinationTaskEntry) => [lead, worker]
const isParticipant = (
  { lead, worker }: CoordinationTaskEntry,
  actor: string,
) => actor === lead || actor === worker

function view(task: CoordinationTaskEntry): CoordinationTaskView {
  const { id, lead, worker, status, title, createdAt, updatedAt, summary } =
    task
  return {
    id,
    lead,
    worker,
    status,
    title,
    createdAt,
    updatedAt,
    ...(summary !== undefined && { summary }),
  }
}

function makeTitle(text: string): string {
  const title = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim() || 'Task'
  if (title.length <= MAX_COORDINATION_TASK_TITLE) return title
  const prefix = title.slice(0, MAX_COORDINATION_TASK_TITLE - 1)
  return `${prefix.replace(/[\uD800-\uDBFF]$/u, '')}…`
}

const digest = (token: string) => createHash('sha256').update(token).digest()
const hasProof = (task: CoordinationTaskEntry, token: string) =>
  task.tokenDigest !== undefined &&
  coordinationTaskRunSchema.shape.token.safeParse(token).success &&
  timingSafeEqual(Buffer.from(task.tokenDigest, 'hex'), digest(token))

/** A task reserves the worker's seat until it joins or is interrupted. */
export function matchesCoordinationTaskCustody(
  entries: readonly CoordinationTaskEntry[],
  actor: string,
  custody?: { id: string; token: string },
): boolean {
  const active = entries.find((task) => task.worker === actor && isActive(task))
  if (!custody) return active === undefined
  return (
    active?.status === 'running' &&
    active.id === custody.id &&
    hasProof(active, custody.token)
  )
}

// Reserve room for exactly one offer. At the per-worker limit only a terminal
// receipt from that worker can free the necessary slot (including at host cap).
function oldestEvictableIndex(
  entries: readonly CoordinationTaskEntry[],
  worker: string,
): number | undefined {
  const count = entries.filter((task) => task.worker === worker).length
  if (
    count > MAX_COORDINATION_TASKS_PER_WORKER ||
    entries.length > MAX_COORDINATION_TASKS
  )
    return undefined
  const workerFull = count === MAX_COORDINATION_TASKS_PER_WORKER
  if (!workerFull && entries.length < MAX_COORDINATION_TASKS) return -1

  let oldest: number | undefined
  entries.forEach((task, index) => {
    if (
      isTerminal(task) &&
      task.noticeAcknowledged === true &&
      (!workerFull || task.worker === worker) &&
      (oldest === undefined || task.updatedAt < entries[oldest].updatedAt)
    )
      oldest = index
  })
  return oldest
}

type Context = {
  actor: string
  role: 'lead' | 'orchestrator'
  canAssign: (lead: string, worker: string) => boolean
  isLive?: () => boolean
  now: number
  newId?: () => string
}

type Result = {
  entries: readonly CoordinationTaskEntry[]
  reply: CoordinationTaskReply
  notify: readonly string[]
}

/** The host must commit changed entries before sending replies or signals. */
export function applyCoordinationTaskCommand(
  entries: readonly CoordinationTaskEntry[],
  request: CoordinationTaskCommand,
  { actor, role, canAssign, isLive, now, newId = randomUUID }: Context,
): Result {
  const unchanged = (reply: CoordinationTaskReply): Result => ({
    entries,
    reply,
    notify: [],
  })
  const denied = () => unchanged({ status: 'denied' })
  const parsed = coordinationTaskCommandSchema.safeParse(request)
  if (!parsed.success) return denied()
  const command = parsed.data

  if (command.action === 'list') {
    const tasks = entries
      .filter((task) => isParticipant(task, actor))
      .reverse() // Appended offers with equal timestamps still list newest first.
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(view)
    return unchanged({ status: 'ok', tasks })
  }

  if (command.action === 'offer') {
    const { peer: worker, requestId, text } = command
    if (role !== 'lead' || actor === worker || !canAssign(actor, worker))
      return denied()
    const existing = entries.find(
      (task) => task.lead === actor && task.requestId === requestId,
    )
    if (existing) {
      return existing.worker === worker && existing.text === text
        ? unchanged({ status: 'queued', task: view(existing) })
        : denied()
    }
    const oldest = oldestEvictableIndex(entries, worker)
    if (oldest === undefined)
      return unchanged({
        status: 'full',
        message:
          'Assignment capacity reached. Acknowledge a terminal result before offering more work.',
      })
    const id = newId()
    const offered = coordinationTaskEntrySchema.safeParse({
      id,
      lead: actor,
      worker,
      status: 'offered',
      title: makeTitle(text),
      text,
      requestId,
      createdAt: now,
      updatedAt: now,
    })
    if (!offered.success || entries.some((task) => task.id === id))
      return unchanged({ status: 'unavailable' })
    const next = offered.data
    const evicted = entries[oldest]
    return {
      entries: [...entries.filter((_, index) => index !== oldest), next],
      reply: { status: 'queued', task: view(next) },
      notify: evicted
        ? [...new Set([...participants(next), ...participants(evicted)])]
        : participants(next),
    }
  }

  const index = entries.findIndex((task) => task.id === command.id)
  const task = entries[index]
  if (!task || !isParticipant(task, actor)) return denied()
  const current = () => unchanged({ status: 'ok', task: view(task) })
  const change = (
    updated: CoordinationTaskEntry,
    taskRun?: CoordinationTaskRun,
  ): Result => ({
    entries: entries.map((entry, i) => (i === index ? updated : entry)),
    reply: { status: 'ok', task: view(updated), ...(taskRun && { taskRun }) },
    notify: participants(updated),
  })
  const updatedAt = Math.max(task.updatedAt, now)

  switch (command.action) {
    case 'status':
      return current()
    case 'detail':
      return unchanged({
        status: 'ok',
        task: view(task),
        taskPrompt: task.text,
      })
    case 'archive':
      if (actor !== task.lead || !isTerminal(task)) return denied()
      return task.noticeAcknowledged
        ? current()
        : change({ ...task, noticeAcknowledged: true })
    case 'cancel': {
      if (isPending(task))
        return change({ ...task, status: 'cancelled', updatedAt })
      if (task.status === 'running')
        return change({ ...task, status: 'cancelling', updatedAt })
      return current()
    }
    case 'accept':
      if (actor !== task.worker) return denied()
      if (task.status === 'accepted') return current()
      return task.status === 'offered'
        ? change({ ...task, status: 'accepted', updatedAt })
        : denied()
    case 'claim': {
      if (
        actor !== task.worker ||
        task.status !== 'accepted' ||
        !canAssign(task.lead, actor)
      )
        return denied()
      if (!matchesCoordinationTaskCustody(entries, actor) || isLive?.())
        return unchanged({ status: 'unavailable' })
      const token = randomBytes(32).toString('hex')
      return change(
        {
          ...task,
          tokenDigest: digest(token).toString('hex'),
          status: 'running',
          updatedAt,
        },
        { token, prompt: task.text },
      )
    }
    case 'finish': {
      const { token, outcome, summary } = command
      if (actor !== task.worker || !hasProof(task, token)) return denied()
      if (!isActive(task)) {
        // Only the original joined receipt can be retried. No proof is kept
        // when the host, rather than the worker, settles an interruption.
        return task.status === outcome && task.summary === summary
          ? current()
          : denied()
      }
      return change({
        ...task,
        status: outcome,
        updatedAt,
        ...(summary !== undefined && { summary }),
      })
    }
  }
}

function updateTasks(
  entries: readonly CoordinationTaskEntry[],
  update: (task: CoordinationTaskEntry) => CoordinationTaskEntry,
): readonly CoordinationTaskEntry[] {
  let next: CoordinationTaskEntry[] | undefined
  entries.forEach((task, index) => {
    const updated = update(task)
    if (updated !== task) {
      next ??= entries.slice()
      next[index] = updated
    }
  })
  return next ?? entries
}

/** Recovery/seat loss invalidates active claims; no prompt is replayed. */
export function interruptCoordinationTasks(
  entries: readonly CoordinationTaskEntry[],
  now: number,
  worker?: string,
): readonly CoordinationTaskEntry[] {
  return updateTasks(entries, (task) => {
    if (!isActive(task) || (worker !== undefined && task.worker !== worker))
      return task
    const { tokenDigest: _tokenDigest, ...rest } = task
    return {
      ...rest,
      status: 'interrupted',
      updatedAt: Math.max(task.updatedAt, now),
    }
  })
}

/** After commit, the host requests cancellation only for newly cancelling IDs. */
export function revokeCoordinationTasks(
  entries: readonly CoordinationTaskEntry[],
  now: number,
  left: string,
  right: string,
): readonly CoordinationTaskEntry[] {
  return updateTasks(entries, (task) => {
    const { lead, worker } = task
    if (
      !(
        (lead === left && worker === right) ||
        (lead === right && worker === left)
      )
    )
      return task
    if (!isPending(task) && task.status !== 'running') return task
    return {
      ...task,
      status: task.status === 'running' ? 'cancelling' : 'cancelled',
      updatedAt: Math.max(task.updatedAt, now),
    }
  })
}
