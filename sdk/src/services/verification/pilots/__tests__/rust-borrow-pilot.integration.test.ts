import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { PATCH_PROPOSAL_SCHEMA_VERSION } from '@codebuff/common/types/patch-proposal'
import type {
  FrozenInvestigationBasis,
  HypothesisProposal,
} from '@codebuff/common/types/verification-investigation'

import { runRustBorrowRepairPilot } from '../rust-borrow-runner'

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

const sha256 = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex')

const CARGO_TOML = `[package]
name = "borrow_pilot_fixture"
version = "0.1.0"
edition = "2021"
`

// Baseline with a real Rust E0502 borrow conflict (immutable borrow held across mutable borrow).
const BASELINE_LIB_RS = `pub fn append_first_if_positive(items: &mut Vec<i32>) -> i32 {
    let first = &items[0];
    if *first > 0 {
        items.push(*first);
    }
    *first
}
`

// Protected oracle tests outside candidate write scope.
const BEHAVIOR_TEST_RS = `use borrow_pilot_fixture::append_first_if_positive;

#[test]
fn appends_positive_first_element() {
    let mut v = vec![7, 2];
    let first = append_first_if_positive(&mut v);
    assert_eq!(first, 7);
    assert_eq!(v, vec![7, 2, 7]);
}

#[test]
fn skips_non_positive_first_element() {
    let mut v = vec![-3, 5];
    let first = append_first_if_positive(&mut v);
    assert_eq!(first, -3);
    assert_eq!(v, vec![-3, 5]);
}
`

// Proposal 1: fails compilation with a distinct type error (E0308).
const PROPOSAL_1_BAD_COMPILE = `pub fn append_first_if_positive(items: &mut Vec<i32>) -> i32 {
    let first: &str = items[0];
    if first > 0 {
        items.push(first);
    }
    first
}
`

// Proposal 2: compiles cleanly, but pushes the wrong value (fails behavior test).
const PROPOSAL_2_WRONG_LOGIC = `pub fn append_first_if_positive(items: &mut Vec<i32>) -> i32 {
    let first = items[0];
    if first > 0 {
        items.push(0);
    }
    first
}
`

// Proposal 3: narrows borrow by copying i32 before mutable push — compiles and passes all tests.
const PROPOSAL_3_WINNER = `pub fn append_first_if_positive(items: &mut Vec<i32>) -> i32 {
    let first = items[0];
    if first > 0 {
        items.push(first);
    }
    first
}
`

function makeHypothesis(
  basis: FrozenInvestigationBasis,
  id: string,
  rationale: string,
  predictedObservation: string,
  replacement: string,
  parentHypothesisIds?: readonly string[],
): HypothesisProposal {
  return {
    hypothesisId: id,
    ...(parentHypothesisIds ? { parentHypothesisIds } : {}),
    strategySource: 'compiler-constraint',
    rationale,
    predictedObservation,
    diagnosticIds: ['E0502'],
    proposal: {
      schemaVersion: PATCH_PROPOSAL_SCHEMA_VERSION,
      proposalId: id,
      basisId: basis.basisId,
      hypothesis: rationale,
      diagnosticIds: ['E0502'],
      authorizedPaths: ['src/lib.rs'],
      edits: [
        {
          path: 'src/lib.rs',
          preimageSha256: sha256(BASELINE_LIB_RS),
          expectedPostimageSha256: sha256(replacement),
          replacement,
        },
      ],
      tradeOffs: [],
    },
  }
}

function createRustFixture(): { crateDir: string; scratchDir: string } {
  const crateDir = makeTempDir('tv06-crate-')
  const scratchDir = makeTempDir('tv06-scratch-')
  fs.mkdirSync(path.join(crateDir, 'src'), { recursive: true })
  fs.mkdirSync(path.join(crateDir, 'tests'), { recursive: true })
  fs.writeFileSync(path.join(crateDir, 'Cargo.toml'), CARGO_TOML, 'utf8')
  fs.writeFileSync(path.join(crateDir, 'src/lib.rs'), BASELINE_LIB_RS, 'utf8')
  fs.writeFileSync(path.join(crateDir, 'tests/behavior.rs'), BEHAVIOR_TEST_RS, 'utf8')
  return { crateDir, scratchDir }
}

describe('TV-06 Rust borrow repair pilot (real offline cargo)', () => {
  test('two-round repair: baseline E0502 -> compile fail + test fail -> winner with named tests and untouched checkout', async () => {
    const { crateDir, scratchDir } = createRustFixture()
    // This wrapper only records real native Cargo invocations; it is not a host
    // qualification mechanism, sandbox, or substitute for actual Cargo output.
    const recordingDir = makeTempDir('tv06-cargo-recording-')
    const recordPath = path.join(recordingDir, 'invocations.jsonl')
    const cargoExecutable = path.join(recordingDir, 'cargo-recording')
    fs.writeFileSync(cargoExecutable, `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ args, cwd: process.cwd(), home: process.env.HOME, cargoHome: process.env.CARGO_HOME }) + '\\n');
const child = spawnSync('cargo', args, { env: process.env, stdio: 'inherit' });
process.exit(child.status ?? 1);
`, { mode: 0o700 })
    const observedNewCodesPerRound: Record<number, readonly string[]> = {}

    const run = await runRustBorrowRepairPilot({
      taskId: 'tv06-real-cargo',
      cargoExecutable,
      projectRoot: crateDir,
      declaredInputs: ['Cargo.toml', 'src/lib.rs', 'tests/behavior.rs'],
      authorizedPaths: ['src/lib.rs'],
      protectedPaths: ['tests/behavior.rs', 'Cargo.toml'],
      scratchRoot: scratchDir,
      requiredTests: 2,
      proposeRound: async (round, basis, newErrorCodes) => {
        observedNewCodesPerRound[round] = newErrorCodes
        if (round === 1) {
          return [
            makeHypothesis(
              basis,
              'p1-compile-fail',
              'Try binding first element with wrong type',
              'Should resolve borrow conflict',
              PROPOSAL_1_BAD_COMPILE,
            ),
            makeHypothesis(
              basis,
              'p2-test-fail',
              'Copy value before push but push placeholder 0',
              'Compiles without borrow conflict',
              PROPOSAL_2_WRONG_LOGIC,
            ),
          ]
        }
        return [
          makeHypothesis(
            basis,
            'p3-narrow-borrow-winner',
            'Copy i32 value before mutable push to end immutable borrow',
            'Compiles cleanly and passes both named behavior tests',
            PROPOSAL_3_WINNER,
            ['p2-test-fail'],
          ),
        ]
      },
    })

    expect(run.ok).toBe(true)
    if (!run.ok) return

    const { snapshot } = run
    // Baseline reproduced E0502 borrow conflict
    expect(snapshot.baselineResult?.outcome).toBe('fail')
    expect(snapshot.baselineResult?.payload.kind).toBe('diagnostics')
    if (snapshot.baselineResult?.payload.kind === 'diagnostics') {
      expect(snapshot.baselineResult.payload.items.some((d) => d.code === 'E0502')).toBe(true)
    }

    // Winner selected in round 2
    expect(snapshot.stopReason).toBe('success')
    expect(snapshot.selection.status).toBe('selected')
    expect(snapshot.attempts).toHaveLength(3)

    // Attempt 1 failed cheap cargo check
    const p1 = snapshot.attempts.find((a) => a.hypothesisId === 'p1-compile-fail')!
    expect(p1.cheapResult?.outcome).toBe('fail')
    expect(p1.expensiveResult).toBeUndefined()
    expect(p1.status).toBe('failed-cheap')

    // Attempt 2 passed cheap cargo check, failed expensive cargo test
    const p2 = snapshot.attempts.find((a) => a.hypothesisId === 'p2-test-fail')!
    expect(p2.cheapResult?.outcome).toBe('pass')
    expect(p2.expensiveResult?.outcome).toBe('fail')
    expect(p2.status).toBe('failed-expensive')

    // Attempt 3 passed both check and test with named tests recorded
    const p3 = snapshot.attempts.find((a) => a.hypothesisId === 'p3-narrow-borrow-winner')!
    expect(snapshot.selection.winnerAttemptId).toBe(p3.attemptId)
    expect(p3.cheapResult?.outcome).toBe('pass')
    expect(p3.expensiveResult?.outcome).toBe('pass')
    expect(p3.status).toBe('passed')
    expect(p3.expensiveResult?.payload.kind).toBe('executed-cases')
    if (p3.expensiveResult?.payload.kind === 'executed-cases') {
      expect(p3.expensiveResult.payload.passedCases).toBe(2)
      expect(p3.expensiveResult.payload.caseIds).toEqual(
        expect.arrayContaining([
          'appends_positive_first_element:ok',
          'skips_non_positive_first_element:ok',
        ]),
      )
    }

    // Round 2 saw the new compile error code from round 1
    expect(observedNewCodesPerRound[2]).toContain('E0308')

    // Every revision has its own writable output and Cargo home, outside the
    // pinned input tree. A candidate's cheap and expensive checks reuse only its own.
    const invocations = fs.readFileSync(recordPath, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as { args: string[]; cwd: string; home: string; cargoHome: string })
      .filter((entry) => entry.args[0] === 'check' || entry.args[0] === 'test')
    expect(invocations).toHaveLength(6)
    const outputsByTree = new Map<string, string>()
    for (const entry of invocations) {
      const target = entry.args[entry.args.indexOf('--target-dir') + 1]!
      expect(entry.args).toContain('--offline')
      expect(entry.args).toContain('--message-format=json')
      expect(path.relative(entry.cwd, target).startsWith('..')).toBe(true)
      expect(entry.home).toBe(target)
      expect(entry.cargoHome).toBe(path.join(target, 'cargo-home'))
      const previous = outputsByTree.get(entry.cwd)
      if (previous) expect(target).toBe(previous)
      else outputsByTree.set(entry.cwd, target)
    }
    expect(outputsByTree.size).toBe(4)
    expect(new Set(outputsByTree.values()).size).toBe(4)

    // Live checkout remains completely untouched until explicit TV-03 apply
    expect(fs.readFileSync(path.join(crateDir, 'src/lib.rs'), 'utf8')).toBe(BASELINE_LIB_RS)
  }, 60_000)

  test('requiredTests rejects invalid or unbounded requirements before execution', async () => {
    const { crateDir, scratchDir } = createRustFixture()
    for (const requiredTests of [0, -1, 0.5, NaN, Infinity, 10_001]) {
      const run = await runRustBorrowRepairPilot({
        taskId: 'tv06-invalid-count', projectRoot: crateDir,
        declaredInputs: ['Cargo.toml', 'src/lib.rs'], authorizedPaths: ['src/lib.rs'],
        protectedPaths: [], scratchRoot: scratchDir, requiredTests,
        proposeRound: async () => { throw new Error('must not execute') },
      })
      expect(run.ok).toBe(false)
      if (!run.ok) expect(run.reason).toContain('requiredTests')
    }
    expect(fs.readdirSync(scratchDir)).toEqual([])
  })

  test('missing cargo executable reports unavailable and blocks selection', async () => {
    const { crateDir, scratchDir } = createRustFixture()

    const run = await runRustBorrowRepairPilot({
      taskId: 'tv06-missing-cargo',
      projectRoot: crateDir,
      declaredInputs: ['Cargo.toml', 'src/lib.rs', 'tests/behavior.rs'],
      authorizedPaths: ['src/lib.rs'],
      protectedPaths: ['tests/behavior.rs'],
      scratchRoot: scratchDir,
      requiredTests: 2,
      cargoExecutable: '/nonexistent/path/to/cargo-missing',
      proposeRound: async () => [],
    })

    expect(run.ok).toBe(true)
    if (!run.ok) return
    expect(run.snapshot.stopReason).toBe('unavailable-oracle')
    expect(run.snapshot.baselineResult?.outcome).toBe('unavailable')
    expect(run.snapshot.selection.winnerAttemptId).toBeUndefined()
  })

  test('requiring more tests than observed leaves a compiling candidate ineligible', async () => {
    const { crateDir, scratchDir } = createRustFixture()

    const run = await runRustBorrowRepairPilot({
      taskId: 'tv06-unobserved-tests',
      projectRoot: crateDir,
      declaredInputs: ['Cargo.toml', 'src/lib.rs', 'tests/behavior.rs'],
      authorizedPaths: ['src/lib.rs'],
      protectedPaths: ['tests/behavior.rs'],
      scratchRoot: scratchDir,
      requiredTests: 5, // only 2 tests exist in tests/behavior.rs
      proposeRound: async (round, basis) =>
        round === 1
          ? [
              makeHypothesis(
                basis,
                'p-winner-but-too-few-tests',
                'Fix borrow conflict',
                'Compiles and runs 2 tests',
                PROPOSAL_3_WINNER,
              ),
            ]
          : [],
    })

    expect(run.ok).toBe(true)
    if (!run.ok) return
    expect(run.snapshot.selection.winnerAttemptId).toBeUndefined()
    const attempt = run.snapshot.attempts[0]!
    expect(attempt.cheapResult?.outcome).toBe('pass')
    expect(attempt.expensiveResult?.outcome).toBe('inconclusive')
    expect(attempt.status).toBe('failed-expensive')
  }, 60_000)
})
