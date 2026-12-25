import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'

import {
  VERIFICATION_WITNESS_SCHEMA_VERSION,
  type PortableWitness,
  type WitnessSourceLink,
} from '@codebuff/common/types/verification-witness'

export type TemporalEventMapping = Readonly<{
  eventId: string
  actionName: string
  actor: string
  payload: Readonly<Record<string, unknown>>
  sourceLink?: WitnessSourceLink
}>

export type TemporalTransition<TState> = Readonly<{
  name: string
  nextStates: (state: TState) => readonly Readonly<{ next: TState; actionArgs?: Readonly<Record<string, unknown>> }>[]
}>

export type TemporalModelSpec<TState> = Readonly<{
  specId: string
  /** Optional TLA+/PlusCal source text hashed into the run receipt. */
  tlaSource?: string
  generatedTlaSource?: string
  initialStates: () => readonly TState[]
  serializeState: (state: TState) => string
  transitions: readonly TemporalTransition<TState>[]
  invariants: readonly Readonly<{ id: string; check: (state: TState) => boolean }>[]
  /** Optional liveness/progress predicate checked for non-progress cycles under weak fairness. */
  progressPredicate?: Readonly<{ id: string; isGood: (state: TState) => boolean }>
  /** Explicit environment assumptions (e.g. "at-least-once delivery", "bounded lease TTL"). */
  assumptions: readonly string[]
}>

export type TemporalCheckBounds = Readonly<{
  maxStates: number
  maxDepth: number
  checkDeadlock?: boolean
  checkLiveness?: boolean
}>

export type TemporalCounterexampleStep = Readonly<{
  stepIndex: number
  action: string
  args: Readonly<Record<string, unknown>>
  stateKey: string
}>

export type TemporalModelCheckReport = Readonly<{
  specId: string
  sourceSha256?: string
  generatedSha256?: string
  vacuous: boolean
  exploredStates: number
  exploredTransitions: number
  exhaustedBounds: boolean
  safetyOutcome: 'pass' | 'violated' | 'vacuous' | 'inconclusive'
  deadlockOutcome: 'pass' | 'violated' | 'disabled' | 'inconclusive'
  livenessOutcome: 'pass' | 'violated-cycle' | 'disabled' | 'inconclusive'
  violatedPropertyId?: string
  counterexamplePrefix: readonly TemporalCounterexampleStep[]
  counterexampleCycleStart?: number
  assumptions: readonly string[]
  witness?: PortableWitness
  notice: string
}>

export type TraceValidationReport = Readonly<{
  specId: string
  valid: boolean
  status: 'conforming-finite-trace' | 'illegal-transition' | 'dropped-event' | 'unsupported-mapping' | 'impossible-initial-state'
  checkedEvents: number
  stutteringSteps: number
  failingEventIndex?: number
  failingEventId?: string
  reason: string
  /** Finite trace conformance NEVER establishes universal liveness. */
  establishesUniversalLiveness: false
}>

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

/**
 * Probe optional external TLC (TLA+ model checker) availability without auto-installing.
 */
export function checkTlcAvailability(
  javaBin = 'java',
  tla2ToolsJar?: string,
): { available: true; version: string } | { available: false; reason: string } {
  if (!tla2ToolsJar) {
    return {
      available: false,
      reason: 'No TLA+ tla2tools.jar path configured; external TLC is unavailable.',
    }
  }
  try {
    const out = execFileSync(javaBin, ['-cp', tla2ToolsJar, 'tlc2.TLC', '-help'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const first = out.split(/\r?\n/).find((l) => l.trim().length > 0) ?? 'TLC'
    return { available: true, version: first.trim() }
  } catch {
    return {
      available: false,
      reason: `External TLC (${javaBin} -cp ${tla2ToolsJar}) is unavailable on this host.`,
    }
  }
}

/**
 * TV-25 bounded temporal model checker (BFS safety + deadlock + non-vacuity + cycle liveness).
 * Separates safety, deadlock, and liveness outcomes, detects impossible initial states (vacuity)
 * and bound exhaustion, and emits a TV-32 PortableWitness for counterexamples.
 */
export function checkTemporalModel<TState>(
  spec: TemporalModelSpec<TState>,
  bounds: TemporalCheckBounds,
): TemporalModelCheckReport {
  const sourceSha256 = spec.tlaSource ? sha256(spec.tlaSource) : undefined
  const generatedSha256 = spec.generatedTlaSource ? sha256(spec.generatedTlaSource) : undefined
  const initials = spec.initialStates()

  if (initials.length === 0) {
    return Object.freeze({
      specId: spec.specId,
      ...(sourceSha256 ? { sourceSha256 } : {}),
      ...(generatedSha256 ? { generatedSha256 } : {}),
      vacuous: true,
      exploredStates: 0,
      exploredTransitions: 0,
      exhaustedBounds: false,
      safetyOutcome: 'vacuous',
      deadlockOutcome: bounds.checkDeadlock ? 'inconclusive' : 'disabled',
      livenessOutcome: bounds.checkLiveness ? 'inconclusive' : 'disabled',
      counterexamplePrefix: Object.freeze([]),
      assumptions: spec.assumptions,
      notice: 'Impossible initial state: model has zero valid initial states (vacuous specification).',
    })
  }

  type Node = {
    state: TState
    key: string
    depth: number
    trace: readonly TemporalCounterexampleStep[]
  }

  const visited = new Map<string, Node>()
  const edges = new Map<string, { action: string; args: Readonly<Record<string, unknown>>; to: string }[]>()
  const queue: Node[] = []
  let exploredTransitions = 0
  let exhaustedBounds = false

  for (const init of initials) {
    const key = spec.serializeState(init)
    if (visited.has(key)) continue
    const node: Node = {
      state: init,
      key,
      depth: 0,
      trace: Object.freeze([
        Object.freeze({ stepIndex: 0, action: 'Init', args: Object.freeze({}), stateKey: key }),
      ]),
    }
    visited.set(key, node)
    queue.push(node)

    for (const inv of spec.invariants) {
      if (!inv.check(init)) {
        return buildViolationReport({
          spec,
          sourceSha256,
          generatedSha256,
          exploredStates: visited.size,
          exploredTransitions,
          exhaustedBounds: false,
          kind: 'safety',
          propertyId: inv.id,
          prefix: node.trace,
          bounds,
        })
      }
    }
  }

  let head = 0
  while (head < queue.length) {
    const current = queue[head++]!
    if (current.depth >= bounds.maxDepth) {
      exhaustedBounds = true
      continue
    }

    const outgoing: { action: string; args: Readonly<Record<string, unknown>>; to: string }[] = []
    for (const tr of spec.transitions) {
      for (const step of tr.nextStates(current.state)) {
        exploredTransitions++
        const nextKey = spec.serializeState(step.next)
        const args = Object.freeze({ ...(step.actionArgs ?? {}) })
        outgoing.push({ action: tr.name, args, to: nextKey })

        if (!visited.has(nextKey)) {
          if (visited.size >= bounds.maxStates) {
            exhaustedBounds = true
            continue
          }
          const nextTrace = Object.freeze([
            ...current.trace,
            Object.freeze({
              stepIndex: current.trace.length,
              action: tr.name,
              args,
              stateKey: nextKey,
            }),
          ])
          const nextNode: Node = {
            state: step.next,
            key: nextKey,
            depth: current.depth + 1,
            trace: nextTrace,
          }
          visited.set(nextKey, nextNode)
          queue.push(nextNode)

          for (const inv of spec.invariants) {
            if (!inv.check(step.next)) {
              return buildViolationReport({
                spec,
                sourceSha256,
                generatedSha256,
                exploredStates: visited.size,
                exploredTransitions,
                exhaustedBounds,
                kind: 'safety',
                propertyId: inv.id,
                prefix: nextTrace,
                bounds,
              })
            }
          }
        }
      }
    }
    edges.set(current.key, outgoing)

    if (bounds.checkDeadlock && outgoing.length === 0) {
      return buildViolationReport({
        spec,
        sourceSha256,
        generatedSha256,
        exploredStates: visited.size,
        exploredTransitions,
        exhaustedBounds,
        kind: 'deadlock',
        propertyId: 'no-deadlock',
        prefix: current.trace,
        bounds,
      })
    }
  }

  // Liveness check: search for a reachable cycle where progressPredicate.isGood is never true (starvation cycle)
  let livenessOutcome: TemporalModelCheckReport['livenessOutcome'] = bounds.checkLiveness
    ? exhaustedBounds
      ? 'inconclusive'
      : 'pass'
    : 'disabled'

  if (bounds.checkLiveness && spec.progressPredicate) {
    const prog = spec.progressPredicate
    for (const node of visited.values()) {
      if (prog.isGood(node.state)) continue
      // DFS from node.key staying strictly within !isGood states to detect a cycle back to node.key
      const seen = new Set<string>()
      const stack: { key: string; path: TemporalCounterexampleStep[] }[] = [
        { key: node.key, path: [] },
      ]
      while (stack.length > 0) {
        const cur = stack.pop()!
        for (const e of edges.get(cur.key) ?? []) {
          const targetNode = visited.get(e.to)
          if (!targetNode || prog.isGood(targetNode.state)) continue
          const step: TemporalCounterexampleStep = Object.freeze({
            stepIndex: node.trace.length + cur.path.length,
            action: e.action,
            args: e.args,
            stateKey: e.to,
          })
          if (e.to === node.key) {
            const fullTrace = Object.freeze([...node.trace, ...cur.path, step])
            return buildViolationReport({
              spec,
              sourceSha256,
              generatedSha256,
              exploredStates: visited.size,
              exploredTransitions,
              exhaustedBounds,
              kind: 'liveness',
              propertyId: prog.id,
              prefix: fullTrace,
              cycleStart: node.trace.length - 1,
              bounds,
            })
          }
          if (!seen.has(e.to)) {
            seen.add(e.to)
            stack.push({ key: e.to, path: [...cur.path, step] })
          }
        }
      }
    }
  }

  return Object.freeze({
    specId: spec.specId,
    ...(sourceSha256 ? { sourceSha256 } : {}),
    ...(generatedSha256 ? { generatedSha256 } : {}),
    vacuous: false,
    exploredStates: visited.size,
    exploredTransitions,
    exhaustedBounds,
    safetyOutcome: exhaustedBounds ? 'inconclusive' : 'pass',
    deadlockOutcome: bounds.checkDeadlock ? (exhaustedBounds ? 'inconclusive' : 'pass') : 'disabled',
    livenessOutcome,
    counterexamplePrefix: Object.freeze([]),
    assumptions: spec.assumptions,
    notice: exhaustedBounds
      ? `Exploration reached configured bounds (states=${visited.size}/${bounds.maxStates}, depth=${bounds.maxDepth}); no violation found within bounds (incomplete).`
      : `Explored ${visited.size} state(s) and ${exploredTransitions} transition(s) completely within model bounds with zero violations.`,
  })
}

function buildViolationReport<TState>(input: {
  spec: TemporalModelSpec<TState>
  sourceSha256?: string
  generatedSha256?: string
  exploredStates: number
  exploredTransitions: number
  exhaustedBounds: boolean
  kind: 'safety' | 'deadlock' | 'liveness'
  propertyId: string
  prefix: readonly TemporalCounterexampleStep[]
  cycleStart?: number
  bounds: TemporalCheckBounds
}): TemporalModelCheckReport {
  const witness: PortableWitness = Object.freeze({
    schemaVersion: VERIFICATION_WITNESS_SCHEMA_VERSION,
    witnessId: `tla-${randomUUID().slice(0, 8)}`,
    producerKind: 'temporal-model',
    propertyId: input.propertyId,
    sourceLinks: Object.freeze([]),
    initialState: Object.freeze({ stateKey: input.prefix[0]?.stateKey ?? '' }),
    actions: Object.freeze(
      input.prefix.slice(1).map((step, idx) =>
        Object.freeze({
          stepIndex: idx,
          op: step.action,
          args: step.args,
        }),
      ),
    ),
    bounds: Object.freeze({
      maxStates: input.bounds.maxStates,
      maxDepth: input.bounds.maxDepth,
    }),
    environment: Object.freeze({ specId: input.spec.specId }),
    oracleSource: 'reviewed-spec',
    expectedBehavior: `Temporal ${input.kind} property "${input.propertyId}" must hold under spec "${input.spec.specId}".`,
    failureSignature: `TEMPORAL:${input.kind.toUpperCase()}:${input.propertyId}`,
    recordedAt: new Date().toISOString(),
  })

  return Object.freeze({
    specId: input.spec.specId,
    ...(input.sourceSha256 ? { sourceSha256: input.sourceSha256 } : {}),
    ...(input.generatedSha256 ? { generatedSha256: input.generatedSha256 } : {}),
    vacuous: false,
    exploredStates: input.exploredStates,
    exploredTransitions: input.exploredTransitions,
    exhaustedBounds: input.exhaustedBounds,
    safetyOutcome: input.kind === 'safety' ? 'violated' : 'pass',
    deadlockOutcome:
      input.kind === 'deadlock'
        ? 'violated'
        : input.bounds.checkDeadlock
          ? 'pass'
          : 'disabled',
    livenessOutcome:
      input.kind === 'liveness'
        ? 'violated-cycle'
        : input.bounds.checkLiveness
          ? 'pass'
          : 'disabled',
    violatedPropertyId: input.propertyId,
    counterexamplePrefix: input.prefix,
    ...(input.cycleStart !== undefined ? { counterexampleCycleStart: input.cycleStart } : {}),
    assumptions: input.spec.assumptions,
    witness,
    notice: `Temporal ${input.kind} violation for "${input.propertyId}" after ${input.prefix.length - 1} step(s).`,
  })
}

/**
 * TV-25 host trace validator against a TemporalModelSpec.
 * Verifies event IDs, sequence continuity (detecting dropped events), allowed stuttering,
 * unsupported action mappings, and state-transition legality.
 * Explicitly sets `establishesUniversalLiveness: false`.
 */
export function validateHostTraceAgainstSpec<TState>(input: {
  spec: TemporalModelSpec<TState>
  initialState: TState
  events: readonly Readonly<{
    seq: number
    eventId: string
    action: string
    observedState: TState
  }>[]
  allowStuttering?: boolean
}): TraceValidationReport {
  const { spec, events } = input
  const validInitialKeys = new Set(spec.initialStates().map((s) => spec.serializeState(s)))
  const initKey = spec.serializeState(input.initialState)
  if (!validInitialKeys.has(initKey)) {
    return Object.freeze({
      specId: spec.specId,
      valid: false,
      status: 'impossible-initial-state',
      checkedEvents: 0,
      stutteringSteps: 0,
      reason: `Observed initial state "${initKey}" is not permitted by spec "${spec.specId}".`,
      establishesUniversalLiveness: false,
    })
  }

  const transitionByName = new Map(spec.transitions.map((t) => [t.name, t]))
  let current = input.initialState
  let currentKey = initKey
  let stutteringSteps = 0

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!
    // Detect dropped events via monotonic sequence gap
    if (i > 0 && ev.seq !== events[i - 1]!.seq + 1) {
      return Object.freeze({
        specId: spec.specId,
        valid: false,
        status: 'dropped-event',
        checkedEvents: i,
        stutteringSteps,
        failingEventIndex: i,
        failingEventId: ev.eventId,
        reason: `Dropped event detected: expected seq ${events[i - 1]!.seq + 1}, got ${ev.seq}.`,
        establishesUniversalLiveness: false,
      })
    }

    const nextKey = spec.serializeState(ev.observedState)
    if (ev.action === 'Stutter' || (input.allowStuttering !== false && nextKey === currentKey && !transitionByName.has(ev.action))) {
      stutteringSteps++
      continue
    }

    const tr = transitionByName.get(ev.action)
    if (!tr) {
      return Object.freeze({
        specId: spec.specId,
        valid: false,
        status: 'unsupported-mapping',
        checkedEvents: i,
        stutteringSteps,
        failingEventIndex: i,
        failingEventId: ev.eventId,
        reason: `Unmapped host event action "${ev.action}" (modeling gap).`,
        establishesUniversalLiveness: false,
      })
    }

    const allowedNext = new Set(tr.nextStates(current).map((s) => spec.serializeState(s.next)))
    if (!allowedNext.has(nextKey)) {
      return Object.freeze({
        specId: spec.specId,
        valid: false,
        status: 'illegal-transition',
        checkedEvents: i,
        stutteringSteps,
        failingEventIndex: i,
        failingEventId: ev.eventId,
        reason: `Illegal transition "${ev.action}" from "${currentKey}" to "${nextKey}".`,
        establishesUniversalLiveness: false,
      })
    }

    current = ev.observedState
    currentKey = nextKey
  }

  return Object.freeze({
    specId: spec.specId,
    valid: true,
    status: 'conforming-finite-trace',
    checkedEvents: events.length,
    stutteringSteps,
    reason: `All ${events.length} trace event(s) conform to spec "${spec.specId}" (finite trace; does not establish universal liveness).`,
    establishesUniversalLiveness: false,
  })
}

/**
 * Reusable TV-25 worker-lease & duplicate-effect protocol model
 * (used by both internal Openbuff ownership/publication protocols and the scheduler benchmark).
 */
export type WorkerLeaseState = Readonly<{
  leaseOwner: 'none' | 'w1' | 'w2'
  leaseEpoch: number
  w1HoldingEpoch: number | null
  w2HoldingEpoch: number | null
  effectsCommitted: number
}>

export function createWorkerLeaseProtocolSpec(options: {
  /** If false, models the seeded bug where a stale owner can commit a duplicate effect after lease expiry. */
  enforceAtomicIdempotency: boolean
}): TemporalModelSpec<WorkerLeaseState> {
  return {
    specId: options.enforceAtomicIdempotency
      ? 'worker-lease-idempotent-v1'
      : 'worker-lease-buggy-v1',
    initialStates: () => [
      {
        leaseOwner: 'none',
        leaseEpoch: 0,
        w1HoldingEpoch: null,
        w2HoldingEpoch: null,
        effectsCommitted: 0,
      },
    ],
    serializeState: (s) =>
      `${s.leaseOwner}|e=${s.leaseEpoch}|w1=${s.w1HoldingEpoch ?? '-'}|w2=${s.w2HoldingEpoch ?? '-'}|eff=${s.effectsCommitted}`,
    assumptions: [
      'At-least-once job delivery',
      'Worker may pause after acquiring lease while lease expires',
      options.enforceAtomicIdempotency
        ? 'Effect sink enforces atomic idempotency key per job'
        : 'Effect sink has no idempotency guard',
    ],
    invariants: [
      {
        id: 'at-most-one-effect',
        check: (s) => s.effectsCommitted <= 1,
      },
    ],
    progressPredicate: {
      id: 'job-eventually-completes',
      isGood: (s) => s.effectsCommitted === 1,
    },
    transitions: [
      {
        name: 'ClaimW1',
        nextStates: (s) =>
          s.leaseOwner === 'none' && s.effectsCommitted === 0
            ? [
                {
                  next: {
                    ...s,
                    leaseOwner: 'w1',
                    leaseEpoch: s.leaseEpoch + 1,
                    w1HoldingEpoch: s.leaseEpoch + 1,
                  },
                  actionArgs: { worker: 'w1', epoch: s.leaseEpoch + 1 },
                },
              ]
            : [],
      },
      {
        name: 'ExpireLease',
        nextStates: (s) =>
          s.leaseOwner !== 'none'
            ? [
                {
                  next: { ...s, leaseOwner: 'none' },
                  actionArgs: { previousOwner: s.leaseOwner },
                },
              ]
            : [],
      },
      {
        name: 'ClaimW2',
        nextStates: (s) =>
          s.leaseOwner === 'none' && s.effectsCommitted === 0
            ? [
                {
                  next: {
                    ...s,
                    leaseOwner: 'w2',
                    leaseEpoch: s.leaseEpoch + 1,
                    w2HoldingEpoch: s.leaseEpoch + 1,
                  },
                  actionArgs: { worker: 'w2', epoch: s.leaseEpoch + 1 },
                },
              ]
            : [],
      },
      {
        name: 'CommitEffectW1',
        nextStates: (s) => {
          if (s.w1HoldingEpoch === null) return []
          if (options.enforceAtomicIdempotency) {
            if (s.effectsCommitted >= 1 || s.leaseOwner !== 'w1') return []
          }
          return [
            {
              next: {
                ...s,
                w1HoldingEpoch: null,
                leaseOwner: s.leaseOwner === 'w1' ? 'none' : s.leaseOwner,
                effectsCommitted: s.effectsCommitted + 1,
              },
              actionArgs: { worker: 'w1', epoch: s.w1HoldingEpoch },
            },
          ]
        },
      },
      {
        name: 'CommitEffectW2',
        nextStates: (s) => {
          if (s.w2HoldingEpoch === null) return []
          if (options.enforceAtomicIdempotency) {
            if (s.effectsCommitted >= 1 || s.leaseOwner !== 'w2') return []
          }
          return [
            {
              next: {
                ...s,
                w2HoldingEpoch: null,
                leaseOwner: s.leaseOwner === 'w2' ? 'none' : s.leaseOwner,
                effectsCommitted: s.effectsCommitted + 1,
              },
              actionArgs: { worker: 'w2', epoch: s.w2HoldingEpoch },
            },
          ]
        },
      },
    ],
  }
}
