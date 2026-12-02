import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import path from 'node:path'

import { getSystemProcessEnv } from '../env'
import { createConfiguredDirectHostExecution } from '../services/direct-host-execution'
import { isExecutionRefusalError } from '../services/execution-launch'
import {
  computeWorktreeSnapshotIdentity,
  runGitBounded,
} from './get-change-review-bundle'
import { runTerminalCommand } from './run-terminal-command'

import type { Refusal } from '@codebuff/common/types/contracts/execution-context'

export type DynamicReviewRequest = {
  cwd: string
  /** Exact shell command selected by the operator. Only use in trusted worktrees. */
  command: string
  timeoutSeconds: number
  expectedSnapshotId?: string
  signal?: AbortSignal
}

export type DynamicReviewReceipt = {
  schemaVersion: 1
  kind: 'dynamic-review'
  gateCredit: false
  status:
    | 'passed'
    | 'failed'
    | 'stale'
    | 'refused'
    | 'timed_out'
    | 'cancelled'
    | 'inconclusive'
  snapshotStatus: 'not_observed' | 'matched' | 'stale' | 'unavailable'
  cleanupStatus?: 'complete' | 'unconfirmed'
  cwd: string
  worktreeRoot?: string
  command: string
  timeoutSeconds: number
  durationMs: number
  snapshotId?: string
  afterSnapshotId?: string
  expectedSnapshotId?: string
  exitCode?: number
  stdout?: string
  stderr?: string
  fullLogPath?: string
  outputTruncated?: boolean
  summary: string
}

type Observation = Pick<DynamicReviewReceipt, 'status' | 'summary'> &
  Partial<
    Omit<
      DynamicReviewReceipt,
      | 'schemaVersion'
      | 'kind'
      | 'gateCredit'
      | 'command'
      | 'cwd'
      | 'timeoutSeconds'
      | 'durationMs'
      | 'expectedSnapshotId'
    >
  >

// Reduce accidental secret inheritance and ambient Git/shell overrides. This
// is not a sandbox: a trusted command still runs as the operator, subject to
// the configured host execution boundary.
const INHERITED_KEYS = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
])

function findWorktreeRoot(cwd: string): string | undefined {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) return dir
    if (dir === path.dirname(dir)) return undefined
  }
}

/**
 * Operator-only local runtime evidence. This function never selects a check,
 * calls a provider or updates the hook/reviewer/commit gate. Git fingerprints
 * describe the observed worktree before/after, not every ignored input or
 * effects between those observations.
 */
export async function runDynamicReview(
  request: DynamicReviewRequest,
): Promise<DynamicReviewReceipt> {
  const started = performance.now()
  const { cwd, command, timeoutSeconds, expectedSnapshotId, signal } = {
    ...request,
  }
  let cwdForReceipt = cwd
  const receipt = (observation: Observation): DynamicReviewReceipt => ({
    schemaVersion: 1,
    kind: 'dynamic-review',
    gateCredit: false,
    cwd: cwdForReceipt,
    command,
    timeoutSeconds,
    expectedSnapshotId,
    durationMs: Math.round(performance.now() - started),
    snapshotStatus: 'not_observed',
    ...observation,
  })
  const interruption = (
    refusal?: Refusal,
  ): 'cancelled' | 'timed_out' | undefined => {
    if (signal?.aborted || refusal?.reason === 'cancelled') return 'cancelled'
    if (
      refusal?.reason === 'deadline-exhausted' ||
      performance.now() - started >= timeoutSeconds * 1000
    )
      return 'timed_out'
    return undefined
  }
  const interrupted = (status: 'cancelled' | 'timed_out'): Observation => ({
    status,
    summary:
      status === 'cancelled'
        ? 'Dynamic review was cancelled.'
        : 'Dynamic review deadline expired.',
  })
  if (signal?.aborted) return receipt(interrupted('cancelled'))
  if (
    !command.trim() ||
    command.length > 4000 ||
    command.includes('\0') ||
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > 900 ||
    (expectedSnapshotId !== undefined &&
      !/^[a-f0-9]{64}$/.test(expectedSnapshotId))
  ) {
    return receipt({
      status: 'refused',
      summary:
        'Select a nonempty command, a 1–900 second deadline and, optionally, a bare worktree snapshot ID.',
    })
  }

  try {
    const workingDirectory = await realpath(path.resolve(cwd))
    cwdForReceipt = workingDirectory
    const worktreeRoot = findWorktreeRoot(workingDirectory)
    if (!worktreeRoot)
      return receipt({
        status: 'refused',
        summary: 'Dynamic review requires an existing Git worktree.',
      })
    const stopped = interruption()
    if (stopped) return receipt(interrupted(stopped))
    const env = Object.fromEntries(
      Object.entries(getSystemProcessEnv()).filter(([key]) =>
        INHERITED_KEYS.has(
          process.platform === 'win32' ? key.toUpperCase() : key,
        ),
      ),
    )
    const host = await createConfiguredDirectHostExecution({
      cwd: workingDirectory,
      projectRoot: worktreeRoot,
      mode: 'user',
      signal,
      env,
      inheritEnv: false,
      limit: {
        kind: 'finite',
        durationMs: Math.max(
          1,
          Math.floor(timeoutSeconds * 1000 - (performance.now() - started)),
        ),
      },
    })
    if (!host.ok) {
      const status = interruption(host)
      return receipt({
        worktreeRoot,
        ...(status
          ? interrupted(status)
          : { status: 'refused', summary: host.cause }),
      })
    }

    const { executionContext, hostServices } = host.value
    const observe = async (): Promise<Observation> => {
      const root = await runGitBounded(
        ['rev-parse', '--show-toplevel'],
        worktreeRoot,
        signal,
        {
          maxOutputBytes: 8192,
          timeoutMs: 10_000,
          executionContext,
          branchId: 'dynamic-review.root',
        },
      )
      const reportedRoot = root.stdout.replace(/\r?\n$/, '')
      if (
        root.exitCode !== 0 ||
        root.stdoutTruncated ||
        !reportedRoot ||
        path.resolve(reportedRoot) !== worktreeRoot
      ) {
        const status = interruption(root.executionRefusal)
        return status
          ? interrupted(status)
          : {
              status: 'refused',
              snapshotStatus: 'unavailable',
              summary: 'Unable to verify the Git worktree root.',
            }
      }
      const snapshot = (phase: string) =>
        computeWorktreeSnapshotIdentity({
          cwd: worktreeRoot,
          signal,
          executionContext,
          phase,
        })
      const before = await snapshot('dynamic-review.before')
      if ('errorMessage' in before) {
        const status = interruption(before.executionRefusal)
        return status
          ? interrupted(status)
          : {
              status: 'refused',
              snapshotStatus: 'unavailable',
              summary: before.errorMessage,
            }
      }
      const { snapshotId } = before
      if (
        expectedSnapshotId !== undefined &&
        snapshotId !== expectedSnapshotId
      ) {
        return {
          status: 'refused',
          snapshotStatus: 'stale',
          snapshotId,
          summary:
            'The selected review snapshot is stale. The check was not started.',
        }
      }
      const [part] = await runTerminalCommand({
        command,
        process_type: 'SYNC',
        mode: 'user',
        cwd: workingDirectory,
        executionContext,
        timeoutPolicy: hostServices.terminalTimeoutPolicy,
        timeout_seconds: timeoutSeconds,
        terminalShell: hostServices.terminalShell,
        getTerminalLaunchMetadata: hostServices.getTerminalLaunchMetadata,
      })
      const value = part.value
      const exitCode = 'exitCode' in value ? value.exitCode : undefined
      const evidence = {
        snapshotId,
        exitCode,
        stdout:
          'stdout' in value
            ? value.stdout
            : 'stdoutExcerpt' in value
              ? value.stdoutExcerpt
              : undefined,
        stderr:
          'stderr' in value
            ? value.stderr
            : 'stderrExcerpt' in value
              ? value.stderrExcerpt
              : undefined,
        fullLogPath: 'fullLogPath' in value ? value.fullLogPath : undefined,
        outputTruncated:
          'stdoutOmittedForLength' in value ||
          value.logComplete === false ||
          undefined,
      }
      const terminalStatus =
        'timedOut' in value && value.timedOut
          ? 'timed_out'
          : interruption(value.executionRefusal)
      if (terminalStatus) return { ...evidence, ...interrupted(terminalStatus) }
      if (value.executionRefusal)
        return {
          ...evidence,
          status: 'refused',
          summary: value.executionRefusal.cause,
        }
      const terminalError =
        'errorMessage' in value ? value.errorMessage : undefined

      const after = await snapshot('dynamic-review.after')
      if ('errorMessage' in after) {
        const status = interruption(after.executionRefusal)
        return {
          ...evidence,
          snapshotStatus: 'unavailable',
          ...(status
            ? interrupted(status)
            : {
                status: 'inconclusive',
                summary: `Unable to recheck the worktree: ${after.errorMessage}`,
              }),
        }
      }
      const observed = { ...evidence, afterSnapshotId: after.snapshotId }
      if (after.snapshotId !== snapshotId) {
        return {
          ...observed,
          status: 'stale',
          snapshotStatus: 'stale',
          summary:
            'The worktree changed during the check. Output is not current review evidence.',
        }
      }
      const matched = { ...observed, snapshotStatus: 'matched' as const }
      if (terminalError || (typeof exitCode === 'number' && exitCode !== 0)) {
        return {
          ...matched,
          status: 'failed',
          summary: terminalError ?? `Selected check exited ${exitCode}.`,
        }
      }
      if (
        exitCode !== 0 ||
        value.executionSignal ||
        ('status' in value && value.status && value.status !== 'passed')
      ) {
        return {
          ...matched,
          status: 'inconclusive',
          summary:
            'The execution adapter did not report a successful target exit.',
        }
      }
      return {
        ...matched,
        status: 'passed',
        summary:
          'Selected command exited 0 on the observed worktree. Inspect its output for actual test coverage or measurements.',
      }
    }

    let result: Observation
    try {
      result = await observe()
    } catch (error) {
      const status = interruption(
        isExecutionRefusalError(error) ? error.refusal : undefined,
      )
      result = status
        ? interrupted(status)
        : {
            status: 'inconclusive',
            summary: error instanceof Error ? error.message : String(error),
          }
    }
    const cleanup = await host.value.close().catch(() => undefined)
    const cleanupComplete =
      cleanup?.every((item) => item.status === 'complete') === true
    const lateInterruption =
      result.status === 'passed' ? interruption() : undefined
    if (lateInterruption)
      result = { ...result, ...interrupted(lateInterruption) }
    if (!cleanupComplete) {
      result = {
        ...result,
        status: result.status === 'passed' ? 'inconclusive' : result.status,
        summary: `${result.summary} Process cleanup could not be confirmed.`,
      }
    }
    return receipt({
      ...result,
      worktreeRoot,
      cleanupStatus: cleanupComplete ? 'complete' : 'unconfirmed',
    })
  } catch (error) {
    const status = interruption(
      isExecutionRefusalError(error) ? error.refusal : undefined,
    )
    return receipt(
      status
        ? interrupted(status)
        : {
            status: 'refused',
            summary: error instanceof Error ? error.message : String(error),
          },
    )
  }
}
