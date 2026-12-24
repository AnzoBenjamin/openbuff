import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createSqliteVerificationEvidenceStore } from '../../sqlite-evidence-store'
import {
  navigateVcdArtifactWindow,
  runHdlVcdPilot,
  type VcdComparisonPolicy,
} from '../hdl-vcd-runner'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

// 5-cycle counter VCD with clk (!), rst (@), count (#)
// Cycle 0 (t=10): rst=1 (active reset — values masked by reset policy)
// Cycle 1 (t=30): rst=0, count=b0001
// Cycle 2 (t=50): rst=0, count=b0010
// Cycle 3 (t=70): rst=0, count=b0011
// Cycle 4 (t=90): rst=0, count=b0100
const BASELINE_VCD = `$timescale 1ns $end
$scope module counter_tb $end
$var wire 1 ! clk $end
$var wire 1 @ rst $end
$var reg 4 # count $end
$upscope $end
$enddefinitions $end
#0
0!
1@
bx #
#10
1!
b0000 #
#20
0!
#30
1!
0@
b0001 #
#40
0!
#50
1!
b0010 #
#60
0!
#70
1!
b0011 #
#80
0!
#90
1!
b0100 #
`

// Candidate differs during reset (cycle 0, masked by reset policy) AND has a planted bug at cycle 3 (t=70: b0111 vs b0011).
const CANDIDATE_DIVERGED_VCD = `$timescale 1ns $end
$scope module counter_tb $end
$var wire 1 ! clk $end
$var wire 1 @ rst $end
$var reg 4 # count $end
$upscope $end
$enddefinitions $end
#0
0!
1@
bx #
#10
1!
b1111 #
#20
0!
#30
1!
0@
b0001 #
#40
0!
#50
1!
b0010 #
#60
0!
#70
1!
b0111 #
#80
0!
#90
1!
b0100 #
`

const POLICY: VcdComparisonPolicy = {
  clockSignal: 'clk',
  resetSignal: 'rst',
  resetActiveValue: '1',
  selectedSignals: ['count'],
  expectedTimescale: '1ns',
  unknownValuePolicy: 'strict',
  signalSourceMap: {
    count: 'rtl/counter.sv:28',
  },
}

describe('TV-08 HDL VCD first-divergence debugging pilot', () => {
  test('no-op waveform matches across all cycles with observation-only claim', () => {
    const out = runHdlVcdPilot({
      planId: 'tv08-noop',
      projectRoot: '/workspace/rtl',
      scope: 'rtl/counter.sv',
      baselineVcd: BASELINE_VCD,
      candidateVcd: BASELINE_VCD,
      policy: POLICY,
    })

    expect(out.result.outcome).toBe('pass')
    expect(out.result.claimKind).toBe('observation')
    expect(out.result.parserComplete).toBe(true)
    expect(out.divergence).toEqual({ status: 'match', comparedCycles: 5 })
    expect(out.result.notice).toContain('not formal proof')
  })

  test('planted logic change reports exact first differing cycle after reset, with source link and TV-04 bounded waveform navigation', () => {
    const dir = makeTempDir('tv08-store-')
    const store = createSqliteVerificationEvidenceStore({
      storageDir: dir,
    })
    const accessScope = {
      worktreeScope: '/workspace/rtl',
      sessionId: 'tv08-session',
    }

    try {
      const out = runHdlVcdPilot({
        planId: 'tv08-diverged',
        projectRoot: '/workspace/rtl',
        scope: 'rtl/counter.sv',
        baselineVcd: BASELINE_VCD,
        candidateVcd: CANDIDATE_DIVERGED_VCD,
        policy: POLICY,
        evidenceStore: store,
        accessScope,
      })

      expect(out.result.outcome).toBe('fail')
      expect(out.result.parserComplete).toBe(true)
      expect(out.baselineArtifactId).toBeDefined()
      expect(out.candidateArtifactId).toBeDefined()
      expect(out.divergence.status).toBe('diverged')
      if (out.divergence.status === 'diverged') {
        // Cycle 0 was masked by rst=1; exact planted divergence is cycle 3 (t=70)
        expect(out.divergence.cycle).toBe(3)
        expect(out.divergence.timestamp).toBe(70)
        expect(out.divergence.signal).toBe('count')
        expect(out.divergence.baselineValue).toBe('b0011')
        expect(out.divergence.candidateValue).toBe('b0111')
        expect(out.divergence.sourceLocation).toBe('rtl/counter.sv:28')
      }
      if (out.result.payload.kind === 'trace') {
        expect(out.result.payload.firstDivergence?.cycleOrStep).toBe(3)
        expect(out.result.payload.firstDivergence?.signalOrLocation).toBe(
          'count (rtl/counter.sv:28)',
        )
      }

      // Navigate bounded waveform window around cycle 3 using TV-04 store (zero code execution)
      const nav = navigateVcdArtifactWindow({
        store,
        scope: accessScope,
        artifactId: out.candidateArtifactId!,
        centerCycle: 3,
        windowRadius: 1,
        clockSignal: 'clk',
      })
      expect(nav.ok).toBe(true)
      if (nav.ok) {
        expect(nav.window.totalCycles).toBe(5)
        expect(nav.window.samples.map((s) => s.cycle)).toEqual([2, 3, 4])
        expect(nav.window.samples[1]?.values.count).toBe('b0111')
        expect(nav.window.byteWindow.length).toBeGreaterThan(0)
      }
    } finally {
      store.close()
    }
  })

  test('unknown-value policy distinguishes ignore-x-z vs mismatch-on-x', () => {
    const vcdWithX = BASELINE_VCD.replace('b0010 #', 'b0x10 #')

    const ignored = runHdlVcdPilot({
      planId: 'tv08-x-ignore',
      projectRoot: '/workspace/rtl',
      scope: 'rtl/counter.sv',
      baselineVcd: BASELINE_VCD,
      candidateVcd: vcdWithX,
      policy: { ...POLICY, unknownValuePolicy: 'ignore-x-z' },
    })
    expect(ignored.result.outcome).toBe('pass')

    const flagged = runHdlVcdPilot({
      planId: 'tv08-x-flag',
      projectRoot: '/workspace/rtl',
      scope: 'rtl/counter.sv',
      baselineVcd: vcdWithX,
      candidateVcd: vcdWithX,
      policy: { ...POLICY, unknownValuePolicy: 'mismatch-on-x' },
    })
    expect(flagged.result.outcome).toBe('fail')
    expect(flagged.divergence.status).toBe('diverged')
    if (flagged.divergence.status === 'diverged') {
      expect(flagged.divergence.cycle).toBe(2)
    }
  })

  test('incompatible timescale, missing signal, misaligned timestamps, or truncated capture is inconclusive', () => {
    const wrongTimescale = runHdlVcdPilot({
      planId: 'tv08-bad-ts',
      projectRoot: '/workspace/rtl',
      scope: 'rtl/counter.sv',
      baselineVcd: BASELINE_VCD,
      candidateVcd: BASELINE_VCD.replace('$timescale 1ns $end', '$timescale 1ps $end'),
      policy: POLICY,
    })
    expect(wrongTimescale.result.outcome).toBe('inconclusive')
    expect(wrongTimescale.result.parserComplete).toBe(false)

    const missingSignal = runHdlVcdPilot({
      planId: 'tv08-missing-sig',
      projectRoot: '/workspace/rtl',
      scope: 'rtl/counter.sv',
      baselineVcd: BASELINE_VCD,
      candidateVcd: BASELINE_VCD,
      policy: { ...POLICY, selectedSignals: ['count', 'nonexistent_sig'] },
    })
    expect(missingSignal.result.outcome).toBe('inconclusive')

    const truncated = runHdlVcdPilot({
      planId: 'tv08-trunc',
      projectRoot: '/workspace/rtl',
      scope: 'rtl/counter.sv',
      baselineVcd: BASELINE_VCD,
      candidateVcd: `${BASELINE_VCD}\nTRUNCATED\n`,
      policy: POLICY,
    })
    expect(truncated.result.outcome).toBe('inconclusive')
    expect(truncated.result.parserComplete).toBe(false)
  })

  test('requesting a missing simulator reports unavailable without faking simulation', () => {
    const out = runHdlVcdPilot({
      planId: 'tv08-missing-sim',
      projectRoot: '/workspace/rtl',
      scope: 'rtl/counter.sv',
      baselineVcd: BASELINE_VCD,
      candidateVcd: BASELINE_VCD,
      policy: POLICY,
      requireSimulator: 'verilator',
      simulatorExecutable: '/nonexistent/verilator-bin',
    })
    expect(out.result.outcome).toBe('unavailable')
    expect(out.result.notice).toContain('never auto-installs')
  })
})
