import { expect, test } from 'bun:test'

import { resolveWorkload } from '../bench'
import {
  collectWorkers,
  combineWorkers,
  launchWorker,
  makeRepetition,
  type WorkerResult,
} from '../bench-repetitions'
import { digest } from '../paired-live-corpus'
import { computeBundleChecksum, makeRunMetadata } from '../schemas'

// Protocol cases only. No generated observations are written to run directories.
const workload = resolveWorkload({ profile: 'qualification' })
const meta = makeRunMetadata('bench', 'test-workers')
const binary = 'a'.repeat(64)
const hit = { elapsedMs: 0.5, outcome: 'hit' as const }
const miss = { elapsedMs: 1, outcome: 'miss' as const }
const timeout = { elapsedMs: 4000, outcome: 'timeout' as const }

test('repetition counts failures across the four measured channels and keeps raw samples', () => {
  const samples = {
    warmLexicalLatency: [miss, hit],
    localHybridLatency: [hit, timeout],
    editToVisibleLatency: [timeout],
    warmAttachLatency: [hit],
  }
  const rep = makeRepetition(91, samples)
  expect(rep).toMatchObject({
    processId: 91,
    misses: 3,
    timeouts: 2,
    localHybridLatency: { samples: 2, p95Ms: 4000 },
    samples,
  })
  expect(
    makeRepetition(91, { ...samples, localHybridLatency: undefined }),
  ).toBeUndefined()
  expect(
    makeRepetition(91, { ...samples, warmAttachLatency: [] }),
  ).toBeUndefined()
})

function worker(pid: number, failure?: string) {
  const header = {
    ...meta,
    runId: `worker-${pid}`,
    status: failure ? ('failed' as const) : ('incomplete' as const),
  }
  const example = {
    queryCount: 1,
    primaryEngine: 'rust-native-v2',
    skippedFiles: 0,
    missingTargets: 0,
    truncated: false,
    recallAt10: 1,
    mrr: 1,
    ndcgAt10: 1,
    filterViolations: 0,
    warmLexicalLatency: { samples: 1, p50Ms: 0.5, p95Ms: 0.5, p99Ms: 0.5 },
    editToVisibleLatency: { samples: 1, p50Ms: 0.5, p95Ms: 0.5, p99Ms: 0.5 },
    queries: {
      sourceDigest: `sha256:${'d'.repeat(64)}`,
      queryDigest: 'c'.repeat(64),
      candidate: {
        attempts: [{ queryId: 'q', ...hit }],
        observations: [{ queryId: 'q' }],
      },
      reference: {
        attempts: [{ queryId: 'q', ...hit }],
        observations: [{ queryId: 'q' }],
      },
    },
    interactions: { attaches: [hit], edits: [hit] },
  }
  const corpora = [
    { ...example, corpusId: 'synthetic-small-60', fileCount: 60, maxFiles: 61 },
    {
      ...example,
      corpusId: 'openbuff-self-repo',
      fileCount: 200,
      maxFiles: 10000,
    },
    {
      ...example,
      corpusId: 'openbuff-heldout-54',
      fileCount: 200,
      maxFiles: 10000,
    },
    {
      ...example,
      corpusId: 'polyglot-monorepo-50000',
      fileCount: 50000,
      maxFiles: 50001,
    },
    {
      ...example,
      corpusId: 'polyglot-truncated-cap',
      fileCount: 120,
      maxFiles: 120,
      skippedFiles: 49880,
      truncated: true,
    },
  ]
  const payload = {
    processId: pid,
    nativeBuild: 'release',
    nativeBinarySha256: binary,
    nativeBinaryTested: true,
    profile: workload.profile,
    workload: { ...workload },
    measuredFailures: failure ? [failure] : [],
    qualificationGaps: ['missing hybrid'],
    corpora,
  }
  return {
    pid,
    runId: header.runId,
    bundle: {
      ...header,
      payload,
      checksum: computeBundleChecksum(payload, header.commit, 'bench', header),
    },
  }
}

function aggregate(workers: WorkerResult[]) {
  return combineWorkers(workers, meta, workload, binary)
}

test('absent hybrid data cannot turn into lexical samples or a passing repetition', () => {
  const out = aggregate([worker(1), worker(2), worker(3)])
  expect(out.measuredFailures).toEqual([])
  expect(out.qualificationGaps.join(' ')).toContain('hybrid')
  expect(out.corpora[0]!.repetitions).toHaveLength(0)
  expect(out.workers).toHaveLength(3)
})

test('hybrid repetitions require the pinned model and matching SDK channel evidence in query order', () => {
  const pin = '1234567890abcdef'.repeat(4)
  const pinned = { ...workload, localModelSha256: pin }
  const sample = {
    ...hit,
    queryId: 'q',
    activeChannels: ['lexical', 'vector'],
    omittedChannels: [],
    semantic: 'ready',
  }
  const hybrid = {
    status: 'available',
    path: 'sdk.query_index',
    model: 'qwen3-embedding:0.6b',
    modelSha256: pin,
    embeddedChunks: 1,
    filterViolations: 0,
    attempts: [sample],
    warmHybridLatency: { samples: 1, p50Ms: 0.5, p95Ms: 0.5, p99Ms: 0.5 },
  }
  function trial(overrides: Record<string, unknown>) {
    const w = worker(21)
    Object.assign(w.bundle.payload.workload, pinned)
    Object.assign(w.bundle.payload.corpora[0]!.queries, {
      hybrid: { ...hybrid, ...overrides },
    })
    w.bundle.checksum = computeBundleChecksum(
      w.bundle.payload,
      w.bundle.commit,
      'bench',
      w.bundle,
    )
    return combineWorkers([w], meta, pinned, binary)
  }
  const valid = trial({})
  expect(valid.measuredFailures).toEqual([])
  expect(valid.corpora[0]?.repetitions).toHaveLength(1)
  for (const invalid of [
    { modelSha256: 'f'.repeat(64) },
    { attempts: [{ ...sample, queryId: 'other' }] },
    { attempts: [{ ...sample, activeChannels: ['lexical'] }] },
    { warmHybridLatency: { ...hybrid.warmHybridLatency, p95Ms: 0.1 } },
    { path: 'rpc' },
    { embeddedChunks: 0 },
    { filterViolations: 1 },
  ]) {
    expect(trial(invalid).measuredFailures.join(' ')).toMatch(/hybrid/i)
  }
})

test('every worker must preserve the pinned holdout review even after rechecksumming', () => {
  const workers = [worker(1), worker(2), worker(3)]
  const review = { signature: 'reviewed' }
  const pinned = { ...workload, holdoutSha256: digest(review) }
  const combine = () => {
    for (const { bundle } of workers) {
      Object.assign(bundle.payload.workload, pinned)
      bundle.checksum = computeBundleChecksum(bundle.payload, bundle.commit, 'bench', bundle)
    }
    return combineWorkers(workers, meta, pinned, binary)
  }
  for (const { bundle } of workers) Object.assign(bundle.payload, { review })
  expect(combine().measuredFailures).toEqual([])
  const middle = workers[1]!.bundle.payload
  Object.assign(middle, { review: { signature: 'substituted' } })
  expect(combine().measuredFailures.join(' ')).toContain('holdout')
  Reflect.deleteProperty(middle, 'review')
  expect(combine().measuredFailures.join(' ')).toContain('holdout')
})

test('all failed workers and a crashed worker remain in the aggregate', () => {
  const out = aggregate([
    worker(1, 'first failure'),
    { runId: 'second', error: 'exit 9' },
    worker(3, 'last failure'),
  ])
  expect(out.measuredFailures.join(' ')).toContain('first failure')
  expect(out.measuredFailures.join(' ')).toContain('exit 9')
  expect(out.measuredFailures.join(' ')).toContain('last failure')
  expect(out.workers).toHaveLength(3)
})

test('rejects a worker that cannot be tied to this run, cohort or binary', () => {
  type Worker = ReturnType<typeof worker>
  const cases: Array<[string, (w: Worker) => void]> = [
    [
      'duplicate pid',
      (w) => {
        w.pid = w.bundle.payload.processId = 1
      },
    ],
    [
      'wrong pid',
      (w) => {
        w.pid = 10
      },
    ],
    [
      'run',
      (w) => {
        w.runId = 'other'
      },
    ],
    [
      'revision',
      (w) => {
        w.bundle.commit = 'b'.repeat(40)
      },
    ],
    [
      'tree',
      (w) => {
        w.bundle.dirtyTreeDigest = 'b'.repeat(24)
      },
    ],
    [
      'workload',
      (w) => {
        w.bundle.payload.workload.edits++
      },
    ],
    [
      'binary',
      (w) => {
        w.bundle.payload.nativeBinarySha256 = 'b'.repeat(64)
      },
    ],
    [
      'coverage',
      (w) => {
        w.bundle.payload.corpora[1]!.fileCount++
      },
    ],
    [
      'corpus',
      (w) => {
        w.bundle.payload.corpora.pop()
      },
    ],
    [
      'source',
      (w) => {
        w.bundle.payload.corpora[1]!.queries.sourceDigest = `sha256:${'e'.repeat(64)}`
      },
    ],
    [
      'labels',
      (w) => {
        w.bundle.payload.corpora[1]!.queries.queryDigest = 'e'.repeat(64)
      },
    ],
    [
      'query',
      (w) => {
        w.bundle.payload.corpora[1]!.queries.candidate.observations[0]!.queryId =
          'x'
      },
    ],
  ]
  for (const [name, mutate] of cases) {
    const middle = worker(2)
    mutate(middle)
    const { bundle } = middle
    bundle.checksum = computeBundleChecksum(
      bundle.payload,
      bundle.commit,
      'bench',
      bundle,
    )
    expect(
      aggregate([worker(1), middle, worker(3)]).measuredFailures.length,
      name,
    ).toBeGreaterThan(0)
  }
  const invalid = worker(2)
  invalid.bundle.checksum = 'invalid'
  expect(
    aggregate([worker(1), invalid, worker(3)]).measuredFailures.join(' '),
  ).toContain('checksum')
})

test('a real dev worker returns its own checksummed measurements without recursing', async () => {
  const reduced = resolveWorkload({ skipSelfRepo: true, polyglotFiles: 180 })
  const result = await launchWorker('test-dev-worker', reduced)
  expect(result.error).toBeUndefined()
  const { bundle, pid } = result
  expect(pid).not.toBe(process.pid)
  expect(bundle?.payload).toMatchObject({ processId: pid, workload: reduced })
  expect(bundle?.payload.corpora).toHaveLength(3)
  expect(bundle?.checksum).toBe(
    computeBundleChecksum(bundle!.payload, bundle!.commit, 'bench', bundle),
  )
}, 180_000)

test('three fresh child processes run sequentially even after an exception', async () => {
  let pending = false
  const pids = new Set<number>()
  const results = await collectWorkers('processes', async (runId) => {
    if (pending) throw new Error('concurrent call')
    pending = true
    const child = Bun.spawn([
      process.execPath,
      '--no-env-file',
      '--no-install',
      '-e',
      'await Bun.sleep(10)',
    ])
    pids.add(child.pid)
    await child.exited
    pending = false
    if (pids.size === 2) throw new Error('failed worker')
    return { ...worker(child.pid), runId }
  })
  expect(pids.size).toBe(3)
  expect(results).toHaveLength(3)
  expect(results[1]!.error).toContain('failed worker')
  expect(new Set(results.map((r) => r.runId)).size).toBe(3)
})
