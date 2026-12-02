import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openWorkspaceWorkerAuthority } from '../services/workspace-worker-authority'
import { createWorkspaceWorkerHost, type WorkspaceWorkerHostOptions, type WorkspaceWorkerEditReview } from '../services/workspace-worker-host'
import { silentLogger } from './fixtures/fake-llm-server'

const linuxTest = test.skipIf(process.platform !== 'linux')

linuxTest('an owned worker uses its exact reservation, scoped catalog and strict provider cap', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-managed-worker-')))
  const cwd = join(base, 'project')
  const other = join(base, 'other-project')
  const profile = join(base, 'profile')
  mkdirSync(cwd, { mode: 0o700 }); mkdirSync(other, { mode: 0o700 }); mkdirSync(profile, { mode: 0o700 })
  const target = join(cwd, 'target.txt')
  writeFileSync(target, 'original value\n')
  writeFileSync(join(other, 'outside.txt'), 'FOREIGN-CANARY\n')
  const config = join(base, 'provider.json')
  const scriptProgress = new Map<string, number>()
  const holding = Promise.withResolvers<void>()
  const releaseReaders = Promise.withResolvers<void>()
  let heldReaders = 0
  const requests: Array<{ tools?: Array<{ function?: { name: string } }>; messages?: unknown }> = []
  const provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.json() as typeof requests[number]
    requests.push(body)
    const event = (delta: object, finish_reason: string | null) =>
      `data: ${JSON.stringify({ id: 'worker-fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
    const messages = JSON.stringify(body.messages)
    const lane = ['write-denied', 'write-approved', 'read-alpha', 'read-beta'].find((marker) => messages.includes(marker))
    let step = lane ? scriptProgress.get(lane) ?? 0 : 2
    if (lane) scriptProgress.set(lane, step + 1)
    if (lane?.startsWith('read-') && step === 1) {
      if (++heldReaders === 2) holding.resolve()
      await releaseReaders.promise
      step = 2
    }
    const tool = step === 0 ? ['read_files', { paths: lane?.startsWith('read-') ? ['target.txt'] : ['target.txt', '../other-project/outside.txt'] }] : step === 1
      ? ['edit_transaction', { edits: [{ type: 'str_replace', path: 'target.txt', replacements: [{ oldString: 'original value', newString: 'reviewed value' }] }] }]
      : ['end_turn', {}]
    const done = { tool_calls: [{ index: 0, id: `worker-step-${step}`, type: 'function', function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] }
    return new Response(event({ role: 'assistant', content: step === 2 ? 'Worker canary.' : step === 0 ? 'Reading the fixture.' : 'Proposing the exact change.' }, null) + event(done, null) + event({}, 'tool_calls') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } })
  } })
  writeFileSync(config, JSON.stringify({ defaultModel: 'fixture/test', providers: { fixture: {
    type: 'openai-compatible', baseURL: `http://127.0.0.1:${provider.port}/v1`, models: ['test'],
    defaultCapabilities: { context: { windowTokens: 10_000, outputTokens: 100 },
      pricing: { inputPerMillionTokens: 1, outputPerMillionTokens: 1, currency: 'USD' } },
  } } }))
  const authority = openWorkspaceWorkerAuthority(profile)
  const options: WorkspaceWorkerHostOptions = { authority, cwd, stateDirectory: profile, logger: silentLogger,
    agentDefinitions: [{ id: 'worker', displayName: 'Fixture worker' }],
    hostConfiguration: {
      environment: { PATH: '/usr/bin:/bin', OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1' },
      platform: process.platform, invocationCwd: cwd, projectRoot: cwd, home: { kind: 'none' },
      globals: { kind: 'disabled' }, selection: { kind: 'explicit', path: config, required: true },
      trust: { ancestorConfig: false, projectReadableRoots: false },
    },
  }
  const host = createWorkspaceWorkerHost(options)
  const reviews: WorkspaceWorkerEditReview[] = []
  let approve = false
  let enteredReview = Promise.withResolvers<void>()
  let answerReview = Promise.withResolvers<void>()
  const writeHost = createWorkspaceWorkerHost({ ...options, reviewEdit: async (review) => {
    reviews.push(review)
    enteredReview.resolve()
    await answerReview.promise
    return approve
  } })
  try {
    const approved = { cwd, leadSessionId: 'lead', roster: ['worker'], mode: 'read-only' as const,
      approvalMode: 'strict' as const, capUsdMicros: 500_000_000, maxConcurrent: 2, expiresAt: Date.now() + 20_000 }
    const granted = authority.approveGrant(approved)
    const foreign = authority.approveGrant({ ...approved, cwd: other })
    const writer = authority.approveGrant({ ...approved, mode: 'write' })
    const req = { grantId: granted.id, leadSessionId: 'lead', taskId: 'task', requestId: 'request',
      agentId: 'worker', budgetUsdMicros: 50_000_000, prompt: 'Read-only fixture task.' }
    for (const change of [{ grantId: foreign.id }, { grantId: writer.id }, { agentId: 'not-approved' }, { leadSessionId: 'other-lead' }])
      expect(host.delegate({ ...req, ...change })).toEqual({ status: 'denied' })
    expect(requests).toEqual([])
    const first = host.delegate(req)
    if (first.status !== 'started') throw new Error(`Expected a start: ${first.status}`)
    const { sessionId, runId } = first.reservation
    expect(host.inspect('other-lead', sessionId)).toBeUndefined()
    expect(host.cancel('other-lead', sessionId)).toBe(false)
    expect(host.delegate(req)).toMatchObject({ status: 'existing', reservation: { sessionId, runId } })
    expect(host.delegate({ ...req, prompt: 'Different work' })).toEqual({ status: 'conflict' })
    expect(first).toMatchObject({ dispatch: 'scheduled' })
    expect(host.inspect('lead', sessionId)).toMatchObject({ phase: 'admitted', execution: 'scheduled', freshness: 'live' })
    const receipt = await host.wait('lead', sessionId, 9_000)
    expect(receipt).toMatchObject({ phase: 'settled', runId, sessionId, waitStatus: 'joined', freshness: 'retained',
      cleanup: 'confirmed', terminal: { outcome: 'completed' }, taskAcceptance: 'unknown' })
    expect(JSON.stringify(receipt)).not.toContain('Worker canary.')
    expect(requests).toHaveLength(1)
    const names = requests[0]?.tools?.map(({ function: definition }) => definition?.name)
    expect(names).toContain('read_files')
    for (const denied of ['run_terminal_command', 'edit_transaction', 'spawn_agents', 'agent_inbox']) expect(names).not.toContain(denied)
    const capped = host.delegate({ ...req, taskId: 'too-small', requestId: 'too-small', budgetUsdMicros: 1 })
    if (capped.status !== 'started') throw new Error(`Expected reserved budget: ${capped.status}`)
    expect(await host.wait('lead', capped.reservation.sessionId, 9_000)).toMatchObject({ phase: 'settled' })
    expect(requests).toHaveLength(1)
    for (const marker of ['write-denied', 'write-approved']) {
      approve = marker === 'write-approved'
      const write = writeHost.delegate({ ...req, grantId: writer.id, taskId: marker, requestId: marker, prompt: marker, label: '  Review\x1b exact edit  ' })
      if (write.status !== 'started') throw new Error(`Expected write start: ${write.status}`)
      await enteredReview.promise
      const parked = await writeHost.wait('lead', write.reservation.sessionId, 1)
      expect(parked).toMatchObject({ waitStatus: 'timeout', blockedOnApproval: true, freshness: 'live', label: 'Review exact edit', execution: 'running' })
      expect(parked?.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'tool', label: 'read_files · succeeded' }),
        expect.objectContaining({ kind: 'approval', label: 'Edit awaiting approval' }),
      ]))
      expect(JSON.stringify(parked)).not.toMatch(/target\.txt|original value|reviewed value|Proposing the exact change|taskBasis/)
      answerReview.resolve()
      const settled = await writeHost.wait('lead', write.reservation.sessionId, 9_000)
      expect(settled, `writer ${marker} after steps=${scriptProgress.get(marker)} reviews=${reviews.length}`).toMatchObject({ phase: 'settled', waitStatus: 'joined', blockedOnApproval: false,
        events: expect.arrayContaining([expect.objectContaining({ kind: 'approval', label: approve ? 'Edit approved once' : 'Edit denied' })]) })
      enteredReview = Promise.withResolvers<void>()
      answerReview = Promise.withResolvers<void>()
      expect(reviews.at(-1)).toMatchObject({ sessionId: write.reservation.sessionId, runId: write.reservation.runId, cwd })
      expect(readFileSync(target, 'utf8')).toBe(approve ? 'reviewed value\n' : 'original value\n')
    }
    expect(reviews).toHaveLength(2)
    expect(requests).toHaveLength(7)
    expect(JSON.stringify(requests)).not.toContain('FOREIGN-CANARY')
    const concurrent = ['read-alpha', 'read-beta'].map((name) => host.delegate({ ...req, taskId: name, requestId: name, prompt: name, label: name }))
    if (concurrent.some(({ status }) => status !== 'started')) throw new Error('Expected two concurrent workers')
    await holding.promise
    let liveReaders = host.observe('lead').workers.filter(({ live }) => live)
    // The next provider request can enter before all typed callbacks from
    // the previous turn have drained. Keep both requests held while sampling.
    for (let i = 0; i < 100 && liveReaders.some(({ events }) => !events?.some(({ label }) => label === 'read_files · succeeded')); i++) {
      await Bun.sleep(10)
      liveReaders = host.observe('lead').workers.filter(({ live }) => live)
    }
    expect(liveReaders.map(({ label }) => label)).toEqual(['read-alpha', 'read-beta'])
    for (const reader of liveReaders) {
      expect(reader.execution).toBe('running')
      expect(reader.events?.map(({ label }) => label)).toContain('read_files · succeeded')
    }
    const [keep, cancel] = liveReaders
    expect(host.cancel('lead', cancel!.sessionId)).toBe(true)
    expect(host.inspect('lead', keep!.sessionId)?.stopping).toBe(false)
    releaseReaders.resolve()
    expect(await host.wait('lead', cancel!.sessionId, 9_000)).toMatchObject({ waitStatus: 'joined', cleanup: 'confirmed', terminal: { outcome: 'cancelled' } })
    expect(await host.wait('lead', keep!.sessionId, 9_000)).toMatchObject({ waitStatus: 'joined', cleanup: 'confirmed', terminal: { outcome: 'completed' } })
  } finally {
    releaseReaders.resolve()
    answerReview.resolve()
    await writeHost.close(); await host.close(); authority.close(); provider.stop(true); rmSync(base, { recursive: true, force: true })
  }
}, 25_000)
