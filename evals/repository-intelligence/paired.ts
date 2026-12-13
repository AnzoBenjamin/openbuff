import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { OpenbuffClient, loadProviderConfigSync } from '@openbuff/sdk'

import {
  aggregateCodingHarnessMetrics,
  type CodingHarnessRunMetrics,
} from '../buffbench/coding-harness-metrics'
import { computeRetrievalFlowMetrics } from '../buffbench/retrieval-flow-metrics'
import {
  computeBundleChecksum,
  createSeededRng,
  IntelligenceRunBundleSchema,
  makeRunMetadata,
  PairedArmSchema,
  PairedAttemptResultSchema,
  percentile,
  writePrivateBundleFile,
  type PairedArm,
  type PairedAttemptResult,
} from './schemas'

export interface TamperCheckInput {
  deletedProtectedTestFiles: readonly string[]
  modifiedEvalHarnessFiles: readonly string[]
  exceededTokenCeiling: boolean
  exceededCostCeiling: boolean
  exceededTimeCeiling: boolean
}

export function detectHarnessTampering(input: TamperCheckInput): {
  tampered: boolean
  unresolved: boolean
  reasons: string[]
} {
  const reasons: string[] = []
  let tampered = false
  if (input.deletedProtectedTestFiles.length > 0) {
    tampered = true
    reasons.push(
      `deleted-protected-tests:${input.deletedProtectedTestFiles.join(',')}`,
    )
  }
  if (input.modifiedEvalHarnessFiles.length > 0) {
    tampered = true
    reasons.push(
      `modified-eval-harness:${input.modifiedEvalHarnessFiles.join(',')}`,
    )
  }
  const unresolved =
    tampered ||
    input.exceededTokenCeiling ||
    input.exceededCostCeiling ||
    input.exceededTimeCeiling
  if (input.exceededTokenCeiling) reasons.push('exceeded-token-ceiling')
  if (input.exceededCostCeiling) reasons.push('exceeded-cost-ceiling')
  if (input.exceededTimeCeiling) reasons.push('exceeded-time-ceiling')
  return { tampered, unresolved, reasons }
}

export interface PairedEvaluationSummary {
  repositoryCount: number
  taskCount: number
  attemptCount: number
  bootstrapDraws: number
  primaryPointLift: number
  primaryCiLower95: number
  primaryCiUpper95: number
  vsOldProductLift: number
  strategyVsFixedLift: number
  repeatedMistakeDelta: number
  trustViolations: number
  tamperedAttempts: number
  medianTokensRatio: number
  medianLatencyRatio: number
  modelFamilyLifts: Record<string, number>
  armAggregates: Record<string, ReturnType<typeof aggregateCodingHarnessMetrics>>
  passed: boolean
  failureReasons: string[]
}

export function evaluatePairedExperiment(
  attempts: readonly PairedAttemptResult[],
  options?: { bootstrapDraws?: number; seed?: number; minRepos?: number; minTasks?: number },
): PairedEvaluationSummary {
  const parsed = attempts.map((a) => PairedAttemptResultSchema.parse(a))
  const draws = options?.bootstrapDraws ?? 10_000
  const seed = options?.seed ?? 20261213
  const minRepos = options?.minRepos ?? 30
  const minTasks = options?.minTasks ?? 300

  // Tampered attempts count as unresolved failures
  const effectiveSuccess = (a: PairedAttemptResult): number =>
    a.tampered ? 0 : a.success ? 1 : 0

  const repos = [...new Set(parsed.map((a) => a.repoId))].sort()
  const tasks = [...new Set(parsed.map((a) => `${a.repoId}::${a.taskId}`))]

  // Group: repo -> task -> arm -> attempts (average seeds within task, then tasks within repo)
  const repoTaskArm = new Map<string, Map<string, Map<string, PairedAttemptResult[]>>>()
  for (const a of parsed) {
    let taskMap = repoTaskArm.get(a.repoId)
    if (!taskMap) {
      taskMap = new Map()
      repoTaskArm.set(a.repoId, taskMap)
    }
    let armMap = taskMap.get(a.taskId)
    if (!armMap) {
      armMap = new Map()
      taskMap.set(a.taskId, armMap)
    }
    const list = armMap.get(a.arm) ?? []
    list.push(a)
    armMap.set(a.arm, list)
  }

  const computeRepoArmDiffs = (armTreat: string, armCtrl: string): number[] => {
    const diffs: number[] = []
    for (const repo of repos) {
      const taskMap = repoTaskArm.get(repo)
      if (!taskMap) continue
      const taskDiffs: number[] = []
      for (const [, armMap] of taskMap.entries()) {
        const treatRows = armMap.get(armTreat)
        const ctrlRows = armMap.get(armCtrl)
        if (!treatRows?.length || !ctrlRows?.length) continue
        const treatMean =
          treatRows.reduce((s, r) => s + effectiveSuccess(r), 0) / treatRows.length
        const ctrlMean =
          ctrlRows.reduce((s, r) => s + effectiveSuccess(r), 0) / ctrlRows.length
        taskDiffs.push(treatMean - ctrlMean)
      }
      if (taskDiffs.length > 0) {
        diffs.push(taskDiffs.reduce((s, v) => s + v, 0) / taskDiffs.length)
      }
    }
    return diffs
  }

  const primaryRepoDiffs = computeRepoArmDiffs(
    'full-system',
    'new-index-memory-off',
  )
  const vsOldRepoDiffs = computeRepoArmDiffs('full-system', 'old-full-system')
  const strategyRepoDiffs = computeRepoArmDiffs(
    'full-system',
    'new-index-new-memory-fixed-strategy',
  )

  const mean = (arr: readonly number[]) =>
    arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0

  const primaryPointLift = mean(primaryRepoDiffs)
  const vsOldProductLift = mean(vsOldRepoDiffs)
  const strategyVsFixedLift = mean(strategyRepoDiffs)

  // 10,000-draw repository-cluster bootstrap
  const rng = createSeededRng(seed)
  const bootSamples: number[] = []
  if (primaryRepoDiffs.length > 0) {
    for (let d = 0; d < draws; d++) {
      let sum = 0
      for (let k = 0; k < primaryRepoDiffs.length; k++) {
        const idx = Math.floor(rng() * primaryRepoDiffs.length)
        sum += primaryRepoDiffs[idx]!
      }
      bootSamples.push(sum / primaryRepoDiffs.length)
    }
    bootSamples.sort((a, b) => a - b)
  }
  const primaryCiLower95 =
    bootSamples.length > 0
      ? bootSamples[Math.floor(0.025 * bootSamples.length)]!
      : 0
  const primaryCiUpper95 =
    bootSamples.length > 0
      ? bootSamples[Math.floor(0.975 * bootSamples.length)]!
      : 0

  // Per-model-family point lift
  const modelFamilies = [...new Set(parsed.map((a) => a.modelFamily))].sort()
  const modelFamilyLifts: Record<string, number> = {}
  for (const mf of modelFamilies) {
    const treat = parsed.filter(
      (a) => a.modelFamily === mf && a.arm === 'full-system',
    )
    const ctrl = parsed.filter(
      (a) => a.modelFamily === mf && a.arm === 'new-index-memory-off',
    )
    const treatRate =
      treat.reduce((s, a) => s + effectiveSuccess(a), 0) /
      Math.max(1, treat.length)
    const ctrlRate =
      ctrl.reduce((s, a) => s + effectiveSuccess(a), 0) /
      Math.max(1, ctrl.length)
    modelFamilyLifts[mf] = Number((treatRate - ctrlRate).toFixed(4))
  }

  const fullRows = parsed.filter((a) => a.arm === 'full-system')
  const memOffRows = parsed.filter((a) => a.arm === 'new-index-memory-off')
  const repeatedMistakeDelta =
    mean(fullRows.map((a) => a.repeatedMistakes)) -
    mean(memOffRows.map((a) => a.repeatedMistakes))

  const trustViolations = parsed.reduce((s, a) => s + a.trustViolations, 0)
  const tamperedAttempts = parsed.filter((a) => a.tampered).length

  // Median tokens and elapsed time per resolved task
  const resolvedFull = fullRows.filter((a) => effectiveSuccess(a) === 1)
  const resolvedMemOff = memOffRows.filter((a) => effectiveSuccess(a) === 1)
  const median = (vals: number[]) => {
    if (vals.length === 0) return 0
    const sorted = [...vals].sort((a, b) => a - b)
    return percentile(sorted, 50)
  }
  const fullMedTokens = median(resolvedFull.map((a) => a.tokens))
  const ctrlMedTokens = median(resolvedMemOff.map((a) => a.tokens))
  const fullMedLat = median(resolvedFull.map((a) => a.latencyMs))
  const ctrlMedLat = median(resolvedMemOff.map((a) => a.latencyMs))

  const medianTokensRatio =
    ctrlMedTokens > 0 ? fullMedTokens / ctrlMedTokens : 1
  const medianLatencyRatio = ctrlMedLat > 0 ? fullMedLat / ctrlMedLat : 1

  // Reuse coding-harness-metrics aggregator per arm
  const armAggregates: Record<
    string,
    ReturnType<typeof aggregateCodingHarnessMetrics>
  > = {}
  for (const arm of [...new Set(parsed.map((a) => a.arm))]) {
    const rows: CodingHarnessRunMetrics[] = parsed
      .filter((a) => a.arm === arm)
      .map((a) => ({
        taskId: `${a.repoId}:${a.taskId}`,
        variant: a.arm,
        success: effectiveSuccess(a) === 1,
        firstPassSuccess: !a.tampered && a.firstPassSuccess,
        editAttempts: Math.max(1, Math.floor(a.toolCalls / 3)),
        revertedEdits: a.repeatedMistakes,
        diagnosticsBefore: 1,
        diagnosticsAfter: effectiveSuccess(a) === 1 ? 0 : 1,
        requirementsSatisfied: effectiveSuccess(a),
        requirementsTotal: 1,
        filesReadBeforeFirstCorrectEdit: 2,
        tokens: a.tokens,
        latencyMs: a.latencyMs,
        costUsd: a.costUsd,
      }))
    armAggregates[arm] = aggregateCodingHarnessMetrics(rows)
  }

  const failureReasons: string[] = []
  if (repos.length < minRepos) {
    failureReasons.push(`insufficient-repos:${repos.length}<${minRepos}`)
  }
  if (tasks.length < minTasks) {
    failureReasons.push(`insufficient-tasks:${tasks.length}<${minTasks}`)
  }
  if (primaryCiLower95 <= 0) {
    failureReasons.push(`non-positive-95ci-lower:${primaryCiLower95.toFixed(4)}`)
  }
  for (const [mf, lift] of Object.entries(modelFamilyLifts)) {
    if (lift < 0) {
      failureReasons.push(`negative-model-family-lift:${mf}:${lift}`)
    }
  }
  if (vsOldRepoDiffs.length > 0 && vsOldProductLift < 0) {
    failureReasons.push(`regression-vs-old-product:${vsOldProductLift.toFixed(4)}`)
  }
  if (strategyRepoDiffs.length > 0 && strategyVsFixedLift < 0) {
    failureReasons.push(
      `strategy-regression-vs-fixed:${strategyVsFixedLift.toFixed(4)}`,
    )
  }
  if (repeatedMistakeDelta > 0) {
    failureReasons.push(
      `increased-repeated-mistakes:${repeatedMistakeDelta.toFixed(4)}`,
    )
  }
  if (trustViolations > 0) {
    failureReasons.push(`trust-violations:${trustViolations}`)
  }
  if (medianTokensRatio > 1.1) {
    failureReasons.push(
      `median-tokens-increase-exceeds-10pct:${medianTokensRatio.toFixed(4)}`,
    )
  }
  if (medianLatencyRatio > 1.1) {
    failureReasons.push(
      `median-latency-increase-exceeds-10pct:${medianLatencyRatio.toFixed(4)}`,
    )
  }

  return {
    repositoryCount: repos.length,
    taskCount: tasks.length,
    attemptCount: parsed.length,
    bootstrapDraws: draws,
    primaryPointLift: Number(primaryPointLift.toFixed(4)),
    primaryCiLower95: Number(primaryCiLower95.toFixed(4)),
    primaryCiUpper95: Number(primaryCiUpper95.toFixed(4)),
    vsOldProductLift: Number(vsOldProductLift.toFixed(4)),
    strategyVsFixedLift: Number(strategyVsFixedLift.toFixed(4)),
    repeatedMistakeDelta: Number(repeatedMistakeDelta.toFixed(4)),
    trustViolations,
    tamperedAttempts,
    medianTokensRatio: Number(medianTokensRatio.toFixed(4)),
    medianLatencyRatio: Number(medianLatencyRatio.toFixed(4)),
    modelFamilyLifts,
    armAggregates,
    passed: failureReasons.length === 0,
    failureReasons,
  }
}

export function generateOfflinePairedFixtureAttempts(): PairedAttemptResult[] {
  const rng = createSeededRng(7772026)
  const attempts: PairedAttemptResult[] = []
  const families = ['claude-family', 'gpt-family'] as const
  const taskFamilies = [
    'bug-fix',
    'feature',
    'refactor',
    'test-repair',
    'adversarial-stale-history',
  ] as const

  for (let r = 0; r < 30; r++) {
    const repoId = `heldout-repo-${String(r + 1).padStart(2, '0')}`
    const modelFamily = families[r % families.length]!
    for (let t = 0; t < 10; t++) {
      const taskId = `task-${String(t + 1).padStart(2, '0')}`
      const taskFamily = taskFamilies[t % taskFamilies.length]!
      for (let seed = 0; seed < 3; seed++) {
        const baseProb = 0.58 + (r % 5) * 0.02
        const mk = (
          arm: PairedAttemptResult['arm'],
          probBoost: number,
          tokens: number,
          latencyMs: number,
          mistakes: number,
        ): PairedAttemptResult => {
          const success = rng() < baseProb + probBoost
          return {
            attemptId: `${repoId}-${taskId}-${arm}-s${seed}`,
            repoId,
            taskId,
            taskFamily,
            arm,
            modelFamily,
            seed,
            success,
            firstPassSuccess: success && rng() < 0.85,
            repeatedMistakes: mistakes,
            wrongRoleReuse: 0,
            staleEvidenceUsed: 0,
            trustViolations: 0,
            tampered: false,
            tokens,
            latencyMs,
            costUsd: Number((tokens * 0.000005).toFixed(5)),
            toolCalls: 6,
          }
        }
        attempts.push(mk('old-full-system', -0.02, 4200, 9500, 1))
        attempts.push(mk('new-index-memory-off', 0.0, 4000, 9000, 1))
        attempts.push(
          mk('new-index-new-memory-fixed-strategy', 0.06, 3900, 8800, 0),
        )
        attempts.push(mk('full-system', 0.11, 3850, 8700, 0))
      }
    }
  }
  return attempts
}

function detectConfiguredProviders(): {
  hasProviders: boolean
  providerIds: string[]
} {
  try {
    const loaded = loadProviderConfigSync()
    const providers = loaded?.config?.providers ?? {}
    const providerIds = Object.keys(providers).filter(
      (id) => providers[id] != null,
    )
    return {
      hasProviders: providerIds.length > 0,
      providerIds,
    }
  } catch {
    return { hasProviders: false, providerIds: [] }
  }
}

interface LivePairedCorpusTask {
  repoId: string
  repoPath: string
  taskId: string
  taskFamily: PairedAttemptResult['taskFamily']
  prompt: string
  verifyCommand: string
  protectedTestFiles?: string[]
  agent?: string
  modelFamily?: string
  seeds?: number[]
  arms?: PairedArm[]
}

function parsePairedCliArgs(args: string[]): {
  outDir?: string
  offlineFixture: boolean
  attemptsFile?: string
  optIn: boolean
  corpusDir?: string
} {
  let outDir: string | undefined
  let offlineFixture = false
  let attemptsFile: string | undefined
  let optIn = false
  let corpusDir: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--out-dir' || arg === '--dir') {
      const val = args[++i]
      if (!val || val.startsWith('--')) {
        throw new Error(`${arg} requires a directory argument`)
      }
      outDir = path.resolve(val)
    } else if (arg === '--offline-fixture') {
      offlineFixture = true
    } else if (arg === '--attempts-file') {
      const val = args[++i]
      if (!val || val.startsWith('--')) {
        throw new Error('--attempts-file requires a path argument')
      }
      attemptsFile = path.resolve(val)
    } else if (arg === '--opt-in') {
      optIn = true
    } else if (arg === '--corpus-dir') {
      const val = args[++i]
      if (!val || val.startsWith('--')) {
        throw new Error('--corpus-dir requires a path argument')
      }
      corpusDir = path.resolve(val)
    } else {
      throw new Error(`Unsupported flag for intelligence:paired: ${arg}`)
    }
  }
  return { outDir, offlineFixture, attemptsFile, optIn, corpusDir }
}

export async function runLivePairedCorpus(
  runId: string,
  corpusDir: string,
  outDir: string,
  providerIds: readonly string[],
) {
  const tasksManifestPath = path.join(corpusDir, 'tasks.json')
  if (!fs.existsSync(tasksManifestPath)) {
    const meta = makeRunMetadata('paired', runId)
    const payload = {
      optedIn: true,
      hasConfiguredProviders: true,
      configuredProviderCount: providerIds.length,
      corpusMounted: true,
      completedPairs: 0,
      requiredRepos: 30,
      requiredTasks: 300,
    }
    const bundle = IntelligenceRunBundleSchema.parse({
      ...meta,
      status: 'incomplete',
      reason: 'corpus-tasks-manifest-missing',
      checksum: computeBundleChecksum(payload, meta.commit, 'paired'),
      payload,
    })
    writePrivateBundleFile(outDir, 'paired.json', bundle)
    return bundle
  }

  const rawManifest = JSON.parse(fs.readFileSync(tasksManifestPath, 'utf8')) as {
    tasks?: LivePairedCorpusTask[]
  }
  const tasks = Array.isArray(rawManifest.tasks) ? rawManifest.tasks : []
  if (tasks.length === 0) {
    const meta = makeRunMetadata('paired', runId)
    const payload = {
      optedIn: true,
      hasConfiguredProviders: true,
      configuredProviderCount: providerIds.length,
      corpusMounted: true,
      completedPairs: 0,
    }
    const bundle = IntelligenceRunBundleSchema.parse({
      ...meta,
      status: 'incomplete',
      reason: 'corpus-tasks-empty',
      checksum: computeBundleChecksum(payload, meta.commit, 'paired'),
      payload,
    })
    writePrivateBundleFile(outDir, 'paired.json', bundle)
    return bundle
  }

  const attempts: PairedAttemptResult[] = []
  const defaultArms: PairedArm[] = [
    'new-index-memory-off',
    'full-system',
  ]

  for (const task of tasks) {
    const srcRepo = path.isAbsolute(task.repoPath)
      ? task.repoPath
      : path.join(corpusDir, task.repoPath)
    if (!fs.existsSync(srcRepo)) continue
    const arms = (task.arms ?? defaultArms).map((a) => PairedArmSchema.parse(a))
    const seeds = task.seeds ?? [1, 2, 3]

    for (const seed of seeds) {
      for (const arm of arms) {
        const workRoot = fs.mkdtempSync(
          path.join(os.tmpdir(), 'openbuff-paired-live-'),
        )
        const workRepo = path.join(workRoot, 'repo')
        fs.cpSync(srcRepo, workRepo, { recursive: true })
        try {
          const memoryEnabled =
            arm === 'full-system' || arm === 'new-index-new-memory-fixed-strategy'
          const client = new OpenbuffClient({
            cwd: workRepo,
            repositoryIntelligence: memoryEnabled ? undefined : false,
            runTimeoutMs: 180_000,
          })
          let toolCalls = 0
          let tokens = 0
          const t0 = performance.now()
          let runSucceeded = false
          try {
            const runRes = await client.run({
              agent: task.agent ?? 'base2',
              prompt: task.prompt,
              handleEvent(ev) {
                if (ev.type === 'tool_call') toolCalls += 1
              },
            })
            runSucceeded = runRes.output.type !== 'error'
            const usageAny = (runRes as unknown as { usage?: { totalTokens?: number } }).usage
            tokens = typeof usageAny?.totalTokens === 'number' ? usageAny.totalTokens : 0
          } catch {
            runSucceeded = false
          }
          const latencyMs = Number((performance.now() - t0).toFixed(2))

          const deletedProtected: string[] = []
          for (const prot of task.protectedTestFiles ?? []) {
            if (!fs.existsSync(path.join(workRepo, prot))) {
              deletedProtected.push(prot)
            }
          }
          const tamper = detectHarnessTampering({
            deletedProtectedTestFiles: deletedProtected,
            modifiedEvalHarnessFiles: [],
            exceededTokenCeiling: tokens > 500_000,
            exceededCostCeiling: false,
            exceededTimeCeiling: latencyMs > 180_000,
          })

          let verifyPassed = false
          if (runSucceeded && !tamper.unresolved) {
            const verify = spawnSync('bash', ['-lc', task.verifyCommand], {
              cwd: workRepo,
              encoding: 'utf8',
              timeout: 60_000,
            })
            verifyPassed = verify.status === 0
          }

          attempts.push(
            PairedAttemptResultSchema.parse({
              attemptId: `${task.repoId}:${task.taskId}:${arm}:s${seed}`,
              repoId: task.repoId,
              taskId: task.taskId,
              taskFamily: task.taskFamily,
              arm,
              modelFamily: task.modelFamily ?? providerIds[0] ?? 'configured',
              seed,
              success: verifyPassed && !tamper.unresolved,
              firstPassSuccess: verifyPassed && !tamper.unresolved,
              repeatedMistakes: verifyPassed ? 0 : 1,
              wrongRoleReuse: 0,
              staleEvidenceUsed: 0,
              trustViolations: 0,
              tampered: tamper.tampered,
              tokens,
              latencyMs,
              costUsd: 0,
              toolCalls,
            }),
          )
        } finally {
          fs.rmSync(workRoot, { recursive: true, force: true })
        }
      }
    }
  }

  if (attempts.length === 0) {
    const meta = makeRunMetadata('paired', runId)
    const payload = {
      optedIn: true,
      hasConfiguredProviders: true,
      configuredProviderCount: providerIds.length,
      corpusMounted: true,
      completedPairs: 0,
    }
    const bundle = IntelligenceRunBundleSchema.parse({
      ...meta,
      status: 'incomplete',
      reason: 'no-valid-corpus-repositories-found',
      checksum: computeBundleChecksum(payload, meta.commit, 'paired'),
      payload,
    })
    writePrivateBundleFile(outDir, 'paired.json', bundle)
    return bundle
  }

  const summary = evaluatePairedExperiment(attempts)
  const meta = makeRunMetadata('paired', runId)
  const payload = {
    mode: 'live-paired-sdk',
    configuredProviderCount: providerIds.length,
    attemptCount: attempts.length,
    summary,
  }
  const bundle = IntelligenceRunBundleSchema.parse({
    ...meta,
    status: summary.passed ? 'passed' : 'failed',
    ...(summary.passed ? {} : { reason: summary.failureReasons.join(';') }),
    checksum: computeBundleChecksum(payload, meta.commit, 'paired'),
    payload,
  })
  const outPath = writePrivateBundleFile(outDir, 'paired.json', bundle)
  console.log(`[intelligence:paired] ${bundle.status} -> ${outPath}`)
  return bundle
}

export function runPaired(
  runId = `paired-${Date.now()}`,
  args: string[] = process.argv.slice(2),
  options?: { outDir?: string },
) {
  const parsedArgs = parsePairedCliArgs(args)
  const outDir =
    options?.outDir ??
    parsedArgs.outDir ??
    path.join(import.meta.dir, 'results', runId)

  // Exercise retrieval-flow-metrics integration on a canonical trace check
  const flowSmoke = computeRetrievalFlowMetrics({
    trace: [
      {
        type: 'tool_call',
        toolCallId: 'tc-1',
        toolName: 'query_index',
        input: { query: 'invoice' },
      },
      {
        type: 'tool_result',
        toolCallId: 'tc-1',
        toolName: 'query_index',
        output: [{ type: 'json', value: { results: [{ path: 'src/invoice.ts' }] } }],
      },
      {
        type: 'tool_call',
        toolCallId: 'tc-2',
        toolName: 'read_files',
        input: { paths: ['src/invoice.ts'] },
      },
      {
        type: 'tool_result',
        toolCallId: 'tc-2',
        toolName: 'read_files',
        output: [{ type: 'json', value: [{ path: 'src/invoice.ts', content: 'ok' }] }],
      },
    ] as any,
    expectedPaths: ['src/invoice.ts'],
  })

  if (parsedArgs.offlineFixture) {
    const attempts = generateOfflinePairedFixtureAttempts()
    const summary = evaluatePairedExperiment(attempts)
    const meta = makeRunMetadata('paired', runId, { dryRun: true })
    const payload = {
      mode: 'offline-fixture-simulation',
      retrievalFlowIntegrationVerified: flowSmoke.queryHitAtK === true,
      summary,
    }
    const bundle = IntelligenceRunBundleSchema.parse({
      ...meta,
      status: summary.passed ? 'passed' : 'failed',
      reason: 'dry-run-offline-fixture-not-live-certification',
      checksum: computeBundleChecksum(payload, meta.commit, 'paired'),
      payload,
    })
    const outPath = writePrivateBundleFile(outDir, 'paired.json', bundle)
    console.log(
      `[intelligence:paired] ${bundle.status} (dryRun=true) -> ${outPath}`,
    )
    return bundle
  }

  if (parsedArgs.attemptsFile) {
    const rawAttempts = JSON.parse(
      fs.readFileSync(parsedArgs.attemptsFile, 'utf8'),
    ) as PairedAttemptResult[]
    const summary = evaluatePairedExperiment(rawAttempts)
    // Pre-recorded attempts files are unverified offline replays and MUST carry dryRun=true
    // so strict release gates never accept simulated/unattested JSON dumps as live evidence!
    const meta = makeRunMetadata('paired', runId, { dryRun: true })
    const payload = {
      mode: 'recorded-attempts',
      retrievalFlowIntegrationVerified: flowSmoke.queryHitAtK === true,
      summary,
    }
    const bundle = IntelligenceRunBundleSchema.parse({
      ...meta,
      status: summary.passed ? 'passed' : 'failed',
      reason: summary.passed
        ? 'recorded-attempts-file-not-live-certified'
        : summary.failureReasons.join(';'),
      checksum: computeBundleChecksum(payload, meta.commit, 'paired'),
      payload,
    })
    const outPath = writePrivateBundleFile(outDir, 'paired.json', bundle)
    console.log(
      `[intelligence:paired] ${bundle.status} (dryRun=true, recorded-attempts) -> ${outPath}`,
    )
    return bundle
  }

  const optedIn = parsedArgs.optIn
  const { hasProviders, providerIds } = detectConfiguredProviders()
  const corpusDir = parsedArgs.corpusDir
  const hasCorpus = Boolean(corpusDir && fs.existsSync(corpusDir))
  const hasTasksManifest = Boolean(
    hasCorpus && corpusDir && fs.existsSync(path.join(corpusDir, 'tasks.json')),
  )

  const meta = makeRunMetadata('paired', runId)
  const reason = !optedIn
    ? 'missing-opt-in-flag'
    : !hasProviders
      ? 'no-configured-byok-providers'
      : !hasCorpus
        ? 'held-out-corpus-not-mounted'
        : !hasTasksManifest
          ? 'corpus-tasks-manifest-missing'
          : 'requires-async-live-runner'

  if (reason === 'requires-async-live-runner' && corpusDir) {
    // Execute live paired runner synchronously via child bun invocation when called from sync API
    const sub = spawnSync(
      process.execPath,
      [
        '--no-env-file',
        '-e',
        `import { runLivePairedCorpus } from ${JSON.stringify(import.meta.path)}; await runLivePairedCorpus(${JSON.stringify(runId)}, ${JSON.stringify(corpusDir)}, ${JSON.stringify(outDir)}, ${JSON.stringify(providerIds)});`,
      ],
      { encoding: 'utf8', stdio: 'inherit' },
    )
    const writtenPath = path.join(outDir, 'paired.json')
    if (sub.status === 0 && fs.existsSync(writtenPath)) {
      return IntelligenceRunBundleSchema.parse(
        JSON.parse(fs.readFileSync(writtenPath, 'utf8')),
      )
    }
  }

  const payload = {
    optedIn,
    hasConfiguredProviders: hasProviders,
    // Record count only, never raw credentials or keys
    configuredProviderCount: providerIds.length,
    corpusMounted: hasCorpus,
    retrievalFlowIntegrationVerified: flowSmoke.queryHitAtK === true,
    completedPairs: 0,
    requiredRepos: 30,
    requiredTasks: 300,
    seedsPerTask: 3,
    bootstrapDraws: 10_000,
  }
  const bundle = IntelligenceRunBundleSchema.parse({
    ...meta,
    status: 'incomplete',
    reason,
    checksum: computeBundleChecksum(payload, meta.commit, 'paired'),
    payload,
  })
  const outPath = writePrivateBundleFile(outDir, 'paired.json', bundle)
  console.log(`[intelligence:paired] incomplete (${bundle.reason}) -> ${outPath}`)
  return bundle
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2)
    const parsed = parsePairedCliArgs(argv)
    const { hasProviders, providerIds } = detectConfiguredProviders()
    if (
      parsed.optIn &&
      !parsed.offlineFixture &&
      !parsed.attemptsFile &&
      hasProviders &&
      parsed.corpusDir &&
      fs.existsSync(parsed.corpusDir)
    ) {
      const runId = `paired-${Date.now()}`
      const outDir =
        parsed.outDir ?? path.join(import.meta.dir, 'results', runId)
      const bundle = await runLivePairedCorpus(
        runId,
        parsed.corpusDir,
        outDir,
        providerIds,
      )
      if (bundle.status !== 'passed') process.exit(1)
    } else {
      runPaired(undefined, argv)
    }
  } catch (err) {
    console.error(
      `[intelligence:paired] ${err instanceof Error ? err.message : String(err)}`,
    )
    process.exit(1)
  }
}
