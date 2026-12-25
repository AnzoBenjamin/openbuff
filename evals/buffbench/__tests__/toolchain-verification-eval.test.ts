import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { parseVcdWaveform } from '../../../sdk/src/services/verification/pilots/hdl-vcd-pilot'
import { compareVcdWithPolicy } from '../../../sdk/src/services/verification/pilots/hdl-vcd-runner'
import { runTsPublicApiPilot } from '../../../sdk/src/services/verification/pilots/ts-api-runner'
import {
  buildMatchedTrialSchedule,
  runModelFreeTv33aEvaluation,
} from '../toolchain-verification-eval'
import {
  computeManifestSha256,
  createDefaultTv33aManifest,
  FROZEN_PRE_TV05A_BASELINE,
  validateTv33aManifest,
} from '../toolchain-verification-manifest'

describe('TV-33a baseline freeze & manifest validation', () => {
  test('default manifest validates with genuine pre-TV-05a baseline distinct from HEAD', () => {
    const manifest = createDefaultTv33aManifest()
    expect(manifest.baseline.gitCommitSha).toBe(
      FROZEN_PRE_TV05A_BASELINE.gitCommitSha,
    )
    expect(manifest.baseline.gitCommitSha).not.toBe(
      manifest.baseline.tv05aMergeCommitSha,
    )
    expect(
      validateTv33aManifest(manifest, {
        currentHeadSha: 'be96586e30000000000000000000000000000000',
      }),
    ).toEqual({ valid: true, errors: [] })
  })

  test('rejects relabeling current HEAD as the pre-TV-05a baseline', () => {
    const manifest = createDefaultTv33aManifest()
    const result = validateTv33aManifest(manifest, {
      currentHeadSha: manifest.baseline.gitCommitSha,
    })
    expect(result.valid).toBe(false)
    expect(result.errors.join(' ')).toContain(
      'Current HEAD cannot be labeled as the pre-TV-05a baseline',
    )
  })

  test('rejects tampered manifest digest and negative control expecting pass', () => {
    const manifest = createDefaultTv33aManifest()
    const tampered = { ...manifest, manifestId: 'tampered' }
    expect(validateTv33aManifest(tampered).valid).toBe(false)

    const badTasks = manifest.tasks.map((t) =>
      t.isNegativeControl ? { ...t, expectedOutcome: 'pass' as const } : t,
    )
    const { manifestSha256: _ignored, ...body } = manifest
    const badBody = { ...body, tasks: badTasks }
    const badManifest = {
      ...badBody,
      manifestSha256: computeManifestSha256(badBody),
    }
    const validation = validateTv33aManifest(badManifest)
    expect(validation.valid).toBe(false)
    expect(validation.errors.join(' ')).toContain(
      'negative control cannot expect pass',
    )
  })
})

describe('TV-33a matched-pair scheduler and denominator honesty', () => {
  test('enforces >= 3 trials per task per arm with deterministic randomized arm order', () => {
    const manifest = createDefaultTv33aManifest()
    expect(() =>
      buildMatchedTrialSchedule({
        tasks: manifest.tasks.slice(0, 2),
        arms: ['current-hooks', 'structured-handoff-only'],
        trialsPerTaskPerArm: 2,
        seed: 42,
      }),
    ).toThrow(/at least 3/)

    const schedA = buildMatchedTrialSchedule({
      tasks: manifest.tasks.slice(0, 2),
      arms: ['current-hooks', 'structured-handoff-only'],
      trialsPerTaskPerArm: 3,
      seed: 42,
    })
    const schedB = buildMatchedTrialSchedule({
      tasks: manifest.tasks.slice(0, 2),
      arms: ['current-hooks', 'structured-handoff-only'],
      trialsPerTaskPerArm: 3,
      seed: 42,
    })
    expect(schedA).toEqual(schedB)
    expect(schedA).toHaveLength(12)
    // Every scheduled trial gets its own isolated memory key.
    const uniqueMemoryKeys = new Set(schedA.map((s) => s.isolatedMemoryKey))
    expect(uniqueMemoryKeys.size).toBe(12)
  })

  test('never counts skipped/missing/aborted trials as success and blocks promotion on false passes', async () => {
    const manifest = createDefaultTv33aManifest()
    let call = 0
    const report = await runModelFreeTv33aEvaluation({
      manifest,
      arms: ['current-hooks', 'structured-handoff-only'],
      trialsPerTaskPerArm: 3,
      seed: 7,
      executor: async (task, scheduled) => {
        call++
        if (call === 1) {
          return {
            status: 'skipped',
            wallClockMs: 0,
            skipOrAbortReason: 'tool unavailable',
          }
        }
        // Inject a false pass on the first negative control for current-hooks.
        if (task.isNegativeControl && scheduled.arm === 'current-hooks') {
          return { status: 'completed', observedOutcome: 'pass', wallClockMs: 12 }
        }
        return {
          status: 'completed',
          observedOutcome: task.expectedOutcome,
          wallClockMs: 15,
        }
      },
    })

    expect(report.agentPairedTrialsExecuted).toBe(false)
    expect(report.promotionEligible).toBe(false)
    expect(
      report.promotionBlockers.some((b) => b.includes('false pass')),
    ).toBe(true)
    expect(
      report.promotionBlockers.some((b) => b.includes('skipped/missing/aborted')),
    ).toBe(true)
    expect(report.pairedComparisons).toHaveLength(1)
    expect(report.pairedComparisons[0]!.successRateDiff.applicable).toBe(true)
    // structured-handoff-only beats current-hooks because current-hooks had false passes
    expect(report.pairedComparisons[0]!.successRateDiff.meanDiff).toBeGreaterThan(0)
  })

  test('runs real model-free TS API and HDL VCD tasks through independent oracles', async () => {
    const manifest = createDefaultTv33aManifest()
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv33a-ts-'))
    try {
      const basePath = path.join(tmpDir, 'base.ts')
      const addPath = path.join(tmpDir, 'add.ts')
      const breakPath = path.join(tmpDir, 'break.ts')
      fs.writeFileSync(basePath, 'export function greet(name: string): string { return name }\n')
      fs.writeFileSync(
        addPath,
        'export function greet(name: string): string { return name }\nexport function wave(): string { return "hi" }\n',
      )
      fs.writeFileSync(
        breakPath,
        'export function greet(name: number): string { return String(name) }\n',
      )

      const vcdGood = [
        '$timescale 1ns $end',
        '$var wire 1 ! clk $end',
        '$var wire 1 " out $end',
        '$enddefinitions $end',
        '#0', '0!', '0"',
        '#5', '1!', '1"',
        '#10', '0!', '1"',
      ].join('\n')
      const vcdBad = vcdGood.replace('#5\n1!\n1"', '#5\n1!\n0"')

      const report = await runModelFreeTv33aEvaluation({
        manifest,
        profileFilter: ['ts-public-api-pilot', 'hdl-vcd-pilot'],
        arms: ['fixed-policy'],
        trialsPerTaskPerArm: 3,
        seed: 11,
        executor: async (task) => {
          const t0 = Date.now()
          if (task.taskId === 'ts-api-positive-compatible-addition') {
            const out = runTsPublicApiPilot({
              planId: task.taskId,
              projectRoot: tmpDir,
              packageName: 'demo-pkg',
              baselineEntryPath: basePath,
              candidateEntryPath: addPath,
              consumers: [{ name: 'c1', source: 'import { greet } from "demo-pkg"; const x: string = greet("a"); void x;' }],
            })
            return {
              status: 'completed',
              observedOutcome: out.result.outcome === 'pass' ? 'pass' : 'reject',
              wallClockMs: Date.now() - t0,
            }
          }
          if (task.taskId === 'ts-api-negative-narrowed-consumer-break') {
            const out = runTsPublicApiPilot({
              planId: task.taskId,
              projectRoot: tmpDir,
              packageName: 'demo-pkg',
              baselineEntryPath: basePath,
              candidateEntryPath: breakPath,
              consumers: [{ name: 'c1', source: 'import { greet } from "demo-pkg"; const x: string = greet("a"); void x;' }],
            })
            return {
              status: 'completed',
              observedOutcome: out.result.outcome === 'pass' ? 'pass' : 'reject',
              wallClockMs: Date.now() - t0,
            }
          }
          if (task.taskId === 'hdl-vcd-positive-noop-waveform') {
            const div = compareVcdWithPolicy({
              baseline: parseVcdWaveform(vcdGood),
              candidate: parseVcdWaveform(vcdGood),
              policy: { selectedSignals: ['out'], clockSignal: 'clk', expectedTimescale: '1ns' },
            })
            return {
              status: 'completed',
              observedOutcome: div.status === 'match' ? 'pass' : 'reject',
              wallClockMs: Date.now() - t0,
            }
          }
          const div = compareVcdWithPolicy({
            baseline: parseVcdWaveform(vcdGood),
            candidate: parseVcdWaveform(vcdBad),
            policy: { selectedSignals: ['out'], clockSignal: 'clk', expectedTimescale: '1ns' },
          })
          return {
            status: 'completed',
            observedOutcome: div.status === 'match' ? 'pass' : 'reject',
            wallClockMs: Date.now() - t0,
          }
        },
      })

      expect(report.trials).toHaveLength(12)
      expect(report.byProfile).toHaveLength(2)
      for (const summary of report.byProfile) {
        expect(summary.totalScheduled).toBe(6)
        expect(summary.completed).toBe(6)
        expect(summary.independentSuccesses).toBe(6)
        expect(summary.falsePasses).toBe(0)
        expect(summary.falseRejections).toBe(0)
      }
      // Still not promotionEligible because agent paired trials and 30-task/5-repo gates are not met.
      expect(report.promotionEligible).toBe(false)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
