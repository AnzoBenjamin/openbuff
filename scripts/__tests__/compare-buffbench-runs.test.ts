import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, test } from 'bun:test'

import { compareBuffbenchRuns, compareHeldOutBuffbenchRuns } from '../compare-buffbench-runs'

function withAttempts(
  before: Record<string, unknown>[],
  after: Record<string, unknown>[],
  check: (beforeDir: string, afterDir: string) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), 'buffbench-comparison-'))
  try {
    for (const [side, attempts] of [
      ['before', before],
      ['after', after],
    ] as const) {
      const directory = join(root, side)
      mkdirSync(directory)
      attempts.forEach((extra, repeat) => {
        writeFileSync(
          join(directory, `ANALYSIS-${repeat}.json`),
          JSON.stringify({
            commitSha: extra.commitSha ?? 'fixed',
            results: [
              {
                agentId: 'fixture',
                taskId: 'fixed',
                repeat,
                languages: ['typescript'],
                providerRoute: 'offline',
                experimentId: 'fixed',
                workloadHash: 'fixed',
                measurementConfigHash: 'fixed',
                evaluatorVersion: 'fixed',
                overallScore: 8,
                cost: 1,
                durationMs: 1,
                scoringStatus: 'scored',
                costEvidence: { status: 'reported' },
                ...extra,
              },
            ],
          }),
          { flag: 'wx' },
        )
      })
    }
    check(join(root, 'before'), join(root, 'after'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('compareBuffbenchRuns measured populations and monetary totals', () => {
  test.each([{}, { error: undefined }, { error: null }])(
    'preserves healthy legacy/error compatibility: %j',
    (extra) => {
      const attempts = [{ ...extra, overallScore: 0 }, extra]
      withAttempts(attempts, attempts, (before, after) => {
        const result = compareBuffbenchRuns(before, after)
        expect(result.results[0]).toMatchObject({
          pairCount: 2,
          averageBefore: 4,
          averageAfter: 4,
        })
        expect(result.populations.before).toEqual({
          attempts: 2,
          eligibleScores: 2,
          totalCost: 2,
          unknownCostAttempts: 0,
        })
        expect(result.populations.after).toEqual(result.populations.before)
      })
    },
  )

  test('excludes empty-error scores from pairs while retaining paid attempts', () => {
    const attempts = [
      { overallScore: 0 },
      {},
      { error: '', cost: 3 },
      { error: '', cost: 3, costEvidence: { status: 'unknown' } },
    ]
    withAttempts(attempts, attempts, (before, after) => {
      const result = compareBuffbenchRuns(before, after)
      expect(result.results[0]).toMatchObject({
        pairCount: 2,
        averageBefore: 4,
        averageAfter: 4,
      })
      expect(result.populations.before).toEqual({
        attempts: 4,
        eligibleScores: 2,
        totalCost: 8,
        unknownCostAttempts: 1,
      })
      expect(result.populations.after).toEqual(result.populations.before)
      expect(result.attempts.before).toHaveLength(4)
      expect(result.attempts.after).toHaveLength(4)
    })
  })

  test('rejects comparisons without eligible pairs', () => {
    const attempts = [{ error: '' }, { error: '' }]
    withAttempts(attempts, attempts, (before, after) => {
      expect(() => compareBuffbenchRuns(before, after)).toThrow(
        'Insufficient eligible paired evidence',
      )
    })
  })

  test.each(['before', 'after', 'both'])(
    'rejects finite-input monetary overflow on %s',
    (side) => {
      const overflow = [{ cost: Number.MAX_VALUE }, { cost: Number.MAX_VALUE }]
      const healthy = [{}, {}]
      withAttempts(
        side === 'after' ? healthy : overflow,
        side === 'before' ? healthy : overflow,
        (before, after) => {
          expect(() => compareBuffbenchRuns(before, after)).toThrow(
            /Aggregate monetary cost must be finite/,
          )
        },
      )
    },
  )
})

test('held-out comparison counts unique tasks, rejects incomplete evidence, and retains failed spend', () => {
  const plan = {
    schemaVersion: 1,
    agentId: 'fixture',
    experimentId: 'fixed',
    workloadHash: 'a'.repeat(64),
    measurementConfigHash: 'b'.repeat(64),
    evaluatorVersion: 'fixed',
    providerRoute: 'offline',
    trainingTasks: [{ taskId: 'training', commitSha: 'training-commit' }],
    heldOutTasks: ['first', 'second'].map(taskId => ({
      taskId, commitSha: taskId, languages: ['typescript'], requiredChecks: ['contract'],
    })),
    repeats: 2,
    seed: 1,
    confidence: 0.95,
    minimumTasksPerLanguage: 2,
    minimumImprovement: 0.5,
    languageMargins: { typescript: 0 },
    maximumExtraCost: 3,
  }
  const baseline = plan.heldOutTasks.flatMap(task => [0, 1].map(repeat => ({
    taskId: task.taskId, commitSha: task.commitSha, languages: task.languages,
    repeat, workloadHash: plan.workloadHash,
    measurementConfigHash: plan.measurementConfigHash,
    runOutcome: { termination: 'completed' },
    finalCheckOutputs: [{ checkId: 'contract', exitCode: 0, outcome: 'passed' }],
  })))
  const candidate = baseline.map(run => ({ ...run, overallScore: 9 }))
  withAttempts(baseline, candidate, (before, after) => {
    const result = compareHeldOutBuffbenchRuns(before, after, plan)
    expect(result.qualifies).toBe(true)
    expect(result.strata[0]).toMatchObject({ language: 'typescript', taskCount: 2 })
    expect(compareHeldOutBuffbenchRuns(before, after, { ...plan, minimumTasksPerLanguage: 3 }).qualifies).toBe(false)
    expect(() => compareHeldOutBuffbenchRuns(before, after, { ...plan, trainingTasks: [plan.heldOutTasks[0]] })).toThrow()
  })
  const cancelled = {
    ...candidate[0]!, runOutcome: { termination: 'cancelled' }, cost: 4,
    finalCheckOutputs: [{ checkId: 'contract', exitCode: 1, outcome: 'failed' }],
  }
  withAttempts(baseline, [cancelled, ...candidate.slice(1)], (before, after) => {
    const result = compareHeldOutBuffbenchRuns(before, after, plan)
    expect(result.qualifies).toBe(false)
    expect(result.population.candidate).toMatchObject({ attempts: 4, observedCost: 7 })
    expect(result.reasons).toContain('Held-out attempts are missing eligible paired scores')
    expect(result.reasons).toContain('A required deterministic check failed or is missing')
  })
})
