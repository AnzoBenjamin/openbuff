import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, sep } from 'node:path'

import { RequestError } from '@agentclientprotocol/sdk'
import {
  MAX_COORDINATION_BATCH,
  MAX_COORDINATION_TEXT,
} from '@codebuff/common/types/agent-coordination'
import {
  MAX_COORDINATION_TASKS,
  coordinationTaskCommandSchema,
  coordinationTaskRunSchema,
  coordinationTaskViewSchema,
} from '@codebuff/common/types/coordination-tasks'
import { OPENBUFF_ACP_NS } from '@codebuff/common/protocol/acp-ext-v1'
import { backgroundSettlementPersistenceSchema } from '@codebuff/common/types/background-settlement'
import { runOutcomeSchema } from '@codebuff/common/types/run-outcome'
import z from 'zod/v4'

import type {
  CoordinationHost,
  CoordinationPort,
} from '../coordination-session'
import type {
  AgentAddress,
  CoordinationControlReply,
} from '@codebuff/common/types/agent-coordination'

import type { ServedActorActivity } from '../../serve/actor-activity'

export const COORDINATION_METHOD = '_openbuff.dev/coordination'
export const COORDINATION_CANCEL_WAIT = '_openbuff.dev/coordination/cancel-wait'
// Legacy session/load can otherwise register an arbitrary id through its journal
// fallback. Reserve these server-minted ids even on transports without the host.
export const COORDINATION_SESSION_PREFIX = 'openbuff-coordination-'
export const COORDINATION_INIT_META = { [OPENBUFF_ACP_NS]: { coordination: 1 } }
export const COORDINATION_TASKS_INIT_META = {
  [OPENBUFF_ACP_NS]: { coordination: 1, coordinationTasks: 1 },
}

type ServedMailboxIdentity = { sessionId: string; label: string; cwd: string }

export type StagedServedMailbox = {
  port: CoordinationPort
  /** Keep this port after local admission. Synchronous and non-throwing. */
  retain(): void
  /** Release an unadmitted stage, without deleting any established mailbox. */
  release(): void | Promise<void>
}

/** Listener-scoped mailbox access; ACP ownership and turns remain local. */
export type ServedMailboxAuthority = {
  ready(): Promise<void>
  open(input: ServedMailboxIdentity): Promise<CoordinationPort>
  /** Prepare new identities without committing durable remote state. */
  stage?(input: ServedMailboxIdentity, signal: AbortSignal): Promise<StagedServedMailbox>
  /** Release this listener's mailbox clients, not the shared relay server. */
  close(): void | Promise<void>
}

const mailboxUnavailable = () =>
  new RequestError(-32603, 'The coordination mailbox is unavailable.')

/** An abandoned stage must release its port even if open completes after cancellation. */
export function releaseServedMailbox(stage: StagedServedMailbox): void {
  try {
    void Promise.resolve(stage.release()).catch(() => {})
  } catch {
    // Do not let port cleanup hide the admission failure or leak host errors.
  }
}

function awaitMailbox<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
  discard?: (value: T) => void,
): Promise<T> {
  if (signal.aborted) return Promise.reject(mailboxUnavailable())
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(mailboxUnavailable())
    signal.addEventListener('abort', onAbort, { once: true })
    void Promise.resolve().then(() => {
      signal.throwIfAborted()
      return operation()
    }).then((value) => {
      if (signal.aborted) discard?.(value)
      else resolve(value)
    }, () => reject(mailboxUnavailable())).finally(() => {
      signal.removeEventListener('abort', onAbort)
    })
  })
}

export async function awaitMailboxReady(authority: ServedMailboxAuthority, signal: AbortSignal): Promise<void> {
  await awaitMailbox(() => authority.ready(), signal)
}

export async function openServedMailbox(
  authority: ServedMailboxAuthority,
  input: ServedMailboxIdentity,
  signal: AbortSignal,
): Promise<CoordinationPort> {
  const port = await awaitMailbox(() => authority.open(input), signal)
  if (port.id !== input.sessionId) throw mailboxUnavailable()
  return port
}

export async function stageServedMailbox(
  authority: ServedMailboxAuthority,
  input: ServedMailboxIdentity,
  signal: AbortSignal,
): Promise<StagedServedMailbox> {
  if (!authority.stage) {
    // Compatibility for injected authorities that open an already reversible or
    // ephemeral port. Durable authorities must implement staged admission.
    const port = await openServedMailbox(authority, input, signal)
    return { port, retain() {}, release() {} }
  }
  const stage = await awaitMailbox(() => authority.stage!(input, signal), signal, releaseServedMailbox)
  if (stage.port.id === input.sessionId) return stage
  releaseServedMailbox(stage)
  throw mailboxUnavailable()
}

const ownerProofSchema = z.string().regex(/^[0-9a-f]{64}$/)
const proofMetadata = z.strictObject({ ownerProof: ownerProofSchema })
const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !!value.trim())
const role = z.enum(['orchestrator', 'lead'])
const kind = z.enum(['nudge', 'handoff', 'blocker'])
const grant = z.enum(['observe', 'message', 'steer', 'assign'])
const text = z.string().max(MAX_COORDINATION_TEXT)
const outboundText = text.refine((value) => !!value.trim())
const code = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/)
const revision = z.number().int().nonnegative()

// Check lengths before validating array members so oversized arrays cannot
// amplify validation work or allocate per-element errors.
const items = <T extends z.ZodType>(element: T, max: number) =>
  z
    .custom<unknown[]>((value) => Array.isArray(value) && value.length <= max)
    .pipe(z.array(element))
const grants = items(grant, 4).refine(
  (value) => value.length > 0 && new Set(value).size === value.length,
)

export const coordinationControlSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('snapshot') }),
  z.strictObject({ op: z.literal('wait'), revision }),
  z.strictObject({ op: z.literal('invite'), grants }),
  z.strictObject({ op: z.literal('link'), code }),
  z.strictObject({ op: z.literal('unlink'), peer: id }),
  z.strictObject({
    op: z.literal('read'),
    ids: items(id, MAX_COORDINATION_BATCH),
  }),
  z.strictObject({ op: z.literal('send'), peer: id, kind, text: outboundText }),
  z.strictObject({ op: z.literal('steer'), peer: id, text: outboundText }),
  z.strictObject({ op: z.literal('role'), role }),
  z.strictObject({ op: z.literal('task'), command: coordinationTaskCommandSchema }),
])
export const coordinationParamsSchema = z.strictObject({
  sessionId: id,
  request: coordinationControlSchema,
})

const tasks = items(coordinationTaskViewSchema, MAX_COORDINATION_TASKS)
export const coordinationReplySchema = z.strictObject({
  status: z.enum([
    'ok',
    'unavailable',
    'denied',
    'full',
    'queued',
    'not-delivered',
    'applied',
  ]),
  message: text.optional(),
  code: code.optional(),
  task: coordinationTaskViewSchema.optional(),
  tasks: tasks.optional(),
  taskPrompt: outboundText.optional(),
  taskRun: coordinationTaskRunSchema.optional(),
  snapshot: z
    .strictObject({
      id,
      label: id,
      role,
      revision,
      peers: items(
        z.strictObject({
          id,
          label: id,
          role,
          grants,
          active: z.boolean().optional(),
        }),
        128,
      ),
      inbox: items(
        z.strictObject({
          id,
          label: id,
          text,
          kind: z.enum(['nudge', 'handoff', 'blocker', 'completion']),
          from: z.custom<AgentAddress>(
            (value) =>
              typeof value === 'string' &&
              value.length <= 264 &&
              /^(agent|session):/.test(value) &&
              id.safeParse(value.slice(value.indexOf(':') + 1)).success,
          ),
          createdAt: z.number().nonnegative(),
          read: z.boolean(),
          sequence: z.number().int().positive(),
          completion: z
            .strictObject({
              jobId: id,
              status: z.enum([
                'completed',
                'partial',
                'failed',
                'cancelled',
                'interrupted',
                'cleanup-unconfirmed',
              ]),
              termination: runOutcomeSchema.shape.termination.optional(),
              settlementPersistence: backgroundSettlementPersistenceSchema.optional(),
              childRunId: id.optional(),
              truncated: z.literal(true).optional(),
            })
            .optional(),
        }),
        MAX_COORDINATION_BATCH,
      ),
      tasks: tasks.optional(),
    })
    .optional(),
}) satisfies z.ZodType<CoordinationControlReply>

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function openbuffMetadata(meta: unknown): Record<string, unknown> | undefined {
  return record(record(meta)?.[OPENBUFF_ACP_NS])
}
function coordinationMeta(meta: unknown): unknown {
  return openbuffMetadata(meta)?.coordination
}

export const offersCoordination = (meta: unknown): boolean =>
  coordinationMeta(meta) === 1
export const offersCoordinationTasks = (meta: unknown): boolean =>
  offersCoordination(meta) && openbuffMetadata(meta)?.coordinationTasks === 1
export const coordinationTaskIdSchema = id
export const readCoordinationTaskId = (meta: unknown): unknown =>
  openbuffMetadata(meta)?.coordinationTaskId
export const coordinationTaskPromptMeta = (coordinationTaskId: string) => ({
  [OPENBUFF_ACP_NS]: { coordinationTaskId },
})

/** Keep old strict ACP reply schemas usable even after task-enabled peers link. */
export function legacyCoordinationReply(reply: CoordinationControlReply): CoordinationControlReply {
  const { task: _task, tasks: _tasks, taskRun: _taskRun, snapshot, ...base } = reply
  if (!snapshot) return base
  const { tasks: _snapshotTasks, peers, ...mail } = snapshot
  return {
    ...base,
    snapshot: {
      ...mail,
      peers: peers.flatMap((peer) => {
        const grants = peer.grants.filter((grant) => grant !== 'assign')
        return grants.length ? [{ ...peer, grants }] : []
      }),
    },
  }
}
export const hasCoordinationMeta = (meta: unknown): boolean =>
  coordinationMeta(meta) !== undefined
export const makeOwnerProof = (): string => randomBytes(32).toString('hex')
export const ownerProofMeta = (ownerProof: string) => ({
  [OPENBUFF_ACP_NS]: { coordination: { ownerProof } },
})
export const readOwnerProof = (meta: unknown): string | undefined =>
  proofMetadata.safeParse(coordinationMeta(meta)).data?.ownerProof

export function ownerProofDigest(cwd: string, proof: string): string {
  // The persisted digest binds the proof to the validated workspace, including
  // across host restarts. Neither the raw secret nor a new workspace is stored on load.
  return createHash('sha256')
    .update(cwd)
    .update('\0')
    .update(proof)
    .digest('hex')
}

export function validOwnerProof(
  stored: string | undefined,
  cwd: string,
  proof: string | undefined,
): boolean {
  return (
    !!proof &&
    typeof stored === 'string' &&
    ownerProofSchema.safeParse(stored).success &&
    timingSafeEqual(
      Buffer.from(stored, 'hex'),
      Buffer.from(ownerProofDigest(cwd, proof), 'hex'),
    )
  )
}

export const coordinationNotOwned = (): RequestError =>
  RequestError.invalidParams(
    { [OPENBUFF_ACP_NS]: { code: 'coordination_not_owned' } },
    'No authorized coordination session on this connection.',
  )

/** Coordination labels are derived only from an existing, contained directory. */
export function coordinationWorkspace(
  root: string,
  cwd: string,
): { cwd: string; label: string } {
  try {
    const real = realpathSync(cwd)
    const path = relative(realpathSync(root), real)
    if (
      isAbsolute(cwd) &&
      !isAbsolute(path) &&
      path !== '..' &&
      !path.startsWith(`..${sep}`) &&
      statSync(real).isDirectory()
    ) {
      return {
        cwd: real,
        label:
          basename(real)
            .replace(/[\x00-\x1f\x7f]/g, '')
            .slice(0, 256)
            .trim() || 'workspace',
      }
    }
  } catch {
    /* Do not reflect workspace input or local filesystem errors. */
  }
  throw RequestError.invalidParams(
    undefined,
    'Coordination requires an existing directory inside the server project root.',
  )
}

export const coordinationSessionLabel = (workspace: string, sessionId: string): string =>
  `${workspace.slice(0, 230)} · ${sessionId.slice(-6)}`

type Seat = {
  current?: AcpCoordinationLease
  turn?: AbortController
  activity?: ServedActorActivity
}

export type AcpCoordinationLease = {
  mailbox: CoordinationPort
  seat: Seat
  lifetime: AbortController
  wait?: AbortController
  activityWait?: { id: string; scope: AbortController }
}

// Owner seats are keyed by the local witness and session ID, never by the
// mailbox authority or a transport connection. A turn may outlive its owner.
const hosts = new WeakMap<CoordinationHost, Map<string, Seat>>()

export function claimCoordination(
  host: CoordinationHost,
  sessionId: string,
  mailbox: CoordinationPort,
): AcpCoordinationLease {
  let seats = hosts.get(host)
  if (!seats) hosts.set(host, (seats = new Map()))
  let seat = seats.get(sessionId)
  if (!seat) seats.set(sessionId, (seat = {}))
  const previous = seat.current
  const lease = { mailbox, seat, lifetime: new AbortController() }
  seat.current = lease
  previous?.lifetime.abort()
  return lease
}

export const ownsCoordination = (lease: AcpCoordinationLease): boolean =>
  lease.seat.current === lease && !lease.lifetime.signal.aborted

export function releaseCoordination(lease: AcpCoordinationLease): void {
  if (lease.seat.current === lease) delete lease.seat.current
  lease.lifetime.abort()
}
