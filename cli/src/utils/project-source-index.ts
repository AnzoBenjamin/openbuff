import path from 'node:path'
import {
  createSourceIndex,
  type OwnedSourceIndex,
  type SourceIndexController,
} from '@codebuff/indexer/source-index'
import { closeIndexStorage } from '@codebuff/indexer/durable-index-store'
import { createConfiguredEmbedder, loadProviderConfigSync } from '@openbuff/sdk'
import { getProjectRoot } from '../project-files'
import { getSystemProcessEnv } from './env'
import { startIndexMaintenance } from './index-maintenance'
import {
  ensureIndexWorkspaceWatcher,
  stopIndexWorkspaceWatcher,
} from './index-workspace-watcher'

interface ProjectIndex {
  source: OwnedSourceIndex
  key: string
  cacheDir?: string
  stop?: () => void
}
const indexes = new Map<string, ProjectIndex>()
let remote = false

export function setRemoteIndexView(value: boolean) {
  remote = value
}

/** Resolve one local view for the SDK, status chip, commands and startup. */
export function getProjectSourceIndex(
  root = getProjectRoot(),
): SourceIndexController | undefined {
  if (remote) return
  root = path.resolve(root)
  const { indexing: config, intelligence } = loadProviderConfigSync().config
  const current = indexes.get(root)
  const env = getSystemProcessEnv()
  const key = JSON.stringify([
    config,
    intelligence,
    env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET,
    env.OPENBUFF_INTELLIGENCE_BINARY,
    env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE,
  ])
  if (current && current.key === key) return current.source
  if (current) {
    indexes.delete(root)
    current.stop?.()
    stopIndexWorkspaceWatcher(root)
    void current.source.close().catch(() => {})
  }
  if (config.enabled === false) return
  const embedder =
    config.semantic?.enabled && config.semantic.model
      ? (createConfiguredEmbedder(config.semantic.model) ?? undefined)
      : undefined
  const source = createSourceIndex({
    root,
    config,
    intelligence,
    env: { ...env },
    embedder,
  })
  indexes.set(root, { key, source, cacheDir: config.cacheDir })
  return source
}

export async function startProjectIndex(root: string) {
  const source = getProjectSourceIndex(root)
  if (!source) return
  const manager = await source.embedded()
  const current = indexes.get(source.root)
  if (current?.source !== source || current.stop) return
  if (manager) {
    manager.ensureBuilt()
    current.stop = startIndexMaintenance(manager)
    ensureIndexWorkspaceWatcher({
      projectRoot: source.root,
      config: loadProviderConfigSync().config.indexing,
      manager,
    })
  } else {
    await source.reconcile()
  }
}

export async function closeProjectSourceIndex(root: string) {
  root = path.resolve(root)
  const current = indexes.get(root)
  indexes.delete(root)
  current?.stop?.()
  stopIndexWorkspaceWatcher(root)
  if (current) {
    await current.source.close()
    await closeIndexStorage(root, current.cacheDir)
  }
}
