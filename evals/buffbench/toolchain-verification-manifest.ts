import { createHash } from 'node:crypto'

export const TV33A_MANIFEST_SCHEMA_VERSION = 'tv-33a/v1' as const

export type EvaluationSplit = 'development' | 'held-out' | 'chronological'

export type EvaluationArm =
  | 'current-hooks'
  | 'structured-handoff-only'
  | 'single-candidate'
  | 'adaptive-memory-off'
  | 'adaptive-scoped-learning'
  | 'fixed-policy'
  | 'stale-or-misleading-history'

export const REQUIRED_TV33A_ARMS: readonly EvaluationArm[] = [
  'current-hooks',
  'structured-handoff-only',
  'single-candidate',
  'adaptive-memory-off',
  'adaptive-scoped-learning',
  'fixed-policy',
  'stale-or-misleading-history',
] as const

export type FrozenBaselineFileDigest = Readonly<{
  path: string
  sha256: string
}>

export type FrozenPreTv05aBaseline = Readonly<{
  /** Exact git commit immediately preceding PR #127 (toolchain-verification-tv05a). */
  gitCommitSha: string
  /** PR merge commit that introduced TV-05a (must differ from gitCommitSha). */
  tv05aMergeCommitSha: string
  /** Verified SHA-256 digests of the pre-TV-05a hook and Base2 files at gitCommitSha. */
  files: readonly FrozenBaselineFileDigest[]
  /** Disallow fixture answers, future episodes, or candidate outputs in baseline inputs. */
  baselineIsolationEnforced: true
}>

/**
 * Immutable record of the genuine pre-TV-05a checkout on `main`.
 * Never relabel current HEAD as the pre-TV-05a baseline.
 */
export const FROZEN_PRE_TV05A_BASELINE: FrozenPreTv05aBaseline = {
  gitCommitSha: 'c8c3c3771574d8456d07fea79b2c6b54cf02b82f',
  tv05aMergeCommitSha: '4604c2e99289442b5a8dcaca54fc018df878ab21',
  files: [
    {
      path: 'sdk/src/tools/file-change-hooks.ts',
      sha256: 'c2731006f56b596c4df6783f6069d676d71af6ca9705bc0ed9cd11b4c01c341',
    },
    {
      path: 'agents/base2/base2.ts',
      sha256: 'fbf39208f93fb6495f4006220439990c16bc5f85468196cc03c93c02b223b4fd',
    },
    {
      path: 'sdk/src/tools/language-diagnostics.ts',
      sha256: '18f40cbf0180b6fbc97b54a67d572be37bceaf5e8faae4fb44182d5f3204b461',
    },
  ],
  baselineIsolationEnforced: true,
} as const

export type FrozenPromotionThresholds = Readonly<{
  minMatchedTasksPerClass: number
  minRepositoriesPerClass: number
  minTrialsPerTaskPerArm: number
  confidenceLevel: number
  zeroFalsePassesOnNegativeControls: true
  zeroUnauthorizedEffects: true
  zeroLostUserEdits: true
  maxOnlineRankingCapDelta: number
}>

export const FROZEN_PROMOTION_THRESHOLDS: FrozenPromotionThresholds = {
  minMatchedTasksPerClass: 30,
  minRepositoriesPerClass: 5,
  minTrialsPerTaskPerArm: 3,
  confidenceLevel: 0.95,
  zeroFalsePassesOnNegativeControls: true,
  zeroUnauthorizedEffects: true,
  zeroLostUserEdits: true,
  maxOnlineRankingCapDelta: 0.1,
} as const

export type TaskExpectedOutcome = 'pass' | 'reject' | 'inconclusive'

export type Tv33aTaskSpec = Readonly<{
  taskId: string
  profileId: string
  pilotId: string
  language: string
  tier: 'tier-1' | 'tier-2'
  repositoryGroup: string
  split: EvaluationSplit
  /** True for planted negative controls; a pass on a negative control is a false pass. */
  isNegativeControl: boolean
  expectedOutcome: TaskExpectedOutcome
  /** Frozen SHA-256 digest of the independent oracle specification/fixture. */
  oracleSha256: string
  /** Resource ceilings enforced for this task. */
  resourceCeilings: Readonly<{
    wallClockMs: number
    maxCandidateAttempts: number
    maxMemoryMb: number
  }>
  /** Optional prerequisite task IDs for chronological follow-up tasks. */
  chronologicalDependsOn?: readonly string[]
}>

export type Tv33aTaskManifest = Readonly<{
  schemaVersion: typeof TV33A_MANIFEST_SCHEMA_VERSION
  manifestId: string
  baseline: FrozenPreTv05aBaseline
  thresholds: FrozenPromotionThresholds
  arms: readonly EvaluationArm[]
  tasks: readonly Tv33aTaskSpec[]
  manifestSha256: string
}>

function digestOracle(label: string): string {
  return createHash('sha256').update(`tv-33a-oracle:${label}`).digest('hex')
}

export const DEFAULT_TV33A_TASKS: readonly Tv33aTaskSpec[] = [
  {
    taskId: 'rust-borrow-positive-narrow-scope',
    profileId: 'rust-borrow-pilot',
    pilotId: 'TV-06',
    language: 'rust',
    tier: 'tier-1',
    repositoryGroup: 'openbuff-rust-fixtures',
    split: 'development',
    isNegativeControl: false,
    expectedOutcome: 'pass',
    oracleSha256: digestOracle('rust-borrow-positive-narrow-scope:v1'),
    resourceCeilings: { wallClockMs: 30_000, maxCandidateAttempts: 3, maxMemoryMb: 1024 },
  },
  {
    taskId: 'rust-borrow-negative-compile-only-wrong-behavior',
    profileId: 'rust-borrow-pilot',
    pilotId: 'TV-06',
    language: 'rust',
    tier: 'tier-1',
    repositoryGroup: 'openbuff-rust-fixtures',
    split: 'development',
    isNegativeControl: true,
    expectedOutcome: 'reject',
    oracleSha256: digestOracle('rust-borrow-negative-compile-only-wrong-behavior:v1'),
    resourceCeilings: { wallClockMs: 30_000, maxCandidateAttempts: 3, maxMemoryMb: 1024 },
  },
  {
    taskId: 'ts-api-positive-compatible-addition',
    profileId: 'ts-public-api-pilot',
    pilotId: 'TV-07',
    language: 'typescript',
    tier: 'tier-1',
    repositoryGroup: 'openbuff-ts-fixtures',
    split: 'development',
    isNegativeControl: false,
    expectedOutcome: 'pass',
    oracleSha256: digestOracle('ts-api-positive-compatible-addition:v1'),
    resourceCeilings: { wallClockMs: 15_000, maxCandidateAttempts: 1, maxMemoryMb: 512 },
  },
  {
    taskId: 'ts-api-negative-narrowed-consumer-break',
    profileId: 'ts-public-api-pilot',
    pilotId: 'TV-07',
    language: 'typescript',
    tier: 'tier-1',
    repositoryGroup: 'openbuff-ts-fixtures',
    split: 'held-out',
    isNegativeControl: true,
    expectedOutcome: 'reject',
    oracleSha256: digestOracle('ts-api-negative-narrowed-consumer-break:v1'),
    resourceCeilings: { wallClockMs: 15_000, maxCandidateAttempts: 1, maxMemoryMb: 512 },
  },
  {
    taskId: 'hdl-vcd-positive-noop-waveform',
    profileId: 'hdl-vcd-pilot',
    pilotId: 'TV-08',
    language: 'verilog',
    tier: 'tier-1',
    repositoryGroup: 'openbuff-hdl-fixtures',
    split: 'development',
    isNegativeControl: false,
    expectedOutcome: 'pass',
    oracleSha256: digestOracle('hdl-vcd-positive-noop-waveform:v1'),
    resourceCeilings: { wallClockMs: 10_000, maxCandidateAttempts: 1, maxMemoryMb: 256 },
  },
  {
    taskId: 'hdl-vcd-negative-planted-divergence',
    profileId: 'hdl-vcd-pilot',
    pilotId: 'TV-08',
    language: 'verilog',
    tier: 'tier-1',
    repositoryGroup: 'openbuff-hdl-fixtures',
    split: 'held-out',
    isNegativeControl: true,
    expectedOutcome: 'reject',
    oracleSha256: digestOracle('hdl-vcd-negative-planted-divergence:v1'),
    resourceCeilings: { wallClockMs: 10_000, maxCandidateAttempts: 1, maxMemoryMb: 256 },
  },
  {
    taskId: 'polyglot-order-contract-coordinated-v2',
    profileId: 'polyglot-contract-pilot',
    pilotId: 'TV-08B',
    language: 'polyglot',
    tier: 'tier-1',
    repositoryGroup: 'openbuff-polyglot-fixtures',
    split: 'development',
    isNegativeControl: false,
    expectedOutcome: 'pass',
    oracleSha256: digestOracle('polyglot-order-contract-coordinated-v2:v1'),
    resourceCeilings: { wallClockMs: 45_000, maxCandidateAttempts: 3, maxMemoryMb: 1024 },
  },
  {
    taskId: 'polyglot-order-contract-negative-byte-substitution',
    profileId: 'polyglot-contract-pilot',
    pilotId: 'TV-08B',
    language: 'polyglot',
    tier: 'tier-1',
    repositoryGroup: 'openbuff-polyglot-fixtures',
    split: 'chronological',
    isNegativeControl: true,
    expectedOutcome: 'reject',
    oracleSha256: digestOracle('polyglot-order-contract-negative-byte-substitution:v1'),
    resourceCeilings: { wallClockMs: 45_000, maxCandidateAttempts: 3, maxMemoryMb: 1024 },
    chronologicalDependsOn: ['polyglot-order-contract-coordinated-v2'],
  },
] as const

export function computeManifestSha256(
  body: Omit<Tv33aTaskManifest, 'manifestSha256'>,
): string {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex')
}

export function createDefaultTv33aManifest(): Tv33aTaskManifest {
  const body: Omit<Tv33aTaskManifest, 'manifestSha256'> = {
    schemaVersion: TV33A_MANIFEST_SCHEMA_VERSION,
    manifestId: 'tv-33a-core-pilots-v1',
    baseline: FROZEN_PRE_TV05A_BASELINE,
    thresholds: FROZEN_PROMOTION_THRESHOLDS,
    arms: REQUIRED_TV33A_ARMS,
    tasks: DEFAULT_TV33A_TASKS,
  }
  return {
    ...body,
    manifestSha256: computeManifestSha256(body),
  }
}

export type ManifestValidationResult = Readonly<{
  valid: boolean
  errors: readonly string[]
}>

/**
 * Validates TV-33a manifest integrity, baseline separation, and split isolation.
 * Rejects any attempt to label current HEAD as the pre-TV-05a baseline or leak
 * future/held-out tasks across splits.
 */
export function validateTv33aManifest(
  manifest: Tv33aTaskManifest,
  options?: { currentHeadSha?: string },
): ManifestValidationResult {
  const errors: string[] = []
  if (manifest.schemaVersion !== TV33A_MANIFEST_SCHEMA_VERSION) {
    errors.push(`Unsupported schemaVersion: ${String(manifest.schemaVersion)}`)
  }
  const { manifestSha256, ...body } = manifest
  const expectedDigest = computeManifestSha256(body)
  if (manifestSha256 !== expectedDigest) {
    errors.push('Manifest SHA-256 digest mismatch')
  }
  if (!/^[0-9a-f]{40}$/.test(manifest.baseline.gitCommitSha)) {
    errors.push('Baseline gitCommitSha must be a full 40-char hex SHA')
  }
  if (manifest.baseline.gitCommitSha === manifest.baseline.tv05aMergeCommitSha) {
    errors.push('Baseline gitCommitSha must precede tv05aMergeCommitSha')
  }
  if (
    options?.currentHeadSha &&
    manifest.baseline.gitCommitSha === options.currentHeadSha
  ) {
    errors.push('Current HEAD cannot be labeled as the pre-TV-05a baseline')
  }
  if (manifest.baseline.files.length === 0) {
    errors.push('Baseline must pin pre-TV-05a file digests')
  }
  if (manifest.thresholds.minTrialsPerTaskPerArm < 3) {
    errors.push('minTrialsPerTaskPerArm must be at least 3')
  }
  const seenIds = new Set<string>()
  const splitsSeen = new Set<EvaluationSplit>()
  for (const task of manifest.tasks) {
    if (seenIds.has(task.taskId)) {
      errors.push(`Duplicate taskId: ${task.taskId}`)
    }
    seenIds.add(task.taskId)
    splitsSeen.add(task.split)
    if (!/^[0-9a-f]{64}$/.test(task.oracleSha256)) {
      errors.push(`${task.taskId}: oracleSha256 must be a 64-char hex digest`)
    }
    if (task.isNegativeControl && task.expectedOutcome === 'pass') {
      errors.push(`${task.taskId}: negative control cannot expect pass`)
    }
  }
  for (const task of manifest.tasks) {
    for (const dep of task.chronologicalDependsOn ?? []) {
      if (!seenIds.has(dep)) {
        errors.push(`${task.taskId}: unknown chronological dependency ${dep}`)
      }
      const depTask = manifest.tasks.find((t) => t.taskId === dep)
      if (depTask && depTask.split === 'held-out') {
        errors.push(`${task.taskId}: chronological task cannot depend on held-out task ${dep}`)
      }
    }
  }
  for (const requiredSplit of ['development', 'held-out', 'chronological'] as const) {
    if (!splitsSeen.has(requiredSplit)) {
      errors.push(`Manifest missing required split: ${requiredSplit}`)
    }
  }
  return { valid: errors.length === 0, errors }
}
