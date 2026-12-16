import { afterAll, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, mkdir, symlink, writeFile, realpath } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createEmbeddedIndexStorage } from './embedded-storage'
import {
  openRepositoryIntelligenceV2Client,
  openRepositoryServiceStorage,
} from './repository-service-client'
import {
  ALL_CODE_MAP_LANGUAGES,
  ProducerRegistry,
} from './producer-registry'
import {
  LINEAR_RANKER_FEATURE_ORDER,
  computeLinearRankerChecksum,
  rollbackToFixedWeights,
  validateLinearRankerWeights,
} from './ranker-model'
import { buildMetadataIndex } from './metadata-indexer'
import { queryIndex } from './query'
import type { IndexStoragePort } from './storage-port'

const executable = path.resolve(
  import.meta.dir,
  '../../../rust/target/debug/openbuff-intelligence',
)
const root = await mkdtemp(path.join(tmpdir(), 'openbuff-port-'))
afterAll(() => rm(root, { recursive: true, force: true }))
const scope = { repositoryId: 'repo-a', worktreeId: 'worktree-a' }

async function contract(store: IndexStoragePort) {
  const missing = { scope, table: 'files', key: 'missing' }
  expect(await store.get(missing)).toBeNull()
  const first = await store.batch({
    checks: [{ ...missing, expectedVersion: null }],
    puts: [
      ...['a', 'b', 'c'].map((key) => ({
        scope,
        table: 'files',
        key,
        value: { path: key, unicode: '借入' },
      })),
      {
        scope: { ...scope, worktreeId: '@objects' },
        table: 'objects',
        key: 'blob',
        value: 'shared',
      },
    ],
  })
  expect(first.committed).toBe(true)
  const a = await store.get({ scope, table: 'files', key: 'a' })
  expect(a?.value).toEqual({ path: 'a', unicode: '借入' })
  expect(
    await store.get({
      scope: { ...scope, repositoryId: 'repo-b' },
      table: 'files',
      key: 'a',
    }),
  ).toBeNull()
  expect(
    await store.get({
      scope: { ...scope, worktreeId: 'worktree-b' },
      table: 'files',
      key: 'a',
    }),
  ).toBeNull()
  const failed = await store.batch({
    checks: [{ scope, table: 'files', key: 'a', expectedVersion: 'wrong' }],
    puts: [{ scope, table: 'files', key: 'z', value: 1 }],
  })
  expect(failed).toMatchObject({ committed: false, writes: 0 })
  expect(await store.get({ scope, table: 'files', key: 'z' })).toBeNull()
  const page = await store.query({
    scope,
    table: 'files',
    keys: ['0-missing', 'a', 'b', 'c'],
    limit: 2,
  })
  expect(page.records.map((r) => r.key)).toEqual(['a', 'b'])
  expect(page.cursor).toBe('b')
  expect(
    (
      await store.query({ scope, table: 'files', after: page.cursor, limit: 2 })
    ).records.map((r) => r.key),
  ).toEqual(['c'])
  const results = await Promise.all(
    [1, 2].map((value) =>
      store.batch({
        checks: [
          { scope, table: 'files', key: 'a', expectedVersion: a!.version },
        ],
        puts: [{ scope, table: 'files', key: 'a', value }],
      }),
    ),
  )
  expect(results.filter((r) => r.committed)).toHaveLength(1)
  expect((await store.stats()).records).toBe(4)
}

describe('repository storage port parity', () => {
  test('embedded SQLite supports scope isolation, paging and atomic CAS', async () => {
    const store = await createEmbeddedIndexStorage({
      directory: path.join(root, 'embedded'),
      identity: { ...scope, projectRoot: root },
    })
    try {
      await contract(store)
    } finally {
      await store.close()
    }
  })
  const requireNativeIntelligence =
    process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE === '1'
  test.skipIf(
    process.platform === 'win32' ||
      (!requireNativeIntelligence && !existsSync(executable)),
  )(
    'Rust supports the same contract and restart recovery',
    async () => {
      expect(existsSync(executable)).toBe(true)
      const directory = path.join(root, 'native')
      await mkdir(directory, { mode: 0o700 })
      let child = spawn(executable, ['--serve', directory], { stdio: 'ignore' })
      const wait = async () => {
        for (
          let i = 0;
          i < 100 && !existsSync(path.join(directory, 'service.sock'));
          i++
        )
          await new Promise((r) => setTimeout(r, 20))
      }
      let store: IndexStoragePort | undefined
      try {
        await wait()
        store = await openRepositoryServiceStorage({ directory, executable })
        await contract(store)
        await store.close()
        store = undefined
        child.kill()
        await new Promise<void>((resolve) =>
          child.once('exit', () => resolve()),
        )
        await rm(path.join(directory, 'service.sock'), { force: true })
        child = spawn(executable, ['--serve', directory], { stdio: 'ignore' })
        await wait()
        store = await openRepositoryServiceStorage({ directory, executable })
        expect((await store.stats()).records).toBe(4)
        expect(
          await store.get({
            scope: { ...scope, worktreeId: '@objects' },
            table: 'objects',
            key: 'blob',
          }),
        ).toMatchObject({ value: 'shared' })
      } finally {
        await store?.close()
        child.kill()
      }
    },
    15_000,
  )
  test('rejects a symlinked service directory before launch', async () => {
    await mkdir(path.join(root, 'target'), { mode: 0o700 })
    await symlink(path.join(root, 'target'), path.join(root, 'link'))
    await expect(
      openRepositoryServiceStorage({
        directory: path.join(root, 'link'),
        executable,
      }),
    ).rejects.toThrow('not private')
  })

  test.skipIf(!existsSync(executable) || process.platform === 'win32')(
    'v2 intelligence client executes reconcile, overlay mutations, explain, evidence, and zero full-graph hydrations',
    async () => {
      const svcDir = path.join(root, 'v2-svc')
      const wsDir = path.join(root, 'v2-ws')
      await mkdir(svcDir, { mode: 0o700 })
      await mkdir(path.join(wsDir, 'src'), { recursive: true })
      await writeFile(
        path.join(wsDir, 'src/router.ts'),
        'export function routeNativeQuery(input: string) { return input }\n// line 2\n// line 3\n',
      )
      const canonRoot = await realpath(wsDir)

      // Unknown mandatory capability fails closed during handshake
      await expect(
        openRepositoryIntelligenceV2Client({
          directory: svcDir,
          executable,
          canonicalRoot: canonRoot,
          repositoryId: 'repo-v2',
          worktreeId: 'wt-v2',
          mandatoryCapabilities: ['nonexistent_v99_cap'],
        }),
      ).rejects.toThrow(/Unknown mandatory capability/i)

      const client = await openRepositoryIntelligenceV2Client({
        directory: svcDir,
        executable,
        canonicalRoot: canonRoot,
        repositoryId: 'repo-v2',
        worktreeId: 'wt-v2',
      })
      try {
        const rec = await client.reconcile()
        expect(rec.committed).toBe(true)
        expect(rec.generation).toBe(1)

        // Explain query returns provenance without hydrating full graph
        const q1 = (await client.query({
          mode: 'explain',
          query: 'routeNativeQuery',
          limit: 5,
        })) as any
        expect(q1.results[0].path).toBe('src/router.ts')
        expect(q1.results[0].explain.eligibility).toBe('admitted')
        expect(q1.results[0].explain.fusedScore).toBeGreaterThan(0)

        // Lazy paginated evidence read
        const ev = (await client.readEvidence({
          path: 'src/router.ts',
          startLine: 1,
          maxLines: 2,
        })) as any
        expect(ev.snippet).toContain('routeNativeQuery')
        expect(ev.nextStartLine).toBe(3)

        // Unsaved editor draft isolated to matching client/buffer
        await client.applyMutations({
          editorDrafts: [
            {
              bufferId: 'buf-1',
              path: 'src/router.ts',
              revision: 1,
              content: 'export function draftOnlyHandler() {}\n',
            },
          ],
        })
        const normalQ = (await client.query({
          mode: 'search',
          query: 'draftOnlyHandler',
        })) as any
        expect(normalQ.results).toHaveLength(0)

        const admittedDraftQ = (await client.query({
          mode: 'search',
          query: 'draftOnlyHandler',
          editorOverlay: {
            clientId: `ts-cli-${process.pid}`,
            activeBufferIds: ['buf-1'],
          },
        })) as any
        expect(admittedDraftQ.results[0].path).toBe('src/router.ts')

        // Watch health & status confirm zero full-graph hydrations on both client and daemon!
        const status = (await client.getStatus()) as any
        expect(status.metrics.fullGraphHydrations).toBe(0)
        expect(client.clientMetrics().fullGraphHydrations).toBe(0)

        await client.shutdown()
      } finally {
        await client.close()
      }
    },
    15_000,
  )

  test.skipIf(
    process.platform === 'win32' ||
      (!requireNativeIntelligence && !existsSync(executable)),
  )(
    'a restarted v2 service restores the graph once and serves warm queries from it',
    async () => {
      const directory = path.join(root, 'restart')
      const canonicalRoot = await realpath(await mkdtemp(path.join(root, 'ws-')))
      const options = { directory, executable, canonicalRoot, ...scope }
      await writeFile(path.join(canonicalRoot, 'dep.ts'), 'export const value = 42')
      await writeFile(path.join(canonicalRoot, 'main.ts'), "import './dep'")
      const first = await openRepositoryIntelligenceV2Client(options)
      let restarts: number
      let socket: string
      try {
        expect((await first.reconcile()).committed).toBe(true)
        const status = await first.getStatus()
        expect(status.metrics).toMatchObject({ fullGraphHydrations: 0 })
        restarts = Number((status.metrics as Record<string, unknown>).restartCount)
        socket = path.join(String(status.stateDir), 'service.sock')
        expect(existsSync(socket)).toBe(true)
      } finally {
        await first.shutdown().finally(() => first.close())
      }
      const deadline = performance.now() + 5000
      while (existsSync(socket) && performance.now() < deadline) await Bun.sleep(20)
      expect(existsSync(socket)).toBe(false)

      const reopened = await openRepositoryIntelligenceV2Client(options)
      try {
        await reopened.lookupFiles({ paths: ['main.ts'] })
        expect((await reopened.getStatus()).metrics).toMatchObject({
          restartCount: restarts + 1,
          fullGraphHydrations: 0,
        })
        for (let i = 0; i < 2; i++) {
          const result = await reopened.query({ mode: 'neighbors', target: 'main.ts' })
          expect(result.outgoing).toEqual(['dep.ts'])
          expect((await reopened.getStatus()).metrics).toMatchObject({
            fullGraphHydrations: 1,
          })
        }
        expect(reopened.clientMetrics().fullGraphHydrations).toBe(0)
      } finally {
        await reopened.shutdown().finally(() => reopened.close())
      }
    },
    15_000,
  )

  test('ProducerRegistry enforces host approval, generation basis, stale SCIP purge, and 12-language coverage', () => {
    const registry = new ProducerRegistry({
      installedBinaries: new Set(['scip-typescript', 'rust-analyzer']),
    })
    const caps = registry.advertiseCapabilities()
    expect(caps.length).toBe(ALL_CODE_MAP_LANGUAGES.length)
    expect(caps.find((c) => c.language === 'typescript')?.activeTier).toBe('precise')
    expect(caps.find((c) => c.language === 'rust')?.activeTier).toBe('precise')
    expect(caps.find((c) => c.language === 'python')?.activeTier).toBe('structural')

    const sig1 = registry.advanceProjectBasis({
      projectRoot: '/repo',
      generation: 1,
      sourceDigest: 'sha256:g1',
      invalidatedPaths: [],
    })
    expect(sig1.aborted).toBe(false)

    // Unapproved project-local binary is rejected
    expect(
      registry.adoptPreciseEdges({
        projectRoot: '/repo',
        generation: 1,
        sourceDigest: 'sha256:g1',
        language: 'typescript',
        fromProjectConfiguredTool: true,
        hostApproved: false,
        edges: [{ from: 'src/a.ts', to: 'src/b.ts', type: 'references', weight: 0.9 }],
      }).accepted,
    ).toBe(false)

    // Matching approved generation succeeds
    expect(
      registry.adoptPreciseEdges({
        projectRoot: '/repo',
        generation: 1,
        sourceDigest: 'sha256:g1',
        language: 'typescript',
        edges: [{ from: 'src/a.ts', to: 'src/b.ts', type: 'references', weight: 0.9 }],
      }).accepted,
    ).toBe(true)
    expect(registry.getPreciseEdgesForFile('/repo', 'src/a.ts')).toHaveLength(1)

    // Advancing generation cancels sig1 and purges invalidated precise edges
    registry.advanceProjectBasis({
      projectRoot: '/repo',
      generation: 2,
      sourceDigest: 'sha256:g2',
      invalidatedPaths: ['src/a.ts'],
    })
    expect(sig1.aborted).toBe(true)
    expect(registry.getPreciseEdgesForFile('/repo', 'src/a.ts')).toHaveLength(0)
    registry.dispose()
  })

  test('LinearRankerWeights checksum validation, explain provenance, and 1-step fixed rollback', async () => {
    const ws = path.join(root, 'rank-ws')
    await mkdir(path.join(ws, 'src'), { recursive: true })
    await writeFile(
      path.join(ws, 'src/alpha.ts'),
      'export function alphaTarget() { return 1 }\n',
    )
    const idx = await buildMetadataIndex(ws)
    const baseModel = {
      version: 'linear-v1',
      featureOrder: [...LINEAR_RANKER_FEATURE_ORDER],
      weights: [1.2, 0.5, 0.4, 0.3, 0.2, 0.3, 0.2, 0.1],
      bias: 0,
      means: [0, 0, 0, 0, 0, 0, 0, 0],
      stds: [1, 1, 1, 1, 1, 1, 1, 1],
      trainingDigest: 'sha256:dev-split',
    }
    const model = {
      ...baseModel,
      checksumSha256: computeLinearRankerChecksum(baseModel),
    }
    expect(validateLinearRankerWeights(model)).toBe(true)
    expect(
      validateLinearRankerWeights({ ...model, checksumSha256: 'tampered' }),
    ).toBe(false)

    const explained = queryIndex(idx, 'alphaTarget', {
      mode: 'explain',
      linearRanker: model,
    })
    expect(explained[0]?.provenance?.fusionMode).toBe('rrf+linear:linear-v1')
    expect(explained[0]?.provenance?.eligibility).toBe('admitted')

    const rolledBack = queryIndex(idx, 'alphaTarget', {
      mode: 'explain',
      linearRanker: rollbackToFixedWeights(),
    })
    expect(rolledBack[0]?.provenance?.fusionMode).toBe('fixed-lexical-graph')
  })
})
