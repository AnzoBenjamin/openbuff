import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openRepositoryIntelligenceV2Client } from '../../packages/indexer/src/repository-service-client'
import type { MetadataIndex } from '../../packages/indexer/src/types'
import {
  buildBenchmarkIndex,
  generatePolyglot,
  generateSmall,
  snapshotSelf,
  type Corpus,
} from './bench-fixtures'
import {
  interactionDeadlineMs,
  measureInteractions,
  type Attempt,
  type NativeSession,
} from './bench-interactions'
import { readHoldout, reviewedCorpus, verifyHoldout, type Holdout } from './bench-holdout'
import { digest } from './paired-live-corpus'
import { measureExact } from './bench-exact'
import { localModelPin } from './bench-local-model'
import { measureQueries, queryDeadlineMs } from './bench-queries'
import {
  collectWorkers,
  combineWorkers,
  failureText,
  launchWorker,
  verifyRevision,
} from './bench-repetitions'
import { measureVectorRecall } from './bench-vector'
import { readBrokerPublicKey } from './broker-key'
import { loadTraining, trainingPins, verifyBenchmarkTraining, type MeasuredTraining } from './training-replay'
import { validateBenchmark } from './paired-benchmark'
import {
  BenchmarkCorpusMetricsSchema,
  computeBundleChecksum,
  IntelligenceRunBundleSchema,
  makeRunMetadata,
  summarizeLatencies,
  writePrivateBundleFile,
} from './schemas'

const cap = 120
const repoRoot = fs.realpathSync(path.resolve(import.meta.dir, '../..'))
interface BenchOptions {
  holdout?: string
  trainingBundle?: string
  brokerPublicKey?: string
  outDir?: string
  skipSelfRepo?: boolean
  polyglotFiles?: number
  profile?: 'dev' | 'qualification'
}

export function resolveWorkload(options: BenchOptions) {
  const profile = options.profile ?? 'dev'
  const qualification = profile === 'qualification'
  const polyglotFiles = options.polyglotFiles ?? (qualification ? 50_000 : 600)
  if (!Number.isSafeInteger(polyglotFiles) || polyglotFiles <= cap) {
    throw new Error(
      `--polyglot-files requires an integer above the truncated cap of ${cap}`,
    )
  }
  if (qualification && (options.skipSelfRepo || polyglotFiles < 50_000)) {
    throw new Error(
      'Qualification requires the self repository and at least 50000 polyglot files',
    )
  }
  const localModelSha256 = localModelPin(process.env)
  return {
    ...(localModelSha256 ? { localModelSha256 } : {}),
    profile,
    polyglotFiles,
    seed: 20261213,
    includeSelf: !options.skipSelfRepo,
    queries: qualification ? 1000 : 0, // Minimum timings, always run all distinct labels.
    edits: qualification ? 200 : 5,
    attaches: qualification ? 100 : 3,
    idleMs: qualification ? 30 * 60_000 : 0,
    queryDeadlineMs,
    interactionDeadlineMs,
  }
}
type Workload = ReturnType<typeof resolveWorkload>

function nativeBinary(workload: Workload) {
  if (process.platform !== 'win32') {
    for (const build of ['release', 'debug']) {
      const executable = path.join(
        repoRoot,
        'rust/target',
        build,
        'openbuff-intelligence',
      )
      if (!fs.existsSync(executable)) continue
      if (workload.profile === 'qualification' && build !== 'release') break
      const sha256 = createHash('sha256')
        .update(fs.readFileSync(executable))
        .digest('hex')
      return { executable, sha256, build }
    }
  }
  if (
    workload.profile === 'qualification' ||
    process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE === '1'
  ) {
    throw new Error(
      'Required native openbuff-intelligence executable unavailable',
    )
  }
  return undefined
}

async function withSession<T>(
  executable: string | undefined,
  canonicalRoot: string,
  repositoryId: string,
  maxFiles: number,
  fn: (session?: NativeSession) => Promise<T>,
) {
  if (!executable) return fn()
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'e1-svc-'))
  try {
    const connection = {
      directory,
      executable,
      canonicalRoot,
      repositoryId,
      worktreeId: 'wt-main',
    }
    let client = await openRepositoryIntelligenceV2Client({
      ...connection,
      clientId: 'bench-startup',
      timeoutMs: 300_000,
    })
    try {
      const initial = await client.reconcile({ maxFiles })
      if (!initial.committed)
        throw new Error(`${repositoryId} initial reconciliation failed`)
      // Keep startup outside the measured RPC budget. A long benchmark can
      // outlive an idle startup handle, so transfer cleanup to the active one.
      const startup = client
      client = await openRepositoryIntelligenceV2Client({
        ...connection,
        timeoutMs: queryDeadlineMs,
      })
      await startup.close()
      return await fn({ client, connection, maxFiles })
    } finally {
      try {
        await client.shutdown()
      } finally {
        await client.close()
      }
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

function counts(attempts: Attempt[]) {
  return {
    attempts: attempts.length,
    misses: attempts.filter((a) => a.outcome !== 'hit').length,
    timeouts: attempts.filter((a) => a.outcome === 'timeout').length,
  }
}

export async function measureCorpus(
  corpus: Corpus,
  index: MetadataIndex,
  workload: Workload,
  executable: string | undefined,
  training?: MeasuredTraining,
  questions = corpus.questions,
) {
  const { corpusId } = corpus
  const truncated = corpusId === 'polyglot-truncated-cap'
  if (index.coverage?.truncated !== truncated || !index.fileCount) {
    const parser = index.coverage?.parser
    throw new Error(
      `Unexpected coverage for ${corpusId} (fileCount=${index.fileCount}, ` +
        `truncated=${index.coverage?.truncated}, skippedFiles=${index.coverage?.skippedFiles}, ` +
        `parser.parsedFiles=${parser?.parsedFiles}/${parser?.requestedFiles}, ` +
        `parser.skippedFiles=${parser?.skippedFiles}, byteBudgetExceeded=${parser?.byteBudgetExceeded}, ` +
        `fileBudgetExceeded=${parser?.fileBudgetExceeded})`,
    )
  }
  const missingTargets = questions.flatMap((q) =>
    q.relevant.filter((r) => !index.files[r.path]),
  )
  if (missingTargets.length && !truncated)
    throw new Error(`Missing graded evidence in ${corpusId}`)
  const root = index.projectRoot
  fs.mkdirSync(path.join(root, 'debug'), { recursive: true })
  // The edit phase adds one file to full corpora. Only the truncated run
  // limits membership. Both engines see the entire original fixture.
  const maxFiles = truncated
    ? cap
    : Math.max(index.coverage.maxFiles, index.fileCount + 1)
  // SDK setup and local embeddings can outlast the standalone daemon's idle
  // timeout. Finish that independent copy before starting the interaction host.
  const queries = await measureQueries(
    index,
    questions,
    executable ? { executable, canonicalRoot: root, maxFiles } : undefined,
    workload,
    training?.ranker,
  )
  return withSession(executable, root, corpusId, maxFiles, async (session) => {
    if (session) {
      const { coverage, sourceDigest, totalIndexed } = await session.client.getStatus()
      if (sourceDigest !== queries.sourceDigest || totalIndexed !== index.fileCount)
        throw new Error(`Interaction source cohort mismatch for ${corpusId}`)
      const observed = coverage as
        Partial<NonNullable<MetadataIndex['coverage']>> | undefined
      if (
        observed?.maxFiles !== maxFiles ||
        observed.truncated !== truncated ||
        observed.skippedFiles !== index.coverage!.skippedFiles ||
        JSON.stringify(observed.skippedPrefixes) !==
          JSON.stringify(index.coverage!.skippedPrefixes)
      ) {
        throw Error(`Native/TS file coverage mismatch for ${corpusId}`)
      }
    }
    const exact =
      session && !truncated
        ? await measureExact(session, queries.sourceDigest)
        : undefined
    const { reference, candidate } = queries
    const primary = candidate ?? reference
    // Keep the interaction probes independent of the reviewed quality labels.
    const probe = corpus.questions[0]!
    const interactions = truncated
      ? undefined
      : await measureInteractions(index, session, workload, {
          sourceDigest: queries.sourceDigest,
          query: probe.query,
          target: probe.relevant[0]!.path,
        })
    const edits = interactions?.edits ?? []
    const attaches = interactions?.attaches ?? []
    const metrics = BenchmarkCorpusMetricsSchema.parse({
      corpusId,
      fileCount: index.fileCount,
      queryCount: questions.length,
      truncated,
      recallAt10: primary.recallAt10,
      mrr: primary.mrr,
      ndcgAt10: primary.ndcgAt10,
      precisionAt10: primary.precisionAt10,
      noiseRateAt10: primary.noiseRateAt10,
      falseNegatives: primary.falseNegatives,
      filterViolations: primary.filterViolations,
      warmLexicalLatency: primary.warmLexicalLatency,
      candidateRecallAt10: candidate?.recallAt10,
      candidateMrr: candidate?.mrr,
      candidateNdcgAt10: candidate?.ndcgAt10,
      referenceRecallAt10: reference.recallAt10,
      referenceMrr: reference.mrr,
      referenceNdcgAt10: reference.ndcgAt10,
      referenceLexicalLatency: reference.warmLexicalLatency,
      editToVisibleLatency: summarizeLatencies(edits.map((a) => a.elapsedMs)),
      warmAttachLatency: attaches.length
        ? summarizeLatencies(attaches.map((a) => a.elapsedMs))
        : undefined,
      idleUnnecessaryWork: interactions?.idle.work,
      hnswRecallAt10: queries.ablations?.hnswRecallAt10,
    })
    return {
      ...metrics,
      ...(queries.hybrid.status === 'available' && {
        localHybridLatency: queries.hybrid.warmHybridLatency,
      }),
      primaryEngine: candidate ? 'rust-native-v2' : 'ts-embedded',
      maxFiles: candidate ? maxFiles : index.coverage!.maxFiles,
      skippedFiles: index.coverage!.skippedFiles,
      missingTargets: missingTargets.length,
      truncationMethod: truncated
        ? candidate
          ? 'native-maxFiles'
          : 'ts-maxFiles'
        : undefined,
      ndcgPairs: candidate?.observations.map(({ queryId, ndcg }, i) => ({
        queryId,
        candidate: ndcg,
        reference: reference.observations[i]!.ndcg,
      })),
      counts: {
        queries: counts(primary.attempts),
        reference: counts(reference.attempts),
        edits: counts(edits),
        attaches: counts(attaches),
      },
      retrievalPaths: queries.ablations?.retrievalPaths,
      ...(exact && {
        exact,
        exactPathFixturesPassed: true,
        referenceFixturesPassed: true,
      }),
      queries,
      interactions,
    }
  })
}

type Measurement = Awaited<ReturnType<typeof measureCorpus>>

function failures(c: Measurement, workload: Workload) {
  const reasons = []
  const { hybrid } = c.queries
  if (
    c.filterViolations ||
    c.queries.reference.filterViolations ||
    hybrid.filterViolations
  )
    reasons.push('scope violation')
  if (hybrid.attempts.some((a) => a.outcome === 'timeout'))
    reasons.push('hybrid timeout')
  if (
    !c.truncated &&
    workload.localModelSha256 &&
    hybrid.status !== 'available'
  )
    reasons.push(
      `local hybrid unavailable (${hybrid.reason ?? 'missing evidence'})`,
    )
  if (c.counts.queries.timeouts || c.counts.reference.timeouts)
    reasons.push('query timeout')
  if (c.truncated) {
    if (c.fileCount !== cap || c.skippedFiles !== workload.polyglotFiles - cap)
      reasons.push('invalid cap')
  } else {
    if (c.recallAt10 < 0.9) reasons.push('Recall@10 below 0.90')
    if (c.hnswRecallAt10 !== undefined && c.hnswRecallAt10 < 0.95)
      reasons.push('HNSW recall below 0.95')
    const idle = c.interactions?.idle
    if (!idle?.noOp || idle.work || ('healthy' in idle && !idle.healthy))
      reasons.push('idle work or watch gap')
    const qualification = workload.profile === 'qualification'
    if (
      qualification &&
      (c.mrr < c.referenceMrr! || c.ndcgAt10 < c.referenceNdcgAt10!)
    ) {
      reasons.push('below TS MRR or nDCG')
    }
    if (c.warmLexicalLatency.p95Ms >= (qualification ? 25 : 50))
      reasons.push('warm lexical latency')
    if (c.counts.edits.misses || c.editToVisibleLatency.p95Ms >= 250)
      reasons.push('edit visibility')
    if (
      c.counts.attaches.misses ||
      (c.warmAttachLatency && c.warmAttachLatency.p95Ms >= 200)
    ) {
      reasons.push('warm attach')
    }
  }
  return reasons.map((reason) => `${c.corpusId} ${reason}`)
}

async function measureProcess(
  workload: Workload,
  binary: ReturnType<typeof nativeBinary>,
  training?: MeasuredTraining,
  holdout?: Holdout,
) {
  const questionsFor = (corpus: Corpus, index: MetadataIndex) =>
    holdout ? reviewedCorpus(holdout, corpus.corpusId, index).questions : corpus.questions
  const measure = (corpus: Corpus, index: MetadataIndex, questions = questionsFor(corpus, index)) =>
    measureCorpus(corpus, index, workload, binary?.executable, training, questions)
  const executionFailures: string[] = []
  const vectorOracle = measureVectorRecall(
    repoRoot,
    binary?.build === 'release',
  )
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e1-')))
  const corpora: Measurement[] = []
  try {
    const smallRoot = path.join(temp, 'small')
    const small = generateSmall(smallRoot)
    const smallIndex = await buildBenchmarkIndex(smallRoot, { maxFiles: 60 })
    if (smallIndex.fileCount !== 60) throw new Error('Incomplete small corpus')
    corpora.push(await measure(small, smallIndex))

    if (workload.includeSelf) {
      const selfRoot = path.join(temp, 'self')
      const specs = await snapshotSelf(repoRoot, selfRoot)
      const selfIndex = await buildBenchmarkIndex(selfRoot, {
        maxFiles: 10_000,
      })
      for (const spec of specs) {
        corpora.push(await measure(spec, selfIndex))
      }
    }

    const polyRoot = path.join(temp, 'polyglot')
    const polyglot = generatePolyglot(polyRoot, workload.polyglotFiles)
    const cappedIndex = await buildBenchmarkIndex(polyRoot, { maxFiles: cap })
    const fullIndex = await buildBenchmarkIndex(polyRoot, {
      maxFiles: workload.polyglotFiles,
    })
    if (fullIndex.fileCount !== workload.polyglotFiles)
      throw new Error('Incomplete polyglot corpus')
    const questions = questionsFor(polyglot, fullIndex)
    corpora.push(await measure(polyglot, fullIndex, questions))
    corpora.push(await measure({ ...polyglot, corpusId: 'polyglot-truncated-cap' }, cappedIndex, questions))
  } catch (error) {
    if (holdout) executionFailures.push('Reviewed corpus validation or measurement failed')
    else if (workload.profile === 'dev') throw error
    else executionFailures.push(failureText(error))
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }

  const mem = process.memoryUsage()
  const measuredFailures = [
    ...corpora.flatMap((c) => failures(c, workload)),
    ...executionFailures,
  ]
  const qualificationGaps = [
    ...(workload.profile === 'dev' ? ['single-process run'] : []),
    ...(!workload.localModelSha256 ||
    corpora.some((c) => !c.truncated && !c.localHybridLatency)
      ? ['missing SDK local hybrid timing']
      : []),
    ...(corpora.some(
      (c) =>
        !c.truncated && !c.queries.ablations?.retrievalPaths.includes('vector'),
    )
      ? ['incomplete channel ablations']
      : []),
    ...(corpora.some((c) => !c.truncated && c.hnswRecallAt10 === undefined)
      ? ['missing corpus HNSW comparisons']
      : []),
    ...(!holdout ? ['missing signed retrieval holdout'] : []),
  ]
  if (
    !workload.idleMs ||
    !corpora.length ||
    corpora.some(
      (c) =>
        !c.truncated &&
        (!c.interactions || c.interactions.idle.elapsedMs < workload.idleMs),
    )
  ) {
    qualificationGaps.push('short or missing idle interval')
  }
  return {
    profile: workload.profile,
    workload,
    processId: process.pid,
    qualificationGaps,
    measuredFailures,
    nativeBinaryTested:
      !executionFailures.length &&
      corpora.length > 0 &&
      corpora.every((c) => c.candidateRecallAt10 !== undefined),
    nativeBinarySha256: binary?.sha256,
    nativeBuild: binary?.build,
    processMemory: { rssBytes: mem.rss, heapUsedBytes: mem.heapUsed },
    vectorOracle,
    corpora,
  }
}

export async function runBench(
  runId = `bench-${Date.now()}`,
  options: BenchOptions = {},
) {
  return executeBench(runId, options, false)
}

async function executeBench(
  runId: string,
  options: BenchOptions,
  worker: boolean,
) {
  const workload = resolveWorkload(options)
  const wasmDir = path.join(repoRoot, 'sdk/dist/wasm')
  if (!process.env.CODEBUFF_WASM_DIR && fs.existsSync(wasmDir))
    process.env.CODEBUFF_WASM_DIR = wasmDir
  const initial = makeRunMetadata('bench', runId)
  const binary = nativeBinary(workload)
  const { trainingBundle, brokerPublicKey, holdout: file } = options
  const inputs = trainingBundle && brokerPublicKey ? { trainingBundle, brokerPublicKey, holdout: file } : undefined
  if ((trainingBundle !== undefined || brokerPublicKey !== undefined || file !== undefined) && (!inputs || !binary))
    throw new Error('Measured benchmarks require a native binary, --training-bundle and --broker-public-key')
  const pem = inputs && readBrokerPublicKey(inputs.brokerPublicKey, [
    path.dirname(inputs.trainingBundle), ...(options.outDir ? [options.outDir] : []),
  ])
  const training = inputs && binary && loadTraining(inputs.trainingBundle, pem!, initial, binary.sha256)
  const holdout = file && training ? readHoldout(file, pem!, initial, workload, training) : undefined
  // Each child reopens the private inputs. Record only the public commitments.
  if (training) Object.assign(workload, trainingPins(training))
  if (holdout) Object.assign(workload, { holdoutSha256: digest(holdout.review) })
  const qualification = workload.profile === 'qualification'
  const payload =
    qualification && !worker
      ? combineWorkers(
          await collectWorkers(runId, (id) => launchWorker(id, workload, inputs)),
          initial,
          workload,
          binary!.sha256,
        )
      : await measureProcess(workload, binary, training, holdout)
  if (holdout) Object.assign(payload, { review: holdout.review })
  const { measuredFailures, qualificationGaps } = payload
  if (qualification || training) {
    try {
      if (holdout) verifyHoldout(payload, pem!, initial, training)
      if (training) verifyBenchmarkTraining(training, payload)
      verifyRevision(initial, makeRunMetadata('bench', runId))
      if (nativeBinary(workload)?.sha256 !== binary?.sha256)
        throw new Error('release binary changed during measurement')
      if (!worker && !measuredFailures.length && !qualificationGaps.length) {
        validateBenchmark(
          { ...initial, payload, status: 'incomplete', checksum: 'pending' },
          true,
          qualificationGaps,
        )
      }
    } catch (error) {
      measuredFailures.push(failureText(error))
    }
  }
  const status = measuredFailures.length
    ? 'failed'
    : qualification && qualificationGaps.length
      ? 'incomplete'
      : 'passed'
  const meta = { ...initial, status }
  const bundle = IntelligenceRunBundleSchema.parse({
    ...meta,
    reason:
      status === 'failed'
        ? measuredFailures.join(', ')
        : status === 'incomplete'
          ? qualificationGaps.join(', ')
          : undefined,
    checksum: computeBundleChecksum(payload, meta.commit, 'bench', meta),
    payload,
  })
  const outDir = options.outDir ?? path.join(import.meta.dir, 'results', runId)
  const outPath = writePrivateBundleFile(outDir, 'bench.json', bundle)
  console.log(
    `[intelligence:bench] ${workload.profile} ${status} -> ${outPath}`,
  )
  return bundle
}

function parseBenchCliArgs(argv: string[]): BenchOptions {
  const options: BenchOptions = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--out-dir' || arg === '--dir') {
      const val = argv[++i]
      if (!val || val.startsWith('--'))
        throw new Error(`${arg} requires a directory argument`)
      options.outDir = path.resolve(val)
    } else if (arg === '--holdout' || arg === '--training-bundle' || arg === '--broker-public-key') {
      const key = arg === '--holdout' ? 'holdout' : arg === '--training-bundle' ? 'trainingBundle' : 'brokerPublicKey'
      const file = argv[++i]
      if (!file || file.startsWith('--') || options[key]) throw new Error(`${arg} requires one path`)
      options[key] = path.resolve(file)
    } else if (arg === '--profile') {
      const val = argv[++i]
      if (val !== 'dev' && val !== 'qualification')
        throw new Error('--profile requires dev or qualification')
      options.profile = val
    } else if (arg === '--polyglot-files') {
      options.polyglotFiles = Number(argv[++i])
    } else if (arg === '--skip-self-repo') {
      options.skipSelfRepo = true
    } else {
      throw new Error(`Unsupported flag for intelligence:bench: ${arg}`)
    }
  }
  return options
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2)
    const worker = args[0] === '--measurement-worker'
    const bundle = worker
      ? await executeBench(args[1]!, parseBenchCliArgs(args.slice(2)), true)
      : await runBench(undefined, parseBenchCliArgs(args))
    // Worker exit describes the transport. Measured failures and gaps travel
    // inside the signed-over payload even when a worker fails its thresholds.
    if (!worker && bundle.status !== 'passed') {
      console.error(bundle.reason)
      process.exitCode = 1
    }
  } catch (err) {
    console.error(
      `[intelligence:bench] ${err instanceof Error ? err.message : String(err)}`,
    )
    process.exitCode = 1
  }
}
