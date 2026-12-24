import { describe, expect, test } from 'bun:test'

import {
  checkTemporalModel,
  checkTlcAvailability,
  createWorkerLeaseProtocolSpec,
  validateHostTraceAgainstSpec,
  type TemporalModelSpec,
} from '../temporal-model-checker'

describe('TV-25 temporal model checker & host trace validation', () => {
  test('worker-lease protocol finds duplicate-effect violation on buggy spec and passes safety on repaired atomic-idempotency spec', () => {
    const buggy = createWorkerLeaseProtocolSpec({ enforceAtomicIdempotency: false })
    const buggyReport = checkTemporalModel(buggy, {
      maxStates: 500,
      maxDepth: 10,
      checkDeadlock: false,
      checkLiveness: false,
    })

    expect(buggyReport.safetyOutcome).toBe('violated')
    expect(buggyReport.violatedPropertyId).toBe('at-most-one-effect')
    expect(buggyReport.counterexamplePrefix.length).toBeGreaterThanOrEqual(5)
    expect(buggyReport.witness?.producerKind).toBe('temporal-model')
    expect(buggyReport.witness?.failureSignature).toBe('TEMPORAL:SAFETY:at-most-one-effect')

    const fixed = createWorkerLeaseProtocolSpec({ enforceAtomicIdempotency: true })
    const fixedReport = checkTemporalModel(fixed, {
      maxStates: 500,
      maxDepth: 6,
      checkDeadlock: false,
      checkLiveness: false,
    })
    // Safety holds within bounded depth (leaseEpoch grows unboundedly on repeated expire/claim so bounds exhaust)
    expect(fixedReport.safetyOutcome).not.toBe('violated')
    expect(fixedReport.violatedPropertyId).toBeUndefined()
  })

  test('detects starvation cycle (liveness), impossible initial state (vacuity), and bound exhaustion', () => {
    // 1. Starvation cycle: state toggles waiting <-> retrying without ever reaching done
    const starvingSpec: TemporalModelSpec<'waiting' | 'retrying' | 'done'> = {
      specId: 'starvation-demo',
      initialStates: () => ['waiting'],
      serializeState: (s) => s,
      assumptions: ['Unfair scheduler'],
      invariants: [{ id: 'valid-state', check: () => true }],
      progressPredicate: { id: 'eventually-done', isGood: (s) => s === 'done' },
      transitions: [
        {
          name: 'Retry',
          nextStates: (s) => (s === 'waiting' ? [{ next: 'retrying' }] : [{ next: 'waiting' }]),
        },
      ],
    }
    const liveReport = checkTemporalModel(starvingSpec, {
      maxStates: 20,
      maxDepth: 10,
      checkLiveness: true,
    })
    expect(liveReport.safetyOutcome).toBe('pass')
    expect(liveReport.livenessOutcome).toBe('violated-cycle')
    expect(liveReport.violatedPropertyId).toBe('eventually-done')
    expect(liveReport.counterexampleCycleStart).toBeDefined()

    // 2. Vacuous model (impossible initial state)
    const vacuousSpec: TemporalModelSpec<number> = {
      specId: 'vacuous-demo',
      initialStates: () => [],
      serializeState: String,
      assumptions: [],
      invariants: [],
      transitions: [],
    }
    const vacReport = checkTemporalModel(vacuousSpec, { maxStates: 10, maxDepth: 5 })
    expect(vacReport.vacuous).toBe(true)
    expect(vacReport.safetyOutcome).toBe('vacuous')

    // 3. Exhausted exploration bounds -> inconclusive (never claims unbounded safety)
    const unboundedSpec: TemporalModelSpec<number> = {
      specId: 'unbounded-counter',
      initialStates: () => [0],
      serializeState: String,
      assumptions: [],
      invariants: [{ id: 'non-negative', check: (n) => n >= 0 }],
      transitions: [{ name: 'Inc', nextStates: (n) => [{ next: n + 1 }] }],
    }
    const boundedReport = checkTemporalModel(unboundedSpec, { maxStates: 5, maxDepth: 20 })
    expect(boundedReport.exhaustedBounds).toBe(true)
    expect(boundedReport.safetyOutcome).toBe('inconclusive')
  })

  test('validates good/bad host traces including stuttering, dropped event, illegal transition, and unsupported mapping', () => {
    const spec = createWorkerLeaseProtocolSpec({ enforceAtomicIdempotency: true })
    const s0 = spec.initialStates()[0]!
    const s1 = { ...s0, leaseOwner: 'w1' as const, leaseEpoch: 1, w1HoldingEpoch: 1 }
    const s2 = { ...s1, leaseOwner: 'none' as const, w1HoldingEpoch: null, effectsCommitted: 1 }

    // Conforming finite trace with stuttering
    const good = validateHostTraceAgainstSpec({
      spec,
      initialState: s0,
      events: [
        { seq: 1, eventId: 'e1', action: 'ClaimW1', observedState: s1 },
        { seq: 2, eventId: 'e2', action: 'Stutter', observedState: s1 },
        { seq: 3, eventId: 'e3', action: 'CommitEffectW1', observedState: s2 },
      ],
    })
    expect(good.valid).toBe(true)
    expect(good.status).toBe('conforming-finite-trace')
    expect(good.stutteringSteps).toBe(1)
    expect(good.establishesUniversalLiveness).toBe(false)

    // Dropped event (seq jumps 1 -> 3)
    const dropped = validateHostTraceAgainstSpec({
      spec,
      initialState: s0,
      events: [
        { seq: 1, eventId: 'e1', action: 'ClaimW1', observedState: s1 },
        { seq: 3, eventId: 'e3', action: 'CommitEffectW1', observedState: s2 },
      ],
    })
    expect(dropped.valid).toBe(false)
    expect(dropped.status).toBe('dropped-event')

    // Illegal transition (duplicate commit violates atomic-idempotency spec)
    const illegal = validateHostTraceAgainstSpec({
      spec,
      initialState: s0,
      events: [
        { seq: 1, eventId: 'e1', action: 'ClaimW1', observedState: s1 },
        { seq: 2, eventId: 'e2', action: 'CommitEffectW1', observedState: { ...s2, effectsCommitted: 2 } },
      ],
    })
    expect(illegal.valid).toBe(false)
    expect(illegal.status).toBe('illegal-transition')

    // Unsupported mapping
    const unmapped = validateHostTraceAgainstSpec({
      spec,
      initialState: s0,
      events: [{ seq: 1, eventId: 'e1', action: 'UnknownHostEvent', observedState: s1 }],
    })
    expect(unmapped.valid).toBe(false)
    expect(unmapped.status).toBe('unsupported-mapping')
  })

  test('external TLC probe reports unavailable when tla2tools.jar is not configured', () => {
    const probe = checkTlcAvailability('java', undefined)
    expect(probe.available).toBe(false)
  })
})
