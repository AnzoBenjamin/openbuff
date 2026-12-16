import { describe, expect, test } from 'bun:test'

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { resolveWorkload, runBench } from '../bench'
import { buildBenchmarkIndex } from '../bench-fixtures'
import { measureAttempt, measureInteractions } from '../bench-interactions'
import { openRepositoryIntelligenceV2Client } from '../../../packages/indexer/src/repository-service-client'
import { scoreQuestion, sourceDigest } from '../bench-queries'
import { computeBundleChecksum } from '../schemas'

describe('E1 workload and scores', () => {
  test('full reference coverage includes a parser budget matching the requested corpus', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'e1-coverage-'))
    try {
      fs.writeFileSync(
        path.join(root, 'worker.ts'),
        'export function calculateFee() {}',
      )
      const index = await buildBenchmarkIndex(root, { maxFiles: 50_000 })
      expect(index.coverage?.parser).toMatchObject({
        maxFiles: 50_000,
        parsedFiles: 1,
        skippedFiles: 0,
        truncated: false,
      })
      expect(index.coverage?.truncated).toBe(false)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test('a shortened workload cannot qualify', () => {
    expect(resolveWorkload({}).profile).toBe('dev')
    expect(resolveWorkload({ profile: 'qualification' })).toMatchObject({
      polyglotFiles: 50_000,
      queries: 1000,
      edits: 200,
      attaches: 100,
    })
    expect(() =>
      resolveWorkload({ profile: 'qualification', polyglotFiles: 600 }),
    ).toThrow()
    expect(() =>
      resolveWorkload({ profile: 'qualification', skipSelfRepo: true }),
    ).toThrow()
    expect(() => resolveWorkload({ polyglotFiles: 120 })).toThrow()
  })

  test('the capped cohort keeps omitted judgments and the full query denominator', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e1-cap-'))
    try {
      await runBench('capped', {
        outDir,
        skipSelfRepo: true,
        polyglotFiles: 180,
      })
      const bundle = JSON.parse(
        fs.readFileSync(path.join(outDir, 'bench.json'), 'utf8'),
      )
      expect(bundle.checksum).toBe(
        computeBundleChecksum(
          bundle.payload,
          bundle.commit,
          bundle.kind,
          bundle,
        ),
      )
      const { corpora, nativeBinaryTested, vectorOracle } = bundle.payload
      const [small, full, capped] = corpora
      expect(vectorOracle.overlaps).toHaveLength(24)
      expect(vectorOracle.recallAt10).toBeGreaterThanOrEqual(0.95)
      expect(small.hnswRecallAt10).toBeUndefined()
      if (nativeBinaryTested) {
        for (const row of [small, full]) {
          expect(row.exact.cases).toHaveLength(12)
          expect(row.queries.ablations.rows).toHaveLength(row.queryCount)
          expect(row.retrievalPaths).not.toContain('hnswVector')
          expect(row.retrievalPaths).toContain('reranked')
          expect(row.retrievalPaths).not.toContain('vector')
          expect(row.queries.ablations.hnswSamples).toBe(0)
        }
      }
      expect(capped).toMatchObject({
        fileCount: 120,
        maxFiles: 120,
        skippedFiles: 60,
        queryCount: 100,
        truncated: true,
        queries: { queryDigest: full.queries.queryDigest },
      })
      expect(capped.missingTargets).toBeGreaterThan(0)
      expect(capped.falseNegatives).toBeGreaterThanOrEqual(
        capped.missingTargets,
      )
      expect(capped.recallAt10).toBeLessThan(1)
      expect(capped.counts.queries.attempts).toBe(full.queryCount)
      if (nativeBinaryTested) {
        for (const row of corpora) {
          expect(row.primaryEngine).toBe('rust-native-v2')
          expect(row.ndcgPairs).toHaveLength(row.queryCount)
          expect(row.candidateRecallAt10).toBe(row.recallAt10)
          expect(row.queries.candidate.falseNegatives).toBe(row.falseNegatives)
        }
        expect(full.interactions.idle.healthy).toBe(true)
        expect(full.counts.edits.attempts).toBe(5)
        expect(full.counts.attaches.attempts).toBe(3)
      }
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true })
    }
  }, 180_000)

  test('a missing or duplicated target cannot earn credit more than once', () => {
    const question = {
      id: 'q',
      query: 'q',
      ext: 'ts',
      relevant: [{ path: 'a.ts' }, { path: 'b.ts' }],
    }
    const files = new Set(['a.ts', 'b.ts', 'x.md'])
    expect(
      scoreQuestion(question, ['a.ts', 'a.ts', 'x.md'], files),
    ).toMatchObject({
      recall: 0.5,
      falseNegatives: 1,
      filterViolations: 1,
      precision: 1 / 3,
    })
    expect(scoreQuestion(question, [], files)).toMatchObject({
      recall: 0,
      falseNegatives: 2,
      ndcg: 0,
    })
  })
})

describe('E1 measured interactions', () => {
  const executable = path.resolve(
    import.meta.dir,
    '../../../rust/target/release/openbuff-intelligence',
  )
  test.skipIf(
    process.platform === 'win32' ||
      (!fs.existsSync(executable) && process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1'),
  )(
    'warm attach rejects a matching path from a different source snapshot',
    async () => {
      const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'attach-')))
      const root = path.join(temp, 'source')
      const connection = {
        canonicalRoot: root,
        directory: path.join(temp, 'svc'),
        executable,
        repositoryId: 'attach',
        worktreeId: 'main',
      }
      const target = 'src/fee.ts'
      const query = 'CalculateFee'
      try {
        fs.mkdirSync(path.join(root, 'src'), { recursive: true })
        fs.mkdirSync(path.join(root, 'debug'))
        const save = (value: number) => fs.writeFileSync(
          path.join(root, target), `export function ${query}() { return ${value} }\n`,
        )
        save(1)
        const index = await buildBenchmarkIndex(root, { maxFiles: 10 })
        const client = await openRepositoryIntelligenceV2Client(connection)
        try {
          const measure = () => measureInteractions(
            index,
            { client, connection, maxFiles: 10 },
            { attaches: 1, edits: 0, idleMs: 0 },
            { query, target, sourceDigest: sourceDigest(index) },
          )
          await client.reconcile({ maxFiles: 10 })
          const initial = await measure()
          const current = initial.attaches[0]!
          expect(current).toMatchObject({
            outcome: 'hit',
            sourceDigest: sourceDigest(index),
            indexedHash: `sha256:${index.files[target]!.hash}`,
            uncertainty: false,
            fromOverlay: false,
            watchCoverage: { active: true, complete: true },
          })
          expect(current.cursor).toBe(current.overlayRevision)
          expect(JSON.stringify(initial)).not.toContain(target)
          expect(JSON.stringify(initial)).not.toContain(query)
          save(2)
          await client.reconcile({ maxFiles: 10, force: true })
          const actual = await client.query({ mode: 'search', query })
          expect(actual.results).toMatchObject([{ path: target }])
          if (typeof actual.sourceDigest !== 'string')
            throw new Error('Native query omitted its source digest')
          expect(actual.sourceDigest).not.toBe(sourceDigest(index))
          const changed = (await measure()).attaches[0]!
          expect(changed.outcome).toBe('miss')
          expect(changed.indexedHash).not.toBe(current.indexedHash)
          expect(changed.sourceDigest).toBe(actual.sourceDigest)
          expect(changed.pathHash).toBe(current.pathHash)
        } finally {
          await client.shutdown().finally(() => client.close())
        }
      } finally {
        fs.rmSync(temp, { recursive: true, force: true })
      }
    },
    30_000,
  )
  test('a late result and a transport timeout are misses with observed durations', async () => {
    const late = await measureAttempt(0, async () => true)
    expect(late.outcome).toBe('timeout')
    const timedOut = await measureAttempt(1000, async () => {
      throw new Error('Repository request timed out')
    })
    expect(timedOut.outcome).toBe('timeout')
    expect(timedOut.elapsedMs).toBeGreaterThanOrEqual(0)
    expect(timedOut.elapsedMs).not.toBe(1000)
  })

  test('distinguishes incorrect results and propagates non-timeout errors', async () => {
    expect((await measureAttempt(1000, async () => false)).outcome).toBe('miss')
    await expect(
      measureAttempt(1000, async () => {
        throw new Error('invalid protocol')
      }),
    ).rejects.toThrow('invalid protocol')
  })
})
