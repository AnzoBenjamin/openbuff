import { expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { bindRunSteering } from '../run-steering'
import { captureWorkspaceWorkerWorktree, openWorkspaceWorkerAuthority } from '../services/workspace-worker-authority'
import { createWorktreeBoundWorkerHost } from '../services/workspace-worker-host'
import { readWorkspaceWorkerAllocations, readWorkspaceWorkerAllocationReceipt } from '../services/workspace-worker-allocation-observation'
import { readWorkspaceWorkerObservation } from '../services/workspace-worker-observation'
import { openWorktreeAllocationAuthority } from '../services/worktree-allocation-authority'

import type { ExecutionActor } from '@codebuff/common/types/contracts/client'
import type { run } from '../run'
import type { RunState } from '../run-state'

const linuxTest = test.skipIf(process.platform !== 'linux')
const notWorktreeOwner = () => false
const joined = (termination: NonNullable<RunState['runOutcome']>['termination']): RunState => ({ output: { type: 'lastMessage', value: [] }, runOutcome: { termination } })

function fixture() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ob-worker-observation-')))
  const cwd = join(directory, 'worktree')
  const profile = join(directory, 'profile')
  mkdirSync(cwd)
  const ledger = join(profile, 'workspace-workers.json')
  const observation = join(profile, 'workspace-worker-observation.json')
  let now = Date.now()
  const open = () => openWorkspaceWorkerAuthority(profile, { now: () => now })
  const approve = (authority: ReturnType<typeof open>, mode: 'write' | 'read-only' = 'read-only') => authority.approveGrant({
    cwd, leadSessionId: 'lead', roster: ['worker'], mode, approvalMode: 'strict', capUsdMicros: 1_000_000, maxConcurrent: 2, expiresAt: now + 2000,
  })
  const request = (grantId: string, requestId: string) => ({ grantId, requestId, taskId: requestId,
    leadSessionId: 'lead', agentId: 'worker', budgetUsdMicros: 300_000, prompt: requestId })
  const read = () => readWorkspaceWorkerObservation(profile, { cwd, leadSessionId: 'lead' })
  return { directory, cwd, profile, ledger, observation, open, approve, request, read, expire: () => { now += 2000 }, close: () => rmSync(directory, { recursive: true, force: true }) }
}

linuxTest.each([undefined, 5_000])('worker forwards only the selected run timeout (%s)', async (runTimeoutMs) => {
  const f = fixture()
  mkdirSync(f.profile, { mode: 0o700 })
  const authority = f.open()
  const grant = f.approve(authority)
  const dispatched: Parameters<typeof run>[0][] = []
  const host = createWorktreeBoundWorkerHost({
    authority, cwd: f.cwd, stateDirectory: f.profile, runTimeoutMs,
    agentDefinitions: [{ id: 'worker', displayName: 'Worker' }],
  }, { grantId: grant.id, ownsWorktree: () => true }, async (options) => {
    dispatched.push(options)
    return joined('completed')
  })
  try {
    const job = host.delegate(f.request(grant.id, 'worker-timeout'))
    if (job.status !== 'started') throw new Error(`Expected a start: ${job.status}`)
    expect(await host.wait('lead', job.reservation.sessionId, 1_000)).toMatchObject({
      waitStatus: 'joined', terminal: { outcome: 'completed' },
    })
    expect(dispatched.map((options) => options.runTimeoutMs)).toEqual([runTimeoutMs])
  } finally {
    await host.close()
    authority.close()
    f.close()
  }
})

linuxTest('projects exact concurrent actors using one join per batched revision, not raw chunks', async () => {
  const f = fixture()
  try {
    expect(f.read()).toMatchObject({ freshness: 'empty', workers: [], grants: [] })
    expect(existsSync(f.profile)).toBe(false)
    mkdirSync(f.profile, { mode: 0o700 })
    const authority = f.open()
    const grant = f.approve(authority)
    const runs = new Map<string, { options: Parameters<typeof run>[0]; completion: ReturnType<typeof Promise.withResolvers<RunState>> }>()
    const execute: typeof run = (options) => {
      const completion = Promise.withResolvers<RunState>()
      runs.set(options.prompt as string, { options, completion })
      return completion.promise
    }
    const originalSnapshot = authority.snapshot
    let joins = 0
    authority.snapshot = () => { joins++; return originalSnapshot() }
    const host = createWorktreeBoundWorkerHost({ authority, cwd: f.cwd, stateDirectory: f.profile,
      agentDefinitions: [{ id: 'worker', displayName: 'Same name' }],
      hostConfiguration: { environment: { WORKER_API_KEY: 'SECRET-ACROSS-CHUNKS' }, platform: process.platform,
        invocationCwd: f.cwd, projectRoot: f.cwd, home: { kind: 'none' }, globals: { kind: 'disabled' }, selection: { kind: 'none' },
        trust: { ancestorConfig: false, projectReadableRoots: false } },
    }, { grantId: grant.id, ownsWorktree: () => true }, execute)
    try {
      const a = host.delegate({ ...f.request(grant.id, 'first'), label: 'Track tests', source: { turnId: 'lead-turn', actorId: 'lead-actor', actionId: 'lead-call' } })
      const b = host.delegate(f.request(grant.id, 'second'))
      if (a.status !== 'started' || b.status !== 'started') throw new Error('Expected two admitted runs')
      await Promise.resolve()
      const first = runs.get('first')!
      const second = runs.get('second')!
      const actor: ExecutionActor = { rootRunId: a.reservation.runId, runId: a.reservation.runId, agentId: 'main-agent' }
      const steering = bindRunSteering(first.options.steering, first.options.signal!)!
      steering.open(actor)
      const guidance = host.steer('lead', a.reservation.sessionId, 'GUIDANCE SECRET')
      expect(guidance).toMatchObject({ status: 'queued' })
      if (guidance.status !== 'queued') throw new Error('Expected guidance')
      steering.receive({ kind: 'take', actor })
      steering.receive({ kind: 'authorize', actor, ids: [guidance.id] })
      steering.receive({ kind: 'applied', actor, ids: [guidance.id] })
      expect(await guidance.settled).toBe('applied')
      for (const active of [first, second]) {
        active.options.handleStreamChunk?.('Bearer SECRET-')
        active.options.handleStreamChunk?.('ACROSS-CHUNKS')
        await active.options.handleEvent?.({ type: 'reasoning_delta', runId: actor.runId, ancestorRunIds: [], text: 'PRIVATE REASONING' })
      }
      const revision = Promise.withResolvers<ReturnType<typeof host.observe>>()
      const unsubscribe = host.subscribe(() => revision.resolve(host.observe('lead')))
      joins = 0
      // Emit several typed events synchronously as one producer revision.
      void first.options.handleEvent?.({ type: 'tool_call', toolCallId: 'same-call-key', toolName: 'read_files', input: { path: 'PRIVATE args' }, agentId: actor.agentId })
      void second.options.handleEvent?.({ type: 'tool_call', toolCallId: 'same-call-key', toolName: 'glob', input: { pattern: 'PRIVATE args' }, agentId: actor.agentId })
      void first.options.handleEvent?.({ type: 'tool_call', toolCallId: 'intruder', toolName: 'glob', input: {}, agentId: 'not-this-actor' })
      void first.options.handleEvent?.({ type: 'tool_call', toolCallId: 'unknown-tool', toolName: 'unknown-tool-SECRET', input: {}, agentId: actor.agentId })
      void first.options.handleEvent?.({ type: 'tool_result', toolCallId: 'same-call-key', toolName: 'read_files', output: [{ type: 'json', value: 'PRIVATE RESULT' }], agentId: actor.agentId,
        actionOutcome: { runId: a.reservation.runId, actionId: 'same-call-key', attemptId: 'SECRET-PROOF', toolName: 'read_files', basis: { inputHash: 'SECRET-BASIS' }, outcome: 'succeeded', effect: { status: 'confirmed', receiptIds: ['SECRET-RECEIPT'], confirmedPaths: [] } } })
      const view = await revision.promise
      unsubscribe()
      expect(joins).toBe(1)
      expect(view.workers.map(({ sessionId, runId, actorId, freshness, execution }) => ({ sessionId, runId, actorId, freshness, execution }))).toEqual([
        { sessionId: a.reservation.sessionId, runId: a.reservation.runId, actorId: actor.agentId, freshness: 'live', execution: 'running' },
        { sessionId: b.reservation.sessionId, runId: b.reservation.runId, actorId: actor.agentId, freshness: 'live', execution: 'running' },
      ])
      expect(view.workers[0]?.label).toBe('Track tests')
      expect(view.workers[0]?.source).toEqual({ turnId: 'lead-turn', actorId: 'lead-actor', actionId: 'lead-call' })
      expect(view.workers[0]?.events?.map(({ label }) => label)).toContain('Guidance applied')
      expect(view.workers[0]?.events?.map(({ label }) => label)).toContain('read_files · succeeded')
      expect(view.workers[1]?.events?.map(({ label }) => label)).toContain('glob · running')
      expect(JSON.stringify(view)).not.toMatch(/PRIVATE|SECRET|taskBasis|unknown-tool/)
      expect(view.workers[0]?.events?.filter(({ kind }) => kind === 'tool')).toHaveLength(1)
      expect(view.workers[1]?.events?.filter(({ kind }) => kind === 'guidance')).toHaveLength(0)
      const ledger = readFileSync(f.ledger)
      const sample = f.read()
      expect(sample).toMatchObject({ freshness: 'last-seen', workers: [{ live: false, freshness: 'last-seen' }, { live: false, freshness: 'last-seen' }] })
      expect(readFileSync(f.ledger)).toEqual(ledger)
      expect(() => f.open()).toThrow('already has an owner')
      expect(readWorkspaceWorkerObservation(f.profile, { cwd: f.cwd, leadSessionId: 'foreign' }).workers).toEqual([])
      expect(readWorkspaceWorkerObservation(f.profile, { cwd: f.directory, leadSessionId: 'lead' }).workers).toEqual([])
      expect(readWorkspaceWorkerObservation(join(f.directory, 'foreign-profile'), { cwd: f.cwd, leadSessionId: 'lead' }).workers).toEqual([])
      for (let i = 0; i < 100; i++) void second.options.handleEvent?.({ type: 'tool_call', toolName: 'glob', toolCallId: `bounded-${i}`, input: { pattern: 'PRIVATE' } })
      const clipped = host.inspect('lead', b.reservation.sessionId)
      expect(clipped?.events).toHaveLength(24)
      expect(clipped?.omittedEvents).toBeGreaterThan(0)
      expect(clipped?.events?.every(({ id }) => id.startsWith(`${b.reservation.runId}:`))).toBe(true)
      first.completion.resolve(joined('completed'))
      second.completion.resolve(joined('completed'))
      const retained = await host.wait('lead', a.reservation.sessionId, 1_000)
      expect(retained).toMatchObject({ cleanup: 'confirmed', waitStatus: 'joined', freshness: 'retained', events: expect.arrayContaining(sectionTools(view.workers[0])) })
      void first.options.handleEvent?.({ type: 'tool_call', toolCallId: 'late', toolName: 'list_directory', input: {}, agentId: actor.agentId })
      expect(host.inspect('lead', a.reservation.sessionId)?.events?.some(({ label }) => label.includes('list_directory'))).toBe(false)
    } finally {
      for (const { completion } of runs.values()) completion.resolve(joined('cancelled'))
      await host.close()
      authority.close()
    }
  } finally { f.close() }
})

const sectionTools = (worker: { events?: readonly { kind: string }[] } | undefined) => worker?.events?.filter(({ kind }) => kind === 'tool') ?? []

linuxTest('shutdown joins, failed receipts never free custody, and proven pre-dispatch release is not replayed', async () => {
  const f = fixture()
  mkdirSync(f.profile, { mode: 0o700 })
  const authority = f.open()
  const grant = f.approve(authority, 'write')
  let owns = true
  let dispatched = 0
  const completion = Promise.withResolvers<RunState>()
  const entered = Promise.withResolvers<AbortSignal>()
  const host = createWorktreeBoundWorkerHost({ authority, cwd: f.cwd, stateDirectory: f.profile,
    agentDefinitions: [{ id: 'worker', displayName: 'Worker' }], reviewEdit: async () => false,
  }, { grantId: grant.id, ownsWorktree: () => owns }, async (opts) => { dispatched++; entered.resolve(opts.signal!); return completion.promise })
  try {
    const undecided = host.delegate(f.request(grant.id, 'never'))
    if (undecided.status !== 'started') throw new Error('Expected scheduled start')
    owns = false
    expect(await host.wait('lead', undecided.reservation.sessionId, 1_000)).toMatchObject({ phase: 'released', waitStatus: 'joined', execution: 'never-dispatched' })
    expect(dispatched).toBe(0)
    owns = true
    expect(host.delegate(f.request(grant.id, 'never'))).toMatchObject({ status: 'existing', reservation: { phase: 'released' } })
    const active = host.delegate({ ...f.request(grant.id, 'active'), budgetUsdMicros: 800_000 })
    if (active.status !== 'started') throw new Error('Capacity and budget should be released')
    const signal = await entered.promise
    expect(authority.setGrantPaused(grant.id, true)).toBe(true)
    expect(host.delegate(f.request(grant.id, 'paused'))).toEqual({ status: 'denied' })
    expect(authority.revokeGrant(grant.id)).toBe(true)
    expect(host.delegate(f.request(grant.id, 'revoked'))).toEqual({ status: 'denied' })
    f.expire()
    expect(signal.aborted).toBe(false)
    const park = new AbortController()
    const wait = host.wait('lead', active.reservation.sessionId, 30_000, park.signal)
    park.abort()
    expect(await wait).toMatchObject({ waitStatus: 'aborted', live: true })
    const cleanup = authority.recordCleanup
    authority.recordCleanup = (receipt) => receipt.cleanup !== 'confirmed' && cleanup(receipt)
    let closed = false
    const closing = host.close().then(() => { closed = true })
    expect(signal.aborted).toBe(true)
    await Promise.resolve()
    expect(closed).toBe(false)
    expect(host.inspect('lead', active.reservation.sessionId)).toMatchObject({ stopping: true, execution: 'stop-requested' })
    completion.resolve(joined('cancelled'))
    await closing
    expect(host.inspect('lead', active.reservation.sessionId)).toMatchObject({ phase: 'cleanup-unconfirmed', cleanup: 'unconfirmed', termination: 'cancelled', live: false })
    expect(authority.snapshot().reservations.at(-1)?.phase).toBe('cleanup-unconfirmed')
    expect(authority.snapshot().reservations.at(-1)?.terminal).toBeUndefined()
    const replacement = f.approve(authority, 'write')
    const { prompt: _prompt, ...newRequest } = f.request(replacement.id, 'replacement')
    expect(authority.reserve(newRequest)).toEqual({ status: 'capacity' })
  } finally { completion.resolve(joined('cancelled')); await host.close(); authority.close(); f.close() }
})

linuxTest('off-process observations enforce private exact records, versions and bounds', async () => {
  const f = fixture()
  mkdirSync(f.profile, { mode: 0o700 })
  const authority = f.open()
  const grant = f.approve(authority)
  const host = createWorktreeBoundWorkerHost({ authority, cwd: f.cwd, stateDirectory: f.profile,
    agentDefinitions: [{ id: 'worker', displayName: 'Worker' }],
  }, { grantId: grant.id, ownsWorktree: notWorktreeOwner })
  try {
    expect(f.read()).toMatchObject({ freshness: 'metadata', grants: [{ id: grant.id }] })
    expect(existsSync(f.observation)).toBe(false)
    for (const text of ['{malformed}', '{"version":0}', 'x'.repeat(2 * 1024 * 1024 + 1)]) {
      writeFileSync(f.observation, text, { mode: 0o600 })
      expect(f.read()).toMatchObject({ freshness: 'metadata', workers: [] })
    }
    rmSync(f.observation)
    symlinkSync(f.ledger, f.observation)
    expect(f.read()).toMatchObject({ freshness: 'metadata', workers: [] })
    chmodSync(f.profile, 0o755)
    expect(f.read()).toMatchObject({ freshness: 'unavailable', grants: [], workers: [] })
    chmodSync(f.profile, 0o700)
    renameSync(f.cwd, `${f.cwd}-old`)
    mkdirSync(f.cwd)
    expect(f.read().grants).toEqual([])
    expect(host.list('lead').grants).toEqual([])
    expect(host.delegate(f.request(grant.id, 'stale'))).toEqual({ status: 'denied' })
  } finally { await host.close(); authority.close(); f.close() }
})

linuxTest('read-only allocation inspection produces the same exact receipt without taking a writer', async () => {
  const f = fixture()
  const gitExecutable = '/usr/bin/git'
  const git = (...args: string[]) => {
    const result = Bun.spawnSync([gitExecutable, ...args], { cwd: f.cwd, env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
  const scope = { cwd: f.cwd, leadSessionId: 'lead' }
  try {
    expect(readWorkspaceWorkerAllocations(f.profile, scope)).toEqual([])
    expect(existsSync(f.profile)).toBe(false)
    mkdirSync(f.profile, { mode: 0o700 })
    git('init', '-b', 'main')
    writeFileSync(join(f.cwd, 'fixture.txt'), 'test\n')
    git('add', 'fixture.txt')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture')
    const writer = openWorktreeAllocationAuthority(f.profile, { gitExecutable })
    try {
      const preview = writer.preview({ source: { cwd: f.cwd, ref: 'refs/heads/main' }, worker: {
        leadSessionId: 'lead', roster: ['worker'], capUsdMicros: 1_000_000, expiresAt: Date.now() + 60_000,
      } })
      if (preview.status !== 'previewed') throw new Error(preview.reason)
      const allocated = preview.approve()
      if (allocated.status !== 'allocated') throw new Error(allocated.status)
      const { id } = allocated.allocation
      const expected = writer.receipt(id)
      expect(expected.status).toBe('observed')
      const ledger = readFileSync(f.ledger)
      const allocations = readFileSync(join(f.profile, 'worktree-allocations.json'))
      expect(readWorkspaceWorkerAllocations(f.profile, scope)).toEqual(writer.list(f.cwd, 'lead'))
      expect(readWorkspaceWorkerAllocationReceipt(f.profile, scope, id, gitExecutable)).toEqual(expected)
      expect(readWorkspaceWorkerAllocationReceipt(f.profile, { ...scope, leadSessionId: 'foreign' }, id, gitExecutable).status).toBe('retained')
      expect(readFileSync(f.ledger)).toEqual(ledger)
      expect(readFileSync(join(f.profile, 'worktree-allocations.json'))).toEqual(allocations)
      expect(() => openWorktreeAllocationAuthority(f.profile, { gitExecutable })).toThrow('already has an owner')
      if (expected.status !== 'observed') throw new Error('Missing clean receipt')
      expect(writer.cleanup({ allocationId: id, receiptId: expected.receipt.receiptId })).toMatchObject({ status: 'removed' })
      expect(readWorkspaceWorkerAllocations(f.profile, scope)).toMatchObject([{ id, phase: 'removed' }])

      writeFileSync(join(f.cwd, '.gitattributes'), '*.txt text eol=crlf\n')
      git('add', '.gitattributes')
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'converted fixture')
      const risky = writer.preview({ source: { cwd: f.cwd, ref: 'refs/heads/main' }, worker: {
        leadSessionId: 'lead', roster: ['worker'], capUsdMicros: 1_000_000, expiresAt: Date.now() + 60_000,
      } })
      if (risky.status !== 'previewed') throw new Error(risky.reason)
      const unconfirmed = risky.approve()
      if (unconfirmed.status !== 'unconfirmed') throw new Error(unconfirmed.status)
      const localIntents = [{ allocationId: unconfirmed.allocationId, source: risky.source,
        worktree: captureWorkspaceWorkerWorktree(f.cwd), leadSessionId: 'lead' }]
      const visible = readWorkspaceWorkerAllocations(f.profile, { ...scope, localIntents })
      expect(visible?.map(({ phase }) => phase)).toEqual(['removed', 'allocating'])
      expect(visible?.[1]?.worker).toBeUndefined()
      expect(visible?.[1]?.grant).toBeUndefined()
      expect(readWorkspaceWorkerAllocations(f.profile, scope)?.map(({ phase }) => phase)).toEqual(['removed'])
      expect(readWorkspaceWorkerAllocations(f.profile, { ...scope, leadSessionId: 'foreign', localIntents })).toEqual([])
      expect(readWorkspaceWorkerAllocationReceipt(f.profile, { ...scope, localIntents }, unconfirmed.allocationId, gitExecutable)).toEqual({ status: 'retained', reason: 'allocation-unconfirmed' })
    } finally { await writer.close() }
  } finally { f.close() }
})
