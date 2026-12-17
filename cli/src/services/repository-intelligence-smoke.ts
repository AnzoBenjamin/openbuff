import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  createSourceIndex,
  type OwnedSourceIndex,
} from '@codebuff/indexer/source-index'
import { closeRepositoryIntelligenceV2Sessions } from '@codebuff/indexer/repository-service-client'
import { closeIndexStorage } from '@codebuff/indexer/durable-index-store'
import { getCliEnv, getSystemProcessEnv } from '../utils/env'
import { BunSQLiteMemoryRepository } from './memory-v2/bun-sqlite-memory-repository'
import { initializeRepositoryIntelligenceNative } from './repository-intelligence-native'

/** Packaged native query/edit/delete/reopen and Memory v8, without providers or user stores. */
export async function smokeRepositoryIntelligence(): Promise<void> {
  const temporary = await mkdtemp(
    path.join(tmpdir(), 'openbuff-intelligence-smoke-'),
  )
  const root = path.join(temporary, 'project')
  await mkdir(root)
  let source: OwnedSourceIndex | undefined
  try {
    await writeFile(
      path.join(root, 'feature.ts'),
      'export function rememberedFeature() { return 42 }\n',
    )
    await initializeRepositoryIntelligenceNative({
      cacheRoot: path.join(temporary, 'native'),
    })
    const sourceOptions = {
      root,
      config: { enabled: true },
      env: { ...getSystemProcessEnv(), XDG_RUNTIME_DIR: temporary },
    }
    source = createSourceIndex(sourceOptions)
    if (!(await source.reconcile()))
      throw new Error('Repository index did not reconcile')
    const query = await source.query('rememberedFeature')
    if (
      !query.results.some(
        (result) =>
          result.path === 'feature.ts' &&
          result.symbols?.includes('rememberedFeature'),
      )
    ) {
      throw new Error('Packaged parser/query returned no feature')
    }
    const stats = await source.status()
    await writeFile(
      path.join(root, 'feature.ts'),
      'export function replacedFeature() {}\n',
    )
    await source.changed({ changedPaths: ['feature.ts'], complete: true })
    const replacement = await source.query('replacedFeature')
    if (
      !replacement.results.some((row) =>
        row.symbols?.includes('replacedFeature'),
      ) ||
      replacement.snapshot?.snapshotId === query.snapshot?.snapshotId ||
      (await source.query('rememberedFeature')).results.some((row) =>
        row.symbols?.includes('rememberedFeature'),
      )
    ) {
      throw new Error('Packaged source index failed to reconcile the edit')
    }
    await rm(path.join(root, 'feature.ts'))
    await source.changed({ changedPaths: ['feature.ts'], complete: true })
    if (
      (await source.query('replacedFeature')).results.some(
        (row) => row.path === 'feature.ts',
      )
    ) {
      throw new Error('Packaged source index retained a deleted file')
    }
    await source.close()
    source = createSourceIndex(sourceOptions)
    if (
      (await source.query('replacedFeature')).results.some(
        (row) => row.path === 'feature.ts',
      )
    ) {
      throw new Error(
        'Packaged source index restored deleted content after reopening',
      )
    }
    const manifestPath = path.join(
      path.dirname(process.execPath),
      'repository-intelligence-manifest.json',
    )
    const requireNative =
      getCliEnv().CODEBUFF_IS_BINARY === 'true' ||
      getSystemProcessEnv().OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE === '1'
    const declared = existsSync(manifestPath)
      ? JSON.parse(await readFile(manifestPath, 'utf8'))
      : undefined
    if (
      (requireNative || declared?.backend === 'rust-sqlite') &&
      stats.backend !== 'rust-sqlite'
    ) {
      throw new Error(
        `Bundled native service was not adopted; got ${stats.backend}`,
      )
    }

    const memOpened = await BunSQLiteMemoryRepository.open({
      repositoryRoot: root,
    })
    if (memOpened.status !== 'ok')
      throw new Error(`Memory v8 smoke open failed: ${memOpened.error.message}`)
    const memHealth = await memOpened.repository.kernelHealth()
    const memSummary = await memOpened.repository.getSixLayerStatusSummary({
      projectId: 'proj_smoke_intelligence_0001',
    })
    await memOpened.repository.close()
    if (memHealth.schemaVersion !== 8)
      throw new Error(
        `Expected Memory schema v8, got ${memHealth.schemaVersion}`,
      )
    console.log(
      JSON.stringify({
        smoke: 'repository intelligence ok',
        backend: stats.backend,
        files: query.results.length,
        records: stats.totalIndexed,
        snapshot: replacement.snapshot?.snapshotId,
        edit: true,
        delete: true,
        reopen: true,
        memorySchemaVersion: memHealth.schemaVersion,
        visibilityRevision: memSummary.visibilityRevision,
      }),
    )
  } finally {
    await source?.close()
    await closeRepositoryIntelligenceV2Sessions(root)
    await closeIndexStorage(root)
    await rm(temporary, { recursive: true, force: true })
  }
}
