import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'bun:test'

import { OpenbuffClient } from '../client'
import { createRunSteering } from '../run-steering'
import { silentLogger } from './fixtures/fake-llm-server'

import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { PrintModeSubagentStart } from '@codebuff/common/types/print-mode'

const parent: AgentDefinition = {
  id: 'steering-parent',
  displayName: 'Steering parent',
  model: 'fixture/model',
  toolNames: ['spawn_agents'],
  spawnableAgents: ['steering-child'],
  spawnableAgentToolMode: 'generic',
  systemPrompt: 'ROOT-ACTOR-MARKER',
}
const child: AgentDefinition = {
  id: 'steering-child',
  displayName: 'Steering child',
  model: 'fixture/model',
  toolNames: [],
  systemPrompt: 'CHILD-ACTOR-MARKER',
}

const agents = [
  { agent_type: child.id, prompt: 'FIRST-CHILD-TASK' },
  { agent_type: child.id, prompt: 'SECOND-CHILD-TASK' },
]
const earlyRootNudge = 'EARLIER-ORCHESTRATOR-GUIDANCE'
const rootNudge = 'ORCHESTRATOR-ONLY-NUDGE'
const childNudge = 'SECOND-CHILD-ONLY-NUDGE'

function streamReply(delta: object, reason: 'stop' | 'tool_calls') {
  const sse = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
  return new Response(
    sse({
      id: 'fixture-message',
      choices: [{ index: 0, delta, finish_reason: null }],
    }) +
      sse({
        id: 'fixture-message',
        choices: [{ index: 0, delta: {}, finish_reason: reason }],
      }) +
      'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

for (const supervised of [false, true]) {
  test(`real local run steers the root and exactly one same-type child (supervised=${supervised})`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-steering-')))
    const config = join(root, 'provider.json')
    const gate = Promise.withResolvers<void>()
    const bothChildrenEntered = Promise.withResolvers<void>()
    const requests = new Map<string, string[]>()
    const starts = new Map<string, PrintModeSubagentStart>()
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const body = await request.text()
        const actor = body.includes('ROOT-ACTOR-MARKER')
          ? 'root'
          : body.includes('SECOND-CHILD-TASK')
            ? 'second'
            : 'first'
        const history = requests.get(actor) ?? []
        history.push(body)
        requests.set(actor, history)
        if (actor === 'root' && history.length === 1)
          return streamReply(
            {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'fixture-spawn',
                  type: 'function',
                  function: {
                    name: 'spawn_agents',
                    arguments: JSON.stringify({ agents }),
                  },
                },
              ],
            },
            'tool_calls',
          )
        if (actor !== 'root' && history.length === 1) {
          if (requests.has('first') && requests.has('second'))
            bothChildrenEntered.resolve()
          await gate.promise
        }
        return streamReply(
          { role: 'assistant', content: `Settled ${actor}` },
          'stop',
        )
      },
    })
    const steering = createRunSteering()
    const abort = new AbortController()
    writeFileSync(
      config,
      JSON.stringify({
        defaultModel: 'fixture/model',
        providers: {
          fixture: {
            type: 'openai-compatible',
            models: ['model'],
            baseURL: `http://127.0.0.1:${server.port}/v1`,
          },
        },
      }),
    )
    const client = new OpenbuffClient({
      cwd: root,
      projectFiles: {},
      knowledgeFiles: {},
      userKnowledgeFiles: {},
      repositoryIntelligence: false,
      harnessStateDir: join(root, 'harness'),
      logger: silentLogger,
      runTimeoutMs: 12_000,
      hostConfiguration: {
        environment: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          OPENBUFF_PROCESS_SUPERVISION: supervised ? '1' : '0',
          OPENBUFF_TELEMETRY: '0',
          DO_NOT_TRACK: '1',
        },
        platform: process.platform,
        invocationCwd: root,
        projectRoot: root,
        home: { kind: 'none' },
        globals: { kind: 'disabled' },
        selection: { kind: 'explicit', path: config, required: true },
        trust: { ancestorConfig: false, projectReadableRoots: false },
      },
    })
    const run = client.run({
      agent: parent,
      agentDefinitions: [child],
      prompt: 'Run the independent workers and report their results.',
      steering,
      signal: abort.signal,
      handleEvent(event) {
        if (event.type === 'subagent_start' && event.prompt)
          starts.set(event.prompt, event)
      },
    })
    try {
      await Promise.race([
        bothChildrenEntered.promise,
        run.then((result) => {
          throw new Error(
            `Run settled before both workers entered: ${JSON.stringify(result.output)}`,
          )
        }),
      ])
      const first = starts.get(agents[0]!.prompt)!
      const second = starts.get(agents[1]!.prompt)!
      expect(first.agentId).not.toBe(second.agentId)
      const earlyRootReceipt = steering.send({ text: earlyRootNudge })
      const rootReceipt = steering.send({ text: rootNudge })
      const childReceipt = steering.send({
        agentId: second.agentId,
        text: childNudge,
      })
      gate.resolve()
      expect(earlyRootReceipt.status).toBe('queued')
      expect(rootReceipt.status).toBe('queued')
      expect(childReceipt.status).toBe('queued')
      if (earlyRootReceipt.status !== 'queued' || rootReceipt.status !== 'queued' || childReceipt.status !== 'queued')
        throw new Error('The live steering batch was not queued')
      expect(await earlyRootReceipt.settled).toBe('applied')
      expect(await rootReceipt.settled).toBe('applied')
      expect(await childReceipt.settled).toBe('applied')
      const result = await run
      expect(result.runOutcome?.termination).toBe('completed')
      expect(requests.get('first')).toHaveLength(1)
      expect(requests.get('second')).toHaveLength(2)
      expect(requests.get('root')).toHaveLength(2)
      expect(requests.get('second')?.[0]).not.toContain(childNudge)
      expect(requests.get('second')?.[1]).toContain(childNudge)
      const nextRootRequest = requests.get('root')?.[1] ?? ''
      expect(nextRootRequest).toContain(earlyRootNudge)
      expect(nextRootRequest).toContain(rootNudge)
      expect(nextRootRequest.indexOf(earlyRootNudge)).toBeLessThan(nextRootRequest.indexOf(rootNudge))
      expect(requests.get('root')?.join()).not.toContain(childNudge)
      expect(requests.get('first')?.join()).not.toContain(childNudge)
      expect(requests.get('second')?.join()).not.toContain(rootNudge)
      expect(steering.send({ text: 'The run already ended' })).toMatchObject({
        reason: 'unavailable',
      })
    } finally {
      gate.resolve()
      abort.abort()
      await run
      server.stop(true)
      rmSync(root, { recursive: true, force: true })
    }
  }, 16_000)
}
