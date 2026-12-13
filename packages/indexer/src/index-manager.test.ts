import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { afterAll, describe, expect, test } from 'bun:test'

import { IndexManager } from './index-manager'
import {
  MAX_INDEX_AGE_MS,
  computeIndexSnapshotId,
  loadIndex,
  getIndexPublicationToken,
  saveIndex,
} from './index-store'
import {
  mergeScipEdgesIntoIndex,
  parseScipJson,
  scipPreciseEdges,
} from './scip-ingest'
import type { EmbedFn } from './semantic'
import type { MetadataIndex } from './types'

const roots: string[] = []

function makeProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'openbuff-indexer-markstale-'))
  roots.push(root)
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(
    join(root, 'src', 'auth.ts'),
    'export function loginUser() {}\n',
  )
  return root
}

function writePackageJson(root: string, scripts: Record<string, string>): void {
  writeFileSync(
    join(root, 'package.json'),
    `${JSON.stringify({ scripts }, null, 2)}\n`,
  )
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

afterAll(() => {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // best-effort cleanup
    }
  }
})

describe('IndexManager idle maintenance', () => {
  test('refreshes an expired snapshot without a query and leaves healthy ticks idle', async () => {
    const root = makeProject()
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000, true)
    const internal = mgr as unknown as {
      index: MetadataIndex
      lastBuildAttempt: number
      buildPromise: Promise<void> | null
    }
    const fresh = internal.index
    mgr.refreshIfNeeded()
    expect(internal.buildPromise).toBeNull()
    expect(internal.index).toBe(fresh)

    const expiredAt = Date.now() - MAX_INDEX_AGE_MS - 1
    internal.index = { ...internal.index, builtAt: expiredAt, lastFullReconciliationAt: expiredAt }
    internal.lastBuildAttempt = 0
    writeFileSync(join(root, 'src', 'auth.ts'), 'export function refreshedLogin() {}\n')
    expect(mgr.getStatus()).toMatchObject({ state: 'stale', refreshing: false })
    expect(mgr.getStatus().message).not.toContain('while refreshing')
    expect(internal.buildPromise).toBeNull()

    mgr.refreshIfNeeded()
    const refresh = internal.buildPromise
    expect(refresh).not.toBeNull()
    mgr.refreshIfNeeded()
    expect(internal.buildPromise).toBe(refresh)
    await refresh
    expect(mgr.getStatus()).toMatchObject({ state: 'ready', refreshing: false })
    expect(internal.index.files['src/auth.ts']?.symbols).toContain('refreshedLogin')

    internal.lastBuildAttempt = 0
    const reconciled = internal.index
    mgr.refreshIfNeeded()
    expect(internal.buildPromise).toBeNull()
    expect(internal.index).toBe(reconciled)
  })

  test('reconciles pending mutations after backoff without overlapping builds', async () => {
    const root = makeProject()
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000, true)
    const internal = mgr as unknown as {
      index: MetadataIndex
      lastBuildAttempt: number
      buildPromise: Promise<void> | null
    }
    writeFileSync(join(root, 'src', 'added.ts'), 'export const added = true\n')
    mgr.markPathsChanged({ changedPaths: ['src/added.ts'], complete: true })
    internal.lastBuildAttempt = Date.now()
    mgr.refreshIfNeeded()
    expect(internal.buildPromise).toBeNull()
    expect(mgr.getStatus()).toMatchObject({ state: 'stale', refreshing: false })

    internal.lastBuildAttempt = 0
    mgr.refreshIfNeeded()
    const refresh = internal.buildPromise
    expect(refresh).not.toBeNull()
    mgr.refreshIfNeeded()
    expect(internal.buildPromise).toBe(refresh)
    await refresh
    expect(mgr.getStatus().state).toBe('ready')
    expect(internal.index.files['src/added.ts']).toBeDefined()
  })

  test('leaves disabled indexes idle', () => {
    const mgr = IndexManager.getInstance(makeProject(), { enabled: false })
    mgr.markStale()
    mgr.refreshIfNeeded()
    expect(mgr.getStatus()).toMatchObject({ state: 'disabled', refreshing: false })
  })
})

describe('IndexManager.markStale', () => {
  test('exposes markStale without throwing and is idempotent', () => {
    // Disabled config keeps this hermetic (no filesystem walk/build).
    const mgr = IndexManager.getInstance(
      '/tmp/openbuff-indexer-test-markstale',
      {
        enabled: false,
      },
    )
    expect(typeof mgr.markStale).toBe('function')
    mgr.markStale()
    mgr.markStale()
    // A disabled manager never builds, so query stays not-ready.
    const result = mgr.query('anything')
    expect(result.ready).toBe(false)
    expect(result.results).toEqual([])
  })

  test('waitUntilReady resolves quickly for a disabled manager even after markStale', async () => {
    const mgr = IndexManager.getInstance(
      '/tmp/openbuff-indexer-test-markstale-2',
      {
        enabled: false,
      },
    )
    mgr.markStale()
    await mgr.waitUntilReady(50)
    expect(mgr.query('x').ready).toBe(false)
  })

  test('query serves a labeled last-known-good snapshot after markStale', async () => {
    const root = makeProject()
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)

    const ready = mgr.query('loginUser')
    expect(ready.ready).toBe(true)
    expect(ready.results.some((result) => result.path === 'src/auth.ts')).toBe(
      true,
    )

    mgr.markStale()
    const stale = mgr.query('loginUser')
    expect(stale.ready).toBe(true)
    expect(stale.results.some((result) => result.path === 'src/auth.ts')).toBe(
      true,
    )
    expect(stale.status.stale).toBe(true)
    expect(stale.totalIndexed).toBe(ready.totalIndexed)

    await mgr.waitUntilReady(10_000)
    expect(mgr.query('loginUser').ready).toBe(true)
  })

  test('query keeps serving a labeled stale snapshot while refresh is pending', async () => {
    const root = makeProject()
    const refreshGate = deferred()
    let embedCalls = 0
    let refreshEmbeddingStarted: (() => void) | undefined
    const refreshEmbedding = new Promise<void>((resolve) => {
      refreshEmbeddingStarted = resolve
    })
    const embed: EmbedFn = async (texts) => {
      embedCalls += 1
      if (embedCalls === 2) {
        refreshEmbeddingStarted?.()
        await refreshGate.promise
      }
      return texts.map(() => [1])
    }
    const mgr = IndexManager.getInstance(
      root,
      { semantic: { enabled: true } },
      embed,
    )
    await mgr.waitUntilReady(10_000)

    const ready = mgr.query('loginUser')
    expect(ready.ready).toBe(true)

    writeFileSync(
      join(root, 'src', 'auth.ts'),
      'export function loginUser() {}\nexport const changed = true\n',
    )
    mgr.markStale()
    const firstStale = mgr.query('loginUser')
    expect(firstStale.ready).toBe(true)
    expect(firstStale.status.stale).toBe(true)

    await refreshEmbedding
    const secondStale = mgr.query('loginUser')
    expect(secondStale.ready).toBe(true)
    expect(secondStale.status.stale).toBe(true)

    refreshGate.resolve()
    await mgr.waitUntilReady(10_000)
    expect(mgr.query('loginUser').ready).toBe(true)
  })

  test('command-mode queries refresh package script changes after markStale', async () => {
    const root = makeProject()
    writePackageJson(root, { typecheck: 'tsc --noEmit' })
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)

    const initial = mgr.query('typecheck lint', { mode: 'commands', limit: 3 })
    expect(initial.ready).toBe(true)
    expect(initial.results[0]?.path).toBe('package.json')
    expect(initial.results[0]?.matchedSnippets).toContain(
      'package script: typecheck=tsc --noEmit',
    )

    writePackageJson(root, { lint: 'eslint src --max-warnings=0' })
    const future = new Date(Date.now() + 5_000)
    utimesSync(join(root, 'package.json'), future, future)
    mgr.markStale()

    const stale = mgr.query('typecheck lint', { mode: 'commands', limit: 3 })
    expect(stale.ready).toBe(true)
    expect(stale.status.stale).toBe(true)
    expect(stale.results[0]?.matchedSnippets).toContain(
      'package script: typecheck=tsc --noEmit',
    )

    await mgr.waitUntilReady(10_000)
    const refreshed = mgr.query('typecheck lint', {
      mode: 'commands',
      limit: 3,
    })
    expect(refreshed.ready).toBe(true)
    expect(refreshed.results[0]?.path).toBe('package.json')
    expect(refreshed.results[0]?.matchedSnippets).toContain(
      'package script: lint=eslint src --max-warnings=0',
    )
    expect(refreshed.results[0]?.matchedSnippets).not.toContain(
      'package script: typecheck=tsc --noEmit',
    )
  })

  test('age-stale snapshots automatically schedule a background refresh', async () => {
    const root = makeProject()
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)
    writeFileSync(
      join(root, 'src', 'auth.ts'),
      'export function refreshedLogin() {}\n',
    )

    const internal = mgr as unknown as {
      index: MetadataIndex
      lastBuildAttempt: number
    }
    internal.index.builtAt = Date.now() - MAX_INDEX_AGE_MS - 1
    internal.lastBuildAttempt = 0

    const stale = mgr.query('loginUser')
    expect(stale.ready).toBe(true)
    expect(stale.status.stale).toBe(true)
    expect(stale.status.refreshing).toBe(true)

    await mgr.waitUntilReady(10_000)
    const refreshed = mgr.query('refreshedLogin')
    expect(
      refreshed.results.some((result) => result.path === 'src/auth.ts'),
    ).toBe(true)
  })

  test('continuous precise refreshes cannot starve the declared full reconciliation', async () => {
    const root = makeProject()
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)
    const realNow = Date.now
    let offset = 0
    Date.now = () => realNow() + offset
    try {
      // An external, unannounced sibling change that only a full sweep finds.
      writeFileSync(
        join(root, 'src', 'sibling.ts'),
        'export function externalSibling() {}\n',
      )
      const found = () =>
        mgr
          .query('externalSibling')
          .results.some((result) => result.path === 'src/sibling.ts')
      const preciseEdit = async (step: number) => {
        offset += 4 * 60_000
        writeFileSync(
          join(root, 'src', 'auth.ts'),
          `export function loginUser${step}() {}\n`,
        )
        mgr.markPathsChanged({
          changedPaths: ['src/auth.ts'],
          complete: true,
          revision: step + 1,
        })
        mgr.query('loginUser')
        await mgr.waitUntilReady(10_000)
      }

      // 4 minutes: inside the declared interval, so the refresh stays precise.
      await preciseEdit(0)
      expect(found()).toBe(false)
      // 8 minutes since the last full reconciliation: the sweep is due even
      // though every refresh in between reset builtAt.
      await preciseEdit(1)
      expect(found()).toBe(true)
    } finally {
      Date.now = realNow
    }
  })

  test('accepts precise path deltas for incremental refreshes', async () => {
    const root = makeProject()
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)
    const before = mgr.query('loginUser')
    writeFileSync(
      join(root, 'src', 'auth.ts'),
      'export function deltaLogin() {}\n',
    )

    mgr.markPathsChanged({
      changedPaths: ['src/auth.ts'],
      complete: true,
      revision: 7,
    })
    expect(mgr.query('loginUser').status.stale).toBe(true)
    await mgr.waitUntilReady(10_000)
    const refreshed = mgr.query('deltaLogin')
    const result = refreshed.results.find(
      (candidate) => candidate.path === 'src/auth.ts',
    )
    expect(result?.indexedHash).toHaveLength(64)
    expect(refreshed.snapshot).toMatchObject({
      schemaVersion: 1,
      indexVersion: '2',
      workspaceRevision: 7,
    })
    expect(refreshed.snapshot?.snapshotId).toHaveLength(64)
    expect(refreshed.snapshot?.snapshotId).not.toBe(before.snapshot?.snapshotId)
  })

  test('exposes structured build failures instead of reporting an empty index', async () => {
    const root = makeProject()
    mkdirSync(join(root, '.custom-index'))
    writeFileSync(join(root, '.custom-index', 'owned-by-user.txt'), 'user data')
    const mgr = IndexManager.getInstance(root, { cacheDir: '.custom-index' })

    await mgr.waitUntilReady(10_000)
    const status = mgr.getStatus()
    expect(status.state).toBe('failed')
    expect(status.lastBuildError).toMatchObject({
      stage: 'load',
      retryable: false,
    })
    expect(status.lastBuildError?.cachePath).toContain('.custom-index')
  })
})

describe('IndexManager.indexMutationEpoch', () => {
  test('starts at 0 and the getter returns a number', () => {
    // Disabled config keeps this hermetic (no filesystem walk/build), and a
    // unique instance key guarantees a fresh epoch.
    const mgr = IndexManager.getInstance('/tmp/openbuff-indexer-test-epoch-1', {
      enabled: false,
    })
    expect(typeof mgr.indexMutationEpoch).toBe('number')
    expect(mgr.indexMutationEpoch).toBe(0)
  })

  test('increments on every markStale call', () => {
    const mgr = IndexManager.getInstance('/tmp/openbuff-indexer-test-epoch-2', {
      enabled: false,
    })
    mgr.markStale()
    expect(mgr.indexMutationEpoch).toBe(1)
    mgr.markStale()
    expect(mgr.indexMutationEpoch).toBe(2)
  })

  test('increments on markPathsChanged and markStale alike', () => {
    const mgr = IndexManager.getInstance('/tmp/openbuff-indexer-test-epoch-3', {
      enabled: false,
    })
    mgr.markPathsChanged({
      changedPaths: ['src/auth.ts'],
      complete: true,
      revision: 1,
    })
    expect(mgr.indexMutationEpoch).toBe(1)
    mgr.markStale()
    expect(mgr.indexMutationEpoch).toBe(2)
    mgr.markPathsChanged({
      changedPaths: ['src/other.ts'],
      complete: true,
      revision: 2,
    })
    expect(mgr.indexMutationEpoch).toBe(3)
  })

  test('a detached instance advances its own epoch while forwarding to the singleton', () => {
    const key = '/tmp/openbuff-indexer-test-detached-epoch'
    const holder = IndexManager.getInstance(key, { enabled: false })

    // Overflow the bounded registry (MAX_INSTANCE_ROOTS = 8) so the holder is
    // evicted, then re-register the same key: the replacement becomes the
    // singleton and the holder is detached but still held by this test.
    for (let i = 0; i < 8; i++) {
      IndexManager.getInstance(
        `/tmp/openbuff-indexer-test-detached-epoch-${i}`,
        { enabled: false },
      )
    }
    const replacement = IndexManager.getInstance(key, { enabled: false })
    expect(replacement).not.toBe(holder)

    holder.markStale()
    // The detached holder's own epoch must advance (per-instance epoch
    // contract), not only the singleton's.
    expect(holder.indexMutationEpoch).toBe(1)
    // ...and the registered singleton still receives the mutation signal.
    expect(replacement.indexMutationEpoch).toBe(1)

    holder.markPathsChanged({
      changedPaths: ['src/auth.ts'],
      complete: true,
      revision: 1,
    })
    expect(holder.indexMutationEpoch).toBe(2)
    expect(replacement.indexMutationEpoch).toBe(2)
  })

  test('a detached holder never regresses its epoch after the singleton restarts', () => {
    const key = '/tmp/openbuff-indexer-test-detached-epoch-regress'
    const holder = IndexManager.getInstance(key, { enabled: false })
    // While the holder is the registered singleton, advance its own epoch.
    holder.markStale()
    holder.markStale()
    expect(holder.indexMutationEpoch).toBe(2)

    // Overflow the bounded registry so the holder is evicted, then
    // re-register the same key: the replacement singleton restarts at
    // epoch 0 while the detached holder keeps its accumulated epoch.
    for (let i = 0; i < 8; i++) {
      IndexManager.getInstance(
        `/tmp/openbuff-indexer-test-detached-epoch-regress-${i}`,
        { enabled: false },
      )
    }
    const replacement = IndexManager.getInstance(key, { enabled: false })
    expect(replacement).not.toBe(holder)
    expect(replacement.indexMutationEpoch).toBe(0)

    holder.markStale()
    // The forward still signals the restarted singleton...
    expect(replacement.indexMutationEpoch).toBe(1)
    // ...but the holder's monotonic epoch must never move backwards.
    expect(holder.indexMutationEpoch).toBe(3)

    holder.markPathsChanged({
      changedPaths: ['src/auth.ts'],
      complete: true,
      revision: 1,
    })
    expect(replacement.indexMutationEpoch).toBe(2)
    expect(holder.indexMutationEpoch).toBe(4)
  })
})

describe('IndexManager.detached holder forwarding', () => {
  test('a detached holder forwards readiness and queries to the registered singleton instead of building its own index', async () => {
    const root = makeProject()
    const holder = IndexManager.getInstance(root, {})

    // Overflow the bounded registry (MAX_INSTANCE_ROOTS = 8) so the holder is
    // evicted, then re-register the same key: the replacement becomes the
    // singleton and the holder is detached but still held by this test.
    for (let i = 0; i < 8; i++) {
      IndexManager.getInstance(
        `/tmp/openbuff-indexer-test-detached-build-loop-${i}`,
        { enabled: false },
      )
    }
    const replacement = IndexManager.getInstance(root, {})
    expect(replacement).not.toBe(holder)

    await replacement.waitUntilReady(10_000)

    writeFileSync(
      join(root, 'src', 'extra.ts'),
      'export function extraLogin() {}\n',
    )
    // The detached holder's mutation signal reaches the singleton...
    holder.markStale()
    // ...and readiness is forwarded, so the holder never runs its own _build
    // loop against the same cache directory (reliability finding
    // detached-index-manager-still-runs-own-build-loop).
    await holder.waitUntilReady(10_000)

    const internal = holder as unknown as {
      index: MetadataIndex | null
    }
    // No detached build loop: the holder's own index was never populated.
    expect(internal.index).toBeNull()

    // Queries are served from the registered singleton's fresh index.
    const result = holder.query('extraLogin')
    expect(result.ready).toBe(true)
    expect(
      result.results.some((candidate) => candidate.path === 'src/extra.ts'),
    ).toBe(true)
  })

  test('a detached holder merges its accumulated pending delta into the forwarded markPathsChanged signal', () => {
    const key = '/tmp/openbuff-indexer-test-detached-delta-merge'
    const holder = IndexManager.getInstance(key, { enabled: false })
    // Accumulate a delta while the holder is still the registered singleton.
    holder.markPathsChanged({
      changedPaths: ['src/auth.ts'],
      complete: true,
      revision: 1,
    })

    // Overflow the bounded registry so the holder is evicted, then
    // re-register the same key (reliability finding
    // detached-indexmanager-pending-delta-dropped-on-forward).
    for (let i = 0; i < 8; i++) {
      IndexManager.getInstance(
        `/tmp/openbuff-indexer-test-detached-delta-merge-${i}`,
        { enabled: false },
      )
    }
    const replacement = IndexManager.getInstance(key, { enabled: false })
    expect(replacement).not.toBe(holder)

    // The holder is now detached: this signal must carry BOTH the delta
    // accumulated before eviction and the new one to the singleton.
    holder.markPathsChanged({
      changedPaths: ['src/extra.ts'],
      complete: true,
      revision: 2,
    })

    const internal = replacement as unknown as {
      pendingMutationDelta: { changedPaths: string[] } | undefined
    }
    expect(internal.pendingMutationDelta?.changedPaths).toEqual(
      expect.arrayContaining(['src/auth.ts', 'src/extra.ts']),
    )
  })

  test('a detached holder forwards its pending delta to the singleton via ensureBuilt', () => {
    const key = '/tmp/openbuff-indexer-test-detached-delta-ensurebuilt'
    const holder = IndexManager.getInstance(key, { enabled: false })
    holder.markPathsChanged({
      changedPaths: ['src/auth.ts'],
      complete: true,
      revision: 1,
    })

    for (let i = 0; i < 8; i++) {
      IndexManager.getInstance(
        `/tmp/openbuff-indexer-test-detached-delta-ensurebuilt-${i}`,
        { enabled: false },
      )
    }
    const replacement = IndexManager.getInstance(key, { enabled: false })
    expect(replacement).not.toBe(holder)

    holder.ensureBuilt()

    // The singleton received the holder's queued delta (the disabled config
    // stops the singleton's own build before it consumes the delta, so the
    // forwarded signal stays observable here).
    const singletonInternal = replacement as unknown as {
      pendingMutationDelta: { changedPaths: string[] } | undefined
    }
    expect(singletonInternal.pendingMutationDelta?.changedPaths).toContain(
      'src/auth.ts',
    )
    // ...and the holder no longer holds it.
    const holderInternal = holder as unknown as {
      pendingMutationDelta: unknown
    }
    expect(holderInternal.pendingMutationDelta).toBeUndefined()
  })
})

describe('IndexManager.query pageRankWeight option', () => {
  // Mirrors the queryIndex blend pin in pagerank.test.ts (P3 coherence
  // audit): the higher-level IndexManager surface must be able to opt in to
  // PageRank ranking the same way direct queryIndex callers can.
  test('absent option is byte-identical to weight 0, and a nonzero weight boosts the well-connected file', async () => {
    const root = makeProject()
    // Hub-and-satellite fixture: both satellites reference the hub, so the
    // hub is the best-connected file; hub and isolated both match 'common'
    // lexically, the satellites do not.
    writeFileSync(join(root, 'src', 'hub.ts'), 'export const common = 1\n')
    writeFileSync(
      join(root, 'src', 'satellite-a.ts'),
      "import { common } from './hub'\nexport const a = common\n",
    )
    writeFileSync(
      join(root, 'src', 'satellite-b.ts'),
      "import { common } from './hub'\nexport const b = common\n",
    )
    writeFileSync(
      join(root, 'src', 'isolated.ts'),
      'export const commonUnrelated = 2\n',
    )
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)

    const defaultResults = mgr.query('common', { limit: 10 })
    const zeroResults = mgr.query('common', { limit: 10, pageRankWeight: 0 })
    // Absent option = weight 0: the results (paths + scores) are identical.
    expect(zeroResults.results).toEqual(defaultResults.results)

    const boostedResults = mgr.query('common', {
      limit: 10,
      pageRankWeight: 1,
    })
    const scoreOf = (
      results: typeof defaultResults.results,
      filePath: string,
    ): number => results.find((r) => r.path === filePath)?.score ?? 0
    // The hub is referenced by two satellites: a nonzero PageRank weight
    // raises its blended score above the lexical-only baseline.
    expect(scoreOf(boostedResults.results, 'src/hub.ts')).toBeGreaterThan(
      scoreOf(defaultResults.results, 'src/hub.ts'),
    )
  })
})

describe('IndexManager.ingestScipDump', () => {
  test('returns the number of precise edges added, superseding heuristic duplicates', async () => {
    const root = makeProject()
    writeFileSync(join(root, 'src', 'util.ts'), 'export function helper() {}\n')
    writeFileSync(
      join(root, 'src', 'app.ts'),
      "import { helper } from './util'\n\nexport function run() { return helper() }\n",
    )
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)

    const internal = mgr as unknown as { index?: MetadataIndex }
    const referenceEdgesBetween = (index: MetadataIndex | undefined) =>
      (index?.graph.edges ?? []).filter(
        (edge) =>
          edge.type === 'references' &&
          edge.from === 'file:src/app.ts' &&
          edge.to === 'file:src/util.ts',
      )

    // Precondition: the built index holds the heuristic import edge this
    // dump supersedes (otherwise the supersede path is not exercised).
    const before = referenceEdgesBetween(internal.index)
    expect(before.length).toBeGreaterThanOrEqual(1)
    expect(before[0]?.confidence ?? 'heuristic').toBe('heuristic')

    const symbol = 'scip-typescript npm pkg 1.0.0 src/util.ts/helper().'
    const dump = {
      documents: [
        {
          relative_path: 'src/util.ts',
          language: 'typescript',
          occurrences: [{ range: [0, 0, 0, 8], symbol, symbol_roles: 1 }],
        },
        {
          relative_path: 'src/app.ts',
          occurrences: [{ range: [2, 0, 2, 8], symbol }],
        },
      ],
    }

    // Documented contract: "the number of precise edges added by the merge" —
    // 1 here even though the superseded heuristic edge nets the raw
    // graph-edge length delta to 0 (and negative when one precise edge
    // supersedes several heuristic duplicates).
    expect(mgr.ingestScipDump(dump)).toBe(1)

    // Supersede, not doubling: exactly one references edge between the two
    // files remains, and it is now the precise one.
    const after = referenceEdgesBetween(internal.index)
    expect(after).toHaveLength(1)
    expect(after[0]?.confidence).toBe('precise')
  })
})

describe('IndexManager.adoptMergedIndex', () => {
  test('refuses a stale snapshot without mutating the live index', async () => {
    const root = makeProject()
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)

    const base = mgr.getSnapshot()
    expect(base).not.toBeNull()

    // A mismatched expectedSnapshotId must be refused without mutating the
    // live snapshot (the adopt/refuse contract is unchanged by persistence).
    await expect(
      mgr.adoptMergedIndex(base!, 'stale-snapshot-id'),
    ).resolves.toBe(false)
    expect(mgr.getSnapshot()).toBe(base)
  })

  test('refuses graph-only adoption when another same-source publication won', async () => {
    const root = makeProject()
    const manager = IndexManager.getInstance(root, {})
    await manager.waitUntilReady(10_000)
    const base = manager.getSnapshot()!
    const sourceIdentity = computeIndexSnapshotId(base)
    const beforeToken = getIndexPublicationToken(base)
    expect(beforeToken).toBeDefined()
    const winner: MetadataIndex = {
      ...base,
      graph: {
        ...base.graph,
        edges: [
          ...base.graph.edges,
          {
            from: 'file:src/auth.ts',
            to: 'file:src/auth.ts',
            type: 'references',
            weight: 1,
          },
        ],
      },
    }
    expect(winner.builtAt).toBe(base.builtAt)
    expect(computeIndexSnapshotId(winner)).toBe(sourceIdentity)
    expect(
      await saveIndex(winner, root, '.codebuff-index', {
        expectedPublicationToken: beforeToken,
      }),
    ).toBe(true)
    const loser = { ...base, graph: { ...base.graph, edges: [] } }
    expect(await manager.adoptMergedIndex(loser, sourceIdentity)).toBe(false)
    expect(manager.getSnapshot()!.graph.edges).toEqual(winner.graph.edges)
    expect((await loadIndex(root))!.graph.edges).toEqual(winner.graph.edges)
    console.log(
      JSON.stringify({
        b04: 'manager-graph-cas-refusal',
        sourceIdentity,
        beforeToken,
        winnerToken: getIndexPublicationToken(winner),
        returned: false,
        graph: manager.getSnapshot()!.graph,
      }),
    )
  })

  test('persists the merged snapshot so merged precise edges survive on disk', async () => {
    const root = makeProject()
    writeFileSync(join(root, 'src', 'util.ts'), 'export function helper() {}\n')
    writeFileSync(
      join(root, 'src', 'app.ts'),
      "import { helper } from './util'\n\nexport function run() { return helper() }\n",
    )
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)

    const base = mgr.getSnapshot()
    expect(base).not.toBeNull()
    // The pre-scan snapshot identity the caller would capture (same seam the
    // /index scip CLI path uses).
    const snapshotId = mgr.query('helper').snapshot?.snapshotId
    expect(snapshotId).toBeDefined()

    // Derive a merged snapshot the same way runScipIngest does: precise edges
    // parsed from a SCIP dump, merged into the captured base snapshot.
    const symbol = 'scip-typescript npm pkg 1.0.0 src/util.ts/helper().'
    const dump = {
      documents: [
        {
          relative_path: 'src/util.ts',
          language: 'typescript',
          occurrences: [{ range: [0, 0, 0, 8], symbol, symbol_roles: 1 }],
        },
        {
          relative_path: 'src/app.ts',
          occurrences: [{ range: [2, 0, 2, 8], symbol }],
        },
      ],
    }
    const merged = mergeScipEdgesIntoIndex(
      base!,
      scipPreciseEdges(parseScipJson(dump)),
    ).index

    // The adoption now persists through _build's saveIndex CAS flow, so it is
    // async but still reports plain adopt/refuse semantics.
    await expect(mgr.adoptMergedIndex(merged, snapshotId!)).resolves.toBe(true)

    // The merged precise edge round-trips through the persisted store: a
    // fresh session loading the index from disk (loadIndex, the same seam a
    // new IndexManager instance's _build uses) sees the precise edge instead
    // of the superseded heuristic one.
    const persisted = await loadIndex(root, '.codebuff-index')
    expect(persisted).not.toBeNull()
    const persistedEdges = (persisted!.graph.edges ?? []).filter(
      (edge) =>
        edge.type === 'references' &&
        edge.from === 'file:src/app.ts' &&
        edge.to === 'file:src/util.ts',
    )
    expect(persistedEdges).toHaveLength(1)
    expect(persistedEdges[0]?.confidence).toBe('precise')
  })

  const preciseProject = () => {
    const root = makeProject()
    writeFileSync(join(root, 'src', 'util.ts'), 'export function helper() {}\n')
    writeFileSync(
      join(root, 'src', 'app.ts'),
      "import { helper } from './util'\n\nexport function run() { return helper() }\n",
    )
    const symbol = 'scip-typescript npm pkg 1.0.0 src/util.ts/helper().'
    const dump = {
      documents: [
        {
          relative_path: 'src/util.ts',
          language: 'typescript',
          occurrences: [{ range: [0, 0, 0, 8], symbol, symbol_roles: 1 }],
        },
        {
          relative_path: 'src/app.ts',
          occurrences: [{ range: [2, 0, 2, 8], symbol }],
        },
      ],
    }
    return { root, dump }
  }
  const preciseEdges = (index: MetadataIndex | null | undefined) =>
    (index?.graph.edges ?? []).filter(
      (edge) =>
        edge.type === 'references' &&
        edge.from === 'file:src/app.ts' &&
        edge.to === 'file:src/util.ts' &&
        edge.confidence === 'precise',
    )

  test('adopted precise edges survive an unchanged refresh and a new manager, and drop when the source changes', async () => {
    const { root, dump } = preciseProject()
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)
    const base = mgr.getSnapshot()!
    const merged = mergeScipEdgesIntoIndex(
      base,
      scipPreciseEdges(parseScipJson(dump)),
    ).index
    const expected = mgr.query('helper').snapshot!
    await expect(
      mgr.adoptMergedIndex(
        merged,
        expected.retrievalGenerationId ?? expected.snapshotId,
      ),
    ).resolves.toBe(true)
    expect(preciseEdges(mgr.getSnapshot())).toHaveLength(1)

    mgr.markStale()
    await mgr.waitUntilReady(10_000)
    expect(preciseEdges(mgr.getSnapshot())).toHaveLength(1)
    expect(preciseEdges(await loadIndex(root, '.codebuff-index'))).toHaveLength(
      1,
    )

    // Changing an endpoint invalidates the precise edge instead of serving it.
    writeFileSync(
      join(root, 'src', 'util.ts'),
      'export function helper() { return 2 }\n',
    )
    mgr.markPathsChanged({
      changedPaths: ['src/util.ts'],
      deletedPaths: [],
      complete: true,
      revision: 'precise-edge-change',
      verifyContent: true,
    })
    await mgr.waitUntilReady(10_000)
    expect(preciseEdges(mgr.getSnapshot())).toHaveLength(0)
  })

  test('a stale graph adoption cannot overwrite a newer graph generation', async () => {
    const { root, dump } = preciseProject()
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)
    const base = mgr.getSnapshot()!
    const captured = mgr.query('helper').snapshot!
    const expected = captured.retrievalGenerationId ?? captured.snapshotId
    const winner = mergeScipEdgesIntoIndex(
      base,
      scipPreciseEdges(parseScipJson(dump)),
    ).index
    const loser: MetadataIndex = {
      ...base,
      graph: { ...base.graph, edges: [] },
    }

    await expect(mgr.adoptMergedIndex(winner, expected)).resolves.toBe(true)
    // The second caller captured the same pre-adoption identity; both the
    // generation id and the legacy content-only id must now be refused.
    await expect(mgr.adoptMergedIndex(loser, expected)).resolves.toBe(false)
    await expect(
      mgr.adoptMergedIndex(loser, computeIndexSnapshotId(base)),
    ).resolves.toBe(false)
    expect(preciseEdges(mgr.getSnapshot())).toHaveLength(1)
    expect(preciseEdges(await loadIndex(root, '.codebuff-index'))).toHaveLength(
      1,
    )
    expect(mgr.query('helper').snapshot!.retrievalGenerationId).not.toBe(
      captured.retrievalGenerationId,
    )
    expect(mgr.query('helper').snapshot!.snapshotId).toBe(captured.snapshotId)
  })
})

describe('IndexManager cross-root index isolation', () => {
  // Regression pin: an IndexManager constructed for projectRoot A must never
  // load or serve a MetadataIndex persisted under projectRoot B's cache
  // directory, even when B's snapshot exists on disk. A stale home-directory
  // index (/home/ben/.codebuff-index) once coexisted with repo indexing and
  // is implicated in a UI-chip stall; isolation relies on the exact
  // projectRoot string (getInstance keys on it, _build loads via
  // loadIndex(this.projectRoot, cacheDir)), so this pins that a future
  // refactor (root canonicalization, shared-cache reuse) cannot silently
  // bleed snapshots across roots.
  test('never loads or serves the index persisted under another root even when that snapshot exists on disk', async () => {
    // Root B: a distinct fixture root with a file/symbol that exists only
    // there. Hermetic — both roots live under tmpdir(), never /home/ben.
    const rootB = mkdtempSync(join(tmpdir(), 'openbuff-indexer-cross-root-b-'))
    roots.push(rootB)
    mkdirSync(join(rootB, 'src'), { recursive: true })
    writeFileSync(
      join(rootB, 'src', 'home-ben.ts'),
      'export function homeBenOnlySymbol() {}\n',
    )

    // Persist B's snapshot through the real IndexManager/saveIndex path so
    // the on-disk layout (including the store's ownership marker) matches
    // production, instead of hand-writing cache files.
    const mgrB = IndexManager.getInstance(rootB, {
      cacheDir: '.codebuff-index',
    })
    expect(await mgrB.waitUntilReady(10_000)).toBe(true)
    const persistedB = await loadIndex(rootB, '.codebuff-index')
    expect(persistedB).not.toBeNull()
    expect(persistedB!.files['src/home-ben.ts']).toBeDefined()
    const persistedBBuiltAt = persistedB!.builtAt

    // Root A: a different projectRoot with a symbol unique to it. Same exact
    // config as B, so ONLY the projectRoot string differs in the instance
    // key — mirroring the runtime isolation seam.
    const rootA = makeProject()
    const mgrA = IndexManager.getInstance(rootA, {
      cacheDir: '.codebuff-index',
    })
    await mgrA.waitUntilReady(10_000)

    // A's own root must be fully served...
    const own = mgrA.query('loginUser')
    expect(own.ready).toBe(true)
    expect(own.results.some((result) => result.path === 'src/auth.ts')).toBe(
      true,
    )

    // ...and B's snapshot content must never be loaded into A's index: no
    // B-only file or symbol surfaces through A, and A indexes exactly its
    // one own-root file (not B's, so no cross-root merge occurred either).
    const cross = mgrA.query('homeBenOnlySymbol')
    expect(
      cross.results.some((result) => result.path === 'src/home-ben.ts'),
    ).toBe(false)
    const internal = mgrA as unknown as { index: MetadataIndex | null }
    expect(internal.index).not.toBeNull()
    // A's in-memory index identity stays pinned to A's exact projectRoot
    // string — the same string getInstance keys on and _build loads with.
    expect(internal.index!.projectRoot).toBe(rootA)
    expect(internal.index!.files['src/home-ben.ts']).toBeUndefined()

    // Distinct roots must hold distinct identities: A's served snapshot ID
    // is not the computed snapshot ID of the index persisted under B's cache
    // directory (the loadIndex seam _build uses when loading from disk).
    expect(own.snapshot?.snapshotId).not.toBe(
      computeIndexSnapshotId(persistedB!),
    )

    // Inverse direction: A's build must not have written into B's cache
    // directory — B's persisted snapshot still holds B's own content.
    const persistedBAgain = await loadIndex(rootB, '.codebuff-index')
    expect(persistedBAgain).not.toBeNull()
    expect(persistedBAgain!.files['src/home-ben.ts']).toBeDefined()
    expect(persistedBAgain!.builtAt).toBe(persistedBBuiltAt)
    // ...and its own manager still serves B's content with no A leakage.
    expect(
      mgrB
        .query('homeBenOnlySymbol')
        .results.some((result) => result.path === 'src/home-ben.ts'),
    ).toBe(true)
  })
})

describe('IndexManager.getStatus degraded classifier', () => {
  // The degraded trigger is a parse-diagnostic floor scaled to corpus size
  // (ceil(fileCount * 0.05), clamped to [1, 10]) OR a recorded build error;
  // coverage.parser.truncated is NOT a degraded trigger. getStatus reads the
  // injected in-memory index synchronously, so the mutation and the
  // getStatus() read happen with no await between them (a lingering
  // background refresh must not overwrite the injected fields first).
  test('a handful of parse diagnostics on a large corpus stays ready', async () => {
    const root = makeProject()
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)

    const internal = mgr as unknown as { index: MetadataIndex }
    internal.index.fileCount = 2000
    internal.index.parseDiagnostics = Array.from({ length: 6 }, (_, i) => ({
      filePath: `src/f${i}.ts`,
      stage: 'parse' as const,
      message: 'Parser or query not found',
    }))
    // 6 diagnostics is below the floor (ceil(2000 * 0.05) clamped to 10), so
    // the large corpus stays ready.
    expect(mgr.getStatus().state).toBe('ready')
  })

  test('enough diagnostics to cross the floor degrades', async () => {
    const root = makeProject()
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)

    const internal = mgr as unknown as { index: MetadataIndex }
    internal.index.fileCount = 2000
    internal.index.parseDiagnostics = Array.from({ length: 10 }, (_, i) => ({
      filePath: `src/f${i}.ts`,
      stage: 'parse' as const,
      message: 'Parser or query not found',
    }))
    // 10 diagnostics meets the clamped floor of 10, so the corpus degrades.
    expect(mgr.getStatus().state).toBe('degraded')
  })

  test('a single diagnostic on a tiny corpus degrades', async () => {
    const root = makeProject()
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)

    const internal = mgr as unknown as { index: MetadataIndex }
    internal.index.fileCount = 1
    internal.index.parseDiagnostics = [
      {
        filePath: 'src/f0.ts',
        stage: 'parse' as const,
        message: 'Parser or query not found',
      },
    ]
    // The floor clamps to 1 for a tiny repo, so a single diagnostic degrades.
    expect(mgr.getStatus().state).toBe('degraded')
  })

  test('budget-driven parser truncation alone stays ready', async () => {
    const root = makeProject()
    const mgr = IndexManager.getInstance(root, {})
    await mgr.waitUntilReady(10_000)

    const internal = mgr as unknown as { index: MetadataIndex }
    internal.index.parseDiagnostics = []
    internal.index.coverage = {
      truncated: true,
      maxFiles: 10,
      skippedFiles: 5,
      skippedPrefixes: ['vendor'],
      parser: {
        truncated: true,
        fileBudgetExceeded: true,
        skippedFiles: 5,
        requestedFiles: 15,
        parsedFiles: 10,
        reusedFiles: 0,
        freshParsedFiles: 10,
        parsedBytes: 100,
        skippedKnownBytes: 50,
        skippedPrefixes: ['vendor'],
        skippedLanguages: ['.ts'],
        byteBudgetExceeded: false,
        oversizedFiles: 0,
        maxFiles: 10,
        maxFileBytes: 1000,
        maxTotalBytes: 10000,
      },
    }
    // Budget-driven truncation is no longer a degraded trigger: with no parse
    // diagnostics the index stays ready, but the coverage notice still fires.
    const status = mgr.getStatus()
    expect(status.state).toBe('ready')
    expect(status.message).toContain('Index coverage is partial')
  })
})

test('automatic mutations cannot bypass a parked failure or transient retry deadline', async () => {
  const root = makeProject()
  const mgr = IndexManager.getInstance(root, {})
  const state = mgr as unknown as {
    lastBuildError: { retryable: boolean; parked: boolean }
    nextRetryAt: number
    journalPromise: Promise<void>
  }
  for (const parked of [true, false]) {
    state.lastBuildError = { parked, retryable: !parked }
    state.nextRetryAt = parked ? 0 : Date.now() + 60_000
    mgr.markPathsChanged({ changedPaths: ['src/auth.ts'], complete: true })
    mgr.ensureBuilt()
    mgr.refreshIfNeeded()
    expect(mgr.query('loginUser').ready).toBe(false)
    expect(await mgr.waitUntilReconciled()).toBe(false)
    expect(mgr.getStatus().refreshing).toBe(false)
  }
  await state.journalPromise
  mgr.retryBuild()
  expect(await mgr.waitUntilReconciled()).toBe(true)
})
