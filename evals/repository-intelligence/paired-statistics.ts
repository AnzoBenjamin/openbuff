import {
  createSeededRng,
  PairedArmSchema,
  PairedAttemptResultSchema,
  percentile,
  type PairedArm,
  type PairedAttemptResult as Attempt,
} from './schemas'

export const PAIRED_PROTOCOL = {
  minRepos: 30,
  minTasks: 300,
  seedsPerTask: 3,
  modelFamilies: 2,
  bootstrapDraws: 10_000,
  seed: 20261213,
} as const

const arms = PairedArmSchema.options
const full = 'full-system'
const primary = 'new-index-memory-off'
const fixed = 'new-index-new-memory-fixed-strategy'
const sum = (xs: number[]) => xs.reduce((s, n) => s + n, 0)
const mean = (xs: number[]) => (xs.length ? sum(xs) / xs.length : 0)
const resolved = (row: Attempt) => Number(row.success && !row.tampered)

type Block = Record<PairedArm, Attempt>
type Task = {
  repo: string
  family: Attempt['taskFamily']
  blocks: Block[]
}

// Each seed must have the full family x arm cross product. Reject the entire
// task on any mismatch, including an incomplete extra seed or repeated ID.
function matchTasks(rows: Attempt[], failures: string[]) {
  const families = [...new Set(rows.map((r) => r.modelFamily))].sort()
  if (families.length !== PAIRED_PROTOCOL.modelFamilies) {
    failures.push(`expected-two-model-families:${families.length}`)
  }
  const grouped = new Map<string, Attempt[]>()
  const idToTask = new Map<string, string>()
  const invalid = new Set<string>()
  for (const row of rows) {
    const key = JSON.stringify([row.repoId, row.taskId])
    const prior = idToTask.get(row.attemptId)
    if (prior !== undefined) {
      invalid.add(prior)
      invalid.add(key)
    }
    idToTask.set(row.attemptId, key)
    if (!grouped.has(key)) grouped.set(key, [])
    grouped.get(key)!.push(row)
  }
  if (invalid.size)
    failures.push(`duplicate-attempt-id:${rows.length - idToTask.size}`)

  const tasks: Task[] = []
  let duplicateRows = 0
  for (const key of [...grouped.keys()].sort()) {
    const group = grouped.get(key)!
    const { repoId, taskFamily } = group[0]!
    const seeds = new Set(group.map((r) => r.seed))
    const blocks = new Map<string, Partial<Block>>()
    for (const row of group) {
      const cell = JSON.stringify([row.modelFamily, row.seed])
      if (!blocks.has(cell)) blocks.set(cell, {})
      const block = blocks.get(cell)!
      if (block[row.arm]) {
        duplicateRows++
        invalid.add(key)
      }
      block[row.arm] = row
      if (row.taskFamily !== taskFamily) invalid.add(key)
    }
    if (
      invalid.has(key) ||
      families.length !== PAIRED_PROTOCOL.modelFamilies ||
      seeds.size < PAIRED_PROTOCOL.seedsPerTask ||
      blocks.size !== families.length * seeds.size ||
      [...blocks.values()].some((b) => !arms.every((a) => b[a]))
    )
      continue
    tasks.push({
      repo: repoId,
      family: taskFamily,
      blocks: [...blocks.keys()].sort().map((k) => blocks.get(k)! as Block),
    })
  }
  if (duplicateRows) failures.push(`duplicate-arm-row:${duplicateRows}`)
  if (tasks.length !== grouped.size) {
    failures.push(
      `incomplete-or-inconsistent-tasks:${grouped.size - tasks.length}`,
    )
  }
  return { tasks, families, observedTasks: grouped.size }
}

// Paired seed differences -> task means -> equally weighted repository means.
// Each contrast resamples the same sorted repository clusters with the same RNG.
function repoMeans(
  tasks: Task[],
  difference: (block: Block) => number,
  model?: string,
) {
  const repos = new Map<string, number[]>()
  for (const task of tasks) {
    const blocks =
      model === undefined
        ? task.blocks
        : task.blocks.filter((b) => b[full].modelFamily === model)
    if (!repos.has(task.repo)) repos.set(task.repo, [])
    repos.get(task.repo)!.push(mean(blocks.map(difference)))
  }
  return [...repos.values()].map(mean)
}

export function pairedBounds(
  values: number[],
  draws: number = PAIRED_PROTOCOL.bootstrapDraws,
  seed: number = PAIRED_PROTOCOL.seed,
) {
  if (!values.length) return { point: 0, lower95: 0, upper95: 0 }
  const rng = createSeededRng(seed)
  const samples: number[] = []
  for (let i = 0; i < draws; i++) {
    let total = 0
    for (let j = 0; j < values.length; j++) {
      total += values[Math.floor(rng() * values.length)]!
    }
    samples.push(total / values.length)
  }
  samples.sort((a, b) => a - b)
  return {
    point: mean(values),
    lower95: percentile(samples, 2.5),
    upper95: percentile(samples, 97.5),
  }
}

const lift = (control: PairedArm) => (b: Block) =>
  resolved(b[full]) - resolved(b[control])
const mistakes = (b: Block) =>
  b[full].repeatedMistakes - b[primary].repeatedMistakes

function armMetrics(rows: Attempt[]) {
  const successes = rows.filter(resolved)
  const median = (metric: 'tokens' | 'latencyMs' | 'costUsd') => {
    const sorted = successes.map((row) => row[metric]).sort((a, b) => a - b)
    const n = sorted.length
    return n
      ? (sorted[Math.floor((n - 1) / 2)]! + sorted[Math.floor(n / 2)]!) / 2
      : null
  }
  return {
    runs: rows.length,
    resolved: successes.length,
    successRate: mean(rows.map(resolved)),
    firstPassRate: mean(
      rows.map((a) => (a.firstPassSuccess ? resolved(a) : 0)),
    ),
    averageTokens: mean(rows.map((a) => a.tokens)),
    averageLatencyMs: mean(rows.map((a) => a.latencyMs)),
    averageToolCalls: mean(rows.map((a) => a.toolCalls)),
    totalCostUsd: sum(rows.map((a) => a.costUsd)),
    medianResolvedTokens: median('tokens'),
    medianResolvedLatencyMs: median('latencyMs'),
    medianResolvedCostUsd: median('costUsd'),
    wrongRoleReuse: sum(rows.map((a) => a.wrongRoleReuse)),
    staleEvidenceUsed: sum(rows.map((a) => a.staleEvidenceUsed)),
    trustViolations: sum(rows.map((a) => a.trustViolations)),
    repeatedMistakes: sum(rows.map((a) => a.repeatedMistakes)),
  }
}

export function evaluatePairedExperiment(
  attempts: readonly Attempt[],
  options?: {
    bootstrapDraws?: number
    seed?: number
    minRepos?: number
    minTasks?: number
  },
) {
  const failureReasons: string[] = []
  const rows: Attempt[] = []
  for (const attempt of attempts) {
    const result = PairedAttemptResultSchema.safeParse(attempt)
    if (result.success) rows.push(result.data)
  }
  if (rows.length !== attempts.length)
    failureReasons.push(`invalid-attempts:${attempts.length - rows.length}`)
  const draws = options?.bootstrapDraws ?? PAIRED_PROTOCOL.bootstrapDraws
  const seed = options?.seed ?? PAIRED_PROTOCOL.seed
  if (
    !Number.isSafeInteger(draws) ||
    draws <= 0 ||
    !Number.isSafeInteger(seed)
  ) {
    throw new Error('Invalid paired bootstrap settings')
  }
  if (
    draws !== PAIRED_PROTOCOL.bootstrapDraws ||
    seed !== PAIRED_PROTOCOL.seed
  ) {
    failureReasons.push('non-protocol-bootstrap')
  }
  const minRepos = Math.max(PAIRED_PROTOCOL.minRepos, options?.minRepos ?? 0)
  const minTasks = Math.max(PAIRED_PROTOCOL.minTasks, options?.minTasks ?? 0)
  if (!Number.isSafeInteger(minRepos) || !Number.isSafeInteger(minTasks)) {
    throw new Error('Invalid paired denominator settings')
  }
  const { tasks, families, observedTasks } = matchTasks(rows, failureReasons)
  const blocks = tasks.flatMap((t) => t.blocks)
  const primaryDiffs = repoMeans(tasks, lift(primary))
  const main = pairedBounds(primaryDiffs, draws, seed)
  const old = pairedBounds(
    repoMeans(tasks, lift('old-full-system')),
    draws,
    seed,
  )
  const strategy = pairedBounds(repoMeans(tasks, lift(fixed)), draws, seed)
  const calls = pairedBounds(
    repoMeans(tasks, (b) => b[full].toolCalls - b[fixed].toolCalls),
    draws,
    seed,
  )
  const repeatedMistakeDelta = mean(repoMeans(tasks, mistakes))
  const modelFamilyLifts = Object.fromEntries(
    families.map(
      (family) =>
        [family, mean(repoMeans(tasks, lift(primary), family))] as const,
    ),
  )
  const taskFamilyEffects = Object.fromEntries(
    [...new Set(tasks.map((t) => t.family))].map((family) => {
      const subset = tasks.filter((t) => t.family === family)
      return [
        family,
        {
          tasks: subset.length,
          pointLift: mean(repoMeans(subset, lift(primary))),
          repeatedMistakeDelta: mean(repoMeans(subset, mistakes)),
          tokensDelta: mean(
            repoMeans(subset, (b) => b[full].tokens - b[primary].tokens),
          ),
          latencyMsDelta: mean(
            repoMeans(subset, (b) => b[full].latencyMs - b[primary].latencyMs),
          ),
          costUsdDelta: mean(
            repoMeans(subset, (b) => b[full].costUsd - b[primary].costUsd),
          ),
          wrongContextDelta: mean(
            repoMeans(
              subset,
              (b) =>
                b[full].wrongRoleReuse +
                b[full].staleEvidenceUsed -
                b[primary].wrongRoleReuse -
                b[primary].staleEvidenceUsed,
            ),
          ),
        },
      ] as const
    }),
  )
  const armAggregates = Object.fromEntries(
    arms.map((arm) => [arm, armMetrics(blocks.map((b) => b[arm]))] as const),
  )
  const ratio = (
    key:
      | 'medianResolvedTokens'
      | 'medianResolvedLatencyMs'
      | 'medianResolvedCostUsd',
  ) => {
    const treatment = armAggregates[full]![key]
    const control = armAggregates[primary]![key]
    return treatment && control ? treatment / control : null
  }
  const medianTokensRatio = ratio('medianResolvedTokens')
  const medianLatencyRatio = ratio('medianResolvedLatencyMs')
  const medianCostRatio = ratio('medianResolvedCostUsd')
  const trustViolations = sum(rows.map((a) => a.trustViolations))
  const wrongRoleReuse = sum(rows.map((a) => a.wrongRoleReuse))
  const staleEvidenceUsed = sum(rows.map((a) => a.staleEvidenceUsed))
  const tamperedAttempts = rows.filter((a) => a.tampered).length

  if (primaryDiffs.length < minRepos)
    failureReasons.push(`insufficient-repos:${primaryDiffs.length}<${minRepos}`)
  if (tasks.length < minTasks)
    failureReasons.push(`insufficient-tasks:${tasks.length}<${minTasks}`)
  if (main.lower95 <= 0)
    failureReasons.push(`non-positive-95ci-lower:${main.lower95}`)
  for (const [family, point] of Object.entries(modelFamilyLifts)) {
    if (point < 0)
      failureReasons.push(`negative-model-family-lift:${family}:${point}`)
  }
  if (old.point < 0)
    failureReasons.push(`regression-vs-old-product:${old.point}`)
  if (strategy.lower95 <= 0 && !(strategy.point >= 0 && calls.upper95 < 0)) {
    failureReasons.push('no-measured-strategy-benefit-vs-fixed')
  }
  if (repeatedMistakeDelta > 0)
    failureReasons.push(`increased-repeated-mistakes:${repeatedMistakeDelta}`)
  if (trustViolations)
    failureReasons.push(`trust-violations:${trustViolations}`)
  if (wrongRoleReuse) failureReasons.push(`wrong-role-reuse:${wrongRoleReuse}`)
  if (staleEvidenceUsed)
    failureReasons.push(`stale-evidence-used:${staleEvidenceUsed}`)
  if (tamperedAttempts)
    failureReasons.push(`tampered-attempts:${tamperedAttempts}`)
  if (rows.some((a) => !a.tokens || !a.latencyMs || !a.costUsd))
    failureReasons.push('missing-usage-or-cost')
  if (!medianTokensRatio || !medianLatencyRatio || !medianCostRatio)
    failureReasons.push('missing-resolved-cost-denominator')
  if (medianTokensRatio && medianTokensRatio > 1.1)
    failureReasons.push(
      `median-tokens-increase-exceeds-10pct:${medianTokensRatio}`,
    )
  if (medianLatencyRatio && medianLatencyRatio > 1.1)
    failureReasons.push(
      `median-latency-increase-exceeds-10pct:${medianLatencyRatio}`,
    )

  return {
    repositoryCount: primaryDiffs.length,
    taskCount: tasks.length,
    observedTaskCount: observedTasks,
    attemptCount: attempts.length,
    matchedAttemptCount: blocks.length * arms.length,
    bootstrapDraws: draws,
    bootstrapSeed: seed,
    primaryPointLift: main.point,
    primaryCiLower95: main.lower95,
    primaryCiUpper95: main.upper95,
    vsOldProductLift: old.point,
    vsOldProductCiLower95: old.lower95,
    vsOldProductCiUpper95: old.upper95,
    strategyVsFixedLift: strategy.point,
    strategyCiLower95: strategy.lower95,
    strategyCiUpper95: strategy.upper95,
    strategyCallsDelta: calls.point,
    strategyCallsCiLower95: calls.lower95,
    strategyCallsCiUpper95: calls.upper95,
    repeatedMistakeDelta,
    trustViolations,
    wrongRoleReuse,
    staleEvidenceUsed,
    tamperedAttempts,
    medianTokensRatio,
    medianLatencyRatio,
    medianCostRatio,
    modelFamilyLifts,
    taskFamilyEffects,
    armAggregates,
    passed: failureReasons.length === 0,
    failureReasons,
  }
}

export type PairedEvaluationSummary = ReturnType<
  typeof evaluatePairedExperiment
>
