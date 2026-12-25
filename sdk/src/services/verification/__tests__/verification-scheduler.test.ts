import { describe, expect, test } from 'bun:test'
import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'
import {
  runVerificationSchedule,
  type ScheduledVerificationJob,
} from '../verification-scheduler'

const result = (overrides: Partial<VerificationResult> = {}): VerificationResult => ({
  schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  resultId: 'r', planId: 'p', adapterId: 'rust-cargo', adapterVersion: '1',
  toolchainVersion: 'rustc 1.85', projectRoot: '/repo', scope: '.', inputManifestHash: 'a'.repeat(64),
  outcome: 'pass', freshness: 'fresh', claimKind: 'check', parserComplete: true,
  payload: { kind: 'diagnostics', items: [], truncated: false }, evidenceRefs: [], ...overrides,
})
const budgets = { wallClockMs: 5_000, maxConcurrentChecks: 3, maxProcesses: 20 }
const job = (jobId: string, overrides: Partial<ScheduledVerificationJob> = {}): ScheduledVerificationJob => ({
  jobId, candidateId: 'candidate', tier: 'cheap', execute: async () => result(), ...overrides,
})
const deferred = () => {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

describe('TV04 verification scheduler correctness', () => {
  test('waits for same-tier forward dependencies rather than prematurely blocking', async () => {
    const order: string[] = []
    const execute = (id: string) => async () => { order.push(id); return result() }
    const run = await runVerificationSchedule({ budgets, jobs: [
      job('a', { dependsOn: ['z'], execute: execute('a') }),
      job('z', { execute: execute('z') }),
    ] })
    expect(order).toEqual(['z', 'a'])
    expect(run.outcomes.a!.status).toBe('completed')
    expect(run.processesUsed).toBe(2)
  })

  test('supports exclusive prerequisites and dependencies across tier barriers', async () => {
    const order: string[] = []
    const execute = (id: string) => async () => { order.push(id); return result() }
    const run = await runVerificationSchedule({ budgets, jobs: [
      job('a', { dependsOn: ['b'], execute: execute('a') }),
      job('b', { tier: 'expensive', dependsOn: ['c'], execute: execute('b') }),
      job('c', { tier: 'benchmark', execute: execute('c') }),
      job('d', { dependsOn: ['e'], execute: execute('d') }),
      job('e', { exclusive: true, execute: execute('e') }),
    ] })
    expect(order).toEqual(['e', 'd', 'c', 'b', 'a'])
    expect(Object.values(run.outcomes).every((outcome) => outcome.status === 'completed')).toBe(true)
  })

  test('dispatches ready jobs cheap-first, then priority, then ID', async () => {
    const order: string[] = []
    const jobs = [job('z'), job('exp', { tier: 'expensive', priority: -100 }),
      job('b', { priority: -1 }), job('a', { priority: -1 })].map((j) => ({
      ...j, execute: async () => { order.push(j.jobId); return result() },
    }))
    await runVerificationSchedule({ jobs, budgets: { ...budgets, maxConcurrentChecks: 1 } })
    expect(order).toEqual(['a', 'b', 'z', 'exp'])
  })

  test('prunes failed dependencies before inspecting prior receipts or reserving attempts', async () => {
    let calls = 0
    const priorReceipts = Object.defineProperty({}, 'prior', {
      enumerable: true, get: () => { throw new Error('Must not inspect prior') },
    })
    const run = await runVerificationSchedule({ budgets, priorReceipts, jobs: [
      job('a', { dependsOn: ['z'], idempotencyKey: 'prior', execute: async () => { calls++; return result() } }),
      job('z', { execute: async () => result({ outcome: 'fail' }) }),
      job('child', { dependsOn: ['a'] }),
    ] })
    expect(calls).toBe(0)
    expect(run.outcomes.a!.status).toBe('pruned')
    expect(run.outcomes.child!.status).toBe('pruned')
    expect(run.processesUsed).toBe(1)
  })

  test('raw caller prior results prevent replay but never grant current or repeat credit', async () => {
    let calls = 0
    const run = await runVerificationSchedule({ budgets, priorReceipts: { old: result() }, jobs: [
      job('a', { idempotencyKey: 'old', repeatConfirmations: 2,
        execute: async () => { calls++; return result() } }),
      job('b', { dependsOn: ['a'] }),
    ] })
    expect(run.outcomes.a).toMatchObject({ status: 'blocked', attempts: 0, passedAttempts: 0 })
    expect(run.outcomes.a!.terminalReason).toContain('repeat confirmations')
    expect(run.outcomes.b!.status).toBe('pruned')
    expect(calls).toBe(0)
    expect(run.processesUsed).toBe(0)
  })

  test('cancellation precedes prior receipt handling', async () => {
    const controller = new AbortController()
    controller.abort()
    const run = await runVerificationSchedule({ budgets, signal: controller.signal,
      priorReceipts: { old: result() }, jobs: [job('a', { idempotencyKey: 'old' })] })
    expect(run.outcomes.a).toMatchObject({ status: 'interrupted', attempts: 0, passedAttempts: 0 })
    expect(run.interrupted).toBe(true)
    expect(run.processesUsed).toBe(0)
  })

  test('deadline precedes prior receipt handling with an injected elapsed clock', async () => {
    let ticks = 0
    const run = await runVerificationSchedule({ budgets, clock: () => ticks++ === 0 ? 0 : 10_000,
      priorReceipts: { old: result() }, jobs: [job('a', { idempotencyKey: 'old' })] })
    expect(run.outcomes.a!.status).toBe('interrupted')
    expect(run.processesUsed).toBe(0)
  })

  test('wall deadline aborts an in-flight callback and joins cooperative cleanup', async () => {
    let observedAbort = false
    let cleaned = false
    const run = await runVerificationSchedule({ budgets: { ...budgets, wallClockMs: 30 }, jobs: [
      job('a', { execute: async (_attempt, signal) => {
        await new Promise<void>((resolve) => {
          const abort = () => { observedAbort = true; resolve() }
          if (signal.aborted) abort()
          else signal.addEventListener('abort', abort, { once: true })
        })
        await new Promise((resolve) => setTimeout(resolve, 5))
        cleaned = true
        return result()
      } }),
      job('b', { dependsOn: ['a'] }),
    ] })
    expect(observedAbort).toBe(true)
    expect(cleaned).toBe(true)
    expect(run.outcomes.a).toMatchObject({ status: 'interrupted', passedAttempts: 0, attempts: 1 })
    expect(run.outcomes.b!.status).toBe('interrupted')
    expect(run.interrupted).toBe(true)
  })

  test('late success after logical deadline cannot pass or launch repeats', async () => {
    let now = 0
    const run = await runVerificationSchedule({ budgets, clock: () => now, jobs: [
      job('a', { repeatConfirmations: 2, execute: async () => { now = 10_000; return result() } }),
    ] })
    expect(run.outcomes.a).toMatchObject({ status: 'interrupted', attempts: 1, passedAttempts: 0 })
  })

  test('cancellation during execute rejects late success and waits for cleanup', async () => {
    const controller = new AbortController()
    let cleaned = false
    const run = await runVerificationSchedule({ budgets, signal: controller.signal, jobs: [
      job('a', { execute: async () => {
        controller.abort()
        await Promise.resolve()
        cleaned = true
        return result()
      } }),
    ] })
    expect(cleaned).toBe(true)
    expect(run.outcomes.a).toMatchObject({ status: 'interrupted', passedAttempts: 0 })
  })

  test('over-cap repeats block instead of silently lowering the passing threshold', async () => {
    const run = await runVerificationSchedule({ budgets: { ...budgets, maxRepeatsPerJob: 2 },
      jobs: [job('a', { repeatConfirmations: 3 }), job('b', { dependsOn: ['a'] })] })
    expect(run.outcomes.a).toMatchObject({ status: 'blocked', attempts: 0, passedAttempts: 0 })
    expect(run.outcomes.b!.status).toBe('pruned')
    expect(run.processesUsed).toBe(0)
  })

  test('default repeat cap also blocks rather than silently accepting fewer confirmations', async () => {
    const run = await runVerificationSchedule({ budgets, jobs: [job('a', { repeatConfirmations: 11 })] })
    expect(run.outcomes.a).toMatchObject({ status: 'blocked', attempts: 0 })
    expect(run.processesUsed).toBe(0)
  })

  test('a single unqualified prior result cannot become a passing dependency', async () => {
    const run = await runVerificationSchedule({ budgets, priorReceipts: { old: result() }, jobs: [
      job('a', { idempotencyKey: 'old' }), job('b', { dependsOn: ['a'] }),
    ] })
    expect(run.outcomes.a).toMatchObject({ status: 'blocked', passedAttempts: 0 })
    expect(run.outcomes.b!.status).toBe('pruned')
    expect(run.processesUsed).toBe(0)
  })

  test('validates the complete DAG and all inputs before any effects', async () => {
    let effects = 0
    const effect = job('first', { execute: async () => { effects++; return result() } })
    const invalid: ScheduledVerificationJob[][] = [
      [job('a', { dependsOn: ['missing'] })],
      [job('a', { dependsOn: ['b'] }), job('b', { dependsOn: ['a'] })],
      [job('a', { dependsOn: ['a'] })], [job('a'), job('a')], [job('  ')],
      [job('a', { idempotencyKey: '' })],
      [job('a', { idempotencyKey: 'same' }), job('b', { idempotencyKey: 'same' })],
      [job('a', { tier: 'invalid' as 'cheap' })], [job('a', { priority: NaN })],
      [job('a', { priority: Infinity })], [job('a', { candidateId: '' })],
      ...[0, -1, 1.5, NaN, Infinity].map((repeatConfirmations) => [job('a', { repeatConfirmations })]),
    ]
    for (const jobs of invalid) {
      await expect(runVerificationSchedule({ budgets, jobs: [effect, ...jobs] })).rejects.toThrow()
    }
    for (const field of ['wallClockMs', 'maxConcurrentChecks', 'maxProcesses', 'maxRepeatsPerJob']) {
      for (const value of [0, -1, 1.5, NaN, Infinity]) {
        await expect(runVerificationSchedule({ jobs: [effect],
          budgets: { ...budgets, [field]: value } })).rejects.toThrow()
      }
    }
    expect(effects).toBe(0)
  })

  test('enforces global concurrency and benchmark/explicit exclusivity across tiers', async () => {
    let active = 0
    let peak = 0
    const initialStarted = deferred()
    const releaseInitial = deferred()
    const log: string[] = []
    const execute = (id: string, exclusive = false) => async () => {
      active++
      peak = Math.max(peak, active)
      if (exclusive) expect(active).toBe(1)
      log.push(id)
      if (id === 'a' || id === 'b') {
        if (active === 2) initialStarted.resolve()
        await releaseInitial.promise
      } else await Promise.resolve()
      active--
      return result()
    }
    const pending = runVerificationSchedule({ budgets: { ...budgets, maxConcurrentChecks: 2 }, jobs: [
      job('a', { execute: execute('a') }), job('b', { execute: execute('b') }),
      job('c', { tier: 'expensive', exclusive: true, execute: execute('c', true) }),
      job('d', { tier: 'benchmark', execute: execute('d', true) }),
    ] })
    await initialStarted.promise
    expect(log).toEqual(['a', 'b'])
    releaseInitial.resolve()
    const run = await pending
    expect(peak).toBe(2)
    expect(active).toBe(0)
    expect(log).toEqual(['a', 'b', 'c', 'd'])
    expect(Object.values(run.outcomes).every((outcome) => outcome.status === 'completed')).toBe(true)
  })

  test('process budget counts only attempts and never fabricates repeat completion', async () => {
    const run = await runVerificationSchedule({ budgets: { ...budgets, maxProcesses: 2 }, jobs: [
      job('a', { repeatConfirmations: 3 }), job('b', { dependsOn: ['a'] }),
    ] })
    expect(run.outcomes.a).toMatchObject({ status: 'blocked', attempts: 2, passedAttempts: 2 })
    expect(run.outcomes.b!.status).toBe('pruned')
    expect(run.processesUsed).toBe(2)
  })

  test('captures process policy and dependencies before asynchronous mutation', async () => {
    const policy = { ...budgets, maxConcurrentChecks: 1, maxProcesses: 1 }
    const dependencies = ['parent']
    const effects: string[] = []
    const child = { ...job('child'), dependsOn: dependencies,
      execute: async () => { effects.push('child'); return result() } }
    const run = await runVerificationSchedule({ budgets: policy, jobs: [
      job('parent', { execute: async () => {
        await Promise.resolve()
        policy.maxProcesses = 3
        dependencies.length = 0
        return result({ outcome: 'fail' })
      } }),
      child,
      job('sibling', { priority: 1, execute: async () => { effects.push('sibling'); return result() } }),
    ] })
    expect(run.processesUsed).toBe(1)
    expect(run.outcomes.child!.status).toBe('pruned')
    expect(run.outcomes.sibling!.status).toBe('blocked')
    expect(effects).toEqual([])
    expect(Object.isFrozen(policy)).toBe(false)
    expect(Object.isFrozen(child)).toBe(false)
    expect(Object.isFrozen(dependencies)).toBe(false)
  })

  test('keeps stable IDs and all admitted descriptor fields and callbacks', async () => {
    const effects: string[] = []
    const parent = { ...job('parent'), repeatConfirmations: 2 }
    const child = { ...job('child'), dependsOn: ['parent'], idempotencyKey: 'new' }
    parent.execute = async (attempt) => {
      await Promise.resolve()
      effects.push(`parent:${attempt}`)
      parent.jobId = 'corrupted'
      parent.candidateId = 'other'
      parent.tier = 'benchmark'
      parent.repeatConfirmations = 10
      parent.execute = async () => { effects.push('override'); return result({ outcome: 'fail' }) }
      parent.isPassing = () => false
      child.execute = parent.execute
      child.isPassing = () => false
      child.idempotencyKey = 'old'
      child.jobId = 'also-corrupted'
      return result()
    }
    child.execute = async () => { effects.push('child'); return result() }
    const run = await runVerificationSchedule({ budgets, priorReceipts: { old: result() }, jobs: [parent, child] })
    expect(effects).toEqual(['parent:1', 'parent:2', 'child'])
    expect(run.queueOrder).toEqual(['child', 'parent'])
    expect(Object.keys(run.outcomes).sort()).toEqual(['child', 'parent'])
    expect(run.outcomes.parent).toMatchObject({ jobId: 'parent', candidateId: 'candidate',
      tier: 'cheap', attempts: 2, status: 'completed' })
    expect(run.outcomes.child).toMatchObject({ jobId: 'child', status: 'completed' })
  })

  test('captures prior own-key membership without reading values and keeps dependency-first pruning', async () => {
    const effects: string[] = []
    let reads = 0
    const priorReceipts: Record<string, VerificationResult> = Object.create({ inherited: result() })
    for (const key of ['old', 'failed-child']) Object.defineProperty(priorReceipts, key, {
      configurable: true, get: () => { reads++; throw new Error('Receipt values are not authority') },
    })
    const input = { budgets, priorReceipts, jobs: [
      job('a', { execute: async () => {
        await Promise.resolve()
        delete priorReceipts.old
        delete priorReceipts['failed-child']
        priorReceipts.added = result()
        input.priorReceipts = {}
        return result({ outcome: 'fail' })
      } }),
      job('failed-child', { dependsOn: ['a'], idempotencyKey: 'failed-child' }),
      job('old', { idempotencyKey: 'old', execute: async () => { effects.push('old'); return result() } }),
      job('added', { idempotencyKey: 'added', execute: async () => { effects.push('added'); return result() } }),
      job('inherited', { idempotencyKey: 'inherited', execute: async () => { effects.push('inherited'); return result() } }),
    ] }
    input.budgets = { ...budgets, maxConcurrentChecks: 1 }
    const run = await runVerificationSchedule(input)
    expect(reads).toBe(0)
    expect(effects).toEqual(['added', 'inherited'])
    expect(run.outcomes.old).toMatchObject({ status: 'blocked', attempts: 0, reusedFromPriorReceipt: true })
    expect(run.outcomes['failed-child']).toMatchObject({ status: 'pruned', attempts: 0 })
    expect(run.outcomes['failed-child']!.reusedFromPriorReceipt).toBeUndefined()
  })

  test('captures repeat and concurrency caps even when execute expands caller budgets', async () => {
    const policy = { ...budgets, maxConcurrentChecks: 1, maxRepeatsPerJob: 1 }
    const effects: string[] = []
    let active = 0
    let peak = 0
    const execute = (id: string) => async () => {
      active++
      peak = Math.max(peak, active)
      await Promise.resolve()
      effects.push(id)
      policy.maxConcurrentChecks = 10
      policy.maxRepeatsPerJob = 10
      active--
      return result()
    }
    const run = await runVerificationSchedule({ budgets: policy, jobs: [
      job('a', { execute: execute('a') }), job('b', { execute: execute('b') }),
      job('c', { execute: execute('c') }), job('repeat', { repeatConfirmations: 2, execute: execute('repeat') }),
    ] })
    expect(peak).toBe(1)
    expect(effects).toEqual(['a', 'b', 'c'])
    expect(run.outcomes.repeat).toMatchObject({ status: 'blocked', attempts: 0 })
  })

  test('captures wall-clock budget and clock reference before callbacks', async () => {
    let now = 0
    const policy = { ...budgets }
    const input = { budgets: policy, clock: () => now, jobs: [job('a', { execute: async () => {
      await Promise.resolve()
      policy.wallClockMs = 100_000
      input.clock = () => 0
      now = 10_000
      return result()
    } })] }
    const run = await runVerificationSchedule(input)
    expect(run.outcomes.a).toMatchObject({ status: 'interrupted', attempts: 1, passedAttempts: 0 })
    expect(run.interrupted).toBe(true)
  })

  test('captures signal for cancellation reason and listener cleanup despite input replacement', async () => {
    const original = new AbortController()
    const replacement = new AbortController()
    const reason = new Error('original cancellation')
    let observedReason: unknown
    let removes = 0
    const remove = original.signal.removeEventListener.bind(original.signal)
    original.signal.removeEventListener = (...args: Parameters<AbortSignal['removeEventListener']>) => {
      removes++
      remove(...args)
    }
    const input = { budgets, signal: original.signal, jobs: [job('a', { execute: async (_attempt, signal) => {
      await Promise.resolve()
      input.signal = replacement.signal
      original.abort(reason)
      observedReason = signal.reason
      return result()
    } })] }
    const run = await runVerificationSchedule(input)
    expect(observedReason).toBe(reason)
    expect(removes).toBe(1)
    expect(run.outcomes.a!.status).toBe('interrupted')
  })

  test('requires common validation and freshness for default passing credit', async () => {
    const invalid = [result({ freshness: 'stale' }), result({ freshness: 'unknown' }),
      result({ parserComplete: false }), { outcome: 'pass', parserComplete: true } as VerificationResult,
      result({ payload: { kind: 'executed-cases', requiredCases: 0, passedCases: 0,
        failedCases: 0, skippedCases: 0, executedCases: 0 } }),
    ]
    for (const value of invalid) {
      const run = await runVerificationSchedule({ budgets, jobs: [job('a', { execute: async () => value })] })
      expect(run.outcomes.a!.status).toBe('failed')
    }
    const run = await runVerificationSchedule({ budgets, jobs: [job('a', { repeatConfirmations: 3 })] })
    expect(run.outcomes.a).toMatchObject({ status: 'completed', attempts: 3, passedAttempts: 3 })
    expect(run.interrupted).toBe(false)
  })
})
