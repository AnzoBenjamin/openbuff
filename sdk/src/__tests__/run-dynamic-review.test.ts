import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { runDynamicReview } from '../tools/run-dynamic-review'

let cwd: string
const options = (command: string) => ({ cwd, command, timeoutSeconds: 8 })

beforeEach(() => {
  cwd = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'openbuff-dynamic-review-')),
  )
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd, stdio: 'pipe' })
  git('init', '-q')
  writeFileSync(path.join(cwd, 'tracked.txt'), 'original\n')
  git('add', 'tracked.txt')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '-qm',
    'fixture',
  )
})

afterEach(() => rmSync(cwd, { force: true, recursive: true }))

describe('dynamic review of an explicitly selected local check', () => {
  test('records a zero exit, stable snapshot and no gate credit', async () => {
    const result = await runDynamicReview(options('printf "runtime evidence"'))
    expect(result).toMatchObject({
      status: 'passed',
      exitCode: 0,
      stdout: 'runtime evidence',
      gateCredit: false,
      snapshotStatus: 'matched',
    })
    expect(result.snapshotId).toMatch(/^[a-f0-9]{64}$/)
  })

  test('uses the entire worktree as the evidence basis even from a nested cwd', async () => {
    mkdirSync(path.join(cwd, 'sub'))
    const root = await runDynamicReview(options('true'))
    const nested = await runDynamicReview({
      ...options('true'),
      cwd: path.join(cwd, 'sub'),
      expectedSnapshotId: root.snapshotId,
    })
    expect(nested).toMatchObject({
      status: 'passed',
      snapshotId: root.snapshotId,
      cwd: path.join(cwd, 'sub'),
    })
  })

  test('does not execute the chosen check when the expected snapshot differs', async () => {
    const result = await runDynamicReview({
      ...options('printf changed > tracked.txt'),
      expectedSnapshotId: '0'.repeat(64),
    })
    expect(result).toMatchObject({ status: 'refused', snapshotStatus: 'stale' })
    expect(result.exitCode).toBeUndefined()
    expect(readFileSync(path.join(cwd, 'tracked.txt'), 'utf8')).toBe(
      'original\n',
    )
  })

  test('keeps a failed command and apparent success text separate', async () => {
    const result = await runDynamicReview(options('printf PASSED; exit 7'))
    expect(result).toMatchObject({
      status: 'failed',
      exitCode: 7,
      stdout: 'PASSED',
      gateCredit: false,
      snapshotStatus: 'matched',
    })
  })

  test('rejects zero-exit evidence after a tracked change', async () => {
    const result = await runDynamicReview(
      options('printf changed > tracked.txt'),
    )
    expect(result).toMatchObject({
      status: 'stale',
      exitCode: 0,
      gateCredit: false,
      snapshotStatus: 'stale',
    })
    expect(result.afterSnapshotId).not.toBe(result.snapshotId)
  })

  test('does not inherit arbitrary ambient variables into the command', async () => {
    const prior = process.env.OPENBUFF_FIXTURE_REVIEW_ENV
    process.env.OPENBUFF_FIXTURE_REVIEW_ENV = 'must-not-inherit'
    try {
      const receipt = await runDynamicReview(
        options('test -z "$OPENBUFF_FIXTURE_REVIEW_ENV"'),
      )
      expect(receipt.status).toBe('passed')
    } finally {
      if (prior === undefined) delete process.env.OPENBUFF_FIXTURE_REVIEW_ENV
      else process.env.OPENBUFF_FIXTURE_REVIEW_ENV = prior
    }
  })

  test('honors cancellation before dispatch and the finite runtime deadline', async () => {
    const cancelled = await runDynamicReview({
      ...options('printf changed > tracked.txt'),
      signal: AbortSignal.abort(),
    })
    expect(cancelled.status).toBe('cancelled')
    expect(readFileSync(path.join(cwd, 'tracked.txt'), 'utf8')).toBe(
      'original\n',
    )
    const timed = await runDynamicReview({
      ...options('exec sleep 15'),
      timeoutSeconds: 1,
    })
    expect(timed.status).toBe('timed_out')
    expect(timed.durationMs).toBeLessThan(5_000)
  })
})
