import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { z } from 'zod'

import { createSeededRng } from './schemas'

// Preserve the original E1 eight-cluster input and disjoint query draw. The
// fixture tests ANN accuracy only, independent of embedding provider quality.
export function measureVectorRecall(repoRoot: string, release: boolean) {
  const seed = 20260808
  const rng = createSeededRng(seed)
  const dimension = 16
  const normalize = (v: number[]) => {
    const norm = Math.sqrt(v.reduce((sum, x) => sum + x * x, 0))
    return v.map((x) => x / norm)
  }
  const centers = Array.from({ length: 8 }, () =>
    normalize(Array.from({ length: dimension }, () => rng() * 2 - 1)),
  )
  function draw(count: number, radius: number) {
    return Array.from({ length: count }, (_, i) =>
      normalize(
        centers[i % centers.length]!.map((c) => c + (rng() * 2 - 1) * radius),
      ),
    )
  }
  const items = draw(240, 0.18)
  const queries = draw(24, 0.12)
  const result = spawnSync(
    'cargo',
    [
      'run',
      '--quiet',
      '--locked',
      '--offline',
      ...(release ? ['--release'] : []),
      '--manifest-path',
      path.join(repoRoot, 'rust/Cargo.toml'),
      '-p',
      'openbuff-intelligence-core',
      '--example',
      'e1_vector_recall',
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      input: JSON.stringify({ items, queries }),
      timeout: 120_000,
    },
  )
  if (result.error || result.status !== 0) {
    throw new Error(
      `Rust HNSW measurement unavailable: ${result.error?.message ?? result.stderr}`,
    )
  }
  const overlaps = z
    .array(z.number().int().min(0).max(10))
    .length(queries.length)
    .parse(JSON.parse(result.stdout))
  return {
    implementation: 'openbuff-intelligence-core::HnswSegment',
    oracle: 'exhaustive_search',
    fixture: 'e1-clusters-v1',
    seed,
    dimension,
    items: items.length,
    queries: queries.length,
    efSearch: 64,
    overlaps,
    recallAt10:
      overlaps.reduce((sum, hits) => sum + hits, 0) / (10 * queries.length),
  }
}
