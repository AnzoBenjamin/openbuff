import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openWorkspaceWorkerAuthority } from '../services/workspace-worker-authority'
import { createWorkspaceWorkerHost } from '../services/workspace-worker-host'
import { readWorkspaceWorkerObservation } from '../services/workspace-worker-observation'

test.skipIf(process.platform !== 'linux')('a crashed worker host releases only its writer fence, never its uncertain execution custody', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ob-worker-crash-')))
  const cwd = join(directory, 'workspace')
  const profile = join(directory, 'profile')
  mkdirSync(cwd); mkdirSync(profile, { mode: 0o700 })
  writeFileSync(join(cwd, 'fixture.txt'), 'never publish this tool result\n')
  const config = join(directory, 'provider.json')
  let requests = 0
  const release = Promise.withResolvers<void>()
  const provider = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    await request.json()
    const first = ++requests === 1
    if (!first) await release.promise
    const event = (delta: object, finish_reason: string | null) =>
      `data: ${JSON.stringify({ id: 'worker-crash', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
    return new Response(event({ role: 'assistant' }, null) + event({ tool_calls: [{ index: 0, id: `crash-${requests}`, type: 'function',
      function: { name: first ? 'read_files' : 'end_turn', arguments: first ? '{"paths":["fixture.txt"]}' : '{}' },
    }] }, null) + event({}, 'tool_calls') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  } })
  writeFileSync(config, JSON.stringify({ defaultModel: 'fixture/test', providers: { fixture: {
    type: 'openai-compatible', baseURL: `http://127.0.0.1:${provider.port}/v1`, models: ['test'],
    defaultCapabilities: { context: { windowTokens: 10_000, outputTokens: 100 },
      pricing: { inputPerMillionTokens: 1, outputPerMillionTokens: 1, currency: 'USD' } },
  } } }))
  const authoritySource = new URL('../services/workspace-worker-authority.ts', import.meta.url).pathname
  const hostSource = new URL('../services/workspace-worker-host.ts', import.meta.url).pathname
  const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
    import { openWorkspaceWorkerAuthority } from ${JSON.stringify(authoritySource)}
    import { createWorkspaceWorkerHost } from ${JSON.stringify(hostSource)}
    const [, profile, cwd, config] = process.argv
    const authority = openWorkspaceWorkerAuthority(profile)
    const grant = authority.approveGrant({cwd, leadSessionId:'lead', roster:['worker'], mode:'write', approvalMode:'strict',
      capUsdMicros:100000000, maxConcurrent:1, expiresAt:Date.now()+35000})
    const host = createWorkspaceWorkerHost({authority,cwd,stateDirectory:profile,agentDefinitions:[{id:'worker',displayName:'Worker'}],
      reviewEdit: async () => false, hostConfiguration:{environment:{PATH:'/usr/bin:/bin',OPENBUFF_TELEMETRY:'0',DO_NOT_TRACK:'1'},platform:process.platform,
        invocationCwd:cwd,projectRoot:cwd,home:{kind:'none'},globals:{kind:'disabled'},selection:{kind:'explicit',path:config,required:true},
        trust:{ancestorConfig:false,projectReadableRoots:false}}})
    const result = host.delegate({ grantId:grant.id, leadSessionId:'lead', requestId:'first', taskId:'first', agentId:'worker', budgetUsdMicros:40000000, prompt:'Read the fixture.' })
    if (result.status !== 'started') throw new Error('No admission')
    setInterval(() => {}, 1000)
  `, '--', profile, cwd, config], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', timeout: 9_000 })
  try {
    let seen: ReturnType<typeof readWorkspaceWorkerObservation> | undefined
    for (let i = 0; i < 160; i++) {
      seen = readWorkspaceWorkerObservation(profile, { cwd, leadSessionId: 'lead' })
      if (requests === 2 && seen.workers[0]?.events?.some(({ label }) => label === 'read_files · succeeded')) break
      await Bun.sleep(25)
    }
    expect(requests).toBe(2)
    expect(seen?.freshness).toBe('last-seen')
    expect(seen?.workers[0]).toMatchObject({ phase: 'admitted', execution: 'running', live: false, freshness: 'last-seen' })
    expect(seen?.workers[0]?.events?.map(({ label }) => label)).toContain('read_files · succeeded')
    expect(JSON.stringify(seen)).not.toMatch(/fixture\.txt|never publish this tool result/)
    expect(() => openWorkspaceWorkerAuthority(profile)).toThrow('already has an owner')
    const ledger = readFileSync(join(profile, 'workspace-workers.json'))
    child.kill('SIGKILL')
    await child.exited
    expect(readWorkspaceWorkerObservation(profile, { cwd, leadSessionId: 'lead' }).workers[0]?.live).toBe(false)
    expect(readFileSync(join(profile, 'workspace-workers.json'))).toEqual(ledger)
    const restarted = openWorkspaceWorkerAuthority(profile)
    const replacement = createWorkspaceWorkerHost({ authority: restarted, cwd, stateDirectory: profile, agentDefinitions: [{ id: 'worker', displayName: 'Worker' }] })
    try {
      const { grants: [grant], reservations: [first] } = restarted.snapshot()
      expect(first?.phase).toBe('cleanup-unconfirmed')
      expect(restarted.admitLaunch({ reservationId: first!.sessionId, leadSessionId: 'lead' })).toEqual({ status: 'denied' })
      expect(replacement.cancel('lead', first!.sessionId)).toBe(false)
      expect(replacement.steer('lead', first!.sessionId, 'No adoption.')).toMatchObject({ status: 'rejected' })
      expect(restarted.reserve({ grantId: grant!.id, leadSessionId: 'lead', requestId: 'second', taskId: 'second', agentId: 'worker', budgetUsdMicros: 40000000 })).toEqual({ status: 'capacity' })
      expect(requests).toBe(2)
    } finally { await replacement.close(); restarted.close() }
  } finally {
    release.resolve()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await child.exited
    provider.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }
}, 14_000)
