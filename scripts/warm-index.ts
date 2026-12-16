#!/usr/bin/env bun
// Build a project's configured index without holding its interactive terminal.
import { resolve } from 'node:path'

import { createSourceIndex } from '../packages/indexer/src/source-index'
import { closeRepositoryIntelligenceV2Sessions } from '../packages/indexer/src/repository-service-client'
import { closeIndexStorage } from '../packages/indexer/src/durable-index-store'
import { createConfiguredEmbedder } from '../sdk/src/impl/embeddings'
import { loadProviderConfigSync } from '../sdk/src/provider-config'

const root = resolve(process.argv[2] ?? process.cwd())
process.chdir(root)
const { indexing: config, intelligence } = loadProviderConfigSync().config
const configured =
  config.semantic?.enabled && config.semantic.model
    ? createConfiguredEmbedder(config.semantic.model)
    : null
if (config.enabled === false || !configured) {
  throw new Error(
    'Enable indexing.semantic and configure a routable embedding model before warming vectors.',
  )
}
let count = 0
const embed = Object.assign(
  async (texts: string[]) => {
    const vectors = await configured(texts)
    count += texts.length
    console.log(`Embedded ${count} inputs this run`)
    return vectors
  },
  { cacheKey: configured.cacheKey, maxBatchSize: configured.maxBatchSize },
)
const source = createSourceIndex({root, config, intelligence, embedder:embed})
console.log(`Warming ${root} with ${config.semantic?.model}`)
try {
  const manager = await source.embedded()
  const deadline = Date.now() + 6 * 60 * 60 * 1_000
  if (manager) {
    await manager.waitUntilReady(deadline - Date.now())
  } else {
    if (!(await source.reconcile())) throw Error('Source reconciliation failed')
    while (await source.warmVectors()) {
      if (Date.now() >= deadline) throw Error('Vector warming deadline reached')
    }
  }
  const status = await source.status()
  console.log(JSON.stringify(status, null, 2))
  if (!status.ready || status.semantic !== 'ready' || status.semanticSkippedFiles) process.exitCode = 1
} finally {
  await Promise.all([closeRepositoryIntelligenceV2Sessions(root),closeIndexStorage(root,config.cacheDir)])
}
