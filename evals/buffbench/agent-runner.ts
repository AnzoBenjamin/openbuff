import {
  captureEvaluationCommand as captureCommand,
  createEvaluationExecution,
  deriveEvaluationExecution,
  isExecutionRefusal,
  isEvaluationCleanupRetained,
} from './execution'
import type { ExecutionAdapterContext } from '@codebuff/common/types/contracts/execution-context'
import { isIsolatedEvaluationClient } from './isolated-sdk-client'
import {
  withEvaluationEnvironment,
  type EvaluationExecutionScope,
} from './evaluation-environment'
import type { EvaluationArtifactSink } from './evaluation-artifacts'
import type { RunOutcome } from '@codebuff/common/types/run-outcome'

import { withTimeout } from '@codebuff/common/util/promise'

import { withTestRepo } from '../subagents/test-repo-utils'
import {
  computeCacheUsageMetrics,
  evaluateCacheRecall,
} from './cache-recall-eval'
import {
  annotateBaselineFailures,
  diffPorcelainStatus,
  getBaselineFinalCheckOutputs,
  parsePorcelainStatus,
} from './baseline-final-checks'
import { computeRetrievalFlowMetrics } from './retrieval-flow-metrics'
import { ClaudeRunner } from './runners/claude'
import { CodebuffRunner } from './runners/codebuff'
import { CodexRunner } from './runners/codex'
import { OpenCodeRunner } from './runners/opencode'

import { isAbortError, type Runner, type AgentStep } from './runners/runner'
import type {
  CacheRecallEvalConfig,
  CacheRecallEvalResult,
  EvalCommitV2,
  FinalCheckCommand,
  FinalCheckOutput,
} from './types'
import type { OpenbuffClient } from '@openbuff/sdk'

export type { AgentStep }

export type ExternalAgentType = 'claude' | 'codex' | 'opencode'

export async function runWithTimeoutSignal<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  const controller = new AbortController()
  return withTimeout(
    Promise.resolve().then(() => operation(controller.signal)),
    timeoutMs,
    timeoutMessage,
    { controller },
  )
}

export async function runAgentOnCommit(
  options: Parameters<typeof runAgentOnCommitWithEnv>[0],
) {
  const executionScope = options.executionScope ?? 'trusted_task'
  if (
    executionScope === 'key_free_environment' &&
    !isIsolatedEvaluationClient(options.client)
  )
    throw new Error('Key-free evaluation requires the isolated SDK adapter')
  const execution =
    options.execution ??
    createEvaluationExecution({
      cwd: process.cwd(),
      env: options.env,
      inheritEnv: executionScope !== 'key_free_environment',
      durationMs: 60 * 60 * 1000,
    })
  return withEvaluationEnvironment(
    executionScope,
    options.env,
    (env) => runAgentOnCommitWithEnv({ ...options, env, execution }),
    {},
  )
}

async function runAgentOnCommitWithEnv({
  client,
  agentId,
  commit,
  repoUrl,
  initCommand,
  env,
  localAgentDefinitions,
  printEvents,
  finalCheckCommands,
  cacheRecallEval,
  externalAgentType,
  artifactSink,
  execution,
  executionScope = 'trusted_task',
  baselineFinalChecks = true,
}: {
  client: OpenbuffClient
  agentId: string
  commit: EvalCommitV2
  repoUrl: string
  initCommand?: string
  env?: Record<string, string>
  localAgentDefinitions: any[]
  printEvents: boolean
  finalCheckCommands?: FinalCheckCommand[]
  cacheRecallEval?: CacheRecallEvalConfig
  externalAgentType?: ExternalAgentType
  artifactSink?: EvaluationArtifactSink
  executionScope?: EvaluationExecutionScope
  execution?: ExecutionAdapterContext
  /**
   * Run the final checks once on the untouched parent commit and stop
   * already-failing checks from clamping (see baseline-final-checks.ts).
   * Disable for evals whose checks are meant to fail before the change.
   */
  baselineFinalChecks?: boolean
}): Promise<{
  diff: string
  contextFiles: Record<string, string>
  durationMs: number
  cost: number
  error?: string
  runOutcome?: RunOutcome
  costEvidence?: { status: 'reported' | 'unknown'; source?: string }
  executionScope?: EvaluationExecutionScope
  trace: AgentStep[]
  finalCheckOutputs?: FinalCheckOutput[]
  cacheRecallEval?: CacheRecallEvalResult
  retrievalFlow: ReturnType<typeof computeRetrievalFlowMetrics>
}> {
  console.log(`[${commit.id}] Running agent ${agentId}...`)
  const startTime = Date.now()
  let diff = ''
  let contextFiles: Record<string, string> = {}
  let error: string | undefined
  let cost = 0
  let runOutcome: RunOutcome | undefined
  let costEvidence: { status: 'reported' | 'unknown'; source?: string } = {
    status: 'unknown',
  }
  const trace: AgentStep[] = []
  let finalCheckOutputs: FinalCheckOutput[] | undefined
  let cacheRecallEvalResult: CacheRecallEvalResult | undefined

  try {
    execution = deriveEvaluationExecution(
      execution,
      'evaluator.run',
      60 * 60 * 1000,
    )
    if (executionScope === 'key_free_environment' && externalAgentType)
      throw new Error(
        'Key-free environment mode requires the injected SDK runner; external CLI environment inheritance is unsupported',
      )
    const timeoutMs = 60 * 60 * 1000 // 60 minutes
    await runWithTimeoutSignal(
      async (timeoutSignal) =>
        withTestRepo(
          {
            repoUrl,
            parentSha: commit.parentSha,
            initCommand,
            env,
            inheritEnv: false,
            signal: timeoutSignal,
            execution,
          },
          async (repoDir) => {
            const resolvedFinalCheckCommands =
              commit.finalCheckCommands ?? finalCheckCommands
            const baselineCheckOutputs =
              baselineFinalChecks &&
              resolvedFinalCheckCommands &&
              resolvedFinalCheckCommands.length > 0
                ? await getBaselineFinalCheckOutputs(
                    JSON.stringify([
                      repoUrl,
                      commit.parentSha,
                      initCommand ?? null,
                      resolvedFinalCheckCommands,
                      env ?? {},
                    ]),
                    () =>
                      runBaselineFinalChecks({
                        commands: resolvedFinalCheckCommands,
                        repoDir,
                        env,
                        signal: timeoutSignal,
                        executionScope,
                        execution,
                        commitId: commit.id,
                      }),
                    (error) =>
                      console.warn(
                        `[${commit.id}] Baseline final checks unavailable; failures will clamp as before: ${error instanceof Error ? error.message : String(error)}`,
                      ),
                  )
                : undefined

            // Select the appropriate runner
            let runner: Runner
            if (externalAgentType === 'claude') {
              runner = new ClaudeRunner(repoDir, env)
            } else if (externalAgentType === 'codex') {
              runner = new CodexRunner(repoDir, env)
            } else if (externalAgentType === 'opencode') {
              runner = new OpenCodeRunner(repoDir, env)
            } else {
              runner = new CodebuffRunner({
                cwd: repoDir,
                env,
                client,
                agentId,
                localAgentDefinitions,
                printEvents,
                commitId: commit.id,
                parentSha: commit.parentSha,
                artifactSink,
                inheritEnv: executionScope !== 'key_free_environment',
                execution,
              })
            }

            console.log(
              `[${commit.id}] Running agent: ${externalAgentType || 'codebuff'}`,
            )

            const result = await runner.run(commit.prompt, {
              signal: timeoutSignal,
            })
            trace.push(...result.steps)
            cost = result.totalCostUsd
            diff = result.diff
            error = result.error
            runOutcome = result.runOutcome
            costEvidence = result.costEvidence ?? { status: 'unknown' }

            if (cacheRecallEval) {
              cacheRecallEvalResult = evaluateCacheRecall({
                config: cacheRecallEval,
                cacheUsage:
                  result.cachedInputTokens !== undefined &&
                  result.inputTokens !== undefined
                    ? computeCacheUsageMetrics({
                        cachedInputTokens: result.cachedInputTokens,
                        inputTokens: result.inputTokens,
                      })
                    : undefined,
                finalMessageHistoryText: result.finalMessageHistoryText,
              })
            }

            const contextFilePaths = new Set<string>([
              ...commit.supplementalFiles,
              ...commit.fileDiffs.map((fd) => fd.path),
            ])
            for (const { status, path } of commit.fileDiffs) {
              if (status === 'added') {
                contextFilePaths.delete(path)
              }
            }

            contextFiles = await readContextFiles(
              repoDir,
              commit.parentSha,
              [...contextFilePaths],
              timeoutSignal,
              env,
              execution,
            )

            // Run final check commands if specified
            if (
              resolvedFinalCheckCommands &&
              resolvedFinalCheckCommands.length > 0
            ) {
              console.log(
                `[${commit.id}] Running ${resolvedFinalCheckCommands.length} final check commands...`,
              )
              finalCheckOutputs = annotateBaselineFailures(
                await runFinalCheckCommands(
                  resolvedFinalCheckCommands,
                  repoDir,
                  env,
                  timeoutSignal,
                  { executionScope, execution },
                ),
                baselineCheckOutputs,
              )
            }

            if (cacheRecallEvalResult) {
              finalCheckOutputs = [
                ...(finalCheckOutputs ?? []),
                cacheRecallEvalToFinalCheckOutput(cacheRecallEvalResult),
              ]
            }
          },
        ),
      timeoutMs,
      `Agent ${agentId} timed out after ${timeoutMs / 1000} seconds`,
    )
  } catch (e) {
    error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e)
    runOutcome = {
      termination: isAbortError(e) ? 'cancelled' : 'failed',
      cause: { code: 'evaluation_runner_error', message: error },
    }
  }

  const durationMs = Date.now() - startTime

  return {
    diff,
    contextFiles,
    durationMs,
    cost,
    error,
    runOutcome,
    costEvidence,
    executionScope,
    trace,
    finalCheckOutputs,
    cacheRecallEval: cacheRecallEvalResult,
    retrievalFlow: computeRetrievalFlowMetrics({
      trace,
      expectedPaths: [
        ...commit.supplementalFiles,
        ...commit.fileDiffs
          .filter((file) => file.status !== 'added')
          .map((file) => file.path),
      ],
    }),
  }
}

/** Read parent revisions concurrently while preserving order and per-file fallback. */
export async function readContextFiles(
  cwd: string,
  revision: string,
  paths: readonly string[],
  signal?: AbortSignal,
  env?: Record<string, string>,
  execution?: ExecutionAdapterContext,
): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  for (let start = 0; start < paths.length; start += 8) {
    signal?.throwIfAborted()
    const batch = paths.slice(start, start + 8)
    const contents = await Promise.all(
      batch.map(async (filePath) => {
        try {
          const { stdout } = await captureCommand(
            'git',
            ['show', `${revision}:${filePath}`],
            {
              cwd,
              env,
              signal,
              execution,
              branchId: 'supplemental.evaluator.context-file',
            },
          )
          return stdout
        } catch (error) {
          if (
            signal?.aborted ||
            isAbortError(error) ||
            isExecutionRefusal(error) ||
            isEvaluationCleanupRetained(error)
          )
            throw error
          return ''
        }
      }),
    )
    batch.forEach((filePath, index) => {
      result[filePath] = contents[index]
    })
  }
  return result
}

async function readPorcelainStatus(
  repoDir: string,
  env: Record<string, string> | undefined,
  signal: AbortSignal | undefined,
  execution: ExecutionAdapterContext | undefined,
) {
  const { stdout } = await captureCommand(
    'git',
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    { cwd: repoDir, env, signal, execution, branchId: 'supplemental.evaluator.baseline-status' },
  )
  return parsePorcelainStatus(stdout)
}

/**
 * Run the final checks on the untouched parent checkout, then put the
 * checkout back exactly as it was so check by-products (build output,
 * caches, snapshots) never reach the agent or its diff. Throws when the
 * checkout cannot be restored: an agent must not start on a polluted tree.
 */
export async function runBaselineFinalChecks(params: {
  commands: readonly FinalCheckCommand[]
  repoDir: string
  env?: Record<string, string>
  signal?: AbortSignal
  executionScope: EvaluationExecutionScope
  execution?: ExecutionAdapterContext
  commitId: string
}): Promise<FinalCheckOutput[]> {
  const { repoDir, env, signal, execution } = params
  console.log(
    `[${params.commitId}] Running ${params.commands.length} baseline final check commands on the parent commit...`,
  )
  const before = await readPorcelainStatus(repoDir, env, signal, execution)
  const outputs = await runFinalCheckCommands(params.commands, repoDir, env, signal, {
    executionScope: params.executionScope,
    execution,
  })
  const { untracked, tracked } = diffPorcelainStatus(
    before,
    await readPorcelainStatus(repoDir, env, signal, execution),
  )
  const git = (args: string[]) =>
    captureCommand('git', args, {
      cwd: repoDir, env, signal, execution, branchId: 'supplemental.evaluator.baseline-restore',
    })
  if (untracked.length > 0) await git(['clean', '-f', '-q', '--', ...untracked])
  if (tracked.length > 0) await git(['checkout', '--', ...tracked])
  const leftover = diffPorcelainStatus(
    before,
    await readPorcelainStatus(repoDir, env, signal, execution),
  )
  if (leftover.untracked.length > 0 || leftover.tracked.length > 0)
    throw new Error(
      `Baseline final checks left changes that could not be restored: ${[...leftover.untracked, ...leftover.tracked].slice(0, 10).join(', ')}`,
    )
  const failed = outputs.filter((output) => output.exitCode !== 0).map((output) => output.command)
  if (failed.length > 0)
    console.log(
      `[${params.commitId}] Baseline: already failing on the parent commit (will not clamp): ${failed.join(', ')}`,
    )
  return outputs
}

export function cacheRecallEvalToFinalCheckOutput(
  result: CacheRecallEvalResult,
): FinalCheckOutput {
  return {
    command: result.recallEvaluated
      ? 'buffbench cache-recall eval'
      : 'buffbench cache-usage eval',
    exitCode: result.passed ? 0 : 1,
    outcome: result.passed ? 'passed' : 'failed',
    stdout: JSON.stringify(result, null, 2),
    stderr: result.failureReason ?? '',
  }
}

export async function runFinalCheckCommands(
  commands: readonly FinalCheckCommand[],
  cwd: string,
  env?: Record<string, string>,
  signal?: AbortSignal,
  options: {
    concurrency?: number
    defaultTimeoutMs?: number
    executionScope?: EvaluationExecutionScope
    execution?: ExecutionAdapterContext
  } = {},
): Promise<FinalCheckOutput[]> {
  const execution =
    options.execution ??
    createEvaluationExecution({
      cwd,
      env,
      signal,
      inheritEnv: options.executionScope !== 'key_free_environment',
    })
  return withEvaluationEnvironment(
    options.executionScope ?? 'trusted_task',
    env,
    (executionEnv) =>
      runFinalCheckCommandsWithEnv(commands, cwd, executionEnv, signal, {
        ...options,
        execution,
      }),
    {},
  )
}

async function runFinalCheckCommandsWithEnv(
  commands: readonly FinalCheckCommand[],
  cwd: string,
  env?: Record<string, string>,
  signal?: AbortSignal,
  options: {
    concurrency?: number
    defaultTimeoutMs?: number
    execution?: ExecutionAdapterContext
  } = {},
): Promise<FinalCheckOutput[]> {
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 4))
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 10 * 60 * 1000
  const checks = commands.map((entry, index) => {
    const legacy = typeof entry === 'string'
    const spec = typeof entry === 'string' ? undefined : entry
    const id = spec?.id ?? `check-${index + 1}`
    const timeoutMs = spec?.timeoutMs ?? defaultTimeoutMs
    let execution: ExecutionAdapterContext | undefined
    let preparationError: unknown
    try {
      execution = deriveEvaluationExecution(
        options.execution,
        `evaluator.check:${id}`,
        timeoutMs,
      )
    } catch (error) {
      preparationError = error
    }
    return {
      id,
      command: typeof entry === 'string' ? entry : entry.command,
      // Preserve historical ordering for string arrays. Object checks only
      // serialize when the configuration declares a dependency.
      dependsOn:
        legacy && index > 0 ? [`check-${index}`] : (spec?.dependsOn ?? []),
      timeoutMs,
      execution,
      preparationError,
      index,
    }
  })

  const byId = new Map<string, (typeof checks)[number]>()
  const results = new Map<string, FinalCheckOutput>()
  for (const check of checks) {
    if (!check.id.trim() || byId.has(check.id)) {
      results.set(check.id || `check-${check.index + 1}`, {
        checkId: check.id || undefined,
        command: check.command,
        dependsOn: check.dependsOn,
        exitCode: 2,
        outcome: 'configuration_error',
        durationMs: 0,
        stdout: '',
        stderr: `Invalid or duplicate final-check id: ${JSON.stringify(check.id)}`,
      })
      continue
    }
    byId.set(check.id, check)
  }

  const pending = new Set(
    checks.filter((check) => !results.has(check.id)).map((check) => check.id),
  )
  while (pending.size > 0) {
    const unknownDependency = [...pending]
      .map((id) => byId.get(id)!)
      .find((check) =>
        check.dependsOn.some((dependency) => !byId.has(dependency)),
      )
    if (unknownDependency) {
      const missing = unknownDependency.dependsOn.filter(
        (dependency) => !byId.has(dependency),
      )
      results.set(unknownDependency.id, {
        checkId: unknownDependency.id,
        command: unknownDependency.command,
        dependsOn: unknownDependency.dependsOn,
        exitCode: 2,
        outcome: 'configuration_error',
        durationMs: 0,
        stdout: '',
        stderr: `Unknown final-check dependencies: ${missing.join(', ')}`,
      })
      pending.delete(unknownDependency.id)
      continue
    }

    const ready = [...pending]
      .map((id) => byId.get(id)!)
      .filter((check) =>
        check.dependsOn.every((dependency) => results.has(dependency)),
      )
    if (ready.length === 0) {
      for (const id of pending) {
        const check = byId.get(id)!
        results.set(id, {
          checkId: id,
          command: check.command,
          dependsOn: check.dependsOn,
          exitCode: 2,
          outcome: 'configuration_error',
          durationMs: 0,
          stdout: '',
          stderr: 'Final-check dependency cycle detected.',
        })
      }
      pending.clear()
      break
    }

    for (let start = 0; start < ready.length; start += concurrency) {
      const batch = ready.slice(start, start + concurrency)
      const batchResults = await Promise.all(
        batch.map(async (check): Promise<[string, FinalCheckOutput]> => {
          const failedDependency = check.dependsOn.find(
            (dependency) => results.get(dependency)?.outcome !== 'passed',
          )
          if (failedDependency) {
            return [
              check.id,
              {
                checkId: check.id,
                command: check.command,
                dependsOn: check.dependsOn,
                exitCode: 125,
                outcome: 'skipped',
                durationMs: 0,
                stdout: '',
                stderr: `Skipped because dependency ${failedDependency} did not pass.`,
              },
            ]
          }
          return [check.id, await runFinalCheckCommand(check, cwd, env, signal)]
        }),
      )
      for (const [id, result] of batchResults) {
        results.set(id, result)
        pending.delete(id)
      }
    }
  }

  return checks.map((check) => results.get(check.id)!).filter(Boolean)
}

async function runFinalCheckCommand(
  check: {
    id: string
    command: string
    dependsOn: string[]
    timeoutMs: number
    execution?: ExecutionAdapterContext
    preparationError?: unknown
  },
  cwd: string,
  env: Record<string, string> | undefined,
  parentSignal: AbortSignal | undefined,
): Promise<FinalCheckOutput> {
  const startedAt = Date.now()
  const controller = new AbortController()
  let timedOut = false
  const cancelFromParent = () => controller.abort(parentSignal?.reason)
  if (parentSignal?.aborted) cancelFromParent()
  else parentSignal?.addEventListener('abort', cancelFromParent, { once: true })
  const timeout = setTimeout(() => {
    timedOut = true
    controller.abort(
      new Error(`Final check timed out after ${check.timeoutMs}ms`),
    )
  }, check.timeoutMs)

  console.log(`  Running [${check.id}]: ${check.command}`)
  try {
    if (check.preparationError) throw check.preparationError
    const { stdout, stderr, commandExitCode, processCleanup, outputCapture } =
      await captureCommand(check.command, [], {
        cwd,
        shell: true,
        env,
        signal: controller.signal,
        execution: check.execution,
        branchId: `supplemental.evaluator.final-check:${check.id}`,
      })
    console.log(`  ✓ Command succeeded [${check.id}]: ${check.command}`)
    return {
      checkId: check.id,
      command: check.command,
      dependsOn: check.dependsOn,
      exitCode: 0,
      outcome: 'passed',
      durationMs: Date.now() - startedAt,
      stdout,
      stderr,
      commandExitCode,
      processCleanup,
      outputCapture,
    }
  } catch (error: any) {
    // A timeout during cleanup cannot rewrite an already observed task failure.
    const deadlineFailure =
      error.processCleanup?.trigger === 'deadline' ||
      error.executionRefusal?.reason === 'deadline-exhausted'
    const aborted =
      isAbortError(error) ||
      (!error.processCleanup && controller.signal.aborted)
    const outcome =
      deadlineFailure || (aborted && timedOut)
        ? 'timed_out'
        : aborted
          ? 'cancelled'
          : 'failed'
    const exitCode =
      typeof error.code === 'number'
        ? error.code
        : outcome === 'timed_out'
          ? 124
          : outcome === 'cancelled'
            ? 130
            : 1
    console.log(
      `  ✗ Command ${outcome} (exit ${exitCode}) [${check.id}]: ${check.command}`,
    )
    let stderr = typeof error.stderr === 'string' ? error.stderr : ''
    if (
      !stderr ||
      aborted ||
      error.name === 'EvaluationOutputLimitError' ||
      error.name === 'EvaluationCleanupError'
    ) {
      const message = String(
        aborted
          ? (controller.signal.reason ?? error.message ?? error)
          : (error.message ?? error),
      )
      if (!stderr.includes(message)) stderr += `${stderr ? '\n' : ''}${message}`
    }
    if (error.processCleanup && error.processCleanup.status !== 'complete') {
      stderr += `\n[Process cleanup ${error.processCleanup.status}; cleanup authority retained: ${error.processCleanup.cleanupAuthorityRetained}.]`
    }
    if (error.outputTruncated === true) {
      stderr += '\n[Command output truncated at the capture limit.]'
    }
    return {
      checkId: check.id,
      command: check.command,
      dependsOn: check.dependsOn,
      exitCode,
      outcome,
      durationMs: Date.now() - startedAt,
      stdout: typeof error.stdout === 'string' ? error.stdout : '',
      stderr,
      ...(error.processCleanup
        ? {
            commandExitCode: error.commandExitCode,
            processCleanup: error.processCleanup,
            outputCapture: error.outputCapture,
          }
        : {}),
    }
  } finally {
    clearTimeout(timeout)
    parentSignal?.removeEventListener('abort', cancelFromParent)
  }
}
