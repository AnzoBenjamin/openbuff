import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  computeLinearRankerChecksum,
  LINEAR_RANKER_FEATURE_ORDER,
  rollbackToFixedWeights,
  validateLinearRankerWeights,
  type LinearRankerWeights,
} from '../../packages/indexer/src/ranker-model'
import {
  computeBundleChecksum,
  createSeededRng,
  IntelligenceRunBundleSchema,
  makeRunMetadata,
  writePrivateBundleFile,
} from './schemas'

export type LinearRankerFeature = (typeof LINEAR_RANKER_FEATURE_ORDER)[number]

export interface PairwiseTrainingExample {
  repoId: string
  queryId: string
  positive: Record<LinearRankerFeature, number>
  negative: Record<LinearRankerFeature, number>
}

export interface StrategyDevPair {
  repoId: string
  taskId: string
  strategyId: string
  taskClass: 'bug-fix' | 'feature' | 'refactor' | 'navigation'
  fixedSuccess: boolean
  candidateSuccess: boolean
  fixedCalls: number
  candidateCalls: number
  regression: boolean
}

const HELD_OUT_EVAL_REPOS = new Set([
  'synthetic-small-60',
  'openbuff-self-repo',
  'openbuff-heldout-54',
  'polyglot-monorepo-600',
  'polyglot-truncated-cap',
  ...Array.from(
    { length: 30 },
    (_, i) => `heldout-repo-${String(i + 1).padStart(2, '0')}`,
  ),
])

const DEV_REPOS = [
  'dev-repo-alpha',
  'dev-repo-beta',
  'dev-repo-gamma',
  'dev-repo-delta',
  'dev-repo-epsilon',
  'dev-repo-zeta',
] as const

function buildDisjointDevRankerDataset(): PairwiseTrainingExample[] {
  const rng = createSeededRng(20261213)
  const examples: PairwiseTrainingExample[] = []
  for (let i = 0; i < 180; i++) {
    const repoId = DEV_REPOS[i % DEV_REPOS.length]!
    const queryKind = i % 4
    const posLex = 0.65 + rng() * 0.35
    const posSym = queryKind === 0 ? 0.8 + rng() * 0.2 : 0.35 + rng() * 0.4
    const posGraph = queryKind === 1 ? 0.75 + rng() * 0.25 : 0.25 + rng() * 0.4
    const posVec = queryKind === 2 ? 0.7 + rng() * 0.3 : 0.2 + rng() * 0.35
    const posPath = 0.55 + rng() * 0.4
    const posOverlay = rng() < 0.2 ? 1.0 : 0.0
    const posEv = 0.5 + rng() * 0.4
    const posRrf = (posLex + posSym + posGraph + posVec) / 4

    const negLex = Math.max(0, posLex - (0.25 + rng() * 0.4))
    const negSym = Math.max(0, posSym - (0.2 + rng() * 0.45))
    const negGraph = Math.max(0, posGraph - (0.15 + rng() * 0.35))
    const negVec = Math.max(0, posVec - (0.15 + rng() * 0.35))
    const negPath = Math.max(0, posPath - (0.2 + rng() * 0.35))
    const negOverlay = 0.0
    const negEv = Math.max(0, posEv - (0.2 + rng() * 0.3))
    const negRrf = (negLex + negSym + negGraph + negVec) / 4

    examples.push({
      repoId,
      queryId: `${repoId}-q-${i}`,
      positive: {
        rrf_score: Number(posRrf.toFixed(4)),
        lexical_rrf: Number(posLex.toFixed(4)),
        symbol_rrf: Number(posSym.toFixed(4)),
        graph_rrf: Number(posGraph.toFixed(4)),
        vector_rrf: Number(posVec.toFixed(4)),
        path_exact_bonus: Number(posPath.toFixed(4)),
        overlay_fresh_bonus: Number(posOverlay.toFixed(4)),
        evidence_confidence: Number(posEv.toFixed(4)),
      },
      negative: {
        rrf_score: Number(negRrf.toFixed(4)),
        lexical_rrf: Number(negLex.toFixed(4)),
        symbol_rrf: Number(negSym.toFixed(4)),
        graph_rrf: Number(negGraph.toFixed(4)),
        vector_rrf: Number(negVec.toFixed(4)),
        path_exact_bonus: Number(negPath.toFixed(4)),
        overlay_fresh_bonus: Number(negOverlay.toFixed(4)),
        evidence_confidence: Number(negEv.toFixed(4)),
      },
    })
  }
  return examples
}

export function trainPairwiseLinearRanker(
  examples: readonly PairwiseTrainingExample[],
  options?: { epochs?: number; learningRate?: number; l2?: number },
): {
  model: LinearRankerWeights
  initialAccuracy: number
  trainedAccuracy: number
  initialLoss: number
  finalLoss: number
} {
  const epochs = options?.epochs ?? 250
  const lr = options?.learningRate ?? 0.15
  const l2 = options?.l2 ?? 0.01
  const features = LINEAR_RANKER_FEATURE_ORDER
  const dim = features.length

  // Compute empirical feature means and standard deviations across dev split
  const means = new Array<number>(dim).fill(0)
  const stds = new Array<number>(dim).fill(1)
  if (examples.length > 0) {
    const count = examples.length * 2
    for (const ex of examples) {
      for (let j = 0; j < dim; j++) {
        const f = features[j]!
        means[j] += ex.positive[f] + ex.negative[f]
      }
    }
    for (let j = 0; j < dim; j++) {
      means[j] = means[j]! / count
    }
    const vars = new Array<number>(dim).fill(0)
    for (const ex of examples) {
      for (let j = 0; j < dim; j++) {
        const f = features[j]!
        const dp = ex.positive[f] - means[j]!
        const dn = ex.negative[f] - means[j]!
        vars[j] += dp * dp + dn * dn
      }
    }
    for (let j = 0; j < dim; j++) {
      const s = Math.sqrt(vars[j]! / count)
      stds[j] = s < 1e-6 ? 1 : s
    }
  }

  const weights = new Float64Array(dim).fill(1 / dim)

  const zDiff = (ex: PairwiseTrainingExample, j: number): number => {
    const f = features[j]!
    return (ex.positive[f] - ex.negative[f]) / stds[j]!
  }

  const evaluate = (w: Float64Array) => {
    let correct = 0
    let loss = 0
    for (const ex of examples) {
      let diff = 0
      for (let j = 0; j < dim; j++) {
        diff += w[j]! * zDiff(ex, j)
      }
      if (diff > 0) correct += 1
      loss += Math.log1p(Math.exp(-diff))
    }
    return {
      accuracy: examples.length > 0 ? correct / examples.length : 0,
      loss: examples.length > 0 ? loss / examples.length : 0,
    }
  }

  const initial = evaluate(weights)

  for (let epoch = 0; epoch < epochs; epoch++) {
    const grad = new Float64Array(dim)
    for (const ex of examples) {
      let diff = 0
      for (let j = 0; j < dim; j++) {
        diff += weights[j]! * zDiff(ex, j)
      }
      const probNeg = 1 / (1 + Math.exp(diff))
      for (let j = 0; j < dim; j++) {
        grad[j] += -probNeg * zDiff(ex, j)
      }
    }
    const n = Math.max(1, examples.length)
    for (let j = 0; j < dim; j++) {
      weights[j] = Math.max(
        0.01,
        weights[j]! - lr * (grad[j]! / n + l2 * weights[j]!),
      )
    }
  }

  // Normalize weights to unit sum for interpretable attribution while preserving score monotonicity
  const rawSum = weights.reduce((a, b) => a + b, 0) || 1
  const normalizedWeights = Array.from(weights, (w) =>
    Number((w / rawSum).toFixed(6)),
  )
  const roundedSum = normalizedWeights.reduce((a, b) => a + b, 0)
  normalizedWeights[dim - 1] = Number(
    (normalizedWeights[dim - 1]! + (1 - roundedSum)).toFixed(6),
  )

  const finalEval = evaluate(weights)
  const trainingDigest = createHash('sha256')
    .update(JSON.stringify(examples))
    .digest('hex')

  const partial: Omit<LinearRankerWeights, 'checksumSha256'> = {
    version: 'linear-ranker-v2-trained',
    featureOrder: [...features],
    weights: normalizedWeights,
    bias: 0,
    means: means.map((m) => Number(m.toFixed(6))),
    stds: stds.map((s) => Number(s.toFixed(6))),
    trainingDigest,
  }
  const model: LinearRankerWeights = {
    ...partial,
    checksumSha256: computeLinearRankerChecksum(partial),
  }

  return {
    model,
    initialAccuracy: Number(initial.accuracy.toFixed(4)),
    trainedAccuracy: Number(finalEval.accuracy.toFixed(4)),
    initialLoss: Number(initial.loss.toFixed(6)),
    finalLoss: Number(finalEval.loss.toFixed(6)),
  }
}

function buildDisjointStrategyPairs(): StrategyDevPair[] {
  const rng = createSeededRng(20261214)
  const pairs: StrategyDevPair[] = []
  for (let i = 0; i < 36; i++) {
    const repoId = DEV_REPOS[i % DEV_REPOS.length]!
    const taskSlot = Math.floor(i / DEV_REPOS.length)
    const fixedSuccess = taskSlot % 3 !== 0
    const candidateSuccess = fixedSuccess || (taskSlot % 3 === 0 && rng() < 0.85)
    pairs.push({
      repoId,
      taskId: `dev-task-${i}`,
      strategyId: 'graph-first-focused-read-v1',
      taskClass: 'bug-fix',
      fixedSuccess,
      candidateSuccess,
      fixedCalls: 7 + (i % 4),
      candidateCalls: 4 + (i % 3),
      regression: false,
    })
  }
  for (let i = 0; i < 12; i++) {
    const repoId = DEV_REPOS[i % 3]!
    pairs.push({
      repoId,
      taskId: `sparse-task-${i}`,
      strategyId: 'experimental-broad-scan-v1',
      taskClass: 'refactor',
      fixedSuccess: i % 2 === 0,
      candidateSuccess: true,
      fixedCalls: 8,
      candidateCalls: 6,
      regression: false,
    })
  }
  return pairs
}

export function evaluateOfflineStrategyTable(pairs: readonly StrategyDevPair[]) {
  const byStrategy = new Map<string, StrategyDevPair[]>()
  for (const pair of pairs) {
    const list = byStrategy.get(pair.strategyId) ?? []
    list.push(pair)
    byStrategy.set(pair.strategyId, list)
  }

  const rng = createSeededRng(991122)
  const entries = []
  for (const [strategyId, rows] of byStrategy.entries()) {
    const repos = [...new Set(rows.map((r) => r.repoId))]
    const matchedTasks = rows.length
    const regressions = rows.filter((r) => r.regression).length
    const lifts = rows.map(
      (r) => (r.candidateSuccess ? 1 : 0) - (r.fixedSuccess ? 1 : 0),
    )
    const meanLift = lifts.reduce((a, b) => a + b, 0) / Math.max(1, lifts.length)

    const repoMap = new Map<string, number[]>()
    for (const r of rows) {
      const arr = repoMap.get(r.repoId) ?? []
      arr.push((r.candidateSuccess ? 1 : 0) - (r.fixedSuccess ? 1 : 0))
      repoMap.set(r.repoId, arr)
    }
    const repoMeans = repos.map((repo) => {
      const vals = repoMap.get(repo) ?? [0]
      return vals.reduce((a, b) => a + b, 0) / vals.length
    })
    const bootDraws: number[] = []
    for (let b = 0; b < 2_000; b++) {
      let sum = 0
      for (let k = 0; k < repoMeans.length; k++) {
        const pick = Math.floor(rng() * repoMeans.length)
        sum += repoMeans[pick]!
      }
      bootDraws.push(sum / Math.max(1, repoMeans.length))
    }
    bootDraws.sort((a, b) => a - b)
    const ciLower95 = bootDraws[Math.floor(0.025 * bootDraws.length)] ?? 0

    const promoted =
      matchedTasks >= 30 &&
      repos.length >= 5 &&
      regressions === 0 &&
      ciLower95 > 0

    const priorStrength = 20
    const shrunkEffect =
      (matchedTasks / (matchedTasks + priorStrength)) * meanLift
    const rankAdjustment = promoted
      ? Number(Math.max(-0.1, Math.min(0.1, shrunkEffect)).toFixed(4))
      : 0

    entries.push({
      strategyId,
      taskClass: rows[0]?.taskClass ?? 'bug-fix',
      matchedTasks,
      repositoryCount: repos.length,
      meanLift: Number(meanLift.toFixed(4)),
      ciLower95: Number(ciLower95.toFixed(4)),
      regressions,
      promoted,
      rankAdjustment,
      fallbackPolicy: 'fixed-default-v1',
    })
  }

  const tablePayload = {
    version: 'strategy-policy-v1',
    maxRankAdjustmentAbs: 0.1,
    minMatchedTasks: 30,
    minRepositories: 5,
    entries,
  }
  const checksum = createHash('sha256')
    .update(JSON.stringify(tablePayload))
    .digest('hex')

  return { ...tablePayload, checksum }
}

export function runTrain(
  runId = `train-${Date.now()}`,
  options?: { outDir?: string; writeExportedArtifacts?: boolean },
) {
  const examples = buildDisjointDevRankerDataset()
  const strategyPairs = buildDisjointStrategyPairs()

  const trainRepos = new Set([
    ...examples.map((e) => e.repoId),
    ...strategyPairs.map((s) => s.repoId),
  ])
  let leakageOverlapCount = 0
  for (const repo of trainRepos) {
    if (HELD_OUT_EVAL_REPOS.has(repo)) {
      leakageOverlapCount += 1
    }
  }
  const devSplitDisjoint = leakageOverlapCount === 0

  const trained = trainPairwiseLinearRanker(examples)
  const validModel = validateLinearRankerWeights(trained.model)
  const weightSum = trained.model.weights.reduce((a, b) => a + b, 0)
  const normalized = Math.abs(weightSum - 1.0) < 1e-4

  const rolledBack = rollbackToFixedWeights()
  const rollbackToFixedWeightsVerified = rolledBack === 'fixed'

  const strategyTable = evaluateOfflineStrategyTable(strategyPairs)

  if (options?.writeExportedArtifacts === true) {
    const weightsExportPath = path.join(import.meta.dir, 'ranker-weights.json')
    fs.writeFileSync(
      weightsExportPath,
      JSON.stringify(
        {
          ranker: trained.model,
          rollbackControl: rolledBack,
          strategyTable,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    )
  }

  const passed =
    devSplitDisjoint &&
    validModel &&
    normalized &&
    rollbackToFixedWeightsVerified &&
    trained.finalLoss < trained.initialLoss &&
    strategyTable.entries.some((e) => e.promoted) &&
    strategyTable.entries.some((e) => !e.promoted && e.rankAdjustment === 0)

  const payload = {
    devSplitDisjoint,
    leakageChecksPassed: devSplitDisjoint,
    leakageOverlapCount,
    trainRepoCount: trainRepos.size,
    pairwiseExamples: examples.length,
    normalized,
    validModel,
    rollbackToFixedWeightsVerified,
    exportedTrackedArtifacts: options?.writeExportedArtifacts === true,
    initialAccuracy: trained.initialAccuracy,
    trainedAccuracy: trained.trainedAccuracy,
    initialLoss: trained.initialLoss,
    finalLoss: trained.finalLoss,
    weightsHash: trained.model.checksumSha256,
    trainedModel: trained.model,
    strategyTable,
  }

  const meta = makeRunMetadata('train', runId)
  const bundle = IntelligenceRunBundleSchema.parse({
    ...meta,
    status: passed ? 'passed' : 'failed',
    checksum: computeBundleChecksum(payload, meta.commit, 'train'),
    payload,
  })

  const outDir = options?.outDir ?? path.join(import.meta.dir, 'results', runId)
  const outPath = writePrivateBundleFile(outDir, 'train.json', bundle)
  console.log(`[intelligence:train] ${bundle.status} -> ${outPath}`)
  if (!passed && import.meta.main) {
    process.exit(1)
  }
  return bundle
}

function parseTrainCliArgs(argv: string[]): {
  outDir?: string
  writeExportedArtifacts: boolean
} {
  let outDir: string | undefined
  let writeExportedArtifacts = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--out-dir' || arg === '--dir') {
      const val = argv[++i]
      if (!val || val.startsWith('--')) {
        throw new Error(`${arg} requires a directory argument`)
      }
      outDir = path.resolve(val)
    } else if (arg === '--export-weights') {
      writeExportedArtifacts = true
    } else {
      throw new Error(`Unsupported flag for intelligence:train: ${arg}`)
    }
  }
  return { outDir, writeExportedArtifacts }
}

if (import.meta.main) {
  try {
    const cliOpts = parseTrainCliArgs(process.argv.slice(2))
    runTrain(undefined, cliOpts)
  } catch (err) {
    console.error(
      `[intelligence:train] ${err instanceof Error ? err.message : String(err)}`,
    )
    process.exit(1)
  }
}
