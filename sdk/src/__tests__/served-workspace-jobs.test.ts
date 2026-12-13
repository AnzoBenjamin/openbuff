import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { connect, createServer } from 'node:net'
import { Readable, Writable } from 'node:stream'
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk'
import { OPENBUFF_ACP_NS } from '@codebuff/common/protocol/acp-ext-v1'
import {
  WORKSPACE_JOBS_METHOD,
  servedJobsReplySchema,
} from '@codebuff/common/types/served-jobs'
import { join } from 'node:path'

import {
  AcpRemoteBackend,
  type AcpCoordinationOwnerRecord,
} from '../client/acp-client'
import { serveAcpOverSocket } from '../serve/socket-listener'
import { openWorkspaceJobStopStore } from '../serve/workspace-job-stop-store'
import { ServedWorkspaceJobs } from '../serve/workspace-jobs'
import { CoordinationHost } from '../services/coordination-session'
import { AcpSessionData } from '../services/acp/session-data'
import { getBackgroundJobAdapter, killBackgroundJob, localBackgroundWorktreeKey } from '../tools/background-jobs'
import { runTerminalCommand } from '../tools/run-terminal-command'
import {
  createRealExecutionProcessRecorder,
  createTerminalExecutionFixture,
} from './fixtures/b19-terminal-execution'

import { captureFeatures, legacyJobsReply, legacyOriginsReply } from './fixtures/jobs-v1'
import type { ServedJobsReply } from '@codebuff/common/types/served-jobs'
import type {
  WorkspaceJobStopStore,
  StoredWorkspaceJobStop,
} from '../serve/workspace-job-stop-store'
import type { WorkspaceJobSummary } from '../services/workspace-jobs'

const supported = test.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')
async function until<P extends ServedJobsReply['status']>(
  request: () => Promise<ServedJobsReply>,
  status: P,
  ready: (reply: Extract<ServedJobsReply, { status: P }>) => boolean = () =>
    true,
) {
  const deadline = performance.now() + 4_000
  do {
    const reply = await request()
    if (
      reply.status === status &&
      ready(reply as Extract<ServedJobsReply, { status: P }>)
    )
      return reply as Extract<ServedJobsReply, { status: P }>
    await Bun.sleep(30)
  } while (performance.now() < deadline)
  throw new Error(`Expected ${status} from the owned Jobs fixture`)
}

supported(
  'Jobs opt-in, exact owner/worktree, cursor redaction, actual stop, and durable restart over Unix ACP',
  async () => {
    const root = realpathSync(mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'openbuff-acp-jobs-')))
    const cwd = join(root, 'actual')
    const foreignCwd = join(root, 'other')
    mkdirSync(cwd)
    mkdirSync(foreignCwd)
    const socketPath = join(root, 'jobs.sock')
    const hostPath = join(root, 'owners.json')
    const storePath = `${socketPath}.job-stops.json`
    const token = 'local-jobs-fixture'
    const privateMarker = 'private_configured_job_secret_value'
    let calls = 0
    const listen = (allowWorkspaceJobs: boolean) =>
      serveAcpOverSocket({
        socketPath,
        token,
        allowWorkspaceJobs,
        projectRoot: root,
        coordinationHost: new CoordinationHost({ path: hostPath }),
        sessionData: new AcpSessionData(),
        activityCredentialValues: [privateMarker],
        promptHandler: async () => {
          calls++
          return { stopReason: 'end_turn' }
        },
      })
    const owners = new Map<string, AcpCoordinationOwnerRecord>()
    const open = (identity: string) =>
      new AcpRemoteBackend({
        kind: 'socket',
        socketPath,
        token,
        coordinationOwnerStore: (workspace) => ({
          key: `${identity}:${workspace}`,
          read: () => owners.get(`${identity}:${workspace}`),
          save: (record) => {
            owners.set(`${identity}:${workspace}`, record)
          },
        }),
      })
    let listener: ReturnType<typeof listen> | undefined
    const clients: AcpRemoteBackend[] = []
    let id: string | undefined
    const fixture = createTerminalExecutionFixture({
      projectRoot: cwd,
      spawn: createRealExecutionProcessRecorder().spawn,
    })
    try {
      listener = listen(false)
      await listener.ready
      const legacy = open('legacy')
      clients.push(legacy)
      expect(await legacy.jobs({ op: 'snapshot' }, { cwd })).toEqual({
        status: 'unsupported',
      })
      expect(legacy.currentSessionId).toBeUndefined()
      await legacy.close()
      await listener.close()

      listener = listen(true)
      await listener.ready
      const operator = open('operator')
      const foreign = open('foreign')
      clients.push(operator, foreign)
      const request = (value: Parameters<AcpRemoteBackend['jobs']>[0]) =>
        operator.jobs(value, { cwd })
      const initial = await until(() => request({ op: 'snapshot' }), 'ok')
      const { revision, generation } = initial.snapshot
      expect(initial.snapshot.capabilities).toEqual(captureFeatures)
      expect(initial.snapshot.jobs).toEqual([])
      const waiting = request({
        op: 'wait',
        generation,
        revision,
        waitId: 'initial-watch',
      })
      const program = join(cwd, 'tool.cjs')
      const portFile = join(cwd, 'owned-port')
      // The configured secret straddles the first backward page boundary.
      writeFileSync(
        program,
        `const server = require('node:http').createServer((_, res) => res.end('owned job')); server.listen(0, '127.0.0.1', () => { require('node:fs').writeFileSync(${JSON.stringify(portFile)}, String(server.address().port)); process.stdout.write('older:' + 'a'.repeat(25000) + ${JSON.stringify(privateMarker)} + 'b'.repeat(23983) + '\\nlatest-canary\\n'); })`,
      )
      const result = await runTerminalCommand({
        command: `exec ${JSON.stringify(Bun.which('node'))} ${JSON.stringify(program)}`,
        process_type: 'BACKGROUND',
        cwd,
        projectRoot: cwd,
        timeout_seconds: 60,
        workspaceSessionId: 'stable-fixture-session',
        executionContext: fixture.context,
        terminalShell: { executable: '/bin/bash', args: ['-c'] },
        getTerminalLaunchMetadata: fixture.getTerminalLaunchMetadata,
      })
      id = (result[0]?.value as { jobId?: string }).jobId
      if (!id) throw new Error('Did not start the owned Jobs fixture.')
      expect(await waiting).toMatchObject({
        status: 'ok',
        snapshot: {
          capabilities: captureFeatures,
          jobs: [
            expect.objectContaining({
              jobId: id,
              sessionId: 'stable-fixture-session',
            }),
          ],
        },
      })
      const checkPeer = async (offer: Record<string, number>) => {
        const socket = connect(socketPath)
        socket.on('error', () => {})
        try {
          socket.write(`${JSON.stringify({ type: 'openbuff.serve.auth', token })}\n`)
          const peer = new ClientSideConnection(
            () => ({ sessionUpdate: async () => {}, requestPermission: async () => { throw new Error('Unexpected approval') } }),
            ndJsonStream(Writable.toWeb(socket) as unknown as WritableStream<Uint8Array>, Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>),
          )
          const base = { coordination: 1, workspaceJobs: 1 }
          const negotiation = await peer.initialize({ protocolVersion: PROTOCOL_VERSION, _meta: { [OPENBUFF_ACP_NS]: { ...base, ...offer } } })
          const origins = offer.workspaceJobOrigins === 1
          const capabilities = offer.workspaceJobsCapabilities === 1
          expect(negotiation._meta?.[OPENBUFF_ACP_NS]).toEqual({
            ...base, ...(origins && { workspaceJobOrigins: 1 }), ...(capabilities && { workspaceJobsCapabilities: 1 }),
          })
          const { sessionId } = await peer.newSession({ cwd, mcpServers: [] })
          for (const request of [{ op: 'snapshot' }, { op: 'wait', generation, revision: Number.MAX_SAFE_INTEGER, waitId: 'observe' }]) {
            const raw = await peer.extMethod(WORKSPACE_JOBS_METHOD, { sessionId, request })
            const list = capabilities ? servedJobsReplySchema.parse(raw) : (origins ? legacyOriginsReply : legacyJobsReply).parse(raw)
            if (list.status !== 'ok') throw new Error('Expected a Jobs snapshot')
            expect(list.snapshot.jobs[0]).toMatchObject({ jobId: id, canStop: true })
            if (origins) expect(list.snapshot.jobs[0]).toHaveProperty('sessionId', 'stable-fixture-session')
            else expect(list.snapshot.jobs[0]).not.toHaveProperty('sessionId')
            if (capabilities) expect(list.snapshot).toHaveProperty('capabilities', captureFeatures)
            else expect(list.snapshot).not.toHaveProperty('capabilities')
          }
        } finally {
          socket.destroy()
        }
      }
      await checkPeer({})
      await checkPeer({ workspaceJobOrigins: 1, workspaceJobsCapabilities: 2 })
      await checkPeer({ workspaceJobsCapabilities: 1 })
      const output = await until(
        () => request({ op: 'output', generation, jobId: id! }),
        'output',
        (reply) => reply.output.text.includes('latest-canary'),
      )
      expect(output.output.nextBefore).toBeDefined()
      const earlier = await until(
        () =>
          request({
            op: 'output',
            generation,
            jobId: id!,
            before: output.output.nextBefore,
          }),
        'output',
      )
      expect(earlier.output.text).not.toBe(output.output.text)
      expect(getBackgroundJobAdapter(id)?.lastCheckCursor).toBeUndefined()
      const port = Number(readFileSync(portFile, 'utf8'))
      expect(port).toBeGreaterThan(0)
      const response = await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(1_000) })
      expect(await response.text()).toBe('owned job')
      const combined = `${earlier.output.text}${output.output.text}`
      expect(combined).not.toContain(privateMarker)
      expect(combined).not.toContain('configured_job_secret')
      expect(combined).toContain('*'.repeat(privateMarker.length))
      expect(
        (
          await until(
            () => foreign.jobs({ op: 'snapshot' }, { cwd: foreignCwd }),
            'ok',
          )
        ).snapshot.jobs,
      ).toEqual([])
      expect(
        await foreign.jobs(
          { op: 'output', generation, jobId: id },
          { cwd: foreignCwd },
        ),
      ).toEqual({ status: 'unavailable' })
      expect(
        await foreign.jobs(
          { op: 'stop', generation, jobId: id, requestId: 'foreign-stop' },
          { cwd: foreignCwd },
        ),
      ).toEqual({ status: 'unavailable' })
      expect(
        (await until(() => request({ op: 'snapshot' }), 'ok')).snapshot.jobs[0]
          ?.state,
      ).toBe('running')

      // Drain ServedWorkspaceJobs' 75 ms stdout-event debounce timer from
      // latest-canary before sampling the quiet baseline revision for wait.
      await Bun.sleep(150)
      const fresh = await until(() => request({ op: 'snapshot' }), 'ok')
      const controller = new AbortController()
      const cancelledWait = operator.jobs(
        {
          op: 'wait',
          generation,
          revision: fresh.snapshot.revision,
          waitId: 'cancel-this-wait',
        },
        { cwd, signal: controller.signal },
      )
      void cancelledWait.catch(() => {})
      await Bun.sleep(20)
      controller.abort(new Error('cancelled Jobs watch'))
      await expect(cancelledWait).rejects.toThrow('cancelled Jobs watch')
      await until(
        () =>
          request({
            op: 'wait',
            generation,
            revision: Number.MAX_SAFE_INTEGER,
            waitId: 'next-wait',
          }),
        'ok',
      )

      const stop = {
        op: 'stop',
        generation,
        jobId: id,
        requestId: 'owned-stop',
      } as const
      expect(await request(stop)).toMatchObject({
        status: 'receipt',
        receipt: { requestId: stop.requestId },
      })
      const settled = await until(
        () => request({ op: 'receipt', requestId: stop.requestId }),
        'receipt',
        (reply) => reply.receipt.status === 'confirmed',
      )
      expect(settled.receipt.state).toBe('stopped')
      const rebound = createServer()
      try {
        await new Promise<void>((resolve, reject) => {
          rebound.once('error', reject)
          rebound.listen(port, '127.0.0.1', resolve)
        })
      } finally {
        if (rebound.listening) await new Promise<void>((resolve) => rebound.close(() => resolve()))
      }
      expect(await request(stop)).toEqual(settled)
      const sessionId = operator.currentSessionId!
      await operator.detach()
      expect(await request({ ...stop, requestId: 'closed-seat' })).toEqual({
        status: 'unavailable',
      })
      await operator.attach(sessionId)
      expect(
        await request({ op: 'receipt', requestId: stop.requestId }),
      ).toEqual(settled)
      const takeover = open('operator')
      clients.push(takeover)
      expect(
        (await until(() => takeover.jobs({ op: 'snapshot' }, { cwd }), 'ok'))
          .snapshot.generation,
      ).toBe(generation)
      expect(takeover.currentSessionId).toBe(sessionId)
      expect(await request({ ...stop, requestId: 'displaced-seat' })).toEqual({
        status: 'unavailable',
      })
      await listener.close()

      const scope = createHash('sha256')
        .update(localBackgroundWorktreeKey(cwd))
        .digest('hex')
      const store = openWorkspaceJobStopStore(storePath)
      expect(
        store.put({
          scope,
          sessionId,
          receipt: {
            ...settled.receipt,
            requestId: 'incomplete-before-restart',
            status: 'requested',
          },
        }),
      ).toBe('ok')
      listener = listen(true)
      await listener.ready
      const resumed = open('operator')
      clients.push(resumed)
      const resumedView = await until(
        () => resumed.jobs({ op: 'snapshot' }, { cwd }),
        'ok',
      )
      expect(resumed.currentSessionId).toBe(sessionId)
      expect(resumedView.snapshot.generation).not.toBe(generation)
      expect(
        await resumed.jobs({ ...stop, requestId: 'stale-generation' }, { cwd }),
      ).toEqual({ status: 'stale' })
      expect(
        await resumed.jobs(
          { op: 'receipt', requestId: stop.requestId },
          { cwd },
        ),
      ).toEqual(settled)
      expect(
        await resumed.jobs(
          { op: 'receipt', requestId: 'incomplete-before-restart' },
          { cwd },
        ),
      ).toMatchObject({
        status: 'receipt',
        receipt: { status: 'unconfirmed', generation },
      })
      expect(calls).toBe(0)
    } finally {
      for (const client of clients) await client.close()
      await listener?.close()
      if (id) killBackgroundJob(id, 'SIGKILL')
      fixture.dispose()
      rmSync(root, { force: true, recursive: true })
    }
  },
  45_000,
)

test('a failed receipt reservation never dispatches; failed physical cleanup is unconfirmed', async () => {
  const cwd = realpathSync(
    mkdtempSync(join(tmpdir(), 'openbuff-jobs-reserve-')),
  )
  let rejectWrite = true
  let stops = 0
  let job: WorkspaceJobSummary = {
    jobId: 'test-job',
    label: 'owned command',
    runId: 'run',
    agentId: 'agent',
    state: 'running',
    createdAt: 0,
    canStop: true,
  }
  const receipts = new Map<string, StoredWorkspaceJobStop>()
  const store: WorkspaceJobStopStore = {
    read: () => [...receipts.values()],
    put(row) {
      if (rejectWrite) throw new Error('owned fixture storage unavailable')
      receipts.set(row.receipt.requestId, row)
      return 'ok'
    },
  }
  const host = new ServedWorkspaceJobs({
    store,
    open: () => ({
      snapshot: () => ({ jobs: [job], omitted: 0 }),
      job: () => job,
      output: () => undefined,
      outputPage: () => undefined,
      subscribe: () => () => {},
      stop: () => {
        stops++
        expect(ingress()?.status).toBe('requested')
        job = { ...job, state: 'stopping', cleanup: 'unconfirmed' }
        return 'requested'
      },
    }),
  })
  const ingress = () => receipts.get('try')?.receipt
  const signal = new AbortController().signal
  try {
    host.bind('owner', cwd)
    const snapshot = await host.control('owner', { op: 'snapshot' }, signal)
    if (snapshot.status !== 'ok')
      throw new Error('Owned fixture has no Jobs authority.')
    const request = {
      op: 'stop',
      jobId: job.jobId,
      requestId: 'try',
      generation: snapshot.snapshot.generation,
    } as const
    expect(await host.control('owner', request, signal)).toEqual({
      status: 'unavailable',
    })
    expect(stops).toBe(0)
    rejectWrite = false
    const reply = await host.control('owner', request, signal)
    expect(reply).toMatchObject({
      status: 'receipt',
      receipt: { status: 'unconfirmed', state: 'stopping' },
    })
    expect(await host.control('owner', request, signal)).toEqual(reply)
    expect(stops).toBe(1)
  } finally {
    host.close()
    rmSync(cwd, { force: true, recursive: true })
  }
})
