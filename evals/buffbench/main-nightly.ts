/**
 * Gated buffbench entry used by the nightly and PR-subset workflows (N10).
 *
 * Runs `base2` on an eval subset, copies FINAL_RESULTS.json to a stable
 * `--results-out` path for the workflow to upload as an artifact, prints a
 * summary with per-model harness quality metrics, and exits non-zero when
 * no run produced a measured score. The comparison against the last green
 * run is done by regression-gate.ts in the workflow.
 *
 * Usage:
 *   bun buffbench/main-nightly.ts [--subset nightly|pr] [--tasks a,b]
 *     [--agent base2] [--results-out <path>] [--task-concurrency N]
 *     [--save-traces] [--dry-run] [--skip-without-provider-key]
 *     [--status-out <path>]
 *
 * `--dry-run` validates the eval file, task ids and agent id and reports the
 * agent's static prompt tokens without any LLM call.
 */
import { createHash } from 'node:crypto'
import fs from 'fs'
import path from 'path'

import { formatQualityMetricsTable } from './quality-metrics'
import { isEvaluationExecutionEligible, isMeasuredScoreEligible } from './statistics'
import { EvalDataV2Schema, runBuffBench } from './run-buffbench'
import { loadShippedAgents } from './shipped-agents'
import {
  computeStaticPromptTokens,
  type StaticPromptDefinition,
} from './static-prompt-tokens'

import type { AgentEvalResults } from './types'

export interface EvalSubset {
  evalFile: string
  /** Undefined runs every task in the eval file. */
  taskIds?: string[]
  taskConcurrency: number
}

/**
 * Fixed subsets. The PR subset holds the three smallest-diff tasks of
 * eval-codebuff.json (agent and tool code in this repo), cheap enough to run
 * on every PR that touches prompts or tool schemas.
 */
export const EVAL_SUBSETS: Record<'nightly' | 'pr', EvalSubset> = {
  nightly: { evalFile: 'eval-codebuff.json', taskConcurrency: 5 },
  pr: {
    evalFile: 'eval-codebuff.json',
    taskIds: ['autodetect-knowledge', 'update-tool-gen', 'fix-agent-steps'],
    taskConcurrency: 3,
  },
}

export const DEFAULT_AGENT = 'base2'

// Only these named workflow credentials can admit the optional CI live lane.
const ciProviderKeyNames = [
  'ANTHROPIC_API_KEY', 'CANOPYWAVE_API_KEY', 'DEEPSEEK_API_KEY', 'FIREWORKS_API_KEY',
  'MOONSHOT_API_KEY', 'OPENAI_API_KEY', 'OPENCODE_API_KEY', 'OPENROUTER_API_KEY',
  'OPEN_ROUTER_API_KEY', 'SILICONFLOW_API_KEY',
] as const

export interface NightlyOptions {
  subset: keyof typeof EVAL_SUBSETS
  agent: string
  taskIds?: string[]
  resultsOut: string
  taskConcurrency?: number
  saveTraces: boolean
  dryRun: boolean
  skipWithoutProviderKey: boolean
  statusOut?: string
}

export function parseNightlyArgs(argv: string[]): NightlyOptions {
  const get = (flag: string) => {
    const inline = argv.find((arg) => arg.startsWith(`${flag}=`))
    if (inline) return inline.slice(flag.length + 1)
    const index = argv.indexOf(flag)
    return index >= 0 ? argv[index + 1] : undefined
  }
  const subset = (get('--subset') ?? 'nightly') as NightlyOptions['subset']
  if (!(subset in EVAL_SUBSETS)) {
    throw new Error(`Unknown --subset ${subset}; expected nightly or pr`)
  }
  const tasks = get('--tasks')
  const concurrency = get('--task-concurrency')
  return {
    subset,
    agent: get('--agent') ?? DEFAULT_AGENT,
    taskIds: tasks !== undefined
      ? tasks
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : undefined,
    resultsOut:
      get('--results-out') ??
      path.join(__dirname, 'results', subset, 'FINAL_RESULTS.json'),
    taskConcurrency: concurrency ? Number.parseInt(concurrency, 10) : undefined,
    saveTraces: argv.includes('--save-traces'),
    dryRun: argv.includes('--dry-run'),
    skipWithoutProviderKey: argv.includes('--skip-without-provider-key'),
    statusOut: get('--status-out'),
  }
}

export interface NightlyDeps {
  runBuffBench: (options: Parameters<typeof runBuffBench>[0]) => Promise<{
    metadata: { logsDirectory: string }
    agents: Record<string, AgentEvalResults>
  }>
  loadAgents: () => Promise<Record<string, unknown>>
  log: (message: string) => void
  providerEnv?: Readonly<NodeJS.ProcessEnv>
}

const defaultDeps: NightlyDeps = {
  runBuffBench,
  loadAgents: loadShippedAgents,
  log: (message) => console.log(message),
  providerEnv: process.env,
}

/** Returns the process exit code. */
export async function runNightly(
  options: NightlyOptions,
  deps: NightlyDeps = defaultDeps,
): Promise<number> {
  const subset = EVAL_SUBSETS[options.subset]
  const evalPath = path.join(__dirname, subset.evalFile)
  const taskIds = options.taskIds ?? subset.taskIds
  let selected: string[] | undefined
  let phase: 'configuration' | 'execution' | 'results' = 'configuration'
  const record = (status: 'dry-run' | 'no-key' | 'live-measured' | 'failed', evidence: object) => {
    const json = JSON.stringify({
      status,
      regressionVerified: false, // Only the separate comparison can attest this.
      subset: options.subset,
      agent: options.agent,
      selected: selected?.length ?? null,
      ...evidence,
    }, null, 2)
    if (options.statusOut) {
      fs.mkdirSync(path.dirname(options.statusOut), { recursive: true })
      fs.writeFileSync(options.statusOut, json + '\n')
    }
    deps.log(json)
    return status === 'failed' ? 1 : 0
  }
  const notExecuted = { executed: 0, measured: 0, failed: 0, unscored: 0, missing: 0, retries: 0 }
  const configFailure = (reason: string) => record('failed', { ...notExecuted, phase, reason, skipped: selected?.length ?? null })

  try {
    const parsed = EvalDataV2Schema.safeParse(JSON.parse(fs.readFileSync(evalPath, 'utf8')))
    if (!parsed.success) return configFailure(`Invalid eval file ${subset.evalFile}`)
    const known = new Set(parsed.data.evalCommits.map((commit) => commit.id))
    const unknown = (taskIds ?? []).filter((id) => !known.has(id))
    if (unknown.length) return configFailure(`Unknown task id(s) in ${subset.evalFile}: ${unknown.join(', ')}`)

    selected = taskIds ?? parsed.data.evalCommits.map((commit) => commit.id)
    if (!selected.length || new Set(selected).size !== selected.length) {
      return configFailure('Evaluation task selection must be nonempty and contain unique task IDs.')
    }
    const agents = await deps.loadAgents()
    const definition = Object.hasOwn(agents, options.agent) ? agents[options.agent] as StaticPromptDefinition : undefined
    if (!definition) return configFailure(`Agent ${options.agent} is not defined under agents/`)
    const taskCount = selected.length
    deps.log(`Buffbench ${options.subset}: agent ${options.agent}, ${taskCount} task(s) from ${subset.evalFile}`)

    if (options.dryRun) {
      return record('dry-run', {
        ...notExecuted, dryRun: true, skipped: taskCount,
        evalFile: subset.evalFile, taskIds: taskIds ?? 'all', taskCount,
        staticPromptTokens: await computeStaticPromptTokens(definition),
        resultsOut: options.resultsOut,
      })
    }

    const keyValues = options.skipWithoutProviderKey ? ciProviderKeyNames.flatMap((name) => {
      const value = deps.providerEnv?.[name]
      return value?.trim() ? [value, value.trim()] : []
    }) : []
    if (options.skipWithoutProviderKey && !keyValues.length) {
      return record('no-key', { ...notExecuted, skipped: taskCount, reason: 'No named provider key is available.' })
    }
    const configPath = options.skipWithoutProviderKey && deps.providerEnv?.OPENBUFF_PROVIDER_CONFIG
    let providerConfigHash: string | undefined
    if (configPath) {
      if (!path.isAbsolute(configPath) || !fs.existsSync(configPath)) {
        return configFailure('The designated BYOK routing file is unavailable.')
      }
      const configBytes = fs.readFileSync(configPath)
      const config = JSON.parse(configBytes.toString('utf8'))
      if (!config?.providers || !Object.keys(config.providers).length) {
        return configFailure('The designated BYOK routing file declares no providers.')
      }
      providerConfigHash = createHash('sha256').update(configBytes).digest('hex')
    }

    phase = 'execution'
    const results = await deps.runBuffBench({
      evalDataPaths: [evalPath],
      agents: [options.agent],
      taskIds,
      taskConcurrency: options.taskConcurrency ?? subset.taskConcurrency,
      saveTraces: options.saveTraces,
    })

    phase = 'results'
    const runs = results.agents[options.agent]?.runs ?? []
    const finished = new Set(runs.map((run) => run.taskId))
    const missing = selected.filter((id) => !finished.has(id))
    const failed = runs.filter((run) => !isEvaluationExecutionEligible(run)).length
    const measured = runs.filter(isMeasuredScoreEligible).length
    const counts = {
      executed: runs.length, failed, measured, unscored: runs.length - failed - measured,
      skipped: 0, missing: missing.length, retries: null,
    }
    if (runs.length !== taskCount || missing.length || !measured) {
      return record('failed', { ...counts, phase, reason: 'Incomplete or unmeasured live eval.', missingTaskIds: missing })
    }

    const source = path.join(results.metadata.logsDirectory, 'FINAL_RESULTS.json')
    if (options.skipWithoutProviderKey) {
      // GitHub masks named secrets in logs, not in uploaded files. Never
      // publish the candidate if a named credential occurs in its contents.
      let json = fs.readFileSync(source, 'utf8')
      if (providerConfigHash) {
        const artifact = JSON.parse(json)
        artifact.metadata = { ...artifact.metadata, providerConfigHash }
        json = JSON.stringify(artifact, null, 2) + '\n'
      }
      if (keyValues.some((value) => json.includes(value) || json.includes(JSON.stringify(value).slice(1, -1)))) {
        return record('failed', { ...counts, phase, reason: 'Credential-bearing results were withheld.' })
      }
      fs.mkdirSync(path.dirname(options.resultsOut), { recursive: true })
      fs.writeFileSync(options.resultsOut, json)
    } else {
      fs.mkdirSync(path.dirname(options.resultsOut), { recursive: true })
      fs.copyFileSync(source, options.resultsOut)
    }
    deps.log(`Results written to ${options.resultsOut}`)
    deps.log(formatQualityMetricsTable(
      Object.fromEntries(Object.entries(results.agents).map(([id, a]) => [id, a.qualityMetrics])),
    ))
    return record('live-measured', counts)
  } catch {
    // Provider/library exceptions may embed secrets. Report the failed phase,
    // not the error object or a fictitious zero for an interrupted run.
    return record('failed', {
      phase,
      reason: `Eval failed during ${phase}; no regression comparison was performed.`,
      ...(phase === 'configuration'
        ? { ...notExecuted, skipped: selected?.length ?? null }
        : { executed: null, measured: null, failed: null, unscored: null, skipped: null, missing: null, retries: null }),
    })
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await runNightly(parseNightlyArgs(process.argv.slice(2)))
  } catch {
    console.error('Eval failed before a status receipt could be written; regression not verified.')
    process.exitCode = 1
  }
}
