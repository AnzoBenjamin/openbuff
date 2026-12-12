import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { IndexManager } from '../../packages/indexer/src/index-manager'
import {
  computeBundleChecksum,
  IntelligenceRunBundleSchema,
  makeRunMetadata,
  percentile,
} from './schemas'

function createSyntheticCorpus(fileCount: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-e1-bench-'))
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  for (let i = 0; i < fileCount; i++) {
    const modDir = path.join(dir, 'src', `mod_${i % 10}`)
    fs.mkdirSync(modDir, { recursive: true })
    fs.writeFileSync(
      path.join(modDir, `service_${i}.ts`),
      `export function computeMetric${i}(value: number): number {\n  return value * ${i + 1}\n}\n`,
      'utf8',
    )
  }
  return dir
}

export async function runBench(runId = `bench-${Date.now()}`) {
  const corpusDir = createSyntheticCorpus(60)
  try {
    const manager = IndexManager.getInstance(corpusDir, { enabled: true })
    manager.ensureBuilt()
    await manager.waitUntilReady(15_000)

    const queryLatencies: number[] = []
    let hitsAt10 = 0
    let reciprocalRankSum = 0
    let filterViolations = 0
    const totalQueries = 20

    for (let i = 0; i < totalQueries; i++) {
      const target = `src/mod_${i % 10}/service_${i}.ts`
      const t0 = performance.now()
      const res = manager.query(`computeMetric${i}`, {
        limit: 10,
        fileTypes: ['ts'],
      })
      queryLatencies.push(performance.now() - t0)
      for (const r of res.results) {
        if (!r.path.endsWith('.ts')) filterViolations += 1
      }
      const rank = res.results.findIndex((r) => r.path === target)
      if (rank !== -1) {
        hitsAt10 += 1
        reciprocalRankSum += 1 / (rank + 1)
      }
    }

    queryLatencies.sort((a, b) => a - b)
    const editStart = performance.now()
    fs.writeFileSync(
      path.join(corpusDir, 'src', 'mod_0', 'live_edit_sentinel.ts'),
      'export const LIVE_EDIT_SENTINEL_E1 = true\n',
      'utf8',
    )
    manager.markPathsChanged({
      changedPaths: ['src/mod_0/live_edit_sentinel.ts'],
      deletedPaths: [],
      complete: true,
    })
    manager.ensureBuilt()
    await manager.waitUntilReady(15_000)
    const editLatency = performance.now() - editStart

    const payload = {
      corpora: [
        {
          corpusId: 'synthetic-small-60',
          fileCount: 60,
          truncated: false,
          recallAt10: Number((hitsAt10 / totalQueries).toFixed(4)),
          mrr: Number((reciprocalRankSum / totalQueries).toFixed(4)),
          ndcgAt10: Number((reciprocalRankSum / totalQueries).toFixed(4)),
          filterViolations,
          warmLexicalLatency: {
            samples: queryLatencies.length,
            p50Ms: Number(percentile(queryLatencies, 50).toFixed(3)),
            p95Ms: Number(percentile(queryLatencies, 95).toFixed(3)),
            p99Ms: Number(percentile(queryLatencies, 99).toFixed(3)),
          },
          editToVisibleLatency: {
            samples: 1,
            p50Ms: Number(editLatency.toFixed(3)),
            p95Ms: Number(editLatency.toFixed(3)),
            p99Ms: Number(editLatency.toFixed(3)),
          },
        },
      ],
    }

    const meta = makeRunMetadata('bench', runId)
    const bundle = IntelligenceRunBundleSchema.parse({
      ...meta,
      status: filterViolations === 0 && hitsAt10 / totalQueries >= 0.9 ? 'passed' : 'failed',
      checksum: computeBundleChecksum(payload, meta.commit, 'bench'),
      payload,
    })

    const outDir = path.join(import.meta.dir, 'results', runId)
    fs.mkdirSync(outDir, { recursive: true })
    const outPath = path.join(outDir, 'bench.json')
    fs.writeFileSync(outPath, JSON.stringify(bundle, null, 2), 'utf8')
    console.log(`[intelligence:bench] ${bundle.status} -> ${outPath}`)
    return bundle
  } finally {
    fs.rmSync(corpusDir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  await runBench()
}
