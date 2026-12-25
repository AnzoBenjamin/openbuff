import { describe, expect, test } from 'bun:test'

import {
  exploreConcurrencySchedules,
  replayExactConcurrencySchedule,
  type ScheduledStep,
} from '../concurrency-scheduler'

type GraphPubState = {
  publishedGen: number
  w1ReadGen: number
  w2ReadGen: number
  committedWrites: number
}

function makePublicationActors(atomicCas: boolean): Readonly<Record<string, readonly ScheduledStep<GraphPubState>[]>> {
  return {
    writer1: [
      {
        actorId: 'writer1',
        stepId: 'w1.read',
        syncPoint: 'read-gen',
        execute: (s) => {
          s.w1ReadGen = s.publishedGen
        },
      },
      {
        actorId: 'writer1',
        stepId: 'w1.publish',
        syncPoint: 'cas-publish',
        execute: (s) => {
          if (!atomicCas || s.publishedGen === s.w1ReadGen) {
            s.publishedGen = s.w1ReadGen + 1
            s.committedWrites++
          }
        },
      },
    ],
    writer2: [
      {
        actorId: 'writer2',
        stepId: 'w2.read',
        syncPoint: 'read-gen',
        execute: (s) => {
          s.w2ReadGen = s.publishedGen
        },
      },
      {
        actorId: 'writer2',
        stepId: 'w2.publish',
        syncPoint: 'cas-publish',
        execute: (s) => {
          if (!atomicCas || s.publishedGen === s.w2ReadGen) {
            s.publishedGen = s.w2ReadGen + 1
            s.committedWrites++
          }
        },
      },
    ],
  }
}

const checkNoLostUpdate = (s: GraphPubState) =>
  s.publishedGen === s.committedWrites
    ? { ok: true as const }
    : {
        ok: false as const,
        signature: 'LOST_PUBLICATION_UPDATE',
        detail: `publishedGen=${s.publishedGen} != committedWrites=${s.committedWrites}`,
      }

describe('TV-26 reproducible concurrency schedule exploration & barrier replay', () => {
  test.each(['rust-loom', 'go-synctest', 'erlang-concuerror', 'elixir-beam'] as const)('does not substitute a TypeScript model for unavailable %s', runtime => {
    let callbacks = 0
    const unexpected = (): never => { callbacks++; throw new Error('Unsupported runtime executed a TypeScript callback') }
    const report = exploreConcurrencySchedules({
      propertyId: 'native-runtime-identity', runtime,
      actors: { worker: [{ actorId: 'worker', stepId: 'step', syncPoint: 'point', execute: unexpected }] },
      createInitialState: unexpected, checkInvariant: unexpected,
    })
    expect(report.outcome).toBe('inconclusive')
    expect(report.exploredSchedules).toBe(0)
    expect(report.witness).toBeUndefined()
    expect(report.notice).toContain('unavailable')
    expect(callbacks).toBe(0)
  })

  test.each([NaN, Infinity, -1, 0, 1.5])('rejects invalid schedule budgets without executing callbacks: %s', maxSchedules => {
    let callbacks = 0
    const unexpected = (): never => { callbacks++; throw new Error('Invalid budget executed callbacks') }
    const report = exploreConcurrencySchedules({
      propertyId: 'bounded-schedule-search', maxSchedules,
      actors: { worker: [{ actorId: 'worker', stepId: 'step', syncPoint: 'point', execute: unexpected }] },
      createInitialState: unexpected, checkInvariant: unexpected,
    })
    expect(report.outcome).toBe('inconclusive')
    expect(report.exploredSchedules).toBe(0)
    expect(callbacks).toBe(0)
  })

  test('empty and unreachable schedules cannot pass', () => {
    const actorSets: Record<string, readonly ScheduledStep<Record<string, never>>[]>[] = [
      {},
      { worker: [{ actorId: 'worker', stepId: 'step', syncPoint: 'point', afterStepIds: ['missing'], execute: () => {} }] },
    ]
    for (const actors of actorSets) {
      const report = exploreConcurrencySchedules({
        propertyId: 'nonvacuous-schedules', actors,
        createInitialState: () => ({}), checkInvariant: () => ({ ok: true }),
      })
      expect(report.outcome).toBe('inconclusive')
      expect(report.exploredSchedules).toBe(0)
      expect(report.witness).toBeUndefined()
    }
  })

  test('empty exact replay cannot produce repair evidence or invoke callbacks', () => {
    let callbacks = 0
    const unexpected = (): never => { callbacks++; throw new Error('Empty replay executed callbacks') }
    expect(replayExactConcurrencySchedule({
      requiredOrder: [], actualOrder: [], stepsById: new Map(),
      createInitialState: unexpected, checkInvariant: unexpected,
    })).toMatchObject({ ok: false, code: 'SCHEDULE_MISMATCH' })
    expect(callbacks).toBe(0)
  })

  test('completing exactly the schedule budget is not truncation', () => {
    const report = exploreConcurrencySchedules({
      propertyId: 'exact-budget', maxSchedules: 2,
      actors: {
        a: [{ actorId: 'a', stepId: 'a', syncPoint: 'a', execute: () => {} }],
        b: [{ actorId: 'b', stepId: 'b', syncPoint: 'b', execute: () => {} }],
      },
      createInitialState: () => ({}), checkInvariant: () => ({ ok: true }),
    })
    expect(report.exploredSchedules).toBe(2)
    expect(report.truncated).toBe(false)
    expect(report.outcome).toBe('pass')
  })

  test('finds failing publication race schedule and nearby safe schedule, and verifies repair on exact failing schedule', () => {
    const buggyActors = makePublicationActors(false)
    const report = exploreConcurrencySchedules({
      propertyId: 'graph-publication-no-lost-update',
      runtime: 'deterministic-barrier-driver',
      actors: buggyActors,
      createInitialState: () => ({ publishedGen: 0, w1ReadGen: 0, w2ReadGen: 0, committedWrites: 0 }),
      checkInvariant: checkNoLostUpdate,
      maxSchedules: 64,
    })

    expect(report.outcome).toBe('fail')
    expect(report.exhaustive).toBe(false)
    expect(report.failingSchedule).toBeDefined()
    expect(report.nearbySafeSchedule).toBeDefined()
    expect(report.failingSchedule?.failureSignature).toBe('LOST_PUBLICATION_UPDATE')
    expect(report.witness?.producerKind).toBe('concurrency-schedule')

    // Clean run on a DIFFERENT schedule cannot clear the original failing schedule
    const fixedActors = makePublicationActors(true)
    const fixedStepsById = new Map(
      [...fixedActors.writer1!, ...fixedActors.writer2!].map((s) => [s.stepId, s]),
    )
    const wrongOrderReplay = replayExactConcurrencySchedule({
      requiredOrder: report.failingSchedule!.orderedStepIds,
      actualOrder: report.nearbySafeSchedule!.orderedStepIds,
      stepsById: fixedStepsById,
      createInitialState: () => ({ publishedGen: 0, w1ReadGen: 0, w2ReadGen: 0, committedWrites: 0 }),
      checkInvariant: checkNoLostUpdate,
    })
    expect(wrongOrderReplay.ok).toBe(false)
    if (!wrongOrderReplay.ok) expect(wrongOrderReplay.code).toBe('SCHEDULE_MISMATCH')

    // Replaying the EXACT failing schedule on the repaired atomic-CAS implementation passes
    const exactReplay = replayExactConcurrencySchedule({
      requiredOrder: report.failingSchedule!.orderedStepIds,
      actualOrder: report.failingSchedule!.orderedStepIds,
      stepsById: fixedStepsById,
      createInitialState: () => ({ publishedGen: 0, w1ReadGen: 0, w2ReadGen: 0, committedWrites: 0 }),
      checkInvariant: checkNoLostUpdate,
    })
    expect(exactReplay.ok).toBe(true)
    if (exactReplay.ok) expect(exactReplay.passed).toBe(true)

    // Full exploration of repaired implementation passes all modeled schedules
    const repairedReport = exploreConcurrencySchedules({
      propertyId: 'graph-publication-no-lost-update',
      runtime: 'deterministic-barrier-driver',
      actors: fixedActors,
      createInitialState: () => ({ publishedGen: 0, w1ReadGen: 0, w2ReadGen: 0, committedWrites: 0 }),
      checkInvariant: checkNoLostUpdate,
      maxSchedules: 64,
    })
    expect(repairedReport.outcome).toBe('pass')
  })

  test('truncation and unmodeled operations stay inconclusive and never claim exhaustive coverage', () => {
    const fixedActors = makePublicationActors(true)
    const truncated = exploreConcurrencySchedules({
      propertyId: 'truncated-race-check',
      runtime: 'deterministic-barrier-driver',
      actors: fixedActors,
      createInitialState: () => ({ publishedGen: 0, w1ReadGen: 0, w2ReadGen: 0, committedWrites: 0 }),
      checkInvariant: checkNoLostUpdate,
      maxSchedules: 2, // 6 total interleavings exist, so 2 truncates
    })
    expect(truncated.truncated).toBe(true)
    expect(truncated.outcome).toBe('inconclusive')

    const unmodeled = exploreConcurrencySchedules({
      propertyId: 'unmodeled-syscall-check',
      runtime: 'deterministic-barrier-driver',
      actors: fixedActors,
      createInitialState: () => ({ publishedGen: 0, w1ReadGen: 0, w2ReadGen: 0, committedWrites: 0 }),
      checkInvariant: checkNoLostUpdate,
      maxSchedules: 64,
      unmodeledOperations: ['os:cmd/1 external NIF'],
    })
    expect(unmodeled.outcome).toBe('inconclusive')
    expect(unmodeled.unmodeledOperations).toContain('os:cmd/1 external NIF')
  })
})
