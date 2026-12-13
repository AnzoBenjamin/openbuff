import fs from 'node:fs'
import path from 'node:path'

import {
  BenchmarkCorpusMetricsSchema,
  computeBundleChecksum,
  containsUnredactedSecret,
  ContractCaseResultSchema,
  IntelligenceRunBundleSchema,
  writePrivateBundleFile,
  type IntelligenceRunBundle,
} from './schemas'

const ALL_REQUIRED_KINDS: ReadonlyArray<IntelligenceRunBundle['kind']> = [
  'contracts',
  'bench',
  'train',
  'paired',
]

export interface GateValidationOptions {
  requiredKinds?: ReadonlyArray<IntelligenceRunBundle['kind']>
  allowDryRun?: boolean
  expectedCommit?: string
}

export interface GateScorecard {
  schemaVersion: 1
  passed: boolean
  checkedBundles: number
  requiredKinds: ReadonlyArray<IntelligenceRunBundle['kind']>
  presentKinds: Array<IntelligenceRunBundle['kind']>
  commit: string | null
  dirtyTreeDigest?: string | null
  errors: string[]
  bundleSummaries: Array<{
    kind: IntelligenceRunBundle['kind']
    runId: string
    status: IntelligenceRunBundle['status']
    commit: string
    dirtyTreeDigest?: string
    platform: string
    arch: string
    reason?: string
  }>
  evaluatedAt: string
}

function commitsMatch(a: string, b: string): boolean {
  const na = a.trim().toLowerCase()
  const nb = b.trim().toLowerCase()
  if (!na || !nb || na === 'unknown' || nb === 'unknown') {
    return na === nb
  }
  if (na === nb) return true
  if (na.length >= 7 && nb.length >= 7) {
    return na.startsWith(nb) || nb.startsWith(na)
  }
  return false
}

function validateKindPayloadThresholds(
  bundle: IntelligenceRunBundle,
  errors: string[],
  options?: GateValidationOptions,
): void {
  if (bundle.kind === 'contracts') {
    const rawCases = bundle.payload.cases
    if (!Array.isArray(rawCases) || rawCases.length === 0) {
      errors.push(`contracts bundle (${bundle.runId}) has no contract cases`)
      return
    }
    for (const rawCase of rawCases) {
      const c = ContractCaseResultSchema.parse(rawCase)
      if (!c.passed) {
        errors.push(
          `contracts case failed: ${c.caseId} [${c.backend}]${c.error ? ` (${c.error})` : ''}`,
        )
      }
    }
  } else if (bundle.kind === 'bench') {
    const rawCorpora = bundle.payload.corpora
    if (!Array.isArray(rawCorpora) || rawCorpora.length === 0) {
      errors.push(`bench bundle (${bundle.runId}) has no corpora`)
      return
    }
    for (const rawCorpus of rawCorpora) {
      const c = BenchmarkCorpusMetricsSchema.parse(rawCorpus)
      if (!c.truncated) {
        if (c.recallAt10 < 0.9) {
          errors.push(
            `bench corpus ${c.corpusId} Recall@10 ${c.recallAt10} < 0.90`,
          )
        }
        if (
          bundle.platform !== 'win32' &&
          (c.corpusId === 'openbuff-self-repo' ||
            c.corpusId === 'openbuff-heldout-54') &&
          (!options?.allowDryRun || bundle.payload.nativeBinaryTested === true)
        ) {
          if (
            typeof c.candidateRecallAt10 !== 'number' ||
            c.candidateRecallAt10 < 0.9
          ) {
            errors.push(
              `bench corpus ${c.corpusId} missing or below-threshold candidateRecallAt10 (${c.candidateRecallAt10 ?? 'missing'} < 0.90)`,
            )
          }
        }
        if (c.filterViolations > 0) {
          errors.push(
            `bench corpus ${c.corpusId} had ${c.filterViolations} filter violations`,
          )
        }
        if (c.hnswRecallAt10 !== undefined && c.hnswRecallAt10 < 0.95) {
          errors.push(
            `bench corpus ${c.corpusId} HNSW Recall@10 ${c.hnswRecallAt10} < 0.95`,
          )
        }
        if (
          c.idleUnnecessaryWork !== undefined &&
          c.idleUnnecessaryWork > 0
        ) {
          errors.push(
            `bench corpus ${c.corpusId} recorded unnecessary idle work (${c.idleUnnecessaryWork})`,
          )
        }
      }
    }
  } else if (bundle.kind === 'train') {
    if (bundle.payload.devSplitDisjoint !== true) {
      errors.push(`train bundle (${bundle.runId}) failed disjoint dev split check`)
    }
    if (bundle.payload.leakageChecksPassed !== true) {
      errors.push(`train bundle (${bundle.runId}) failed leakage checks`)
    }
    if (bundle.payload.normalized !== true) {
      errors.push(`train bundle (${bundle.runId}) weights are not normalized`)
    }
    if (bundle.payload.rollbackToFixedWeightsVerified !== true) {
      errors.push(`train bundle (${bundle.runId}) failed rollback verification`)
    }
  } else if (bundle.kind === 'paired') {
    if (
      !options?.allowDryRun &&
      (bundle.payload.mode === 'recorded-attempts' ||
        bundle.payload.mode === 'offline-fixture-simulation')
    ) {
      errors.push(
        `paired bundle (${bundle.runId}) uses non-live mode (${String(bundle.payload.mode)}) and cannot certify release`,
      )
    }
    const summary = bundle.payload.summary as
      | {
          passed?: boolean
          primaryCiLower95?: number
          trustViolations?: number
          failureReasons?: string[]
        }
      | undefined
    if (!summary || summary.passed !== true) {
      errors.push(
        `paired bundle (${bundle.runId}) did not pass statistical certification${summary?.failureReasons?.length ? `: ${summary.failureReasons.join(', ')}` : ''}`,
      )
    }
  }
}

export function validateBundles(
  bundlePaths: string[],
  options?: GateValidationOptions,
): {
  passed: boolean
  errors: string[]
  bundles: IntelligenceRunBundle[]
  scorecard: GateScorecard
} {
  const requiredKinds = options?.requiredKinds ?? ALL_REQUIRED_KINDS
  const errors: string[] = []
  const bundles: IntelligenceRunBundle[] = []

  if (bundlePaths.length === 0) {
    errors.push('No result bundles supplied to intelligence:gate.')
  }

  for (const filePath of bundlePaths) {
    if (!fs.existsSync(filePath)) {
      errors.push(`Missing bundle file: ${filePath}`)
      continue
    }
    try {
      const rawText = fs.readFileSync(filePath, 'utf8')
      if (containsUnredactedSecret(rawText)) {
        errors.push(`Unredacted secret detected in bundle: ${filePath}`)
      }
      const raw = JSON.parse(rawText)
      const parsed = IntelligenceRunBundleSchema.parse(raw)
      const expectedChecksum = computeBundleChecksum(
        parsed.payload,
        parsed.commit,
        parsed.kind,
      )
      if (parsed.checksum !== expectedChecksum) {
        errors.push(`Checksum mismatch in ${filePath}`)
      }
      if (parsed.clockSource === 'synthetic') {
        errors.push(
          `Bundle ${parsed.kind} (${parsed.runId}) uses synthetic timing and is rejected as release evidence`,
        )
      }
      if (parsed.dryRun === true && !options?.allowDryRun) {
        errors.push(
          `Bundle ${parsed.kind} (${parsed.runId}) is marked dryRun=true and cannot certify release`,
        )
      }
      if (parsed.status !== 'passed') {
        errors.push(
          `Bundle ${parsed.kind} (${parsed.runId}) is ${parsed.status}${parsed.reason ? `: ${parsed.reason}` : ''}`,
        )
      } else {
        validateKindPayloadThresholds(parsed, errors, options)
      }
      bundles.push(parsed)
    } catch (err) {
      errors.push(
        `Invalid bundle ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  const presentKinds = [...new Set(bundles.map((b) => b.kind))]
  for (const reqKind of requiredKinds) {
    if (!presentKinds.includes(reqKind)) {
      errors.push(`Missing required bundle kind: ${reqKind}`)
    }
  }

  let commitMismatch = false
  if (bundles.length > 1) {
    const anchor = bundles[0]!.commit
    if (bundles.some((b) => !commitsMatch(b.commit, anchor))) {
      commitMismatch = true
      const distinct = [...new Set(bundles.map((b) => b.commit))]
      errors.push(`Revision mismatch across bundles: ${distinct.join(', ')}`)
    }
  }

  if (options?.expectedCommit) {
    for (const b of bundles) {
      if (!commitsMatch(b.commit, options.expectedCommit)) {
        commitMismatch = true
        errors.push(
          `Expected commit ${options.expectedCommit}, got ${b.commit} in ${b.kind} (${b.runId})`,
        )
      }
    }
  }

  let dirtyTreeMismatch = false
  if (bundles.length > 1) {
    const dirtyDigests = new Set(
      bundles.map((b) => b.dirtyTreeDigest ?? 'missing'),
    )
    if (dirtyDigests.size > 1) {
      dirtyTreeMismatch = true
      errors.push(
        `Dirty tree digest mismatch across bundles: ${[...dirtyDigests].join(', ')}`,
      )
    }
  }

  const canonicalCommit =
    bundles.length > 0 && !commitMismatch
      ? bundles.reduce(
          (longest, b) =>
            b.commit.length > longest.length ? b.commit : longest,
          bundles[0]!.commit,
        )
      : null

  const canonicalDirtyDigest =
    bundles.length > 0 && !dirtyTreeMismatch
      ? (bundles[0]!.dirtyTreeDigest ?? null)
      : null

  const scorecard: GateScorecard = {
    schemaVersion: 1,
    passed: errors.length === 0 && bundles.length > 0,
    checkedBundles: bundles.length,
    requiredKinds,
    presentKinds,
    commit: canonicalCommit,
    dirtyTreeDigest: canonicalDirtyDigest,
    errors,
    bundleSummaries: bundles.map((b) => ({
      kind: b.kind,
      runId: b.runId,
      status: b.status,
      commit: b.commit,
      ...(b.dirtyTreeDigest ? { dirtyTreeDigest: b.dirtyTreeDigest } : {}),
      platform: b.platform,
      arch: b.arch,
      ...(b.reason ? { reason: b.reason } : {}),
    })),
    evaluatedAt: new Date().toISOString(),
  }

  return { passed: scorecard.passed, errors, bundles, scorecard }
}

export function renderMarkdownScorecard(scorecard: GateScorecard): string {
  const lines: string[] = [
    `# Repository Intelligence Gate Scorecard`,
    ``,
    `- **Verdict:** ${scorecard.passed ? 'PASSED' : 'REJECTED'}`,
    `- **Commit:** \`${scorecard.commit ?? 'mismatch/none'}\``,
    `- **Dirty Tree Digest:** \`${scorecard.dirtyTreeDigest ?? 'mismatch/none'}\``,
    `- **Evaluated At:** ${scorecard.evaluatedAt}`,
    `- **Required Kinds:** ${scorecard.requiredKinds.join(', ')}`,
    `- **Present Kinds:** ${scorecard.presentKinds.join(', ') || 'none'}`,
    ``,
    `## Bundles`,
    ``,
    `| Kind | Run ID | Status | Platform | Commit | Dirty Digest | Reason |`,
    `|---|---|---|---|---|---|---|`,
  ]
  for (const b of scorecard.bundleSummaries) {
    lines.push(
      `| \`${b.kind}\` | \`${b.runId}\` | **${b.status}** | ${b.platform}/${b.arch} | \`${b.commit}\` | \`${b.dirtyTreeDigest ?? '—'}\` | ${b.reason ?? '—'} |`,
    )
  }
  if (scorecard.errors.length > 0) {
    lines.push(``, `## Blocking Errors`, ``)
    for (const err of scorecard.errors) {
      lines.push(`- ${err}`)
    }
  }
  return lines.join('\n') + '\n'
}

export function parseGateCliArgs(args: string[]): {
  bundlePaths: string[]
  outDir: string
  requiredKinds: ReadonlyArray<IntelligenceRunBundle['kind']>
  allowDryRun: boolean
  expectedCommit?: string
} {
  let contractsOnly = false
  let allowDryRun = false
  let explicitKinds: Array<IntelligenceRunBundle['kind']> | undefined
  let runDir: string | undefined
  let expectedCommit: string | undefined
  const positional: string[] = []

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--contracts-only') {
      contractsOnly = true
    } else if (arg === '--allow-dry-run') {
      allowDryRun = true
    } else if (arg === '--run-dir' || arg === '--dir') {
      const val = args[++i]
      if (!val || val.startsWith('--')) {
        throw new Error(`${arg} requires a directory argument`)
      }
      runDir = path.resolve(val)
    } else if (arg === '--commit') {
      const val = args[++i]
      if (!val || val.startsWith('--')) {
        throw new Error('--commit requires a revision SHA argument')
      }
      expectedCommit = val.trim()
    } else if (arg === '--kinds') {
      const val = args[++i]
      if (!val || val.startsWith('--')) {
        throw new Error('--kinds requires a comma-separated list of kinds')
      }
      const parsedKinds = val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      for (const k of parsedKinds) {
        if (!ALL_REQUIRED_KINDS.includes(k as IntelligenceRunBundle['kind'])) {
          throw new Error(`Unsupported bundle kind in --kinds: ${k}`)
        }
      }
      if (parsedKinds.length === 0) {
        throw new Error('--kinds requires at least one bundle kind')
      }
      explicitKinds = parsedKinds as Array<IntelligenceRunBundle['kind']>
    } else if (arg.startsWith('--')) {
      throw new Error(`Unsupported flag for intelligence:gate: ${arg}`)
    } else {
      positional.push(arg)
    }
  }

  const requiredKinds: ReadonlyArray<IntelligenceRunBundle['kind']> =
    explicitKinds ?? (contractsOnly ? ['contracts'] : ALL_REQUIRED_KINDS)

  if (runDir) {
    const bundlePaths =
      positional.length > 0
        ? positional.map((p) => path.resolve(p))
        : requiredKinds.map((k) => path.join(runDir, `${k}.json`))
    return {
      bundlePaths,
      outDir: runDir,
      requiredKinds,
      allowDryRun,
      expectedCommit,
    }
  }

  if (positional.length > 0) {
    const outDir = path.dirname(path.resolve(positional[0]!))
    return {
      bundlePaths: positional.map((p) => path.resolve(p)),
      outDir,
      requiredKinds,
      allowDryRun,
      expectedCommit,
    }
  }

  // Discover latest run directory under evals/repository-intelligence/results
  const resultsRoot = path.join(import.meta.dir, 'results')
  if (fs.existsSync(resultsRoot)) {
    const entries = fs
      .readdirSync(resultsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ({
        dir: path.join(resultsRoot, d.name),
        mtime: fs.statSync(path.join(resultsRoot, d.name)).mtimeMs,
      }))
      .sort((a, b) => b.mtime - a.mtime)
    if (entries[0]) {
      const latestDir = entries[0].dir
      return {
        bundlePaths: requiredKinds.map((k) => path.join(latestDir, `${k}.json`)),
        outDir: latestDir,
        requiredKinds,
        allowDryRun,
        expectedCommit,
      }
    }
  }

  return {
    bundlePaths: [],
    outDir: path.join(resultsRoot, `gate-${Date.now()}`),
    requiredKinds,
    allowDryRun,
    expectedCommit,
  }
}

if (import.meta.main) {
  try {
    const resolved = parseGateCliArgs(process.argv.slice(2))
    const result = validateBundles(resolved.bundlePaths, {
      requiredKinds: resolved.requiredKinds,
      allowDryRun: resolved.allowDryRun,
      expectedCommit: resolved.expectedCommit,
    })
    writePrivateBundleFile(
      resolved.outDir,
      'scorecard.json',
      result.scorecard,
    )
    const mdPath = path.join(resolved.outDir, 'scorecard.md')
    fs.writeFileSync(mdPath, renderMarkdownScorecard(result.scorecard), {
      encoding: 'utf8',
      mode: 0o600,
    })
    try {
      fs.chmodSync(mdPath, 0o600)
    } catch {
      // Best-effort on non-POSIX hosts
    }
    console.log(JSON.stringify(result.scorecard, null, 2))
    if (!result.passed) {
      process.exit(1)
    }
  } catch (err) {
    console.error(
      `[intelligence:gate] ${err instanceof Error ? err.message : String(err)}`,
    )
    process.exit(1)
  }
}
