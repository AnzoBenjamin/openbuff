import fs from 'node:fs'
import path from 'node:path'

import { loadProviderConfigSync } from '@openbuff/sdk'

import {
  computeBundleChecksum,
  IntelligenceRunBundleSchema,
  makeRunMetadata,
} from './schemas'

function detectConfiguredProviders(): {
  hasProviders: boolean
  providerIds: string[]
} {
  try {
    const loaded = loadProviderConfigSync()
    const providers = loaded?.config?.providers ?? {}
    const providerIds = Object.keys(providers).filter(
      (id) => providers[id] != null,
    )
    return {
      hasProviders: providerIds.length > 0,
      providerIds,
    }
  } catch {
    return { hasProviders: false, providerIds: [] }
  }
}

export function runPaired(
  runId = `paired-${Date.now()}`,
  args: string[] = process.argv.slice(2),
) {
  const optedIn = args.includes('--opt-in')
  const { hasProviders, providerIds } = detectConfiguredProviders()

  const meta = makeRunMetadata('paired', runId)
  if (!optedIn || !hasProviders) {
    const payload = {
      optedIn,
      hasConfiguredProviders: hasProviders,
      providerIds,
      completedPairs: 0,
      requiredRepos: 30,
      requiredTasks: 300,
      seedsPerTask: 3,
      bootstrapDraws: 10_000,
    }
    const bundle = IntelligenceRunBundleSchema.parse({
      ...meta,
      status: 'incomplete',
      reason: !optedIn
        ? 'missing-opt-in-flag'
        : 'no-configured-byok-providers',
      checksum: computeBundleChecksum(payload, meta.commit, 'paired'),
      payload,
    })
    const outDir = path.join(import.meta.dir, 'results', runId)
    fs.mkdirSync(outDir, { recursive: true })
    const outPath = path.join(outDir, 'paired.json')
    fs.writeFileSync(outPath, JSON.stringify(bundle, null, 2), 'utf8')
    console.log(`[intelligence:paired] incomplete (${bundle.reason}) -> ${outPath}`)
    return bundle
  }

  const payload = {
    optedIn: true,
    hasConfiguredProviders: true,
    providerIds,
    completedPairs: 0,
    requiredRepos: 30,
    requiredTasks: 300,
    seedsPerTask: 3,
    bootstrapDraws: 10_000,
  }
  const bundle = IntelligenceRunBundleSchema.parse({
    ...meta,
    status: 'incomplete',
    reason: 'held-out-corpus-not-mounted',
    checksum: computeBundleChecksum(payload, meta.commit, 'paired'),
    payload,
  })
  const outDir = path.join(import.meta.dir, 'results', runId)
  fs.mkdirSync(outDir, { recursive: true })
  const outPath = path.join(outDir, 'paired.json')
  fs.writeFileSync(outPath, JSON.stringify(bundle, null, 2), 'utf8')
  console.log(`[intelligence:paired] incomplete (${bundle.reason}) -> ${outPath}`)
  return bundle
}

if (import.meta.main) {
  runPaired()
}
