import { z } from 'zod/v4'

import { isMeasuredScoreEligible, mean, pairedBootstrapMeanDiffCI, sumFiniteCosts } from './statistics'

const taskSchema = z.strictObject({
  taskId: z.string().min(1),
  commitSha: z.string().min(1),
  languages: z.array(z.string().min(1)).min(1),
  requiredChecks: z.array(z.string().min(1)).default([]),
})

export const heldOutPlanSchema = z.strictObject({
  schemaVersion: z.literal(1),
  agentId: z.string().min(1),
  experimentId: z.string().min(1),
  workloadHash: z.string().regex(/^[a-f0-9]{64}$/),
  measurementConfigHash: z.string().regex(/^[a-f0-9]{64}$/),
  evaluatorVersion: z.string().min(1),
  providerRoute: z.string().min(1),
  trainingTasks: z.array(taskSchema.pick({ taskId: true, commitSha: true })),
  heldOutTasks: z.array(taskSchema).min(2).max(1_000),
  repeats: z.int().min(1).max(100),
  seed: z.int(),
  confidence: z.number().gt(0).lt(1),
  minimumTasksPerLanguage: z.int().min(2),
  minimumImprovement: z.number().gt(0).max(10),
  languageMargins: z.record(z.string().min(1), z.number().min(0).max(10)),
  maximumExtraCost: z.number().min(0),
})

type Run = {
  taskId?: string
  repeat?: number
  commitSha: string
  agentId: string
  languages?: string[]
  experimentId?: string
  providerRoute?: string
  workloadHash?: string
  measurementConfigHash?: string
  evaluatorVersion?: string
  overallScore: number
  cost: number
  error?: string | null
  scoringStatus?: string
  runOutcome?: { termination: string }
  costEvidence?: { status: string }
  finalCheckOutputs?: ReadonlyArray<{ checkId?: string; exitCode: number; outcome?: string }>
}

/** Read-only promotion evidence. Bootstrap independent held-out tasks, averaging
 * their repeats first so another run of the same task cannot manufacture power.
 */
export function assertDisjointTrialTasks(plan: z.infer<typeof heldOutPlanSchema>): void {
  const taskIds = new Set(plan.heldOutTasks.map(task => task.taskId))
  const trainingIds = new Set(plan.trainingTasks.map(task => task.taskId))
  const trainingCommits = new Set(plan.trainingTasks.map(task => task.commitSha))
  if (taskIds.size !== plan.heldOutTasks.length ||
      new Set(plan.heldOutTasks.map(task => task.commitSha)).size !== taskIds.size ||
      plan.heldOutTasks.some(task => trainingIds.has(task.taskId) || trainingCommits.has(task.commitSha)))
    throw new Error('Held-out task identities must be unique and disjoint from training')
}

export function compareHeldOutTrial(rawPlan: unknown, baseline: readonly Run[], candidate: readonly Run[]) {
  const plan = heldOutPlanSchema.parse(rawPlan)
  assertDisjointTrialTasks(plan)
  const tasks = new Map(plan.heldOutTasks.map(task => [task.taskId, task]))
  const languageKey = (languages: readonly string[]) => JSON.stringify([...new Set(languages)].sort())
  const expectedCount = tasks.size * plan.repeats
  const reasons: string[] = []
  const compareCost = (runs: readonly Run[]) => ({
    attempts: runs.length,
    observedCost: sumFiniteCosts(runs.map(run => run.cost)),
    unknownCostAttempts: runs.filter(run => run.costEvidence?.status !== 'reported').length,
  })
  if ([baseline, candidate].some(runs => runs.some(run => run.cost < 0)))
    throw new Error('Attempt cost cannot be negative')
  const population = { baseline: compareCost(baseline), candidate: compareCost(candidate) }
  const index = (runs: readonly Run[]) => {
    const keyed = new Map<string, Run>()
    for (const run of runs) {
      const task = run.taskId ? tasks.get(run.taskId) : undefined
      if (!task || run.commitSha !== task.commitSha || run.agentId !== plan.agentId ||
          run.experimentId !== plan.experimentId || languageKey(run.languages ?? []) !== languageKey(task.languages) ||
          run.repeat === undefined || !Number.isSafeInteger(run.repeat) || run.repeat < 0 || run.repeat >= plan.repeats ||
          run.workloadHash !== plan.workloadHash || run.measurementConfigHash !== plan.measurementConfigHash ||
          run.evaluatorVersion !== plan.evaluatorVersion || run.providerRoute !== plan.providerRoute) {
        reasons.push('Attempt does not match the declared held-out plan')
        continue
      }
      const key = JSON.stringify([task.taskId, run.repeat])
      if (keyed.has(key)) reasons.push('Duplicate held-out attempt')
      else keyed.set(key, run)
    }
    return keyed
  }
  const before = index(baseline), after = index(candidate)
  if (before.size !== expectedCount || after.size !== expectedCount)
    reasons.push('Incomplete held-out attempt population')
  if (population.baseline.unknownCostAttempts || population.candidate.unknownCostAttempts)
    reasons.push('Incomplete cost evidence')
  if (population.candidate.observedCost - population.baseline.observedCost > plan.maximumExtraCost)
    reasons.push('Candidate exceeds the extra cost allowance')
  const pairsByTask = new Map<string, Array<{ before: number; after: number }>>()
  const passedCheck = (run: Run, id: string) => {
    const checks = run.finalCheckOutputs?.filter(check => check.checkId === id)
    return checks?.length === 1 && checks[0]?.outcome === 'passed' && checks[0].exitCode === 0
  }
  for (const [key, a] of [...before].sort(([a], [b]) => a.localeCompare(b))) {
    const b = after.get(key)
    if (!b) {
      reasons.push('Held-out attempts have no matching counterpart')
      continue
    }
    const { requiredChecks } = tasks.get(a.taskId!)!
    if (requiredChecks.some(id => !passedCheck(a, id) || !passedCheck(b, id)))
      reasons.push('A required deterministic check failed or is missing')
    if (a.runOutcome?.termination !== 'completed' || b.runOutcome?.termination !== 'completed' ||
        !isMeasuredScoreEligible(a) || !isMeasuredScoreEligible(b)) {
      reasons.push('Held-out attempts are missing eligible paired scores')
      continue
    }
    const pairs = pairsByTask.get(a.taskId!) ?? []
    pairs.push({ before: a.overallScore, after: b.overallScore })
    pairsByTask.set(a.taskId!, pairs)
  }
  const pairs = [...pairsByTask].flatMap(([taskId, repeats]) => repeats.length === plan.repeats ? [{
    taskId,
    before: mean(repeats.map(pair => pair.before)),
    after: mean(repeats.map(pair => pair.after)),
  }] : [])
  const coefficients = { seed: plan.seed, confidence: plan.confidence }
  const overall = pairs.length >= 2 ? pairedBootstrapMeanDiffCI(pairs, coefficients) : undefined
  if (!overall || overall.lower < plan.minimumImprovement) reasons.push('Overall confidence bound falls below the declared improvement')
  const languages = [...new Set(plan.heldOutTasks.flatMap(task => task.languages))].sort()
  const strata = languages.map(language => {
    const members = pairs.filter(pair => tasks.get(pair.taskId)!.languages.includes(language))
    const margin = Object.hasOwn(plan.languageMargins, language) ? plan.languageMargins[language] : undefined
    const interval = members.length >= plan.minimumTasksPerLanguage ? pairedBootstrapMeanDiffCI(members, coefficients) : undefined
    if (margin === undefined || !interval || interval.lower < -margin)
      reasons.push(`Language ${language} lacks evidence within its declared margin`)
    return { language, taskCount: members.length, interval }
  })
  return { qualifies: reasons.length === 0, reasons: [...new Set(reasons)], population, overall, strata }
}
