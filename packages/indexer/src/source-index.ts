import { controlledRequest, type NativeRequestControl } from './request-control'
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'
import { selectRepositoryIndexAuthority } from './repository-index-storage'
import { parseNativeCoverage } from './repository-service-v2-basis'
import {
  getNativeIndexClient,
  queryRepositoryIntelligenceV2,
  resolveNativeIntelligenceExecutable,
  RepositoryServiceError,
} from './repository-service-client'
import {
  validateLinearRankerWeights,
  type LinearRankerWeights,
} from './ranker-model'
import { sanitizeIndexCacheDir } from './index-store'
import { statProjectFiles } from './file-walker'
import {
  createLiveProducerController,
  type LiveProducerController,
  type LiveProducerHost,
} from './live-producers'
import type { ProjectProducerCapability } from './producer-registry'
import type { NativeSessionLease } from './repository-service-client'
import type { IndexManager } from './index-manager'
import type { EmbedFn } from './semantic'
import type {
  IndexingConfig,
  IndexStatus,
  IndexMutationDelta,
  QueryIndexMode,
  QueryIndexResult,
  IndexSnapshotIdentity,
} from './types'

export type SourceIndexOptions = {
  root: string
  config: IndexingConfig
  intelligence?: Pick<IndexingConfig, 'watchBudget' | 'reranker' | 'backend'>
  env?: NodeJS.ProcessEnv
  /** Only supplied by the host after explicit model selection. */
  embedder?: EmbedFn
}
export type SourceQuery = {
  mode?: QueryIndexMode
  limit?: number
  from?: string
  to?: string
  fileTypes?: string[]
  pathPrefixes?: string[]
  focusPaths?: readonly string[]
  signal?: AbortSignal
  timeoutMs?: number
  discovery?: boolean
}
export type SourceAnswer = {
  results: QueryIndexResult[]
  focusFiles?: QueryIndexResult[]
  snapshot?: IndexSnapshotIdentity
  sourceDigest?: string
  unknownClosure?: boolean
  activeChannels?: string[]
  vectorMethod?: 'hnsw' | 'exhaustive'
  omittedChannels?: string[]
  producerCapabilities?: ProjectProducerCapability[]
  indexMutationEpoch: number
  livePathOmitted?: boolean
  ready: boolean
  totalIndexed: number
  indexAge: number
  status: IndexStatus
}
export interface SourceIndexReader {
  readonly root: string
  query(text: string, options?: SourceQuery): Promise<SourceAnswer>
  status(): Promise<IndexStatus>
}
export interface SourceIndexController extends SourceIndexReader {
  /** Only the compatibility path has a manager. Never construct one on native failure. */
  embedded(): Promise<IndexManager | undefined>
  /** Maintenance uses the selected transport, including its captured host environment. */
  nativeClient?(): ReturnType<typeof getNativeIndexClient>
  /** Attach one run's authenticated execution host; release only its producers. */
  attachProducerHost?(host: LiveProducerHost): () => Promise<void>
  producerCapabilities?(): ProjectProducerCapability[]
  changed(delta: IndexMutationDelta): Promise<void>
  reconcile(force?: boolean): Promise<boolean>
  warmVectors(): Promise<number>
}

async function loadRanker(
  root: string,
  setting: IndexingConfig['reranker'],
): Promise<LinearRankerWeights | 'fixed'> {
  if (!setting?.enabled || !setting.weightsPath) return 'fixed'
  const file = path.resolve(root, setting.weightsPath)
  try {
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size > 1024 * 1024) return 'fixed'
    const canonical = await realpath(file)
    const rel = path.relative(await realpath(root), canonical)
    if (
      !path.isAbsolute(setting.weightsPath) &&
      (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
    )
      return 'fixed'
    const artifact = JSON.parse(await readFile(canonical, 'utf8'))
    const model = artifact?.ranker ?? artifact
    if (validateLinearRankerWeights(model)) return model
  } catch {
    /* Optional enrichment cannot block lexical retrieval. */
  }
  return 'fixed'
}

function nativeStatus(data: {
  ready: boolean
  totalIndexed: number
  indexAge: number
  pending: boolean
  stale: boolean
  gaps: string[]
  semantic: IndexStatus['semantic']
  coverage?: IndexStatus['coverage']
}): IndexStatus {
  const {
    ready,
    totalIndexed,
    indexAge,
    pending,
    stale,
    gaps,
    semantic,
    coverage,
  } = data
  const state = !ready
    ? 'building'
    : gaps.length || coverage?.truncated || coverage?.watch?.complete === false
      ? 'degraded'
      : stale
        ? 'stale'
        : totalIndexed
          ? 'ready'
          : 'empty'
  return {
    backend: 'rust-sqlite',
    state,
    ready,
    stale,
    refreshing: false,
    semantic,
    totalIndexed,
    indexAge,
    availability: ready ? 'available' : 'building',
    activity: pending ? 'pending' : 'idle',
    freshness: pending ? 'dirty' : stale || !ready ? 'unverified' : 'verified',
    diagnostics: [],
    message: `Rust v2 index ${state} (${totalIndexed} files).`,
    ...(coverage ? { coverage } : {}),
    ...(gaps.length ? { unverifiedPaths: gaps } : {}),
  }
}

export interface OwnedSourceIndex extends SourceIndexController {
  attachProducerHost(host: LiveProducerHost): () => Promise<void>
  producerCapabilities(): ProjectProducerCapability[]
  /** Drain this controller, leaving other consumers of the workspace running. */
  close(): Promise<void>
}

export function sourceModelFingerprint(
  model: string | undefined,
  embed: EmbedFn | undefined,
) {
  return createHash('sha256')
    .update(JSON.stringify(['source-names-v1', model, embed?.cacheKey]))
    .digest('hex')
}

/** Resolve once per admitted view. A failed operation never changes the selected publisher. */
export function createSourceIndex(
  options: SourceIndexOptions,
): OwnedSourceIndex {
  const lease: NativeSessionLease = {}
  const { config, intelligence } = options
  const env = { ...(options.env ?? process.env) }
  const root = path.resolve(options.root)
  const requested =
    intelligence?.backend && intelligence.backend !== 'auto'
      ? intelligence.backend
      : (config.backend ?? 'auto')
  const cacheDir = sanitizeIndexCacheDir(config.cacheDir)
  const exclude = [...(config.exclude ?? []), cacheDir, `${cacheDir}/`]
  const embed = config.semantic?.enabled ? options.embedder : undefined
  const maxWatchers =
    intelligence?.watchBudget?.maxWatches ?? config.watchBudget?.maxWatches
  const modelFingerprint = sourceModelFingerprint(config.semantic?.model, embed)
  let semantic: IndexStatus['semantic'] = !config.semantic?.enabled
    ? 'disabled'
    : embed
      ? 'building'
      : 'unavailable'
  let weights: Promise<LinearRankerWeights | 'fixed'> | undefined
  let preparing: Promise<number> | undefined
  // This controller pins the source scope, model and exclusion policy. A
  // completed page is reusable only on the same reconciled service handle.
  let inventory: { handle: string; generation: number } | undefined
  function semanticAt(current: unknown): IndexStatus['semantic'] {
    return semantic === 'ready' && inventory && current !== inventory.generation
      ? 'building'
      : semantic
  }
  let generation: Promise<Awaited<ReturnType<typeof select>>> | undefined
  const producerAttachments = new Set<{
    host: LiveProducerHost
    producer?: LiveProducerController
  }>()
  let producersClosed = false
  function producerCapabilities(): ProjectProducerCapability[] {
    const result = new Map<string, ProjectProducerCapability>()
    for (const attachment of producerAttachments) {
      for (const capability of attachment.producer?.capabilities() ?? []) {
        if (result.get(capability.language)?.activeTier !== 'precise')
          result.set(capability.language, capability)
      }
    }
    return [...result.values()]
  }
  function attachProducerHost(host: LiveProducerHost): () => Promise<void> {
    if (producersClosed) return async () => {}
    const attachment: {
      host: LiveProducerHost
      producer?: LiveProducerController
    } = { host }
    producerAttachments.add(attachment)
    return async () => {
      if (!producerAttachments.delete(attachment)) return
      await attachment.producer?.dispose()
    }
  }
  function updateProducers(
    client: Awaited<ReturnType<typeof getNativeIndexClient>>,
    result: Record<string, unknown>,
  ) {
    if (
      producersClosed ||
      result.state === 'conflict' ||
      result.committed === false ||
      result.uncertainty ||
      result.pending ||
      result.stale
    )
      return
    const generation = result.generation
    const sourceDigest = result.sourceDigest
    if (
      typeof generation !== 'number' ||
      !Number.isSafeInteger(generation) ||
      generation <= 0 ||
      typeof sourceDigest !== 'string' ||
      !sourceDigest
    )
      return
    const invalidatedPaths = Array.isArray(result.invalidatedClosure)
      ? result.invalidatedClosure.filter(
          (p): p is string => typeof p === 'string',
        )
      : undefined
    for (const attachment of producerAttachments) {
      attachment.producer ??= createLiveProducerController({
        root,
        client,
        exclude,
        host: attachment.host,
      })
      attachment.producer.update({ generation, sourceDigest, invalidatedPaths })
    }
  }
  async function select() {
    if (config.enabled === false) throw new Error('Indexing disabled')
    const authority = await selectRepositoryIndexAuthority(root, env)
    const required =
      requested === 'rust-sqlite' ||
      (requested === 'auto' &&
        env?.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE === '1')
    if (authority) {
      const { phase } = authority.record
      if (
        phase === 'ts-quiescing' ||
        (phase === 'ts-active' && required) ||
        (phase === 'native-active' && requested === 'embedded')
      )
        throw new Error(
          'Index selection conflicts with the bound repository authority',
        )
      if (phase === 'native-active')
        return {
          native: { root, env, lease, expectedSocket: authority.socketPath },
        } as const
      if (phase !== 'ts-active')
        throw new Error('Unsupported repository authority phase')
    } else if (requested !== 'embedded') {
      const executable = await resolveNativeIntelligenceExecutable(env)
      if (executable)
        return {
          native: { root, env, lease, executable, expectedSocket: null },
        } as const
      if (required)
        throw new RepositoryServiceError(
          'Native index required but unavailable',
          'unavailable',
        )
    }
    const { IndexManager } = await import('./index-manager')
    const manager = IndexManager.getInstance(
      root,
      embed ? config : { ...config, semantic: { enabled: false } },
      embed,
    )
    return { manager, authority } as const
  }
  async function engine() {
    const selected = await (generation ??= select().catch((err) => {
      generation = undefined
      throw err
    }))
    if (selected.manager) {
      const current = await selectRepositoryIndexAuthority(root, env)
      if (
        current?.socketPath !== selected.authority?.socketPath ||
        current?.record.epoch !== selected.authority?.record.epoch ||
        current?.record.phase !== selected.authority?.record.phase ||
        current?.record.repositoryId !==
          selected.authority?.record.repositoryId ||
        current?.record.namespace !== selected.authority?.record.namespace
      ) {
        throw new RepositoryServiceError(
          'Repository authority binding changed',
          'protocol',
        )
      }
    }
    return selected
  }
  async function prepareBatch(
    control: NativeRequestControl = { signal: lifetime.signal },
  ) {
    control.signal?.throwIfAborted()
    const { native, manager } = await engine()
    if (!embed) return 0
    if (manager) {
      await manager.waitUntilReconciled(30_000)
      return manager.getStatus().semanticSkippedFiles ?? 0
    }
    const client = await getNativeIndexClient(native)
    const { inputs, remaining, inventoryGeneration } =
      await client.embeddingInputs(
        {
          modelFingerprint,
          limit: Math.max(1, Math.min(embed.maxBatchSize ?? 32, 64)),
          exclude,
        },
        control,
      )
    const completed =
      typeof inventoryGeneration === 'number' &&
      Number.isSafeInteger(inventoryGeneration) &&
      inventoryGeneration > 0 &&
      remaining === 0
        ? { handle: client.handle, generation: inventoryGeneration }
        : undefined
    inventory = undefined
    if (inputs.length) {
      const allowed = new Set(
        (
          await statProjectFiles(
            root,
            [...new Set(inputs.map((row) => row.path))],
            exclude,
          )
        ).map((row) => row.relativePath),
      )
      const batch = inputs.filter(
        (row) =>
          allowed.has(row.path) && !isMandatorySensitiveReadPath(row.path),
      )
      if (!batch.length) throw Error('No eligible embedding inputs')
      const vectors = await controlledRequest(
        embed(batch.map((row) => row.text)),
        control,
      )
      control.signal?.throwIfAborted()
      if (vectors.length !== batch.length)
        throw Error('Incomplete embedding reply')
      const { accepted } = await client.submitVectors(
        {
          modelFingerprint,
          inputs: batch.map(({ text: _, ...chunk }, i) => ({
            ...chunk,
            vector: vectors[i]!,
          })),
        },
        control,
      )
      if (!accepted) throw Error('Embedding batch no longer current')
      if (accepted === inputs.length) inventory = completed
      semantic = remaining || accepted < inputs.length ? 'building' : 'ready'
      return remaining + inputs.length - accepted
    }
    inventory = completed
    semantic = 'ready'
    return 0
  }
  function warmVectors() {
    return (preparing ??= prepareBatch().finally(() => {
      preparing = undefined
    }))
  }
  const controller: SourceIndexController = {
    root,
    warmVectors,
    async embedded() {
      return (await engine()).manager
    },
    async nativeClient() {
      const { native } = await engine()
      if (!native) throw new Error('Embedded index has no native client')
      return getNativeIndexClient(native)
    },
    async changed(delta) {
      const invalidated = [
        ...(delta.changedPaths ?? []),
        ...(delta.deletedPaths ?? []),
      ]
      for (const attachment of producerAttachments)
        attachment.producer?.invalidate(invalidated)
      const { manager, native } = await engine()
      if (manager) {
        manager.markPathsChanged(delta)
        return
      }
      const client = await getNativeIndexClient(native)
      const changed = [
        ...new Set([
          ...(delta.changedPaths ?? []),
          ...(delta.deletedPaths ?? []),
        ]),
      ]
      // Use observed bytes, including for a delayed delete after recreation.
      const changes =
        delta.complete &&
        !delta.coverageGap &&
        changed.length &&
        changed.length <= 1024
          ? changed.map((path) => ({ kind: 'modified' as const, path }))
          : [
              {
                kind: 'gap' as const,
                path: '.',
                reason: 'incomplete-host-mutation',
              },
            ]
      if (embed) semantic = 'building'
      await client.applyMutations(
        { changes, exclude },
        { signal: lifetime.signal },
      )
    },
    async reconcile(force = false) {
      const { native, manager } = await engine()
      if (manager) {
        if (force) manager.retryBuild()
        return manager.waitUntilReconciled(30_000)
      }
      const client = await getNativeIndexClient(native)
      const result = await client.reconcile(
        { maxWatchers, force, maxFiles: config.maxFiles, exclude },
        { signal: lifetime.signal },
      )
      updateProducers(client, result)
      return result.state === 'completed' && result.committed !== false
    },
    async status() {
      const { native, manager } = await engine()
      if (manager) return { ...manager.getStatus(), backend: 'embedded' }
      const result = await (await getNativeIndexClient(native)).getStatus()
      const gaps = Array.isArray(result.unresolvedGaps)
        ? result.unresolvedGaps.filter(
            (gap): gap is string => typeof gap === 'string',
          )
        : ['.']
      const pending = result.pending
      const coverage = parseNativeCoverage(result)
      return nativeStatus({
        ready: Number(result.generation) > 0,
        pending,
        stale:
          pending ||
          !!result.uncertainty ||
          !!gaps.length ||
          !!coverage?.truncated,
        gaps,
        semantic: semanticAt(result.generation),
        totalIndexed: Number(result.totalIndexed ?? 0),
        indexAge: Math.max(
          0,
          Date.now() - Number(result.publishedAtMs ?? Date.now()),
        ),
        coverage,
      })
    },
    async query(text, request = {}) {
      const {
        signal,
        focusPaths,
        discovery,
        timeoutMs = 2000,
        ...input
      } = request
      const deadlineMs = Date.now() + timeoutMs
      signal?.throwIfAborted()
      const { native, manager } = await engine()
      signal?.throwIfAborted()
      if (manager) {
        if (discovery) {
          if (!manager.getStatus?.().ready) {
            manager.ensureBuilt()
            await manager.waitUntilReady(timeoutMs)
          }
        } else await manager.waitUntilReconciled(timeoutMs)
        signal?.throwIfAborted()
        const result = embed
          ? await manager.queryBlended(text, input)
          : manager.query(text, input)
        const files = focusPaths?.length ? manager.lookupFiles(focusPaths) : {}
        const focusFiles: QueryIndexResult[] = Object.values(files).map(
          (f) => ({
            path: f.path,
            indexedHash: f.hash,
            symbols: f.symbols,
            score: 1,
            matchedOn: ['path'],
          }),
        )
        return {
          ...result,
          status: {
            ...result.status,
            backend: 'embedded',
            semantic:
              config.semantic?.enabled && !embed
                ? 'unavailable'
                : result.status.semantic,
          },
          focusFiles,
          indexMutationEpoch: manager.indexMutationEpoch,
        }
      }
      const linearRanker = await (weights ??= loadRanker(
        root,
        intelligence?.reranker ?? config.reranker,
      ))
      let queryVector: number[] | undefined
      if (
        embed &&
        text &&
        (!input.mode || input.mode === 'search' || input.mode === 'explain')
      ) {
        try {
          const client = await getNativeIndexClient(native)
          const barrier = await client.reconcile(
            {
              queryBarrier: true,
              maxWatchers,
              maxFiles: config.maxFiles,
              exclude,
            },
            { signal, deadlineMs },
          )
          if (
            !inventory ||
            inventory.handle !== client.handle ||
            inventory.generation !== barrier.generation ||
            barrier.state !== 'completed' ||
            barrier.committed === false ||
            barrier.uncertainty !== false ||
            semantic !== 'ready'
          ) {
            // Query warmup owns its cancellation independently of explicit
            // background inventory preparation from another caller.
            await prepareBatch({ signal, deadlineMs })
          }
          signal?.throwIfAborted()
          ;[queryVector] = await controlledRequest(embed([text]), {
            signal,
            deadlineMs,
          })
          if (!queryVector?.length || !queryVector.every(Number.isFinite))
            throw Error('Invalid query vector')
        } catch (error) {
          signal?.throwIfAborted()
          if (error instanceof RepositoryServiceError) throw error
          semantic = 'unavailable'
          queryVector = undefined
        }
      }
      signal?.throwIfAborted()
      const result = await queryRepositoryIntelligenceV2({
        ...native,
        ...input,
        query: text,
        focusPaths,
        exclude,
        maxWatches: maxWatchers,
        maxFiles: config.maxFiles,
        linearRanker,
        signal,
        deadlineMs,
        ...(queryVector ? { queryVector, modelFingerprint } : {}),
      })
      signal?.throwIfAborted()
      if (producerAttachments.size)
        updateProducers(await getNativeIndexClient(native), {
          ...result,
          generation: result.snapshot.workspaceRevision,
        })
      const status = nativeStatus({
        ...result,
        ready: true,
        gaps: result.unresolvedGaps,
        semantic: semanticAt(result.snapshot.workspaceRevision),
        coverage: result.coverage,
      })
      return {
        ...result,
        ready: true,
        status,
        producerCapabilities: producerCapabilities(),
      }
    },
  }
  const active = new Set<Promise<unknown>>()
  const lifetime = new AbortController()
  let closing: Promise<void> | undefined
  function run<T>(operation: () => Promise<T>): Promise<T> {
    if (closing) return Promise.reject(new Error('Source index closed'))
    const pending = controlledRequest(operation(), {
      signal: lifetime.signal,
    }).finally(() => active.delete(pending))
    active.add(pending)
    return pending
  }
  return {
    root,
    attachProducerHost,
    producerCapabilities,
    embedded: () => run(controller.embedded),
    nativeClient: () => run(controller.nativeClient!),
    changed: (delta) => run(() => controller.changed(delta)),
    reconcile: (force) => run(() => controller.reconcile(force)),
    status: () => run(controller.status),
    warmVectors: () => run(warmVectors),
    query: (text, request = {}) =>
      run(() => {
        const cancellation = new AbortController()
        const signal = AbortSignal.any([
          lifetime.signal,
          cancellation.signal,
          ...(request.signal ? [request.signal] : []),
        ])
        const deadlineMs = Date.now() + (request.timeoutMs ?? 2_000)
        return controlledRequest(
          controller.query(text, { ...request, signal }),
          { signal, deadlineMs },
          () => {
            cancellation.abort(
              Object.assign(new Error('Source query deadline exceeded'), {
                name: 'TimeoutError',
              }),
            )
          },
        )
      }),
    close() {
      return (closing ??= (async () => {
        producersClosed = true
        const producers = [...producerAttachments]
        producerAttachments.clear()
        await Promise.allSettled(
          producers.map((attachment) => attachment.producer?.dispose()),
        )
        // Healthy in-flight reads drain normally. A stalled caller has a
        // bounded teardown grace period and cannot retain this lease forever.
        const grace = active.size
          ? setTimeout(
              () =>
                lifetime.abort(
                  Object.assign(new Error('Source index closed'), {
                    name: 'AbortError',
                  }),
                ),
              2_000,
            )
          : undefined
        try {
          await Promise.allSettled(active)
        } finally {
          if (grace) clearTimeout(grace)
        }
        lease.released = true
        await controlledRequest(Promise.resolve(lease.release?.()), {
          deadlineMs: Date.now() + 1_000,
        }).catch(() => {})
      })())
    },
  }
}
