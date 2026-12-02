import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, timingSafeEqual } from 'node:crypto'
import { createConnection } from 'node:net'

import {
  MAX_COORDINATION_BATCH,
  MAX_COORDINATION_TEXT,
  type AgentAddress,
  type AgentEnvelope,
  type AgentMailKind,
  type CoordinationControl,
  type CoordinationControlReply,
} from '@codebuff/common/types/agent-coordination'
import { backgroundSettlementPersistenceSchema } from '@codebuff/common/types/background-settlement'
import { z } from 'zod'

import {
  coordinationControlSchema,
  coordinationReplySchema,
} from './acp/coordination'
import {
  CoordinationRelayEndpoint,
  CoordinationRelayWire,
  listenCoordinationSocket,
  relayDisconnected,
  waitForRelayConnect,
} from './coordination-relay-wire'

import { coordinationExclusionsSchema } from './coordination-session'
import { bindWorktreeJobsWire, worktreeJobsHelloSchema } from './worktree-jobs-relay'
import type { WorktreeJobDirectory } from './worktree-job-directory'

import type {
  CoordinationHost,
  CoordinationMailboxTransfer,
  CoordinationSession,
} from './coordination-session'
import { coordinationTaskRunSchema } from '@codebuff/common/types/coordination-tasks'
import { runOutcomeSchema } from '@codebuff/common/types/run-outcome'

import type { CoordinationTaskCustody } from './run-assigned-coordination-task'
import type { Socket } from 'node:net'

type SteerResult = 'applied' | 'not-delivered'
type Steer = (
  text: string,
  allowed?: () => boolean | Promise<boolean>,
) => Promise<SteerResult> | undefined

export interface RelayCoordinationSession {
  readonly id: string
  readonly durable: true
  readonly closed: Promise<void>
  /** True if a different authenticated connection replaced this seat. */
  readonly superseded?: boolean
  control(
    request: CoordinationControl,
    signal?: AbortSignal,
  ): Promise<CoordinationControlReply>
  subscribe(listener: () => void): () => void
  pending(excludeIds?: readonly string[]): Promise<readonly AgentEnvelope[]>
  acknowledge(ids: readonly string[]): Promise<void>
  publish(envelope: AgentEnvelope, forModel?: boolean): Promise<boolean>
  recordLaunch(envelope: AgentEnvelope): Promise<void>
  bindLive(steer: Steer, custody?: CoordinationTaskCustody): Promise<(() => Promise<void>) | undefined>
  sendAgentMail(
    to: string,
    input: { id: string; kind: AgentMailKind; text: string },
  ): Promise<CoordinationControlReply>
  close(): Promise<void>
}

const HELLO_TIMEOUT = 5_000
const LEASE_TIMEOUT = 5_000
const STEER_TIMEOUT = 30_000
const PERMIT_TIMEOUT = 5_000
const MAX_CONNECTIONS = 64
const MAX_STEERS = 8
const MAX_IMPORT_BYTES = 32 * 1024 * 1024
const IMPORT_CHUNK_BYTES = 64 * 1024
const IMPORT_TIMEOUT = 20_000
const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !!value.trim())
const secret = z.string().min(1).max(256)
const wireId = z.number().int().positive()
const kind = z.enum(['nudge', 'handoff', 'blocker'])
const text = z.string().max(MAX_COORDINATION_TEXT)
const batch = <T extends z.ZodType>(item: T) =>
  z
    .custom<
      unknown[]
    >((value) => Array.isArray(value) && value.length <= MAX_COORDINATION_BATCH)
    .pipe(z.array(item))
const ids = batch(id)
const address = z.string().max(264)
const mail = z.strictObject({ id, kind, text })
const envelope = z.strictObject({
  id,
  kind: z.enum(['nudge', 'handoff', 'blocker', 'completion']),
  from: z.custom<AgentAddress>(
    (value) =>
      typeof value === 'string' &&
      /^(agent|session):/.test(value) &&
      id.safeParse(value.slice(value.indexOf(':') + 1)).success,
  ),
  label: id,
  text,
  createdAt: z.number().nonnegative(),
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
}) satisfies z.ZodType<AgentEnvelope>
const envelopes = batch(envelope)
const hello = z.strictObject({
  op: z.literal('hello'),
  version: z.literal(1),
  token: secret,
  sessionId: id,
  proof: secret,
  // The caller supplies the stable workspace identity. Never resolve a caller's
  // workspace on the relay's filesystem or use it for per-request routing.
  workspace: z.string().min(1).max(4096),
  label: id,
  staged: z.literal(true).optional(),
  observeOnly: z.literal(true).optional(),
})
const importHello = z.strictObject({
  op: z.literal('import-mailboxes'),
  version: z.literal(1),
  token: secret,
  size: z.number().int().min(2).max(MAX_IMPORT_BYTES),
})
const importFrame = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('chunk'),
    offset: z.number().int().nonnegative(),
    bytes: z
      .string()
      .min(4)
      .max(Math.ceil(IMPORT_CHUNK_BYTES / 3) * 4)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  }),
  z.strictObject({ op: z.literal('commit') }),
])
const operations = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('control'),
    request: coordinationControlSchema,
  }),
  z.strictObject({
    op: z.literal('pending'),
    excludeIds: coordinationExclusionsSchema.optional(),
  }),
  z.strictObject({ op: z.literal('acknowledge'), ids }),
  z.strictObject({
    op: z.literal('publish'),
    envelope: z.unknown(),
    forModel: z.boolean().optional(),
  }),
  z.strictObject({ op: z.literal('recordLaunch'), envelope }),
  z.strictObject({
    op: z.literal('sendAgentMail'),
    to: address,
    input: mail,
  }),
  z.strictObject({ op: z.literal('bind'), custody: z.strictObject({ id, token: coordinationTaskRunSchema.shape.token }).optional() }),
  z.strictObject({ op: z.literal('unbind'), lease: wireId }),
  z.strictObject({ op: z.literal('permit'), request: wireId }),
])
const reverseSteer = z.strictObject({
  op: z.literal('steer'),
  lease: wireId,
  text,
})
const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest()
const ownerDigest = (sessionId: string, workspace: string, proof: string) =>
  digest(['openbuff-coordination-relay/v1', sessionId, workspace, proof])
export function deriveCoordinationRelayDigest(
  sessionId: string,
  workspace: string,
  proof: string,
): string {
  return ownerDigest(sessionId, workspace, proof).toString('hex')
}
const disallowed = { status: 'denied' } as const

type LiveLease = { id: number; abort: AbortController; dispose: () => void }
type Authorization = {
  live: LiveLease
  allowed: NonNullable<Parameters<Steer>[1]>
  permitted: boolean
}
const hostSeats = new WeakMap<
  CoordinationHost,
  Map<string, CoordinationRelayWire>
>()
// The host supplies the authorization predicate. Carry the initiating request's
// cancellation separately so a lost source connection also cancels the reverse RPC.
const steeringRequest = new AsyncLocalStorage<AbortSignal>()

function acceptClient(
  socket: Socket,
  host: CoordinationHost,
  token: Buffer,
  seats: Map<string, CoordinationRelayWire>,
  remove: () => void,
  acquireImport: () => (() => void) | undefined,
  worktreeJobs?: WorktreeJobDirectory,
): CoordinationRelayWire {
  let jobsConnection: ReturnType<typeof bindWorktreeJobsWire> | undefined
  let session: CoordinationSession | undefined
  let observerProof: string | undefined
  let staged: ReturnType<CoordinationHost['reserveOwned']> | undefined
  let transfer:
    | {
        buffer: Buffer
        offset: number
        release: () => void
        timeout: ReturnType<typeof setTimeout>
      }
    | undefined
  const releaseTransfer = () => {
    if (!transfer) return
    clearTimeout(transfer.timeout)
    transfer.release()
    transfer = undefined
  }
  let attempted = false
  let unsubscribe: (() => void) | undefined
  let live: LiveLease | undefined
  let notifying = false
  const steering = new Map<number, Authorization>()
  const owns = () =>
    !!session && seats.get(session.id) === wire && !wire.disconnected
  const releaseLive = () => {
    const previous = live
    live = undefined
    previous?.abort.abort()
    previous?.dispose()
  }

  const attachSeat = (next: CoordinationSession) => {
    const previous = seats.get(next.id)
    if (previous) next.interruptTasks?.()
    session = next
    seats.set(next.id, wire)
    if (previous) void previous.supersede()
    clearTimeout(handshake)
    unsubscribe = next.subscribe(() => {
      if (notifying || !owns()) return
      notifying = true
      queueMicrotask(() => {
        notifying = false
        if (owns()) wire.changed()
      })
    })
  }
  const wire: CoordinationRelayWire = new CoordinationRelayWire(socket, {
    request(data, requestId, signal) {
      if (jobsConnection) return jobsConnection.request(data, signal)
      if (transfer) {
        const active = transfer
        const frame = importFrame.parse(data)
        if (frame.op === 'chunk') {
          const bytes = Buffer.from(frame.bytes, 'base64')
          if (
            bytes.toString('base64') !== frame.bytes ||
            bytes.length > IMPORT_CHUNK_BYTES ||
            frame.offset !== active.offset ||
            active.offset + bytes.length > active.buffer.length
          )
            throw new Error('Invalid mailbox transfer frame.')
          bytes.copy(active.buffer, active.offset)
          active.offset += bytes.length
          return true
        }
        try {
          if (active.offset !== active.buffer.length)
            throw new Error('Mailbox transfer is incomplete.')
          host.importMailboxGraph(
            JSON.parse(
              new TextDecoder('utf-8', { fatal: true }).decode(active.buffer),
            ),
          )
          return true
        } finally {
          releaseTransfer()
        }
      }
      if (staged && !session) {
        // A staging hello only reserves capacity. The first valid operation
        // from the admitted port commits it; abandoned stages leave no owner.
        operations.parse(data)
        const reservation = staged
        try { attachSeat(reservation.commit()) } finally {
          staged = undefined
          reservation.release()
        }
      }
      if (!session) {
        if (attempted) throw new Error('Coordination authentication failed')
        attempted = true
        const jobsHello = worktreeJobsHelloSchema.safeParse(data)
        if (jobsHello.success) {
          if (!worktreeJobs || !timingSafeEqual(token, digest(jobsHello.data.token)))
            throw new Error('Workspace Jobs relay authentication failed.')
          jobsConnection = bindWorktreeJobsWire(worktreeJobs, wire, jobsHello.data)
          clearTimeout(handshake)
          return true
        }
        const importing = importHello.safeParse(data)
        if (importing.success) {
          if (!timingSafeEqual(token, digest(importing.data.token)))
            throw new Error('Coordination authentication failed')
          const release = acquireImport()
          if (!release)
            throw new Error('Another mailbox import is already in progress.')
          try {
            transfer = {
              buffer: Buffer.alloc(importing.data.size),
              offset: 0,
              release,
              timeout: setTimeout(() => void wire.close(), IMPORT_TIMEOUT),
            }
            clearTimeout(handshake)
            return true
          } catch (error) {
            release()
            throw error
          }
        }
        const request = hello.parse(data)
        if (!timingSafeEqual(token, digest(request.token)))
          throw new Error('Coordination authentication failed')
        const { sessionId, workspace, proof, label } = request
        const proofDigest = ownerDigest(sessionId, workspace, proof)
        if (host.has(sessionId)) {
          const stored = host.ownerProof(sessionId)
          if (
            !stored ||
            !timingSafeEqual(Buffer.from(stored, 'hex'), proofDigest)
          )
            throw new Error('Coordination authentication failed')
          if (request.observeOnly) {
            // No registration, relabel, seat replacement or live binding from a reader.
            session = host.open(sessionId)
            observerProof = stored
            clearTimeout(handshake)
          } else {
            attachSeat(host.open(sessionId, label))
          }
        } else if (request.observeOnly) {
          throw new Error('Coordination authentication failed')
        } else if (request.staged) {
          staged = host.reserveOwned(sessionId, label, proofDigest.toString('hex'))
          // Keep the handshake deadline as an upper bound on an unused stage.
        } else {
          attachSeat(host.openOwned(sessionId, label, proofDigest.toString('hex')))
        }
        return true
      }
      if (observerProof) {
        if (wire.disconnected || host.ownerProof(session.id) !== observerProof) throw relayDisconnected()
        const request = operations.parse(data)
        if (request.op === 'control' && (request.request.op === 'snapshot' || request.request.op === 'wait'))
          return session.control(request.request, signal)
        return { status: 'denied' }
      }
      if (!owns()) throw relayDisconnected()
      const request = operations.parse(data)
      switch (request.op) {
        case 'control':
          return request.request.op === 'steer'
            ? steeringRequest.run(signal, () =>
                session!.control(request.request, signal),
              )
            : session.control(request.request, signal)
        case 'pending':
          return session.pending(request.excludeIds)
        case 'acknowledge':
          session.acknowledge(request.ids)
          return null
        case 'publish': {
          const parsed = envelope.safeParse(request.envelope)
          if (!parsed.success || !localSource(session.id, parsed.data.from))
            return false
          return session.publish(parsed.data, request.forModel)
        }
        case 'recordLaunch':
          if (!localSource(session.id, request.envelope.from))
            throw new Error('Invalid launch')
          session.recordLaunch(request.envelope)
          return null
        case 'sendAgentMail':
          return session.sendAgentMail(request.to, request.input)
        case 'bind': {
          if (live) return false
          const abort = new AbortController()
          const dispose = session.bindLive((message, allowed) => {
            const lease = live
            if (
              !lease ||
              lease.abort !== abort ||
              !owns() ||
              !allowed ||
              steering.size >= MAX_STEERS
            )
              return undefined
            const source = steeringRequest.getStore()
            const authorization: Authorization = {
              live: lease,
              allowed,
              permitted: false,
            }
            const reverse = wire.request(
              { op: 'steer', lease: lease.id, text: message },
              {
                timeout: STEER_TIMEOUT,
                signal: source
                  ? AbortSignal.any([source, abort.signal])
                  : abort.signal,
              },
            )
            steering.set(reverse.id, authorization)
            // A release cancels an outstanding RPC, not a receipt already received.
            return reverse.response
              .then(
                (result): SteerResult =>
                  result === 'applied' && authorization.permitted
                    ? 'applied'
                    : 'not-delivered',
                (): SteerResult => 'not-delivered',
              )
              .finally(() => steering.delete(reverse.id))
          }, request.custody)
          if (!dispose) return false
          live = { id: requestId, abort, dispose }
          return true
        }
        case 'unbind':
          if (live?.id === request.lease) releaseLive()
          return null
        case 'permit': {
          const authorization = steering.get(request.request)
          if (!authorization) return false
          const current = () =>
            owns() &&
            !signal.aborted &&
            live === authorization.live &&
            wire.requestPending(request.request)
          if (!current()) return false
          authorization.permitted = false
          const confirm = (allowed: boolean) =>
            (authorization.permitted = allowed && current())
          const allowed = authorization.allowed()
          return typeof allowed === 'boolean'
            ? confirm(allowed)
            : allowed.then(confirm)
        }
      }
    },
    close() {
      clearTimeout(handshake)
      jobsConnection?.close()
      releaseTransfer()
      staged?.release()
      staged = undefined
      if (session && seats.get(session.id) === wire) {
        seats.delete(session.id)
        try { session.interruptTasks?.() } catch { /* durable recovery is retried on the next relay start */ }
      }
      unsubscribe?.()
      try {
        releaseLive()
      } finally {
        steering.clear()
      }
    },
  })
  const handshake = setTimeout(() => void wire.close(), HELLO_TIMEOUT)
  socket.once('close', remove)
  return wire
}

function localSource(sessionId: string, from: AgentAddress) {
  return from.startsWith('agent:') || from === `session:${sessionId}`
}

/** The caller owns the lifetime lock and removes any stale endpoint before calling. */
export async function serveCoordinationRelay({
  socketPath,
  token,
  host,
  worktreeJobs,
  onConnections,
}: {
  socketPath: string
  token: string
  host: CoordinationHost
  worktreeJobs?: WorktreeJobDirectory
  onConnections?: (active: number) => void
}): Promise<{ close(): Promise<void> }> {
  const tokenDigest = digest(secret.parse(token))
  let seats = hostSeats.get(host)
  if (!seats) hostSeats.set(host, (seats = new Map()))
  const connections = new Set<CoordinationRelayWire>()
  let importReserved = false
  const acquireImport = () => {
    if (importReserved) return undefined
    importReserved = true
    return () => {
      importReserved = false
    }
  }
  return listenCoordinationSocket(
    socketPath,
    (socket) => {
      if (connections.size >= MAX_CONNECTIONS) {
        socket.destroy()
        return
      }
      const tell = () => {
        try {
          onConnections?.(connections.size)
        } catch {
          /* Advisory lifecycle only. */
        }
      }
      const wire = acceptClient(
        socket,
        host,
        tokenDigest,
        seats,
        () => {
          connections.delete(wire)
          tell()
        },
        acquireImport,
        worktreeJobs,
      )
      connections.add(wire)
      tell()
    },
    () => [...connections].map((wire) => wire.close()),
  )
}

/** Bounded authenticated bulk transfer; no durable changes before commit. */
export async function installCoordinationMailboxes(options: {
  socketPath: string
  token: string
  transfer: CoordinationMailboxTransfer
}): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(options.transfer))
  const introduction = importHello.parse({
    op: 'import-mailboxes',
    version: 1,
    token: options.token,
    size: bytes.length,
  })
  const path = new CoordinationRelayEndpoint(options.socketPath)
  const endpoint = path.inspect()
  const socket = createConnection({ path: options.socketPath })
  const wire = new CoordinationRelayWire(socket, {
    request: () => {
      throw new Error('Unexpected reverse mailbox import request.')
    },
  })
  try {
    await waitForRelayConnect(socket, HELLO_TIMEOUT)
    path.verify(endpoint)
    const send = async (request: unknown) => {
      if (
        (await wire.request(request, { timeout: IMPORT_TIMEOUT }).response) !==
        true
      )
        throw new Error(
          'The local relay rejected mailbox migration; the original inbox was not changed.',
        )
    }
    await send(introduction)
    for (let offset = 0; offset < bytes.length; offset += IMPORT_CHUNK_BYTES)
      await send({
        op: 'chunk',
        offset,
        bytes: bytes
          .subarray(offset, offset + IMPORT_CHUNK_BYTES)
          .toString('base64'),
      })
    await send({ op: 'commit' })
  } finally {
    await wire.close()
  }
}

export async function connectCoordinationRelay({
  socketPath,
  ...identity
}: {
  socketPath: string
  token: string
  sessionId: string
  proof: string
  workspace: string
  label: string
  /** Reserve a new identity until this port is used; closing releases it. */
  staged?: true
  /** Existing authenticated mailbox reads without displacing the controlling seat. */
  observeOnly?: true
}): Promise<RelayCoordinationSession> {
  const introduction = hello.parse({ op: 'hello', version: 1, ...identity })
  const path = new CoordinationRelayEndpoint(socketPath)
  const endpoint = path.inspect()
  const socket = createConnection({ path: socketPath })
  const listeners = new Set<() => void>()
  let markClosed: () => void = () => {}
  const closed = new Promise<void>((done) => {
    markClosed = done
  })
  let live: { id: number; steer: Steer } | undefined
  let notifying = false
  const wire = new CoordinationRelayWire(socket, {
    async request(data, request, signal): Promise<SteerResult> {
      const { lease, text } = reverseSteer.parse(data)
      const binding = live
      if (!binding || binding.id !== lease) return 'not-delivered'
      let checking = true
      const current = () =>
        checking && !wire.disconnected && !signal.aborted && live === binding
      const allowed = async () => {
        if (!current()) return false
        try {
          const { response } = wire.request(
            { op: 'permit', request },
            { signal, timeout: PERMIT_TIMEOUT },
          )
          return (await response) === true && current()
        } catch {
          return false
        }
      }
      try {
        const result = await binding.steer(text, allowed)
        return result === 'applied' ? 'applied' : 'not-delivered'
      } catch {
        return 'not-delivered'
      } finally {
        checking = false
      }
    },
    changed() {
      if (notifying) return
      notifying = true
      queueMicrotask(() => {
        notifying = false
        for (const listener of [...listeners]) {
          if (!listeners.has(listener)) continue
          try {
            listener()
          } catch {
            /* A subscriber cannot disrupt the relay. */
          }
        }
      })
    },
    close() {
      live = undefined
      listeners.clear()
      markClosed()
    },
  })
  try {
    await waitForRelayConnect(socket, HELLO_TIMEOUT)
    path.verify(endpoint)
    const authenticated = await wire
      .request(introduction, { timeout: HELLO_TIMEOUT })
      .response.catch(() => false)
    if (authenticated !== true)
      throw new Error('Coordination relay authentication failed')
    path.verify(endpoint)
  } catch (error) {
    await wire.close()
    throw error
  }

  const call = async <T>(
    schema: z.ZodType<T>,
    data: z.input<typeof operations>,
    signal?: AbortSignal,
    timeout?: number,
  ) => schema.parse(await wire.request(data, { signal, timeout }).response)
  return Object.freeze<RelayCoordinationSession>({
    id: introduction.sessionId,
    durable: true,
    closed,
    get superseded() {
      return wire.superseded
    },
    async control(request, signal) {
      return call(
        coordinationReplySchema,
        { op: 'control', request: coordinationControlSchema.parse(request) },
        signal,
      )
    },
    subscribe(listener) {
      if (wire.disconnected) return () => {}
      const wrapped = () => listener()
      listeners.add(wrapped)
      return () => {
        listeners.delete(wrapped)
      }
    },
    async pending(excludeIds) {
      return call(envelopes, {
        op: 'pending',
        excludeIds: coordinationExclusionsSchema.optional().parse(excludeIds),
      })
    },
    async acknowledge(input) {
      await call(z.null(), { op: 'acknowledge', ids: ids.parse(input) })
    },
    async publish(input, forModel) {
      const parsed = envelope.safeParse(input)
      return (
        parsed.success &&
        call(z.boolean(), { op: 'publish', envelope: parsed.data, forModel })
      )
    },
    async recordLaunch(input) {
      await call(z.null(), {
        op: 'recordLaunch',
        envelope: envelope.parse(input),
      })
    },
    async bindLive(steer, custody) {
      if (live || typeof steer !== 'function') return undefined
      const { id, response } = wire.request({ op: 'bind', ...(custody ? { custody } : {}) }, { timeout: LEASE_TIMEOUT })
      const binding = { id, steer }
      live = binding
      try {
        if (z.boolean().parse(await response) && live === binding) {
          let releasing: Promise<void> | undefined
          return () => {
            if (releasing) return releasing
            if (live !== binding) return Promise.resolve()
            live = undefined
            // An uncertain release must not leave an orphaned live lease.
            return (releasing = call(z.null(), { op: 'unbind', lease: id }, undefined, LEASE_TIMEOUT).then(
              () => {},
              () => wire.close(),
            ))
          }
        }
        if (live === binding) live = undefined
        return undefined
      } catch (error) {
        await wire.close()
        throw error
      }
    },
    async sendAgentMail(to, input) {
      const target = address.safeParse(to)
      const message = mail.safeParse(input)
      if (!target.success || !message.success) return disallowed
      return call(coordinationReplySchema, {
        op: 'sendAgentMail',
        to: target.data,
        input: message.data,
      })
    },
    close: () => wire.close(),
  })
}
