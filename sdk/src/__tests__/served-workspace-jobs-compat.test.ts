import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod/v4'

import { projectWorkspaceJobsReply, workspaceJobsReplyFeatures, servedJobsReplySchema } from '@codebuff/common/types/served-jobs'

import { AcpRemoteBackend } from '../client/acp-client'
import { assertSocketDirSafe } from '../serve/socket-listener'
import { captureFeatures, legacyJobsReply, legacyOriginsReply } from './fixtures/jobs-v1'

test('native Jobs v1 projection keeps origins and capability reports independent', () => {
  const row = { jobId: 'id', label: 'build', state: 'completed' as const, runId: 'run', sessionId: 'session', agentId: 'agent', createdAt: 1, canStop: false }
  const reply = { status: 'ok' as const, snapshot: { generation: crypto.randomUUID(), revision: 2, jobs: [row], omitted: 0, receipts: [], capabilities: captureFeatures } }
  for (const origins of [false, true]) for (const capabilities of [false, true]) {
    const actual = projectWorkspaceJobsReply(reply, workspaceJobsReplyFeatures({ workspaceJobOrigins: Number(origins), workspaceJobsCapabilities: Number(capabilities) }))
    if (actual.status !== 'ok') throw new Error('Expected Jobs snapshot')
    expect((capabilities ? servedJobsReplySchema : origins ? legacyOriginsReply : legacyJobsReply).parse(actual)).toEqual(actual)
    expect('capabilities' in actual.snapshot).toBe(capabilities)
    expect('sessionId' in actual.snapshot.jobs[0]!).toBe(origins)
    expect(actual.snapshot.jobs[0]!.canStop).toBe(false)
  }
})

test('production Unix listener checks native directory ownership or explicitly refuses the platform', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ob-job-owner-'))
  try {
    const check = () => assertSocketDirSafe(join(dir, 'jobs.sock'))
    if (process.platform === 'win32') expect(check).toThrow('unix socket serving is not supported')
    else expect(check).not.toThrow()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// Exercises the shipped client against a strict fixture peer, not the production Unix-only listener.
test('new ACP client can use a Jobs v1 host that does not acknowledge feature reports', async () => {
  const cwd = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'jobs-v1-acp-'))
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\ob-jobs-test-${crypto.randomUUID()}` : join(cwd, 'host.sock')
  const sessionId = 'openbuff-coordination-v1'
  const token = crypto.randomUUID()
  const snapshot = {
    generation: crypto.randomUUID(), revision: 1, omitted: 0, receipts: [], jobs: [
      { jobId: 'older', label: 'old job', state: 'running', runId: 'r', agentId: 'a', createdAt: 1, canStop: true },
    ],
  }
  const legacy = legacyJobsReply.parse({ status: 'ok', snapshot })
  const params = z.strictObject({ sessionId: z.literal(sessionId), request: z.strictObject({ op: z.literal('snapshot') }) })
  let offer: unknown, reply: unknown = legacy
  const server = createServer((socket) => {
    let authenticated = false
    createInterface({ input: socket }).on('line', (line) => {
      const msg = JSON.parse(line)
      if (!authenticated) {
        authenticated = msg.type === 'openbuff.serve.auth' && msg.token === token
        if (!authenticated) socket.destroy()
        return
      }
      let result: unknown
      if (msg.method === 'initialize') {
        offer = msg.params._meta['openbuff.dev']
        result = { protocolVersion: 1, _meta: { 'openbuff.dev': { coordination: 1, workspaceJobs: 1 } } }
      } else if (msg.method === 'session/new') {
        result = { sessionId, _meta: { 'openbuff.dev': { coordination: { ownerProof: 'a'.repeat(64) } } } }
      } else if (msg.method === '_openbuff.dev/jobs/v1' && params.safeParse(msg.params).success) {
        result = reply
      } else { socket.destroy(); return }
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`)
    })
  })
  const client = new AcpRemoteBackend({ kind: 'socket', socketPath, token })
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve) })
    const list = () => client.jobs({ op: 'snapshot' }, { cwd })
    expect(await list()).toEqual(legacy)
    expect(offer).toMatchObject({ workspaceJobs: 1, workspaceJobOrigins: 1, workspaceJobsCapabilities: 1 })
    // A partially upgraded host must not impose an unnegotiated report on its client.
    reply = { status: 'ok', snapshot: { ...snapshot, capabilities: captureFeatures } }
    expect(await list()).toEqual(legacy)
    // Known extensions are still strictly validated, never a catch-all for extra data.
    reply = { status: 'ok', snapshot: { ...snapshot, capabilities: { ...captureFeatures, extra: true } } }
    expect(await list()).toEqual({ status: 'unavailable' })
    reply = { status: 'ok', snapshot: { ...snapshot, extra: true } }
    expect(await list()).toEqual({ status: 'unavailable' })
  } finally {
    await client.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(cwd, { recursive: true, force: true })
  }
})
