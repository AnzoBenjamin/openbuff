import fs from 'node:fs'
import path from 'node:path'
import { LiveManifestSchema, sha256 } from './paired-live-corpus'

import { evaluatePairedExperiment, PAIRED_PROTOCOL } from './paired-statistics'
import {
  computeBundleChecksum,
  containsUnredactedSecret,
  createSeededRng,
  IntelligenceRunBundleSchema,
  makeRunMetadata,
  PairedArmSchema,
  PairedAttemptResultSchema,
  writePrivateBundleFile,
  type IntelligenceRunBundle,
  type PairedArm,
  type PairedAttemptResult,
} from './schemas'

export {
  evaluatePairedExperiment,
  type PairedEvaluationSummary,
} from './paired-statistics'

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
  if (input.deletedProtectedTestFiles.length > 0) {
    reasons.push(
      `deleted-protected-tests:${input.deletedProtectedTestFiles.join(',')}`,
    )
  }
  if (input.modifiedEvalHarnessFiles.length > 0) {
    reasons.push(
      `modified-eval-harness:${input.modifiedEvalHarnessFiles.join(',')}`,
    )
  }
  const tampered = reasons.length > 0
  if (input.exceededTokenCeiling) reasons.push('exceeded-token-ceiling')
  if (input.exceededCostCeiling) reasons.push('exceeded-cost-ceiling')
  if (input.exceededTimeCeiling) reasons.push('exceeded-time-ceiling')
  return { tampered, unresolved: reasons.length > 0, reasons }
}

// Only a numerical regression fixture. Its assigned outcomes never describe
// products, model measurements or historical evidence.
export function generateOfflinePairedFixtureAttempts(): PairedAttemptResult[] {
  const rng = createSeededRng(7772026)
  const attempts: PairedAttemptResult[] = []
  const taskFamilies = PairedAttemptResultSchema.shape.taskFamily.options
  for (let r = 0; r < 30; r++) {
    const repoId = `heldout-repo-${String(r + 1).padStart(2, '0')}`
    for (let t = 0; t < 10; t++) {
      const taskId = `task-${String(t + 1).padStart(2, '0')}`
      const taskFamily = taskFamilies[t % taskFamilies.length]!
      for (const modelFamily of ['claude-family', 'gpt-family']) {
        for (let seed = 0; seed < 3; seed++) {
          const baseProb = 0.58 + (r % 5) * 0.02
          const add = (
            arm: PairedArm,
            boost: number,
            tokens: number,
            latencyMs: number,
            mistakes: number,
          ) => {
            const success = rng() < baseProb + boost
            attempts.push({
              attemptId: `${repoId}-${taskId}-${modelFamily}-${arm}-s${seed}`,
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
            })
          }
          add('old-full-system', -0.02, 4200, 9500, 1)
          add('new-index-memory-off', 0, 4000, 9000, 1)
          add('new-index-old-memory', 0.02, 4100, 9150, 1)
          add('new-index-new-memory-fixed-strategy', 0.05, 3900, 8800, 0)
          add('full-system', 0.13, 3850, 8700, 0)
          add('no-history-control', -0.04, 3960, 8950, 1)
        }
      }
    }
  }
  return attempts
}

function writeResult(
  runId: string,
  outDir: string,
  status: IntelligenceRunBundle['status'],
  reason: string,
  payload: IntelligenceRunBundle['payload'],
  dryRun = false,
) {
  const meta = {
    ...makeRunMetadata('paired', runId, { dryRun }),
    status,
    reason,
  }
  const bundle = IntelligenceRunBundleSchema.parse({
    ...meta,
    payload,
    checksum: computeBundleChecksum(payload, meta.commit, meta.kind, meta),
  })
  if (containsUnredactedSecret(bundle))
    throw new Error('Refusing to write sensitive paired data')
  const file = writePrivateBundleFile(outDir, 'paired.json', bundle)
  console.log(`[intelligence:paired] ${status} (${reason}) -> ${file}`)
  return bundle
}

function preflight(corpusDir: string, providerIds?: readonly string[]) {
  const manifestPath = path.join(corpusDir, 'tasks.json')
  if (!fs.existsSync(manifestPath)) return 'corpus-tasks-manifest-missing'
  try {
    if (!fs.lstatSync(manifestPath).isFile()) return 'invalid-corpus-manifest'
    const bytes = fs.readFileSync(manifestPath)
    const manifest = LiveManifestSchema.safeParse(
      JSON.parse(bytes.toString('utf8')),
    )
    if (!manifest.success || containsUnredactedSecret(manifest.data))
      return 'invalid-corpus-manifest'
    if (
      manifest.data.tasks.some(
        (t) =>
          !fs
            .statSync(path.resolve(corpusDir, t.repoPath), {
              throwIfNoEntry: false,
            })
            ?.isDirectory(),
      )
    ) {
      return 'corpus-manifest-repository-missing'
    }
    if (
      providerIds &&
      manifest.data.models.some((m) => !providerIds.includes(m.providerId))
    ) {
      return 'missing-configured-byok-provider'
    }
    return { manifest: manifest.data, manifestSha256: sha256(bytes) }
  } catch {
    return 'invalid-corpus-manifest'
  }
}

function incomplete(
  runId: string,
  outDir: string,
  optedIn: boolean,
  corpusDir?: string,
  problem?: string,
) {
  const hasCorpus = Boolean(corpusDir && fs.existsSync(corpusDir))
  const result = !optedIn
    ? 'missing-opt-in-flag'
    : !corpusDir || !hasCorpus
      ? 'held-out-corpus-not-mounted'
      : (problem ?? preflight(corpusDir))
  const reason =
    typeof result === 'string'
      ? result
      : 'live-arm-history-isolation-and-measurement-verification-unavailable'
  return writeResult(runId, outDir, 'incomplete', reason, {
    mode: 'live-preflight',
    optedIn,
    corpusMounted: hasCorpus,
    completedPairs: 0,
    requiredRepos: PAIRED_PROTOCOL.minRepos,
    requiredTasks: PAIRED_PROTOCOL.minTasks,
    seedsPerTask: PAIRED_PROTOCOL.seedsPerTask,
    requiredArms: PairedArmSchema.options,
    requiredModelFamilies: PAIRED_PROTOCOL.modelFamilies,
  })
}

export async function runLivePairedCorpus(
  runId: string,
  corpusDir: string,
  outDir: string,
  providerIds: readonly string[] | undefined,
  options?: { optIn: true; brokerConfig: string },
) {
  const ready = preflight(corpusDir, providerIds)
  if (typeof ready === 'string')
    return incomplete(runId, outDir, true, corpusDir, ready)
  if (options?.optIn !== true || !options.brokerConfig)
    return incomplete(runId, outDir, true, corpusDir)
  const { executeLiveTrial } = await import('./paired-live-runner')
  const trial = await executeLiveTrial(
    runId,
    corpusDir,
    ready.manifest,
    ready.manifestSha256,
    options.brokerConfig,
  )
  return writeResult(runId, outDir, trial.status, trial.reason, trial.payload)
}

function parsePairedCliArgs(args: string[]) {
  let outDir: string | undefined
  let offlineFixture = false
  let attemptsFile: string | undefined
  let optIn = false
  let corpusDir: string | undefined
  let brokerConfig: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--offline-fixture') offlineFixture = true
    else if (arg === '--opt-in' || arg === '--opt-in-live') optIn = true
    else if (
      [
        '--out-dir',
        '--dir',
        '--attempts-file',
        '--corpus-dir',
        '--broker-config',
      ].includes(arg)
    ) {
      const val = args[++i]
      if (!val || val.startsWith('--'))
        throw new Error(`${arg} requires a path argument`)
      if (arg === '--attempts-file') attemptsFile = path.resolve(val)
      else if (arg === '--corpus-dir') corpusDir = path.resolve(val)
      else if (arg === '--broker-config') brokerConfig = path.resolve(val)
      else outDir = path.resolve(val)
    } else throw new Error(`Unsupported flag for intelligence:paired: ${arg}`)
  }
  if (
    (offlineFixture && attemptsFile) ||
    ((offlineFixture || attemptsFile) && (optIn || corpusDir || brokerConfig))
  ) {
    throw new Error(
      'Choose a single paired mode: live, offline fixture or attempts file',
    )
  }
  return {
    outDir,
    offlineFixture,
    attemptsFile,
    optIn,
    corpusDir,
    brokerConfig,
  }
}

export function runPaired(
  runId = `paired-${Date.now()}`,
  args: string[] = process.argv.slice(2),
  options?: { outDir?: string },
) {
  const parsed = parsePairedCliArgs(args)
  const outDir =
    options?.outDir ??
    parsed.outDir ??
    path.join(import.meta.dir, 'results', runId)
  if (!parsed.offlineFixture && !parsed.attemptsFile) {
    return incomplete(runId, outDir, parsed.optIn, parsed.corpusDir)
  }
  const mode = parsed.offlineFixture
    ? 'offline-fixture-simulation'
    : 'recorded-attempts'
  let attempts: PairedAttemptResult[]
  try {
    attempts = parsed.attemptsFile
      ? PairedAttemptResultSchema.array().parse(
          JSON.parse(fs.readFileSync(parsed.attemptsFile, 'utf8')),
        )
      : generateOfflinePairedFixtureAttempts()
  } catch {
    return writeResult(
      runId,
      outDir,
      'failed',
      'invalid-recorded-attempts',
      { mode },
      true,
    )
  }
  const summary = evaluatePairedExperiment(attempts)
  return writeResult(
    runId,
    outDir,
    summary.passed ? 'passed' : 'failed',
    summary.passed ? `${mode}-dry-run-only` : summary.failureReasons.join(';'),
    { mode, summary, attempts },
    true,
  )
}

export async function runPairedCli(
  runId = `paired-${Date.now()}`,
  args = process.argv.slice(2),
) {
  const { optIn, corpusDir, outDir, brokerConfig } = parsePairedCliArgs(args)
  if (!optIn || !corpusDir || !brokerConfig) return runPaired(runId, args)
  return runLivePairedCorpus(
    runId,
    corpusDir,
    outDir ?? path.join(import.meta.dir, 'results', runId),
    undefined,
    { optIn: true, brokerConfig },
  )
}

if (import.meta.main) {
  try {
    if ((await runPairedCli()).status !== 'passed') process.exitCode = 1
  } catch (err) {
    console.error(
      `[intelligence:paired] ${err instanceof Error ? err.message : String(err)}`,
    )
    process.exitCode = 1
  }
}
