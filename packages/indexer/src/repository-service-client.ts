import {
  controlledRequest,
  requestAbortError,
  type NativeRequestControl,
} from './request-control'
export type { NativeRequestControl } from './request-control'
import { createHash } from 'node:crypto'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { mkdir, lstat, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveNativeIntelligenceExecutable } from './native-executable'
export { resolveNativeIntelligenceExecutable } from './native-executable'
import {
  getRepositoryAuthoritySocket,
  hasRepositoryAuthorityBinding,
  RepositoryAuthorityUnavailable,
} from '@codebuff/common/util/repository-authority-client'
import { getIndexStorageIdentity } from './durable-index-store'
import {
  openNativeTransport,
  RepositoryServiceError,
  type NativeTransportOptions,
} from './repository-service-v2-transport'
export { RepositoryServiceError } from './repository-service-v2-transport'
import {
  hasPendingChanges,
  parseNativeCoverage,
  queryCoverage,
  retrievalGenerationId,
  type NativeQueryHit,
} from './repository-service-v2-basis'
import type { QueryIndexMode, QueryIndexResult } from './types'
import type {
  IndexStoragePort,
  IndexStorageKey,
  IndexStorageRecord,
  IndexStorageQuery,
  IndexStorageQueryResult,
  IndexStorageBatch,
  IndexStorageBatchResult,
  IndexStorageScope,
  IndexStorageStats,
} from './storage-port'

const MAX_FRAME = 32 * 1024 * 1024

export interface RepositoryV2QueryRequest {
  mode?: 'search' | 'explain' | 'neighbors' | 'path' | 'references' | 'commands'
  query?: string
  limit?: number
  pathPrefix?: string
  pathPrefixes?: string[]
  fileTypes?: string[]
  exclude?: string[]
  linearRanker?: unknown
  /** Optional per-channel top ten and exact vector oracle for explain requests. */
  rankDiagnostics?: boolean
  from?: string
  to?: string
  target?: string
  modelFingerprint?: string
  queryVector?: number[]
  editorOverlay?: {
    clientId: string
    activeBufferIds: string[]
  }
}

export interface RepositoryV2MutationChange {
  path: string
  kind: 'modified' | 'deleted' | 'renamed' | 'gap'
  from?: string
  reason?: string
  content?: string
  idempotencyKey?: string
}

export interface RepositoryV2EditorDraft {
  bufferId: string
  path: string
  revision: number
  content?: string
  discard?: boolean
}

interface EmbeddingChunk {
  path: string
  chunkId: string
  sourceDigest: string
  startLine: number
  endLine: number
}

export interface RepositoryIntelligenceV2Client {
  readonly protocolVersion: 2
  readonly handle: string
  readonly supportedCapabilities: string[]
  openGeneration(): Promise<Record<string, unknown>>
  query(
    request: RepositoryV2QueryRequest,
    control?: NativeRequestControl,
  ): Promise<Record<string, unknown>>
  /** One publication policy barrier and one snapshot-bound read. */
  queryCurrent(
    request: RepositoryV2QueryRequest & {
      maxWatchers?: number
      maxFiles?: number
      focusPaths?: readonly string[]
    },
    control?: NativeRequestControl,
  ): Promise<{
    barrier: Record<string, unknown>
    query: Record<string, unknown>
  }>
  lookupFiles(request: {
    paths: readonly string[]
    exclude?: string[]
  }): Promise<Record<string, unknown>>
  embeddingInputs(
    request: {
      modelFingerprint: string
      limit: number
      exclude?: string[]
    },
    control?: NativeRequestControl,
  ): Promise<{
    inputs: Array<EmbeddingChunk & { text: string }>
    remaining: number
    /** Complete at this generation after all returned inputs are accepted. */
    inventoryGeneration?: number
  }>
  submitPrecise(request: {
    operationId?: string
    generation: number
    sourceDigest: string
    producer: string
    edges: Array<{ from: string; to: string }>
    exclude?: string[]
  }): Promise<{ accepted: number; generation: number; retrievalDigest: string }>
  submitVectors(
    request: {
      modelFingerprint: string
      inputs: Array<EmbeddingChunk & { vector: number[] }>
    },
    control?: NativeRequestControl,
  ): Promise<{ accepted: number }>
  readEvidence(request: {
    path: string
    startLine?: number
    maxLines?: number
  }): Promise<Record<string, unknown>>
  applyMutations(
    request: {
      operationId?: string
      maxPendingEvents?: number
      changes?: RepositoryV2MutationChange[]
      editorDrafts?: RepositoryV2EditorDraft[]
      exclude?: string[]
    },
    control?: NativeRequestControl,
  ): Promise<Record<string, unknown>>
  reconcile(
    request?: {
      operationId?: string
      /** A no-op query barrier has no write to recover. */
      queryBarrier?: boolean
      expectedEpoch?: number
      force?: boolean
      maxWatchers?: number
      maxFiles?: number
      exclude?: string[]
    },
    control?: NativeRequestControl,
  ): Promise<Record<string, unknown>>
  watchHealth(): Promise<Record<string, unknown>>
  getStatus(): Promise<Record<string, unknown> & { pending: boolean }>
  subscribeStatus(): Promise<Record<string, unknown> & { pending: boolean }>
  recover(): Promise<Record<string, unknown>>
  operationStatus(operationId: string): Promise<Record<string, unknown>>
  cancel(request: {
    pinHandle?: string
    operationId?: string
    targetRequestId?: string
  }): Promise<Record<string, unknown>>
  release(pinHandle?: string): Promise<Record<string, unknown>>
  shutdown(): Promise<Record<string, unknown>>
  clientMetrics(): {
    rpcCalls: number
    fullGraphHydrations: number
  }
  close(): Promise<void>
}

async function resolveShortRuntimeBase(
  prefix: string,
  env = process.env,
): Promise<string> {
  const uidTag = process.getuid ? String(process.getuid()) : 'u'
  const candidates = [
    env.XDG_RUNTIME_DIR
      ? path.join(env.XDG_RUNTIME_DIR, `${prefix}-${uidTag}`)
      : undefined,
    path.join(os.tmpdir(), `${prefix}-${uidTag}`),
    ...(process.platform === 'win32'
      ? []
      : [path.join('/tmp', `${prefix}-${uidTag}`)]),
  ].filter((c): c is string => Boolean(c))
  let lastErr: unknown
  for (const candidate of new Set(candidates)) {
    // Leave room for the workspace key and socket even under a deep TMPDIR.
    if (
      !path.isAbsolute(candidate) ||
      Buffer.byteLength(path.join(candidate, '0'.repeat(20), 'service.sock')) >
        100
    )
      continue
    try {
      await ensurePrivateDirectory(candidate)
      return candidate
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new RepositoryServiceError(
        'Repository runtime directory unavailable',
        'unavailable',
      )
}

/**
 * Derives the deterministic Windows named-pipe endpoint matching Rust's
 * `openbuff_intelligence_core::windows_intelligence_pipe_name`.
 */
export function computeWindowsIntelligencePipeName(directory: string): string {
  const normalized = path
    .resolve(directory)
    .replace(/^\\\\\?\\/, '')
    .replace(/^\/\/\?\//, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
  const digest = createHash('sha256')
    .update(normalized)
    .digest('hex')
    .slice(0, 32)
  return `\\\\.\\pipe\\openbuff-intelligence-${digest}`
}

async function ensurePrivateDirectory(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 })
  const metadata = await lstat(dirPath)
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (process.getuid && metadata.uid !== process.getuid()) ||
    (process.platform !== 'win32' && metadata.mode & 0o077)
  ) {
    throw new RepositoryServiceError(
      'Repository service directory is not private',
      'protocol',
    )
  }
}

const pendingServiceSpawns = new Map<string, Promise<void>>()

async function createFramedSocketTransport(options: {
  directory: string
  executable: string
  timeoutMs?: number
  canonicalRoot?: string
  env?: NodeJS.ProcessEnv
}) {
  if (
    !path.isAbsolute(options.directory) ||
    !path.isAbsolute(options.executable)
  )
    throw new RepositoryServiceError(
      'Repository service requires absolute paths',
      'protocol',
    )

  await ensurePrivateDirectory(options.directory)
  let serviceDirectory = options.directory
  let socketPath: string
  if (process.platform === 'win32') {
    socketPath = computeWindowsIntelligencePipeName(serviceDirectory)
  } else {
    socketPath = path.join(serviceDirectory, 'service.sock')
    if (Buffer.byteLength(socketPath) > 100) {
      const digest = createHash('sha256')
        .update(path.resolve(options.directory))
        .digest('hex')
        .slice(0, 16)
      const runtimeRoot = await resolveShortRuntimeBase('ob-i', options.env)
      serviceDirectory = path.join(runtimeRoot, digest)
      await ensurePrivateDirectory(serviceDirectory)
      socketPath = path.join(serviceDirectory, 'service.sock')
    }
    if (Buffer.byteLength(socketPath) > 103)
      throw new RepositoryServiceError(
        'Repository service socket path is too long',
        'protocol',
      )
  }
  let socket: net.Socket | undefined
  let opening: Promise<void> | undefined
  let closed = false
  let sequence = 0
  const pending = new Map<
    string,
    {
      resolve(value: unknown): void
      reject(error: Error): void
      timer: ReturnType<typeof setTimeout>
      mutation: boolean
      cleanup(): void
    }
  >()
  const retired = new Set<string>()
  const retire = (id: string) => {
    retired.add(id)
  }
  const timeout = options.timeoutMs ?? 15_000
  const fail = (reason: string) => {
    for (const item of pending.values()) {
      clearTimeout(item.timer)
      item.cleanup()
      item.reject(
        new RepositoryServiceError(
          reason,
          item.mutation ? 'indeterminate' : 'unavailable',
        ),
      )
    }
    pending.clear()
  }
  const connected = () =>
    Boolean(
      !closed &&
      socket &&
      !socket.destroyed &&
      socket.writable &&
      !socket.readableEnded,
    )
  async function connect(): Promise<void> {
    if (closed)
      throw new RepositoryServiceError(
        'Repository service client is closed',
        'unavailable',
      )
    if (connected()) return
    if (opening) return opening
    opening = new Promise<void>((resolve, reject) => {
      const candidate = net.createConnection(socketPath)
      let chunks: Buffer[] = []
      let bufferedBytes = 0
      const connectTimer = setTimeout(
        () => candidate.destroy(new Error('Repository connection timed out')),
        1_000,
      )
      candidate.once('connect', () => {
        clearTimeout(connectTimer)
        socket = candidate
        retired.clear()
        resolve()
      })
      candidate.on('error', (error) => {
        clearTimeout(connectTimer)
        reject(error)
        if (socket === candidate) fail('Repository service connection failed')
      })
      candidate.on('close', () => {
        clearTimeout(connectTimer)
        reject(
          new RepositoryServiceError(
            'Repository connection closed',
            'unavailable',
          ),
        )
        if (socket !== candidate) return
        socket = undefined
        fail('Repository service connection closed')
      })
      candidate.on('data', (data) => {
        chunks.push(data)
        bufferedBytes += data.length
        if (bufferedBytes > MAX_FRAME) {
          candidate.destroy()
          return
        }
        if (!data.includes(10)) return
        let buffered =
          chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes)
        chunks = []
        bufferedBytes = 0
        let boundary: number
        while ((boundary = buffered.indexOf(10)) >= 0) {
          const line = buffered.subarray(0, boundary)
          buffered = buffered.subarray(boundary + 1)
          try {
            const reply = JSON.parse(line.toString('utf8'))
            const item = pending.get(reply.id)
            if (typeof reply.ok !== 'boolean')
              throw new Error('Invalid repository response')
            if (!item) {
              if (retired.delete(reply.id)) continue
              throw new Error('Unknown repository response')
            }
            pending.delete(reply.id)
            clearTimeout(item.timer)
            item.cleanup()
            if (reply.ok) item.resolve(reply.result)
            else
              item.reject(
                new RepositoryServiceError(
                  reply.error?.message ?? 'Repository request failed',
                  'protocol',
                ),
              )
          } catch {
            candidate.destroy()
            return
          }
        }
        if (buffered.length > 0) {
          chunks = [buffered]
          bufferedBytes = buffered.length
        }
      })
    }).finally(() => {
      opening = undefined
    })
    return opening
  }
  try {
    await connect()
  } catch {
    let launchPromise = pendingServiceSpawns.get(serviceDirectory)
    if (!launchPromise) {
      launchPromise = (async () => {
        const spawnEnv: Record<string, string> = {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
        }
        for (const key of [
          'HOME',
          'TMPDIR',
          'XDG_RUNTIME_DIR',
          'SystemRoot',
          'USERPROFILE',
          'LOCALAPPDATA',
          'TEMP',
          'TMP',
        ]) {
          const val = process.env[key]
          if (val) spawnEnv[key] = val
        }
        if (
          options.canonicalRoot &&
          (await hasRepositoryAuthorityBinding(options.canonicalRoot))
        ) {
          throw new RepositoryAuthorityUnavailable(
            'cannot launch standalone for a bound repository',
          )
        }
        const spawnService = () => {
          const child = spawn(options.executable, ['--serve', serviceDirectory], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            env: spawnEnv,
          })
          const state: {
            launchError?: Error
            exitCode?: number | null
            exitSignal?: NodeJS.Signals | null
          } = {}
          child.on('error', (error) => {
            state.launchError = error
          })
          child.on('exit', (code, signal) => {
            state.exitCode = code
            state.exitSignal = signal
          })
          child.unref()
          return state
        }
        let childState = spawnService()
        let respawns = 0
        const deadline = Date.now() + 15_000
        while (true) {
          if (childState.launchError)
            throw new RepositoryServiceError(
              'Repository service could not start',
              'unavailable',
            )
          try {
            await connect()
            break
          } catch {
            if (Date.now() >= deadline)
              throw new RepositoryServiceError(
                'Repository service startup timed out',
                'unavailable',
              )
            if (
              (childState.exitCode !== undefined ||
                childState.exitSignal !== undefined) &&
              respawns < 2
            ) {
              // If the spawned daemon exited early (e.g. lost a transient lock
              // race against an exiting daemon that just unlinked the socket),
              // try connecting once more and respawn if still offline.
              await new Promise((resolve) => setTimeout(resolve, 60))
              try {
                await connect()
                break
              } catch {
                respawns++
                childState = spawnService()
                continue
              }
            }
            await new Promise((resolve) => setTimeout(resolve, 40))
          }
        }
      })().finally(() => {
        pendingServiceSpawns.delete(serviceDirectory)
      })
      pendingServiceSpawns.set(serviceDirectory, launchPromise)
    }
    await launchPromise
    await connect()
  }
  async function call<T>(
    protocolVersion: 1 | 2,
    method: string,
    params: unknown,
    isMutation = false,
    control?: NativeRequestControl,
  ): Promise<T> {
    // A v2 hello and all later requests must use the very same socket.
    if (protocolVersion === 1) await connect()
    if (!connected())
      throw new RepositoryServiceError(
        'Repository connection closed before send',
        'unavailable',
      )
    control?.signal?.throwIfAborted()
    if (pending.size + retired.size >= 1024)
      throw new RepositoryServiceError(
        'Repository request budget exhausted while earlier replies remain outstanding',
        'protocol',
      )
    const target = socket!
    const id = `request-${++sequence}`
    const frame = JSON.stringify({ id, protocolVersion, method, params }) + '\n'
    if (Buffer.byteLength(frame) > MAX_FRAME)
      throw new RepositoryServiceError(
        'Repository request exceeds frame budget',
        'protocol',
      )
    return new Promise<T>((resolve, reject) => {
      let sent = false
      const cleanup = () => control?.signal?.removeEventListener('abort', abort)
      const cancel = (error: Error) => {
        if (!pending.delete(id)) return
        clearTimeout(timer)
        cleanup()
        if (sent) retire(id)
        const request = params as Record<string, unknown>
        if (
          sent &&
          protocolVersion === 2 &&
          typeof request?.requestId === 'string' &&
          method !== 'cancel'
        ) {
          void call(
            2,
            'cancel',
            { handle: request.handle, targetRequestId: request.requestId },
            false,
            { deadlineMs: Date.now() + 1_000 },
          ).catch(() => {})
        }
        reject(error)
      }
      const abort = () => cancel(requestAbortError(control!))
      const duration = Math.max(
        0,
        Math.min(
          timeout,
          (control?.deadlineMs ?? Date.now() + timeout) - Date.now(),
        ),
      )
      const timer = setTimeout(
        () =>
          cancel(
            Object.assign(
              new RepositoryServiceError(
                'Repository request timed out',
                isMutation ? 'indeterminate' : 'unavailable',
                (params as Record<string, unknown>)?.operationId as
                  string | undefined,
              ),
              { name: 'TimeoutError' },
            ),
          ),
        duration,
      )
      pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        mutation: isMutation,
        cleanup,
      })
      control?.signal?.addEventListener('abort', abort, { once: true })
      if (control?.signal?.aborted) {
        abort()
        return
      }
      if (duration === 0) {
        cancel(
          Object.assign(new Error('Repository request deadline exceeded'), {
            name: 'TimeoutError',
          }),
        )
        return
      }
      try {
        sent = true
        target.write(frame, (error) => {
          if (error) target.destroy(error)
        })
      } catch {
        fail('Repository service write failed')
        target.destroy()
      }
    })
  }
  return {
    call,
    connected,
    destroy: () => {
      closed = true
      socket?.destroy()
      fail('Repository client closed')
    },
  }
}

/** Private, versioned IPC (v1 storage port). An uncertain write is never replayed automatically. */
export async function openRepositoryServiceStorage(options: {
  directory: string
  executable: string
  timeoutMs?: number
}): Promise<IndexStoragePort> {
  const transport = await createFramedSocketTransport(options)
  const hello = await transport.call<{
    protocolVersion: number
    backend: string
  }>(1, 'hello', {})
  if (hello.protocolVersion !== 1 || hello.backend !== 'rust-sqlite') {
    transport.destroy()
    throw new RepositoryServiceError(
      'Repository service version mismatch',
      'protocol',
    )
  }
  return {
    protocolVersion: 1,
    get: <T>(request: IndexStorageKey) =>
      transport.call<IndexStorageRecord<T> | null>(1, 'get', request),
    query: <T>(request: IndexStorageQuery) =>
      transport.call<IndexStorageQueryResult<T>>(1, 'query', request),
    batch: (request: IndexStorageBatch) =>
      transport.call<IndexStorageBatchResult>(1, 'batch', request, true),
    stats: (request?: { scope?: IndexStorageScope }) =>
      transport.call<IndexStorageStats>(1, 'stats', request ?? {}),
    async close() {
      transport.destroy()
    },
  }
}

/**
 * Capability-negotiated v2 repository intelligence client (`N1`, `N2`, `R1`, `R2`).
 * Executes queries, mutations, watch health, recovery, and lazy evidence reads
 * inside the Rust engine without hydrating the full index graph into TypeScript.
 */
export async function openRepositoryIntelligenceV2Client(options: {
  directory: string
  executable: string
  canonicalRoot: string
  repositoryId: string
  worktreeId: string
  clientId?: string
  mandatoryCapabilities?: string[]
  timeoutMs?: number
}): Promise<RepositoryIntelligenceV2Client> {
  const canonicalRoot = await realpath(options.canonicalRoot)
  const socketPath = await boundSocket(canonicalRoot)
  return createNativeClient({
    ...options,
    canonicalRoot,
    socketPath,
    openStandalone: () =>
      createFramedSocketTransport({ ...options, canonicalRoot }),
  })
}

async function boundSocket(root: string, env?: NodeJS.ProcessEnv) {
  if (!(await hasRepositoryAuthorityBinding(root))) return undefined
  const socketPath = getRepositoryAuthoritySocket(env)
  if (!socketPath)
    throw new RepositoryAuthorityUnavailable(
      'bound repository requires its trusted daemon socket',
    )
  return socketPath
}

async function createNativeClient(
  options: NativeTransportOptions,
): Promise<RepositoryIntelligenceV2Client> {
  const transport = await openNativeTransport(options)
  const { call } = transport
  async function status(method: 'get_status' | 'subscribe_status') {
    const reply = await call(method)
    return { ...reply, pending: hasPendingChanges(reply) }
  }
  return {
    protocolVersion: 2,
    get handle() {
      return transport.handle
    },
    get supportedCapabilities() {
      return transport.supportedCapabilities
    },
    // This allocates a reader pin. A lost response must not allocate another.
    openGeneration: () => call('open_generation', {}, true),
    query: (request, control) => call('query', { ...request }, false, control),
    queryCurrent: (request, control) =>
      call('query_current', { ...request, queryBarrier: true }, true, control),
    lookupFiles: (request) => call('lookup_files', request),
    embeddingInputs: (request, control) =>
      call('embedding_inputs', request, false, control),
    submitPrecise: (request) => call('submit_precise', request, true),
    submitVectors: (request, control) =>
      call('submit_vectors', request, true, control),
    readEvidence: (request) => call('read_evidence', request),
    applyMutations: (request, control) =>
      call('apply_mutations', request, true, control),
    reconcile: (request, control) => call('reconcile', request, true, control),
    watchHealth: () => call('watch_health'),
    getStatus: () => status('get_status'),
    subscribeStatus: () => status('subscribe_status'),
    recover: () => call('recover', {}, true),
    operationStatus: (operationId) => call('operation_status', { operationId }),
    // operationId is the cancellation target, not a new durable write ID.
    // Preserve pin-only cancellation without manufacturing an operation target.
    cancel: (request) => call('cancel', request),
    release: (pinHandle) => call('release', { pinHandle }, true),
    shutdown: () =>
      call('shutdown', {}, true).finally(() => transport.close(false)),
    clientMetrics: () => ({
      rpcCalls: transport.getRpcCalls(),
      fullGraphHydrations: 0,
    }),
    close: () => transport.close(),
  }
}

type MatchedChannel = QueryIndexResult['matchedOn'][number]
const VALID_MATCH_CHANNELS = new Set<MatchedChannel>([
  'symbol',
  'path',
  'heading',
  'import',
  'graph',
  'concept',
  'semantic',
  'command',
  'chunk',
])

function normalizeMatchedChannels(raw: unknown): MatchedChannel[] {
  if (!Array.isArray(raw)) return ['chunk']
  const out: MatchedChannel[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const mapped =
      item === 'content' ? 'chunk' : item === 'vector' ? 'semantic' : item
    if (
      VALID_MATCH_CHANNELS.has(mapped as MatchedChannel) &&
      !out.includes(mapped as MatchedChannel)
    ) {
      out.push(mapped as MatchedChannel)
    }
  }
  return out.length > 0 ? out : ['chunk']
}

interface NativeV2QuerySession {
  client: RepositoryIntelligenceV2Client
}

interface NativeIndexOptions {
  root: string
  /** Controllers hold a lease until their last in-flight operation settles. */
  lease?: NativeSessionLease
  /** null pins a standalone session. Undefined allows direct callers to select at open. */
  expectedSocket?: string | null
  executable?: string
  env?: NodeJS.ProcessEnv
}

export interface NativeSessionLease {
  /** A released controller cannot acquire a late connection after cancellation. */
  released?: boolean
  release?: () => Promise<void>
}

interface SharedSession {
  opening: Promise<NativeV2QuerySession>
  // Direct client callers own a workspace-wide connection until explicit close.
  owners: Set<NativeSessionLease | undefined>
}
const nativeV2QuerySessions = new Map<string, SharedSession>()

function retain(
  key: string,
  shared: SharedSession,
  lease?: NativeSessionLease,
) {
  if (lease?.released)
    return Promise.reject(new Error('Source index lease closed'))
  if (!shared.owners.has(lease)) {
    shared.owners.add(lease)
    if (lease)
      lease.release = async () => {
        if (
          !shared.owners.delete(lease) ||
          shared.owners.size ||
          nativeV2QuerySessions.get(key) !== shared
        )
          return
        nativeV2QuerySessions.delete(key)
        const session = await shared.opening.catch(() => undefined)
        await session?.client.close()
      }
  }
  return shared.opening
}

async function nativeSession(
  options: NativeIndexOptions,
): Promise<NativeV2QuerySession> {
  const canonicalRoot = await realpath(options.root)
  const socketPath = await boundSocket(canonicalRoot, options.env)
  if (
    options.expectedSocket !== undefined &&
    options.expectedSocket !== (socketPath ?? null)
  ) {
    throw new RepositoryServiceError(
      'Repository authority binding changed',
      'protocol',
    )
  }
  const executable = socketPath
    ? undefined
    : (options.executable ??
      (await resolveNativeIntelligenceExecutable(options.env)))
  if (!socketPath && !executable) {
    throw new RepositoryServiceError(
      'Native repository intelligence binary is unavailable',
      'unavailable',
    )
  }
  const key = JSON.stringify([
    canonicalRoot,
    socketPath,
    executable,
    socketPath ? null : (options.env ?? process.env).XDG_RUNTIME_DIR,
  ])
  const existing = nativeV2QuerySessions.get(key)
  if (existing) return retain(key, existing, options.lease)
  const forget = () => {
    if (nativeV2QuerySessions.get(key)?.opening === session)
      nativeV2QuerySessions.delete(key)
  }
  const session = (async () => {
    const identity = socketPath
      ? undefined
      : await getIndexStorageIdentity(canonicalRoot)
    const client = await createNativeClient({
      canonicalRoot,
      socketPath,
      repositoryId: identity?.repositoryId,
      worktreeId: identity?.worktreeId,
      clientId: `openbuff-v2-${process.pid}`,
      timeoutMs: 45_000,
      onClose: forget,
      async openStandalone() {
        const base = await resolveShortRuntimeBase('ob-v2', options.env)
        const directory = path.join(
          base,
          createHash('sha256').update(canonicalRoot).digest('hex').slice(0, 20),
        )
        return createFramedSocketTransport({
          directory,
          executable: executable!,
          canonicalRoot,
          timeoutMs: 45_000,
          env: options.env,
        })
      },
    })
    return { client }
  })()
  const shared: SharedSession = { opening: session, owners: new Set() }
  nativeV2QuerySessions.set(key, shared)
  session.catch(forget)
  return retain(key, shared, options.lease)
}

export async function getNativeIndexClient(
  options: NativeIndexOptions,
): Promise<RepositoryIntelligenceV2Client> {
  const { client } = await nativeSession(options)
  if (options.lease?.released) throw new Error('Source index lease closed')
  return client
}

export async function closeRepositoryIntelligenceV2Sessions(
  root?: string,
): Promise<void> {
  const canonicalRoot =
    root && (await realpath(root).catch(() => path.resolve(root)))
  for (const [key, { opening }] of nativeV2QuerySessions) {
    if (canonicalRoot && JSON.parse(key)[0] !== canonicalRoot) continue
    nativeV2QuerySessions.delete(key)
    await opening.then(({ client }) => client.close()).catch(() => {})
  }
}

export interface NativeV2QueryAdapterResult {
  results: NativeQueryHit[]
  focusFiles?: NativeQueryHit[]
  activeChannels?: string[]
  vectorMethod?: 'hnsw' | 'exhaustive'
  omittedChannels?: string[]
  sourceDigest?: string
  /** Structural navigation may have unresolved language/dependency edges. */
  unknownClosure?: boolean
  pending: boolean
  uncertainty: boolean
  unresolvedGaps: string[]
  coverage?: import('./types').IndexCoverage
  totalIndexed: number
  indexAge: number
  indexMutationEpoch: number
  stale: boolean
  livePathOmitted: boolean
  snapshot: {
    schemaVersion: 1
    snapshotId: string
    retrievalGenerationId: string
    indexVersion: '2'
    builtAt: number
    workspaceRevision: number
  }
}

export async function queryRepositoryIntelligenceV2(
  options: NativeIndexOptions & {
    query: string
    mode?: QueryIndexMode
    limit?: number
    pathPrefixes?: string[]
    fileTypes?: string[]
    exclude?: string[]
    from?: string
    to?: string
    maxWatches?: number
    maxFiles?: number
    focusPaths?: readonly string[]
    modelFingerprint?: string
    queryVector?: number[]
    linearRanker?: unknown
    signal?: AbortSignal
    deadlineMs?: number
  },
): Promise<NativeV2QueryAdapterResult> {
  const session = await nativeSession(options)
  const mode = options.mode ?? 'search'
  const { barrier, query: rawResp } = await session.client.queryCurrent(
    {
      mode,
      query: options.query,
      limit: options.limit ?? 20,
      pathPrefixes: options.pathPrefixes,
      fileTypes: options.fileTypes,
      exclude: options.exclude,
      linearRanker: options.linearRanker,
      modelFingerprint: options.modelFingerprint,
      queryVector: options.queryVector,
      from: options.from,
      to: options.to,
      target: options.from ?? options.to,
      maxWatchers: options.maxWatches,
      maxFiles: options.maxFiles,
      focusPaths: options.focusPaths && [...new Set(options.focusPaths)],
    },
    { signal: options.signal, deadlineMs: options.deadlineMs },
  )

  const generation =
    typeof rawResp.generation === 'number' ? rawResp.generation : 1
  const sourceDigest =
    typeof rawResp.sourceDigest === 'string' && rawResp.sourceDigest.length > 0
      ? rawResp.sourceDigest
      : `gen-${generation}`

  const totalIndexed =
    typeof rawResp.totalIndexed === 'number' ? rawResp.totalIndexed : 0
  const fileCoverage = parseNativeCoverage(rawResp)
  const builtAt =
    typeof rawResp.publishedAtMs === 'number' && rawResp.publishedAtMs > 0
      ? rawResp.publishedAtMs
      : Date.now()
  const indexAge = Math.max(0, Date.now() - builtAt)
  const snapshotToken = `v2-${sourceDigest.slice(0, 24)}`
  const fusionMode =
    typeof rawResp.fusionMode === 'string' ? rawResp.fusionMode : 'rrf'

  const mappedResults: NativeQueryHit[] = []
  if (mode === 'path') {
    const pathNodes = Array.isArray(rawResp.path)
      ? rawResp.path.filter((n): n is string => typeof n === 'string')
      : []
    const explanation =
      pathNodes.length > 0 ? pathNodes.join(' -> ') : undefined
    for (let i = 0; i < pathNodes.length; i++) {
      const nodePath = pathNodes[i]!
      const neighbors: NonNullable<QueryIndexResult['relatedFiles']> = []
      if (i > 0) {
        neighbors.push({
          path: pathNodes[i - 1]!,
          score: 1,
          reason: 'imported-by',
        })
      }
      if (i + 1 < pathNodes.length) {
        neighbors.push({
          path: pathNodes[i + 1]!,
          score: 1,
          reason: 'imports',
        })
      }
      mappedResults.push({
        path: nodePath,
        score: Number((1 / (i + 1)).toFixed(4)),
        matchedOn: ['graph', 'path'],
        ...(neighbors.length > 0 ? { relatedFiles: neighbors } : {}),
        ...(explanation ? { explanation } : {}),
      })
    }
  } else if (mode === 'neighbors') {
    const seed = options.from ?? options.query
    const outgoing = Array.isArray(rawResp.outgoing)
      ? rawResp.outgoing.filter((n): n is string => typeof n === 'string')
      : []
    const incoming = Array.isArray(rawResp.incoming)
      ? rawResp.incoming.filter((n): n is string => typeof n === 'string')
      : []
    const seen = new Set<string>()
    for (const [list, reason] of [
      [outgoing, 'imports'],
      [incoming, 'imported-by'],
    ] as const) {
      for (const nb of list) {
        if (seen.has(nb)) continue
        seen.add(nb)
        mappedResults.push({
          path: nb,
          score: reason === 'imports' ? 0.8 : 0.7,
          matchedOn: ['graph'],
          ...(seed ? { relatedFiles: [{ path: seed, score: 1, reason }] } : {}),
        })
        if (mappedResults.length >= (options.limit ?? 20)) break
      }
      if (mappedResults.length >= (options.limit ?? 20)) break
    }
  } else if (mode === 'commands') {
    const cmds = Array.isArray(rawResp.commands)
      ? (rawResp.commands as Array<Record<string, unknown>>)
      : []
    const byPath = new Map<string, string[]>()
    for (const cmd of cmds) {
      const p = typeof cmd.path === 'string' ? cmd.path : ''
      if (!p) continue
      const name = typeof cmd.name === 'string' ? cmd.name : ''
      const command = typeof cmd.command === 'string' ? cmd.command : ''
      const list = byPath.get(p) ?? []
      if (list.length < 5) {
        list.push(name ? `${name}: ${command}` : command)
      }
      byPath.set(p, list)
    }
    let idx = 0
    for (const [p, snippets] of byPath.entries()) {
      mappedResults.push({
        path: p,
        score: Number((1 / (1 + idx++)).toFixed(4)),
        matchedOn: ['command'],
        matchedSnippets: snippets,
      })
      if (mappedResults.length >= (options.limit ?? 20)) break
    }
  } else {
    const rawItems = Array.isArray(rawResp.results)
      ? (rawResp.results as Array<Record<string, unknown>>)
      : []
    for (const item of rawItems) {
      const p = typeof item.path === 'string' ? item.path : ''
      if (!p) continue
      const score = typeof item.score === 'number' ? item.score : 0
      const matchedOn = normalizeMatchedChannels(item.matchedOn)
      const symbols = Array.isArray(item.symbols)
        ? item.symbols.filter((s): s is string => typeof s === 'string')
        : undefined
      const headings = Array.isArray(item.headings)
        ? item.headings.filter((h): h is string => typeof h === 'string')
        : undefined
      const relatedFiles = Array.isArray(item.relatedFiles)
        ? (item.relatedFiles as Array<Record<string, unknown>>)
            .filter((rf) => typeof rf.path === 'string')
            .map((rf) => ({
              path: rf.path as string,
              score: typeof rf.score === 'number' ? rf.score : 0.5,
              reason: typeof rf.reason === 'string' ? rf.reason : 'related',
              ...(typeof rf.via === 'string' ? { via: rf.via } : {}),
            }))
        : undefined

      let provenance: QueryIndexResult['provenance']
      let explanation: string | undefined
      if (
        mode === 'explain' &&
        item.explain &&
        typeof item.explain === 'object'
      ) {
        const ex = item.explain as Record<string, unknown>
        const rangeObj =
          ex.range && typeof ex.range === 'object'
            ? (ex.range as Record<string, unknown>)
            : {}
        const rawScoreVal =
          typeof ex.rawScore === 'number'
            ? ex.rawScore
            : ex.rawScore && typeof ex.rawScore === 'object'
              ? Object.values(
                  ex.rawScore as Record<string, unknown>,
                ).reduce<number>(
                  (acc, v) => acc + (typeof v === 'number' ? v : 0),
                  0,
                )
              : score
        const omissionsObj =
          ex.omissions && typeof ex.omissions === 'object'
            ? (ex.omissions as Record<string, unknown>)
            : {}
        const matchArr: MatchedChannel[] = Array.isArray(ex.match)
          ? normalizeMatchedChannels(ex.match)
          : matchedOn
        const producerArr = Array.isArray(ex.producer)
          ? ex.producer.filter((pr): pr is string => typeof pr === 'string')
          : ['rust-v2']
        provenance = {
          range: {
            startLine:
              typeof rangeObj.startLine === 'number' ? rangeObj.startLine : 1,
            endLine:
              typeof rangeObj.endLine === 'number' ? rangeObj.endLine : 25,
          },
          match: matchArr,
          producer: producerArr,
          rawScore: Number(rawScoreVal.toFixed(4)),
          fusedScore: typeof ex.fusedScore === 'number' ? ex.fusedScore : score,
          ...(typeof ex.linearScore === 'number'
            ? { linearScore: ex.linearScore }
            : {}),
          fusionMode,
          eligibility: ex.eligibility === 'filtered' ? 'filtered' : 'admitted',
          omissions: {
            channels: Array.isArray(omissionsObj.channels)
              ? omissionsObj.channels.filter(
                  (ch): ch is string => typeof ch === 'string',
                )
              : [],
            filteredCandidates:
              typeof omissionsObj.filteredCandidates === 'number'
                ? omissionsObj.filteredCandidates
                : 0,
          },
        }
        explanation = `Matched via ${matchArr.join(', ')} (${producerArr.join(', ')}); score=${score.toFixed(4)}`
      }

      mappedResults.push({
        path: p,
        score,
        matchedOn,
        ...(typeof item.uncertainty === 'boolean'
          ? { uncertainty: item.uncertainty }
          : {}),
        ...(typeof item.indexedHash === 'string'
          ? { indexedHash: item.indexedHash }
          : {}),
        ...(symbols && symbols.length > 0 ? { symbols } : {}),
        ...(headings && headings.length > 0 ? { headings } : {}),
        ...(relatedFiles && relatedFiles.length > 0 ? { relatedFiles } : {}),
        ...(explanation ? { explanation } : {}),
        ...(provenance ? { provenance } : {}),
      })
    }
  }

  const coverage = await queryCoverage(
    session.client,
    barrier,
    rawResp,
    mappedResults,
    options,
  )
  return {
    results: mappedResults,
    sourceDigest:
      typeof rawResp.sourceDigest === 'string'
        ? rawResp.sourceDigest
        : undefined,
    totalIndexed,
    indexAge,
    // SDK runs can release the last lease between queries. Use the persisted
    // workspace generation so reopening a connection cannot reset the epoch.
    indexMutationEpoch: generation,
    ...coverage,
    ...(fileCoverage ? { coverage: fileCoverage } : {}),
    snapshot: {
      schemaVersion: 1,
      snapshotId: snapshotToken,
      retrievalGenerationId: retrievalGenerationId(
        rawResp,
        options.modelFingerprint,
      ),
      indexVersion: '2',
      builtAt,
      workspaceRevision: generation,
    },
  }
}
