import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { IndexManager } from '@codebuff/indexer'
import {
  openIndexStorage,
  closeIndexStorage,
} from '@codebuff/indexer/durable-index-store'
import { BunSQLiteMemoryRepository } from './memory-v2/bun-sqlite-memory-repository'
import { initializeRepositoryIntelligenceNative } from './repository-intelligence-native'

/** Packaged backend + parser + normalized publication + six-layer Memory v8, without providers or user stores. */
export async function smokeRepositoryIntelligence(): Promise<void> {
  const temporary = await mkdtemp(
    path.join(tmpdir(), 'openbuff-intelligence-smoke-'),
  )
  const root = path.join(temporary, 'project')
  await mkdir(root)
  try {
    await writeFile(
      path.join(root, 'feature.ts'),
      'export function rememberedFeature() { return 42 }\n',
    )
    await initializeRepositoryIntelligenceNative({
      cacheRoot: path.join(temporary, 'native'),
    })
    const manager = IndexManager.getInstance(root)
    if (!(await manager.waitUntilReady(15_000, true)))
      throw new Error('Repository index did not reconcile')
    const query = manager.query('rememberedFeature')
    if (!query.results.some((result) => result.path === 'feature.ts'))
      throw new Error('Packaged parser/query returned no feature')
    const { store } = await openIndexStorage(root)
    const stats = await store.stats()
    const manifestPath = path.join(
      path.dirname(process.execPath),
      'repository-intelligence-manifest.json',
    )
    if (existsSync(manifestPath)) {
      const declared = JSON.parse(await readFile(manifestPath, 'utf8'))
      if (
        declared.backend === 'rust-sqlite' &&
        stats.backend !== 'rust-sqlite'
      ) {
        throw new Error('Bundled native service was not adopted')
      }
    }

    // Disposable six-layer Memory v8 smoke check (zero live operator store writes)
    const memOpened = await BunSQLiteMemoryRepository.open({
      repositoryRoot: root,
    })
    if (memOpened.status !== 'ok') {
      throw new Error(`Memory v8 smoke open failed: ${memOpened.error.message}`)
    }
    const memHealth = await memOpened.repository.kernelHealth()
    const memSummary = await memOpened.repository.getSixLayerStatusSummary({
      projectId: 'proj_smoke_intelligence_0001',
    })
    await memOpened.repository.close()
    if (memHealth.schemaVersion !== 8) {
      throw new Error(
        `Expected Memory schema v8, got ${memHealth.schemaVersion}`,
      )
    }

    console.log(
      JSON.stringify({
        smoke: 'repository intelligence ok',
        backend: stats.backend,
        files: query.results.length,
        records: stats.records,
        writes: stats.writes,
        memorySchemaVersion: memHealth.schemaVersion,
        visibilityRevision: memSummary.visibilityRevision,
      }),
    )
  } finally {
    await closeIndexStorage(root)
    await rm(temporary, { recursive: true, force: true })
  }
}
