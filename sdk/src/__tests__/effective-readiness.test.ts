import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { askUserParams } from '@codebuff/common/tools/params/tool/ask-user'

import { OpenbuffClient } from '../client'
import { silentLogger } from './fixtures/fake-llm-server'

import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { ClientToolOverrides } from '../run'

const baseURL = 'https://readiness-fixture.invalid/v1'
const root: AgentDefinition = {
  id: 'readiness-root',
  displayName: 'Readiness root',
  model: 'fixture/root-model',
  systemPrompt: 'READINESS-ROOT',
  outputMode: 'last_message',
}

type RequestBody = {
  model: string
  messages: Array<{ role: string; content: string }>
  tools?: Array<{ function: { name: string } }>
}

type Reply = { content: string } | { tool: string; input: object }

function replyStream(reply: Reply) {
  const packet = (delta: object, finishReason: string | null) =>
    `data: ${JSON.stringify({
      id: 'readiness-fixture',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`
  const delta = 'tool' in reply
    ? { tool_calls: [{ index: 0, id: 'fixture-call', type: 'function', function: {
        name: reply.tool, arguments: JSON.stringify(reply.input),
      } }] }
    : reply
  return new Response(
    packet({ role: 'assistant', ...delta }, null) +
    packet({}, 'tool' in reply ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

async function runFixture({ agent, children = [], routes, overrideTools, reply }: {
  agent: AgentDefinition
  children?: AgentDefinition[]
  routes?: Record<string, string>
  overrideTools?: ClientToolOverrides
  reply: (body: RequestBody) => Reply
}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-effective-readiness-')))
  const configPath = join(cwd, 'openbuff.json')
  const requests: RequestBody[] = []
  const events: PrintModeEvent[] = []
  // Exercise the real config, routing, provider serialization and runtime;
  // intercept only HTTP transport. No sockets, nor delegation to real fetch.
  const transport = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      expect(url).toBe(`${baseURL}/chat/completions`)
      const body = JSON.parse(String(init?.body)) as RequestBody
      requests.push(body)
      return replyStream(reply(body))
    },
    { preconnect() { throw new Error('Readiness fixture cannot preconnect') } },
  ))
  try {
    writeFileSync(configPath, JSON.stringify({
      defaultModel: root.model,
      ...(routes && { agents: routes }),
      providers: { fixture: {
        type: 'openai-compatible',
        baseURL,
        models: ['root-model', 'child-model'],
      } },
    }))
    const result = await new OpenbuffClient({
      cwd,
      projectFiles: {},
      knowledgeFiles: {},
      userKnowledgeFiles: {},
      repositoryIntelligence: false,
      harnessStateDir: join(cwd, 'harness'),
      logger: silentLogger,
      runTimeoutMs: 5_000,
      handleEvent: (event) => { events.push(event) },
      hostConfiguration: {
        environment: { OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1', OPENBUFF_PROCESS_SUPERVISION: '0' },
        platform: process.platform,
        invocationCwd: cwd,
        projectRoot: cwd,
        home: { kind: 'none' },
        globals: { kind: 'disabled' },
        selection: { kind: 'explicit', path: configPath, required: true },
        trust: { ancestorConfig: false, projectReadableRoots: false },
      },
      overrideTools,
    }).run({ agent, agentDefinitions: children, prompt: 'Run the readiness fixture.' })
    return { result, requests, events }
  } finally {
    transport.mockRestore()
    rmSync(cwd, { recursive: true, force: true })
  }
}

const question = {
  question: 'Which option?',
  options: [{ label: 'First' }, { label: 'Second' }],
  multiSelect: false,
}
const answered = { answers: [{ questionIndex: 0, selectedOption: 'Second' }] }
const skipped = { skipped: true }
const malformed = { errorMessage: 'private adapter diagnostic', answers: [{ questionIndex: 0 }] }
const unavailable = { status: 'unavailable', skipped: true, errorCode: 'ask_user_unavailable' } as const

const wireNames = (body: RequestBody) => body.tools?.map(({ function: tool }) => tool.name) ?? []
const toolHelp = (body: RequestBody) => JSON.stringify(body.messages).split('Prepared model tools: ')[1]?.split('\\n')[0]

for (const fixture of [
  { label: 'no SDK override', hostResult: undefined, expected: unavailable },
  { label: 'an interactive host answer', hostResult: answered, expected: answered },
  { label: 'an explicit host skip', hostResult: skipped, expected: skipped },
  { label: 'a malformed host result', hostResult: malformed, expected: unavailable },
]) {
  test(`ask_user retains a correlated result with ${fixture.label}`, async () => {
    let hostCalls = 0
    const { hostResult, expected } = fixture
    const { result, requests, events } = await runFixture({
      agent: { ...root, toolNames: ['ask_user'] },
      overrideTools: hostResult && {
        ask_user: async (input) => {
          hostCalls++
          expect(input.questions).toEqual([question])
          return [{ type: 'json', value: hostResult }]
        },
      },
      reply: (body) => body.messages.some(({ role }) => role === 'tool')
        ? { content: 'Root continued after elicitation.' }
        : { tool: 'ask_user', input: { questions: [question] } },
    })

    expect(result.runOutcome?.termination, JSON.stringify(result.output)).toBe('completed')
    expect(requests.map(({ model }) => model)).toEqual(['root-model', 'root-model'])
    expect(wireNames(requests[0]!)).toEqual(['ask_user'])
    expect(toolHelp(requests[0]!)).toBe('ask_user')
    expect(JSON.stringify(requests[0]?.messages)).toContain('Requires host: ask_user (interactive elicitation)')
    const call = events.find((event): event is Extract<(typeof events)[number], { type: 'tool_call' }> =>
      event.type === 'tool_call' && event.toolName === 'ask_user',
    )
    if (!call) throw new Error('ask_user call was not published')
    const results = events.filter((event): event is Extract<(typeof events)[number], { type: 'tool_result' }> =>
      event.type === 'tool_result' && event.toolName === 'ask_user',
    )
    expect(results).toHaveLength(1)
    expect(results[0]?.toolCallId).toBe(call.toolCallId)
    const output = askUserParams.outputSchema.parse(results[0]?.output)
    expect(output[0].value).toMatchObject(expected)
    expect(hostCalls).toBe(hostResult ? 1 : 0)
    const providerResult = requests[1]?.messages.find(({ role }) => role === 'tool')?.content
    expect(providerResult).toBeDefined()
    if (expected === unavailable) {
      expect(providerResult).toContain('ask_user_unavailable')
      expect(JSON.stringify(results)).not.toContain('private adapter diagnostic')
      expect(providerResult).not.toContain('private adapter diagnostic')
      expect(providerResult).not.toContain('Tool not implemented in SDK')
    } else {
      expect(output[0].value).toEqual(expected)
      expect(providerResult).toContain('answers' in expected ? 'Second' : '"skipped":true')
    }
  })
}

test('a generator with omitted programmaticToolNames still publishes the exact tool surface', async () => {
  const { result, requests } = await runFixture({
    agent: {
      ...root,
      toolNames: ['edit_transaction'],
      handleSteps: function* () { yield 'STEP' },
    },
    reply: () => ({ content: 'No edit requested.' }),
  })

  expect(result.runOutcome?.termination, JSON.stringify(result.output)).toBe('completed')
  expect(requests.map(wireNames)).toEqual([['edit_transaction']])
  expect(toolHelp(requests[0]!)).toBe('edit_transaction')
  const help = JSON.stringify(requests[0]?.messages)
  expect(help).toContain('Generator only: add_message, set_messages, set_output, end_turn')
  expect(help).toContain('Compatibility only (not published): apply_patch → edit_transaction, apply_smart_patch → edit_transaction')
})

test('prepared tool help keeps model schemas, loadable tiers and generator tools separate', async () => {
  let step = 0
  const { result, requests, events } = await runFixture({
    agent: {
      ...root,
      toolNames: ['read_files', 'not_a_registered_tool'],
      programmaticToolNames: ['git_status', 'get_task'],
      programmaticConfig: {
        planOnly: true,
        progressiveToolDisclosure: true,
        fullToolSurface: ['read_files', 'get_task'],
      },
      handleSteps: function* () {
        yield 'STEP'
        yield 'STEP'
        yield 'STEP'
      },
    },
    reply: () => {
      if (++step === 1) return { tool: 'tool_load', input: { tier: 'audit' } }
      if (step === 2) return { tool: 'get_task', input: {} }
      return { content: 'Tier fixture completed.' }
    },
  })

  expect(result.runOutcome?.termination, JSON.stringify(result.output)).toBe('completed')
  expect(requests.map(wireNames)).toEqual([
    ['read_files', 'tool_search', 'tool_load'],
    ['read_files', 'tool_search', 'tool_load', 'get_task'],
    ['read_files', 'tool_search', 'tool_load', 'get_task'],
  ])
  expect(events.filter((event) => event.type === 'tool_result').map(({ toolName }) => toolName)).toEqual(['tool_load', 'get_task'])
  for (const request of requests) expect(toolHelp(request)).toBe(wireNames(request).join(', '))
  const initial = JSON.stringify(requests[0]?.messages)
  expect(initial).toContain('Loadable via tool_load (audit): get_task')
  expect(initial).toMatch(/Generator only:[^\\]+git_status/)
  expect(initial).toContain('Unavailable (actor or mode):')
  expect(initial).toContain('edit_transaction')
  expect(initial).toContain('Unknown (no prepared definition): 1')
  expect(initial).not.toContain('not_a_registered_tool')
  expect(JSON.stringify(requests[1]?.messages)).not.toContain('Loadable via tool_load (audit): get_task')
})

test('a ready root gets a failed child route and a successful routed sibling without using root fallback', async () => {
  const missing = { ...root, id: 'readiness-missing', systemPrompt: 'UNROUTED-CHILD' }
  const ready = { ...root, id: 'readiness-ready', systemPrompt: 'ROUTED-CHILD' }
  const { result, requests, events } = await runFixture({
    agent: {
      ...root,
      spawnableAgentToolMode: 'generic',
      spawnableAgents: [missing.id, ready.id],
      toolNames: ['spawn_agents'],
    },
    children: [missing, ready],
    routes: { [missing.id]: 'unmapped/child-model', [ready.id]: 'fixture/child-model' },
    reply: (body) => {
      const messages = JSON.stringify(body.messages)
      expect(messages).not.toContain('UNROUTED-CHILD')
      if (body.model === 'child-model') {
        expect(messages).toContain('ROUTED-CHILD')
        return { content: 'Routed sibling completed.' }
      }
      if (body.messages.some(({ role }) => role === 'tool')) return { content: 'Ready root finished.' }
      return { tool: 'spawn_agents', input: { agents: [missing, ready].map(({ id }) => ({ agent_type: id })) } }
    },
  })

  expect(result.runOutcome?.termination, JSON.stringify(result.output)).toBe('completed')
  expect(requests.map(({ model }) => model)).toEqual(['root-model', 'child-model', 'root-model'])
  const call = events.find((event): event is Extract<(typeof events)[number], { type: 'tool_call' }> =>
    event.type === 'tool_call' && event.toolName === 'spawn_agents',
  )
  expect(call).toBeDefined()
  const finishes = events.filter(event => event.type === 'subagent_finish')
  expect(finishes).toHaveLength(2)
  expect(finishes.find(({ agentType }) => agentType === missing.id)).toMatchObject({
    spawnToolCallId: call?.toolCallId,
    spawnIndex: 0,
    runOutcome: {
      termination: 'failed',
      cause: { message: expect.stringContaining('unmapped/child-model') },
    },
  })
  expect(finishes.find(({ agentType }) => agentType === ready.id)).toMatchObject({
    spawnToolCallId: call?.toolCallId,
    spawnIndex: 1,
    runOutcome: { termination: 'completed' },
  })
  const providerResult = requests[2]?.messages.find(({ role }) => role === 'tool')?.content
  expect(providerResult).toContain('unmapped/child-model')
  expect(providerResult).toContain('Routed sibling completed.')
})

test('an invalid named child route is refused before launch with its own redacted member result', async () => {
  const missing = { ...root, id: 'readiness-named-child', systemPrompt: 'UNROUTABLE-NAMED-CHILD' }
  const { result, requests, events } = await runFixture({
    agent: { ...root, toolNames: ['spawn_agents'], spawnableAgentToolMode: 'generic', spawnableAgents: [missing.id] },
    children: [missing], routes: { [missing.id]: 'route:missing-child-route-fixture' },
    reply: body => body.messages.some(({ role }) => role === 'tool')
      ? { content: 'Alternate path after an unavailable child.' }
      : { tool: 'spawn_agents', input: { agents: [{ agent_type: missing.id }] } },
  })
  expect(result.runOutcome?.termination).toBe('completed')
  expect(requests.map(({ model }) => model)).toEqual(['root-model', 'root-model'])
  expect(JSON.stringify(requests)).not.toContain('UNROUTABLE-NAMED-CHILD')
  expect(events.filter(({ type }) => type === 'subagent_start' || type === 'subagent_finish')).toEqual([])
  const call = events.find(event => event.type === 'tool_call' && event.toolName === 'spawn_agents')
  const response = events.find(event => event.type === 'tool_result' && event.toolName === 'spawn_agents')
  expect(call).toBeDefined()
  expect(response).toMatchObject({
    toolCallId: call?.type === 'tool_call' ? call.toolCallId : undefined,
    output: [{ type: 'json', value: [{
      agentType: missing.id, spawnIndex: 0,
      value: { status: 'rejected', errorCode: 'child_route_unavailable' },
    }] }],
  })
  expect(requests[1]?.messages.find(({ role }) => role === 'tool')?.content).toContain('child_route_unavailable')
  expect(JSON.stringify(response)).not.toContain('missing-child-route-fixture')
})
