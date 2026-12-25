import { describe, expect, test } from 'bun:test'

import { validateVerificationResult } from '@codebuff/common/types/toolchain-verification'

import { createRustBorrowRepairAdapter, parseCargoJsonAndTestOutput } from '../rust-borrow-pilot'

const finished = (success: boolean) => JSON.stringify({ reason: 'build-finished', success })
const summary = (passed: number, failed = 0, ignored = 0) =>
  `test result: ${failed ? 'FAILED' : 'ok'}. ${passed} passed; ${failed} failed; ${ignored} ignored; 0 measured; 0 filtered out; finished in 0.00s`
const suite = (names: string[]) => [
  `running ${names.length} tests`, ...names.map((name) => `test ${name} ... ok`), summary(names.length),
].join('\n')

function decode(stdout: string, requiredTests = 2, exitCode = 0) {
  const result = createRustBorrowRepairAdapter({ requiredTests, toolchainVersion: 'fixture' }).decodeOutput({
    planId: 'p', projectRoot: '/repo', scope: 'Cargo.toml', inputManifestHash: 'a'.repeat(64),
    stdout, stderr: '', exitCode,
  })
  expect(validateVerificationResult(result).ok).toBe(true)
  return result
}

describe('TV06 Cargo decoder evidence boundaries', () => {
  test('actual-shaped Cargo JSON and multiple named suites reconcile independently', () => {
    const output = [finished(true), suite([]), suite(['first']), suite(['second'])].join('\n')
    const result = decode(output)
    expect(result.outcome).toBe('pass')
    expect(result.payload).toMatchObject({
      kind: 'executed-cases', executedCases: 2, passedCases: 2, failedCases: 0, skippedCases: 0,
      caseIds: ['first:ok', 'second:ok'],
    })
  })

  test.each([
    ['summary only', summary(2)],
    ['missing names', `running 2 tests\n${summary(2)}`],
    ['missing one name', `running 2 tests\ntest first ... ok\n${summary(2)}`],
    ['missing header', `test first ... ok\ntest second ... ok\n${summary(2)}`],
    ['wrong status count', `running 2 tests\ntest first ... ok\ntest second ... FAILED\n${summary(2)}`],
    ['header mismatch', `running 3 tests\ntest first ... ok\ntest second ... ok\n${summary(2)}`],
    ['truncated suite', 'running 2 tests\ntest first ... ok'],
    ['malformed summary', 'running 1 test\ntest first ... ok\ntest result: ok. 1 passed;'],
    ['malformed name', `running 1 test\ntest first ... pending\n${summary(1)}`],
    ['malformed JSON', `${suite(['first', 'second'])}\n{"reason":`],
    ['truncation marker', `${suite(['first', 'second'])}\nOPENBUFF_TRUNCATED`],
    ['duplicate within suite', suite(['same', 'same'])],
    ['duplicate across suites', `${suite(['same'])}\n${suite(['same'])}`],
    ['aggregate balances but suites mismatch', `running 1 test\ntest first ... ok\n${summary(2)}\nrunning 1 test\ntest second ... ok\n${summary(0)}`],
  ])('%s cannot pass or emit invalid case IDs', (_label, output) => {
    const result = decode(output)
    expect(result.outcome).toBe('inconclusive')
    expect(result.parserComplete).toBe(false)
    expect(result.payload.kind).toBe('diagnostics')
  })

  test('ignored tests are included in executedCases but never pass required checks', () => {
    const result = decode(`running 3 tests\ntest first ... ok\ntest second ... ok\ntest ignored ... ignored, requires network\n${summary(2, 0, 1)}`)
    expect(result.outcome).toBe('inconclusive')
    expect(result.payload).toMatchObject({
      kind: 'executed-cases', requiredCases: 2, executedCases: 3, passedCases: 2, failedCases: 0, skippedCases: 1,
    })
  })

  test('failed named tests fail even with exit zero', () => {
    expect(decode(`running 1 test\ntest first ... FAILED\n${summary(0, 1)}`, 1).outcome).toBe('fail')
  })

  test('ambiguous duplicate names with different statuses are rejected too', () => {
    const output = `running 2 tests\ntest same ... ok\ntest same ... ignored\n${summary(1, 0, 1)}`
    expect(decode(output, 1).parserComplete).toBe(false)
  })

  test('check requires explicit successful compiler completion, not empty exit zero', () => {
    for (const output of ['', 'Finished dev profile', '{"reason":"compiler-artifact"}', '{"reason":"build-finished"}', '{"reason":"build-finished","success":"true"}']) {
      expect(decode(output, 0).outcome).toBe('inconclusive')
    }
    // A marker is transcript evidence only, not host authority or confinement.
    expect(decode(finished(true), 0).outcome).toBe('pass')
    expect(decode(finished(false), 0).outcome).toBe('fail')
    expect(decode(`${finished(false)}\n${finished(true)}`, 0).outcome).toBe('fail')
    expect(decode(`${finished(true)}\n${finished(true)}`, 0).outcome).toBe('inconclusive')
    expect(decode(`${finished(false)}\n${suite(['first', 'second'])}`).outcome).toBe('fail')
  })

  test('empty test evidence and insufficient counts cannot pass', () => {
    expect(decode('').outcome).toBe('inconclusive')
    expect(decode(suite(['first'])).outcome).toBe('inconclusive')
    expect(parseCargoJsonAndTestOutput(suite(['first'])).observedPassedTests).toBe(1)
  })

  test('qualified runtime requires one complete unfiltered suite per metadata target', () => {
    const good = `${suite([])}\n${suite(['protected_contract'])}`
    const parse = (text: string) => parseCargoJsonAndTestOutput(text, { expectedSuites: 2 })
    expect(parse(good).parserComplete).toBe(true)
    for (const bad of [suite(['protected_contract']), `${good}\n${suite([])}`,
      good.replace('0 filtered', '1 filtered'), `${good}\nnoise`, `${good}\n${finished(true)}`,
      `${suite(['duplicate'])}\n${suite(['duplicate'])}`]) {
      expect(parse(bad).parserComplete).toBe(false)
    }
  })

  test('requiredTests is bounded, finite and integral', () => {
    for (const requiredTests of [-1, 0.5, NaN, Infinity, 10_001, Number.MAX_SAFE_INTEGER]) {
      expect(() => createRustBorrowRepairAdapter({ requiredTests })).toThrow(RangeError)
    }
    expect(() => createRustBorrowRepairAdapter({ requiredTests: 10_000 })).not.toThrow()
    expect(() => createRustBorrowRepairAdapter({ requiredTests: 0 })).not.toThrow()
  })
})
