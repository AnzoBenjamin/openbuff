import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'bun:test'

import { OpenbuffClient } from '../client'
import { AcpRemoteBackend } from '../client/acp-client'
import { runServe } from '../serve/serve'
import { AcpSessionData } from '../services/acp/session-data'
import { CoordinationHost } from '../services/coordination-session'
import { runAssignedCoordinationTask } from '../services/run-assigned-coordination-task'
import { createRunAgentMailbox } from '../services/run-agent-mailbox'
import { silentLogger } from './fixtures/fake-llm-server'

import type { CoordinationPort } from '../services/coordination-session'

async function link(lead: CoordinationPort, worker: CoordinationPort) {
  const invite = await lead.control({ op: 'invite', grants: ['assign'] })
  expect(invite.code).toBeDefined()
  expect(
    (await worker.control({ op: 'link', code: invite.code! })).status,
  ).toBe('ok')
}

async function offer(
  lead: CoordinationPort,
  worker: CoordinationPort,
  text: string,
) {
  const response = await lead.control({
    op: 'task',
    command: {
      action: 'offer',
      peer: worker.id,
      requestId: crypto.randomUUID(),
      text,
    },
  })
  expect(response.status).toBe('queued')
  const id = response.task!.id
  expect(
    (await worker.control({ op: 'task', command: { action: 'accept', id } }))
      .task?.status,
  ).toBe('accepted')
  return id
}

test('Lead assigns two independent sessions; cancellation aborts only its exact execution, and joined receipts survive restart', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-lead-')))
  const path = join(root, 'mailbox.json')
  try {
    const host = new CoordinationHost({ path })
    const lead = host.open('lead')
    const first = host.open('worker-a')
    const second = host.open('worker-b')
    const bystander = host.open('not-a-participant')
    await lead.control({ op: 'role', role: 'lead' })
    await link(lead, first)
    await link(lead, second)
    const actor = {
      agentId: 'main-agent',
      rootRunId: 'lead-run',
      runId: 'lead-run',
    }
    const mailbox = createRunAgentMailbox({
      session: lead,
      signal: new AbortController().signal,
      authorizeTool: () => true,
    })
    mailbox.open(actor, 'Lead', true)
    const response = await mailbox.receive({
      op: 'tool',
      actor,
      actionId: 'offer-a',
      input: {
        op: 'task',
        task: {
          action: 'offer',
          to: `session:${first.id}`,
          text: 'authoritative first request',
        },
      },
    })
    expect(response.toolReply?.status).toBe('queued')
    const a = response.toolReply!.task!.id
    const detail = { op: 'task', command: { action: 'detail', id: a } } as const
    expect((await first.control(detail)).taskPrompt).toBe(
      'authoritative first request',
    )
    expect((await bystander.control(detail)).taskPrompt).toBeUndefined()
    expect(
      (
        await first.control({
          op: 'task',
          command: { action: 'accept', id: a },
        })
      ).task?.status,
    ).toBe('accepted')
    const b = await offer(lead, second, 'authoritative second request')
    expect(
      (
        await bystander.control({
          op: 'task',
          command: { action: 'status', id: a },
        })
      ).task,
    ).toBeUndefined()
    expect(lead.pending()).toEqual([])

    const startedA = Promise.withResolvers<void>()
    const startedB = Promise.withResolvers<void>()
    const releaseB = Promise.withResolvers<void>()
    const runA = runAssignedCoordinationTask({
      id: a,
      port: first,
      execute: async ({ prompt }, signal) => {
        expect(prompt).toBe('authoritative first request')
        startedA.resolve()
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          )
        return {
          output: { type: 'error', message: 'cancelled by dispatcher' },
          runOutcome: { termination: 'cancelled' },
        }
      },
    })
    const runB = runAssignedCoordinationTask({
      id: b,
      port: second,
      execute: async ({ prompt }, signal) => {
        expect(prompt).toBe('authoritative second request')
        startedB.resolve()
        await releaseB.promise
        expect(signal.aborted).toBe(false)
        return {
          output: {
            type: 'lastMessage',
            value: [{ type: 'text', text: 'bounded result' }],
          },
          runOutcome: { termination: 'completed' },
        }
      },
    })
    await Promise.all([startedA.promise, startedB.promise])
    expect(first.bindLive(() => undefined)).toBeUndefined()
    expect(
      (await lead.control({ op: 'task', command: { action: 'cancel', id: a } }))
        .task?.status,
    ).toBe('cancelling')
    expect((await runA).runOutcome?.termination).toBe('cancelled')
    releaseB.resolve()
    expect((await runB).runOutcome?.termination).toBe('completed')
    const receipts =
      (await mailbox.receive({ op: 'take', actor })).messages ?? []
    expect(receipts.map((item) => item.completion)).toEqual([
      { jobId: a, status: 'cancelled' },
      { jobId: b, status: 'completed' },
    ])
    expect(receipts[1]?.text).toContain('bounded result')
    expect(first.pending()).toEqual([])
    await mailbox.receive({ op: 'ack', actor, ids: [receipts[0]!.id] })
    const reopened = new CoordinationHost({ path }).open('lead')
    expect(reopened.pending().map((item) => item.completion?.jobId)).toEqual([
      b,
    ])
    expect(
      (await reopened.control({ op: 'snapshot' })).snapshot?.tasks
        ?.map((item) => item.status)
        .sort(),
    ).toEqual(['cancelled', 'completed'])
  } finally {
    rmSync(root, { force: true, recursive: true })
  }
}, 10_000)

for (const remote of [false, true])
  test.skipIf(remote && !process.geteuid)(
    `executes only the accepted authoritative prompt (ACP=${remote})`,
    async () => {
      const root = realpathSync(
        mkdtempSync(join(tmpdir(), 'openbuff-lead-wire-')),
      )
      const requests: string[] = []
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
          requests.push(await request.text())
          const sse = (delta: object, finish_reason: string | null) =>
            `data: ${JSON.stringify({ id: 'managed-task', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
          return new Response(
            sse({ role: 'assistant', content: 'WORKER-RESULT-CANARY' }, null) +
              sse({}, 'stop') +
              'data: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          )
        },
      })
      const config = join(root, 'provider.json')
      let listener: ReturnType<typeof runServe> | undefined
      let backend: AcpRemoteBackend | undefined
      try {
        writeFileSync(
          config,
          JSON.stringify({
            defaultModel: 'local/fixture',
            providers: {
              local: {
                type: 'openai-compatible',
                models: ['fixture'],
                baseURL: `http://127.0.0.1:${server.port}/v1`,
              },
            },
          }),
        )
        const host = new CoordinationHost({ path: join(root, 'mail.json') })
        const lead = host.open('lead')
        const template = {
          id: 'worker',
          displayName: 'Worker',
          model: 'local/fixture',
          outputMode: 'last_message' as const,
          toolNames: [],
        }
        await lead.control({ op: 'role', role: 'lead' })
        const client = new OpenbuffClient({
          agentDefinitions: [template],
          cwd: root,
          projectFiles: {},
          knowledgeFiles: {},
          userKnowledgeFiles: {},
          repositoryIntelligence: false,
          harnessStateDir: join(root, 'harness'),
          logger: silentLogger,
          runTimeoutMs: 8_000,
          hostConfiguration: {
            environment: { DO_NOT_TRACK: '1', OPENBUFF_TELEMETRY: '0' },
            platform: process.platform,
            invocationCwd: root,
            projectRoot: root,
            home: { kind: 'none' },
            globals: { kind: 'disabled' },
            selection: { kind: 'explicit', path: config, required: true },
            trust: { ancestorConfig: false, projectReadableRoots: false },
          },
        })
        if (remote) {
          const socketPath = join(root, 'worker.sock')
          const token = 'local-assignment-fixture'
          listener = runServe({
            client,
            sessionData: new AcpSessionData(),
            agentId: template.id,
            transport: { kind: 'socket', socketPath, token },
            projectRoot: root,
            coordinationHost: host,
            logger: silentLogger,
          })
          await listener.ready
          backend = new AcpRemoteBackend({ kind: 'socket', socketPath, token })
          await backend.prepareSession({ cwd: root })
          expect(backend.currentSessionId).toMatch(/^openbuff-coordination-/)
        }
        const worker = host.open(backend?.currentSessionId ?? 'worker')
        await link(lead, worker)
        const execute = (coordinationTaskId: string) => {
          const options = { prompt: 'LOCAL-CAPTION-ONLY', coordinationTaskId }
          return backend
            ? backend.run({ ...options, agent: template.id, cwd: root })
            : client.run({ ...options, agent: template, coordination: worker })
        }
        expect((await execute('unaccepted')).runOutcome?.termination).toBe(
          'failed',
        )
        const id = await offer(lead, worker, 'AUTHORITATIVE-ASSIGNMENT-CANARY')
        expect(requests).toHaveLength(0)
        const result = await execute(id)
        expect(result.runOutcome?.termination).toBe('completed')
        expect(requests).toHaveLength(1)
        expect(requests[0]).toContain('AUTHORITATIVE-ASSIGNMENT-CANARY')
        expect(requests[0]).not.toContain('LOCAL-CAPTION-ONLY')
        expect(result.output.type).toBe('lastMessage')
        expect(JSON.stringify(result.output)).toContain('WORKER-RESULT-CANARY')
        expect(lead.pending().at(0)).toMatchObject({
          completion: { jobId: id, status: 'completed' },
          text: expect.stringContaining('WORKER-RESULT-CANARY'),
        })
        expect((await execute(id)).runOutcome?.termination).toBe('failed')
        expect(requests).toHaveLength(1)
      } finally {
        await backend?.close()
        await listener?.close()
        server.stop(true)
        rmSync(root, { force: true, recursive: true })
      }
    },
    15_000,
  )
