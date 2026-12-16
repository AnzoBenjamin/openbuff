import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { evaluateStrategyPolicyCell } from '../../common/src/types/memory-six-layer'
import type { Policy } from './paired-live-arms'
import { pairedBounds } from './paired-statistics'
import {
  parseTrainCliArgs,
  readDevelopment,
  type TrainOptions,
  type VerifiedDevelopment,
} from './train-development'
import {
  computeLinearRankerChecksum,
  LINEAR_RANKER_FEATURE_ORDER,
  rollbackToFixedWeights,
  scoreLinearFeatures,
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
  taskClass: Policy['taskClass'] | 'navigation'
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

  // Score both models with the same rounded normalization used by the reader.
  const evaluate = (model: LinearRankerWeights) => {
    const score = (row: PairwiseTrainingExample['positive']) =>
      scoreLinearFeatures(model, [
        row.rrf_score, row.lexical_rrf, row.symbol_rrf, row.graph_rrf,
        row.vector_rrf, row.path_exact_bonus, row.overlay_fresh_bonus, row.evidence_confidence,
      ])
    let correct = 0
    let loss = 0
    for (const ex of examples) {
      const diff = score(ex.positive) - score(ex.negative)
      if (diff > 0) correct += 1
      loss += Math.max(0, -diff) + Math.log1p(Math.exp(-Math.abs(diff)))
    }
    return {
      accuracy: examples.length > 0 ? correct / examples.length : 0,
      loss: examples.length > 0 ? loss / examples.length : 0,
    }
  }

  const initialWeights = Array.from(weights)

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

  const initial = evaluate({ ...model, weights: initialWeights })
  const finalEval = evaluate(model)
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

export function evaluateOfflineStrategyTable(
  pairs: readonly StrategyDevPair[],
  policies?: Policy[],
) {
  const byStrategy = new Map<string, StrategyDevPair[]>()
  const seen = new Set<string>()
  for (const pair of pairs) {
    const task = JSON.stringify([pair.strategyId, pair.repoId, pair.taskId])
    if (seen.has(task)) throw new Error('Duplicate strategy task')
    seen.add(task)
    const cell = JSON.stringify([pair.strategyId, pair.taskClass])
    const list = byStrategy.get(cell) ?? []
    list.push(pair)
    byStrategy.set(cell, list)
  }

  const entries = []
  for (const rows of byStrategy.values()) {
    const { strategyId, taskClass } = rows[0]!
    const matchedTasks = rows.length
    const regressions = rows.filter((r) => r.regression || (r.fixedSuccess && !r.candidateSuccess)).length
    const repoMap = new Map<string, number[]>()
    for (const r of rows) {
      const arr = repoMap.get(r.repoId) ?? []
      arr.push(Number(r.candidateSuccess) - Number(r.fixedSuccess))
      repoMap.set(r.repoId, arr)
    }
    const repos = [...repoMap.keys()].sort()
    const repoMeans = repos.map((repo) => {
      const vals = repoMap.get(repo)!
      return vals.reduce((a, b) => a + b, 0) / vals.length
    })
    const { point: meanLift, lower95: ciLower95 } = pairedBounds(repoMeans)
    const verifiedSuccesses = rows.filter((r) => r.candidateSuccess).length
    const policy = {
      strategyId,
      strategyVersion: 'v1',
      taskClass,
      matchedTasks,
      distinctRepos: repos.length,
      verifiedSuccesses,
      verifiedFailures: matchedTasks - verifiedSuccesses,
      additionalRegressions: regressions,
      ciLower95,
    }
    if (policies && strategyId === 'path-affinity' && taskClass !== 'navigation') {
      policies.push({ ...policy, strategyId, taskClass, strategyVersion: 'v1' })
    }
    const decision = evaluateStrategyPolicyCell(policy)
    const promoted = decision.eligibleForOfflinePromotion
    const rankAdjustment = promoted ? decision.rankAdjustment : 0

    entries.push({
      strategyId,
      taskClass,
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

// Pure computation shared by the training command and the evidence verifier.
export function computeTrainingResult(
  exportedTrackedArtifacts: boolean,
  development?: VerifiedDevelopment,
) {
  const rows = development?.body.rows
  const examples = rows?.map(({ repoId, querySha256, positive, negative }) => ({
    repoId: repoId.toLowerCase(), queryId: querySha256, positive, negative,
  })) ?? buildDisjointDevRankerDataset()
  const strategyPairs = rows?.map((r) => ({
    repoId: r.repoId.toLowerCase(), taskId: r.taskId, taskClass: r.taskClass,
    strategyId: 'path-affinity', fixedSuccess: r.fixed.success,
    candidateSuccess: r.candidate.success, fixedCalls: r.fixed.calls,
    candidateCalls: r.candidate.calls, regression: r.regression,
  })) ?? buildDisjointStrategyPairs()

  const trainRepos = new Set([
    ...examples.map((e) => e.repoId),
    ...strategyPairs.map((s) => s.repoId),
  ])
  let leakageOverlapCount = 0
  for (const repo of trainRepos) {
    if (HELD_OUT_EVAL_REPOS.has(repo) || /^polyglot-monorepo-\d+$/.test(repo)) {
      leakageOverlapCount += 1
    }
  }
  const devSplitDisjoint = leakageOverlapCount === 0

  if (development && !devSplitDisjoint) throw new Error('Reserved development repository')
  const trained = trainPairwiseLinearRanker(examples)
  const validModel = validateLinearRankerWeights(trained.model)
  const weightSum = trained.model.weights.reduce((a, b) => a + b, 0)
  const normalized = Math.abs(weightSum - 1.0) < 1e-4

  const rolledBack = rollbackToFixedWeights()
  const rollbackToFixedWeightsVerified = rolledBack === 'fixed'

  const policies: Policy[] = []
  const strategyTable = evaluateOfflineStrategyTable(strategyPairs, policies)

  const passed =
    devSplitDisjoint &&
    validModel &&
    normalized &&
    rollbackToFixedWeightsVerified &&
    trained.finalLoss < trained.initialLoss &&
    strategyTable.entries.some((e) => e.promoted) &&
    (development !== undefined || strategyTable.entries.some((e) => !e.promoted && e.rankAdjustment === 0))

  const payload = {
    ...(development ? {
      dataSource: 'signed-development-v1',
      strategyEvidence: 'measured-development-pairs',
      development: development.receipt,
      policies,
    } : {
      dataSource: 'seeded-development-fixtures',
      strategyEvidence: 'simulated-development-pairs',
    }),
    devSplitDisjoint,
    leakageChecksPassed: devSplitDisjoint,
    leakageOverlapCount,
    trainRepoCount: trainRepos.size,
    pairwiseExamples: examples.length,
    normalized,
    validModel,
    rollbackToFixedWeightsVerified,
    exportedTrackedArtifacts: !development && passed && exportedTrackedArtifacts,
    initialAccuracy: trained.initialAccuracy,
    trainedAccuracy: trained.trainedAccuracy,
    initialLoss: trained.initialLoss,
    finalLoss: trained.finalLoss,
    weightsHash: trained.model.checksumSha256,
    trainedModel: trained.model,
    strategyTable,
  }

  return { payload, passed }
}

export function runTrain(
  runId = `train-${Date.now()}`,
  options: TrainOptions = {},
) {
  const revision = makeRunMetadata('train', runId)
  const development = readDevelopment(options, revision)
  const { payload, passed } = computeTrainingResult(options.writeExportedArtifacts === true, development)
  if (payload.exportedTrackedArtifacts) {
    const artifact = {
      dataSource: 'seeded-development-fixtures',
      ranker: payload.trainedModel,
      rollbackControl: rollbackToFixedWeights(),
      strategyTable: payload.strategyTable,
    }
    const targetPath = path.join(import.meta.dir, 'ranker-weights.json')
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpPath, JSON.stringify(artifact, null, 2) + '\n')
    fs.renameSync(tmpPath, targetPath)
  }

  const meta = {
    ...(payload.exportedTrackedArtifacts ? makeRunMetadata('train', runId) : revision),
    status: passed ? 'passed' : 'failed',
  }
  const bundle = IntelligenceRunBundleSchema.parse({
    ...meta,
    checksum: computeBundleChecksum(payload, meta.commit, 'train', meta),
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
