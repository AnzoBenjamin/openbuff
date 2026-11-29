import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'bun:test'

import { OpenbuffClient } from '../client'
import { createRunSteering, readDetachedWorkers } from '../run-steering'
import { CoordinationHost } from '../services/coordination-session'
import { silentLogger } from './fixtures/fake-llm-server'

import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'

const rootAgent: AgentDefinition = {
  id: 'mail-root',
  displayName: 'Root',
  model: 'local/fixture',
  systemPrompt: 'MAILBOX-ROOT-MARKER',
  toolNames: ['spawn_agents', 'agent_inbox', 'check_background_agent'],
  spawnableAgents: ['mail-child'],
  spawnableAgentToolMode: 'generic',
}
const childAgent: AgentDefinition = {
  id: 'mail-child',
  displayName: 'Worker',
  model: 'local/fixture',
  systemPrompt: 'BACKGROUND-WORKER-MARKER',
  toolNames: ['read_files'],
}
function response(terminal: boolean, payload: object) {
  const sse = (delta: object, finish_reason: string | null) =>
    `data: ${JSON.stringify({ id: 'mailbox-fixture', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
  return new Response(
    sse({ role: 'assistant', ...payload }, null) +
      sse({}, terminal ? 'stop' : 'tool_calls') +
      'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  )
}
const tool = (id: string, name: string, args: object) =>
  response(false, {
    tool_calls: [
      {
        index: 0,
        id,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  })

for (const { supervised, idle } of [
  { supervised: false, idle: false },
  { supervised: true, idle: false },
  { supervised: true, idle: true },
]) {
  test(`continues after detaching and receives two outcomes without a poll (supervised=${supervised}, idle=${idle})`, async () => {
    const cwd = realpathSync(
      mkdtempSync(join(tmpdir(), 'openbuff-background-inbox-')),
    )
    const configPath = join(cwd, 'provider.json')
    const storePath = join(cwd, 'mailbox.json')
    const coordination = idle
      ? new CoordinationHost({ path: storePath }).open('local-run')
      : undefined
    const rootRequests: string[] = []
    const firstWorkerRequests: string[] = []
    const secondWorkerRequests: string[] = []
    const firstWorkerStarted = Promise.withResolvers<void>()
    const steering = createRunSteering()
    const releaseFirst = Promise.withResolvers<void>()
    const releaseSecond = Promise.withResolvers<void>()
    const firstWait = Promise.withResolvers<void>()
    const secondWait = Promise.withResolvers<void>()
    const controller = new AbortController()
    const invoked: string[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const body = await request.text()
        if (body.includes('BACKGROUND-WORKER-MARKER')) {
          const first = body.includes('FIRST-WORKER-TASK')
          const requests = first ? firstWorkerRequests : secondWorkerRequests
          requests.push(body)
          if (first) firstWorkerStarted.resolve()
          await (first ? releaseFirst.promise : releaseSecond.promise)
          if (idle && first && requests.length === 1) {
            return tool('detached-read', 'read_files', {
              paths: ['detached.txt'],
            })
          }
          return response(true, {
            content: first ? 'FIRST-OUTCOME-CANARY' : 'SECOND-OUTCOME-CANARY',
          })
        }
        rootRequests.push(body)
        switch (rootRequests.length) {
          case 1:
            return tool('spawn', 'spawn_agents', {
              agents: ['FIRST-WORKER-TASK', 'SECOND-WORKER-TASK'].map(
                (prompt) => ({
                  agent_type: childAgent.id,
                  background: true,
                  prompt,
                }),
              ),
            })
          case 2:
            return idle
              ? response(true, {
                  content: 'Independent work finished; workers continue.',
                })
              : tool('first-wait', 'agent_inbox', {
                  op: 'wait',
                  timeout_seconds: 3,
                })
          case 3:
            return tool('second-wait', 'agent_inbox', {
              op: 'wait',
              timeout_seconds: 3,
            })
          default:
            return response(true, { content: 'Both results received.' })
        }
      },
    })
    writeFileSync(
      configPath,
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
    writeFileSync(join(cwd, 'detached.txt'), 'DETACHED-READ-CANARY')
    const client = new OpenbuffClient({
      cwd,
      projectFiles: { 'detached.txt': 'DETACHED-READ-CANARY' },
      knowledgeFiles: {},
      userKnowledgeFiles: {},
      repositoryIntelligence: false,
      harnessStateDir: join(cwd, 'harness'),
      logger: silentLogger,
      runTimeoutMs: 12_000,
      hostConfiguration: {
        environment: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          OPENBUFF_TELEMETRY: '0',
          DO_NOT_TRACK: '1',
          OPENBUFF_PROCESS_SUPERVISION: supervised ? '1' : '0',
        },
        platform: process.platform,
        invocationCwd: cwd,
        projectRoot: cwd,
        home: { kind: 'none' },
        globals: { kind: 'disabled' },
        selection: { kind: 'explicit', path: configPath, required: true },
        trust: { ancestorConfig: false, projectReadableRoots: false },
      },
    })
    const run = client.run({
      agent: rootAgent,
      prompt: 'Collect two results asynchronously.',
      agentDefinitions: [childAgent],
      coordination,
      steering,
      signal: controller.signal,
      handleEvent(event) {
        if (event.type !== 'tool_call') return
        invoked.push(event.toolName)
        if (
          event.toolName === 'agent_inbox' &&
          event.toolCallId === 'first-wait'
        )
          firstWait.resolve()
        if (
          event.toolName === 'agent_inbox' &&
          event.toolCallId === 'second-wait'
        )
          secondWait.resolve()
      },
    })
    const beforeFinish = (event: Promise<void>) =>
      Promise.race([
        event,
        run.then((state) => {
          throw new Error(`Turn settled early: ${JSON.stringify(state.output)}`)
        }),
      ])
    try {
      if (coordination) {
        const result = await run
        expect(result.runOutcome?.termination).toBe('completed')
        expect(rootRequests).toHaveLength(2)
        let view = (await coordination.control({ op: 'snapshot' })).snapshot!
        const received = () =>
          view.inbox.filter((message) => message.kind === 'completion').length
        expect(received()).toBe(0)
        await firstWorkerStarted.promise
        const [first, second] = readDetachedWorkers(steering)
        expect(first?.steerable).toBe(true)
        expect(second?.agentId).not.toBe(first?.agentId)
        expect(steering.canSend()).toBe(false)
        const guidance = steering.send({
          agentId: first!.agentId,
          text: 'DETACHED-STEER-CANARY',
        })
        if (guidance.status !== 'queued')
          throw new Error(`Detached steering rejected: ${guidance.reason}`)
        releaseFirst.resolve()
        releaseSecond.resolve()
        expect(await guidance.settled).toBe('applied')
        const deadline = AbortSignal.timeout(7000)
        while (received() < 2) {
          view = (
            await coordination.control(
              { op: 'wait', revision: view.revision },
              deadline,
            )
          ).snapshot!
        }
        const canaries = ['FIRST-OUTCOME-CANARY', 'SECOND-OUTCOME-CANARY']
        const retained = new CoordinationHost({ path: storePath })
          .open('local-run')
          .pending()
        expect(retained).toHaveLength(2)
        for (const canary of canaries) {
          expect(
            view.inbox.some(
              (notice) =>
                notice.text.includes(canary) &&
                notice.completion?.status === 'completed',
            ),
          ).toBe(true)
          expect(retained.some((notice) => notice.text.includes(canary))).toBe(
            true,
          )
        }
        expect(rootRequests).toHaveLength(2) // No paid wakeup or polling turn.
        expect(firstWorkerRequests[1]).toContain('DETACHED-STEER-CANARY')
        expect(firstWorkerRequests[1]).toContain('DETACHED-READ-CANARY')
        expect(secondWorkerRequests.join('')).not.toContain(
          'DETACHED-STEER-CANARY',
        )
        expect(steering.canSend(first!.agentId)).toBe(false)
        expect(
          readDetachedWorkers(steering).find(
            ({ agentId }) => agentId === first!.agentId,
          ),
        ).toMatchObject({
          active: false,
          steerable: false,
          outcome: 'completed',
          text: expect.stringContaining('FIRST-OUTCOME-CANARY'),
        })
        return
      }
      await beforeFinish(firstWait.promise)
      expect(rootRequests).toHaveLength(2)
      expect(rootRequests[1]).not.toContain('OUTCOME-CANARY')
      releaseFirst.resolve()
      await beforeFinish(secondWait.promise)
      expect(rootRequests[2]).toContain('FIRST-OUTCOME-CANARY')
      expect(rootRequests[2]).not.toContain('SECOND-OUTCOME-CANARY')
      releaseSecond.resolve()
      const result = await run
      expect(result.runOutcome?.termination).toBe('completed')
      expect(rootRequests).toHaveLength(4)
      expect(rootRequests[3]).toContain('SECOND-OUTCOME-CANARY')
      expect(invoked).toEqual(['spawn_agents', 'agent_inbox', 'agent_inbox'])
      expect(rootRequests[0]).not.toContain('check_background_agent')
    } finally {
      releaseFirst.resolve()
      releaseSecond.resolve()
      controller.abort()
      await run
      server.stop(true)
      rmSync(cwd, { recursive: true, force: true })
    }
  }, 16_000)
}
