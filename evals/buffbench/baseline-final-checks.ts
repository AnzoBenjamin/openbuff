/**
 * Baseline final checks: run the eval's final-check commands once on the
 * untouched parent commit, before the agent runs.
 *
 * Deterministic clamping (deterministic-signals.ts) caps judge scores when a
 * final check fails. That is only a signal about the agent's change when the
 * same check passes without the change. A check that already fails on the
 * parent (a broken workspace script, a missing toolchain feature, an upstream
 * test that never passed) fails identically for every agent and every run, so
 * it would cap every score without saying anything about the work. Such
 * failures are marked `baselineFailed` here; the clamp ignores them and the
 * judge prompt labels them as pre-existing.
 *
 * Every eval config in this repo uses repo-wide regression checks (typecheck,
 * test suite, lint). An eval whose checks are expected to fail before the
 * change (fail-to-pass tests) must disable the baseline, or those checks would
 * stop clamping.
 */

import type { FinalCheckOutput } from './types'

type BaselineOutcome = FinalCheckOutput[] | undefined

const baselineCache = new Map<string, Promise<BaselineOutcome>>()

/**
 * Run (or reuse) the baseline checks for one parent commit. Repeats and
 * concurrent tasks on the same parent share a single run: the first caller
 * executes `run` in its own checkout; later callers await the same promise.
 * A failed or aborted baseline yields `undefined` (no baseline, so clamping
 * behaves exactly as before) and is evicted so a later caller can retry.
 */
export async function getBaselineFinalCheckOutputs(
  key: string,
  run: () => Promise<FinalCheckOutput[]>,
  onError?: (error: unknown) => void,
): Promise<BaselineOutcome> {
  const cached = baselineCache.get(key)
  if (cached) return cached
  const pending = run().then(
    (outputs) => outputs,
    (error: unknown) => {
      baselineCache.delete(key)
      onError?.(error)
      return undefined
    },
  )
  baselineCache.set(key, pending)
  return pending
}

/** Test-only: forget cached baselines. */
export function clearBaselineFinalCheckCache(): void {
  baselineCache.clear()
}

function checkKey(output: Pick<FinalCheckOutput, 'checkId' | 'command'>) {
  return output.checkId ?? output.command
}

function didFail(output: FinalCheckOutput): boolean {
  // A skipped check never ran (its dependency failed), so it is not evidence
  // that the command itself fails on the parent.
  return output.exitCode !== 0 && output.outcome !== 'skipped'
}

/**
 * Mark each failed final check whose command also failed on the parent.
 * Passing checks are returned unchanged; with no baseline, the input is
 * returned unchanged.
 */
export function annotateBaselineFailures(
  outputs: FinalCheckOutput[] | undefined,
  baseline: BaselineOutcome,
): FinalCheckOutput[] | undefined {
  if (!outputs || !baseline || baseline.length === 0) return outputs
  const baselineByKey = new Map(baseline.map((output) => [checkKey(output), output]))
  return outputs.map((output) => {
    const before = baselineByKey.get(checkKey(output))
    if (!before || output.exitCode === 0 || !didFail(before)) return output
    return { ...output, baselineFailed: true, baselineExitCode: before.exitCode }
  })
}

/**
 * Parse `git status --porcelain=v1 -z --untracked-files=all` into
 * path → two-letter status. Rename/copy entries carry their source path as
 * the next NUL-separated field, which is skipped.
 */
export function parsePorcelainStatus(stdout: string): Map<string, string> {
  const entries = new Map<string, string>()
  const fields = stdout.split('\0')
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (field.length < 4) continue
    const status = field.slice(0, 2)
    entries.set(field.slice(3), status)
    if (status[0] === 'R' || status[0] === 'C') index += 1
  }
  return entries
}

/**
 * Paths whose status changed between two porcelain snapshots, split into new
 * untracked files (to delete) and tracked paths (to restore from HEAD).
 */
export function diffPorcelainStatus(
  before: Map<string, string>,
  after: Map<string, string>,
): { untracked: string[]; tracked: string[] } {
  const untracked: string[] = []
  const tracked: string[] = []
  for (const [path, status] of after) {
    if (before.get(path) === status) continue
    if (status === '??') untracked.push(path)
    else tracked.push(path)
  }
  return { untracked, tracked }
}
