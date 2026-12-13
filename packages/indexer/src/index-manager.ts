import { isGeneratedOperationalArtifact } from './file-walker'
import { buildMetadataIndex, updateMetadataIndex } from './metadata-indexer'
import {
  computeIndexSnapshotId,
  computeRetrievalGenerationId,
  getIndexReconciledAt,
  isIndexReady,
  isIndexStale,
  getIndexDir,
  getIndexPublicationToken,
  loadSemanticVectors,
  saveSemanticVectors,
} from './index-store'
import {
  loadIndexGeneration as loadIndex,
  saveIndexGeneration as saveIndex,
  loadIndexMutationJournal,
  recordIndexMutation,
} from './durable-index-store'
import { queryIndex, type QueryOptions } from './query'
import {
  mergeScipEdgesIntoIndex,
  parseScipJson,
  scipPreciseEdges,
} from './scip-ingest'
import {
  buildFileVectors,
  fileEmbeddingHash,
  getSemanticConfigFingerprint,
  semanticSearch,
  blendSemanticScores,
} from './semantic'
import type {
  BuildFileVectorsDiagnostics,
  EmbedFn,
  FileVector,
  SemanticHit,
} from './semantic'
import type {
  IndexedFile,
  IndexingConfig,
  IndexActivity,
  IndexAvailability,
  IndexBuildError,
  IndexMutationDelta,
  IndexSnapshotIdentity,
  IndexStatus,
  LexicalWeights,
  MetadataIndex,
  QueryIndexMode,
  QueryIndexResult,
  WatchCoverage,
} from './types'
import { compareRevisions } from './metadata-indexer'

export class IndexManager {
  // Bounded LRU-ish (FIFO) cache of per-project-root singletons. Prevents
  // unbounded growth when many distinct project roots are indexed in one
  // long-lived process. Insertion order = recency; oldest entry evicted on
  // overflow.
  private static instances = new Map<string, IndexManager>()
  private static readonly MAX_INSTANCE_ROOTS = 8

  private index: MetadataIndex | null = null
  private buildPromise: Promise<void> | null = null
  private discoveryPromise: Promise<void> | null = null
  private finishDiscovery?: () => void
  private journalPromise: Promise<unknown> = Promise.resolve()
  private persistencePromise: Promise<unknown> = Promise.resolve()
  private journalFailed = false
  private lastBuildAttempt = 0
  private forceRefresh = false
  private staleRefreshPending = false
  private embed?: EmbedFn
  private fileVectors: FileVector[] = []
  /** Files dropped from the vector set by the last successful semantic build. */
  private semanticSkippedCount = 0
  /** Set when the most recent waitUntilReady timed out before the build finished. */
  private waitTimedOut = false
  private lastBuildError: IndexBuildError | undefined
  private transientRetryCount = 0
  private nextRetryAt = 0
  private pendingMutationDelta: IndexMutationDelta | undefined
  private inFlightMutationDelta: IndexMutationDelta | undefined
  private oldestDirtySince: number | undefined
  private watchCoverage: WatchCoverage | undefined
  private mutationEpoch = 0
  /**
   * P8.1: bound on parserDegraded delta re-queueing — the currently pending
   * mutation signal may be re-queued at most once; the guard resets only
   * when a new signal arrives or a non-degraded refresh persists.
   */
  private degradedDeltaRequeued = false
  private snapshotCache:
    | { index: MetadataIndex; identity: IndexSnapshotIdentity }
    | undefined
  /**
   * Bounded host-boundary query result cache (M1). Keyed by normalized query,
   * mode, endpoints, limit, filters, weights, repository/worktree, snapshot and
   * retrieval generation, mutationEpoch, and schema/exclusion fingerprint.
   * Only complete verified replies on clean snapshots are cached.
   */
  private readonly queryResultCache = new Map<string, QueryIndexResult[]>()
  private static readonly MAX_QUERY_CACHE_ENTRIES = 128
  /**
   * Content snapshot ids over which a graph-only publication (adopted merge or
   * SCIP ingest) has landed. A caller holding only the content-only id for
   * one of these can no longer prove its base is current, so it is refused.
   */
  private readonly graphPublishedOver = new Set<string>()
  private readonly MIN_RETRY_INTERVAL_MS = 30_000
  /** Registry key this instance was created under (see {@link getInstanceKey}). */
  private readonly instanceKey: string

  private constructor(
    private readonly projectRoot: string,
    private readonly config: IndexingConfig,
  ) {
    this.instanceKey = IndexManager.getInstanceKey(projectRoot, config)
  }

  static getInstance(
    projectRoot: string,
    config: IndexingConfig = {},
    embed?: EmbedFn,
  ): IndexManager {
    const key = IndexManager.getInstanceKey(projectRoot, config)
    let instance = IndexManager.instances.get(key)
    if (!instance) {
      // Evict the oldest entry when the per-root singleton cache is full so a
      // long-lived process indexing many distinct project roots can't grow it
      // without bound. Map keys iterate in insertion order.
      if (IndexManager.instances.size >= IndexManager.MAX_INSTANCE_ROOTS) {
        const oldestKey = IndexManager.instances.keys().next().value
        if (oldestKey !== undefined) {
          IndexManager.instances.delete(oldestKey)
        }
      }
      instance = new IndexManager(projectRoot, config)
      IndexManager.instances.set(key, instance)
    }
    // Wire an embedder the first time one is supplied (the CLI builds it from
    // the BYOK provider config). Kept out of the instance key so providing it
    // does not fork the singleton.
    if (embed && !instance.embed) {
      instance.embed = embed
      if (instance.index && instance.config.semantic?.enabled) {
        instance.fileVectors = []
        instance.forceRefresh = true
        instance.ensureBuilt()
      }
    } else if (
      embed &&
      instance.embed &&
      embed.cacheKey !== instance.embed.cacheKey
    ) {
      // Rewire on a changed embedder identity (reliability finding
      // second-embedder-silently-ignored): the persisted vector cache is
      // fingerprinted by the embedder's cacheKey, so silently keeping the
      // stale embedder would keep serving vectors from the old provider.
      // Wipe the in-memory semantic tier (its vectors belong to the old
      // fingerprint) and rebuild against the new one.
      instance.embed = embed
      instance.fileVectors = []
      instance.semanticSkippedCount = 0
      instance.forceRefresh = true
      instance.ensureBuilt()
    }
    return instance
  }

  private static getInstanceKey(
    projectRoot: string,
    config: IndexingConfig,
  ): string {
    return JSON.stringify({
      projectRoot,
      enabled: config.enabled ?? true,
      cacheDir: config.cacheDir ?? '.codebuff-index',
      exclude: config.exclude ?? [],
      semantic: {
        enabled: config.semantic?.enabled ?? false,
        model: config.semantic?.model,
      },
      maxFiles: config.maxFiles ?? 20_000,
      weights: config.weights ?? null,
    })
  }

  /**
   * Start building the index in the background. Safe to call multiple times.
   * Returns immediately without blocking.
   */
  ensureBuilt(): void {
    // Detached-instance gate (reliability finding
    // detached-index-manager-still-runs-own-build-loop): a holder evicted
    // from the registry must not run a second _build loop against the same
    // cache directory — forward to the registered singleton instead.
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) {
      // Preserve this holder's accumulated state before delegating (a delta
      // queued while the holder was detached must reach the singleton that
      // answers queries, and a path-less stale signal must not be silently
      // dropped) and mirror the singleton's post-forward epoch onto this
      // holder so per-instance epochs stay equal (reliability findings
      // detached-indexmanager-pending-delta-dropped-on-forward /
      // ensurebuilt-forward-no-epoch-mirror).
      this.forwardPendingMutationsTo(registered)
      registered.ensureBuilt()
      return
    }
    if (this.config.enabled === false) return
    if (this.config.semantic?.enabled && !this.embed) {
      console.debug(
        '[indexer] semantic indexing is enabled but no embedder was provided; using metadata index only.',
      )
    }
    if (this.buildPromise) return
    if (
      this.lastBuildError?.retryable === false ||
      Date.now() < this.nextRetryAt ||
      (!this.forceRefresh && !this.lastBuildError &&
        Date.now() - this.lastBuildAttempt < this.MIN_RETRY_INTERVAL_MS)
    ) {
      return
    }
    const staleRefresh = this.forceRefresh
    const mutationDelta = this.pendingMutationDelta
    this.forceRefresh = false
    this.pendingMutationDelta = undefined
    this.inFlightMutationDelta = mutationDelta
    this.staleRefreshPending = staleRefresh
    const coldStart = !this.index
    if (coldStart && !staleRefresh)
      this.discoveryPromise = new Promise((resolve) => {
        this.finishDiscovery = resolve
      })
    this.buildPromise = this._build(mutationDelta, coldStart).finally(() => {
      this.finishDiscovery?.()
      this.finishDiscovery = undefined
      this.discoveryPromise = null
      this.buildPromise = null
      this.inFlightMutationDelta = undefined
      this.staleRefreshPending = false
    })
  }

  /** Only an explicit operator action may reset a parked build. */
  retryBuild(): void {
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) {
      this.forwardPendingMutationsTo(registered)
      return registered.retryBuild()
    }
    this.lastBuildError = undefined
    this.transientRetryCount = 0
    this.nextRetryAt = 0
    this.markStale()
    this.ensureBuilt()
  }

  /** Refresh due or dirty snapshots during host-owned idle maintenance. */
  refreshIfNeeded(): void {
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) {
      this.forwardPendingMutationsTo(registered)
      registered.refreshIfNeeded()
      return
    }
    // Maintenance and queries share the failure deadline.
    if (
      this.config.enabled === false ||
      this.buildPromise ||
      (!this.lastBuildError && Date.now() - this.lastBuildAttempt < this.MIN_RETRY_INTERVAL_MS) ||
      (this.nextRetryAt > 0 && Date.now() < this.nextRetryAt) ||
      this.lastBuildError?.retryable === false
    ) {
      return
    }
    const due =
      this.forceRefresh ||
      this.lastBuildError?.retryable ||
      (this.index &&
        (isIndexStale(this.index, undefined, this.watchCoverage) ||
          this.index.freshness === 'dirty' ||
          this.index.freshness === 'unverified'))
    if (!due) return
    this.forceRefresh = true
    this.ensureBuilt()
  }

  /**
   * Monotonic in-process epoch incremented on every filesystem-mutation
   * signal ({@link markStale} / {@link markPathsChanged}). Readonly and never
   * persisted: it lets callers (e.g. the query_index tool result) detect
   * external index mutations that did not advance a workspace revision.
   */
  get indexMutationEpoch(): number {
    return this.mutationEpoch
  }

  /**
   * Advance this holder's epoch after forwarding a mutation signal to the
   * registered singleton (see {@link markStale}). The pre-forward epoch is
   * read exactly once and the write is derived from that single captured
   * value in one synchronous expression — this method is single-threaded
   * synchronous JS (not lock-atomic), but two forwarded signals (or a
   * forwarded signal racing a local mutation) can never both read the same
   * pre-forward epoch and collapse two distinct mutation signals into a
   * single advance of the documented strictly-monotonic per-instance epoch
   * (reliability finding detached-epoch-forward-not-atomic).
   */
  private advanceEpochAfterForward(singletonEpoch: number): void {
    const epochBeforeForward = this.mutationEpoch
    this.mutationEpoch = Math.max(epochBeforeForward + 1, singletonEpoch)
  }

  /**
   * Forward a detached holder's accumulated mutation state to the registered
   * singleton and mirror its post-signal epoch. Shared by every detached
   * forward path (ensureBuilt, waitUntilReady, query, queryBlended) so a
   * delta queued while the holder was detached reaches the singleton even
   * when callers only use the query/readiness paths — only ensureBuilt
   * drained this state before, so a holder whose callers never call
   * ensureBuilt left the singleton answering from a snapshot that never saw
   * the queued delta (reliability finding
   * detached-query-forward-skips-pending-drain). The forwarded signal
   * advances the singleton's epoch, so the holder mirrors the singleton's
   * post-forward epoch via {@link advanceEpochAfterForward} exactly like the
   * markStale/markPathsChanged forward paths (reliability finding
   * ensurebuilt-forward-no-epoch-mirror).
   */
  private forwardPendingMutationsTo(registered: IndexManager): void {
    const pendingDelta = this.pendingMutationDelta
    const holdersForceRefresh = this.forceRefresh
    this.pendingMutationDelta = undefined
    this.forceRefresh = false
    if (pendingDelta) {
      registered.markPathsChanged(pendingDelta)
    } else if (holdersForceRefresh) {
      registered.markStale()
    } else {
      // Nothing to forward: no signal advanced the singleton, so the epoch
      // mirror must not pretend one did.
      return
    }
    this.advanceEpochAfterForward(registered.indexMutationEpoch)
  }

  /**
   * Signal that on-disk files changed (e.g. the agent just edited code), so the
   * next {@link waitUntilReady}/{@link query} performs an incremental refresh
   * even if the index is not yet time-stale. Cheap and path-less: the
   * incremental update detects exactly which files changed by mtime/hash.
   */
  markStale(): void {
    // Race fix: a detached instance (evicted from the registry but still held
    // by a caller) must not run its own build loop against the same cache
    // directory — two _build loops would race and the detached instance's
    // freshness signals would never reach the instance answering queries.
    // Forward the mutation signal to the registered singleton instead.
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) {
      // The epoch contract is per-instance: a caller holding a detached
      // instance observes the mutation via the epoch on the instance it
      // holds. Forward first, then MIRROR the singleton's post-signal epoch:
      // a blind +1 on a counter that never agreed with the singleton's
      // before the call diverges monotonically with every forwarded signal,
      // so consumers comparing epochs across instances see a permanent,
      // growing offset (reliability findings
      // instance-registry-unbounded-detached-fanout /
      // detached-instance-epoch-divergence).
      registered.markStale()
      // Adopt the singleton's post-signal epoch only when it is ahead of
      // this holder's next epoch: a restarted singleton (fresh instance
      // after registry eviction) starts at 0, and mirroring it verbatim
      // would move this holder's monotonic epoch backwards on the first
      // forward (reliability finding detached-epoch-mirror-can-regress).
      this.advanceEpochAfterForward(registered.indexMutationEpoch)
      return
    }
    this.mutationEpoch += 1
    this.oldestDirtySince ??= Date.now()
    if (this.pendingMutationDelta) {
      this.pendingMutationDelta = {
        ...this.pendingMutationDelta, complete: false, coverageGap: true, verifyContent: true,
      }
    }
    this.forceRefresh = true
    if (this.index)
      this.index = {
        ...this.index,
        freshness: 'unverified',
      }
    this.snapshotCache = undefined
    this.queryResultCache.clear()
    this.appendJournal({
      complete: false,
      coverageGap: true,
      verifyContent: true,
    })
  }

  /** Queue a precise filesystem mutation delta for the next refresh. */
  markPathsChanged(delta: IndexMutationDelta): void {
    const cache = getIndexDir('.', this.config.cacheDir)
    const eligible = (paths: string[] = []) => paths
      .map((file) => file.replace(/\\/g, '/').replace(/^\.\//, ''))
      .filter((file) => !isGeneratedOperationalArtifact(file) &&
        file !== cache && !file.startsWith(cache + '/'))
    const changedPaths = eligible(delta.changedPaths)
    const deletedPaths = eligible(delta.deletedPaths)
    if (delta.complete && !delta.coverageGap && !delta.verifyContent &&
        (delta.changedPaths?.length || delta.deletedPaths?.length) &&
        !changedPaths.length && !deletedPaths.length) return
    delta = { ...delta, changedPaths, deletedPaths }
    // Forward from a detached instance to the registered singleton, mirroring
    // markStale above.
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) {
      // Merge any delta accumulated on this holder before the forward so
      // mutation signals queued while the holder was detached still reach
      // the singleton that answers queries (reliability finding
      // detached-indexmanager-pending-delta-dropped-on-forward). Mirror
      // markStale above: forward first, then mirror the singleton's
      // post-signal epoch so per-instance epochs stay equal instead of
      // diverging monotonically (reliability finding
      // detached-instance-epoch-divergence).
      const forwarded = mergeMutationDeltas(this.pendingMutationDelta, delta)
      this.pendingMutationDelta = undefined
      registered.markPathsChanged(forwarded)
      // Mirror markStale above, with the same no-regress guard: adopt the
      // singleton's post-signal epoch only when it is ahead of this holder's
      // next epoch (reliability finding detached-epoch-mirror-can-regress).
      this.advanceEpochAfterForward(registered.indexMutationEpoch)
      return
    }
    this.mutationEpoch += 1
    this.oldestDirtySince ??= Date.now()
    // A fresh mutation signal re-arms the P8.1 parserDegraded re-queue bound.
    this.degradedDeltaRequeued = false
    this.pendingMutationDelta = mergeMutationDeltas(
      this.pendingMutationDelta,
      delta,
    )
    this.forceRefresh = true
    if (this.index) {
      this.index = {
        ...this.index,
        freshness:
          delta.complete === true && !delta.coverageGap
            ? 'dirty'
            : 'unverified',
        unverifiedPaths: Array.from(
          new Set([
            ...(this.index.unverifiedPaths ?? []),
            ...(delta.changedPaths ?? []),
            ...(delta.deletedPaths ?? []),
          ]),
        ).sort(),
      }
    }
    this.snapshotCache = undefined
    this.queryResultCache.clear()
    this.appendJournal(delta)
  }

  /**
   * Wait for the index to be ready (up to timeoutMs).
   * Starts a build if needed. Returns false when the wait timed out before
   * the build finished (also surfaced via {@link getStatus}).
   */
  async waitUntilReady(
    timeoutMs = 30_000,
    requireReconciled = false,
  ): Promise<boolean> {
    // Detached-instance gate (reliability finding
    // detached-index-manager-still-runs-own-build-loop): forward readiness to
    // the registered singleton so the holder never builds (or serves) its own
    // index.
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) {
      // Drain the holder's queued mutation state before delegating so a
      // delta queued while the holder was detached reaches the singleton now
      // instead of being deferred until something else calls ensureBuilt
      // (reliability finding detached-query-forward-skips-pending-drain).
      this.forwardPendingMutationsTo(registered)
      return registered.waitUntilReady(timeoutMs, requireReconciled)
    }
    const ready = () => isIndexReady(this.index) && (!requireReconciled || (
      !this.buildPromise && !this.lastBuildError && !this.forceRefresh &&
      !this.pendingMutationDelta && !this.journalFailed &&
      this.index?.freshness !== 'dirty' && this.index?.freshness !== 'unverified' &&
      !this.index?.parserDegraded &&
      !isIndexStale(this.index, undefined, this.watchCoverage)
    ))
    this.scheduleRefreshIfNeeded()
    if (
      isIndexReady(this.index) &&
      !this.forceRefresh &&
      !this.staleRefreshPending &&
      (!requireReconciled || !this.buildPromise) &&
      (!this.config.semantic?.enabled || !this.embed || this.isSemanticReady())
    ) {
      await this.persistencePromise
      this.waitTimedOut = false
      return ready()
    }
    this.ensureBuilt()
    if (!this.buildPromise) {
      this.waitTimedOut = false
      return ready()
    }
    // Clear the losing timeout in a finally and surface the timeout through
    // the return value and getStatus() so callers can distinguish a hung
    // build from readiness (reliability finding
    // waituntilready-silent-timeout-leaks-timer). The unref'd timer never
    // pins the event loop past timeoutMs.
    this.waitTimedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // The race outcome MUST NOT be re-derived from the persistent
      // this.waitTimedOut flag afterwards: the timer callback is the only
      // writer permitted to set it, and clearTimeout in the finally block
      // below guarantees a buildPromise-winning call can never observe a
      // post-resolution tick flipping it stale-true (reliability finding
      // waituntilready-stale-timeout-flag-not-cleared).
      const timedOut = await Promise.race([
        this.buildPromise,
        (!requireReconciled ? this.discoveryPromise : null) ??
          this.buildPromise,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => {
            this.waitTimedOut = true
            resolve(true)
          }, timeoutMs)
          timer.unref?.()
        }),
      ])
      // clearTimeout in the finally block below prevents the timer from
      // ever firing after the buildPromise side already won, so the flag
      // stays false on a build that completed successfully.
      if (!timedOut) {
        this.waitTimedOut = false
      }
      return !timedOut && ready()
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /** Wait for source attestation instead of merely opening cached discovery. */
  async waitUntilReconciled(timeoutMs = 30_000): Promise<boolean> {
    return this.waitUntilReady(timeoutMs, true)
  }

  /**
   * Query the index. Returns empty results if index is not yet ready.
   *
   * Lexical field weights from `indexing.weights.lexical` in `openbuff.json`
   * are merged in (callers can still override per-query via `options.lexicalWeights`).
   */
  query(
    query: string,
    options: {
      limit?: number
      fileTypes?: string[]
      pathPrefixes?: string[]
      mode?: QueryIndexMode
      from?: string
      to?: string
      lexicalWeights?: LexicalWeights
      /**
       * Blend weight for the personalized-PageRank component (P3-T9); see
       * {@link QueryOptions.pageRankWeight}. Default: absent (= 0, opt-in) —
       * omitting it keeps ranking byte-identical to the lexical baseline.
       */
      pageRankWeight?: number
    } = {},
  ): {
    results: QueryIndexResult[]
    ready: boolean
    totalIndexed: number
    indexAge: number
    status: IndexStatus
    snapshot?: IndexSnapshotIdentity
  } {
    // Detached-instance gate (reliability finding
    // detached-index-manager-still-runs-own-build-loop): serve the registered
    // singleton's index — the holder must never answer from its own stale
    // snapshot.
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) {
      // Drain the holder's queued mutation state before delegating (reliability
      // finding detached-query-forward-skips-pending-drain).
      this.forwardPendingMutationsTo(registered)
      return registered.query(query, options)
    }
    if (this.config.enabled === false) {
      return {
        results: [],
        ready: false,
        totalIndexed: 0,
        indexAge: 0,
        status: this.getStatus(),
        snapshot: undefined,
      }
    }
    if (!isIndexReady(this.index)) {
      this.ensureBuilt()
      return {
        results: [],
        ready: false,
        totalIndexed: 0,
        indexAge: 0,
        status: this.getStatus(),
        snapshot: undefined,
      }
    }
    this.scheduleRefreshIfNeeded()
    if (this.forceRefresh || this.staleRefreshPending) {
      this.ensureBuilt()
      // Continue with the last known-good snapshot while refresh runs.
    }
    const masked = this.maskedPaths()
    const snapshotIdentity = this.getSnapshotIdentity(this.index)
    const canCache =
      masked.size === 0 &&
      !this.lastBuildError &&
      (!this.watchCoverage || this.watchCoverage.complete) &&
      options.mode !== 'explain' &&
      !this.pendingMutationDelta &&
      !this.inFlightMutationDelta &&
      !this.forceRefresh &&
      !this.staleRefreshPending &&
      this.index.freshness !== 'unverified' &&
      this.index.freshness !== 'dirty' &&
      !isIndexStale(this.index, undefined, this.watchCoverage)
    const cacheKey = canCache
      ? JSON.stringify({
          q: query.trim().toLowerCase(),
          mode: options.mode ?? 'search',
          from: options.from ?? null,
          to: options.to ?? null,
          limit: options.limit ?? 20,
          fileTypes: options.fileTypes ? [...options.fileTypes].sort() : null,
          pathPrefixes: options.pathPrefixes
            ? [...options.pathPrefixes].sort()
            : null,
          lexicalWeights: options.lexicalWeights ?? null,
          pageRankWeight: options.pageRankWeight ?? null,
          instanceKey: this.instanceKey,
          snapshotId: snapshotIdentity?.snapshotId ?? null,
          retrievalGenerationId:
            snapshotIdentity?.retrievalGenerationId ?? null,
          mutationEpoch: this.mutationEpoch,
          version: this.index.version,
        })
      : null
    if (cacheKey) {
      const cached = this.queryResultCache.get(cacheKey)
      if (cached) {
        return {
          results: cached.map((item) => ({ ...item })),
          ready: true,
          totalIndexed: this.index.fileCount,
          indexAge: Date.now() - this.index.builtAt,
          status: this.getStatus(),
          snapshot: snapshotIdentity,
        }
      }
    }
    const results = queryIndex(
      this.index,
      query,
      withConfigLexicalWeights(options, this.config),
      masked,
    ).map((result) => ({
      ...result,
      indexedHash: this.index!.files[result.path]?.hash,
    }))
    if (cacheKey && results.length > 0) {
      if (
        this.queryResultCache.size >= IndexManager.MAX_QUERY_CACHE_ENTRIES
      ) {
        const oldest = this.queryResultCache.keys().next().value
        if (oldest !== undefined) this.queryResultCache.delete(oldest)
      }
      this.queryResultCache.set(
        cacheKey,
        results.map((item) => ({ ...item })),
      )
    }
    return {
      results,
      ready: true,
      totalIndexed: this.index.fileCount,
      indexAge: Date.now() - this.index.builtAt,
      status: this.getStatus(),
      snapshot: snapshotIdentity,
    }
  }

  /**
   * Like {@link query} but blends semantic-similarity hits into the lexical
   * ranking when semantic indexing is ready. Async because it embeds the query.
   * Falls back to pure lexical results when semantic is unavailable.
   *
   * The semantic blend weight from `indexing.weights.semanticBlend` in
   * `openbuff.json` controls how strongly semantic hits influence the combined
   * ranking (historical default: 1).
   */
  async queryBlended(
    query: string,
    options: {
      limit?: number
      fileTypes?: string[]
      pathPrefixes?: string[]
      mode?: QueryIndexMode
      from?: string
      to?: string
      lexicalWeights?: LexicalWeights
      /**
       * Blend weight for the personalized-PageRank component (P3-T9); see
       * {@link QueryOptions.pageRankWeight}. Default: absent (= 0, opt-in) —
       * omitting it keeps ranking byte-identical to the lexical baseline.
       */
      pageRankWeight?: number
    } = {},
  ): Promise<{
    results: QueryIndexResult[]
    ready: boolean
    totalIndexed: number
    indexAge: number
    status: IndexStatus
    snapshot?: IndexSnapshotIdentity
  }> {
    // Detached-instance gate (reliability finding
    // detached-index-manager-still-runs-own-build-loop): delegate the blended
    // query to the registered singleton so lexical results and semantic
    // vectors come from one index generation.
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) {
      // Drain the holder's queued mutation state before delegating (reliability
      // finding detached-query-forward-skips-pending-drain).
      this.forwardPendingMutationsTo(registered)
      return registered.queryBlended(query, options)
    }
    const lexical = this.query(query, options)
    if (!lexical.ready || !this.index || !this.isSemanticReady()) {
      return lexical
    }
    // Semantic blending only applies to free-text search, not graph traversal.
    if (
      options.mode &&
      options.mode !== 'search' &&
      options.mode !== 'explain'
    ) {
      return lexical
    }

    // Pin the snapshot for the whole blend: searchSemantic awaits the query
    // embedding, and a concurrent refresh (_build) can replace this.index
    // during that await. Working against the captured snapshot keeps file
    // metadata for semantic-only hits and the returned totalIndexed/indexAge/
    // snapshot identity consistent with the lexical results (reliability
    // finding queryblended-mixed-snapshot-metadata).
    const snapshot = this.index
    // Pin the vector set together with the snapshot: _buildVectors
    // repopulates this.fileVectors inside the same _build that swaps
    // this.index, so the semantic search must run against the vectors that
    // belong to THIS snapshot — a hit computed against newer vectors can
    // reference a path the pinned snapshot never had (reliability finding
    // queryblended-pins-index-not-vectors).
    const pinnedVectors = this.fileVectors
    const epoch = this.mutationEpoch

    const limit = options.limit ?? 20
    const semantic = await this.searchSemantic(
      query,
      limit,
      options.fileTypes,
      options.pathPrefixes,
      { snapshot, vectors: pinnedVectors },
    )
    if (epoch !== this.mutationEpoch) return this.query(query, options)
    if (semantic.length === 0) return lexical

    const lexByPath = new Map(lexical.results.map((r) => [r.path, r]))
    const currentMasked = this.maskedPaths()
    const blended = blendSemanticScores(
      lexical.results.map((r) => ({ path: r.path, score: r.score })),
      semantic,
      this.config.weights?.semanticBlend,
      currentMasked,
    ).slice(0, limit)

    const results: QueryIndexResult[] = blended.map(({ path, score }) => {
      const existing = lexByPath.get(path)
      if (existing) return { ...existing, score }
      // Semantic-only hit: surface it with file metadata from the pinned
      // snapshot — never from a concurrently refreshed index.
      const file = snapshot.files[path]
      return {
        path,
        score,
        matchedOn: ['semantic'],
        indexedHash: file?.hash,
        symbols: file?.symbols.slice(0, 10),
        headings: file?.headings.slice(0, 5),
      }
    })

    return { ...lexical, results }
  }

  private async _build(
    mutationDelta?: IndexMutationDelta,
    coldStart = false,
  ): Promise<void> {
    if (this.config.enabled === false) return
    this.lastBuildAttempt = Date.now()
    const cacheDir = this.config.cacheDir ?? '.codebuff-index'
    let stage: IndexBuildError['stage'] = 'load'
    try {
      await this.persistencePromise
      await this.journalPromise
      const existing = await loadIndex(this.projectRoot, cacheDir, {
        onDiscovery: (discovery) => {
          if (coldStart) {
            this.index = {
              ...discovery,
              freshness: 'unverified',
              unverifiedPaths: undefined,
            }
            this.snapshotCache = undefined
            this.finishDiscovery?.()
          }
        },
      })
      if (coldStart && existing) {
        this.index = {
          ...existing,
          freshness: 'unverified',
          unverifiedPaths: undefined,
        }
        this.snapshotCache = undefined
        this.finishDiscovery?.()
      }
      const expectedBuiltAt = existing?.builtAt ?? null
      const expectedSnapshotId = existing
        ? computeIndexSnapshotId(existing)
        : null
      const expectedPublicationToken = existing
        ? getIndexPublicationToken(existing)
        : null
      const journal = await loadIndexMutationJournal(
        this.projectRoot,
        existing?.indexedJournalCursor ?? 0,
        cacheDir,
      )
      for (const entry of journal)
        mutationDelta = mergeMutationDeltas(mutationDelta, entry.delta)
      this.inFlightMutationDelta = mutationDelta
      const journalCursor =
        journal[journal.length - 1]?.sequence ??
        existing?.indexedJournalCursor ??
        0
      if (coldStart || this.journalFailed || mutationDelta?.coverageGap) {
        mutationDelta = {
          ...mutationDelta,
          complete: false,
          verifyContent: true,
        }
      } else if (!mutationDelta) {
        // Age-based safety reconciliation attests content, including offline
        // touch-less changes that a timestamp-only sweep cannot detect.
        mutationDelta = { complete: false, verifyContent: true }
      } else if (existing && isIndexStale(existing, undefined, this.watchCoverage)) {
        // The declared reconciliation deadline is independent of builtAt:
        // continuous precise refreshes keep advancing builtAt, so a due sweep
        // is promoted here and keeps the delta's paths and revision.
        mutationDelta = {
          ...mutationDelta,
          complete: false,
          verifyContent: true,
        }
      }
      const buildEpoch = this.mutationEpoch
      let index: MetadataIndex
      stage = 'walk'
      if (existing) {
        index = await updateMetadataIndex(
          existing,
          this.projectRoot,
          this.config,
          mutationDelta,
        )
      } else {
        index = await buildMetadataIndex(this.projectRoot, this.config)
      }
      // P8.1: a degraded refresh did not incorporate the delta, so its
      // revision must not be stamped onto the preserved prior snapshot.
      // Never regress either: updateMetadataIndex early-returns stale
      // complete deltas without applying them (and otherwise preserves the
      // already-incorporated revision), so only stamp the delta revision
      // when it does not move the persisted workspaceRevision backwards.
      if (
        mutationDelta?.revision !== undefined &&
        !index.parserDegraded &&
        (index.workspaceRevision === undefined ||
          compareRevisions(mutationDelta.revision, index.workspaceRevision) >=
            0)
      ) {
        index.workspaceRevision = mutationDelta.revision
      }
      if (!index.parserDegraded && !index.unverifiedPaths?.length) {
        index.indexedJournalCursor = journalCursor
        if (mutationDelta?.verifyContent && this.mutationEpoch === buildEpoch)
          this.journalFailed = false
      }
      if (
        this.journalFailed ||
        this.mutationEpoch !== buildEpoch ||
        this.pendingMutationDelta ||
        this.forceRefresh
      ) {
        index.freshness =
          this.pendingMutationDelta?.complete === true &&
          !this.pendingMutationDelta.coverageGap &&
          !this.journalFailed
            ? 'dirty'
            : 'unverified'
        index.unverifiedPaths = [
          ...(this.pendingMutationDelta?.changedPaths ?? []),
          ...(this.pendingMutationDelta?.deletedPaths ?? []),
        ]
      }
      stage = 'persist'
      let verifiedWrite = false
      const persisted = await saveIndex(index, this.projectRoot, cacheDir, {
        expectedBuiltAt,
        expectedSnapshotId,
        expectedPublicationToken,
        onVerifiedWrite: (verified) => {
          verifiedWrite = verified
        },
      })
      if (!persisted) {
        this.forceRefresh = true
        if (mutationDelta) {
          this.pendingMutationDelta = mergeMutationDeltas(
            this.pendingMutationDelta,
            mutationDelta,
          )
        }
      }
      if (
        index.parserDegraded &&
        mutationDelta &&
        !this.degradedDeltaRequeued
      ) {
        // P8.1: the tree-sitter parse degraded and the delta was dropped.
        // Re-queue it once so the next refresh re-applies it; the raw flag
        // bound prevents infinite retries when parsing stays degraded.
        this.degradedDeltaRequeued = true
        this.forceRefresh = true
        this.pendingMutationDelta = mergeMutationDeltas(
          this.pendingMutationDelta,
          mutationDelta,
        )
        console.debug(
          '[indexer] parser degraded; mutation delta re-queued for the next refresh.',
        )
      } else if (persisted && !index.parserDegraded) {
        this.degradedDeltaRequeued = false
      }
      if (persisted && verifiedWrite) {
        // The store read back the exact bytes under its write lock. The
        // locally-built snapshot is already available, so avoid parsing and
        // validating the same document again on the event loop.
        this.index = index
      } else if (persisted) {
        // Fail-closed verification: only trust disk when it still holds the
        // snapshot we just built. Verified by comparing snapshot content
        // directly rather than by re-deriving a content digest, so the check
        // cannot be silently disabled if this module's identity hash and
        // index-store's ever drift apart. A mismatch falls back to the
        // in-memory index so a concurrent writer can't swap content under us.
        let verified: MetadataIndex | null = null
        try {
          verified = await loadIndex(this.projectRoot, cacheDir)
        } catch {
          verified = null
        }
        if (verified && !isSameIndexSnapshot(verified, index)) {
          verified = null
        }
        if (!verified) {
          console.warn(
            '[indexer] persisted index failed snapshot verification; serving the in-memory index.',
          )
        }
        this.index = verified ?? index
      } else {
        // Our save lost the CAS race: preserve concurrent-newest-wins by
        // serving the newest on-disk index (unverified). The read is guarded
        // so a failed read can't discard the index we just built.
        let onDisk: MetadataIndex | null = null
        try {
          onDisk = await loadIndex(this.projectRoot, cacheDir)
        } catch {
          onDisk = null
        }
        this.index = onDisk ?? index
      }
      this.snapshotCache = undefined
      this.lastBuildError = undefined
      this.transientRetryCount = 0
      this.nextRetryAt = 0
      if (!this.pendingMutationDelta && !this.forceRefresh) {
        this.oldestDirtySince = undefined
      }
      // Publish metadata and vectors as one coherent generation: vectors that
      // belong to a replaced/deleted source are dropped before anything can
      // serve them against the new snapshot, whether the replacement embedding
      // batch is still in flight, held, or fails.
      this.retainVectorsFor(this.index)
      this.inFlightMutationDelta = undefined
      await this._buildVectors(this.index, cacheDir)
    } catch (err) {
      // Index build failures are never fatal
      console.debug('[indexer] build failed:', err)
      this.lastBuildError = createBuildError(
        stage,
        err,
        getIndexDir(this.projectRoot, cacheDir),
        this.transientRetryCount,
      )
      if (
        coldStart &&
        (this.lastBuildError.code === 'ownership-mismatch' ||
          this.lastBuildError.code === 'corrupt')
      ) {
        this.index = null
        this.snapshotCache = undefined
      }
      if (this.lastBuildError.code === 'transient') {
        this.transientRetryCount += 1
        this.nextRetryAt = this.lastBuildError.nextRetryAt ?? 0
      } else {
        this.nextRetryAt = 0
      }
      if (mutationDelta) {
        this.pendingMutationDelta = mergeMutationDeltas(
          this.pendingMutationDelta,
          mutationDelta,
        )
      }
    }
  }

  private getSnapshotIdentity(index: MetadataIndex): IndexSnapshotIdentity {
    if (this.snapshotCache?.index === index) return this.snapshotCache.identity
    // Content-addressed: builtAt is metadata only (kept on the identity
    // object) and excluded from the snapshotId hash input so identical
    // content yields identical snapshotIds across rebuilds. Delegates to the
    // single canonical implementation in index-store so the published
    // identity can never drift from the verification digest.
    const identity: IndexSnapshotIdentity = {
      schemaVersion: 1,
      snapshotId: computeIndexSnapshotId(index),
      retrievalGenerationId: computeRetrievalGenerationId(index),
      indexVersion: index.version,
      builtAt: index.builtAt,
      ...(index.workspaceRevision !== undefined
        ? { workspaceRevision: index.workspaceRevision }
        : {}),
      freshness: this.watchCoverage?.complete === false && index.freshness === 'verified'
        ? 'unverified'
        : index.freshness,
      generationId: index.generationId,
      repositoryId: index.repositoryId,
      worktreeId: index.worktreeId,
      indexedJournalCursor: index.indexedJournalCursor,
    }
    this.snapshotCache = { index, identity }
    return identity
  }

  /**
   * Keep only vectors whose path still exists in `index` and whose embedding
   * input hash exactly matches that file's current embedding input. Anything
   * else (deleted, renamed or edited sources) would be ranked by old text while
   * carrying the new snapshot's metadata. Missing vectors are disclosed
   * through the skipped-file count and lexical retrieval covers them.
   */
  private retainVectorsFor(index: MetadataIndex): void {
    if (!this.config.semantic?.enabled || !this.embed) return
    const kept = this.fileVectors.filter((entry) => {
      const file = index.files[entry.path]
      return file !== undefined && fileEmbeddingHash(file) === entry.embeddingHash
    })
    if (kept.length !== this.fileVectors.length) this.fileVectors = kept
    this.semanticSkippedCount = Math.max(
      0,
      Object.keys(index.files).length - kept.length,
    )
  }

  /**
   * Embed all indexed files when semantic indexing is enabled and an embedder
   * is wired. Non-fatal: a failure here leaves lexical search fully functional.
   */
  private async _buildVectors(
    index: MetadataIndex,
    cacheDir: string,
  ): Promise<void> {
    if (!this.config.semantic?.enabled || !this.embed) return
    const diagnostics: BuildFileVectorsDiagnostics = {
      skippedPaths: [],
      skippedCount: 0,
    }
    try {
      const fingerprint = getSemanticConfigFingerprint(
        this.config.semantic,
        this.embed,
      )
      const persisted = await loadSemanticVectors(
        this.projectRoot,
        fingerprint,
        cacheDir,
      )
      let checkpointCount = 0
      this.fileVectors = await buildFileVectors(
        Object.values(index.files),
        this.embed,
        this.embed.maxBatchSize ?? 64,
        [...this.fileVectors, ...persisted],
        diagnostics,
        async (vectors) => {
          // Preserve the first batch, then amortize writes over 64 new vectors.
          // A slow or interrupted local build can resume from durable progress.
          if (checkpointCount > 0 && vectors.length - checkpointCount < 64)
            return
          await saveSemanticVectors(
            this.projectRoot,
            fingerprint,
            [...vectors],
            cacheDir,
          )
          checkpointCount = vectors.length
        },
      )
      this.semanticSkippedCount = diagnostics.skippedCount
      await saveSemanticVectors(
        this.projectRoot,
        fingerprint,
        this.fileVectors,
        cacheDir,
      )
    } catch (err) {
      console.debug('[indexer] semantic vector build failed:', err)
      // One transient embedder failure must not wipe the whole semantic tier
      // (reliability finding semantic-tier-wiped-by-transient-embedder-failure):
      // keep the vectors this instance already holds, or recover the persisted
      // cache for the current fingerprint when we hold none. The tier is
      // cleared only by the fingerprint-change rewire in getInstance.
      if (this.fileVectors.length === 0) {
        try {
          const persisted = await loadSemanticVectors(
            this.projectRoot,
            getSemanticConfigFingerprint(this.config.semantic, this.embed),
            cacheDir,
          )
          const vectorByHash = new Map(
            persisted.map((entry) => [entry.embeddingHash, entry.vector]),
          )
          const recovered: FileVector[] = []
          for (const file of Object.values(index.files)) {
            const embeddingHash = fileEmbeddingHash(file)
            const vector = vectorByHash.get(embeddingHash)
            if (vector) {
              recovered.push({ path: file.path, embeddingHash, vector })
            }
          }
          if (recovered.length > 0) this.fileVectors = recovered
        } catch {
          // Persisted cache unavailable too: stay lexical-only this round.
        }
      }
      this.lastBuildError = createBuildError(
        'semantic',
        err,
        getIndexDir(this.projectRoot, cacheDir),
      )
      this.semanticSkippedCount = Math.max(
        0,
        Object.keys(index.files).length - this.fileVectors.length,
      )
    }
  }

  /** True when semantic search can run (enabled, embedder wired, vectors built). */
  isSemanticReady(): boolean {
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) return registered.isSemanticReady()
    return Boolean(
      this.config.semantic?.enabled &&
      this.embed &&
      this.fileVectors.length > 0,
    )
  }

  /**
   * P3-T4 production wiring: read accessor for the manager's current index
   * snapshot, for callers that run an out-of-band enrichment pass (e.g. the
   * `/index scip` CLI path) against a captured snapshot and then adopt the
   * merged result via {@link adoptMergedIndex}. Returns null until a build
   * has produced an index.
   */
  getSnapshot(): MetadataIndex | null {
    // Detached-instance gate: serve the registered singleton's snapshot,
    // mirroring every other query/readiness seam.
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) return registered.getSnapshot()
    return this.index
  }

  private maskedPaths(): Set<string> {
    return new Set([
      ...(this.pendingMutationDelta?.changedPaths ?? []),
      ...(this.pendingMutationDelta?.deletedPaths ?? []),
      ...(this.inFlightMutationDelta?.changedPaths ?? []),
      ...(this.inFlightMutationDelta?.deletedPaths ?? []),
      ...(this.index?.unverifiedPaths ?? []),
    ])
  }

  /**
   * Bounded focus file lookup without hydrating or enumerating the entire
   * snapshot files map in callers.
   */
  lookupFiles(paths: readonly string[]): Record<string, IndexedFile> {
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) {
      this.forwardPendingMutationsTo(registered)
      return registered.lookupFiles(paths)
    }
    const out: Record<string, IndexedFile> = {}
    if (!this.index) return out
    const masked = this.maskedPaths()
    for (const p of paths) {
      if (masked.has(p) || !Object.hasOwn(this.index.files, p)) continue
      const entry = this.index.files[p]
      if (entry) out[p] = entry
    }
    return out
  }

  /** Record host watcher coverage and explicit uncovered directory gaps. */
  setWatchCoverage(coverage: WatchCoverage | undefined): void {
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) {
      registered.setWatchCoverage(coverage)
      return
    }
    this.snapshotCache = undefined
    this.watchCoverage = coverage
  }

  getWatchCoverage(): WatchCoverage | undefined {
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) return registered.getWatchCoverage()
    return this.watchCoverage
  }

  /**
   * P3-T4 production wiring: adopt an externally merged snapshot (e.g. the
   * merged result of `runScipIngest`) into the live manager — but only when
   * the manager's CURRENT snapshot is still the one the caller captured,
   * keyed by the existing content-addressed snapshotId machinery (the same
   * {@link getSnapshotIdentity} helper the query seams and `_build`'s
   * verification use). A concurrent rebuild between snapshot capture and
   * adopt changes the current snapshotId, so the merge is refused (returns
   * false) and the caller must rerun its scan against the fresh snapshot
   * instead of silently grafting stale precise edges onto a rebuilt index.
   *
   * Persistence: rides the same async `saveIndex` CAS flow `_build` uses,
   * pinned to the exact persisted bytes so a concurrent writer wins
   * gracefully instead of being clobbered by the merged snapshot. When the
   * save wins, the persisted snapshot is verified fail-closed (mirroring
   * `_build`) and merged precise edges survive across sessions. If the
   * merged edges stay in memory only until the next successful adopt (the
   * lost-CAS branch serves the concurrent on-disk snapshot, discarding the
   * adopter's merged edges); any persistence error degrades to the
   * in-memory-only adoption. Persistence is an upgrade, not a correctness
   * gate: the boolean result still only reports adopt (true) vs.
   * stale-snapshot refusal (false) and never reflects persistence success.
   */
  async adoptMergedIndex(
    merged: MetadataIndex,
    expectedSnapshotId: string,
  ): Promise<boolean> {
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) {
      return registered.adoptMergedIndex(merged, expectedSnapshotId)
    }
    const current = this.index
    if (!current) return false
    const currentIdentity = this.getSnapshotIdentity(current)
    const currentSnapshotId = currentIdentity.snapshotId
    // Generation fence: a caller may present the retrieval generation id
    // (content + graph layers) it captured. The content-only id is honored
    // only while no graph-only publication has landed over that content, so a
    // stale graph merge can never overwrite a newer graph/enrichment.
    const generationMatches =
      expectedSnapshotId === currentIdentity.retrievalGenerationId
    const contentMatches =
      expectedSnapshotId === currentSnapshotId &&
      !this.graphPublishedOver.has(currentSnapshotId)
    if (!generationMatches && !contentMatches) {
      return false
    }
    try {
      const cacheDir = this.config.cacheDir ?? '.codebuff-index'
      const persisted = await saveIndex(merged, this.projectRoot, cacheDir, {
        expectedBuiltAt: current.builtAt,
        expectedSnapshotId: currentSnapshotId,
        expectedPublicationToken: getIndexPublicationToken(current),
      })
      if (persisted) {
        // Fail-closed verification: only trust disk when it still holds the
        // snapshot we just saved. Verified by comparing snapshot content
        // directly rather than by re-deriving a content digest, so the check
        // cannot be silently disabled if this module's identity hash and
        // index-store's ever drift apart. A mismatch falls back to the
        // in-memory merged index so a concurrent writer can't swap content
        // under us.
        let verified: MetadataIndex | null = null
        try {
          verified = await loadIndex(this.projectRoot, cacheDir)
        } catch {
          verified = null
        }
        if (verified && !isSameIndexSnapshot(verified, merged)) {
          verified = null
        }
        if (!verified) {
          console.warn(
            '[indexer] persisted index failed snapshot verification; serving the in-memory index.',
          )
        }
        this.index = verified ?? merged
      } else {
        // Our save lost the CAS race: preserve concurrent-newest-wins by
        // serving the newest on-disk index (unverified). The read is guarded
        // so a failed read can't discard the merge entirely; the merged
        // precise edges then stay in memory only for this session.
        let onDisk: MetadataIndex | null = null
        try {
          onDisk = await loadIndex(this.projectRoot, cacheDir)
        } catch {
          onDisk = null
        }
        this.index = onDisk ?? current
        console.debug(
          '[indexer] merged snapshot adoption refused after losing the publication CAS; serving the winning snapshot.',
        )
        this.snapshotCache = undefined
        return false
      }
    } catch (err) {
      // Persistence is an upgrade, not a correctness gate: any error here
      // degrades to the previous in-memory-only adoption.
      console.debug('[indexer] merged snapshot persistence failed:', err)
      this.index = merged
    }
    // Mirror _build's snapshot swap: assign, then drop the identity cache so
    // the adopted snapshot's identity is derived fresh on next use.
    this.snapshotCache = undefined
    this.graphPublishedOver.add(currentSnapshotId)
    return true
  }

  /**
   * Opt-in SCIP ingestion (P3-T4): parse an already-produced SCIP JSON
   * document and merge its precise cross-reference edges into the manager's
   * current index snapshot. The merge is in-memory only — a subsequent
   * refresh rebuild replaces the snapshot from disk, so callers that want the
   * merge to survive should pair this with their own persistence story.
   * Automatic refresh-time scip-* running is deliberately deferred (cost
   * control); see `scip-runner.ts` for the explicit opt-in runner.
   *
   * Fails closed: a malformed dump throws the typed `ScipIngestError` from
   * scip-ingest; an index that is not built yet throws `Error`.
   *
   * @returns the number of precise edges added by the merge.
   */
  ingestScipDump(dumpJson: unknown): number {
    // Detached-instance gate: mirror adoptMergedIndex's seam contract — a
    // holder evicted from the registry (MAX_INSTANCE_ROOTS) must merge
    // SCIP edges into the snapshot the registered singleton actually
    // serves, not its own (possibly still-null) private copy that the
    // singleton would discard on the next rebuild (reliability finding
    // scip-ingest-missing-detached-gate).
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) {
      return registered.ingestScipDump(dumpJson)
    }
    if (!this.index) {
      throw new Error(
        'ingestScipDump requires a built index; call waitUntilReady() first.',
      )
    }
    const scip = parseScipJson(dumpJson)
    // Count exactly what the merge adds (the documented contract): each
    // deduped precise edge that lands in the merged snapshot — including one
    // that supersedes a heuristic duplicate of the same (from, to, type)
    // tuple. A raw graph-edge length delta would net to 0 here (and go
    // negative when one precise edge supersedes several heuristic
    // duplicates), because the merge replaces heuristic edges instead of
    // appending alongside them.
    const preciseEdges = scipPreciseEdges(scip)
    const merged = mergeScipEdgesIntoIndex(this.index, preciseEdges)
    this.index = merged.index
    this.snapshotCache = undefined
    if (merged.edgesMerged > 0) {
      this.graphPublishedOver.add(computeIndexSnapshotId(merged.index))
      const liveMerged = merged.index
      const sourceId = computeIndexSnapshotId(liveMerged)
      this.persistencePromise = this.persistencePromise
        .then(async () => {
          const cacheDir = this.config.cacheDir ?? '.codebuff-index'
          const current = await loadIndex(this.projectRoot, cacheDir)
          if (!current || computeIndexSnapshotId(current) !== sourceId) {
            this.forceRefresh = true
            return
          }
          const durableMerge = mergeScipEdgesIntoIndex(
            current,
            preciseEdges,
          ).index
          const saved = await saveIndex(
            durableMerge,
            this.projectRoot,
            cacheDir,
            {
              expectedPublicationToken: getIndexPublicationToken(current),
              expectedSnapshotId: sourceId,
              expectedBuiltAt: current.builtAt,
            },
          )
          if (saved && this.index === liveMerged) {
            this.index = durableMerge
            this.snapshotCache = undefined
          }
        })
        .catch((error) => {
          console.debug('[indexer] precise graph persistence failed:', error)
        })
    }
    return merged.edgesMerged
  }

  getStatus(): IndexStatus {
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) return registered.getStatus()
    // READ-ONLY status peek: no build-loop side effects here. The 2s UI chip
    // poll (peekIndexStatus in cli/src/utils/index-status.ts) calls this
    // method synchronously; scheduling ensureBuilt() from a poll tick made
    // UI reads mutate build-loop state (sticky forceRefresh + the 30s retry
    // window can pin 'idx stale'/'idx refreshing' with zero CPU activity).
    // Refresh scheduling belongs to awaiter/query paths that already call
    // scheduleRefreshIfNeeded() explicitly (waitUntilReady, query,
    // queryBlended).
    const indexAge = this.index ? Date.now() - this.index.builtAt : 0
    const refreshing = Boolean(this.buildPromise || this.staleRefreshPending)
    const stale = Boolean(
      this.index &&
      (this.forceRefresh ||
        refreshing ||
        this.lastBuildError ||
        this.index.freshness === 'unverified' ||
        this.index.freshness === 'dirty' ||
        isIndexStale(this.index, undefined, this.watchCoverage)),
    )
    const diagnostics = this.index?.parseDiagnostics ?? []
    // Whole-index 'degraded' should reflect a genuine build-level failure or a
    // non-negligible number of per-file parse failures — NOT budget-driven
    // coverage truncation (the expected outcome for a large healthy repo,
    // already surfaced via coverageNotice) and NOT a handful of diagnostics
    // out of thousands of files. Small repos degrade on a single failure;
    // large repos tolerate a bounded handful. coverage.parser.truncated is
    // intentionally excluded from this trigger: budget truncation is a notice,
    // and failure-driven skips are already counted through `diagnostics`.
    const corpusSize =
      this.index?.fileCount || Object.keys(this.index?.files ?? {}).length
    const parseFailureFloor = Math.min(
      10,
      Math.max(1, Math.ceil(corpusSize * 0.05)),
    )
    const indexDegraded =
      Boolean(this.lastBuildError) || diagnostics.length >= parseFailureFloor
    const state: IndexStatus['state'] =
      this.config.enabled === false
        ? 'disabled'
        : !this.index
          ? refreshing
            ? 'building'
            : this.lastBuildError
              ? 'failed'
              : 'empty'
          : indexDegraded
            ? 'degraded'
            : stale
              ? 'stale'
              : 'ready'
    const semantic: IndexStatus['semantic'] = !this.config.semantic?.enabled
      ? 'disabled'
      : this.isSemanticReady()
        ? 'ready'
        : this.embed
          ? refreshing
            ? 'building'
            : 'failed'
          : 'unavailable'
    const rawCoverage = this.index?.coverage
    const coverage =
      rawCoverage || this.watchCoverage
        ? {
            truncated:
              (rawCoverage?.truncated ?? false) ||
              Boolean(this.watchCoverage && !this.watchCoverage.complete),
            maxFiles: rawCoverage?.maxFiles ?? this.config.maxFiles ?? 20_000,
            skippedFiles: rawCoverage?.skippedFiles ?? 0,
            skippedPrefixes: rawCoverage?.skippedPrefixes ?? [],
            ...(rawCoverage?.parser ? { parser: rawCoverage.parser } : {}),
            ...(this.watchCoverage ? { watch: this.watchCoverage } : {}),
          }
        : undefined
    const watchGapNotice =
      this.watchCoverage &&
      !this.watchCoverage.complete &&
      this.watchCoverage.uncoveredRoots.length > 0
        ? ` Watch coverage has ${this.watchCoverage.uncoveredRoots.length} uncovered root(s): ${this.watchCoverage.uncoveredRoots.slice(0, 5).join(', ')}.`
        : ''
    const coverageNotice = rawCoverage?.truncated
      ? ` Index coverage is partial: walker skipped ${rawCoverage.skippedFiles} file(s) under ${rawCoverage.skippedPrefixes.join(', ') || 'no walker prefixes'}; parser skipped ${rawCoverage.parser?.skippedFiles ?? 0} file(s) under ${rawCoverage.parser?.skippedPrefixes.join(', ') || 'no parser prefixes'}.`
      : ''
    const errorNotice = this.lastBuildError
      ? ` Last ${this.lastBuildError.stage} error: ${this.lastBuildError.message}`
      : ''
    const semanticSkippedNotice = this.semanticSkippedCount
      ? ` Semantic recall is partial: ${this.semanticSkippedCount} file(s) have no embedding vector.`
      : ''
    const waitTimeoutNotice = this.waitTimedOut
      ? ' Timed out waiting for index build.'
      : ''
    const statusMessage = this.index?.freshness === 'unverified'
      ? 'Serving a previously valid discovery snapshot; source freshness is unverified.'
      : state === 'ready'
        ? 'Index ready.'
        : state === 'stale'
          ? refreshing
            ? 'Serving a stale snapshot while refreshing.'
            : 'Index refresh pending; serving a stale snapshot.'
          : state === 'degraded'
            ? 'Index ready with partial coverage or diagnostics.'
            : state === 'failed'
              ? 'Index build failed.'
              : state === 'building'
                ? 'Index is building.'
                : state === 'disabled'
                  ? 'Indexing is disabled.'
                  : 'Index is empty or unavailable.'
    const availability: IndexAvailability =
      this.config.enabled === false
        ? 'disabled'
        : this.index
          ? 'available'
          : refreshing
            ? 'building'
            : 'unavailable'
    const pendingCount =
      (this.pendingMutationDelta?.changedPaths?.length ?? 0) +
      (this.pendingMutationDelta?.deletedPaths?.length ?? 0) +
      (this.inFlightMutationDelta?.changedPaths?.length ?? 0) +
      (this.inFlightMutationDelta?.deletedPaths?.length ?? 0)
    const activity: IndexActivity = refreshing
      ? 'reconciling'
      : pendingCount > 0 || this.forceRefresh
        ? 'pending'
        : 'idle'
    const oldestDirtyAgeMs =
      this.oldestDirtySince !== undefined
        ? Math.max(0, Date.now() - this.oldestDirtySince)
        : undefined
    const lastReconciledAt = this.index
      ? getIndexReconciledAt(this.index)
      : undefined
    const suggestedAction =
      this.lastBuildError?.code === 'recovery-required'
        ? 'Run /index recover to inspect and quarantine the abandoned lock.'
        : this.lastBuildError?.code === 'corrupt'
          ? 'Run /index rebuild to reconstruct the index from source.'
          : this.lastBuildError?.parked
            ? 'Transient retries exhausted; run /index rebuild to retry.'
            : undefined
    return {
      state,
      availability,
      activity,
      ready: Boolean(this.index),
      stale,
      refreshing,
      freshness: this.watchCoverage?.complete === false && this.index?.freshness === 'verified'
        ? 'unverified'
        : this.index?.freshness,
      unverifiedPaths: this.index?.unverifiedPaths,
      pendingCount,
      ...(oldestDirtyAgeMs !== undefined ? { oldestDirtyAgeMs } : {}),
      ...(lastReconciledAt !== undefined ? { lastReconciledAt } : {}),
      ...(suggestedAction ? { suggestedAction } : {}),
      semantic,
      totalIndexed: this.index?.fileCount ?? 0,
      indexAge,
      diagnostics,
      coverage,
      lastBuildError: this.lastBuildError,
      ...(this.semanticSkippedCount > 0
        ? { semanticSkippedFiles: this.semanticSkippedCount }
        : {}),
      message: `${statusMessage}${coverageNotice}${watchGapNotice}${errorNotice}${semanticSkippedNotice}${waitTimeoutNotice}`,
    }
  }

  /**
   * Rank indexed files by semantic similarity to the query. Returns [] when
   * semantic indexing is unavailable, so callers can fall back to lexical-only.
   */
  async searchSemantic(
    query: string,
    limit = 20,
    fileTypes?: string[],
    pathPrefixes?: string[],
    pinned?: { snapshot: MetadataIndex; vectors: FileVector[] },
  ): Promise<SemanticHit[]> {
    const registered = IndexManager.instances.get(this.instanceKey)
    if (registered && registered !== this) {
      this.forwardPendingMutationsTo(registered)
      return registered.searchSemantic(
        query,
        limit,
        fileTypes,
        pathPrefixes,
        pinned,
      )
    }
    if (!this.isSemanticReady() || !this.embed) return []
    // A pinned {snapshot, vectors} pair captured together keeps the
    // fileTypes filter and the vector set in the same index generation —
    // filtering live this.index against live this.fileVectors lets a
    // concurrent refresh mix generations (reliability finding
    // query-vs-build-vectors-filetype-inconsistency).
    const vectors = pinned ? pinned.vectors : this.fileVectors
    const metadataIndex = pinned ? pinned.snapshot : this.index
    try {
      const masked = this.maskedPaths()
      const epoch = this.mutationEpoch
      const allowedVectors = vectors.filter((entry) => {
        if (masked.has(entry.path)) return false
        if (
          fileTypes?.length &&
          !matchesFileTypes(metadataIndex?.files[entry.path]?.ext, fileTypes)
        ) {
          return false
        }
        if (!pathPrefixes?.length) return true
        return pathPrefixes.some((rawPrefix) => {
          const prefix = rawPrefix
            .replace(/\\/g, '/')
            .replace(/^\.\//, '')
            .replace(/^\/+|\/+$/g, '')
          return entry.path === prefix || entry.path.startsWith(`${prefix}/`)
        })
      })
      const hits = await semanticSearch(
        query,
        allowedVectors,
        this.embed,
        limit,
        masked,
      )
      return epoch === this.mutationEpoch
        ? hits.filter((hit) => !this.maskedPaths().has(hit.path))
        : []
    } catch (err) {
      console.debug('[indexer] semantic search failed:', err)
      return []
    }
  }

  private scheduleRefreshIfNeeded(): void {
    if (
      !this.index ||
      this.lastBuildError?.retryable === false ||
      (this.nextRetryAt > 0 && Date.now() < this.nextRetryAt) ||
      (!isIndexStale(this.index, undefined, this.watchCoverage) &&
        !this.lastBuildError?.retryable &&
        this.index.freshness !== 'unverified' &&
        this.index.freshness !== 'dirty') ||
      this.buildPromise ||
      this.forceRefresh ||
      (!this.lastBuildError && Date.now() - this.lastBuildAttempt < this.MIN_RETRY_INTERVAL_MS)
    ) {
      return
    }
    this.forceRefresh = true
    this.ensureBuilt()
  }

  private appendJournal(delta: IndexMutationDelta): void {
    if (this.config.enabled === false) return
    this.journalPromise = this.journalPromise
      .then(() =>
        recordIndexMutation(
          this.projectRoot,
          delta,
          this.config.cacheDir ?? '.codebuff-index',
        ),
      )
      .catch((error) => {
        this.journalFailed = true
        console.debug('[indexer] mutation journal persistence failed:', error)
      })
  }
}

/**
 * Merge the project-level lexical weights from `indexing.weights.lexical` into a
 * query options object. Per-query `lexicalWeights` (if provided by the caller)
 * take precedence over the config defaults — the caller's explicit override
 * wins. Returns the options object with `lexicalWeights` populated when the
 * config defines any lexical weights and the caller did not supply its own.
 */
function withConfigLexicalWeights(
  options: QueryOptions,
  config: IndexingConfig,
): QueryOptions {
  const configLexical = config.weights?.lexical
  if (!configLexical) return options
  // Caller-supplied per-query weights take precedence over config defaults.
  if (options.lexicalWeights) return options
  return { ...options, lexicalWeights: configLexical }
}

/**
 * Compares two index snapshots by the content that defines a snapshot: schema
 * version, project root, workspace revision (matching the store's
 * `undefined -> 'unknown'` normalization), and every file's content hash.
 * Backs the fail-closed verification in `_build` without depending on two
 * independently implemented content-addressed digests agreeing.
 */
function isSameIndexSnapshot(a: MetadataIndex, b: MetadataIndex): boolean {
  if (
    a.version !== b.version ||
    a.projectRoot !== b.projectRoot ||
    (a.workspaceRevision ?? 'unknown') !== (b.workspaceRevision ?? 'unknown')
  ) {
    return false
  }
  const aPaths = Object.keys(a.files)
  if (aPaths.length !== Object.keys(b.files).length) return false
  return aPaths.every(
    (filePath) => a.files[filePath]?.hash === b.files[filePath]?.hash,
  )
}

function mergeMutationDeltas(
  current: IndexMutationDelta | undefined,
  next: IndexMutationDelta,
): IndexMutationDelta {
  // P8.3: select the max revision with numeric-aware comparison; plain string
  // territory ("10" < "9") would let an older-dated delta win the merge.
  // Mixed-type numeric tie (e.g. `9` vs `'9'`, `'09'` vs `9`): compareRevisions
  // returns 0 and the incoming revision wins verbatim — an arbitrary but
  // harmless tiebreak, because every consumer (the staleness check in
  // updateMetadataIndex) compares through the same numeric-aware key, so the
  // stored revision's string/number type never re-enters a raw comparison.
  const revision =
    current?.revision !== undefined &&
    next.revision !== undefined &&
    compareRevisions(current.revision, next.revision) > 0
      ? current.revision
      : (next.revision ?? current?.revision)
  const changedPaths = new Set([
    ...(current?.changedPaths ?? []),
    ...(next.changedPaths ?? []),
  ])
  const deletedPaths = new Set([
    ...(current?.deletedPaths ?? []),
    ...(next.deletedPaths ?? []),
  ])
  for (const changedPath of next.changedPaths ?? []) deletedPaths.delete(changedPath)
  for (const deletedPath of next.deletedPaths ?? []) deletedPaths.add(deletedPath)
  for (const deletedPath of deletedPaths) changedPaths.delete(deletedPath)
  return {
    changedPaths: Array.from(changedPaths),
    deletedPaths: Array.from(deletedPaths),
    complete: current
      ? current.complete === true && next.complete === true
      : next.complete,
    revision,
    verifyContent:
      current?.verifyContent === true || next.verifyContent === true,
    coverageGap: current?.coverageGap === true || next.coverageGap === true,
  }
}

const TRANSIENT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const

function classifyBuildErrorCode(
  error: unknown,
  message: string,
): IndexBuildError['code'] {
  if (
    (error instanceof Error && error.name === 'IndexCacheLockRecoveryError') ||
    /lock requires recovery/i.test(message)
  ) {
    return 'recovery-required'
  }
  if (/refusing to use non-owned/i.test(message)) {
    return 'ownership-mismatch'
  }
  if (/corrupt|checksum mismatch|invalid manifest|malformed/i.test(message)) {
    return 'corrupt'
  }
  if (/storage unavailable|read-only file system|EROFS|EACCES|EPERM/i.test(message)) {
    return 'storage-unavailable'
  }
  return 'transient'
}

function createBuildError(
  stage: IndexBuildError['stage'],
  error: unknown,
  cachePath: string,
  priorTransientAttempts = 0,
): IndexBuildError {
  const message = error instanceof Error ? error.message : String(error)
  const code = classifyBuildErrorCode(error, message)
  const now = Date.now()
  if (code !== 'transient') {
    return {
      stage,
      code,
      message: message.slice(0, 2_000),
      timestamp: now,
      retryable: false,
      cachePath,
    }
  }
  if (priorTransientAttempts >= TRANSIENT_RETRY_DELAYS_MS.length) {
    return {
      stage,
      code,
      message: message.slice(0, 2_000),
      timestamp: now,
      retryable: false,
      retryAttempt: priorTransientAttempts + 1,
      parked: true,
      cachePath,
    }
  }
  const baseDelay = TRANSIENT_RETRY_DELAYS_MS[priorTransientAttempts]
  const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(baseDelay * 0.1)))
  return {
    stage,
    code,
    message: message.slice(0, 2_000),
    timestamp: now,
    retryable: true,
    retryAttempt: priorTransientAttempts + 1,
    nextRetryAt: now + baseDelay + jitter,
    cachePath,
  }
}

function matchesFileTypes(
  extension: string | undefined,
  fileTypes: string[],
): boolean {
  if (!extension) return false
  const normalizedExtension = extension.replace(/^\./, '').toLowerCase()
  return fileTypes.some(
    (fileType) =>
      fileType.trim().replace(/^\./, '').toLowerCase() === normalizedExtension,
  )
}
