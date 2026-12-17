import { randomUUID } from 'node:crypto'
import {
  controlledRequest,
  nativeRequestFields,
  type NativeRequestControl,
} from './request-control'
import {
  hasRepositoryAuthorityBinding,
  isRepositoryAuthorityEndpoint,
  REPOSITORY_AUTHORITY_PROTOCOL,
  RepositoryAuthorityClient,
  RepositoryAuthorityUnavailable,
} from '@codebuff/common/util/repository-authority-client'

export class RepositoryServiceError extends Error {
  constructor(
    message: string,
    readonly outcome: 'unavailable' | 'protocol' | 'indeterminate',
    readonly operationId?: string,
  ) {
    super(message)
    this.name = 'RepositoryServiceError'
  }
}

type Fields = Record<string, unknown>
interface FramedSocket {
  connected(): boolean
  call<T>(
    version: 2,
    method: string,
    params: Fields,
    mutation?: boolean,
    control?: NativeRequestControl,
  ): Promise<T>
  destroy(): void
}

interface Connection {
  handle: string
  supportedCapabilities: string[]
  connected(): boolean
  call(
    method: string,
    params: Fields,
    mutation: boolean,
    control?: NativeRequestControl,
  ): Promise<Fields>
  destroy(): void
}

export interface NativeTransportOptions {
  canonicalRoot: string
  socketPath?: string
  repositoryId?: string
  worktreeId?: string
  clientId?: string
  timeoutMs?: number
  mandatoryCapabilities?: string[]
  openStandalone(): Promise<FramedSocket>
  onClose?(): void
}

const required = [
  'open_generation',
  'query',
  'query_current',
  'read_evidence',
  'apply_mutations',
  'reconcile',
  'watch_health',
  'get_status',
  'recover',
]

async function openStandalone(
  options: NativeTransportOptions,
): Promise<Connection> {
  const socket = await options.openStandalone()
  try {
    const mandatoryCapabilities = options.mandatoryCapabilities ?? required
    const hello = await socket.call<Fields>(2, 'hello', {
      canonicalRoot: options.canonicalRoot,
      repositoryId: options.repositoryId,
      worktreeId: options.worktreeId,
      clientId: options.clientId ?? `ts-cli-${process.pid}`,
      mandatoryCapabilities,
    })
    const { handle, supportedCapabilities } = hello
    if (
      hello.accepted !== true ||
      hello.protocolVersion !== 2 ||
      hello.backend !== 'rust-intelligence-v2' ||
      typeof handle !== 'string' ||
      !handle ||
      !Array.isArray(supportedCapabilities) ||
      !mandatoryCapabilities.every((cap) => supportedCapabilities.includes(cap))
    ) {
      throw new RepositoryServiceError(
        'Repository v2 capability handshake rejected',
        'protocol',
      )
    }
    return {
      handle,
      supportedCapabilities,
      connected: socket.connected,
      call: (method, params, mutation, control) =>
        socket.call(2, method, { ...params, handle }, mutation, control),
      destroy: socket.destroy,
    }
  } catch (error) {
    socket.destroy()
    throw error
  }
}

// The daemon owns the scoped engine handle. Pin the registered authority to the
// original identity across reconnects, including its epoch and namespace.
function authorityConnector(
  options: NativeTransportOptions,
  socketPath: string,
) {
  const host = randomUUID()
  let epoch: number | undefined
  let repositoryId = options.repositoryId
  let worktreeId = options.worktreeId
  return async (): Promise<Connection> => {
    if (!isRepositoryAuthorityEndpoint(socketPath)) {
      throw new RepositoryAuthorityUnavailable(
        'invalid repository daemon socket',
      )
    }
    const { client, record } = await RepositoryAuthorityClient.connect({
      socketPath,
      timeoutMs: options.timeoutMs,
    })
    try {
      if (
        record.root !== options.canonicalRoot ||
        record.protocol !== REPOSITORY_AUTHORITY_PROTOCOL
      ) {
        throw new RepositoryAuthorityUnavailable(
          'repository root or authority protocol mismatch',
        )
      }
      if (record.backend !== 'native' || record.phase !== 'native-active') {
        throw new RepositoryAuthorityUnavailable(
          'index requires a native-active authority',
        )
      }
      if (
        !Number.isSafeInteger(record.epoch) ||
        record.epoch < 1 ||
        typeof record.repositoryId !== 'string' ||
        !record.repositoryId ||
        typeof record.namespace !== 'string' ||
        !record.namespace ||
        record.namespace === '@objects' ||
        (epoch !== undefined && record.epoch !== epoch) ||
        (repositoryId !== undefined && repositoryId !== record.repositoryId) ||
        (worktreeId !== undefined && worktreeId !== record.namespace)
      ) {
        throw new RepositoryAuthorityUnavailable(
          'repository authority scope or epoch mismatch',
        )
      }
      const scope = {
        repositoryId: record.repositoryId,
        worktreeId: record.namespace,
      }
      const registration = await client.register({
        sessionId: host,
        runId: host,
        turnId: host,
        taskId: record.namespace,
        actionId: 'publish-index',
        attemptId: host,
      })
      if (
        registration.epoch !== record.epoch ||
        typeof registration.ticket !== 'string' ||
        !registration.ticket
      ) {
        throw new RepositoryAuthorityUnavailable(
          'repository authority ticket or epoch mismatch',
        )
      }
      // Older authority daemons only guarantee the original v2 operations.
      const capabilities = record.intelligenceCapabilities ?? required
      if (
        !Array.isArray(capabilities) ||
        !capabilities.every((cap) => typeof cap === 'string') ||
        !(options.mandatoryCapabilities ?? required).every((cap) =>
          capabilities.includes(cap),
        )
      ) {
        throw new RepositoryServiceError(
          'Repository authority lacks required intelligence capabilities',
          'protocol',
        )
      }
      epoch = record.epoch
      repositoryId = record.repositoryId
      worktreeId = record.namespace
      client.unref()
      return {
        handle: host,
        supportedCapabilities: capabilities,
        connected: () => client.connected,
        async call(method, params, mutation, control) {
          if (
            params.expectedEpoch !== undefined &&
            params.expectedEpoch !== record.epoch
          ) {
            throw new RepositoryServiceError(
              'Repository authority epoch mismatch',
              'protocol',
            )
          }
          const pending = client.intelligenceV2({
            method,
            params,
            epoch: record.epoch,
            scope,
            ticket: registration.ticket,
          })
          const reply = await controlledRequest(pending, control, () => {
            // Authority request/reply streams are serialized. Cancellation
            // uses an independently authenticated connection to the same
            // authority; it cannot queue behind the request it cancels.
            if (typeof params.requestId !== 'string') return
            void RepositoryAuthorityClient.connect({
              socketPath,
              timeoutMs: 1_000,
            })
              .then(async ({ client: cancellation, record: current }) => {
                try {
                  if (
                    current.epoch !== record.epoch ||
                    current.repositoryId !== record.repositoryId ||
                    current.namespace !== record.namespace
                  )
                    return
                  await cancellation.intelligenceV2({
                    method: 'cancel',
                    params: { targetRequestId: params.requestId },
                    epoch: record.epoch,
                    scope,
                    ticket: registration.ticket,
                  })
                } finally {
                  cancellation.close()
                }
              })
              .catch(() => {})
          })
          if (
            reply.epoch !== record.epoch ||
            reply.owner !== 'openbuff-native'
          ) {
            throw new RepositoryServiceError(
              'Invalid repository authority owner or epoch',
              mutation ? 'indeterminate' : 'protocol',
            )
          }
          return reply
        },
        destroy: () => client.close(),
      }
    } catch (error) {
      client.close()
      throw error
    }
  }
}

const staleHandle =
  /^(?:Unknown or expired scoped handle|Scoped handle expired due to idle timeout|Handle does not belong to this connection|Repository protocol v2 requires hello capability handshake first)$/

/** A socket and its v2 handshake are replaced together. Concurrent callers join
 * the same opening, and a late failure cannot invalidate the replacement. */
export async function openNativeTransport(options: NativeTransportOptions) {
  const bound = options.socketPath !== undefined
  const open = bound
    ? authorityConnector(options, options.socketPath!)
    : () => openStandalone(options)
  let current: Connection | undefined
  let opening: Promise<Connection> | undefined
  let closed = false
  let rpcCalls = 0

  async function checkBinding() {
    if (closed)
      throw new RepositoryServiceError(
        'Repository client closed',
        'unavailable',
      )
    if (
      (await hasRepositoryAuthorityBinding(options.canonicalRoot)) !== bound
    ) {
      throw new RepositoryAuthorityUnavailable(
        'repository daemon socket binding changed',
      )
    }
  }

  function drop(connection: Connection) {
    if (current === connection) current = undefined
    connection.destroy()
  }

  async function connect() {
    await checkBinding()
    if (current?.connected()) return current
    if (current) drop(current)
    opening ??= open()
      .then((connection) => {
        if (closed) {
          connection.destroy()
          throw new RepositoryServiceError(
            'Repository client closed',
            'unavailable',
          )
        }
        if (!bound) rpcCalls++ // hello
        return (current = connection)
      })
      .finally(() => {
        opening = undefined
      })
    return opening
  }
  const initial = await connect()

  async function call<T = Fields>(
    method: string,
    request: Fields = {},
    mutation = false,
    control?: NativeRequestControl,
  ): Promise<T> {
    control?.signal?.throwIfAborted()
    const operationId = mutation
      ? ((request.operationId as string | undefined) ?? randomUUID())
      : undefined
    const execution = nativeRequestFields(control)
    const params = {
      ...request,
      ...execution,
      ...(mutation ? { operationId } : {}),
    }
    for (let attempt = 0; ; attempt++) {
      const connection = await controlledRequest(connect(), control)
      try {
        rpcCalls++
        return (await connection.call(method, params, mutation, control)) as T
      } catch (error) {
        if (
          control?.signal?.aborted ||
          (error instanceof Error &&
            ['AbortError', 'TimeoutError'].includes(error.name))
        ) {
          // A timed out waiter must neither replay a publication nor discard
          // the socket shared with unrelated requests.
          throw error
        }
        const expired =
          !bound &&
          error instanceof RepositoryServiceError &&
          error.outcome === 'protocol' &&
          staleHandle.test(error.message)
        const lost =
          error instanceof RepositoryAuthorityUnavailable ||
          (error instanceof RepositoryServiceError &&
            error.outcome !== 'protocol')
        if (expired || lost || !connection.connected()) drop(connection)
        // Only an explicit pre-dispatch rejection or an unsent frame is safe
        // to retry for a writer. A disconnect after write is indeterminate.
        const unsent =
          error instanceof RepositoryServiceError &&
          error.outcome === 'unavailable'
        if (!attempt && (expired || unsent || (lost && !mutation))) continue
        if (mutation && lost && !unsent) {
          throw new RepositoryServiceError(
            error.message,
            'indeterminate',
            operationId,
          )
        }
        throw error
      }
    }
  }

  async function close(release = true) {
    if (closed) return
    closed = true
    options.onClose?.()
    const connection = current
    if (!connection) return
    // Bound handles are shared by all clients of the authority. Releasing
    // one here would discard other callers' overlays.
    if (!bound && release && connection.connected()) {
      await connection
        .call('release', {}, false, { deadlineMs: Date.now() + 1_000 })
        .catch(() => {})
    }
    drop(connection)
  }

  return {
    get handle() {
      return (current ?? initial).handle
    },
    get supportedCapabilities() {
      return (current ?? initial).supportedCapabilities
    },
    getRpcCalls: () => rpcCalls,
    call,
    close,
  }
}
