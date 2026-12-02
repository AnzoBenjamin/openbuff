import net from 'node:net'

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

export type AuthorityScalar = string | number | boolean | null
export interface AuthorityRecord {
  repositoryId: string
  backend: 'ts' | 'native'
  epoch: number
  phase: 'ts-active' | 'ts-quiescing' | 'native-active'
  namespace: string
  protocol: number
  storeSchema: number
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
    this.waiting = null
    clearTimeout(pending.timer)
    try {
      pending.resolve(JSON.parse(line) as Reply)
    } catch {
      pending.reject(new RepositoryAuthorityUnavailable('the daemon sent a malformed reply'))
    }
  }

  /** Requests are serialised on one connection. */
  request(op: string, fields: Record<string, unknown> = {}): Promise<Reply> {
    const run = async (): Promise<Reply> => {
      if (this.failure) throw this.failure
      const reply = await new Promise<Reply>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.fail(new RepositoryAuthorityUnavailable(`${op} timed out`))
          this.socket.destroy()
        }, this.timeoutMs)
        this.waiting = { resolve, reject, timer }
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
  releaseTsWriter = (holder: string) => this.request('unenroll', { holder })
  quiesce = () => this.request('quiesce')
  abandonQuiesce = () => this.request('abandon-quiesce')
  activate = (expectedEpoch: number, legacy: { unresolvedTransactions: number; childState: number }) =>
    this.request('activate', { expectedEpoch, legacy }) as Promise<{ epoch: number }>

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

  journal = (sinceSeq = 0, limit = 500) =>
    this.request('journal', { sinceSeq, limit }) as Promise<{ entries: AuthorityJournalEntry[] }>
}
