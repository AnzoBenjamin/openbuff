import { describe, expect, test } from 'bun:test'

import { runAdapterConformanceCheck } from '../../adapter-registry'
import { createHdlVcdDivergenceAdapter } from '../hdl-vcd-pilot'
import { createRustBorrowRepairAdapter } from '../rust-borrow-pilot'
import { createTsPublicApiAdapter } from '../ts-api-pilot'

const BASELINE_VCD = `$timescale 1ns $end
$var wire 1 ! clk $end
$var wire 1 " valid $end
$enddefinitions $end
#0
0!
0"
#10
1!
0"
#20
0!
1"
`

const DIVERGED_VCD = `$timescale 1ns $end
$var wire 1 ! clk $end
$var wire 1 " valid $end
$enddefinitions $end
#0
0!
0"
#10
1!
0"
#20
0!
0"
`

describe('TV-06, TV-07, TV-08 decoder fixture conformance (not end-to-end qualification)', () => {
  test('TV-06 Rust borrow-repair pilot satisfies conformance kit and enforces observed test counts', () => {
    const adapter = createRustBorrowRepairAdapter({ requiredTests: 2, toolchainVersion: 'cargo 1.85.0' })
    const borrowJson = JSON.stringify({
      reason: 'compiler-message',
      message: {
        message: 'cannot borrow `x` as mutable because it is also borrowed as immutable',
        code: { code: 'E0502' },
        level: 'error',
        spans: [{ file_name: 'src/lib.rs', line_start: 14, column_start: 5, is_primary: true }],
      },
    })

    const conformance = runAdapterConformanceCheck(adapter, {
      positive: {
        stdout: 'running 2 tests\ntest first ... ok\ntest second ... ok\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s',
        stderr: '',
        exitCode: 0,
      },
      seededNegative: { stdout: borrowJson, stderr: '', exitCode: 101 },
      incomplete: { stdout: 'OPENBUFF_TRUNCATED', stderr: '', exitCode: 0 },
    })
    expect(conformance).toEqual({ adapterId: 'rust-borrow-pilot', passed: true, failures: [] })

    // Compile-only (0 observed tests when 2 required) cannot pass!
    const compileOnly = adapter.decodeOutput({
      planId: 'p1',
      projectRoot: '/repo',
      scope: 'rust/crate',
      inputManifestHash: 'a'.repeat(64),
      stdout: '',
      stderr: '',
      exitCode: 0,
    })
    expect(compileOnly.outcome).toBe('inconclusive')
    expect(compileOnly.notice).toContain('Compile-only')
  })

  test('TV-07 TypeScript public-API pilot satisfies conformance kit and reports named breaking consumers', () => {
    const adapter = createTsPublicApiAdapter({ toolchainVersion: 'tsc 5.5.4' })
    const conformance = runAdapterConformanceCheck(adapter, {
      positive: {
        stdout: JSON.stringify({
          baseline: [{ symbol: 'run', signature: '(x: string) => void' }],
          candidate: [
            { symbol: 'run', signature: '(x: string) => void' },
            { symbol: 'runAsync', signature: '(x: string) => Promise<void>' },
          ],
          consumerChecks: [{ consumer: 'sdk-consumer', symbol: 'run', passed: true }],
        }),
        stderr: '',
        exitCode: 0,
      },
      seededNegative: {
        stdout: JSON.stringify({
          baseline: [{ symbol: 'run', signature: '(x: string) => void' }],
          candidate: [{ symbol: 'run', signature: '(x: number) => void' }],
          consumerChecks: [{ consumer: 'sdk-consumer', symbol: 'run', passed: false, error: 'TS2345' }],
        }),
        stderr: '',
        exitCode: 0,
      },
      incomplete: { stdout: '{broken-json', stderr: '', exitCode: 0 },
    })
    expect(conformance).toEqual({ adapterId: 'ts-public-api-pilot', passed: true, failures: [] })
  })

  test('TV-08 HDL VCD first-divergence pilot identifies exact cycle/signal and satisfies conformance kit', () => {
    const adapter = createHdlVcdDivergenceAdapter({ selectedSignals: ['clk', 'valid'] })
    const conformance = runAdapterConformanceCheck(adapter, {
      positive: {
        stdout: JSON.stringify({ baselineVcd: BASELINE_VCD, candidateVcd: BASELINE_VCD }),
        stderr: '',
        exitCode: 0,
      },
      seededNegative: {
        stdout: JSON.stringify({ baselineVcd: BASELINE_VCD, candidateVcd: DIVERGED_VCD }),
        stderr: '',
        exitCode: 0,
      },
      incomplete: {
        stdout: JSON.stringify({ baselineVcd: BASELINE_VCD, candidateVcd: `${BASELINE_VCD}\nTRUNCATED` }),
        stderr: '',
        exitCode: 0,
      },
    })
    expect(conformance).toEqual({ adapterId: 'hdl-vcd-pilot', passed: true, failures: [] })

    const diverged = adapter.decodeOutput({
      planId: 'p-vcd',
      projectRoot: '/repo',
      scope: 'rtl/alu.sv',
      inputManifestHash: 'b'.repeat(64),
      stdout: JSON.stringify({ baselineVcd: BASELINE_VCD, candidateVcd: DIVERGED_VCD }),
      stderr: '',
      exitCode: 0,
    })
    expect(diverged.outcome).toBe('fail')
    expect(diverged.payload).toMatchObject({
      kind: 'trace',
      artifactFormat: 'vcd',
      firstDivergence: {
        cycleOrStep: 20,
        signalOrLocation: 'valid',
      },
    })
  })
})
