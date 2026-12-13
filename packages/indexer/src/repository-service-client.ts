import { createHash } from 'node:crypto'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { chmod, mkdir, lstat, readFile, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { getIndexStorageIdentity } from './durable-index-store'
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
export class RepositoryServiceError extends Error {
  constructor(
    message: string,
    readonly outcome: 'unavailable' | 'protocol' | 'indeterminate',
  ) {
    super(message)
    this.name = 'RepositoryServiceError'
  }
}

export interface RepositoryV2QueryRequest {
  mode?: 'search' | 'explain' | 'neighbors' | 'path' | 'references' | 'commands'
  query?: string
  limit?: number
  pathPrefix?: string
  pathPrefixes?: string[]
  fileTypes?: string[]
  exclude?: string[]
  linearRanker?: unknown
  from?: string
  to?: string
  target?: string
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

export interface RepositoryIntelligenceV2Client {
  readonly protocolVersion: 2
  readonly handle: string
  readonly supportedCapabilities: string[]
  openGeneration(): Promise<Record<string, unknown>>
  query(request: RepositoryV2QueryRequest): Promise<Record<string, unknown>>
  readEvidence(request: {
    path: string
    startLine?: number
    maxLines?: number
  }): Promise<Record<string, unknown>>
  applyMutations(request: {
    operationId?: string
    maxPendingEvents?: number
    changes?: RepositoryV2MutationChange[]
    editorDrafts?: RepositoryV2EditorDraft[]
  }): Promise<Record<string, unknown>>
  reconcile(request?: {
    operationId?: string
    expectedEpoch?: number
    maxWatchers?: number
  }): Promise<Record<string, unknown>>
  watchHealth(): Promise<Record<string, unknown>>
  getStatus(): Promise<Record<string, unknown>>
  subscribeStatus(): Promise<Record<string, unknown>>
  recover(): Promise<Record<string, unknown>>
  operationStatus(operationId: string): Promise<Record<string, unknown>>
  cancel(request: {
    pinHandle?: string
    operationId?: string
  }): Promise<Record<string, unknown>>
  release(pinHandle?: string): Promise<Record<string, unknown>>
  shutdown(): Promise<Record<string, unknown>>
  clientMetrics(): {
    rpcCalls: number
    fullGraphHydrations: number
  }
  close(): Promise<void>
}

async function resolveShortRuntimeBase(prefix: string): Promise<string> {
  const uidTag = process.getuid ? String(process.getuid()) : 'u'
  const candidates = [
    process.env.XDG_RUNTIME_DIR
      ? path.join(process.env.XDG_RUNTIME_DIR, `${prefix}-${uidTag}`)
      : undefined,
    path.join(os.tmpdir(), `${prefix}-${uidTag}`),
  ].filter((c): c is string => Boolean(c))
  let lastErr: unknown
  for (const candidate of candidates) {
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

async function ensurePrivateDirectory(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 })
  await chmod(dirPath, 0o700).catch(() => {})
  const metadata = await lstat(dirPath)
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (process.getuid && metadata.uid !== process.getuid()) ||
    metadata.mode & 0o077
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
  let socketPath = path.join(serviceDirectory, 'service.sock')
  if (Buffer.byteLength(socketPath) > 100) {
    const digest = createHash('sha256')
      .update(path.resolve(options.directory))
      .digest('hex')
      .slice(0, 16)
    const runtimeRoot = await resolveShortRuntimeBase('ob-i')
    serviceDirectory = path.join(runtimeRoot, digest)
    await ensurePrivateDirectory(serviceDirectory)
    socketPath = path.join(serviceDirectory, 'service.sock')
  }
  if (Buffer.byteLength(socketPath) > 103)
    throw new RepositoryServiceError(
      'Repository service socket path is too long',
      'protocol',
    )
  let socket: net.Socket | undefined
  let opening: Promise<void> | undefined
  let closed = false
  let sequence = 0
  let rpcCalls = 0
  const pending = new Map<
    string,
    {
      resolve(value: unknown): void
      reject(error: Error): void
      timer: ReturnType<typeof setTimeout>
      mutation: boolean
    }
  >()
  const timeout = options.timeoutMs ?? 15_000
  const fail = (reason: string) => {
    for (const item of pending.values()) {
      clearTimeout(item.timer)
      item.reject(
        new RepositoryServiceError(
          reason,
          item.mutation ? 'indeterminate' : 'unavailable',
        ),
      )
    }
    pending.clear()
  }
  async function connect(): Promise<void> {
    if (closed)
      throw new RepositoryServiceError(
        'Repository service client is closed',
        'unavailable',
      )
    if (socket && !socket.destroyed) return
    if (opening) return opening
    opening = new Promise<void>((resolve, reject) => {
      const candidate = net.createConnection(socketPath)
      let buffered = Buffer.alloc(0)
      const connectTimer = setTimeout(
        () => candidate.destroy(new Error('Repository connection timed out')),
        1_000,
      )
      candidate.once('connect', () => {
        clearTimeout(connectTimer)
        socket = candidate
        resolve()
      })
      candidate.on('error', (error) => {
        clearTimeout(connectTimer)
        reject(error)
        fail('Repository service connection failed')
      })
      candidate.on('close', () => {
        if (socket === candidate) socket = undefined
        fail('Repository service connection closed')
      })
      candidate.on('data', (data) => {
        buffered = Buffer.concat([buffered, data])
        if (buffered.length > MAX_FRAME) {
          candidate.destroy()
          return
        }
        let boundary: number
        while ((boundary = buffered.indexOf(10)) >= 0) {
          const line = buffered.subarray(0, boundary)
          buffered = buffered.subarray(boundary + 1)
          try {
            const reply = JSON.parse(line.toString('utf8'))
            const item = pending.get(reply.id)
            if (!item || typeof reply.ok !== 'boolean')
              throw new Error('Invalid repository response')
            pending.delete(reply.id)
            clearTimeout(item.timer)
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
        for (const key of ['HOME', 'TMPDIR', 'XDG_RUNTIME_DIR', 'SystemRoot']) {
          const val = process.env[key]
          if (val) spawnEnv[key] = val
        }
        const child = spawn(options.executable, ['--serve', serviceDirectory], {
          detached: true,
          stdio: 'ignore',
          env: spawnEnv,
        })
        let launchError: Error | undefined
        child.on('error', (error) => {
          launchError = error
        })
        child.unref()
        const deadline = Date.now() + 5_000
        while (true) {
          if (launchError)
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
  ): Promise<T> {
    await connect()
    rpcCalls += 1
    const id = `request-${++sequence}`
    const frame =
      JSON.stringify({ id, protocolVersion, method, params }) + '\n'
    if (Buffer.byteLength(frame) > MAX_FRAME)
      throw new RepositoryServiceError(
        'Repository request exceeds frame budget',
        'protocol',
      )
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(
          new RepositoryServiceError(
            'Repository request timed out',
            isMutation ? 'indeterminate' : 'unavailable',
          ),
        )
        socket?.destroy()
      }, timeout)
      pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        mutation: isMutation,
      })
      socket!.write(frame)
    })
  }
  return {
    call,
    getRpcCalls: () => rpcCalls,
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
  const hello = await transport.call<{ protocolVersion: number; backend: string }>(
    1,
    'hello',
    {},
  )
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
  const transport = await createFramedSocketTransport(options)
  let handshake: {
    accepted: boolean
    protocolVersion: number
    backend: string
    handle: string
    supportedCapabilities: string[]
  }
  try {
    handshake = await transport.call(2, 'hello', {
      canonicalRoot: options.canonicalRoot,
      repositoryId: options.repositoryId,
      worktreeId: options.worktreeId,
      clientId: options.clientId ?? `ts-cli-${process.pid}`,
      mandatoryCapabilities: options.mandatoryCapabilities ?? [
        'open_generation',
        'query',
        'read_evidence',
        'apply_mutations',
        'reconcile',
        'watch_health',
        'get_status',
        'recover',
      ],
    })
  } catch (err) {
    transport.destroy()
    throw err
  }
  if (
    !handshake.accepted ||
    handshake.protocolVersion !== 2 ||
    !handshake.handle
  ) {
    transport.destroy()
    throw new RepositoryServiceError(
      'Repository v2 capability handshake rejected',
      'protocol',
    )
  }

  const handle = handshake.handle
  return {
    protocolVersion: 2,
    handle,
    supportedCapabilities: handshake.supportedCapabilities ?? [],
    openGeneration: () =>
      transport.call(2, 'open_generation', { handle }),
    query: (request) =>
      transport.call(2, 'query', { ...request, handle }),
    readEvidence: (request) =>
      transport.call(2, 'read_evidence', { ...request, handle }),
    applyMutations: (request) =>
      transport.call(2, 'apply_mutations', { ...request, handle }, true),
    reconcile: (request) =>
      transport.call(2, 'reconcile', { ...(request ?? {}), handle }, true),
    watchHealth: () =>
      transport.call(2, 'watch_health', { handle }),
    getStatus: () =>
      transport.call(2, 'get_status', { handle }),
    subscribeStatus: () =>
      transport.call(2, 'subscribe_status', { handle }),
    recover: () =>
      transport.call(2, 'recover', { handle }, true),
    operationStatus: (operationId) =>
      transport.call(2, 'operation_status', { handle, operationId }),
    cancel: (request) =>
      transport.call(2, 'cancel', { ...request, handle }),
    release: (pinHandle) =>
      transport.call(2, 'release', { handle, ...(pinHandle ? { pinHandle } : {}) }),
    shutdown: () =>
      transport.call(2, 'shutdown', { handle }, true),
    clientMetrics: () => ({
      rpcCalls: transport.getRpcCalls(),
      // v2 client never fetches or deserializes full MetadataIndex/graph snapshots
      fullGraphHydrations: 0,
    }),
    async close() {
      try {
        await transport.call(2, 'release', { handle })
      } catch {
        // Best-effort handle release on close
      }
      transport.destroy()
    },
  }
}

let cachedVerifiedManifestExec: { execPath: string; binary: string } | undefined

export async function resolveNativeIntelligenceExecutable(
  env: NodeJS.ProcessEnv = process.env,
  repoBaseDir?: string,
): Promise<string | undefined> {
  if (process.platform === 'win32') return undefined

  const override = env.OPENBUFF_INTELLIGENCE_BINARY?.trim()
  if (override) {
    if (!path.isAbsolute(override)) {
      throw new RepositoryServiceError(
        'OPENBUFF_INTELLIGENCE_BINARY must be an absolute path',
        'protocol',
      )
    }
    const stat = await lstat(override).catch(() => undefined)
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
      throw new RepositoryServiceError(
        'OPENBUFF_INTELLIGENCE_BINARY does not point to a regular file',
        'unavailable',
      )
    }
    return override
  }

  const execDir = path.dirname(process.execPath)
  const manifestPath = path.join(execDir, 'repository-intelligence-manifest.json')
  const manifestStat = await lstat(manifestPath).catch(() => undefined)
  if (manifestStat?.isFile() && !manifestStat.isSymbolicLink()) {
    if (cachedVerifiedManifestExec?.execPath === process.execPath) {
      return cachedVerifiedManifestExec.binary
    }
    const declared = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      backend?: string
      protocolVersion?: number
      file?: string
      platform?: string
      arch?: string
      sha256?: string
    }
    if (declared.backend === 'embedded') {
      return undefined
    }
    const fileName = 'openbuff-intelligence'
    const candidate = path.join(execDir, fileName)
    const binStat = await lstat(candidate).catch(() => undefined)
    if (
      (declared.protocolVersion !== 1 && declared.protocolVersion !== 2) ||
      declared.file !== fileName ||
      declared.platform !== process.platform ||
      declared.arch !== process.arch ||
      !binStat?.isFile() ||
      binStat.isSymbolicLink() ||
      (await realpath(candidate).catch(() => undefined)) !== candidate ||
      createHash('sha256')
        .update(await readFile(candidate))
        .digest('hex') !== declared.sha256
    ) {
      throw new RepositoryServiceError(
        'Bundled repository service failed integrity verification',
        'protocol',
      )
    }
    cachedVerifiedManifestExec = { execPath: process.execPath, binary: candidate }
    return candidate
  }

  if (env.CODEBUFF_IS_BINARY === 'true') {
    return undefined
  }

  const fallbackRoot =
    repoBaseDir ??
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
  for (const rel of [
    path.join('rust', 'target', 'release', 'openbuff-intelligence'),
    path.join('rust', 'target', 'debug', 'openbuff-intelligence'),
  ]) {
    const candidate = path.join(fallbackRoot, rel)
    const stat = await lstat(candidate).catch(() => undefined)
    if (stat?.isFile() && !stat.isSymbolicLink()) {
      return candidate
    }
  }
  return undefined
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
    const mapped = item === 'content' ? 'chunk' : item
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
  reconciledAt: number
  reconciling?: Promise<void>
  totalIndexed: number
  lastSourceDigest?: string
  mutationEpoch: number
}

const nativeV2QuerySessions = new Map<string, Promise<NativeV2QuerySession>>()

export async function closeRepositoryIntelligenceV2Sessions(
  root?: string,
): Promise<void> {
  const entries = [...nativeV2QuerySessions.entries()]
  for (const [key, sessionPromise] of entries) {
    if (root && !key.startsWith(`${path.resolve(root)}::`)) continue
    nativeV2QuerySessions.delete(key)
    try {
      const session = await sessionPromise
      await session.client.shutdown().catch(() => {})
      await session.client.close()
    } catch {
      // Best-effort cleanup
    }
  }
}

export interface NativeV2QueryAdapterResult {
  results: QueryIndexResult[]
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

export async function queryRepositoryIntelligenceV2(options: {
  root: string
  query: string
  mode?: QueryIndexMode
  limit?: number
  pathPrefixes?: string[]
  fileTypes?: string[]
  exclude?: string[]
  from?: string
  to?: string
  maxWatches?: number
  linearRanker?: unknown
  executable?: string
  env?: NodeJS.ProcessEnv
}): Promise<NativeV2QueryAdapterResult> {
  const canonicalRoot = await realpath(options.root)
  const executable =
    options.executable ??
    (await resolveNativeIntelligenceExecutable(options.env))
  if (!executable) {
    throw new RepositoryServiceError(
      'Native repository intelligence binary is unavailable',
      'unavailable',
    )
  }
  const sessionKey = `${canonicalRoot}::${executable}`
  let sessionPromise = nativeV2QuerySessions.get(sessionKey)
  if (!sessionPromise) {
    sessionPromise = (async (): Promise<NativeV2QuerySession> => {
      const rootDigest = createHash('sha256')
        .update(canonicalRoot)
        .digest('hex')
        .slice(0, 20)
      const runtimeBase = await resolveShortRuntimeBase('ob-v2')
      const stateDir = path.join(runtimeBase, rootDigest)
      await ensurePrivateDirectory(stateDir)
      const identity = await getIndexStorageIdentity(canonicalRoot)
      const client = await openRepositoryIntelligenceV2Client({
        directory: stateDir,
        executable,
        canonicalRoot,
        repositoryId: identity.repositoryId,
        worktreeId: identity.worktreeId,
        clientId: `openbuff-v2-${process.pid}`,
        timeoutMs: 45_000,
      })
      return {
        client,
        reconciledAt: 0,
        totalIndexed: 0,
        mutationEpoch: 1,
      }
    })()
    sessionPromise.catch(() => {
      if (nativeV2QuerySessions.get(sessionKey) === sessionPromise) {
        nativeV2QuerySessions.delete(sessionKey)
      }
    })
    nativeV2QuerySessions.set(sessionKey, sessionPromise)
  }

  let session: NativeV2QuerySession
  try {
    session = await sessionPromise
  } catch (err) {
    nativeV2QuerySessions.delete(sessionKey)
    throw err
  }

  const now = Date.now()
  const needsReconcile =
    session.reconciledAt === 0 || now - session.reconciledAt > 2_000
  if (needsReconcile) {
    if (!session.reconciling) {
      session.reconciling = (async () => {
        await session.client.reconcile(
          options.maxWatches ? { maxWatchers: options.maxWatches } : undefined,
        )
        session.reconciledAt = Date.now()
      })().finally(() => {
        session.reconciling = undefined
      })
    }
    try {
      await session.reconciling
    } catch (err) {
      nativeV2QuerySessions.delete(sessionKey)
      await session.client.close().catch(() => {})
      throw err
    }
  }

  const mode = options.mode ?? 'search'
  let rawResp: Record<string, unknown>
  try {
    rawResp = await session.client.query({
      mode,
      query: options.query,
      limit: options.limit ?? 20,
      pathPrefixes: options.pathPrefixes,
      fileTypes: options.fileTypes,
      exclude: options.exclude,
      linearRanker: options.linearRanker,
      from: options.from,
      to: options.to,
      target: options.from ?? options.to,
    })
  } catch (err) {
    nativeV2QuerySessions.delete(sessionKey)
    await session.client.close().catch(() => {})
    throw err
  }

  const generation =
    typeof rawResp.generation === 'number' ? rawResp.generation : 1
  const sourceDigest =
    typeof rawResp.sourceDigest === 'string' && rawResp.sourceDigest.length > 0
      ? rawResp.sourceDigest
      : `gen-${generation}`
  if (
    session.lastSourceDigest !== undefined &&
    session.lastSourceDigest !== sourceDigest
  ) {
    session.mutationEpoch += 1
  }
  session.lastSourceDigest = sourceDigest

  const totalIndexed =
    typeof rawResp.totalIndexed === 'number' ? rawResp.totalIndexed : 0
  session.totalIndexed = totalIndexed
  const builtAt =
    typeof rawResp.publishedAtMs === 'number' && rawResp.publishedAtMs > 0
      ? rawResp.publishedAtMs
      : session.reconciledAt || Date.now()
  const indexAge = Math.max(0, Date.now() - builtAt)
  const snapshotToken = `v2-${sourceDigest.slice(0, 24)}`
  const fusionMode =
    typeof rawResp.fusionMode === 'string' ? rawResp.fusionMode : 'rrf'

  const mappedResults: QueryIndexResult[] = []
  if (mode === 'path') {
    const pathNodes = Array.isArray(rawResp.path)
      ? (rawResp.path.filter((n): n is string => typeof n === 'string'))
      : []
    const explanation = pathNodes.length > 0 ? pathNodes.join(' -> ') : undefined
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
          ...(seed
            ? { relatedFiles: [{ path: seed, score: 1, reason }] }
            : {}),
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
      if (mode === 'explain' && item.explain && typeof item.explain === 'object') {
        const ex = item.explain as Record<string, unknown>
        const rangeObj =
          ex.range && typeof ex.range === 'object'
            ? (ex.range as Record<string, unknown>)
            : {}
        const rawScoreVal =
          typeof ex.rawScore === 'number'
            ? ex.rawScore
            : ex.rawScore && typeof ex.rawScore === 'object'
              ? Object.values(ex.rawScore as Record<string, unknown>).reduce<number>(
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
          fusedScore:
            typeof ex.fusedScore === 'number' ? ex.fusedScore : score,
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

  const unresolvedGaps = Array.isArray(rawResp.unresolvedGaps)
    ? rawResp.unresolvedGaps
    : []
  const stale =
    Boolean(rawResp.uncertainty) || unresolvedGaps.length > 0

  return {
    results: mappedResults,
    totalIndexed,
    indexAge,
    indexMutationEpoch: session.mutationEpoch,
    stale,
    livePathOmitted: rawResp.livePathOmitted === true,
    snapshot: {
      schemaVersion: 1,
      snapshotId: snapshotToken,
      retrievalGenerationId: snapshotToken,
      indexVersion: '2',
      builtAt,
      workspaceRevision: generation,
    },
  }
}
