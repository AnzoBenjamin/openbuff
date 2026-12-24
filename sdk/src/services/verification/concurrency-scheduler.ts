import { randomUUID } from 'node:crypto'

import {
  VERIFICATION_WITNESS_SCHEMA_VERSION,
  type PortableWitness,
} from '@codebuff/common/types/verification-witness'

export type ConcurrencyRuntimeKind =
  | 'rust-loom'
  | 'go-synctest'
  | 'erlang-concuerror'
  | 'elixir-beam'
  | 'deterministic-barrier-driver'

export type ScheduledStep<TState> = Readonly<{
  actorId: string
  stepId: string
  syncPoint: string
  messageId?: string
  virtualTimeAdvanceMs?: number
  /** Optional explicit happens-before prerequisite stepIds. */
  afterStepIds?: readonly string[]
  execute: (state: TState) => void
}>

export type HappensBeforeEdge = Readonly<{
  fromStepId: string
  toStepId: string
  kind: 'program-order' | 'sync-barrier' | 'message-delivery' | 'virtual-timer'
}>

export type ScheduleExecutionTrace = Readonly<{
  scheduleId: string
  orderedStepIds: readonly string[]
  happensBefore: readonly HappensBeforeEdge[]
  virtualTimeMs: number
  passed: boolean
  failureSignature?: string
  detail?: string
}>

export type ConcurrencyExplorationReport = Readonly<{
  runtime: ConcurrencyRuntimeKind
  propertyId: string
  exploredSchedules: number
  maxSchedules: number
  truncated: boolean
  /** Explicitly never claims exhaustive scheduling from virtual time or bounded search. */
  exhaustive: false
  unmodeledOperations: readonly string[]
  failingSchedule?: ScheduleExecutionTrace
  nearbySafeSchedule?: ScheduleExecutionTrace
  outcome: 'pass' | 'fail' | 'inconclusive'
  witness?: PortableWitness
  notice: string
}>

/**
 * TV-26 bounded deterministic concurrency schedule explorer.
 * Explores valid interleavings respecting per-actor program order and explicit
 * happens-before dependencies up to `maxSchedules`, recording a failing schedule,
 * a nearby safe schedule, virtual time advances, unmodeled operations, truncation,
 * and a TV-32 PortableWitness for replay of the supplied TypeScript callbacks.
 * The native runtime names are reserved selectors; this is not Loom, synctest,
 * Concuerror, or a BEAM runtime and does not silently substitute for them.
 */
export function exploreConcurrencySchedules<TState>(input: {
  propertyId: string
  runtime?: ConcurrencyRuntimeKind
  actors: Readonly<Record<string, readonly ScheduledStep<TState>[]>>
  createInitialState: () => TState
  checkInvariant: (state: TState) => { ok: true } | { ok: false; signature: string; detail: string }
  maxSchedules?: number
  unmodeledOperations?: readonly string[]
}): ConcurrencyExplorationReport {
  const runtime = input.runtime ?? 'deterministic-barrier-driver'
  const maxSchedules = input.maxSchedules ?? 128
  const unmodeledOperations = Object.freeze([...(input.unmodeledOperations ?? [])])
  const validBudget = Number.isSafeInteger(maxSchedules) && maxSchedules > 0
  if (!validBudget || runtime !== 'deterministic-barrier-driver') {
    return Object.freeze({
      runtime, propertyId: input.propertyId, exploredSchedules: 0, maxSchedules,
      truncated: false, exhaustive: false, unmodeledOperations,
      outcome: 'inconclusive',
      notice: !validBudget
        ? 'Invalid or empty schedule budget; no exploration was executed.'
        : `Requested concurrency runtime "${runtime}" is unavailable: no native adapter is integrated; TypeScript fallback was not executed.`,
    })
  }
  const actorIds = Object.keys(input.actors).sort()

  let exploredSchedules = 0
  let truncated = false
  let failingSchedule: ScheduleExecutionTrace | undefined
  let nearbySafeSchedule: ScheduleExecutionTrace | undefined

  const totalSteps = actorIds.reduce((acc, a) => acc + input.actors[a]!.length, 0)

  const evaluateOrder = (order: readonly ScheduledStep<TState>[]): ScheduleExecutionTrace => {
    const state = input.createInitialState()
    const edges: HappensBeforeEdge[] = []
    const lastByActor = new Map<string, string>()
    let virtualTimeMs = 0

    for (const step of order) {
      const prevActorStep = lastByActor.get(step.actorId)
      if (prevActorStep) {
        edges.push(Object.freeze({ fromStepId: prevActorStep, toStepId: step.stepId, kind: 'program-order' }))
      }
      for (const dep of step.afterStepIds ?? []) {
        edges.push(Object.freeze({ fromStepId: dep, toStepId: step.stepId, kind: 'sync-barrier' }))
      }
      if (step.virtualTimeAdvanceMs && step.virtualTimeAdvanceMs > 0) {
        virtualTimeMs += step.virtualTimeAdvanceMs
      }
      step.execute(state)
      lastByActor.set(step.actorId, step.stepId)
    }

    const inv = input.checkInvariant(state)
    return Object.freeze({
      scheduleId: `sched-${exploredSchedules}`,
      orderedStepIds: Object.freeze(order.map((s) => s.stepId)),
      happensBefore: Object.freeze(edges),
      virtualTimeMs,
      passed: inv.ok,
      ...(!inv.ok ? { failureSignature: inv.signature, detail: inv.detail } : {}),
    })
  }

  // DFS over valid topological interleavings of per-actor step queues
  const indices: Record<string, number> = Object.fromEntries(actorIds.map((a) => [a, 0]))
  const completedIds = new Set<string>()
  const currentOrder: ScheduledStep<TState>[] = []

  const dfs = () => {
    if (exploredSchedules >= maxSchedules) {
      truncated = true
      return
    }
    if (currentOrder.length === totalSteps) {
      exploredSchedules++
      const trace = evaluateOrder(currentOrder)
      if (!trace.passed && !failingSchedule) {
        failingSchedule = trace
      } else if (trace.passed && !nearbySafeSchedule) {
        nearbySafeSchedule = trace
      }
      return
    }

    for (const actorId of actorIds) {
      const idx = indices[actorId]!
      const steps = input.actors[actorId]!
      if (idx >= steps.length) continue
      const nextStep = steps[idx]!
      const depsOk = (nextStep.afterStepIds ?? []).every((dep) => completedIds.has(dep))
      if (!depsOk) continue
      // Reaching the budget is truncation only when an eligible branch is
      // actually omitted, not when the last permitted schedule completed.
      if (exploredSchedules >= maxSchedules) {
        truncated = true
        return
      }

      indices[actorId] = idx + 1
      completedIds.add(nextStep.stepId)
      currentOrder.push(nextStep)
      dfs()
      currentOrder.pop()
      completedIds.delete(nextStep.stepId)
      indices[actorId] = idx
    }
  }

  if (totalSteps > 0) dfs()

  let witness: PortableWitness | undefined
  if (failingSchedule) {
    witness = Object.freeze({
      schemaVersion: VERIFICATION_WITNESS_SCHEMA_VERSION,
      witnessId: `conc-${randomUUID().slice(0, 8)}`,
      producerKind: 'concurrency-schedule',
      propertyId: input.propertyId,
      sourceLinks: Object.freeze([]),
      initialState: Object.freeze({ runtime }),
      actions: Object.freeze(
        failingSchedule.orderedStepIds.map((stepId, idx) =>
          Object.freeze({
            stepIndex: idx,
            op: 'barrier-step',
            args: Object.freeze({ stepId }),
          }),
        ),
      ),
      bounds: Object.freeze({ maxSchedules, exploredSchedules }),
      environment: Object.freeze({ runtime }),
      oracleSource: 'independent-reference',
      expectedBehavior: `Concurrent invariant "${input.propertyId}" must hold under every valid schedule.`,
      failureSignature: failingSchedule.failureSignature ?? 'CONCURRENCY_INVARIANT_VIOLATION',
      recordedAt: new Date().toISOString(),
    })
  }

  const outcome: ConcurrencyExplorationReport['outcome'] = failingSchedule
    ? 'fail'
    : exploredSchedules === 0 || truncated || unmodeledOperations.length > 0
      ? 'inconclusive'
      : 'pass'

  return Object.freeze({
    runtime,
    propertyId: input.propertyId,
    exploredSchedules,
    maxSchedules,
    truncated,
    exhaustive: false,
    unmodeledOperations,
    ...(failingSchedule ? { failingSchedule } : {}),
    ...(nearbySafeSchedule ? { nearbySafeSchedule } : {}),
    outcome,
    ...(witness ? { witness } : {}),
    notice: failingSchedule
      ? `Found failing schedule ${failingSchedule.scheduleId} (${failingSchedule.orderedStepIds.join(' -> ')})${nearbySafeSchedule ? ` and nearby safe schedule ${nearbySafeSchedule.scheduleId}` : ''}.`
      : exploredSchedules === 0
        ? 'No nonempty reachable schedule was executed; empty or blocked exploration cannot pass.'
        : truncated
          ? `Explored ${exploredSchedules}/${maxSchedules} schedules before truncation; cannot claim absence of races.`
          : `Explored all ${exploredSchedules} modeled schedule(s) without invariant violation (bounded to modeled synchronization points).`,
  })
}

/**
 * Replay an exact failing schedule order against an ordinary/repaired implementation.
 * A clean run on a DIFFERENT schedule cannot clear the original failure — exact order is enforced.
 */
export function replayExactConcurrencySchedule<TState>(input: {
  requiredOrder: readonly string[]
  actualOrder: readonly string[]
  stepsById: ReadonlyMap<string, ScheduledStep<TState>>
  createInitialState: () => TState
  checkInvariant: (state: TState) => { ok: true } | { ok: false; signature: string; detail: string }
}):
  | { ok: true; passed: boolean; failureSignature?: string }
  | { ok: false; code: 'SCHEDULE_MISMATCH' | 'MISSING_STEP'; reason: string } {
  if (
    input.requiredOrder.length === 0 ||
    input.requiredOrder.length !== input.actualOrder.length ||
    input.requiredOrder.some((id, idx) => input.actualOrder[idx] !== id)
  ) {
    return {
      ok: false,
      code: 'SCHEDULE_MISMATCH',
      reason: 'Replay requires a nonempty exact schedule; an empty or different schedule cannot clear the original failure.',
    }
  }
  const state = input.createInitialState()
  for (const stepId of input.requiredOrder) {
    const step = input.stepsById.get(stepId)
    if (!step) {
      return { ok: false, code: 'MISSING_STEP', reason: `Step "${stepId}" is missing from replay driver.` }
    }
    step.execute(state)
  }
  const inv = input.checkInvariant(state)
  return {
    ok: true,
    passed: inv.ok,
    ...(!inv.ok ? { failureSignature: inv.signature } : {}),
  }
}
