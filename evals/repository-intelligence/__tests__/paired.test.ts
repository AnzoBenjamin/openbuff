import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { validateBundles } from '../gate'
import {
  evaluatePairedExperiment,
  generateOfflinePairedFixtureAttempts,
  runLivePairedCorpus,
  runPaired,
} from '../paired'
import { computeBundleChecksum, PairedArmSchema } from '../schemas'

const rows = generateOfflinePairedFixtureAttempts()
const fixed = 'new-index-new-memory-fixed-strategy'
const primary = 'new-index-memory-off'

describe('paired assignment and scoring', () => {
  test('scores only complete six-arm, two-family, three-seed task blocks', () => {
    const summary = evaluatePairedExperiment(rows)
    expect(summary.failureReasons).toEqual([])
    expect(summary.attemptCount).toBe(300 * 6 * 2 * 3)
    expect(summary.matchedAttemptCount).toBe(summary.attemptCount)
    expect(Object.keys(summary.modelFamilyLifts)).toHaveLength(2)
    expect(Object.keys(summary.armAggregates).sort()).toEqual(
      [...PairedArmSchema.options].sort(),
    )
    expect(summary.strategyCiLower95).toBeGreaterThan(0)
    expect(summary.primaryCiUpper95).toBeGreaterThan(summary.primaryCiLower95)
    expect(summary.armAggregates['full-system']!.totalCostUsd).toBeGreaterThan(
      0,
    )
    expect(
      summary.taskFamilyEffects['adversarial-stale-history']!.tasks,
    ).toBeGreaterThan(0)
    expect(evaluatePairedExperiment([...rows].reverse())).toEqual(summary)
  })

  test('rejects the two-arm and single-pair probe even with nominal coverage', () => {
    const two = rows.filter(
      (row) => row.arm === primary || row.arm === 'full-system',
    )
    const one = two.filter(
      (row) =>
        row.seed === 0 &&
        row.modelFamily === rows[0]!.modelFamily &&
        (row.arm === 'full-system' ||
          (row.repoId === rows[0]!.repoId && row.taskId === rows[0]!.taskId)),
    )
    for (const subset of [
      two,
      one,
      rows.filter((row) => row.seed !== 1),
      rows.filter((row) => row.modelFamily === rows[0]!.modelFamily),
    ]) {
      const summary = evaluatePairedExperiment(subset)
      expect(summary.passed).toBe(false)
      expect(summary.repositoryCount).toBe(0)
      expect(summary.taskCount).toBe(0)
      expect(summary.matchedAttemptCount).toBe(0)
      expect(summary.primaryCiLower95).toBe(0)
    }
  })

  test('rejects duplicates, inconsistent families, seed swaps, and partial extra blocks', () => {
    const first = rows[0]!
    for (const invalid of [
      rows.slice(1),
      [...rows, { ...first, attemptId: 'other' }],
      [{ ...first, attemptId: rows[1]!.attemptId }, ...rows.slice(1)],
      [{ ...first, taskFamily: 'feature' as const }, ...rows.slice(1)],
      [{ ...first, seed: 99 }, ...rows.slice(1)],
    ]) {
      const result = evaluatePairedExperiment(invalid)
      expect(result.passed).toBe(false)
      expect(result.taskCount).toBeLessThan(300)
    }
    const extra = evaluatePairedExperiment([
      ...rows,
      { ...first, taskId: 'extra', attemptId: 'extra' },
    ])
    expect(extra.taskCount).toBe(300)
    expect(extra.passed).toBe(false)
  })

  test('uses repository weighting for model-family effects and retains unresolved attempts', () => {
    const targeted = rows.map((row) => {
      if (
        row.modelFamily !== rows[0]!.modelFamily ||
        (row.arm !== primary && row.arm !== 'full-system')
      )
        return row
      const success = (row.arm === primary) === (row.repoId === rows[0]!.repoId)
      return { ...row, success, firstPassSuccess: success }
    })
    // Give the losing repository ten times as many tasks as the others.
    const extra = Array.from({ length: 9 }, (_, i) =>
      targeted
        .filter((r) => r.repoId === rows[0]!.repoId)
        .map((r) => ({
          ...r,
          attemptId: `${r.attemptId}-${i}`,
          taskId: `${r.taskId}-${i}`,
        })),
    ).flat()
    const result = evaluatePairedExperiment([...targeted, ...extra])
    expect(result.modelFamilyLifts[rows[0]!.modelFamily]).toBeCloseTo(
      28 / 30,
      10,
    )
    expect(result.taskCount).toBe(390)
    expect(result.armAggregates['full-system']!.runs).toBe(390 * 2 * 3)
    const negative = targeted.map((r) =>
      r.modelFamily === rows[0]!.modelFamily &&
      (r.arm === primary || r.arm === 'full-system')
        ? { ...r, success: !r.success, firstPassSuccess: !r.success }
        : r,
    )
    expect(
      evaluatePairedExperiment(negative).failureReasons.join(' '),
    ).toContain('negative-model-family-lift')
  })

  test('strategy must improve resolution or reduce calls at equal or better resolution', () => {
    const tied = rows.map((row) =>
      row.arm === fixed || row.arm === 'full-system'
        ? { ...row, success: true, firstPassSuccess: true, toolCalls: 7 }
        : row,
    )
    expect(evaluatePairedExperiment(tied).passed).toBe(false)
    const fewer = tied.map((row) =>
      row.arm === 'full-system' ? { ...row, toolCalls: 6 } : row,
    )
    const summary = evaluatePairedExperiment(fewer)
    expect(summary.strategyCallsCiUpper95).toBe(-1)
    expect(summary.passed).toBe(true)
    const firstFixed = tied.findIndex((r) => r.arm === fixed)
    const noisy = tied.map((row, index) =>
      index === firstFixed
        ? { ...row, success: false, firstPassSuccess: false }
        : row,
    )
    const weak = evaluatePairedExperiment(noisy)
    expect(weak.strategyVsFixedLift).toBeGreaterThan(0)
    expect(weak.strategyCiLower95).toBe(0)
    expect(weak.passed).toBe(false)
  })

  test('trust, tampering, missing usage and missing resolved denominators block the score', () => {
    for (const change of [
      { wrongRoleReuse: 1 },
      { staleEvidenceUsed: 1 },
      { tampered: true },
      { latencyMs: 0 },
      { tokens: 0 },
      { costUsd: 0 },
    ]) {
      expect(
        evaluatePairedExperiment([{ ...rows[0]!, ...change }, ...rows.slice(1)])
          .passed,
      ).toBe(false)
    }
    const noControl = rows.map((row) =>
      row.arm === primary
        ? { ...row, success: false, firstPassSuccess: false }
        : row,
    )
    expect(evaluatePairedExperiment(noControl).passed).toBe(false)
    const costly = rows.map((row) =>
      row.arm === 'full-system'
        ? { ...row, tokens: 4401, latencyMs: 9901 }
        : row,
    )
    const failures = evaluatePairedExperiment(costly).failureReasons.join(' ')
    expect(failures).toContain('median-tokens')
    expect(failures).toContain('median-latency')
  })
})

describe('paired evidence provenance', () => {
  test('live preflight cannot fall through to an SDK call or execute corpus commands', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e1-live-'))
    try {
      const manifest = path.join(dir, 'tasks.json')
      for (const contents of [
        '{',
        '{}',
        '{"tasks":[]}',
        JSON.stringify({
          tasks: [
            {
              taskId: 'a',
              repoId: 'repo',
              taskFamily: 'bug-fix',
              repoPath: 'missing',
              prompt: 'test',
              verifyCommand: 'exit 1',
              seeds: [1, 1, 2],
              arms: ['full-system'],
            },
          ],
        }),
      ]) {
        fs.writeFileSync(manifest, contents)
        const bundle = await runLivePairedCorpus('live', dir, dir, ['a', 'b'])
        expect(bundle.status).toBe('incomplete')
        expect(bundle.payload.completedPairs).toBe(0)
        expect(bundle.reason).toContain('manifest')
      }
      const tasks = Array.from({ length: 300 }, (_, index) => {
        const repoId = `repo-${index % 30}`
        fs.mkdirSync(path.join(dir, repoId), { recursive: true })
        return {
          repoId,
          repoPath: repoId,
          taskId: String(index),
          taskFamily: 'feature',
          prompt: 'test',
          verifyCommand: 'exit 1',
          historyBoundary: 'prior',
          seeds: [1, 2, 3],
          arms: PairedArmSchema.options,
        }
      })
      fs.writeFileSync(
        manifest,
        JSON.stringify({
          tasks,
          models: ['a', 'b'].map((id) => ({
            family: id,
            modelId: id,
            providerId: id,
          })),
          ceilings: { tokens: 500, costUsd: 1, elapsedMs: 5000 },
        }),
      )
      const missing = await runLivePairedCorpus('live', dir, dir, ['a'])
      expect(missing.reason).toBe('missing-configured-byok-provider')
      const configured = await runLivePairedCorpus('live', dir, dir, ['a', 'b'])
      expect(configured.reason).toContain('verification-unavailable')
      expect(configured.status).toBe('incomplete')
      expect(configured.payload.completedPairs).toBe(0)
      const cli = spawnSync(
        process.execPath,
        [
          '--no-env-file',
          '--no-install',
          path.resolve(import.meta.dir, '../paired.ts'),
          '--out-dir',
          dir,
          '--opt-in-live',
          '--corpus-dir',
          dir,
        ],
        { encoding: 'utf8' },
      )
      expect(cli.status).toBe(1)
      expect(cli.stderr).not.toContain('Unsupported flag')
      expect(() =>
        runPaired('mixed', ['--opt-in', '--offline-fixture'], { outDir: dir }),
      ).toThrow()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a recomputed checksum cannot convert a dry run into live evidence or hide a forged score', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e1-replay-'))
    try {
      const file = path.join(dir, 'paired.json')
      const bundle = runPaired('test', ['--offline-fixture'], { outDir: dir })
      expect(bundle.dryRun).toBe(true)
      const check = (allowDryRun: boolean) => {
        bundle.checksum = computeBundleChecksum(
          bundle.payload,
          bundle.commit,
          bundle.kind,
          bundle,
        )
        fs.writeFileSync(file, JSON.stringify(bundle))
        return validateBundles([file], {
          requiredKinds: ['paired'],
          allowDryRun,
        })
      }
      expect(check(true).passed).toBe(true)
      expect(check(true).scorecard.releaseCertified).toBe(false)
      for (const change of [
        { clockSource: 'synthetic' },
        { runId: 'different-run' },
        { dryRun: false },
      ]) {
        fs.writeFileSync(file, JSON.stringify({ ...bundle, ...change }))
        const altered = validateBundles([file], {
          requiredKinds: ['paired'],
          allowDryRun: true,
        })
        expect(altered.errors.join('\n')).toContain('Checksum mismatch')
      }
      const summary = bundle.payload.summary
      bundle.payload.summary = { passed: true, primaryCiLower95: 1 }
      expect(check(true).passed).toBe(false)
      bundle.payload.summary = summary
      bundle.dryRun = false
      bundle.payload.mode = 'live-paired-sdk'
      delete bundle.reason
      expect(check(false).passed).toBe(false)
      expect(check(true).passed).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
