import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createSourceIndex } from '@codebuff/indexer/source-index'
import { closeRepositoryIntelligenceV2Sessions } from '@codebuff/indexer/repository-service-client'
import { closeIndexStorage } from '@codebuff/indexer/durable-index-store'
import { getSystemProcessEnv } from '../utils/env'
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
    const source = createSourceIndex({root, config:{enabled:true},env:{...getSystemProcessEnv(), XDG_RUNTIME_DIR:temporary}})
    if (!(await source.reconcile())) throw new Error('Repository index did not reconcile')
    const query = await source.query('rememberedFeature')
    if (!query.results.some((result) => result.path === 'feature.ts' && result.symbols?.includes('rememberedFeature')))
      throw new Error('Packaged parser/query returned no feature')
    const stats = await source.status()
    await writeFile(path.join(root, 'feature.ts'), 'export function replacedFeature() {}\n')
    await source.changed({changedPaths:['feature.ts'], complete:true})
    const replacement = await source.query('replacedFeature')
    if (!replacement.results.some(row => row.symbols?.includes('replacedFeature')) ||
      replacement.snapshot?.snapshotId === query.snapshot?.snapshotId ||
      (await source.query('rememberedFeature')).results.some(row => row.symbols?.includes('rememberedFeature'))) {
      throw Error('Packaged source index failed to reconcile the edit')
    }
    const manifestPath = path.join(
      path.dirname(process.execPath),
      'repository-intelligence-manifest.json',
    )
    const requireNative =
      getSystemProcessEnv().OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE === '1'
    if (existsSync(manifestPath)) {
      const declared = JSON.parse(await readFile(manifestPath, 'utf8'))
      if (
        declared.backend === 'rust-sqlite' &&
        stats.backend !== 'rust-sqlite'
      ) {
        throw new Error('Bundled native service was not adopted')
      }
    } else if (requireNative && stats.backend !== 'rust-sqlite') {
      throw new Error(
        `Expected rust-sqlite backend when OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE=1, got ${stats.backend}`,
      )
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
        records: stats.totalIndexed,
        snapshot: replacement.snapshot?.snapshotId,
        memorySchemaVersion: memHealth.schemaVersion,
        visibilityRevision: memSummary.visibilityRevision,
      }),
    )
  } finally {
    await closeRepositoryIntelligenceV2Sessions(root)
    await closeIndexStorage(root)
    await rm(temporary, { recursive: true, force: true })
  }
}
