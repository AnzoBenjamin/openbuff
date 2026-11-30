#!/usr/bin/env bun
/**
 * N10 eval regression gate.
 *
 * Compares a buffbench FINAL_RESULTS.json against the last green run's
 * FINAL_RESULTS.json (via compare-runs.ts) and exits non-zero when any agent
 * regresses past the noise band. Used by the nightly and the PR subset
 * workflows.
 *
 * Usage:
 *   bun buffbench/regression-gate.ts --current <file|dir> [--baseline <file|dir>]
 *     [--report <out.md>] [--score-band 0.5] [--error-band 1]
 *     [--edit-commit-band 0.1] [--tool-error-band 0.1] [--prompt-token-band 0.1]
 *
 * Exit codes: 0 compared without regression, or an explicitly unverified
 * missing/incomparable baseline; 1 failed run or regression; 2 bad input.
 */
import fs from 'fs'
import path from 'path'

import { compareRuns, formatComparisonReport } from './compare-runs'
import { formatQualityMetricsTable } from './quality-metrics'
import { isEvaluationExecutionEligible, isMeasuredScoreEligible } from './statistics'

import type { ComparisonResult } from './compare-runs'
import type { AgentEvalResults } from './types'

export interface NoiseBand {
  /** Average score drop (0-10 scale) tolerated as noise. */
  scoreDrop: number
  /** Extra errored runs tolerated as noise. */
  errorRunIncrease: number
  /** Absolute edit-commit rate drop tolerated (0.1 = 10 points). */
  editCommitRateDrop: number
  /** Absolute tool error rate increase tolerated. */
  toolErrorRateIncrease: number
  /** Relative static prompt token growth tolerated (0.1 = +10%). */
  staticPromptTokenGrowth: number
}

/**
 * Default band for the small, cheap subsets the gate runs on (2-8 tasks,
 * one attempt each): judge scores on a single attempt move by roughly half a
 * point between identical runs, so smaller drops are not treated as signal.
 */
export const DEFAULT_NOISE_BAND: NoiseBand = {
  scoreDrop: 0.5,
  errorRunIncrease: 1,
  editCommitRateDrop: 0.1,
  toolErrorRateIncrease: 0.1,
  staticPromptTokenGrowth: 0.1,
}

export interface ResultsFile {
  metadata?: {
    workloadHash?: string
    measurementConfigHash?: string
    providerConfigHash?: string
    executionScope?: string
    timestamp?: string
    runId?: string
    commitsEvaluated?: number
  }
  agents: Record<string, AgentEvalResults>
}

export type GateStatus =
  | 'LIVE_COMPARISON'
  | 'LIVE_NO_BASELINE'
  | 'LIVE_INCOMPARABLE_BASELINE'
  | 'REGRESSION'
  | 'FAILED'

export interface GateResult {
  status: GateStatus
  regressed: boolean
  reasons: string[]
  warnings: string[]
  comparison?: ComparisonResult
}

/** Accept the current `{ agents }` shape and the legacy top-level shape. */
export function parseResultsFile(raw: unknown): ResultsFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('results file is not a JSON object')
  }
  const record = raw as Record<string, unknown>
  if ('agents' in record && (!record.agents || typeof record.agents !== 'object' || Array.isArray(record.agents))) {
    throw new Error('Invalid agents: expected an object keyed by agent ID')
  }
  const candidate = (record.agents as Record<string, unknown> | undefined) ??
    Object.fromEntries(
      Object.entries(record).filter(
        ([key]) => key !== 'metadata' && key !== 'metaAnalysis',
      ),
    )
  const agents = Object.fromEntries(Object.entries(candidate).map(([agentId, value]) => {
    const result = value as Partial<AgentEvalResults> | null
    if (
      result &&
      typeof result === 'object' &&
      Array.isArray(result.runs) &&
      Number.isFinite(result.averageScore) &&
      result.runs.every((run) => run && typeof run === 'object' && !Array.isArray(run))
    ) {
      return [agentId, { ...(result as AgentEvalResults), agentId }]
    }
    throw new Error(`Invalid agent results for ${agentId}`)
  }))
  return {
    metadata: record.metadata as ResultsFile['metadata'],
    agents,
  }
}

function errorCount(result: AgentEvalResults): number {
  return result.runs.filter((run) => !isEvaluationExecutionEligible(run)).length
}

function runProblems(results: ResultsFile): string[] {
  if (Object.values(results.agents).every((a) => a.runs.length === 0)) {
    return ['current run has no agent runs']
  }
  if (results.metadata?.executionScope === 'key_free_environment') {
    return ['key-free execution is not eligible as live regression evidence']
  }
  const expected = results.metadata?.commitsEvaluated
  return Object.entries(results.agents).flatMap(([agentId, data]) => {
    const measured = data.runs.filter(isMeasuredScoreEligible).length
    const problems: string[] = []
    if (measured === 0) problems.push(`${agentId}: no measured runs`)
    else if (data.measuredRunCount !== undefined && measured !== data.measuredRunCount) {
      problems.push(`${agentId}: measured-run count does not match the recorded runs`)
    }
    if (expected !== undefined && (!Number.isSafeInteger(expected) || expected <= 0 || data.runs.length !== expected)) {
      problems.push(`${agentId}: expected ${expected} terminal task records, got ${data.runs.length}`)
    }
    const keys = taskKeys(data)
    if (data.runs.some((run) => !nonemptyString(run.taskId ?? run.commitSha) ||
      !Number.isSafeInteger(run.repeat ?? 0) || (run.repeat ?? 0) < 0) ||
      new Set(keys).size !== keys.length) {
      problems.push(`${agentId}: missing, invalid or duplicate task/repeat identity`)
    }
    return problems
  })
}

const taskKeys = (data: AgentEvalResults, measuredOnly = false) => data.runs
  .filter((run) => !measuredOnly || isMeasuredScoreEligible(run))
  .map((run) => JSON.stringify([run.taskId ?? run.commitSha, run.repeat ?? 0]))
  .sort()

const nonemptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

function hasMeasurementIdentity(results: ResultsFile): boolean {
  const metadata = results.metadata
  const count = metadata?.commitsEvaluated
  return metadata?.executionScope === 'trusted_task' &&
    nonemptyString(metadata.workloadHash) &&
    nonemptyString(metadata.measurementConfigHash) &&
    count !== undefined && Number.isSafeInteger(count) && count > 0
}

function liveRunProblems(current: ResultsFile): string[] {
  const problems = runProblems(current)
  if (!problems.length && !hasMeasurementIdentity(current)) {
    problems.push('Current results lack live execution scope, workload/config identity or terminal task count')
  }
  return problems
}

function comparisonLimit(baseline: ResultsFile, current: ResultsFile): string | undefined {
  if (!hasMeasurementIdentity(baseline)) return 'baseline lacks live measurement identity'
  if (baseline.metadata?.workloadHash !== current.metadata?.workloadHash) return 'workloadHash differs'
  if (baseline.metadata?.measurementConfigHash !== current.metadata?.measurementConfigHash) return 'measurementConfigHash differs'
  if (baseline.metadata?.providerConfigHash !== current.metadata?.providerConfigHash) return 'providerConfigHash differs'
  return undefined
}

function fmt(value: number, digits = 2): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`
}

export function evaluateRegressionGate(
  baseline: ResultsFile,
  current: ResultsFile,
  band: NoiseBand = DEFAULT_NOISE_BAND,
): GateResult {
  const reasons = liveRunProblems(current)
  const warnings: string[] = []
  const currentAgents = Object.values(current.agents)
  if (reasons.length) return { status: 'FAILED', regressed: true, reasons, warnings }
  const invalidBaseline = runProblems(baseline)
  if (invalidBaseline.length) {
    return { status: 'FAILED', regressed: true, reasons: invalidBaseline.map((problem) => `Invalid baseline: ${problem}`), warnings }
  }
  const limit = comparisonLimit(baseline, current)
  if (limit) {
    return { status: 'LIVE_INCOMPARABLE_BASELINE', regressed: false, reasons, warnings: [`Comparison not verified: ${limit}`] }
  }

  const comparison = compareRuns(
    Object.values(baseline.agents),
    currentAgents,
    { scoreNoise: band.scoreDrop, errorNoise: band.errorRunIncrease },
  )

  for (const [agentId, before] of Object.entries(baseline.agents)) {
    const after = Object.hasOwn(current.agents, agentId) ? current.agents[agentId] : undefined
    if (!after) {
      reasons.push(`${agentId}: missing from the current run`)
      continue
    }
    if (JSON.stringify(taskKeys(before)) !== JSON.stringify(taskKeys(after))) {
      reasons.push(`${agentId}: task/repeat census does not match the baseline`)
    } else if (JSON.stringify(taskKeys(before, true)) !== JSON.stringify(taskKeys(after, true))) {
      reasons.push(`${agentId}: measured task/repeat coverage differs from the baseline`)
    }
    const scoreDelta = after.averageScore - before.averageScore
    if (scoreDelta < -band.scoreDrop) {
      reasons.push(
        `${agentId}: score ${before.averageScore.toFixed(2)} → ${after.averageScore.toFixed(2)} (${fmt(scoreDelta)}, band -${band.scoreDrop})`,
      )
    }
    const errorDelta = errorCount(after) - errorCount(before)
    if (errorDelta > band.errorRunIncrease) {
      reasons.push(
        `${agentId}: errored runs ${errorCount(before)} → ${errorCount(after)} (band +${band.errorRunIncrease})`,
      )
    }
    const qb = before.qualityMetrics
    const qa = after.qualityMetrics
    if (qb?.editCommitRate !== undefined && qa?.editCommitRate !== undefined) {
      const delta = qa.editCommitRate - qb.editCommitRate
      if (delta < -band.editCommitRateDrop) {
        reasons.push(
          `${agentId}: edit-commit rate ${(qb.editCommitRate * 100).toFixed(1)}% → ${(qa.editCommitRate * 100).toFixed(1)}% (band -${band.editCommitRateDrop * 100} pts)`,
        )
      }
    }
    if (qb?.toolErrorRate !== undefined && qa?.toolErrorRate !== undefined) {
      const delta = qa.toolErrorRate - qb.toolErrorRate
      if (delta > band.toolErrorRateIncrease) {
        reasons.push(
          `${agentId}: tool error rate ${(qb.toolErrorRate * 100).toFixed(1)}% → ${(qa.toolErrorRate * 100).toFixed(1)}% (band +${band.toolErrorRateIncrease * 100} pts)`,
        )
      }
    }
    if (
      qb?.staticPromptTokens !== undefined &&
      qa?.staticPromptTokens !== undefined &&
      qb.staticPromptTokens > 0
    ) {
      const growth = qa.staticPromptTokens / qb.staticPromptTokens - 1
      if (growth > band.staticPromptTokenGrowth) {
        reasons.push(
          `${agentId}: static prompt tokens ${qb.staticPromptTokens} → ${qa.staticPromptTokens} (+${(growth * 100).toFixed(1)}%, band +${band.staticPromptTokenGrowth * 100}%)`,
        )
      }
    }
  }

  for (const agentId of Object.keys(current.agents)) {
    if (!Object.hasOwn(baseline.agents, agentId)) reasons.push(`${agentId}: missing from the baseline`)
  }
  const regressed = reasons.length > 0
  return { status: regressed ? 'REGRESSION' : 'LIVE_COMPARISON', regressed, reasons, warnings, comparison }
}

export function formatGateReport(
  gate: GateResult,
  current: ResultsFile,
  baselineLabel: string,
): string {
  const lines = [
    `# Eval regression gate: ${gate.status}`,
    '',
    `Regression verified: ${gate.status === 'LIVE_COMPARISON' && gate.comparison ? 'yes' : 'no'}`,
    `Baseline: ${baselineLabel}`,
    '',
  ]
  for (const [agentId, data] of Object.entries(current.agents)) {
    const measured = data.runs.filter(isMeasuredScoreEligible).length
    const failed = errorCount(data)
    const missing = current.metadata?.commitsEvaluated === undefined
      ? 'unknown' : Math.max(0, current.metadata.commitsEvaluated - data.runs.length)
    lines.push(`- ${agentId}: ${data.runs.length} executed, ${measured} measured, ${failed} failed, ${data.runs.length - measured - failed} unscored, ${missing} missing; retries not attested.`)
  }
  lines.push('')
  if (gate.reasons.length > 0) {
    lines.push(gate.status === 'FAILED' ? '## Invalid or failed evidence' : '## Regressions', '', ...gate.reasons.map((r) => `- ${r}`), '')
  }
  if (gate.warnings.length > 0) {
    lines.push('## Warnings', '', ...gate.warnings.map((w) => `- ${w}`), '')
  }
  if (gate.comparison) lines.push(formatComparisonReport(gate.comparison), '')
  lines.push(
    '## Harness quality (current run, per model)',
    '',
    formatQualityMetricsTable(
      Object.fromEntries(
        Object.entries(current.agents).map(([id, a]) => [id, a.qualityMetrics]),
      ),
    ),
  )
  return lines.join('\n') + '\n'
}

/** Resolve a FINAL_RESULTS.json from a file path or a directory tree. */
export function resolveResultsPath(target: string): string | undefined {
  try {
    const stat = fs.statSync(target)
    if (stat.isFile()) return target
    if (!stat.isDirectory()) throw new Error(`Expected a results file or directory at ${target}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const matches = (
    fs.readdirSync(target, { recursive: true, encoding: 'utf8' }) as string[]
  )
    .filter((entry) => path.basename(entry) === 'FINAL_RESULTS.json')
    .map((entry) => path.join(target, entry))
    .sort()
  if (matches.length > 1) throw new Error(`Multiple FINAL_RESULTS.json files under ${target}`)
  return matches[0]
}

function readResults(filePath: string): ResultsFile {
  const contents = fs.readFileSync(filePath, 'utf8')
  let raw: unknown
  try {
    raw = JSON.parse(contents)
  } catch {
    throw new Error(`Invalid results JSON at ${filePath}`)
  }
  return parseResultsFile(raw)
}

export interface GateCliResult {
  exitCode: 0 | 1 | 2
  status: GateStatus
  report: string
}

function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  if (index < 0) return undefined
  const value = argv[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`)
  return value
}

export function parseGateArgs(argv: string[]): {
  current?: string
  baseline?: string
  report?: string
  band: NoiseBand
} {
  const get = (flag: string) => argValue(argv, flag)
  const num = (flag: string, fallback: number) => {
    const value = get(flag)
    if (value === undefined) return fallback
    const parsed = Number(value)
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error(`${flag} must be a non-negative number, got ${value}`)
    }
    return parsed
  }
  return {
    current: get('--current'),
    baseline: get('--baseline'),
    report: get('--report'),
    band: {
      scoreDrop: num('--score-band', DEFAULT_NOISE_BAND.scoreDrop),
      errorRunIncrease: num(
        '--error-band',
        DEFAULT_NOISE_BAND.errorRunIncrease,
      ),
      editCommitRateDrop: num(
        '--edit-commit-band',
        DEFAULT_NOISE_BAND.editCommitRateDrop,
      ),
      toolErrorRateIncrease: num(
        '--tool-error-band',
        DEFAULT_NOISE_BAND.toolErrorRateIncrease,
      ),
      staticPromptTokenGrowth: num(
        '--prompt-token-band',
        DEFAULT_NOISE_BAND.staticPromptTokenGrowth,
      ),
    },
  }
}

export function runRegressionGateCli(argv: string[]): GateCliResult {
  try {
    const args = parseGateArgs(argv)
    const currentPath = args.current && resolveResultsPath(args.current)
    if (!currentPath) throw new Error(`No current FINAL_RESULTS.json found at ${args.current ?? '(missing --current)'}`)
    const current = readResults(currentPath)
    const problems = liveRunProblems(current)
    if (problems.length) {
      const status = 'FAILED'
      return {
        exitCode: 1,
        status,
        report: formatGateReport({ status, regressed: true, reasons: problems, warnings: [] }, current, 'not compared'),
      }
    }
    const baselinePath = args.baseline && resolveResultsPath(args.baseline)
    if (!baselinePath) {
      const status = 'LIVE_NO_BASELINE'
      return {
        exitCode: 0,
        status,
        report: formatGateReport({ status, regressed: false, reasons: [], warnings: [] }, current, 'none found (this live run can seed a baseline)'),
      }
    }
    const baseline = readResults(baselinePath)
    const gate = evaluateRegressionGate(baseline, current, args.band)
    const label = `${baselinePath}${baseline.metadata?.timestamp ? ` (${baseline.metadata.timestamp})` : ''}`
    return {
      exitCode: gate.status === 'FAILED' ? 2 : gate.regressed ? 1 : 0,
      status: gate.status,
      report: formatGateReport(gate, current, label),
    }
  } catch (error) {
    return { exitCode: 2, status: 'FAILED', report: `# Eval regression gate: FAILED\n\nRegression verified: no\n\n${(error as Error).message}\n` }
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const result = runRegressionGateCli(argv)
  const reportIndex = argv.indexOf('--report')
  const reportPath = reportIndex >= 0 ? argv[reportIndex + 1] : undefined
  if (reportPath && !reportPath.startsWith('--')) {
    fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true })
    fs.writeFileSync(reportPath, result.report)
  }
  ;(result.exitCode === 0 ? console.log : console.error)(result.report)
  process.exit(result.exitCode)
}
