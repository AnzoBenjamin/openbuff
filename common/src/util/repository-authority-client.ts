import { AsyncLocalStorage } from 'node:async_hooks'
import net from 'node:net'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { lstat, realpath } from 'node:fs/promises'
import { isRepositoryAuthorityEndpoint } from './repository-authority-endpoint'
export { isRepositoryAuthorityEndpoint } from './repository-authority-endpoint'

/**
 * Client for the native repository authority daemon (`openbuff-native daemon`).
 *
 * Contract this client keeps:
 * - Every refusal is typed (`RepositoryAuthorityRefusal`, stable `code`).
 * - A lost connection, daemon death or timeout is `RepositoryAuthorityUnavailable`.
 *   There is deliberately no fallback to a TS backend: callers surface the
 *   outage and keep their identities, reservations and receipts.
 * - The protocol is negotiated with `hello` before any other request. Protocol
 *   0 or an unknown protocol gets `version-refused`.
 */

export const REPOSITORY_AUTHORITY_PROTOCOL = 1
export const REPOSITORY_AUTHORITY_BINDING = '.openbuff/repository-authority-store.json'

const socketContext = new AsyncLocalStorage<{ socketPath?: string }>()
export function withRepositoryAuthoritySocket<T>(socketPath: string | undefined, operation: () => T): T {
  return socketContext.run({ socketPath }, operation)
}
export function getRepositoryAuthoritySocket(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const captured = socketContext.getStore()
  return captured ? captured.socketPath : env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
}

export type RepositoryLaneValidation = { laneId: string; receiptId: string; validationId: string }
export type LaneValidationOutcome = {
  exitCode: number | null
  stdoutDigest: string
  stderrDigest: string
  cleanupConfirmed: boolean
  passed: boolean
}
export type RepositoryLandingChange = { path: string; mode: '0' | '100644' | '100755' | '120000'; contentHex?: string }

export type AuthorityScalar = string | number | boolean | null
export interface AuthorityRecord {
  repositoryId: string
  root?: string
  backend: 'ts' | 'native'
  epoch: number
  phase: 'ts-active' | 'ts-quiescing' | 'native-active'
  namespace: string
  protocol: number
  storeSchema: number
  intelligenceCapabilities?: string[]
}

export async function hasRepositoryAuthorityBinding(root: string): Promise<boolean> {
  try {
    await lstat(path.join(root, REPOSITORY_AUTHORITY_BINDING))
    return true
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw new RepositoryAuthorityUnavailable('cannot inspect the repository authority binding')
  }
}

/** A run can leave supervised work behind after the final response. */
export async function enrollTsRepositoryRun(root: string, socketPath: string): Promise<(cleanupConfirmed: boolean) => Promise<void>> {
  const canonicalRoot = await realpath(root)
  const { client, record } = await RepositoryAuthorityClient.connect({ socketPath })
  const holder = randomUUID()
  const ttlMs = 60_000
  try {
    if (record.root !== canonicalRoot)
      throw new RepositoryAuthorityUnavailable('daemon and SDK run refer to different repositories')
    await client.enrollTsWriter(holder, 'sdk-run-and-children', ttlMs)
  } catch (error) {
    client.close()
    throw error
  }
  const timer = setInterval(() => {
    // A lost renewal leaves this holder recorded and blocking cutover.
    void client.renewTsWriter(record.epoch, holder, ttlMs).catch(() => clearInterval(timer))
  }, ttlMs / 3).unref()
  return async (cleanupConfirmed) => {
    clearInterval(timer)
    try {
      if (cleanupConfirmed) await client.releaseTsWriter(holder)
    } finally {
      client.close()
    }
  }
}

export async function withTsRepositoryWriter<T>(options: {
  root: string
  socketPath?: string
  operation: () => Promise<T>
}): Promise<T> {
  const { root, socketPath, operation } = options
  if (!socketPath) {
    if (await hasRepositoryAuthorityBinding(root))
      throw new RepositoryAuthorityUnavailable('the repository is bound to a daemon; select its trusted socket')
    return operation()
  }
  if (!isRepositoryAuthorityEndpoint(socketPath)) throw new RepositoryAuthorityUnavailable('select an absolute Unix socket or local Windows authority named pipe')
  const { client, record } = await RepositoryAuthorityClient.connect({ socketPath })
  try {
    if (record.root !== root) throw new RepositoryAuthorityUnavailable('daemon and writer refer to different repositories')
    if (record.backend !== 'ts')
      throw new RepositoryAuthorityRefusal('not-ts-active', 'the native backend is active')
    const holder = randomUUID()
    await client.enrollTsWriter(holder, 'sdk-mutation-broker', 60_000)
    try {
      return await operation()
    } finally {
      await client.releaseTsWriter(holder)
    }
  } finally {
    client.close()
  }
}
export type LegacyChildSnapshot = {
  childId: string
  parentId: string
  kind: 'detached' | 'supervised'
  runId?: string
  outcome?: object
}

export type ChildAuthorityFence = {
  childId: string
  epoch: number
  generation: number
  ownerSecret: string
}

export type ChildProcessMonitor = { childId: string; epoch: number; monitorSecret: string }

export type ChildAuthorityObservation = {
  childId: string
  kind: 'detached' | 'supervised' | 'lane'
  owner: string
  runId: string
  parentId: string
  originalEpoch: number
  generation: number
  expiresMs: number
  expired: boolean
  phase: 'live' | 'unknown' | 'settled'
  cancelRequested: boolean
  outcome: unknown
}

export type LegacyTransactionEntry = {
  path: string
  beforeHash: string | null
  beforeBytes?: string
  beforeMode?: number
  afterKnown: boolean
  afterHash?: string | null
  afterMode?: number
  parent?: { canonicalPath: string; dev: string; ino: string }
  actionId?: string
  proof?: { receiptId: string; actionId: string; dev?: string; ino?: string; ctimeNs?: string; mode?: number }
}

export type LegacyTransactionSnapshot = {
  transactionId: string
  operationId: string
  startedAt: string
  mayAlreadyBeCommitted: boolean
  entries: LegacyTransactionEntry[]
}

/** Full-width filesystem device/volume and file identifier, encoded as decimal strings. */
export type NativeMutationFileIdentity = { dev: string; ino: string }

export type NativeTransactionChange = {
  /** If present, the daemon must admit this exact filesystem object, not just equal bytes. */
  expectedIdentity?: NativeMutationFileIdentity
  /** Windows move: copy security from an exact leased deletion in this group. */
  securityFrom?: string
  scope: string
  basis: string | null
  contentHex: string | null
  generation: number
  mode?: number
  requireParent: boolean
}

export type NativeTransactionOutcome = {
  transactionId: string
  status: 'committed' | 'aborted' | 'rolled-back' | 'recovery-required'
  restored: string[]
  /** Verified postimages from an identity-guarded commit, never a client-side reread. */
  postImages?: Array<{ scope: string; identity: NativeMutationFileIdentity }>
  unresolved?: Array<{ scope: string; reason: string }>
  scope?: string
  reason?: string
}

export interface AuthorityStatus extends AuthorityRecord {
  enrollments: Array<{ holder: string; label: string; expired: boolean }>
  unresolvedIntents: number
  tickets: number
}
export interface AuthorityJournalEntry {
  seq: number
  epoch: number
  ticket: string | null
  kind: string
  scope: string | null
  basis: string | null
  afterHash: string | null
  observed: string | null
  detail: string | null
  intentSeq: number | null
}
export interface AuthorityIdentity {
  sessionId: string
  runId: string
  turnId: string
  taskId: string
  actionId: string
  attemptId: string
}

export class RepositoryAuthorityRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(`${code}: ${message}`)
    this.name = 'RepositoryAuthorityRefusal'
  }
}

export class RepositoryAuthorityUnavailable extends Error {
  readonly code = 'authority-unavailable'
  constructor(message: string) {
    super(`authority-unavailable: ${message}`)
    this.name = 'RepositoryAuthorityUnavailable'
  }
}

type Reply = Record<string, any>

export class RepositoryAuthorityClient {
  private buffer = ''
  private waiting: {
    resolve: (reply: Reply) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
    publication?: { transactionId: string; check: () => void | Promise<void>; started: boolean; expiresAt: number; authorized?: boolean }
  } | null = null
  private failure: Error | null = null
  private chain: Promise<unknown> = Promise.resolve()

  private constructor(
    private readonly socket: net.Socket,
    private readonly timeoutMs: number,
  ) {
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      this.buffer += chunk
      let newline = this.buffer.indexOf('\n')
      while (newline >= 0) {
        const line = this.buffer.slice(0, newline)
        this.buffer = this.buffer.slice(newline + 1)
        this.deliver(line)
        newline = this.buffer.indexOf('\n')
      }
    })
    const lost = (reason: string) => this.fail(new RepositoryAuthorityUnavailable(reason))
    socket.on('error', (error) => lost(error.message))
    socket.on('close', () => lost('the connection closed'))
  }

  /** Connect and negotiate. Never falls back to another backend. */
  static async connect(options: {
    socketPath: string
    timeoutMs?: number
    protocol?: number
  }): Promise<{ client: RepositoryAuthorityClient; record: AuthorityRecord }> {
    if (!isRepositoryAuthorityEndpoint(options.socketPath))
      throw new RepositoryAuthorityUnavailable('select an absolute Unix socket or local Windows authority named pipe')
    const timeoutMs = options.timeoutMs ?? 5000
    const socket = await new Promise<net.Socket>((resolve, reject) => {
      const attempt = net.createConnection(options.socketPath)
      const timer = setTimeout(() => {
        attempt.destroy()
        reject(new RepositoryAuthorityUnavailable('connect timed out'))
      }, timeoutMs)
      attempt.once('connect', () => {
        clearTimeout(timer)
        resolve(attempt)
      })
      attempt.once('error', (error) => {
        clearTimeout(timer)
        reject(new RepositoryAuthorityUnavailable(error.message))
      })
    })
    const client = new RepositoryAuthorityClient(socket, timeoutMs)
    try {
      const record = (await client.request('hello', {
        protocol: options.protocol ?? REPOSITORY_AUTHORITY_PROTOCOL,
      })) as unknown as AuthorityRecord
      return { client, record }
    } catch (error) {
      client.close()
      throw error
    }
  }

  unref(): void { this.socket.unref() }

  close(): void {
    this.socket.destroy()
  }

  get connected(): boolean {
    return this.failure === null && !this.socket.destroyed
  }

  private fail(error: Error): void {
    this.failure ??= error
    if (this.waiting) {
      const pending = this.waiting
      this.waiting = null
      clearTimeout(pending.timer)
      pending.reject(this.failure)
    }
  }

  private deliver(line: string): void {
    const pending = this.waiting
    if (!pending) return
    let reply: Reply
    try { reply = JSON.parse(line) as Reply }
    catch { this.fail(new RepositoryAuthorityUnavailable('the daemon sent a malformed reply')); this.socket.destroy(); return }
    if (!reply || typeof reply !== 'object' || Array.isArray(reply)) {
      this.fail(new RepositoryAuthorityUnavailable('the daemon sent a non-object reply'))
      this.socket.destroy(); return
    }
    if (Object.hasOwn(reply, 'publicationCheck')) {
      const guard = pending.publication
      if (!guard || guard.started || reply.ok !== true ||
          reply.publicationCheck?.transactionId !== guard.transactionId) {
        this.fail(new RepositoryAuthorityUnavailable('unexpected native publication checkpoint'))
        this.socket.destroy(); return
      }
      guard.started = true
      void Promise.resolve().then(guard.check).then(() => true, () => false).then(authorized => {
        // The original deadline covers both staging and the callback. A late
        // callback cannot authorize an expired or replaced request.
        if (this.waiting !== pending || this.failure || this.socket.destroyed) return
        if (performance.now() >= guard.expiresAt) {
          this.fail(new RepositoryAuthorityUnavailable('publication authorization timed out'))
          this.socket.destroy(); return
        }
        guard.authorized = authorized
        this.socket.write(JSON.stringify({ op: 'authorize-publication', transactionId: guard.transactionId, authorized }) + '\n', error => {
          if (error) this.fail(new RepositoryAuthorityUnavailable(error.message))
        })
      })
      return
    }
    const replay = pending.publication && !pending.publication.started && reply.publicationCheckReplayed === true &&
      reply.transactionId === pending.publication.transactionId
    if (pending.publication && reply.status === 'committed' &&
        (reply.transactionId !== pending.publication.transactionId || pending.publication.authorized !== true && !replay)) {
      this.fail(new RepositoryAuthorityUnavailable('native commit omitted its required publication checkpoint'))
      this.socket.destroy(); return
    }
    this.waiting = null
    clearTimeout(pending.timer)
    pending.resolve(reply)
  }

  /** Requests are serialised on one connection. Publication checks must use
   * read-only local observations; another request on this connection deadlocks. */
  request(op: string, fields: Record<string, unknown> = {}, publication?: { transactionId: string; check: () => void | Promise<void> }): Promise<Reply> {
    const run = async (): Promise<Reply> => {
      if (this.failure) throw this.failure
      const expiresAt = performance.now() + this.timeoutMs
      const reply = await new Promise<Reply>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.fail(new RepositoryAuthorityUnavailable(`${op} timed out`))
          this.socket.destroy()
        }, this.timeoutMs)
        this.waiting = { resolve, reject, timer, ...(publication ? { publication: { ...publication, started: false, expiresAt } } : {}) }
        this.socket.write(JSON.stringify({ op, ...fields }) + '\n', (error) => {
          if (error) this.fail(new RepositoryAuthorityUnavailable(error.message))
        })
      })
      if (reply.ok === true) return reply
      throw new RepositoryAuthorityRefusal(
        String(reply.error ?? 'unknown'),
        String(reply.message ?? ''),
        reply.detail,
      )
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }

  // ---- typed operations ----------------------------------------------------

  status = () => this.request('status') as Promise<AuthorityStatus>
  register = (identity: AuthorityIdentity) =>
    this.request('register', { ...identity }) as Promise<{
      ticket: string
      epoch: number
      adopted: boolean
    }>

  /** A TS-backend participant. Refused while quiescing or once native is active. */
  enrollTsWriter = (holder: string, label: string, ttlMs: number) =>
    this.request('enroll', { holder, label, ttlMs })
  renewTsWriter = (epoch: number, holder: string, ttlMs: number) =>
    this.request('renew-enrollment', { epoch, holder, ttlMs }) as Promise<{ epoch: number; expiresMs: number }>
  releaseTsWriter = (holder: string) => this.request('unenroll', { holder })
  quiesce = () => this.request('quiesce') as Promise<{ migrationId: string; enrollments: AuthorityStatus['enrollments'] }>
  stageLegacyTransactions = (input: {
    epoch: number; migrationId: string; sourceDigest: string; transactions: LegacyTransactionSnapshot[]
  }) => this.request('stage-legacy-transactions', input) as Promise<{ manifestDigest: string; transactions: number }>
  legacyStatus = () => this.request('legacy-status') as Promise<{
    epoch: number; sourceDigest: string | null
    transactions: Array<{ transactionId: string; terminal: boolean; outcome: unknown }>
  }>
  abandonQuiesce = () => this.request('abandon-quiesce')
  activate = (expectedEpoch: number, legacy: { unresolvedTransactions: number; childState: number; manifestDigest?: string }) =>
    this.request('activate', { expectedEpoch, legacy }) as Promise<{ epoch: number }>

  childRegister = (input: Omit<ChildAuthorityFence, 'generation'> & {
    owner: string; runId: string; parentId: string; kind: ChildAuthorityObservation['kind']; ttlMs: number
    monitorSecret?: string
  }) => this.request('child-register', input) as Promise<{ generation: number }>
  childMonitor = (input: ChildProcessMonitor & { ttlMs: number }) =>
    this.request('child-monitor', input) as Promise<{ generation: number; cancelRequested: boolean }>
  childRenew = (input: ChildAuthorityFence & { ttlMs: number }) =>
    this.request('child-renew', input) as Promise<{ generation: number; cancelRequested: boolean }>
  childAdopt = (input: ChildAuthorityFence & { owner: string; newOwnerSecret: string; ttlMs: number }) =>
    this.request('child-adopt', input) as Promise<{ generation: number; cancelRequested: boolean }>
  childCancel = (input: ChildAuthorityFence) =>
    this.request('child-cancel', input) as Promise<{ requested: boolean }>
  childSettle = (input: (ChildAuthorityFence | ChildProcessMonitor) & { cleanupConfirmed: boolean; outcome: object }) =>
    this.request('child-settle', input)
  stageLegacyChildren = (input: { epoch: number; migrationId: string; children: LegacyChildSnapshot[] }) =>
    this.request('stage-legacy-children', input) as Promise<{ toImport: number; unknown: number }>
  childInventory = () => this.request('child-inventory') as Promise<{
    total: number; unresolved: number; children: ChildAuthorityObservation[]
  }>

  leaseAcquire = (epoch: number, ticket: string, scope: string, ttlMs: number) =>
    this.request('lease-acquire', { epoch, ticket, scope, ttlMs }) as Promise<{
      generation: number
      expiresMs: number
    }>
  leaseRenew = (epoch: number, ticket: string, scope: string, generation: number, ttlMs: number) =>
    this.request('lease-renew', { epoch, ticket, scope, generation, ttlMs })
  leaseRelease = (epoch: number, ticket: string, scope: string, generation: number) =>
    this.request('lease-release', { epoch, ticket, scope, generation })

  /** `basis` is the sha256 label the caller captured, or null to create. */
  commit = (input: {
    epoch: number
    ticket: string
    scope: string
    generation: number
    content: Uint8Array | string
    basis: string | null
  }) =>
    this.request('commit', {
      epoch: input.epoch,
      ticket: input.ticket,
      scope: input.scope,
      generation: input.generation,
      contentHex: Buffer.from(input.content).toString('hex'),
      basis: input.basis,
    }) as Promise<{ seq: number; intentSeq: number; afterHash: string; epoch: number }>

  commitTransaction = (input: {
    epoch: number
    ticket: string
    transactionId: string
    changes: NativeTransactionChange[]
  }, beforePublish?: () => void | Promise<void>) => this.request(
    // Older daemons must refuse an unknown operation, not ignore the guard.
    beforePublish ? 'commit-transaction-with-publication-check' : input.changes.some(change => change.expectedIdentity !== undefined)
      ? 'commit-transaction-with-identity' : 'commit-transaction', input,
    beforePublish ? { transactionId: input.transactionId, check: beforePublish } : undefined,
  ) as Promise<NativeTransactionOutcome>

  recoverTransactions = (epoch: number) =>
    this.request('recover-transactions', { epoch }) as Promise<{ transactions: NativeTransactionOutcome[] }>

  journal = (sinceSeq = 0, limit = 500) =>
    this.request('journal', { sinceSeq, limit }) as Promise<{ entries: AuthorityJournalEntry[] }>

  publishRunEvent = (input: { epoch: number; ticket: string; runId: string; eventId: string; event: object }) =>
    this.request('publish-run-event', input) as Promise<{ sequence: number }>
  readRunEvents = (epoch: number, runId: string, after = 0, limit = 100) =>
    this.request('read-run-events', { epoch, runId, after, limit }) as Promise<{
      events: Array<{ sequence: number; createdAt: number; event: unknown }>
    }>

  publishSnapshot = (input: {
    epoch: number; ticket: string; generation: number
    commit: string; tree: string; head: string; parent: string | null
  }) => this.request('snapshot-publish', input) as Promise<{ commit: string; epoch: number; alreadyPublished: boolean }>

  indexRequest = <T>(operation: 'get' | 'query' | 'batch' | 'stats', input: Record<string, unknown>): Promise<T> =>
    this.request(`index-${operation}`, input) as Promise<T>

  intelligenceV2 = (input: {
    epoch: number
    ticket: string
    scope: { repositoryId: string; worktreeId: string }
    method: string
    params: Record<string, unknown>
  }) => this.request('intelligence-v2', input) as Promise<Record<string, unknown>>

  recordLaneValidation = (input: Omit<RepositoryLaneValidation, 'validationId'> & {
    epoch: number; ticket: string; generation: number; baseCommit: string; contractDigest: string
    checkout: string; checkoutIdentity: string; outcome: LaneValidationOutcome
  }) => this.request('record-lane-validation', input) as Promise<{ validationId: string }>

  land = (input: {
    epoch: number; ticket: string; generation: number
    landingId: string; baseRef: string; baseCommit: string; tree: string
    changes: readonly RepositoryLandingChange[]
    validations: readonly RepositoryLaneValidation[]
  }) => this.request('land', input) as Promise<{ ref: string; commit: string; tree: string; epoch: number; alreadyPublished: boolean }>
}
