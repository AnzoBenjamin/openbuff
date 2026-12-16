import { expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { scoreLinearFeatures } from '../../../packages/indexer/src/ranker-model'
import { validateBundles } from '../gate'
import { computeBundleChecksum } from '../schemas'
import {
  evaluateOfflineStrategyTable,
  runTrain,
  trainPairwiseLinearRanker,
  type PairwiseTrainingExample,
  type StrategyDevPair,
} from '../train'

test('the reported loss and accuracy describe the exported ranker', () => {
  const positive = {
    rrf_score: 0.002, lexical_rrf: 0.001, symbol_rrf: 0.001, graph_rrf: 0,
    vector_rrf: 0, path_exact_bonus: 1, overlay_fresh_bonus: 0, evidence_confidence: 0.9,
  }
  const example = {
    repoId: 'dev', queryId: 'a', positive,
    negative: { ...positive, path_exact_bonus: 0, rrf_score: 0.0012345 },
  }
  const result = trainPairwiseLinearRanker([example])
  const score = (row: PairwiseTrainingExample['positive']) =>
    scoreLinearFeatures(result.model, [
      row.rrf_score, row.lexical_rrf, row.symbol_rrf, row.graph_rrf,
      row.vector_rrf, row.path_exact_bonus, row.overlay_fresh_bonus, row.evidence_confidence,
    ])
  const margin = score(example.positive) - score(example.negative)
  expect(result.finalLoss).toBe(Number(Math.log1p(Math.exp(-margin)).toFixed(6)))
  expect(result.trainedAccuracy).toBe(Number(margin > 0))
})

const pairs: StrategyDevPair[] = Array.from({ length: 30 }, (_, i) => ({
  repoId: `repo-${i % 5}`,
  taskId: `task-${i}`,
  strategyId: 'path-affinity',
  taskClass: 'bug-fix',
  fixedSuccess: false,
  candidateSuccess: true,
  fixedCalls: 5,
  candidateCalls: 4,
  regression: false,
}))

test('strategy eligibility requires distinct tasks in each task class', () => {
  expect(evaluateOfflineStrategyTable(pairs).entries[0]?.promoted).toBeTrue()
  expect(() => evaluateOfflineStrategyTable([...pairs, pairs[0]!])).toThrow(/duplicate/i)
  const split = pairs.map((p, i): StrategyDevPair => i < 15 ? p : { ...p, taskClass: 'feature' })
  const { entries } = evaluateOfflineStrategyTable(split)
  expect(entries.map(e => [e.taskClass, e.matchedTasks, e.promoted])).toEqual([
    ['bug-fix', 15, false], ['feature', 15, false],
  ])
})

test('the gate replays the model, losses and strategy decisions without exporting', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e1-replay-'))
  try {
    const file = path.join(outDir, 'train.json')
    const bundle = runTrain('replay', { outDir })
    const check = () => validateBundles([file], { requiredKinds: ['train'] })
    expect(check().errors).toEqual([])
    for (const patch of [
      { finalLoss: 0 }, { pairwiseExamples: 1 }, { trainedModel: {} },
      { strategyTable: { entries: [] } }, { weightsHash: '0'.repeat(64) },
    ]) {
      const payload = { ...bundle.payload, ...patch }
      const checksum = computeBundleChecksum(payload, bundle.commit, 'train', bundle)
      fs.writeFileSync(file, JSON.stringify({ ...bundle, payload, checksum }))
      expect(check().passed).toBeFalse()
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

test('a new label and envelope checksum cannot turn simulated training into measured evidence', () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e1-train-'))
  try {
    const file = path.join(outDir, 'train.json')
    const bundle = runTrain('relabel', { outDir })
    bundle.payload.dataSource = 'measured-development'
    bundle.payload.strategyEvidence = 'measured-development-pairs'
    bundle.checksum = computeBundleChecksum(bundle.payload, bundle.commit, 'train', bundle)
    fs.writeFileSync(file, JSON.stringify(bundle))
    expect(validateBundles([file]).errors.some(e => e.includes('train bundle'))).toBe(true)
    expect(validateBundles([file], { requiredKinds: ['train'] }).passed).toBe(false)
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})
