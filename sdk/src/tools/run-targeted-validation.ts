import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

import { executionRefusalSchema } from '@codebuff/common/tools/params/execution-refusal'
import { diagnosticObservationsSchema } from '@codebuff/common/tools/params/tool/run-file-change-hooks'
import { terminalExecutionStatusSchema } from '@codebuff/common/tools/params/tool/run-terminal-command'
import { getHostReadProjectRoot, type HostReadPolicy } from '@codebuff/common/util/project-path-containment'

import { ExecutionRefusalError, executionRefusal, isExecutionRefusalError, refusalForSignal } from '../services/execution-launch'
import { fileChangeHookRootSchema } from '../provider-config'

import { computeWorktreeSnapshotIdentity, runGitBounded } from './get-change-review-bundle'
import {
  captureFileChangeHook,
  hasHookExitEvidence,
  runFileChangeHooks,
  selectMatchingHooks,
  type DiagnosticDeltaHook,
  type CapturedHookConfiguration,
} from './file-change-hooks'
import { captureNodeProjectReadFactory } from './node-filesystem'

import type { CodebuffToolOutput } from '../../../common/src/tools/list'
import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'
import type { WorkspaceStateV1 } from '@codebuff/common/types/workspace-state'
import type { ExecutionAdapterContext, Refusal } from '@codebuff/common/types/contracts/execution-context'
import type { TargetedValidationCheck } from '@codebuff/common/tools/params/tool/run-targeted-validation'
import type { z } from 'zod/v4'

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Require an explicit synchronous exit. A typed non-exit always wins over a numeric field. */
function confirmedHookExit(row: Record<string, unknown>, cwd: string, allowLegacy: boolean): number | undefined {
  if (!hasHookExitEvidence(row, cwd)) return undefined
  if (row.executionStatus === undefined) return allowLegacy ? row.exitCode : undefined
  const status = terminalExecutionStatusSchema.safeParse(row.executionStatus)
  return status.success && status.data.kind === 'exited' && status.data.exitCode === row.exitCode
    ? row.exitCode
    : undefined
}

function confirmedDiagnosticPass(row: Record<string, unknown>): boolean {
  if (row.hookName !== 'diagnostic-delta' || row.validationStatus !== 'diagnostic_delta_passed' ||
      row.diagnosticStatus !== 'passed' || row.newDiagnostics !== undefined || row.fixIts !== undefined ||
      Object.keys(row).some(key => !['hookName', 'validationStatus', 'diagnosticStatus', 'observations'].includes(key))) return false
  const observed = diagnosticObservationsSchema.safeParse(row.observations)
  if (!observed.success || observed.data.basis === 'unknown') return false
  const complete = (capture: z.infer<typeof diagnosticObservationsSchema>['after']) =>
    capture?.coverage.status === 'complete' && capture.commands.length > 0 && capture.commands.every(
      command => command.status === 'completed' && command.coverageStatus === 'complete' &&
        !command.outputTruncated && command.executionRefusal === undefined && command.errorMessage === undefined,
    )
  return complete(observed.data.after) && (observed.data.basis === 'before_after'
    ? complete(observed.data.before)
    : !observed.data.after?.diagnostics.some(entry => entry.severity === 'error'))
}

function classifyHookOutput(
  output: unknown,
  cwd: string,
  files: string[],
  configuration: CapturedHookConfiguration | undefined,
  injected: boolean,
  diagnosticEnabled: boolean,
) {
  const parts: unknown[] = Array.isArray(output) ? output : []
  const results: Record<string, unknown>[] = []
  let malformed = parts.length !== 1
  for (const part of parts) {
    if (!isRecord(part) || part.type !== 'json' || !Array.isArray(part.value)) {
      malformed = true
      continue
    }
    for (const row of part.value) {
      if (isRecord(row)) results.push(row)
      else malformed = true
    }
  }

  // The built-in executor selects, executes and projects matching hooks with
  // a bound name and exact expanded command. An injected legacy response has
  // no such guarantee: check it against the captured configured selection.
  // Do not rerun manifest inference or guess a per-file expansion for it.
  const unmatched = injected
    ? selectMatchingHooks([...(configuration?.fileChangeHooks ?? [])], files)
    : []
  const executedChecks: TargetedValidationCheck[] = []
  const onlyRow = results.length === 1 ? results[0] : undefined
  const noMatchingHooks = !malformed && unmatched.length === 0 && (
    (results.length === 0 && injected && configuration !== undefined && configuration.autoFileChangeHooks !== true) ||
    (onlyRow && typeof onlyRow.message === 'string' &&
      Object.keys(onlyRow).every(key => ['message', 'validationStatus', 'configuredHookCount', 'changedFiles'].includes(key)) &&
      (onlyRow.validationStatus === 'no_hooks_configured' || onlyRow.validationStatus === 'hooks_skipped'))
  )
  if (noMatchingHooks) return { results, executedChecks, status: 'skipped' as const }

  // Custom runners can translate a known configured selection, but their
  // output alone cannot establish completeness of manifest-inferred work.
  let failed = malformed || (injected && configuration?.autoFileChangeHooks === true)
  let diagnosticPassed = false
  let refusal: Refusal | undefined
  for (const row of results) {
    const receiptRefusal = executionRefusalSchema.safeParse(row.executionRefusal)
    if (receiptRefusal.success) refusal ??= receiptRefusal.data
    if (row.validationStatus !== undefined || row.diagnosticStatus !== undefined) {
      if (!diagnosticEnabled || diagnosticPassed || !confirmedDiagnosticPass(row)) failed = true
      else diagnosticPassed = true
      continue
    }
    if (typeof row.hookName !== 'string' || !row.hookName.trim() ||
        typeof row.command !== 'string' || !row.command.trim()) {
      failed = true
      continue
    }
    if (injected) {
      const match = unmatched.findIndex(hook => !hook.runPerFile &&
        hook.command === row.command && (hook.name ?? hook.command) === row.hookName &&
        hook.root === row.validationRoot && hook.contractGroup === row.contractGroup)
      if (match === -1) {
        failed = true
        continue
      }
      unmatched.splice(match, 1)
    }
    const root = row.validationRoot === undefined ? undefined : fileChangeHookRootSchema.safeParse(row.validationRoot)
    const exitCode = root && !root.success ? undefined
      : confirmedHookExit(row, root?.success ? path.join(cwd, root.data) : cwd, injected)
    if (exitCode !== undefined) executedChecks.push({
      kind: 'hook', hookName: row.hookName, command: row.command, exitCode,
      ...(root?.success ? { validationRoot: root.data } : {}),
      ...(typeof row.contractGroup === 'string' ? { contractGroup: row.contractGroup } : {}),
    })
    if (exitCode !== 0) failed = true
  }
  const hasExecutedHook = executedChecks.length > 0
  if (diagnosticPassed && hasExecutedHook) executedChecks.push({ kind: 'diagnostic-delta' })
  return {
    results, executedChecks, refusal,
    status: failed || unmatched.length || !hasExecutedHook ? 'failed' as const : 'passed' as const,
  }
}

async function observeCheckout(cwd: string) {
  try {
    const root = await realpath(cwd)
    const info = await stat(root, { bigint: true })
    if (info.isDirectory()) return { root, dev: info.dev, ino: info.ino }
  } catch { /* A missing or inaccessible root cannot bind validation. */ }
  return undefined
}

export async function runTargetedValidation(params: {
  cwd: string
  snapshotId: string
  files: string[]
  artifactKinds?: string[]
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  fileSystem?: CodebuffFileSystem
  /** Captured only by the SDK for its default, unguarded Node view. */
  hostReadPolicy?: HostReadPolicy
  runHooks?: typeof runFileChangeHooks
  /**
   * Opt-in diagnostic-delta preflight injector, forwarded to
   * runFileChangeHooks (a no-op unless OPENBUFF_DIAGNOSTIC_PREFLIGHT is set).
   */
  diagnosticDelta?: DiagnosticDeltaHook
  workspaceState?: WorkspaceStateV1
  executionContext?: ExecutionAdapterContext
  capturedConfiguration?: CapturedHookConfiguration
  diagnosticPreflightEnabled?: boolean
  terminalShell?: Parameters<typeof runFileChangeHooks>[0]['terminalShell']
  getTerminalLaunchMetadata?: Parameters<typeof runFileChangeHooks>[0]['getTerminalLaunchMetadata']
}): Promise<CodebuffToolOutput<'run_targeted_validation'>> {
  const hostSignal = params.executionContext?.signal
  const callerSignal = params.signal
  params = {
    ...params,
    files: [...params.files],
    artifactKinds: params.artifactKinds ? [...params.artifactKinds] : undefined,
    workspaceState: params.workspaceState ? { ...params.workspaceState } : undefined,
    env: params.env ? { ...params.env } : undefined,
    signal: callerSignal && hostSignal && callerSignal !== hostSignal
      ? AbortSignal.any([callerSignal, hostSignal])
      : callerSignal ?? hostSignal,
    capturedConfiguration: params.capturedConfiguration ? Object.freeze({
      autoFileChangeHooks: params.capturedConfiguration.autoFileChangeHooks,
      fileChangeHooks: Object.freeze(params.capturedConfiguration.fileChangeHooks.map(captureFileChangeHook)),
    }) : undefined,
    terminalShell: params.terminalShell ? {
      executable: params.terminalShell.executable, args: [...params.terminalShell.args],
    } : undefined,
  }
  const artifactKinds = params.artifactKinds ?? []
  const refused = (refusal: Refusal): CodebuffToolOutput<'run_targeted_validation'> => [{
    type: 'json',
    value: {
      schemaVersion: 1,
      snapshotId: params.snapshotId,
      workspaceRevision: params.workspaceState?.revision,
      workspaceSnapshotId: params.workspaceState?.snapshotId,
      files: params.files,
      artifactKinds,
      status: 'failed',
      assurance: 'none',
      summary: `Validation refused: ${refusal.cause}`,
      results: [],
      executedChecks: [],
      attestedChecks: [],
      executionRefusal: refusal,
    },
  }]
  const abortRefusal = (): Refusal | undefined => {
    // Use the source signal, not the composite, to preserve authenticated
    // deadline attribution while keeping both cancellation sources live.
    if (hostSignal?.aborted && hostSignal.reason === params.signal?.reason) return refusalForSignal(hostSignal)
    return callerSignal?.aborted ? refusalForSignal(callerSignal) : undefined
  }
  // No downstream reader may infer hooks through an unproven adapter. An
  // embedder-supplied flag is not a binding, even when it is explicitly true.
  if (params.fileSystem && (params.fileSystem.hostProcessView !== true || !captureNodeProjectReadFactory(params.fileSystem))) {
    return refused(executionRefusal('invalid-context',
      'Targeted validation cannot attest hooks against this filesystem adapter. Provide a tool override.'))
  }
  const executionContext = params.executionContext
  if (!executionContext) return refused(executionRefusal('unavailable', 'Captured execution context is unavailable.'))
  if (!path.isAbsolute(params.cwd) || path.resolve(params.cwd) !== path.resolve(executionContext.projectRoot)) {
    return refused(executionRefusal('invalid-context',
      'Targeted validation checkout differs from the captured execution project root.'))
  }
  const initialAbort = abortRefusal()
  if (initialAbort) return refused(initialAbort)
  const injected = params.runHooks !== undefined && params.runHooks !== runFileChangeHooks
  if (!injected && params.capturedConfiguration === undefined) {
    return refused(executionRefusal('unavailable', 'Captured file-change hook configuration is unavailable.'))
  }
  const cwd = path.resolve(params.cwd)
  let admittedRoot: ReturnType<typeof getHostReadProjectRoot> | undefined
  if (params.hostReadPolicy) {
    try { admittedRoot = getHostReadProjectRoot(params.hostReadPolicy) }
    catch { return refused(executionRefusal('invalid-context', 'Targeted validation has no authenticated host checkout.')) }
    if (admittedRoot.projectRoot !== cwd) {
      return refused(executionRefusal('invalid-context', 'Targeted validation checkout differs from the SDK read root.'))
    }
  }
  const checkout = await observeCheckout(cwd)
  const checkoutAbort = abortRefusal()
  if (checkoutAbort) return refused(checkoutAbort)
  if (!checkout) return refused(executionRefusal('unavailable', 'The host checkout could not be observed.'))
  if (admittedRoot && checkout.root !== admittedRoot.realProjectRoot) {
    return refused(executionRefusal('invalid-context', 'The physical checkout differs from the SDK read root.'))
  }
  const assertCheckout = async () => {
    const current = await observeCheckout(cwd)
    const abort = abortRefusal()
    if (abort) throw new ExecutionRefusalError(abort)
    if (!current || current.root !== checkout.root || current.dev !== checkout.dev || current.ino !== checkout.ino) {
      throw new ExecutionRefusalError(executionRefusal('stale-authority', 'The host checkout changed or became unavailable.'))
    }
  }

  // A lexical cwd equal to the execution root can still be a subdirectory of
  // a different Git checkout, or Git can resolve an alternate working tree.
  // Confirm the root using the same captured host execution, before using
  // status/diff or preparing any inference, hook, or diagnostic work.
  const attest = async (phase: 'before' | 'after'): ReturnType<typeof computeWorktreeSnapshotIdentity> => {
    try {
      if (phase === 'after') await assertCheckout()
      const git = await runGitBounded(['rev-parse', '--show-toplevel'], cwd, params.signal, {
        executionContext, phase, branchId: 'targeted-validation.checkout-root', joinCancellation: true,
        timeoutMs: 10_000, maxOutputBytes: 8192,
      })
      if (git.executionRefusal) throw new ExecutionRefusalError(git.executionRefusal)
      if (git.exitCode !== 0 || git.stdoutTruncated || !git.stdoutComplete) {
        throw new ExecutionRefusalError(executionRefusal('unavailable', 'Git could not confirm the host checkout root.'))
      }
      const reportedRoot = git.stdout.replace(/\r?\n$/, '')
      if (!path.isAbsolute(reportedRoot) || path.resolve(reportedRoot) !== checkout.root) {
        throw new ExecutionRefusalError(executionRefusal('invalid-context', 'Git discovered a different root than the captured host checkout.'))
      }
      await assertCheckout()
      // The identity-only path avoids rebuilding a presentation diff, reading
      // the harness store or repeating Semgrep. Journal-only changes don't drift.
      const identity = await computeWorktreeSnapshotIdentity({
        cwd, workspaceState: params.workspaceState, signal: params.signal, executionContext,
        phase, joinCancellation: true,
      })
      if ('snapshotId' in identity) await assertCheckout()
      return identity
    } catch (error) {
      if (!isExecutionRefusalError(error)) throw error
      return { errorMessage: error.refusal.cause, executionRefusal: error.refusal }
    }
  }
  const before = await attest('before')
  const beforeAbort = abortRefusal()
  if (beforeAbort) return refused(beforeAbort)
  if ('errorMessage' in before && before.executionRefusal) return refused(before.executionRefusal)
  if ('errorMessage' in before || before.snapshotId !== params.snapshotId) {
    return [
      {
        type: 'json',
        value: {
          schemaVersion: 1,
          snapshotId:
            'snapshotId' in before ? before.snapshotId : params.snapshotId,
          workspaceRevision: params.workspaceState?.revision,
          workspaceSnapshotId: params.workspaceState?.snapshotId,
          files: params.files,
          artifactKinds,
          status: 'failed',
          assurance: 'none',
          summary: 'errorMessage' in before
            ? `Validation refused because the requested snapshot is unavailable: ${before.errorMessage}`
            : 'Validation refused because the requested snapshot is stale.',
          results: [],
          executedChecks: [],
          attestedChecks: [],
        },
      },
    ]
  }
  const hookInput = {
    files: [...params.files],
    cwd,
    env: params.env,
    signal: params.signal,
    diagnosticDelta: params.diagnosticDelta,
    executionContext,
    assertCheckout,
    sharedOutputRoot: checkout.root,
    inferenceScope: JSON.stringify([checkout.root, String(checkout.dev), String(checkout.ino), before.snapshotId]),
    capturedConfiguration: params.capturedConfiguration,
    diagnosticPreflightEnabled: params.diagnosticPreflightEnabled,
    terminalShell: params.terminalShell,
    getTerminalLaunchMetadata: params.getTerminalLaunchMetadata,
  }
  // Hook execution owns cleanup. Do not use an abort race that returns while
  // a hook may still be running or launch fresh snapshot probes after abort.
  let hookOutput: unknown
  try {
    hookOutput = await (params.runHooks ?? runFileChangeHooks)(hookInput)
  } catch (error) {
    const refusal = abortRefusal()
    if (refusal) return refused(refusal)
    if (isExecutionRefusalError(error)) return refused(error.refusal)
    hookOutput = [{ type: 'json', value: [{ errorMessage: error instanceof Error ? error.message : String(error) }] }]
  }
  const hookResult = classifyHookOutput(hookOutput, cwd, params.files, params.capturedConfiguration, injected,
    params.diagnosticPreflightEnabled === true && params.diagnosticDelta !== undefined)
  const hookAbort = abortRefusal()
  // The built-in no-check paths only select hooks: they launch neither hooks
  // nor diagnostics. Their reduced result needs no second Git identity pass.
  // Injected executors and any attempted check still need re-attestation.
  const after = hookAbort
    ? { errorMessage: hookAbort.cause, executionRefusal: hookAbort }
    : !injected && hookResult.status === 'skipped' ? before
    : await attest('after')
  // Failed re-attestation is unavailable evidence, not observed byte drift.
  const cancellation = abortRefusal()
  const afterIdentityError = 'errorMessage' in after ? after.errorMessage : cancellation?.cause
  const snapshotChanged = 'snapshotId' in after && after.snapshotId !== before.snapshotId
  const status = snapshotChanged || afterIdentityError !== undefined ? 'failed' : hookResult.status
  const refusal = cancellation ?? ('errorMessage' in after ? after.executionRefusal : undefined) ?? hookResult.refusal
  const groups = new Set(hookResult.results.flatMap(row => typeof row.contractGroup === 'string' ? [row.contractGroup] : []))
  const contracts = [...groups].map(group => ({
    group,
    status: status === 'passed' ? 'passed' as const : 'failed' as const,
    checks: hookResult.executedChecks.filter(check => check.kind === 'hook' && check.contractGroup === group),
  }))
  return [
    {
      type: 'json',
      value: {
        schemaVersion: 1,
        snapshotId: before.snapshotId,
        workspaceRevision: params.workspaceState?.revision,
        workspaceSnapshotId: params.workspaceState?.snapshotId,
        files: params.files,
        artifactKinds,
        status,
        assurance: status === 'passed' ? 'full' : status === 'skipped' ? 'reduced' : 'none',
        summary:
          afterIdentityError !== undefined
            ? `Validation evidence rejected because the post-validation snapshot could not be re-attested: ${afterIdentityError}`
            : snapshotChanged
              ? 'Validation evidence rejected because the worktree changed during validation.'
              : status === 'failed'
                ? 'One or more targeted validation checks failed.'
                : status === 'skipped'
                  ? 'No matching configured validation checks ran.'
                  : 'Targeted validation checks passed for the attested snapshot only; this is not reviewer or commit evidence.',
        results: hookResult.results,
        executedChecks: hookResult.executedChecks,
        attestedChecks: status === 'passed' ? hookResult.executedChecks : [],
        ...(contracts.length ? { contracts } : {}),
        ...(refusal ? { executionRefusal: refusal } : {}),
      },
    },
  ]
}
