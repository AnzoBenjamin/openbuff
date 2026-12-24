import {
  validateVerificationResult,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

export type ScheduledJobTier = 'cheap' | 'expensive' | 'benchmark'
export type ScheduledJobStatus = 'completed' | 'pruned' | 'blocked' | 'interrupted' | 'failed'

export type ScheduledVerificationJob<TResult = VerificationResult> = Readonly<{
  jobId: string
  candidateId: string
  tier: ScheduledJobTier
  /** Lower runs first within the same ready tier. */
  priority?: number
  dependsOn?: readonly string[]
  /** Stable key to prevent duplicate effects on resume; raw prior results grant no credit. */
  idempotencyKey?: string
  /** Benchmarks are always exclusive. */
  exclusive?: boolean
  repeatConfirmations?: number
  execute: (attempt: number, signal: AbortSignal) => Promise<TResult>
  isPassing?: (result: TResult) => boolean
}>

export type VerificationSchedulerBudgets = Readonly<{
  wallClockMs: number
  maxConcurrentChecks: number
  maxProcesses: number
  maxRepeatsPerJob?: number
}>

export type ScheduledJobOutcome<TResult = VerificationResult> = Readonly<{
  jobId: string
  candidateId: string
  tier: ScheduledJobTier
  status: ScheduledJobStatus
  terminalReason?: string
  attempts: number
  passedAttempts: number
  failedAttempts: number
  flakyDisagreement: boolean
  result?: TResult
  reusedFromPriorReceipt?: boolean
}>

export type ScheduledVerificationRun<TResult = VerificationResult> = Readonly<{
  /** Static preference order; only dependency-ready jobs are dispatched. */
  queueOrder: readonly string[]
  outcomes: Readonly<Record<string, ScheduledJobOutcome<TResult>>>
  processesUsed: number
  elapsedMs: number
  interrupted: boolean
}>

const TIER_ORDER: Record<ScheduledJobTier, number> = { cheap: 0, expensive: 1, benchmark: 2 }

function defaultIsPassing(result: unknown): boolean {
  if (!validateVerificationResult(result).ok) return false
  const candidate = result as VerificationResult
  return candidate.outcome === 'pass' && candidate.freshness === 'fresh'
}

/** Static preference order, applied among ready jobs rather than as tier barriers. */
export function sortVerificationQueue<TResult>(
  jobs: readonly ScheduledVerificationJob<TResult>[],
): readonly ScheduledVerificationJob<TResult>[] {
  return Object.freeze([...jobs].sort((a, b) =>
    TIER_ORDER[a.tier] - TIER_ORDER[b.tier] ||
    (a.priority ?? 0) - (b.priority ?? 0) ||
    (a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0),
  ))
}

function validateSchedule<TResult>(
  jobs: readonly ScheduledVerificationJob<TResult>[],
  budgets: VerificationSchedulerBudgets,
): void {
  for (const value of [budgets.wallClockMs, budgets.maxConcurrentChecks,
    budgets.maxProcesses, budgets.maxRepeatsPerJob === undefined ? 10 : budgets.maxRepeatsPerJob]) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error('Verification scheduler budgets must be positive safe integers.')
    }
  }
  const nonempty = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0
  const byId = new Map<string, ScheduledVerificationJob<TResult>>()
  const keys = new Set<string>()
  for (const job of jobs) {
    if (!nonempty(job.jobId) || byId.has(job.jobId)) {
      throw new Error(`Invalid or duplicate scheduled verification job ID: "${job.jobId}".`)
    }
    if (!nonempty(job.candidateId) || typeof job.tier !== 'string' || !Object.hasOwn(TIER_ORDER, job.tier) ||
      (job.priority !== undefined && !Number.isFinite(job.priority)) ||
      (job.repeatConfirmations !== undefined &&
        (!Number.isSafeInteger(job.repeatConfirmations) || job.repeatConfirmations <= 0)) ||
      (job.exclusive !== undefined && typeof job.exclusive !== 'boolean') ||
      typeof job.execute !== 'function' ||
      (job.isPassing !== undefined && typeof job.isPassing !== 'function') ||
      (job.dependsOn !== undefined && !Array.isArray(job.dependsOn))) {
      throw new Error(`Invalid scheduled verification job: "${job.jobId}".`)
    }
    if (job.idempotencyKey !== undefined) {
      if (!nonempty(job.idempotencyKey) || keys.has(job.idempotencyKey)) {
        throw new Error(`Invalid or duplicate idempotency key for job "${job.jobId}".`)
      }
      keys.add(job.idempotencyKey)
    }
    byId.set(job.jobId, job)
  }
  // Kahn traversal validates the entire DAG without recursive stack limits or effects.
  const counts = new Map<string, number>()
  const children = new Map<string, string[]>()
  for (const job of jobs) {
    const deps = new Set(job.dependsOn ?? [])
    counts.set(job.jobId, deps.size)
    for (const dep of deps) {
      if (!nonempty(dep) || !byId.has(dep)) {
        throw new Error(`Missing prerequisite "${dep}" for job "${job.jobId}".`)
      }
      const list = children.get(dep) ?? []
      list.push(job.jobId)
      children.set(dep, list)
    }
  }
  const ready = jobs.filter((job) => counts.get(job.jobId) === 0).map((job) => job.jobId)
  for (let cursor = 0; cursor < ready.length; cursor++) {
    for (const child of children.get(ready[cursor]!) ?? []) {
      const remaining = counts.get(child)! - 1
      counts.set(child, remaining)
      if (remaining === 0) ready.push(child)
    }
  }
  if (ready.length !== jobs.length) throw new Error('Verification schedule contains a dependency cycle.')
}

/**
 * Dependency-aware, cheap-first admission with global concurrency and benchmark isolation.
 * The process budget counts callback attempts, not actual OS processes. Cancellation is
 * cooperative: all executing callbacks are joined, even when they ignore the abort signal.
 */
export async function runVerificationSchedule<TResult = VerificationResult>(input: {
  jobs: readonly ScheduledVerificationJob<TResult>[]
  budgets: VerificationSchedulerBudgets
  /** Legacy raw results prevent duplicate effects, but cannot establish current/repeat credit. */
  priorReceipts?: Readonly<Record<string, TResult>>
  signal?: AbortSignal
  clock?: () => number
}): Promise<ScheduledVerificationRun<TResult>> {
  // Admit only private data descriptors. Never freeze caller-owned policy or retain
  // its containers across callbacks/awaits. Functions remain deliberate callback seams.
  const signal = input.signal
  const clock = input.clock ?? Date.now
  const sourceBudgets = input.budgets
  const budgets = Object.freeze({
    wallClockMs: sourceBudgets.wallClockMs,
    maxConcurrentChecks: sourceBudgets.maxConcurrentChecks,
    maxProcesses: sourceBudgets.maxProcesses,
    maxRepeatsPerJob: sourceBudgets.maxRepeatsPerJob,
  })
  const jobs = Object.freeze(input.jobs.map((job) => {
    const dependsOn = job.dependsOn
    return Object.freeze({
      jobId: job.jobId,
      candidateId: job.candidateId,
      tier: job.tier,
      priority: job.priority,
      dependsOn: Array.isArray(dependsOn) ? Object.freeze([...dependsOn]) : dependsOn,
      idempotencyKey: job.idempotencyKey,
      exclusive: job.exclusive,
      repeatConfirmations: job.repeatConfirmations,
      execute: job.execute,
      isPassing: job.isPassing,
    })
  }))
  // Membership alone prevents replay; do not read receipt values (including getters).
  const priorReceipts = input.priorReceipts
  const priorReceiptKeys = new Set(priorReceipts ? Object.getOwnPropertyNames(priorReceipts) : [])
  validateSchedule(jobs, budgets)
  const ordered = sortVerificationQueue(jobs)
  const startedAt = clock()
  const wallStartedAt = performance.now()
  const elapsed = () => Math.max(0, clock() - startedAt, performance.now() - wallStartedAt)
  const controller = new AbortController()
  let deadlineExpired = false
  let interrupted = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted) cancel()
  const expire = () => {
    deadlineExpired = true
    controller.abort(new Error('Wall-clock budget exhausted.'))
  }
  // Chunk large budgets: setTimeout otherwise clamps values above signed int32 to 1ms.
  const armDeadline = () => {
    const remaining = budgets.wallClockMs - elapsed()
    if (remaining <= 0) expire()
    else timer = setTimeout(armDeadline, Math.min(remaining, 2_147_483_647))
  }
  armDeadline()
  const stopReason = (): string | undefined => {
    if (elapsed() >= budgets.wallClockMs && !deadlineExpired) expire()
    if (deadlineExpired) return 'Wall-clock budget exhausted.'
    if (controller.signal.aborted) return 'Verification schedule was cancelled.'
    return undefined
  }
  const outcomes: Record<string, ScheduledJobOutcome<TResult>> = Object.create(null)
  let processesUsed = 0
  const emptyOutcome = (job: ScheduledVerificationJob<TResult>, status: ScheduledJobStatus,
    terminalReason: string): ScheduledJobOutcome<TResult> => Object.freeze({
    jobId: job.jobId, candidateId: job.candidateId, tier: job.tier, status,
    terminalReason, attempts: 0, passedAttempts: 0, failedAttempts: 0, flakyDisagreement: false,
  })

  const runJob = async (job: ScheduledVerificationJob<TResult>): Promise<ScheduledJobOutcome<TResult>> => {
    let attempts = 0
    let passedAttempts = 0
    let failedAttempts = 0
    let result: TResult | undefined
    const finish = (status: ScheduledJobStatus, terminalReason?: string): ScheduledJobOutcome<TResult> =>
      Object.freeze({ jobId: job.jobId, candidateId: job.candidateId, tier: job.tier,
        status, ...(terminalReason ? { terminalReason } : {}), attempts,
        passedAttempts, failedAttempts, flakyDisagreement: passedAttempts > 0 && failedAttempts > 0,
        ...(result !== undefined ? { result } : {}),
      })
    const stopped = () => {
      const reason = stopReason()
      if (!reason) return undefined
      interrupted = true
      return finish('interrupted', reason)
    }
    const stop = stopped()
    if (stop) return stop
    const requiredRepeats = job.repeatConfirmations ?? 1
    if (requiredRepeats > (budgets.maxRepeatsPerJob ?? 10)) {
      return finish('blocked', `Requested repeat confirmations (${requiredRepeats}) exceed the allowed cap.`)
    }
    if (job.idempotencyKey !== undefined && priorReceiptKeys.has(job.idempotencyKey)) {
      // A TResult carries neither qualified current identity nor repeat-confirmation history.
      // Do not replay possible effects, or manufacture a passing prerequisite from it.
      return Object.freeze({ ...finish('blocked',
        'Prior receipt cannot establish current qualification or required repeat confirmations.'),
      reusedFromPriorReceipt: true })
    }
    const checkPass = job.isPassing ?? defaultIsPassing
    for (let attempt = 1; attempt <= requiredRepeats; attempt++) {
      const stop = stopped()
      if (stop) return stop
      if (processesUsed >= budgets.maxProcesses) {
        return finish('blocked', `Process budget exhausted (${budgets.maxProcesses}).`)
      }
      processesUsed++
      attempts++
      try {
        const value = await job.execute(attempt, controller.signal)
        const stop = stopped()
        if (stop) return stop
        // Generic callback results are retained as supplied, not immutable qualified receipts.
        result = value
        const passed = checkPass(value)
        const afterValidation = stopped()
        if (afterValidation) return afterValidation
        if (passed) passedAttempts++
        else {
          failedAttempts++
          if (attempt === 1) break
        }
      } catch (error) {
        const stop = stopped()
        if (stop) return stop
        failedAttempts++
        return finish('failed', error instanceof Error ? error.message : 'Verification job threw.')
      }
    }
    if (passedAttempts > 0 && failedAttempts > 0) {
      return finish('failed', `Flaky disagreement across repeats (${passedAttempts} passed, ${failedAttempts} failed of ${requiredRepeats}).`)
    }
    return passedAttempts === requiredRepeats ? finish('completed') :
      finish('failed', `Job did not pass (${passedAttempts}/${requiredRepeats} passing attempts).`)
  }

  const pending = new Set(ordered)
  const active = new Map<string, Promise<void>>()
  let exclusiveActive = false
  try {
    while (pending.size > 0 || active.size > 0) {
      // Settle gates before considering admission. Revisit on each settlement for transitive pruning.
      for (const job of pending) {
        const reason = stopReason()
        if (reason) {
          interrupted = true
          outcomes[job.jobId] = emptyOutcome(job, 'interrupted', reason)
          pending.delete(job)
          continue
        }
        const failedDep = (job.dependsOn ?? []).find((id) =>
          outcomes[id] && (outcomes[id]!.status !== 'completed' || outcomes[id]!.flakyDisagreement))
        if (failedDep !== undefined) {
          outcomes[job.jobId] = emptyOutcome(job, 'pruned',
            `Pruned because prerequisite "${failedDep}" ended with status "${outcomes[failedDep]!.status}".`)
          pending.delete(job)
        }
      }
      while (!exclusiveActive && active.size < budgets.maxConcurrentChecks) {
        const next = [...pending].find((job) =>
          (job.dependsOn ?? []).every((id) => outcomes[id]?.status === 'completed' && !outcomes[id]!.flakyDisagreement))
        if (!next) break
        const exclusive = next.tier === 'benchmark' || next.exclusive === true
        // Do not leapfrog a ready exclusive job; drain admitted work first.
        if (exclusive && active.size > 0) break
        pending.delete(next)
        exclusiveActive = exclusive
        const jobId = next.jobId
        const task = runJob(next).then((outcome) => { outcomes[jobId] = outcome }).finally(() => {
          active.delete(jobId)
          if (exclusive) exclusiveActive = false
        })
        active.set(next.jobId, task)
      }
      // Race settlements only as a wake-up. No timeout races or detached executing effects.
      if (active.size > 0) await Promise.race(active.values())
    }
  } finally {
    await Promise.allSettled(active.values())
    if (timer !== undefined) clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
  return Object.freeze({ queueOrder: Object.freeze(ordered.map((job) => job.jobId)),
    outcomes: Object.freeze(outcomes), processesUsed, elapsedMs: elapsed(), interrupted })
}
