import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, expect, test } from 'bun:test'

import {
  closeIndexStorage,
  loadIndexGeneration,
  openIndexStorage,
  recordIndexMutation,
  saveIndexGeneration,
} from './durable-index-store'
import { createEmbeddedIndexStorage } from './embedded-storage'
import { IndexManager } from './index-manager'
import { getIndexPublicationToken } from './index-store'
import { buildMetadataIndex } from './metadata-indexer'
import { queryIndex } from './query'
import {
  getIndexStorageFactory,
  indexStorageScope,
  setIndexStorageFactory,
} from './storage-port'

const roots: string[] = []
function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'openbuff-embedded-'))
  roots.push(root)
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  return root
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await closeIndexStorage(root)
    rmSync(root, { recursive: true, force: true })
  }
})

const paths = (results: { path: string }[]) => results.map((hit) => hit.path)

async function breakGeneration(kind: 'object' | 'manifest') {
  const root = project({
    'persistent.ts': 'export const deliberateMarker = 1\n',
  })
  const initial = await buildMetadataIndex(root)
  expect(await saveIndexGeneration(initial, root)).toBe(true)
  await closeIndexStorage(root)
  const { store, identity } = await openIndexStorage(root)
  const scope = indexStorageScope(identity)
  const row = await store.get<{ objectKey: string }>({
    scope,
    table: 'files',
    key: `${initial.generationId}/persistent.ts`,
  })
  const missing =
    kind === 'object'
      ? {
          scope: { ...scope, worktreeId: '@objects' },
          table: 'objects',
          key: row!.value.objectKey,
        }
      : { scope, table: 'generations', key: initial.generationId! }
  expect((await store.batch({ deletes: [missing] })).committed).toBe(true)
  await closeIndexStorage(root)
  expect(await loadIndexGeneration(root)).toBeNull()
  writeFileSync(join(root, 'persistent.ts'), 'export const differentNow = 2\n')
  return { root, initial }
}

for (const kind of ['object', 'manifest'] as const) {
  test(`rebuilds a missing ${kind} on the first save and fences stale writers`, async () => {
    const { root, initial } = await breakGeneration(kind)
    const token = getIndexPublicationToken(initial)!
    const replacement = await buildMetadataIndex(root)
    for (const expectedPublicationToken of [null, 'wrong-head']) {
      expect(
        await saveIndexGeneration(replacement, root, undefined, {
          expectedPublicationToken,
        }),
      ).toBe(false)
    }
    expect(await loadIndexGeneration(root)).toBeNull()
    expect(await saveIndexGeneration(replacement, root)).toBe(true)
    await closeIndexStorage(root)
    // A late repair still loses even if it has a newer wall clock.
    expect(
      await saveIndexGeneration(
        { ...initial, builtAt: Date.now() + 1 },
        root,
        undefined,
        {
          expectedPublicationToken: token,
        },
      ),
    ).toBe(false)
    const restored = await loadIndexGeneration(root)
    expect(restored?.files['persistent.ts']?.symbols).toContain('differentNow')
    expect(getIndexPublicationToken(restored!)).not.toBe(token)
  })

  test(`manager reconciles and checkpoints the journal over a missing ${kind}`, async () => {
    const { root } = await breakGeneration(kind)
    const sequence = await recordIndexMutation(root, {
      changedPaths: ['persistent.ts'],
      complete: true,
      revision: 3,
    })
    const manager = IndexManager.getInstance(root)
    expect(await manager.waitUntilReconciled()).toBe(true)
    await closeIndexStorage(root)
    const restored = await loadIndexGeneration(root)
    expect(restored?.indexedJournalCursor).toBe(sequence)
    expect(restored?.workspaceRevision).toBe(3)
    expect(restored?.files['persistent.ts']?.symbols).toContain('differentNow')
  })
}

test('a writer publishing during a cold repair keeps its generation', async () => {
  const { root, initial } = await breakGeneration('manifest')
  const winner = await buildMetadataIndex(root)
  const original = getIndexStorageFactory()
  let published = false
  setIndexStorageFactory(async (options) => {
    const storage = await createEmbeddedIndexStorage(options)
    return {
      protocolVersion: 1,
      get: (request) => storage.get(request),
      query: async (request) => {
        // Journal replay follows the manager's head read and precedes its walk.
        if (request.table === 'journal' && !published) {
          published = await saveIndexGeneration(winner, root, undefined, {
            expectedPublicationToken: getIndexPublicationToken(initial),
          })
        }
        return storage.query(request)
      },
      batch: (request) => storage.batch(request),
      stats: (request) => storage.stats(request),
      close: () => storage.close(),
    }
  })
  try {
    const manager = IndexManager.getInstance(root)
    expect(await manager.waitUntilReconciled()).toBe(false)
    expect(published).toBe(true)
    expect(manager.getSnapshot()?.generationId).toBe(winner.generationId)
  } finally {
    setIndexStorageFactory(original)
    await closeIndexStorage(root)
  }
  const restored = (await loadIndexGeneration(root))!
  expect(getIndexPublicationToken(restored)).toBe(
    getIndexPublicationToken(winner),
  )
})

test('an older build cannot replace an unreadable head or restore its missing object', async () => {
  const { root, initial } = await breakGeneration('object')
  expect(
    await saveIndexGeneration(
      { ...initial, builtAt: initial.builtAt - 1 },
      root,
    ),
  ).toBe(false)
  expect(await loadIndexGeneration(root)).toBeNull()
})

test('directory tombstones immediately mask descendants and persist file deletions', async () => {
  const removed = ['foo.old/mustgo.ts', 'foo.old/deep/also.ts']
  const sibling = 'foo.older/keep.ts'
  const root = project({
    [removed[0]!]: 'export function CavendishDromedary() {}\n',
    [removed[1]!]: 'export const secondMarker = 1\n',
    [sibling]: 'export const zebra = 2\n',
    'keep.ts': "import { CavendishDromedary } from './foo.old/mustgo'\n",
  })
  const manager = IndexManager.getInstance(
    root,
    {
      semantic: { enabled: true, model: 'fixture' },
    },
    async (texts) => texts.map(() => [1, 0]),
  )
  expect(await manager.waitUntilReconciled()).toBe(true)
  const lookup = () => paths(manager.query('CavendishDromedary').results)
  expect(lookup()).toContain(removed[0]!)
  expect(paths(await manager.searchSemantic('fixture'))).toContain(removed[1]!)
  const route = () =>
    manager.query('', { mode: 'path', from: 'keep.ts', to: removed[0] }).results
  expect(route().length).toBeGreaterThan(0)
  rmSync(join(root, 'foo.old'), { recursive: true })
  manager.markPathsChanged({
    deletedPaths: ['foo.old'],
    complete: true,
    revision: 10,
  })
  const focused = Object.keys(manager.lookupFiles([...removed, sibling]))
  const semantic = await manager.searchSemantic('fixture')
  const immediately = lookup()
  const duringRefresh = route()
  expect(await manager.waitUntilReconciled()).toBe(true)
  expect(focused).toEqual([sibling])
  expect(paths(semantic).sort()).toEqual([sibling, 'keep.ts'])
  expect(immediately).not.toContain(removed[0]!)
  expect(duringRefresh).toEqual([])
  expect(manager.getSnapshot()?.updateStats?.deletedFiles).toEqual(
    [...removed].sort(),
  )
  expect(lookup()).not.toContain(removed[0]!)
  await closeIndexStorage(root)
  const restored = (await loadIndexGeneration(root))!
  expect(Object.keys(restored.files).sort()).toEqual([sibling, 'keep.ts'])
  expect(restored.freshness).toBe('verified')
  expect(paths(queryIndex(restored, 'CavendishDromedary'))).not.toContain(
    removed[0]!,
  )
  for (const file of removed) {
    expect(restored.parseData?.[file]).toBeUndefined()
    expect(restored.graph.nodes[`file:${file}`]).toBeUndefined()
    expect(
      Object.values(restored.queryData!.postings).some((hits) =>
        hits.includes(file),
      ),
    ).toBe(false)
  }
})

test('an older delete cannot erase a recreated file during coalescing or journal replay', async () => {
  const root = project({ 'keep.ts': 'export const zebra = 2\n' })
  const manager = IndexManager.getInstance(root)
  expect(await manager.waitUntilReconciled()).toBe(true)
  writeFileSync(
    join(root, 'test.ts'),
    'export function LycheeObservable() {}\n',
  )
  manager.markPathsChanged({
    changedPaths: ['test.ts'],
    complete: true,
    revision: 12,
  })
  manager.markPathsChanged({
    deletedPaths: ['test.ts'],
    complete: true,
    revision: 11,
  })
  expect(await manager.waitUntilReconciled()).toBe(true)
  expect(manager.getSnapshot()?.workspaceRevision).toBe(12)
  const cold = paths(
    queryIndex(await buildMetadataIndex(root), 'LycheeObservable'),
  )
  expect(cold).toEqual(['test.ts'])
  expect(paths(manager.query('LycheeObservable').results)).toEqual(cold)
  await closeIndexStorage(root)
  expect(
    paths(queryIndex((await loadIndexGeneration(root))!, 'LycheeObservable')),
  ).toEqual(cold)
})

test('late disjoint edits and deletes reconcile against disk without regressing the revision', async () => {
  const root = project({ 'keep.ts': 'export const stable = 1\n' })
  const manager = IndexManager.getInstance(root)
  expect(await manager.waitUntilReconciled()).toBe(true)
  manager.markPathsChanged({
    changedPaths: ['keep.ts'],
    complete: true,
    revision: '12',
  })
  expect(await manager.waitUntilReconciled()).toBe(true)
  writeFileSync(
    join(root, 'late.ts'),
    'export function PapayaObservable() {}\n',
  )
  manager.markPathsChanged({
    changedPaths: ['late.ts'],
    deletedPaths: ['keep.ts'],
    complete: true,
    revision: 9,
  })
  expect(await manager.waitUntilReconciled()).toBe(true)
  expect(manager.getSnapshot()?.workspaceRevision).toBe('12')
  expect(Object.keys(manager.getSnapshot()!.files).sort()).toEqual([
    'keep.ts',
    'late.ts',
  ])
  expect(manager.getSnapshot()?.indexedJournalCursor).toBe(2)
})

test('a recreated child survives a parent tombstone while missing siblings disappear', async () => {
  const root = project({
    'src/old.ts': 'export const gone = 1\n',
    'src/new.ts': 'export const before = 2\n',
    'keep.ts': 'export const stable = 3\n',
  })
  const manager = IndexManager.getInstance(root)
  expect(await manager.waitUntilReconciled()).toBe(true)
  rmSync(join(root, 'src'), { recursive: true })
  manager.markPathsChanged({
    deletedPaths: ['./src/'],
    complete: true,
    revision: '9',
  })
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/new.ts'), 'export const after = 4\n')
  manager.markPathsChanged({
    changedPaths: ['src/new.ts'],
    complete: true,
    revision: 10,
  })
  const focused = manager.lookupFiles(['src/old.ts', 'src/new.ts'])
  expect(await manager.waitUntilReconciled()).toBe(true)
  expect(focused).toEqual({})
  expect(manager.getSnapshot()?.workspaceRevision).toBe(10)
  expect(manager.getSnapshot()?.files['src/old.ts']).toBeUndefined()
  expect(manager.getSnapshot()?.files['src/new.ts']?.symbols).toContain('after')
})

test('a directory-only event discovers replacement children and drops old facts', async () => {
  const root = project({
    'src/before.ts': 'export const before = 1\n',
    'keep.ts': 'export const stable = 2\n',
  })
  const manager = IndexManager.getInstance(root)
  expect(await manager.waitUntilReconciled()).toBe(true)
  rmSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/after.ts'), 'export const after = 3\n')
  manager.markPathsChanged({
    changedPaths: ['src'],
    complete: true,
    revision: 12,
  })
  manager.markPathsChanged({
    deletedPaths: ['src'],
    complete: true,
    revision: 11,
  })
  expect(manager.lookupFiles(['src/before.ts'])).toEqual({})
  expect(await manager.waitUntilReconciled()).toBe(true)
  expect(manager.getSnapshot()?.workspaceRevision).toBe(12)
  expect(Object.keys(manager.getSnapshot()!.files).sort()).toEqual([
    'keep.ts',
    'src/after.ts',
  ])
  expect(manager.getSnapshot()?.updateStats?.hashedFiles).toBe(1)
})

test('cached code queries retain camel-case token boundaries', async () => {
  const root = project({
    'widget.ts': 'export const abacus = 1\n',
    'widgetmaker.ts': 'export const zebra = 2\n',
  })
  const manager = IndexManager.getInstance(root)
  expect(await manager.waitUntilReconciled()).toBe(true)
  const snapshot = manager.getSnapshot()!
  const camel = paths(queryIndex(snapshot, 'widgetMaker'))
  const flat = paths(queryIndex(snapshot, 'widgetmaker'))
  expect(camel).not.toEqual(flat)
  for (const query of [
    'widgetMaker',
    'widgetmaker',
    'widgetMaker',
    'widgetmaker',
  ]) {
    expect(paths(manager.query(query).results)).toEqual(
      query === 'widgetMaker' ? camel : flat,
    )
  }
})

test('explanations use the same live watch coverage as status after 24 hours', async () => {
  const root = project({ 'widget.ts': 'export const abacus = 1\n' })
  const manager = IndexManager.getInstance(root)
  expect(await manager.waitUntilReconciled()).toBe(true)
  const snapshot = manager.getSnapshot()!
  snapshot.lastFullReconciliationAt = Date.now() - 86_400_000
  const watch = {
    active: true,
    complete: true,
    uncoveredRoots: [],
    watchedDirectories: 1,
  }
  manager.setWatchCoverage(watch)
  const explain = () => manager.query('abacus', { mode: 'explain' })
  const healthy = explain()
  expect(healthy.status.stale).toBe(false)
  expect(healthy.status.refreshing).toBe(false)
  expect(healthy.results[0]?.explanation).toContain('(fresh)')
  manager.setWatchCoverage({
    ...watch,
    complete: false,
    uncoveredRoots: ['src'],
  })
  const uncovered = explain()
  expect(uncovered.status.stale).toBe(true)
  expect(uncovered.results[0]?.explanation).toContain('(stale)')
})
