import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import {
  computeBundleChecksum,
  IntelligenceRunBundleSchema,
  makeRunMetadata,
} from './schemas'

export function runContracts(runId = `contracts-${Date.now()}`) {
  const repoRoot = path.resolve(import.meta.dir, '../..')
  const start = performance.now()
  const proc = spawnSync(
    'bun',
    [
      '--no-env-file',
      'test',
      '--isolate',
      './evals/repository-intelligence/reproductions.test.ts',
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  )
  const durationMs = performance.now() - start
  const passed = proc.status === 0

  const payload = {
    cases: [
      {
        caseId: 'reproductions-suite',
        backend: 'ts-sqlite' as const,
        passed,
        durationMs: Number(durationMs.toFixed(2)),
        ...(passed ? {} : { error: (proc.stderr || proc.stdout).slice(0, 1000) }),
      },
    ],
  }

  const meta = makeRunMetadata('contracts', runId)
  const bundle = IntelligenceRunBundleSchema.parse({
    ...meta,
    status: passed ? 'passed' : 'failed',
    checksum: computeBundleChecksum(payload, meta.commit, 'contracts'),
    payload,
  })

  const outDir = path.join(import.meta.dir, 'results', runId)
  fs.mkdirSync(outDir, { recursive: true })
  const outPath = path.join(outDir, 'contracts.json')
  fs.writeFileSync(outPath, JSON.stringify(bundle, null, 2), 'utf8')
  console.log(`[intelligence:contracts] ${bundle.status} -> ${outPath}`)
  if (!passed) process.exit(1)
  return bundle
}

if (import.meta.main) {
  runContracts()
}
