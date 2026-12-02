/**
 * Plan-mode parallel-sharding eval — live runner.
 *
 * Runs `base2-plan` in local/BYOK mode and captures its `PrintModeEvent` trace.
 * PLAN is a no-write audit lane: it cannot pass durable coverage, and audit
 * artifact writes fail this check. Spawn activity and text are diagnostic.
 * Durable coverage scoring is exercised separately by deterministic fixtures.
 *
 * Usage:
 *   bun run buffbench/run-plan-sharding-eval.ts [prompt]
 *
 * Artifacts are written to PLAN_SHARDING_OUTPUT_DIR, or
 * debug/plan-sharding-eval by default.
 */

import { mkdirSync, writeFileSync, readdirSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { OpenbuffClient, loadLocalAgents } from '@openbuff/sdk'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'

import { logger } from '../logger'
import {
  buildCoverageMatrix,
  buildPlannerOutputCoverage,
  computePlanShardingSignals,
  evaluateShardingVerdict,
  evaluateSubsystemEnumeration,
} from './plan-sharding-signals'

const __dirname = dirname(fileURLToPath(import.meta.url))

const DEFAULT_PROMPT =
  'Audit the whole codebase for feature improvements across agents, sdk, cli, common, evals, docs, and packages. Survey the major subsystems and surface concrete opportunities.'

async function main() {
  const cwd = resolve('.')
  const prompt = process.argv[2] ?? DEFAULT_PROMPT

  const outputDir = resolve(
    process.env.PLAN_SHARDING_OUTPUT_DIR ??
      join(cwd, 'debug/plan-sharding-eval'),
  )
  mkdirSync(outputDir, { recursive: true })

  console.log('=== Plan-mode parallel-sharding eval ===')
  console.log(`CWD: ${cwd}`)
  console.log(`Prompt: "${prompt}"`)
  console.log(`Output dir: ${outputDir}`)

  // BYOK/local mode — uses openbuff.json for provider routing.
  const client = new OpenbuffClient({ logger, cwd })

  // Load local agent definitions so `base2-plan` resolves to the working tree.
  const agentsPath = resolve(__dirname, '../../agents')
  const loadedAgents = await loadLocalAgents({ agentsPath })
  const localAgentDefinitions = Object.values(loadedAgents)
  console.log(`Loaded ${localAgentDefinitions.length} agent definitions`)

  const events: PrintModeEvent[] = []
  const startTime = Date.now()
  let cost = 0
  let runError: string | undefined

  try {
    // Allow bounded read-only exploration. This runner never awards durable
    // coverage to a PLAN invocation, irrespective of model text or headcount.
    const maxAgentSteps = 60
    const result = await client.run({
      agent: 'base2-plan',
      prompt,
      agentDefinitions: localAgentDefinitions,
      cwd,
      maxAgentSteps,
      handleEvent: (event) => {
        events.push(event as PrintModeEvent)
        if (event.type === 'error') {
          console.error('[plan-sharding] Error event:', event.message)
        }
      },
    })

    if (result.output.type === 'error') {
      runError = String(result.output.message)
    }
    cost = (result.sessionState?.mainAgentState?.creditsUsed ?? 0) / 100
  } catch (e) {
    runError = e instanceof Error ? e.message : String(e)
    console.error('[plan-sharding] Exception:', runError)
  }

  const durationMs = Date.now() - startTime

  const signals = computePlanShardingSignals({ events, prompt, lane: 'plan' })
  const { breadth } = signals
  const plannerOutputCoverage = buildPlannerOutputCoverage({ breadth, events })
  const coverageMatrix = buildCoverageMatrix({ breadth, signals })
  const topLevelDirs = readdirSync(cwd, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort()
  const subsystemEnumeration = evaluateSubsystemEnumeration({
    breadth,
    signals,
    topLevelDirs,
  })
  const evaluation = evaluateShardingVerdict(signals, topLevelDirs)

  console.log('\n========== PLAN-SHARDING EVAL RESULTS ==========')
  console.log(
    `Verdict: ${evaluation.verdict.toUpperCase()} (${evaluation.coverageEvidence})`,
  )
  console.log(`Prompt kind: ${signals.promptKind}`)
  console.log(
    `spawn_agents calls: ${signals.spawnAgentsCallCount} | total agents: ${signals.totalRequestedAgents} | max batch: ${signals.maxBatchSize}`,
  )
  console.log(
    `subagent starts: ${signals.subagentStarts.length} | peak concurrency: ${signals.peakConcurrency} | sharded parallely: ${signals.shardedParallely}`,
  )
  console.log(
    `top-level direct tools: ${signals.topLevelDirectToolCount} | single-codesearch-only: ${signals.singleCodesearchOnly}`,
  )
  console.log(
    `distinct agent types: ${signals.distinctAgentTypes.join(', ') || '(none)'}`,
  )
  console.log(
    `credits: ${cost.toFixed(1)} | duration: ${(durationMs / 1000).toFixed(1)}s | events: ${events.length}`,
  )
  console.log('\nReasons:')
  for (const reason of evaluation.reasons) {
    console.log(`  - ${reason}`)
  }

  if (coverageMatrix.entries.length > 0) {
    console.log('\nCoverage matrix:')
    for (const entry of coverageMatrix.entries) {
      console.log(
        `  - ${entry.subsystemId}/${entry.domain}: ${entry.disposition}` +
          (entry.reason ? ` (${entry.reason})` : ''),
      )
    }
  }

  // Prose mentions are strictly diagnostic.
  if (plannerOutputCoverage.entries.length > 0) {
    console.log('\nPlanner-output mentions (heuristic):')
    for (const entry of plannerOutputCoverage.entries) {
      console.log(
        '  - ' +
          entry.domain +
          ': ' +
          (entry.covered ? 'mentioned' : 'missing'),
      )
    }
    if (!plannerOutputCoverage.allCovered) {
      console.log(
        '  Missing domains: ' +
          plannerOutputCoverage.uncoveredDomains.join(', '),
      )
    }
  }

  // M10.4 subsystem-enumeration summary.
  console.log(
    'Subsystem enumeration: ' +
      subsystemEnumeration.auditedDirs.length +
      '/' +
      subsystemEnumeration.topLevelDirs.length +
      ' top-level dirs audited; unenumerated: ' +
      (subsystemEnumeration.unenumeratedDirs.join(', ') || '(none)'),
  )
  if (runError) {
    console.log(`\nRun error: ${runError}`)
  }

  // Write artifacts
  const tracePath = join(outputDir, `trace-${Date.now()}.json`)
  writeFileSync(tracePath, JSON.stringify(events, null, 2))

  const summaryPath = join(outputDir, `summary-${Date.now()}.json`)
  const summary = {
    suite: 'plan-sharding-eval',
    prompt,
    promptKind: signals.promptKind,
    verdict: evaluation.verdict,
    coverageEvidence: evaluation.coverageEvidence,
    reasons: evaluation.reasons,
    signals: {
      spawnAgentsCallCount: signals.spawnAgentsCallCount,
      totalRequestedAgents: signals.totalRequestedAgents,
      maxBatchSize: signals.maxBatchSize,
      distinctAgentTypes: signals.distinctAgentTypes,
      subagentStartCount: signals.subagentStarts.length,
      peakConcurrency: signals.peakConcurrency,
      shardedParallely: signals.shardedParallely,
      singleCodesearchOnly: signals.singleCodesearchOnly,
      topLevelDirectToolCount: signals.topLevelDirectToolCount,
      filePickerCount: signals.filePickerCount,
      auditShardCount: signals.auditShardCount,
    },
    coverageMatrix,
    plannerOutputCoverage,
    subsystemEnumeration,
    cost,
    durationMs,
    eventCount: events.length,
    runError,
  }
  writeFileSync(summaryPath, JSON.stringify(summary, null, 2))

  console.log(`\nTrace:   ${tracePath}`)
  console.log(`Summary: ${summaryPath}`)

  // Exit non-zero on fail so CI / shells can detect a regression.
  if (evaluation.verdict === 'fail' || runError) {
    process.exitCode = 1
  }
}

await main()
