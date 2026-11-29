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
  const requests: Array<{ tools?: Array<{ function?: { name: string } }>; messages?: unknown }> = []
  const provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.json() as typeof requests[number]
    requests.push(body)
    const event = (delta: object, finish_reason: string | null) =>
      `data: ${JSON.stringify({ id: 'worker-fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
    const messages = JSON.stringify(body.messages)
    const writer = ['write-denied', 'write-approved'].find((marker) => messages.includes(marker))
    const step = writer ? scriptProgress.get(writer) ?? 0 : 2
    if (writer) scriptProgress.set(writer, step + 1)
    const tool = step === 0 ? ['read_files', { paths: ['target.txt', '../other-project/outside.txt'] }] : step === 1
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
  const writeHost = createWorkspaceWorkerHost({ ...options, reviewEdit: async (review) => { reviews.push(review); return approve } })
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
    const receipt = await host.wait('lead', sessionId, 9_000)
    expect(receipt).toMatchObject({ phase: 'settled', runId, sessionId, terminal: { outcome: 'completed', summary: 'Worker canary.' } })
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
      const write = writeHost.delegate({ ...req, grantId: writer.id, taskId: marker, requestId: marker, prompt: marker })
      if (write.status !== 'started') throw new Error(`Expected write start: ${write.status}`)
      const settled = await writeHost.wait('lead', write.reservation.sessionId, 9_000)
      expect(settled, `writer ${marker} after steps=${scriptProgress.get(marker)} reviews=${reviews.length}`).toMatchObject({ phase: 'settled' })
      expect(reviews.at(-1)).toMatchObject({ sessionId: write.reservation.sessionId, runId: write.reservation.runId, cwd })
      expect(readFileSync(target, 'utf8')).toBe(approve ? 'reviewed value\n' : 'original value\n')
    }
    expect(reviews).toHaveLength(2)
    expect(requests).toHaveLength(7)
    expect(JSON.stringify(requests)).not.toContain('FOREIGN-CANARY')
  } finally {
    await writeHost.close(); await host.close(); authority.close(); provider.stop(true); rmSync(base, { recursive: true, force: true })
  }
}, 25_000)
