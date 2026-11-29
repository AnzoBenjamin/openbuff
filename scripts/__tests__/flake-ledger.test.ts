import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const repoRoot = join(import.meta.dir, '..', '..')
const ciYml = readFileSync(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8')

/**
 * M4-T3 flake ledger schema (single source: the 'Record test flakiness' step
 * in .github/workflows/ci.yml, which writes suite -> last observed
 * nick-fields/retry `total_attempts`). A suite whose recorded attempts stay
 * above 1 is flaking under the x3 retry and needs its isolation fixed, not
 * more retries.
 */
describe('flake ledger', () => {
  const ledger: Record<string, unknown> = JSON.parse(
    readFileSync(join(repoRoot, 'scripts', 'flake-ledger.json'), 'utf8'),
  )

  /** Suite names from the workflow's test-job package matrix. */
  function matrixPackages(): string[] {
    const match = ciYml.match(/package:\s*\n\s*\[([^\]]+)\]/)
    expect(match).not.toBeNull()
    return match![1]!
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
  }

  test('ledger keys are CI test-job suites, values are attempt counts', () => {
    const packages = matrixPackages()
    for (const [suite, attempts] of Object.entries(ledger)) {
      expect(packages).toContain(suite)
      expect(typeof attempts).toBe('number')
      expect(Number.isInteger(attempts)).toBe(true)
      expect(attempts as number).toBeGreaterThanOrEqual(1)
    }
  })

  test('workflow consumes exactly the checked-in ledger path', () => {
    expect(ciYml).toContain('scripts/flake-ledger.json')
  })
})

test.skipIf(process.platform !== 'linux')('unit retries only publish error annotations for the final failure', () => {
  const workflow = Bun.YAML.parse(ciYml) as {
    jobs: { test: { steps: Array<{
      id?: string
      if?: string
      run?: string
      with?: { command: string; warning_on_retry: string }
    }> } }
  }
  const steps = workflow.jobs.test.steps
  const retry = steps.find((step) => step.id === 'tests')!.with!
  const publish = steps.find((step) => step.if?.includes('steps.tests.outcome'))!
  expect(retry.warning_on_retry).toBe('false')
  expect(publish.if).toBe("${{ failure() && steps.tests.outcome == 'failure' }}")

  const dir = mkdtempSync(join(tmpdir(), 'openbuff-ci-annotations-'))
  try {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    mkdirSync(join(dir, 'sdk'))
    writeFileSync(join(dir, 'sdk', 'fixture.test.ts'), '')
    writeFileSync(join(bin, 'bun'), `#!/bin/sh
if [ -z "$FAIL_LINE" ]; then exit 0; fi
printf 'human-readable failure\n::error file=sdk/fixture.test.ts,line=%s::test failed\n' "$FAIL_LINE" >&2
exit 42
`, { mode: 0o700 })
    const run = (command: string, line = '') => Bun.spawnSync(['bash', '-c', command], {
      cwd: dir,
      env: { PATH: `${bin}:/usr/bin:/bin`, RUNNER_TEMP: dir, FAIL_LINE: line },
    })
    const attempt = retry.command.replaceAll('${{ matrix.package }}', 'sdk')
    const first = run(attempt, '2')
    expect(first.exitCode).toBe(42)
    expect(first.stdout.toString()).toBe('human-readable failure\n')

    // A passing retry clears the earlier capture; there is nothing to publish.
    expect(run(attempt).exitCode).toBe(0)
    expect(run(publish.run!).stdout.toString()).toBe('')

    expect(run(attempt, '3').exitCode).toBe(42)
    expect(run(attempt, '4').exitCode).toBe(42)
    const final = run(publish.run!)
    expect(final.exitCode).toBe(0)
    expect(final.stdout.toString()).toBe('::error file=sdk/fixture.test.ts,line=4::test failed\n')
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
})
