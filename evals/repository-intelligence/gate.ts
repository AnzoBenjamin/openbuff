import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { verifyHoldout } from './bench-holdout'
import { incidentSuiteId, verifyIncidentInventory } from './incident-inventory'
import { readBrokerPublicKey, verifyLivePairedBundle } from './gate-live'
import { validateBenchmark } from './paired-benchmark'
import { evaluatePairedExperiment } from './paired-statistics'
import {
  replayTraining,
  verifyBenchmarkTraining,
  type MeasuredTraining,
} from './training-replay'
import {
  PairedAttemptResultSchema,
  computeBundleChecksum,
  containsUnredactedSecret,
  ContractCaseResultSchema,
  IntelligenceRunBundleSchema,
  redactSensitiveText,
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
  expectedDirtyTreeDigest?: string
  /** Operator-supplied Ed25519 SPKI. Never read from the trial payload. */
  brokerPublicKeyPem?: string
}

export interface GateScorecard {
  schemaVersion: 1
  scope: 'development-only' | 'release'
  releaseCertified: boolean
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
  const expected = b.trim().toLowerCase()
  return expected.length >= 7 && a.toLowerCase().startsWith(expected)
}

function validateKindPayloadThresholds(
  bundle: IntelligenceRunBundle,
  errors: string[],
  policy: {
    release: boolean
    strictBenchmark: boolean
    allowDryRun: boolean
    brokerPublicKeyPem?: string
  },
  training?: MeasuredTraining,
): void {
  if (bundle.kind === 'contracts') {
    const rawCases = bundle.payload.cases
    if (!Array.isArray(rawCases) || rawCases.length === 0) {
      errors.push(`contracts bundle (${bundle.runId}) has no contract cases`)
      return
    }
    const cells = new Set<string>()
    for (const rawCase of rawCases) {
      const c = ContractCaseResultSchema.parse(rawCase)
      const key = `${c.backend}/${c.caseId}`
      if (cells.has(key)) errors.push(`Duplicate contracts case: ${key}`)
      cells.add(key)
      if (key === `ts-sqlite/${incidentSuiteId}` && !verifyIncidentInventory(c.details)) {
        errors.push('Missing or invalid contracts incident inventory')
      }
      if (!c.passed) {
        errors.push(
          `contracts case failed: ${c.caseId} [${c.backend}]${c.error ? ` (${c.error})` : ''}`,
        )
      }
    }
    if (
      bundle.payload.subprocessSuiteIncluded !== true ||
      !cells.has(`ts-sqlite/${incidentSuiteId}`) ||
      bundle.payload.totalCases !== cells.size ||
      bundle.payload.passedCases !== cells.size
    ) errors.push('contracts suite incomplete or case counts inconsistent')
    // The embedded-only development exception is not release evidence.
    const embeddedOnly = !policy.release && process.platform === 'win32' && bundle.platform === 'win32'
    for (const key of [
      'ts-embedded/cross-backend-query-parity',
      'ts-sqlite/cross-backend-query-parity',
      ...(embeddedOnly ? [] : ['rust-native/cross-backend-query-parity']),
      'ts-sqlite/upgrade-and-rollback-safety',
      'ts-sqlite/memory-v7-v8-upgrade-rollback-drill',
      'ts-sqlite/shadow-reader-parity',
      'ts-sqlite/six-layer-round-trip-poison-and-actor-isolation',
    ]) {
      if (!cells.has(key)) errors.push(`Missing contracts case: ${key}`)
    }
  } else if (bundle.kind === 'bench') {
    const workload = bundle.payload.workload
    const pins = workload && typeof workload === 'object' ? workload : {}
    if (policy.release || bundle.payload.profile === 'qualification' || 'review' in bundle.payload || 'holdoutSha256' in pins) {
      try {
        if (!training || !policy.brokerPublicKeyPem) throw new Error()
        verifyHoldout(
          bundle.payload,
          policy.brokerPublicKeyPem,
          bundle,
          training,
        )
      } catch {
        errors.push(
          'Missing or invalid signed benchmark holdout or mismatched labels',
        )
      }
    }
    if (training || 'trainingChecksum' in pins || 'rankerChecksum' in pins) {
      try {
        if (!training) throw new Error()
        verifyBenchmarkTraining(training, bundle.payload)
      } catch {
        errors.push(
          'Missing or mismatched benchmark training evidence or overlapping data',
        )
      }
    }
    validateBenchmark(bundle, policy.strictBenchmark, errors)
  } else if (bundle.kind === 'paired') {
    const { mode, summary, attempts } = bundle.payload
    if (mode === 'live-paired-broker-v1') {
      if (!policy.brokerPublicKeyPem) {
        errors.push(
          'Live paired evidence requires an independent --broker-public-key',
        )
        return
      }
      try {
        verifyLivePairedBundle(bundle, policy.brokerPublicKeyPem, training)
      } catch {
        // Validation errors can include untrusted receipt fields or key material.
        errors.push(
          'Live paired broker evidence failed verification or statistical replay',
        )
      }
      return
    }
    const offline = mode === 'recorded-attempts' || mode === 'offline-fixture-simulation'
    if (!policy.allowDryRun || bundle.dryRun !== true || !offline) {
      errors.push(
        `paired bundle has no verified live evidence (${offline ? mode : 'unsupported mode'})`,
      )
      return
    }
    const rows = PairedAttemptResultSchema.array().min(1).parse(attempts)
    const measured = evaluatePairedExperiment(rows)
    if (!measured.passed || !isDeepStrictEqual(measured, summary)) {
      errors.push(
        `paired bundle (${bundle.runId}) failed statistical replay: ${measured.failureReasons.join(', ') || 'summary mismatch'}`,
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
  const release =
    !options?.allowDryRun && ALL_REQUIRED_KINDS.every((kind) => requiredKinds.includes(kind))
  // A bench-only check exercises strict thresholds. The offline CI trio
  // intentionally uses development corpus sizes and carries no release claim.
  const developmentTrio = requiredKinds.length === 3 && !requiredKinds.includes('paired')
  const policy = {
    release,
    strictBenchmark: !options?.allowDryRun && !developmentTrio,
    allowDryRun: options?.allowDryRun === true,
    brokerPublicKeyPem: options?.brokerPublicKeyPem,
  }
  const errors: string[] = []
  if (release && !options?.brokerPublicKeyPem)
    errors.push(
      'Release qualification requires an independent --broker-public-key',
    )
  if (
    !requiredKinds.length ||
    new Set(requiredKinds).size !== requiredKinds.length
  ) {
    errors.push('Expected a non-empty set of distinct bundle kinds')
  }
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
      if (!fs.lstatSync(filePath).isFile()) throw new Error('Expected a bundle file')
      const rawText = fs.readFileSync(filePath, 'utf8')
      const raw = JSON.parse(rawText)
      if (containsUnredactedSecret(rawText) || containsUnredactedSecret(raw)) {
        errors.push(`Unredacted secret detected in bundle: ${filePath}`)
        if (raw?.clockSource === 'synthetic') errors.push('Bundle uses synthetic timing')
        continue
      }
      const parsed = IntelligenceRunBundleSchema.parse(raw)
      if (!isDeepStrictEqual(raw, parsed)) {
        errors.push(
          `Unexpected ${parsed.kind} bundle fields or missing clock source`,
        )
        continue
      }
      const expectedChecksum = computeBundleChecksum(
        parsed.payload,
        parsed.commit,
        parsed.kind,
        parsed,
      )
      if (parsed.checksum !== expectedChecksum) {
        errors.push(`Checksum mismatch in ${filePath}`)
      }
      if (raw.clockSource === undefined) errors.push(`Missing clock source in ${filePath}`)
      if (
        !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(parsed.commit) ||
        !/^[a-f\d]{24}$/i.test(parsed.dirtyTreeDigest ?? '')
      ) {
        errors.push(`Missing or invalid revision/digest in ${filePath}`)
      }
      if (parsed.manifestPath !== 'evals/repository-intelligence/manifest.json') {
        errors.push(`Unexpected run manifest in ${filePath}`)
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
      }
      bundles.push(parsed)
    } catch {
      errors.push(`Invalid bundle ${filePath}`)
    }
  }

  // Validate consumers only after resolving a single training run, in any file order.
  const trainers = bundles.filter((b) => b.kind === 'train')
  let training: MeasuredTraining | undefined
  if (trainers.length > 1) errors.push('Expected a single train bundle')
  else if (trainers[0]?.status === 'passed') {
    try {
      training = replayTraining(trainers[0], policy.brokerPublicKeyPem)
      if (release && !training)
        errors.push(
          'train bundle missing measured development pairs or using simulated evidence',
        )
    } catch {
      errors.push(
        'train bundle failed signed development verification or replay',
      )
    }
  }
  for (const bundle of bundles) {
    if (bundle.status !== 'passed' || bundle.kind === 'train') continue
    try {
      validateKindPayloadThresholds(bundle, errors, policy, training)
    } catch (err) {
      const detail =
        bundle.kind === 'contracts' || bundle.kind === 'bench'
          ? `: ${redactSensitiveText(err instanceof Error ? err.message : String(err))}`
          : ''
      errors.push(`Invalid ${bundle.kind} bundle payload${detail}`)
    }
  }
  if (bundles.filter((b) => b.kind === 'bench').length > 1)
    errors.push('Expected a single bench bundle')
  if (bundles.filter((b) => b.kind === 'paired').length > 1)
    errors.push('Expected a single paired trial')
  const seenContractPlatforms = new Set<string>()
  for (const b of bundles) {
    if (b.kind !== 'contracts') continue
    const candidateTarget = (
      b.payload.releaseCandidate as { target?: unknown } | undefined
    )?.target
    const legacy =
      b.platform === 'darwin' &&
      ['x64', 'arm64'].includes(b.arch) &&
      candidateTarget === `darwin-${b.arch}-legacy`
    const key = `${b.platform}/${b.arch}${legacy ? '/legacy' : ''}`
    if (seenContractPlatforms.has(key)) {
      errors.push(`Duplicate contracts bundle for platform: ${key}`)
    } else {
      seenContractPlatforms.add(key)
    }
  }
  const presentKinds = [...new Set(bundles.map((b) => b.kind))]
  for (const reqKind of requiredKinds) {
    if (!presentKinds.includes(reqKind)) {
      errors.push(`Missing required bundle kind: ${reqKind}`)
    }
  }

  if (release) {
    const contractPlatforms = new Set(
      bundles.filter((b) => b.kind === 'contracts').map((b) => `${b.platform}/${b.arch}`),
    )
    for (const platform of [
      'linux/x64',
      'linux/arm64',
      'darwin/x64',
      'darwin/arm64',
      'win32/x64',
    ]) {
      if (!contractPlatforms.has(platform))
        errors.push(`Missing required contracts platform: ${platform}`)
    }
  }
  let commitMismatch = false
  if (bundles.length > 1) {
    const anchor = bundles[0]!.commit
    if (bundles.some((b) => b.commit !== anchor)) {
      commitMismatch = true
      const distinct = [...new Set(bundles.map((b) => b.commit))]
      errors.push(`Revision mismatch across bundles: ${distinct.join(', ')}`)
    }
  }

  if (options?.expectedCommit) {
    for (const b of bundles) {
      if (
        release
          ? b.commit !== options.expectedCommit
          : !commitsMatch(b.commit, options.expectedCommit)
      ) {
        commitMismatch = true
        errors.push(
          `Expected commit ${options.expectedCommit}, got ${b.commit} in ${b.kind} (${b.runId})`,
        )
      }
    }
  }

  if (options?.expectedDirtyTreeDigest) {
    for (const b of bundles) {
      if (b.dirtyTreeDigest !== options.expectedDirtyTreeDigest)
        errors.push(
          `Expected source dirty tree digest ${options.expectedDirtyTreeDigest}, got ${b.dirtyTreeDigest} in ${b.kind}`,
        )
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

  const canonicalCommit = !commitMismatch ? (bundles[0]?.commit ?? null) : null

  const canonicalDirtyDigest =
    bundles.length > 0 && !dirtyTreeMismatch ? (bundles[0]!.dirtyTreeDigest ?? null) : null

  const scorecard: GateScorecard = {
    schemaVersion: 1,
    scope: release ? 'release' : 'development-only',
    releaseCertified: release && errors.length === 0 && bundles.length > 0,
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
    `- **Scope:** ${scorecard.scope}`,
    `- **Release certified:** ${scorecard.releaseCertified ? 'YES' : 'NO'}`,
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
  brokerPublicKeyPem?: string
} {
  let brokerKeyPath: string | undefined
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
    } else if (arg === '--broker-public-key') {
      const val = args[++i]
      if (!val || val.startsWith('--') || brokerKeyPath)
        throw new Error('--broker-public-key requires one independent PEM file')
      brokerKeyPath = path.resolve(val)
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

  const resultsRoot = path.join(import.meta.dir, 'results')
  if (!runDir && !positional.length && fs.existsSync(resultsRoot)) {
    runDir = fs
      .readdirSync(resultsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ({
        dir: path.join(resultsRoot, d.name),
        mtime: fs.statSync(path.join(resultsRoot, d.name)).mtimeMs,
      }))
      .sort((a, b) => b.mtime - a.mtime)[0]?.dir
  }
  const bundlePaths = positional.map((p) => path.resolve(p))
  if (!bundlePaths.length && runDir) {
    for (const kind of requiredKinds) bundlePaths.push(path.join(runDir, `${kind}.json`))
  }
  const outDir = runDir ?? (bundlePaths.length
    ? path.dirname(bundlePaths[0]!)
    : path.join(resultsRoot, `gate-${Date.now()}`))
  return {
    bundlePaths,
    outDir,
    requiredKinds,
    allowDryRun,
    expectedCommit,
    ...(brokerKeyPath && {
      brokerPublicKeyPem: readBrokerPublicKey(brokerKeyPath, [
        outDir,
        ...bundlePaths.map((p) => path.dirname(p)),
      ]),
    }),
  }
}

if (import.meta.main) {
  try {
    const resolved = parseGateCliArgs(process.argv.slice(2))
    const result = validateBundles(resolved.bundlePaths, resolved)
    writePrivateBundleFile(resolved.outDir, 'scorecard.json', result.scorecard)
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
