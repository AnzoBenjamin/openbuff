import { afterEach, describe, expect, test } from 'bun:test'

import {
  annotateBaselineFailures,
  clearBaselineFinalCheckCache,
  diffPorcelainStatus,
  getBaselineFinalCheckOutputs,
  parsePorcelainStatus,
} from '../baseline-final-checks'

import type { FinalCheckOutput } from '../types'

const output = (
  command: string,
  exitCode: number,
  overrides: Partial<FinalCheckOutput> = {},
): FinalCheckOutput => ({ command, exitCode, stdout: '', stderr: '', ...overrides })

afterEach(() => clearBaselineFinalCheckCache())

describe('annotateBaselineFailures', () => {
  test('marks only checks that fail both on the parent and after the change', () => {
    const annotated = annotateBaselineFailures(
      [output('bun run typecheck', 1), output('bun run test', 1), output('bun run lint', 0)],
      [output('bun run typecheck', 0), output('bun run test', 1), output('bun run lint', 1)],
    )
    expect(annotated?.[0].baselineFailed).toBeUndefined()
    expect(annotated?.[1]).toMatchObject({ baselineFailed: true, baselineExitCode: 1 })
    expect(annotated?.[2].baselineFailed).toBeUndefined()
  })

  test('matches by checkId before command text', () => {
    const [annotated] = annotateBaselineFailures(
      [output('bun run test', 1, { checkId: 'check-2' })],
      [output('bun run test', 0, { checkId: 'check-1' }), output('other', 1, { checkId: 'check-2' })],
    )!
    expect(annotated.baselineFailed).toBe(true)
  })

  test('a check skipped on the parent is not evidence of a pre-existing failure', () => {
    const [annotated] = annotateBaselineFailures(
      [output('bun run test', 1)],
      [output('bun run test', 125, { outcome: 'skipped' })],
    )!
    expect(annotated.baselineFailed).toBeUndefined()
  })

  test('no baseline leaves outputs untouched', () => {
    const outputs = [output('bun run test', 1)]
    expect(annotateBaselineFailures(outputs, undefined)).toBe(outputs)
  })
})

describe('getBaselineFinalCheckOutputs', () => {
  test('runs once per key and shares the result between callers', async () => {
    let runs = 0
    const run = async () => {
      runs += 1
      return [output('bun run test', 1)]
    }
    const [first, second] = await Promise.all([
      getBaselineFinalCheckOutputs('repo@sha', run),
      getBaselineFinalCheckOutputs('repo@sha', run),
    ])
    expect(runs).toBe(1)
    expect(second).toBe(first)
  })

  test('a failed baseline yields undefined and is retried by the next caller', async () => {
    const errors: unknown[] = []
    const failed = await getBaselineFinalCheckOutputs(
      'repo@sha',
      async () => {
        throw new Error('restore failed')
      },
      (error) => errors.push(error),
    )
    expect(failed).toBeUndefined()
    expect(errors).toHaveLength(1)
    const retried = await getBaselineFinalCheckOutputs('repo@sha', async () => [output('x', 0)])
    expect(retried).toHaveLength(1)
  })
})

describe('porcelain status helpers', () => {
  test('parses -z output including renames', () => {
    const status = parsePorcelainStatus(' M src/a.ts\0?? tmp/out.log\0R  new.ts\0old.ts\0')
    expect([...status]).toEqual([
      ['src/a.ts', ' M'],
      ['tmp/out.log', '??'],
      ['new.ts', 'R '],
    ])
  })

  test('reports only paths whose status changed, split by kind', () => {
    const before = parsePorcelainStatus(' M already-dirty.ts\0')
    const after = parsePorcelainStatus(' M already-dirty.ts\0?? coverage/x.json\0 M tsconfig.tsbuildinfo\0')
    expect(diffPorcelainStatus(before, after)).toEqual({
      untracked: ['coverage/x.json'],
      tracked: ['tsconfig.tsbuildinfo'],
    })
  })
})

describe('runBaselineFinalChecks (real git checkout)', () => {
  test('runs the checks, then restores tracked and untracked changes they made', async () => {
    const { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const path = await import('node:path')
    const { execFileSync } = await import('node:child_process')
    const { runBaselineFinalChecks } = await import('../agent-runner')
    const repo = mkdtempSync(path.join(tmpdir(), 'buffbench-baseline-'))
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
      git('init', '-q')
      git('config', 'user.email', 'test@example.com')
      git('config', 'user.name', 'test')
      writeFileSync(path.join(repo, 'tracked.txt'), 'original\n')
      git('add', '.')
      git('commit', '-q', '-m', 'init')
      const outputs = await runBaselineFinalChecks({
        // The first check dirties the tree like a build/test by-product would;
        // the second fails, like an already-broken workspace script.
        commands: ['echo changed > tracked.txt && echo junk > by-product.log', 'exit 3'],
        repoDir: repo,
        executionScope: 'trusted_task',
        commitId: 'baseline-test',
      })
      expect(outputs.map((output) => output.exitCode)).toEqual([0, 3])
      expect(readFileSync(path.join(repo, 'tracked.txt'), 'utf8')).toBe('original\n')
      expect(existsSync(path.join(repo, 'by-product.log'))).toBe(false)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  }, 60_000)
})
