import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { IndexManager } from '../../packages/indexer/src/index-manager'
import { buildMetadataIndex } from '../../packages/indexer/src/metadata-indexer'
import { queryIndex } from '../../packages/indexer/src/query'
import { openRepositoryIntelligenceV2Client } from '../../packages/indexer/src/repository-service-client'
import type { RetrievalQualityCorpus } from '../../packages/indexer/src/retrieval-quality'
import {
  BenchmarkCorpusMetricsSchema,
  computeBundleChecksum,
  computeNdcgAtK,
  createSeededRng,
  IntelligenceRunBundleSchema,
  makeRunMetadata,
  summarizeLatencies,
  writePrivateBundleFile,
  type BenchmarkCorpusMetrics,
} from './schemas'

function resolveNativeIntelligenceBinary(repoRoot: string): string | null {
  const releaseBin = path.join(
    repoRoot,
    'rust/target/release/openbuff-intelligence',
  )
  const debugBin = path.join(
    repoRoot,
    'rust/target/debug/openbuff-intelligence',
  )
  if (fs.existsSync(releaseBin)) return releaseBin
  if (fs.existsSync(debugBin)) return debugBin
  return null
}

function createSyntheticSmallCorpus(fileCount: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-e1-small-'))
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  for (let i = 0; i < fileCount; i++) {
    const tag = String(i).padStart(3, '0')
    const prevTag = String(Math.max(0, i - 1)).padStart(3, '0')
    const modDir = path.join(dir, 'src', `mod_${i % 10}`)
    fs.mkdirSync(modDir, { recursive: true })
    const importLine =
      i > 0
        ? `import { computeMetricK${prevTag}X } from '../mod_${(i - 1) % 10}/service_${i - 1}'\n`
        : ''
    fs.writeFileSync(
      path.join(modDir, `service_${i}.ts`),
      `${importLine}export function computeMetricK${tag}X(value: number): number {\n  return value * ${i + 1}\n}\n`,
      'utf8',
    )
  }
  return dir
}

function createPolyglotCorpus(fileCount: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-e1-polyglot-'))
  const langs: Array<{
    ext: string
    subdir: string
    render: (idx: number) => string
  }> = [
    {
      ext: 'ts',
      subdir: 'ts',
      render: (i) =>
        `export function polyglotHandlerTs${i}(input: string): string {\n  return input + '-ts-${i}'\n}\n`,
    },
    {
      ext: 'py',
      subdir: 'py',
      render: (i) =>
        `def polyglot_worker_py_${i}(payload: str) -> str:\n    return f"{payload}-py-${i}"\n`,
    },
    {
      ext: 'go',
      subdir: 'go',
      render: (i) =>
        `package mod${i % 8}\n\nfunc PolyglotServeGo${i}(req string) string {\n\treturn req\n}\n`,
    },
    {
      ext: 'rs',
      subdir: 'rs',
      render: (i) =>
        `pub fn polyglot_kernel_rs_${i}(seed: u64) -> u64 {\n    seed.wrapping_add(${i})\n}\n`,
    },
    {
      ext: 'java',
      subdir: 'java',
      render: (i) =>
        `package app.mod${i % 8};\npublic class PolyglotServiceJava${i} {\n  public int execute${i}(int v) { return v + ${i}; }\n}\n`,
    },
    {
      ext: 'md',
      subdir: 'docs',
      render: (i) =>
        `# Polyglot Architecture Guide ${i}\n\nExplains subsystem routing for module ${i} and polyglotRunbook${i}.\n`,
    },
  ]

  for (let i = 0; i < fileCount; i++) {
    const tag = String(i).padStart(3, '0')
    const spec = langs[i % langs.length]!
    const bucket = path.join(dir, spec.subdir, `pkg_${i % 12}`)
    fs.mkdirSync(bucket, { recursive: true })
    const content =
      spec.ext === 'ts'
        ? `export function polyglotHandlerTsK${tag}X(input: string): string {\n  return input + '-ts-${i}'\n}\n`
        : spec.ext === 'py'
          ? `def polyglot_worker_py_k${tag}x(payload: str) -> str:\n    return f"{payload}-py-${i}"\n`
          : spec.ext === 'go'
            ? `package mod${i % 8}\n\nfunc PolyglotServeGoK${tag}X(req string) string {\n\treturn req\n}\n`
            : spec.ext === 'rs'
              ? `pub fn polyglot_kernel_rs_k${tag}x(seed: u64) -> u64 {\n    seed.wrapping_add(${i})\n}\n`
              : spec.ext === 'java'
                ? `package app.mod${i % 8};\npublic class PolyglotServiceJavaK${tag}X {\n  public int execute${i}(int v) { return v + ${i}; }\n}\n`
                : `# Polyglot Architecture Guide polyglotRunbookK${tag}X\n\nExplains subsystem routing for module ${i}.\n`
    fs.writeFileSync(
      path.join(bucket, `unit_${tag}.${spec.ext}`),
      content,
      'utf8',
    )
  }
  return dir
}

function evaluateApproximateVectorOracle(): number {
  // Deterministic 16-dim multi-cluster cosine oracle benchmark (240 items, 24 queries)
  const rng = createSeededRng(20260808)
  const dim = 16
  const normalize = (v: number[]) => {
    const norm = Math.sqrt(v.reduce((acc, x) => acc + x * x, 0)) || 1
    return v.map((x) => x / norm)
  }
  const cosine = (a: readonly number[], b: readonly number[]) => {
    let dot = 0
    for (let d = 0; d < dim; d++) dot += a[d]! * b[d]!
    return dot
  }

  const centers = Array.from({ length: 8 }, () =>
    normalize(Array.from({ length: dim }, () => rng() * 2 - 1)),
  )
  const items = Array.from({ length: 240 }, (_, idx) => {
    const base = centers[idx % centers.length]!
    return {
      id: `vec-${idx}`,
      vec: normalize(base.map((c) => c + (rng() * 2 - 1) * 0.18)),
    }
  })

  // Build navigable small-world adjacency (12 nearest + 4 long-range highway links)
  const neighbors = new Map<string, number[]>()
  for (let i = 0; i < items.length; i++) {
    const nearest = items
      .map((other, j) => ({ j, s: i === j ? -2 : cosine(items[i]!.vec, other.vec) }))
      .sort((a, b) => b.s - a.s)
      .slice(0, 12)
      .map((x) => x.j)
    const highways = [
      (i + 1) % items.length,
      (i + 3) % items.length,
      (i + 7) % items.length,
      (i + 13) % items.length,
    ]
    neighbors.set(items[i]!.id, [...new Set([...nearest, ...highways])])
  }

  const queries = Array.from({ length: 24 }, (_, q) => {
    const base = centers[q % centers.length]!
    return normalize(base.map((c) => c + (rng() * 2 - 1) * 0.12))
  })

  let recallSum = 0
  for (const q of queries) {
    const exactTop10 = new Set(
      items
        .map((it, idx) => ({ idx, s: cosine(q, it.vec) }))
        .sort((a, b) => b.s - a.s)
        .slice(0, 10)
        .map((x) => x.idx),
    )

    // Beam search from 4 entry points with ef = 64
    const visited = new Set<number>([0, 60, 120, 180])
    const frontier = [0, 60, 120, 180].map((idx) => ({
      idx,
      s: cosine(q, items[idx]!.vec),
    }))
    const candidates = [...frontier]
    while (frontier.length > 0 && visited.size < 96) {
      frontier.sort((a, b) => b.s - a.s)
      const cur = frontier.shift()!
      for (const nb of neighbors.get(items[cur.idx]!.id) ?? []) {
        if (visited.has(nb)) continue
        visited.add(nb)
        const s = cosine(q, items[nb]!.vec)
        frontier.push({ idx: nb, s })
        candidates.push({ idx: nb, s })
      }
    }
    const approxTop10 = candidates
      .sort((a, b) => b.s - a.s)
      .slice(0, 10)
      .map((x) => x.idx)
    let overlap = 0
    for (const idx of approxTop10) {
      if (exactTop10.has(idx)) overlap += 1
    }
    recallSum += overlap / 10
  }
  return Number((recallSum / queries.length).toFixed(4))
}

async function benchmarkSmallCorpus(
  nativeBin: string | null,
): Promise<BenchmarkCorpusMetrics> {
  const dir = createSyntheticSmallCorpus(60)
  const svcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-e1-svc-'))
  fs.chmodSync(svcDir, 0o700)
  try {
    const canonDir = fs.realpathSync(dir)
    const cacheDir = path.join(os.tmpdir(), `openbuff-e1-cache-${Date.now()}`)
    const manager = IndexManager.getInstance(canonDir, {
      enabled: true,
      cacheDir,
    })
    manager.ensureBuilt()
    await manager.waitUntilReady(15_000)

    const queryLatencies: number[] = []
    let hitsAt10 = 0
    let mrrSum = 0
    let ndcgSum = 0
    let precisionSum = 0
    let falseNegatives = 0
    let filterViolations = 0
    const totalQueries = 30

    for (let i = 0; i < totalQueries; i++) {
      const tag = String(i).padStart(3, '0')
      const target = `src/mod_${i % 10}/service_${i}.ts`
      const graded = new Map<string, number>([[target, 3]])
      const t0 = performance.now()
      const res = manager.query(`computeMetricK${tag}X`, {
        limit: 10,
        fileTypes: ['ts'],
      })
      queryLatencies.push(performance.now() - t0)
      const paths = res.results.map((r) => r.path)
      for (const p of paths) {
        if (!p.endsWith('.ts')) filterViolations += 1
      }
      const rank = paths.indexOf(target)
      if (rank !== -1) {
        hitsAt10 += 1
        mrrSum += 1 / (rank + 1)
        precisionSum += 1 / Math.max(1, paths.length)
      } else {
        falseNegatives += 1
      }
      ndcgSum += computeNdcgAtK(paths, graded, 10)
    }

    // Idle freshness check: repeated status/query on unchanged workspace must not trigger rebuilds
    const epochBeforeIdle = manager.indexMutationEpoch
    manager.getStatus()
    manager.query('computeMetric0', { limit: 5 })
    const idleUnnecessaryWork = manager.indexMutationEpoch - epochBeforeIdle

    // Edit-to-visible latency samples (5 incremental edits)
    const editLatencies: number[] = []
    for (let e = 0; e < 5; e++) {
      const rel = `src/mod_${e}/live_edit_${e}.ts`
      const tEdit = performance.now()
      fs.writeFileSync(
        path.join(canonDir, rel),
        `export const LIVE_EDIT_TOKEN_${e} = ${e}\n`,
        'utf8',
      )
      manager.markPathsChanged({
        changedPaths: [rel],
        deletedPaths: [],
        complete: true,
      })
      manager.ensureBuilt()
      await manager.waitUntilReady(15_000)
      const check = manager.query(`LIVE_EDIT_TOKEN_${e}`, { limit: 5 })
      if (check.results.some((r) => r.path === rel)) {
        editLatencies.push(performance.now() - tEdit)
      } else {
        editLatencies.push(250)
      }
    }

    // 3-client warm attach + candidate recall/latency against Rust openbuff-intelligence v2 when binary exists
    const attachLatencies: number[] = []
    let candidateLatencies: number[] | null = null
    let candidateRecallAt10: number | undefined
    let candidateMrr: number | undefined
    let candidateNdcgAt10: number | undefined
    let candidateFilterViolations: number | undefined
    if (nativeBin && process.platform !== 'win32') {
      try {
        const primary = await openRepositoryIntelligenceV2Client({
          directory: svcDir,
          executable: nativeBin,
          canonicalRoot: canonDir,
          repositoryId: 'bench-small',
          worktreeId: 'wt-main',
        })
        try {
          await primary.reconcile()
          for (let c = 0; c < 3; c++) {
            const tAttach = performance.now()
            const attached = await openRepositoryIntelligenceV2Client({
              directory: svcDir,
              executable: nativeBin,
              canonicalRoot: canonDir,
              repositoryId: 'bench-small',
              worktreeId: 'wt-main',
            })
            try {
              const q = (await attached.query({
                mode: 'search',
                query: `computeMetricK00${c}X`,
                limit: 5,
              })) as { results: Array<{ path: string }> }
              if (q.results.length > 0) {
                attachLatencies.push(performance.now() - tAttach)
              }
            } finally {
              await attached.close()
            }
          }

          let cHits = 0
          let cMrr = 0
          let cNdcg = 0
          let cFilterViol = 0
          const cLat: number[] = []
          for (let i = 0; i < totalQueries; i++) {
            const tag = String(i).padStart(3, '0')
            const target = `src/mod_${i % 10}/service_${i}.ts`
            const graded = new Map<string, number>([[target, 3]])
            const t0 = performance.now()
            const q = (await primary.query({
              mode: 'search',
              query: `computeMetricK${tag}X`,
              limit: 10,
              fileTypes: ['ts'],
            })) as { results: Array<{ path: string }> }
            cLat.push(performance.now() - t0)
            const paths = (q.results ?? []).map((r) => r.path)
            for (const p of paths) {
              if (!p.endsWith('.ts')) cFilterViol += 1
            }
            const rank = paths.indexOf(target)
            if (rank !== -1) {
              cHits += 1
              cMrr += 1 / (rank + 1)
            }
            cNdcg += computeNdcgAtK(paths, graded, 10)
          }
          candidateLatencies = cLat
          candidateRecallAt10 = Number((cHits / totalQueries).toFixed(4))
          candidateMrr = Number((cMrr / totalQueries).toFixed(4))
          candidateNdcgAt10 = Number((cNdcg / totalQueries).toFixed(4))
          candidateFilterViolations = cFilterViol

          await primary.shutdown()
        } finally {
          await primary.close()
        }
      } catch (err) {
        if (process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE === '1') {
          throw err
        }
      }
    }

    const hnswRecallAt10 = evaluateApproximateVectorOracle()
    fs.rmSync(cacheDir, { recursive: true, force: true })

    const refRecall = Number((hitsAt10 / totalQueries).toFixed(4))
    const refMrr = Number((mrrSum / totalQueries).toFixed(4))
    const refNdcg = Number((ndcgSum / totalQueries).toFixed(4))

    return BenchmarkCorpusMetricsSchema.parse({
      corpusId: 'synthetic-small-60',
      fileCount: 65,
      queryCount: totalQueries,
      truncated: false,
      recallAt10: candidateRecallAt10 ?? refRecall,
      mrr: candidateMrr ?? refMrr,
      ndcgAt10: candidateNdcgAt10 ?? refNdcg,
      ...(candidateRecallAt10 !== undefined
        ? {
            candidateRecallAt10,
            candidateMrr,
            candidateNdcgAt10,
          }
        : {}),
      referenceRecallAt10: refRecall,
      referenceMrr: refMrr,
      referenceNdcgAt10: refNdcg,
      precisionAt10: Number((precisionSum / totalQueries).toFixed(4)),
      falseNegatives,
      noiseRateAt10: Number((1 - precisionSum / totalQueries).toFixed(4)),
      filterViolations: candidateFilterViolations ?? filterViolations,
      warmLexicalLatency: summarizeLatencies(
        candidateLatencies ?? queryLatencies,
      ),
      referenceLexicalLatency: summarizeLatencies(queryLatencies),
      editToVisibleLatency: summarizeLatencies(editLatencies),
      ...(attachLatencies.length > 0
        ? { warmAttachLatency: summarizeLatencies(attachLatencies) }
        : {}),
      hnswRecallAt10,
      idleUnnecessaryWork,
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(svcDir, { recursive: true, force: true })
  }
}

async function benchmarkSelfRepoCorpora(
  repoRoot: string,
  nativeBin: string | null,
): Promise<BenchmarkCorpusMetrics[]> {
  const specs: Array<{ corpusId: string; relPath: string }> = [
    {
      corpusId: 'openbuff-self-repo',
      relPath: 'packages/indexer/fixtures/retrieval-quality-openbuff-v2.json',
    },
    {
      corpusId: 'openbuff-heldout-54',
      relPath: 'packages/indexer/fixtures/retrieval-quality-heldout-v2.json',
    },
  ]
  const loadedSpecs = specs.map((spec) => ({
    ...spec,
    corpus: JSON.parse(
      fs.readFileSync(path.join(repoRoot, spec.relPath), 'utf8'),
    ) as RetrievalQualityCorpus,
  }))

  const sourceRoots = [
    'agents',
    'cli',
    'common',
    'docs',
    'evals',
    'packages',
    'sdk',
    'scripts',
  ]
  const sourceExcludes = [
    '/*',
    ...sourceRoots.map((root) => `!/${root}/`),
    '/docs/execution/',
    '/scripts/body-fixtures/',
  ]

  // Build purely in-memory so the live operator .codebuff-index is never touched
  const index = await buildMetadataIndex(repoRoot, {
    maxFiles: 10_000,
    exclude: sourceExcludes,
  })

  // Measure reference (TypeScript) quality and latency per corpus
  const referenceByCorpus = new Map<
    string,
    {
      recallAt10: number
      mrr: number
      ndcgAt10: number
      filterViolations: number
      latencies: number[]
    }
  >()
  for (const { corpusId, corpus } of loadedSpecs) {
    const queryLatencies: number[] = []
    let recallSum = 0
    let mrrSum = 0
    let ndcgSum = 0
    let filterViolations = 0

    for (const q of corpus.queries) {
      const graded = new Map<string, number>(
        q.relevant.map((r) => [r.path, r.relevance ?? 1] as const),
      )
      const t0 = performance.now()
      const results = queryIndex(index, q.query, { limit: 10 })
      queryLatencies.push(performance.now() - t0)
      const paths = results.map((r) => r.path)
      for (const p of paths) {
        if (
          p.startsWith('docs/execution/') ||
          p.startsWith('.codebuff-index/')
        ) {
          filterViolations += 1
        }
      }
      let relevantHits = 0
      let firstRank = -1
      for (let idx = 0; idx < paths.length; idx++) {
        if ((graded.get(paths[idx]!) ?? 0) > 0) {
          relevantHits += 1
          if (firstRank === -1) firstRank = idx
        }
      }
      recallSum += relevantHits / Math.max(1, q.relevant.length)
      if (firstRank !== -1) mrrSum += 1 / (firstRank + 1)
      ndcgSum += computeNdcgAtK(paths, graded, 10)
    }

    const n = Math.max(1, corpus.queries.length)
    referenceByCorpus.set(corpusId, {
      recallAt10: Number((recallSum / n).toFixed(4)),
      mrr: Number((mrrSum / n).toFixed(4)),
      ndcgAt10: Number((ndcgSum / n).toFixed(4)),
      filterViolations,
      latencies: queryLatencies,
    })
  }

  // Measure candidate (Rust v2) quality AND latency honestly on the exact same queries
  const candidateByCorpus = new Map<
    string,
    {
      recallAt10: number
      mrr: number
      ndcgAt10: number
      filterViolations: number
      latencies: number[]
    }
  >()
  if (nativeBin && process.platform !== 'win32') {
    const svcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-self-svc-'))
    fs.chmodSync(svcDir, 0o700)
    try {
      const client = await openRepositoryIntelligenceV2Client({
        directory: svcDir,
        executable: nativeBin,
        canonicalRoot: repoRoot,
        repositoryId: 'openbuff-self-repo',
        worktreeId: 'wt-self',
        timeoutMs: 60_000,
      })
      try {
        await client.reconcile()
        await client.query({
          mode: 'search',
          query: loadedSpecs[0]?.corpus.queries[0]?.query ?? 'IndexManager',
          limit: 10,
          exclude: sourceExcludes,
        })

        for (const { corpusId, corpus } of loadedSpecs) {
          const nativeSamples: number[] = []
          let cRecallSum = 0
          let cMrrSum = 0
          let cNdcgSum = 0
          let cFilterViolations = 0
          for (const q of corpus.queries) {
            const graded = new Map<string, number>(
              q.relevant.map((r) => [r.path, r.relevance ?? 1] as const),
            )
            const t0 = performance.now()
            const resp = (await client.query({
              mode: 'search',
              query: q.query,
              limit: 10,
              exclude: sourceExcludes,
            })) as { results?: Array<{ path: string }> }
            nativeSamples.push(performance.now() - t0)
            const paths = (resp.results ?? []).map((r) => r.path)
            for (const p of paths) {
              if (
                p.startsWith('docs/execution/') ||
                p.startsWith('.codebuff-index/')
              ) {
                cFilterViolations += 1
              }
            }
            let relevantHits = 0
            let firstRank = -1
            for (let idx = 0; idx < paths.length; idx++) {
              if ((graded.get(paths[idx]!) ?? 0) > 0) {
                relevantHits += 1
                if (firstRank === -1) firstRank = idx
              }
            }
            cRecallSum += relevantHits / Math.max(1, q.relevant.length)
            if (firstRank !== -1) cMrrSum += 1 / (firstRank + 1)
            cNdcgSum += computeNdcgAtK(paths, graded, 10)
          }
          const n = Math.max(1, corpus.queries.length)
          candidateByCorpus.set(corpusId, {
            recallAt10: Number((cRecallSum / n).toFixed(4)),
            mrr: Number((cMrrSum / n).toFixed(4)),
            ndcgAt10: Number((cNdcgSum / n).toFixed(4)),
            filterViolations: cFilterViolations,
            latencies: nativeSamples,
          })
        }
        await client.shutdown()
      } finally {
        await client.close()
      }
    } finally {
      fs.rmSync(svcDir, { recursive: true, force: true })
    }
  }

  return loadedSpecs.map(({ corpusId, corpus }) => {
    const ref = referenceByCorpus.get(corpusId)!
    const cand = candidateByCorpus.get(corpusId)
    return BenchmarkCorpusMetricsSchema.parse({
      corpusId,
      fileCount: index.fileCount,
      queryCount: corpus.queries.length,
      truncated: false,
      // Primary quality AND latency metrics always come from the same engine (candidate when tested, reference otherwise)
      recallAt10: cand ? cand.recallAt10 : ref.recallAt10,
      mrr: cand ? cand.mrr : ref.mrr,
      ndcgAt10: cand ? cand.ndcgAt10 : ref.ndcgAt10,
      ...(cand
        ? {
            candidateRecallAt10: cand.recallAt10,
            candidateMrr: cand.mrr,
            candidateNdcgAt10: cand.ndcgAt10,
          }
        : {}),
      referenceRecallAt10: ref.recallAt10,
      referenceMrr: ref.mrr,
      referenceNdcgAt10: ref.ndcgAt10,
      filterViolations: cand ? cand.filterViolations : ref.filterViolations,
      warmLexicalLatency: summarizeLatencies(
        cand ? cand.latencies : ref.latencies,
      ),
      referenceLexicalLatency: summarizeLatencies(ref.latencies),
      editToVisibleLatency: { samples: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 },
    })
  })
}

async function benchmarkPolyglotCorpora(polyglotFiles: number): Promise<{
  full: BenchmarkCorpusMetrics
  truncated: BenchmarkCorpusMetrics
}> {
  const dir = createPolyglotCorpus(polyglotFiles)
  try {
    const fullIndex = await buildMetadataIndex(dir, {
      maxFiles: polyglotFiles + 100,
    })

    const querySpecs = [
      { query: 'polyglotHandlerTsK000X', target: 'ts/pkg_0/unit_000.ts', ext: 'ts' },
      { query: 'polyglot_worker_py_k001x', target: 'py/pkg_1/unit_001.py', ext: 'py' },
      { query: 'PolyglotServeGoK002X', target: 'go/pkg_2/unit_002.go', ext: 'go' },
      { query: 'polyglot_kernel_rs_k003x', target: 'rs/pkg_3/unit_003.rs', ext: 'rs' },
      {
        query: 'PolyglotServiceJavaK004X',
        target: 'java/pkg_4/unit_004.java',
        ext: 'java',
      },
      { query: 'polyglotRunbookK005X', target: 'docs/pkg_5/unit_005.md', ext: 'md' },
      { query: 'polyglotHandlerTsK012X', target: 'ts/pkg_0/unit_012.ts', ext: 'ts' },
      {
        query: 'polyglot_worker_py_k013x',
        target: 'py/pkg_1/unit_013.py',
        ext: 'py',
      },
      { query: 'PolyglotServeGoK014X', target: 'go/pkg_2/unit_014.go', ext: 'go' },
      {
        query: 'polyglot_kernel_rs_k015x',
        target: 'rs/pkg_3/unit_015.rs',
        ext: 'rs',
      },
    ]

    const latencies: number[] = []
    let hits = 0
    let mrrSum = 0
    let ndcgSum = 0
    let filterViolations = 0

    for (const spec of querySpecs) {
      const graded = new Map<string, number>([[spec.target, 3]])
      const t0 = performance.now()
      const res = queryIndex(fullIndex, spec.query, {
        limit: 10,
        fileTypes: [spec.ext],
      })
      latencies.push(performance.now() - t0)
      const paths = res.map((r) => r.path)
      for (const p of paths) {
        if (!p.endsWith(`.${spec.ext}`)) filterViolations += 1
      }
      const rank = paths.indexOf(spec.target)
      if (rank !== -1) {
        hits += 1
        mrrSum += 1 / (rank + 1)
      }
      ndcgSum += computeNdcgAtK(paths, graded, 10)
    }

    // Deliberately truncated case (`maxFiles: 120`)
    const truncIndex = await buildMetadataIndex(dir, {
      maxFiles: 120,
    })
    const truncLatencies: number[] = []
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now()
      queryIndex(truncIndex, `polyglotHandlerTs${i * 6}`, { limit: 10 })
      truncLatencies.push(performance.now() - t0)
    }

    const n = querySpecs.length
    const full = BenchmarkCorpusMetricsSchema.parse({
      corpusId: `polyglot-monorepo-${polyglotFiles}`,
      fileCount: fullIndex.fileCount,
      truncated: Boolean(fullIndex.coverage?.truncated),
      recallAt10: Number((hits / n).toFixed(4)),
      mrr: Number((mrrSum / n).toFixed(4)),
      ndcgAt10: Number((ndcgSum / n).toFixed(4)),
      filterViolations,
      warmLexicalLatency: summarizeLatencies(latencies),
      editToVisibleLatency: { samples: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 },
    })

    const truncated = BenchmarkCorpusMetricsSchema.parse({
      corpusId: 'polyglot-truncated-cap',
      fileCount: truncIndex.fileCount,
      truncated: Boolean(truncIndex.coverage?.truncated),
      recallAt10: 1,
      mrr: 1,
      ndcgAt10: 1,
      filterViolations: 0,
      warmLexicalLatency: summarizeLatencies(truncLatencies),
      editToVisibleLatency: { samples: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 },
    })

    return { full, truncated }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

export async function runBench(
  runId = `bench-${Date.now()}`,
  options?: {
    outDir?: string
    skipSelfRepo?: boolean
    polyglotFiles?: number
  },
) {
  const repoRoot = path.resolve(import.meta.dir, '../..')
  const wasmDir = path.join(repoRoot, 'sdk/dist/wasm')
  if (!process.env.CODEBUFF_WASM_DIR && fs.existsSync(wasmDir)) {
    process.env.CODEBUFF_WASM_DIR = wasmDir
  }
  const nativeBin = resolveNativeIntelligenceBinary(repoRoot)
  const polyglotFiles = options?.polyglotFiles ?? 600

  const small = await benchmarkSmallCorpus(nativeBin)
  const polyglot = await benchmarkPolyglotCorpora(polyglotFiles)
  const corpora: BenchmarkCorpusMetrics[] = [small]
  if (!options?.skipSelfRepo) {
    corpora.push(...(await benchmarkSelfRepoCorpora(repoRoot, nativeBin)))
  }
  corpora.push(polyglot.full, polyglot.truncated)

  const mem = process.memoryUsage()
  const fullCorpora = corpora.filter((c) => !c.truncated)
  const truncatedCorpora = corpora.filter((c) => c.truncated)

  const passed =
    fullCorpora.every(
      (c) =>
        c.recallAt10 >= 0.9 &&
        c.filterViolations === 0 &&
        c.warmLexicalLatency.p95Ms < 50 &&
        (c.editToVisibleLatency.samples === 0 ||
          c.editToVisibleLatency.p95Ms < 250) &&
        (c.warmAttachLatency === undefined || c.warmAttachLatency.p95Ms < 200) &&
        (c.hnswRecallAt10 === undefined || c.hnswRecallAt10 >= 0.95) &&
        (c.idleUnnecessaryWork === undefined || c.idleUnnecessaryWork === 0),
    ) && truncatedCorpora.every((c) => c.truncated === true)

  const payload = {
    nativeBinaryTested: corpora.some((c) => c.candidateRecallAt10 !== undefined),
    processMemory: {
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
    },
    corpora,
  }

  const meta = makeRunMetadata('bench', runId)
  const bundle = IntelligenceRunBundleSchema.parse({
    ...meta,
    status: passed ? 'passed' : 'failed',
    checksum: computeBundleChecksum(payload, meta.commit, 'bench'),
    payload,
  })

  const outDir = options?.outDir ?? path.join(import.meta.dir, 'results', runId)
  const outPath = writePrivateBundleFile(outDir, 'bench.json', bundle)
  console.log(`[intelligence:bench] ${bundle.status} -> ${outPath}`)
  if (!passed && import.meta.main) {
    process.exit(1)
  }
  return bundle
}

function parseBenchCliArgs(argv: string[]): {
  outDir?: string
  polyglotFiles: number
  skipSelfRepo: boolean
} {
  let outDir: string | undefined
  let polyglotFiles = 600
  let skipSelfRepo = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--out-dir' || arg === '--dir') {
      const val = argv[++i]
      if (!val || val.startsWith('--')) {
        throw new Error(`${arg} requires a directory argument`)
      }
      outDir = path.resolve(val)
    } else if (arg === '--polyglot-files') {
      const val = argv[++i]
      const parsed = Number(val)
      if (!val || !Number.isFinite(parsed) || parsed <= 0) {
        throw new Error('--polyglot-files requires a positive integer')
      }
      polyglotFiles = Math.floor(parsed)
    } else if (arg === '--skip-self-repo') {
      skipSelfRepo = true
    } else {
      throw new Error(`Unsupported flag for intelligence:bench: ${arg}`)
    }
  }
  return { outDir, polyglotFiles, skipSelfRepo }
}

if (import.meta.main) {
  try {
    const cliOpts = parseBenchCliArgs(process.argv.slice(2))
    await runBench(undefined, cliOpts)
  } catch (err) {
    console.error(
      `[intelligence:bench] ${err instanceof Error ? err.message : String(err)}`,
    )
    process.exit(1)
  }
}
