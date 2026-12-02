import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { TextDecoder } from 'node:util'

import { z } from 'zod'

import {
  MAX_COORDINATION_BATCH,
  MAX_COORDINATION_TEXT,
  type AgentAddress,
  type AgentEnvelope,
  type AgentMailKind,
  type CoordinationControl,
  type CoordinationControlReply,
  type CoordinationGrant,
  type CoordinationSnapshot,
} from '@codebuff/common/types/agent-coordination'

import { backgroundSettlementPersistenceSchema } from '@codebuff/common/types/background-settlement'
import { runOutcomeSchema } from '@codebuff/common/types/run-outcome'
import {
  MAX_COORDINATION_TASKS,
  coordinationTaskCommandSchema,
  coordinationTaskOutcomeSchema,
} from '@codebuff/common/types/coordination-tasks'

import {
  applyCoordinationTaskCommand,
  coordinationTaskEntrySchema,
  interruptCoordinationTasks,
  matchesCoordinationTaskCustody,
  revokeCoordinationTasks,
} from './coordination-task-ledger'

import type { CoordinationTaskCustody } from './run-assigned-coordination-task'
import type { RunSteeringGuard } from '../run-steering'

type Steer = (
  text: string,
  allowed?: RunSteeringGuard,
) => Promise<'applied' | 'not-delivered'> | undefined

type Awaitable<T> = T | Promise<T>

/** Execution stays local; a coordination authority may be another local process. */
export interface CoordinationPort {
  readonly id: string
  readonly durable: boolean
  control(
    request: CoordinationControl,
    signal?: AbortSignal,
  ): Promise<CoordinationControlReply>
  subscribe(listener: () => void): () => void
  pending(excludeIds?: readonly string[]): Awaitable<readonly AgentEnvelope[]>
  acknowledge(ids: readonly string[]): Awaitable<void>
  publish(envelope: AgentEnvelope, forModel?: boolean): Awaitable<boolean>
  recordLaunch(envelope: AgentEnvelope): Awaitable<void>
  bindLive(steer: Steer, custody?: CoordinationTaskCustody): Awaitable<(() => Awaitable<void>) | null | undefined>
  sendAgentMail(
    to: string,
    input: { id: string; kind: AgentMailKind; text: string },
  ): Awaitable<CoordinationControlReply>
}

export interface CoordinationSession extends CoordinationPort {
  id: string
  readonly durable: boolean
  control(
    request: CoordinationControl,
    signal?: AbortSignal,
  ): Promise<CoordinationControlReply>
  subscribe(listener: () => void): () => void
  pending(excludeIds?: readonly string[]): readonly AgentEnvelope[]
  acknowledge(ids: readonly string[]): void
  publish(envelope: AgentEnvelope, forModel?: boolean): boolean
  recordLaunch(envelope: AgentEnvelope): void
  bindLive(steer: Steer, custody?: CoordinationTaskCustody): (() => void) | undefined
  /** Called only by the relay owner when this execution seat is displaced or lost. */
  interruptTasks?(): void
  sendAgentMail(
    to: string,
    input: { id: string; kind: AgentMailKind; text: string },
  ): CoordinationControlReply
}

const MAX_SESSIONS = 32
const MAX_PAIRS = 128
const MAX_NOTICES = 24
const INVITE_TTL = 5 * 60_000
const MAX_INVITES_PER_SESSION = 8
const MAX_FILE_BYTES = 32 * 1024 * 1024
const SESSION_PREFIX = 'session:'
// Reserve a revision range at startup so live-only changes never need disk writes.
const REVISION_SPAN = 2 ** 32
const MAX_EPOCH = Math.floor(Number.MAX_SAFE_INTEGER / REVISION_SPAN) - 1
const idSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((id) => !!id.trim())
const idsSchema = z.array(idSchema).max(MAX_COORDINATION_BATCH)
// A reader can exclude every retained notice and live nudge, not just one offer.
export const coordinationExclusionsSchema = z
  .custom<unknown[]>(
    (value) =>
      Array.isArray(value) &&
      value.length <= MAX_NOTICES + MAX_COORDINATION_BATCH + MAX_COORDINATION_TASKS,
  )
  .pipe(z.array(idSchema))
const roleSchema = z.enum(['orchestrator', 'lead'])
const grantsSchema = z
  .array(z.enum(['observe', 'message', 'steer', 'assign']))
  .min(1)
  .max(4)
  .refine((grants) => new Set(grants).size === grants.length)
const kindSchema = z.enum(['nudge', 'handoff', 'blocker'])
const textSchema = z.string().max(MAX_COORDINATION_TEXT)
const envelopeSchema = z.strictObject({
  id: idSchema,
  kind: z.enum(['nudge', 'handoff', 'blocker', 'completion']),
  from: z.custom<AgentAddress>(
    (value) =>
      typeof value === 'string' &&
      /^(agent|session):/.test(value) &&
      idSchema.safeParse(value.slice(value.indexOf(':') + 1)).success,
  ),
  label: idSchema,
  text: textSchema,
  createdAt: z.number().nonnegative(),
  completion: z
    .strictObject({
      jobId: idSchema,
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
      childRunId: idSchema.optional(),
      truncated: z.literal(true).optional(),
    })
    .optional(),
})
const entrySchema = z.strictObject({
  envelope: envelopeSchema,
  sequence: z.number().int().positive(),
  read: z.boolean(),
  phase: z.enum(['launch', 'pending', 'settled']),
  recoveredLaunch: z.literal(true).optional(),
})
const sessionSchema = z.strictObject({
  id: idSchema,
  label: idSchema,
  role: roleSchema,
  entries: z.array(entrySchema).max(MAX_NOTICES),
  ownerDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  servedConversation: z.literal(1).optional(),
})
const pairSchema = z.strictObject({
  members: z.tuple([idSchema, idSchema]),
  grants: grantsSchema,
})
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/)
const importReceiptSchema = z.strictObject({
  source: digestSchema,
  digest: digestSchema,
})
const storeSchema = z.strictObject({
  version: z.literal(1),
  epoch: z.number().int().min(1).max(MAX_EPOCH),
  sessions: z.array(sessionSchema).max(MAX_SESSIONS),
  pairs: z.array(pairSchema).max(MAX_PAIRS),
  tasks: z.array(coordinationTaskEntrySchema).max(MAX_COORDINATION_TASKS).optional(),
  mailboxImports: z.array(importReceiptSchema).max(MAX_SESSIONS).optional(),
})
const transferableSessionSchema = sessionSchema.omit({
  ownerDigest: true,
  servedConversation: true,
})
const mailboxTransferSchema = z.strictObject({
  source: digestSchema,
  sessions: z
    .array(transferableSessionSchema.extend({ ownerDigest: digestSchema }))
    .max(MAX_SESSIONS),
  pairs: z.array(pairSchema).max(MAX_PAIRS),
})
export type CoordinationMailboxTransfer = z.infer<typeof mailboxTransferSchema>
type Store = z.infer<typeof storeSchema>
type Session = z.infer<typeof sessionSchema>
type Entry = z.infer<typeof entrySchema>
type Live = { steer: Steer; nudges: Entry[] }
type Invite = { owner: string; grants: CoordinationGrant[]; expires: number }

const reply = (
  status: CoordinationControlReply['status'],
): CoordinationControlReply => ({ status })
const validText = (text: string) =>
  textSchema.safeParse(text).success && !!text.trim()
const addressOf = (id: string): AgentAddress => `${SESSION_PREFIX}${id}`
const peerOf = (owner: string, envelope: AgentEnvelope) =>
  envelope.from.startsWith(SESSION_PREFIX) && envelope.from !== addressOf(owner)
    ? envelope.from.slice(SESSION_PREFIX.length)
    : undefined
const pairKey = (a: string, b: string) =>
  JSON.stringify(a < b ? [a, b] : [b, a])
const copyEnvelope = (envelope: Entry['envelope']): Entry['envelope'] => ({
  ...envelope,
  ...(envelope.completion && { completion: { ...envelope.completion } }),
})

function decodeStore(buffer: Buffer): Store {
  const store = storeSchema.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer)),
  )
  const sessions = new Set(store.sessions.map(({ id }) => id))
  const pairs = new Map(
    store.pairs.map(({ members: [a, b], grants }) => [pairKey(a, b), grants]),
  )
  const invalid = () => {
    throw new Error('Invalid coordination store relationships or entries')
  }
  if (
    sessions.size !== store.sessions.length ||
    pairs.size !== store.pairs.length ||
    new Set(store.tasks?.map(({ id }) => id)).size !== (store.tasks?.length ?? 0) ||
    store.tasks?.some(({ lead, worker }) => !sessions.has(lead) || !sessions.has(worker)) ||
    new Set(store.mailboxImports?.map(({ source }) => source)).size !==
      (store.mailboxImports?.length ?? 0)
  )
    invalid()
  for (const {
    members: [a, b],
  } of store.pairs) {
    if (a === b || !sessions.has(a) || !sessions.has(b)) invalid()
  }
  for (const { id, entries } of store.sessions) {
    const ids = new Set<string>()
    let previous = 0
    for (const { envelope, phase, read, sequence } of entries) {
      const peer = peerOf(id, envelope)
      if (
        ids.has(envelope.id) ||
        envelope.kind === 'nudge' ||
        sequence <= previous ||
        sequence >= (store.epoch + 1) * REVISION_SPAN ||
        (peer && !pairs.get(pairKey(id, peer))?.includes('message')) ||
        (phase === 'launch' && (peer || read || envelope.kind !== 'completion'))
      )
        invalid()
      ids.add(envelope.id)
      previous = sequence
    }
  }
  return store
}

const sameInode = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a?: Stats, b?: Stats) =>
  a && b
    ? sameInode(a, b) &&
      a.size === b.size &&
      a.mtimeMs === b.mtimeMs &&
      a.ctimeMs === b.ctimeMs
    : a === b

/** One authoritative writer in a host-selected POSIX directory; not an interprocess lock. */
class SnapshotFile {
  readonly #directory: string
  readonly #uid: number
  readonly #path: string
  #stamp?: Stats

  constructor(path: string) {
    if (!isAbsolute(path) || !process.geteuid || !constants.O_NOFOLLOW)
      throw new Error(
        'Coordination requires an absolute path on an owner-private POSIX filesystem',
      )
    this.#path = resolve(path)
    this.#directory = dirname(this.#path)
    this.#uid = process.geteuid()
  }

  #privateDirectory() {
    const parent = lstatSync(this.#directory)
    if (
      !parent.isDirectory() ||
      parent.uid !== this.#uid ||
      parent.mode & 0o7077
    )
      throw new Error(
        'Coordination requires an existing owner-private directory',
      )
    for (let name = this.#directory; dirname(name) !== name; ) {
      name = dirname(name)
      const info = lstatSync(name)
      if (
        !info.isDirectory() ||
        (info.uid !== this.#uid && info.uid !== 0) ||
        (info.mode & 0o022 && !(info.mode & 0o1000))
      )
        throw new Error(
          'Coordination requires trusted directory ancestors without symlinks',
        )
    }
    return parent
  }

  #privateFile(info?: Stats) {
    if (
      info &&
      (!info.isFile() ||
        info.uid !== this.#uid ||
        info.nlink !== 1 ||
        info.mode & 0o7177 ||
        info.size > MAX_FILE_BYTES)
    )
      throw new Error(
        'Coordination requires a bounded, regular, owner-private file without aliases',
      )
    return info
  }

  #current() {
    return this.#privateFile(lstatSync(this.#path, { throwIfNoEntry: false }))
  }

  load() {
    const directory = this.#privateDirectory()
    this.#stamp = this.#current()
    if (!this.#stamp) return undefined
    const fd = openSync(
      this.#path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const stat = this.#privateFile(fstatSync(fd))!
      if (!sameFile(stat, this.#stamp))
        throw new Error('Coordination store changed while opening')
      const buffer = Buffer.alloc(stat.size)
      for (let offset = 0; offset < buffer.length; ) {
        const read = readSync(fd, buffer, offset, buffer.length - offset, null)
        if (!read) throw new Error('Incomplete coordination store read')
        offset += read
      }
      if (
        !sameFile(stat, fstatSync(fd)) ||
        !sameFile(stat, this.#current()) ||
        !sameInode(directory, this.#privateDirectory())
      )
        throw new Error('Coordination store changed while reading')
      return decodeStore(buffer)
    } finally {
      closeSync(fd)
    }
  }

  write(store: Store, install: () => void) {
    const content = JSON.stringify(store)
    if (Buffer.byteLength(content) > MAX_FILE_BYTES)
      throw new Error('Coordination store is full')
    const directory = this.#privateDirectory()
    const dir = openSync(
      this.#directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    )
    const temp = join(this.#directory, `.coordination-${randomUUID()}.tmp`)
    let fd: number | undefined
    let renamed = false
    try {
      if (
        !sameInode(directory, fstatSync(dir)) ||
        !sameFile(this.#stamp, this.#current())
      )
        throw new Error(
          'Coordination store changed; reopen the host before writing',
        )
      fd = openSync(
        temp,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      )
      fchmodSync(fd, 0o600)
      writeFileSync(fd, content)
      fsyncSync(fd)
      if (
        !sameInode(directory, this.#privateDirectory()) ||
        !sameFile(this.#stamp, this.#current())
      )
        throw new Error('Coordination store changed while writing')
      renameSync(temp, this.#path)
      renamed = true
      this.#stamp = this.#current()
      fsyncSync(dir)
    } finally {
      try {
        if (fd !== undefined) {
          closeSync(fd)
          if (!renamed) unlinkSync(temp)
        }
      } finally {
        try {
          closeSync(dir)
        } finally {
          // Rename installed the state even if directory fsync later failed. Surface
          // that failure to the caller, but do not resurrect the old in-memory state.
          if (renamed) install()
        }
      }
    }
  }
}

/** Lossless read-only migration from the old per-chat Unix mailbox. */
export function readLegacyLocalInbox(path: string, sessionId: string) {
  const previous = new SnapshotFile(path).load()
  return (previous?.sessions.find(({ id }) => id === sessionId)?.entries ?? [])
    .filter(({ envelope }) => envelope.from.startsWith('agent:'))
    .map(({ envelope, read, phase }) => ({
      envelope:
        phase === 'launch'
          ? {
              ...envelope,
              text: 'Interrupted: the former inbox has no settled receipt for this job.',
              completion: envelope.completion && {
                ...envelope.completion,
                status: 'interrupted' as const,
              },
            }
          : envelope,
      read,
      forModel: phase === 'pending',
    }))
}

/** Trusted host-side identity registry. Session handles are scoped capabilities. */
export class CoordinationHost {
  readonly #file?: SnapshotFile
  readonly #base: number
  readonly #reservations = new Map<string, Session>()
  readonly #live = new Map<string, Live>()
  readonly #invites = new Map<string, Invite>()
  readonly #listeners = new Map<string, Set<() => void>>()
  readonly #revisions = new Map<string, number>()
  #store: Store

  constructor(options?: { path?: string }) {
    if (options?.path !== undefined) this.#file = new SnapshotFile(options.path)
    const previous = this.#file?.load()
    const epoch = previous ? previous.epoch + 1 : 1
    if (epoch > MAX_EPOCH)
      throw new Error('Coordination revision capacity exhausted')
    this.#base = epoch * REVISION_SPAN
    const sessions =
      previous?.sessions.map((session) => ({
        ...session,
        entries: session.entries.map((entry): Entry => {
          if (entry.phase !== 'launch') return entry
          const envelope = entry.envelope
          return {
            ...entry,
            phase: 'settled',
            recoveredLaunch: true,
            envelope: {
              ...envelope,
              text: 'Interrupted: outcome unknown after host restart. Work was not replayed.',
              completion: {
                jobId: envelope.id,
                ...envelope.completion,
                status: 'interrupted',
              },
            },
          }
        }),
      })) ?? []
    this.#store = {
      version: 1,
      epoch,
      sessions,
      pairs: previous?.pairs ?? [],
      ...(previous?.tasks ? { tasks: [...interruptCoordinationTasks(previous.tasks, Date.now())] } : {}),
      ...(previous?.mailboxImports
        ? { mailboxImports: previous.mailboxImports }
        : {}),
    }
    this.#file?.write(this.#store, () => {})
  }

  /** Extract durable mailbox state, never ACP credentials or conversation state. */
  exportMailboxGraph(): {
    sessions: z.infer<typeof transferableSessionSchema>[]
    pairs: Store['pairs']
  } {
    return {
      sessions: this.#store.sessions.map(({ id, label, role, entries }) => ({
        id,
        label,
        role,
        entries: entries.map((entry) => ({
          ...entry,
          envelope: copyEnvelope(entry.envelope),
        })),
      })),
      pairs: this.#store.pairs.map(({ members, grants }) => ({
        members: [...members],
        grants: [...grants],
      })),
    }
  }

  /** Atomic upgrade; an exact replay acknowledges the commit without overwriting newer state. */
  importMailboxGraph(input: unknown): void {
    const transfer = mailboxTransferSchema.parse(input)
    const digest = createHash('sha256')
      .update(JSON.stringify(transfer))
      .digest('hex')
    const previous = this.#store.mailboxImports?.find(
      ({ source }) => source === transfer.source,
    )
    if (previous) {
      if (previous.digest !== digest)
        throw new Error('Mailbox import source changed after it was committed.')
      return
    }
    const ids = new Set(transfer.sessions.map(({ id }) => id))
    if (
      ids.size !== transfer.sessions.length ||
      transfer.sessions.some(
        ({ id, entries }) =>
          this.has(id) ||
          this.#reservations.has(id) ||
          entries.some(({ phase }) => phase === 'launch'),
      ) ||
      transfer.pairs.some(({ members }) => members.some((id) => !ids.has(id)))
    ) {
      throw new Error(
        'Mailbox import overlaps an existing identity or contains non-durable authority.',
      )
    }
    this.#checkCapacity(transfer.sessions.length)
    const sessions = transfer.sessions.map((session) => ({
      ...session,
      // Old sequence values are scoped to the originating relay epoch.
      entries: session.entries.map((entry, index) => ({
        ...entry,
        sequence: index + 1,
      })),
    }))
    const next: Store = {
      ...this.#store,
      sessions: [...this.#store.sessions, ...sessions],
      pairs: [...this.#store.pairs, ...transfer.pairs],
      mailboxImports: [
        ...(this.#store.mailboxImports ?? []),
        { source: transfer.source, digest },
      ],
    }
    if (
      sessions.some(({ id, entries }) =>
        entries.some(({ envelope }) => {
          const peer = peerOf(id, envelope)
          return peer !== undefined && !ids.has(peer)
        }),
      )
    )
      throw new Error(
        'Mailbox import includes a message outside its original graph.',
      )
    this.#commit(decodeStore(Buffer.from(JSON.stringify(next))), [...ids])
  }

  has(sessionId: string): boolean {
    return this.#store.sessions.some(({ id }) => id === sessionId)
  }

  hasServedConversation(sessionId: string): boolean {
    return (
      this.#store.sessions.find(({ id }) => id === sessionId)
        ?.servedConversation === 1
    )
  }

  markServedConversation(sessionId: string): void {
    const current = this.#session(sessionId)
    if (!current) throw new Error('Unknown coordination session')
    if (!current.servedConversation)
      this.#replace({ ...current, servedConversation: 1 })
  }

  #checkCapacity(additional: number) {
    if (
      this.#store.sessions.length + this.#reservations.size + additional >
      MAX_SESSIONS
    )
      throw new Error('Coordination host is full')
  }

  /** Hold a registry seat during admission without writing or exposing an identity. */
  reserveOwned(
    sessionId: string,
    label: string,
    digest: string,
  ): { commit(): CoordinationSession; release(): void } {
    const id = idSchema.parse(sessionId)
    idSchema.parse(label)
    if (
      !digestSchema.safeParse(digest).success ||
      this.has(id) ||
      this.#reservations.has(id)
    )
      throw new Error('Coordination session ownership could not be allocated.')
    this.#checkCapacity(1)
    const session: Session = {
      id,
      label,
      role: 'orchestrator',
      entries: [],
      ownerDigest: digest,
    }
    this.#reservations.set(id, session)
    const active = () => this.#reservations.get(id) === session
    const release = () => {
      if (active()) this.#reservations.delete(id)
    }
    return {
      commit: () => {
        if (!active()) throw new Error('Coordination reservation is no longer active.')
        try {
          // Transfer the held seat to the committed registry before notifying.
          this.#commit(
            { ...this.#store, sessions: [...this.#store.sessions, session] },
            [id],
            release,
          )
          return this.open(id)
        } finally {
          release()
        }
      },
      release,
    }
  }

  /** Atomically admit a new possessed session, not an unowned placeholder. */
  openOwned(sessionId: string, label: string, digest: string): CoordinationSession {
    return this.reserveOwned(sessionId, label, digest).commit()
  }

  /** Host-only. Store a digest, never the possession secret or a UI-visible proof. */
  ownerProof(sessionId: string, digest?: string): string | undefined {
    const session = this.#store.sessions.find(({ id }) => id === sessionId)
    if (!session || digest === undefined || session.ownerDigest)
      return session?.ownerDigest
    if (!/^[a-f0-9]{64}$/.test(digest))
      throw new Error('Invalid coordination ownership digest')
    this.#replace({ ...session, ownerDigest: digest })
    return digest
  }

  open(
    sessionId: string,
    label = this.#store.sessions.find(({ id }) => id === sessionId)?.label ??
      sessionId,
  ): CoordinationSession {
    const id = idSchema.parse(sessionId)
    idSchema.parse(label)
    const previous = this.#store.sessions.find((session) => session.id === id)
    if (!previous) {
      if (this.#reservations.has(id))
        throw new Error('Coordination session is reserved for owned admission.')
      this.#checkCapacity(1)
    }
    if (previous?.label !== label) {
      const next = previous
        ? { ...previous, label }
        : { id, label, role: 'orchestrator' as const, entries: [] }
      const sessions = previous
        ? this.#store.sessions.map((session) =>
            session.id === id ? next : session,
          )
        : [...this.#store.sessions, next]
      this.#commit({ ...this.#store, sessions }, [
        id,
        ...this.#peers(id).map(({ id }) => id),
      ])
    }
    const handle: CoordinationSession = {
      id,
      durable: this.#file !== undefined,
      control: async (request, signal) => this.#control(id, request, signal),
      subscribe: (listener) => this.#subscribe(id, listener),
      pending: (excludeIds) => {
        const excluded = excludeIds === undefined
          ? undefined
          : new Set(coordinationExclusionsSchema.parse(excludeIds))
        return [
          ...this.#taskNotices(id),
          ...this.#visible(id)
            .filter(({ phase }) => phase === 'pending')
            .map(({ envelope }) => copyEnvelope(envelope)),
        ].filter((envelope) => !excluded?.has(envelope.id)).slice(0, MAX_COORDINATION_BATCH)
      },
      acknowledge: (ids) => {
        const parsed = idsSchema.parse(ids)
        this.#ackTaskNotices(id, parsed)
        this.#mark(id, parsed, true)
      },
      publish: (input, forModel = true) => {
        const parsed = envelopeSchema.safeParse(input)
        return (
          parsed.success &&
          this.#enqueue(id, parsed.data, forModel) === 'queued'
        )
      },
      recordLaunch: (input) => {
        const envelope = envelopeSchema.parse(input)
        if (envelope.kind !== 'completion' || peerOf(id, envelope))
          throw new Error('Expected a local completion envelope for launch')
        if (this.#enqueue(id, envelope, false, true) !== 'queued')
          throw new Error('Unable to record coordination launch')
      },
      bindLive: (steer, custody) => this.#bindLive(id, steer, custody),
      interruptTasks: () => this.#interruptTasks(id),
      sendAgentMail: (to, input) =>
        this.#send(
          id,
          to.startsWith(SESSION_PREFIX) ? to.slice(SESSION_PREFIX.length) : to,
          input,
        ),
    }
    return Object.freeze(handle)
  }

  #session(id: string) {
    return this.#store.sessions.find((session) => session.id === id)!
  }
  #grants(a: string, b: string) {
    return a === b
      ? undefined
      : this.#store.pairs.find(
          ({ members }) => members.includes(a) && members.includes(b),
        )?.grants
  }
  #peers(id: string) {
    return this.#store.pairs.flatMap(({ members, grants }) => {
      if (!members.includes(id)) return []
      const peer = this.#session(members[0] === id ? members[1] : members[0])
      return [
        {
          id: peer.id,
          label: peer.label,
          role: peer.role,
          grants: [...grants],
          ...(grants.includes('observe') && {
            active: this.#live.has(peer.id),
          }),
        },
      ]
    })
  }
  #revision(id: string) {
    return this.#revisions.get(id) ?? this.#base
  }
  #subscribe(id: string, listener: () => void) {
    const listeners = this.#listeners.get(id) ?? new Set<() => void>()
    this.#listeners.set(id, listeners)
    const wrapped = () => {
      if (listeners.has(wrapped)) listener()
    }
    listeners.add(wrapped)
    return () => {
      listeners.delete(wrapped)
    }
  }
  #change(ids: readonly string[], update: () => void, durable?: Store) {
    const revisions = [...new Set(ids)].map(
      (id) => [id, this.#revision(id) + 1] as const,
    )
    if (
      revisions.some(([, revision]) => revision >= this.#base + REVISION_SPAN)
    )
      throw new Error(
        'Coordination revision capacity exhausted; reopen the host',
      )
    const install = () => {
      update()
      for (const [id, revision] of revisions) this.#revisions.set(id, revision)
      for (const [id] of revisions)
        for (const listener of [...(this.#listeners.get(id) ?? [])]) {
          try {
            listener()
          } catch {
            /* A subscriber cannot roll back a committed change. */
          }
        }
    }
    if (durable && this.#file) this.#file.write(durable, install)
    else install()
  }
  #commit(store: Store, ids: readonly string[], extra?: () => void) {
    this.#change(
      ids,
      () => {
        this.#store = store
        extra?.()
      },
      store,
    )
  }
  #replace(session: Session, extra?: () => void) {
    this.#commit(
      {
        ...this.#store,
        sessions: this.#store.sessions.map((current) =>
          current.id === session.id ? session : current,
        ),
      },
      [
        session.id,
        ...(session.role !== this.#session(session.id).role
          ? this.#peers(session.id).map(({ id }) => id)
          : []),
      ],
      extra,
    )
  }
  #wait(
    id: string,
    revision: number,
    signal?: AbortSignal,
  ): Promise<CoordinationControlReply> {
    if (revision !== this.#revision(id))
      return Promise.resolve(this.#snapshot(id))
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        unsubscribe()
        signal?.removeEventListener('abort', abort)
      }
      const abort = () => {
        cleanup()
        reject(signal?.reason)
      }
      const unsubscribe = this.#subscribe(id, () => {
        cleanup()
        resolve(this.#snapshot(id))
      })
      signal?.addEventListener('abort', abort, { once: true })
    })
  }

  #canRead(id: string, { envelope, phase }: Entry) {
    const peer = peerOf(id, envelope)
    return (
      phase !== 'launch' &&
      (!peer || !!this.#grants(id, peer)?.includes('message'))
    )
  }
  #visible(id: string) {
    return [...this.#session(id).entries, ...(this.#live.get(id)?.nudges ?? [])]
      .filter((entry) => this.#canRead(id, entry))
      .sort((a, b) => a.sequence - b.sequence)
  }
  #taskCommand(id: string, command: unknown): CoordinationControlReply {
    if (!this.#file) return { status: 'unavailable', message: 'Assignments require a durable coordination host.' }
    const parsed = coordinationTaskCommandSchema.safeParse(command)
    if (!parsed.success) return reply('denied')
    const previous = this.#store.tasks ?? []
    const result = applyCoordinationTaskCommand(previous, parsed.data, {
      actor: id, role: this.#session(id).role, now: Date.now(),
      canAssign: (lead, worker) => !!this.#grants(lead, worker)?.includes('assign'),
      isLive: () => this.#live.has(id),
    })
    if (result.entries !== previous)
      this.#commit({ ...this.#store, tasks: [...result.entries] }, result.notify)
    return result.reply
  }
  #interruptTasks(worker: string) {
    const tasks = this.#store.tasks
    if (!tasks?.length) return
    const interrupted = interruptCoordinationTasks(tasks, Date.now(), worker)
    if (interrupted !== tasks) this.#commit({ ...this.#store, tasks: [...interrupted] }, [
      worker, ...tasks.filter((task) => task.worker === worker).map((task) => task.lead),
    ])
  }
  #taskNotices(id: string): AgentEnvelope[] {
    return (this.#store.tasks ?? []).flatMap<AgentEnvelope>((task) => {
      if (task.lead !== id || task.noticeAcknowledged) return []
      const status = coordinationTaskOutcomeSchema.safeParse(task.status)
      if (!status.success) return []
      return [{
        id: `task-result:${task.id}`, kind: 'completion', from: addressOf(task.worker),
        label: this.#session(task.worker).label, createdAt: task.updatedAt,
        text: `Assignment ${task.id} ${status.data}: ${task.summary || task.title}`.slice(0, MAX_COORDINATION_TEXT),
        completion: { jobId: task.id, status: status.data },
      }]
    }).sort((left, right) => left.createdAt - right.createdAt)
  }
  #ackTaskNotices(id: string, ids: readonly string[]) {
    const previous = this.#store.tasks
    if (!previous?.length) return
    const pending = new Set(this.#taskNotices(id).map((notice) => notice.id))
    const tasks = previous.map((task) => {
      const key = `task-result:${task.id}`
      return pending.has(key) && ids.includes(key) ? { ...task, noticeAcknowledged: true as const } : task
    })
    if (tasks.some((task, index) => task !== previous[index]))
      this.#commit({ ...this.#store, tasks }, [id])
  }
  #snapshot(id: string): CoordinationControlReply {
    const { label, role } = this.#session(id)
    const inbox = this.#visible(id)
    const unread = inbox
      .filter(({ read }) => !read)
      .slice(0, MAX_COORDINATION_BATCH)
    const recent = inbox
      .filter(({ read }) => read)
      .reverse()
      .slice(0, MAX_COORDINATION_BATCH - unread.length)
    const snapshot: CoordinationSnapshot = {
      id,
      label,
      role,
      revision: this.#revision(id),
      peers: this.#peers(id),
      ...(this.#file ? { tasks: this.#taskCommand(id, { action: 'list' }).tasks ?? [] } : {}),
      inbox: [...unread, ...recent]
        .sort((a, b) => a.sequence - b.sequence)
        .map(({ envelope, read, sequence }) => ({
          ...copyEnvelope(envelope),
          read,
          sequence,
        })),
    }
    return { status: 'ok', snapshot }
  }
  #mark(id: string, ids: readonly string[], forModel: boolean) {
    const mark = (entry: Entry): Entry => {
      if (!ids.includes(entry.envelope.id) || !this.#canRead(id, entry))
        return entry
      if (forModel)
        return entry.phase === 'pending'
          ? { ...entry, phase: 'settled' }
          : entry
      return entry.read ? entry : { ...entry, read: true }
    }
    const session = this.#session(id)
    const live = this.#live.get(id)
    const entries = session.entries.map(mark)
    const nudges = live?.nudges.map(mark) ?? []
    const updateLive = () => {
      if (live) live.nudges = nudges
    }
    if (entries.some((entry, i) => entry !== session.entries[i]))
      this.#replace({ ...session, entries }, updateLive)
    else if (nudges.some((entry, i) => entry !== live?.nudges[i]))
      this.#change([id], updateLive)
  }

  #enqueue(
    id: string,
    envelope: Entry['envelope'],
    forModel: boolean,
    launch = false,
  ): CoordinationControlReply['status'] {
    const peer = peerOf(id, envelope)
    if (
      peer &&
      (!this.#grants(id, peer)?.includes('message') ||
        envelope.kind === 'completion')
    )
      return 'denied'
    const live = this.#live.get(id)
    const nudge = envelope.kind === 'nudge'
    if (nudge && !live) return 'not-delivered'
    const session = this.#session(id)
    const items = nudge ? live!.nudges : session.entries
    const otherItems = nudge ? session.entries : live?.nudges
    if (otherItems?.some((item) => item.envelope.id === envelope.id))
      return 'denied'
    const existing = items.find((item) => item.envelope.id === envelope.id)
    const entry: Entry = {
      envelope,
      read: false,
      sequence: existing?.sequence ?? this.#revision(id) + 1,
      phase: launch ? 'launch' : forModel ? 'pending' : 'settled',
    }
    let next: Entry[]
    if (existing) {
      if (existing.envelope.from !== envelope.from) return 'denied'
      if (launch) return 'queued' // A retry must not re-arm a settled launch.
      const lateJoinedReceipt =
        existing.recoveredLaunch === true &&
        !peer &&
        existing.envelope.kind === 'completion' &&
        envelope.kind === 'completion' &&
        existing.envelope.completion?.status === 'interrupted' &&
        envelope.completion !== undefined &&
        envelope.completion.status !== 'interrupted' &&
        existing.envelope.completion.jobId === envelope.completion.jobId
      if (existing.phase !== 'launch' && !lateJoinedReceipt) {
        return existing.envelope.kind === envelope.kind &&
          existing.envelope.text === envelope.text &&
          JSON.stringify(existing.envelope.completion) ===
            JSON.stringify(envelope.completion)
          ? 'queued'
          : 'denied'
      }
      if (envelope.kind !== 'completion') return 'denied'
      next = items.map((item) => (item === existing ? entry : item))
    } else {
      const capacity = nudge ? MAX_COORDINATION_BATCH : MAX_NOTICES
      const evict =
        items.length >= capacity
          ? items.find((item) => item.read && item.phase === 'settled')
          : undefined
      if (items.length >= capacity && !evict) return 'full'
      next = [...items.filter((item) => item !== evict), entry]
    }
    if (nudge)
      this.#change([id], () => {
        live!.nudges = next
      })
    else this.#replace({ ...session, entries: next })
    return 'queued'
  }
  #send(
    from: string,
    to: string,
    { id, kind, text }: { id: string; kind: AgentMailKind; text: string },
  ) {
    if (
      !this.#grants(from, to)?.includes('message') ||
      !idSchema.safeParse(id).success ||
      !kindSchema.safeParse(kind).success ||
      !validText(text)
    )
      return reply('denied')
    return reply(
      this.#enqueue(
        to,
        {
          id,
          kind,
          text,
          from: addressOf(from),
          label: this.#session(from).label,
          createdAt: Date.now(),
        },
        true,
      ),
    )
  }
  #bindLive(id: string, steer: Steer, custody?: CoordinationTaskCustody) {
    if (typeof steer !== 'function' || this.#live.has(id) ||
        !matchesCoordinationTaskCustody(this.#store.tasks ?? [], id, custody)) return undefined
    const live: Live = { steer, nudges: [] }
    const observers = this.#peers(id)
      .filter(({ grants }) => grants.includes('observe'))
      .map(({ id }) => id)
    this.#change([id, ...observers], () => {
      this.#live.set(id, live)
    })
    return () => {
      if (this.#live.get(id) !== live) return
      const observers = this.#peers(id)
        .filter(({ grants }) => grants.includes('observe'))
        .map(({ id }) => id)
      this.#change([id, ...observers], () => {
        this.#live.delete(id)
      })
    }
  }

  async #control(
    id: string,
    request: CoordinationControl,
    signal?: AbortSignal,
  ): Promise<CoordinationControlReply> {
    signal?.throwIfAborted()
    switch (request.op) {
      case 'snapshot':
        return this.#snapshot(id)
      case 'wait':
        return this.#wait(id, request.revision, signal)
      case 'invite': {
        const grants = grantsSchema.safeParse(request.grants)
        if (!grants.success) return reply('denied')
        const now = Date.now()
        let count = 0
        for (const [code, invite] of this.#invites) {
          if (invite.expires <= now) this.#invites.delete(code)
          else if (invite.owner === id) count++
        }
        if (count >= MAX_INVITES_PER_SESSION) return reply('full')
        const code = randomBytes(24).toString('base64url')
        this.#invites.set(code, {
          owner: id,
          grants: grants.data,
          expires: now + INVITE_TTL,
        })
        return { status: 'ok', code }
      }
      case 'link': {
        const invite = this.#invites.get(request.code)
        if (
          !invite ||
          invite.expires <= Date.now() ||
          invite.owner === id ||
          this.#grants(id, invite.owner)
        )
          return reply('denied')
        if (this.#store.pairs.length >= MAX_PAIRS) return reply('full')
        const pairs = [
          ...this.#store.pairs,
          {
            members: [id, invite.owner] as [string, string],
            grants: invite.grants,
          },
        ]
        this.#commit({ ...this.#store, pairs }, [id, invite.owner], () => {
          this.#invites.delete(request.code)
        })
        return reply('ok')
      }
      case 'unlink': {
        const { peer } = request
        if (!this.#grants(id, peer)) return reply('denied')
        // Explicit revocation discards both directions of queued peer mail so a
        // later, independent grant cannot expose mail from the revoked link.
        const keep = (owner: string, items: Entry[]) =>
          items.filter(
            ({ envelope }) =>
              envelope.from !== addressOf(owner === id ? peer : id),
          )
        const pairs = this.#store.pairs.filter(
          ({ members }) => !(members.includes(id) && members.includes(peer)),
        )
        const sessions = this.#store.sessions.map((session) =>
          session.id === id || session.id === peer
            ? { ...session, entries: keep(session.id, session.entries) }
            : session,
        )
        const tasks = this.#store.tasks
          ? [...revokeCoordinationTasks(this.#store.tasks, Date.now(), id, peer)]
          : undefined
        this.#commit({ ...this.#store, pairs, sessions, ...(tasks ? { tasks } : {}) }, [id, peer], () => {
          // Codes are not peer-specific. Revoke all outstanding codes from
          // both participants so the former link requires fresh consent.
          for (const [code, invite] of this.#invites) {
            if (invite.owner === id || invite.owner === peer)
              this.#invites.delete(code)
          }
          for (const owner of [id, peer]) {
            const live = this.#live.get(owner)
            if (live) live.nudges = keep(owner, live.nudges)
          }
        })
        return reply('ok')
      }
      case 'read': {
        const ids = idsSchema.safeParse(request.ids)
        if (!ids.success) return reply('denied')
        this.#mark(id, ids.data, false)
        return reply('ok')
      }
      case 'send':
        return this.#send(id, request.peer, {
          id: randomUUID(),
          kind: request.kind,
          text: request.text,
        })
      case 'steer': {
        const grants = this.#grants(id, request.peer)
        if (!grants?.includes('steer') || !validText(request.text))
          return reply('denied')
        const live = this.#live.get(request.peer)
        if (!live) return reply('not-delivered')
        const allowed = () =>
          !signal?.aborted &&
          this.#live.get(request.peer) === live &&
          this.#grants(id, request.peer) === grants
        try {
          return reply(
            (await live.steer(request.text, allowed)) === 'applied'
              ? 'applied'
              : 'not-delivered',
          )
        } catch {
          return reply('not-delivered')
        }
      }
      case 'task':
        return this.#taskCommand(id, request.command)
      case 'role': {
        const role = roleSchema.safeParse(request.role)
        if (!role.success) return reply('denied')
        const session = this.#session(id)
        if (session.role !== role.data)
          this.#replace({ ...session, role: role.data })
        return reply('ok')
      }
      default:
        return reply('denied')
    }
  }
}
