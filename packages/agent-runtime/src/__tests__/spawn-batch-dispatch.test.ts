import { mockFileContext, TEST_AGENT_RUNTIME_IMPL } from '@codebuff/common/testing/fixtures/agent-runtime'
import { getInitialSessionState } from '@codebuff/common/types/session-state'
import { promptSuccess } from '@codebuff/common/util/error'
import { expect, test } from 'bun:test'
import { z } from 'zod/v4'

import {
  bindModelSpawnCatalog,
  buildAgentToolSet,
  modelToolNamesWithSpawnCatalog,
  resolveModelSpawnCatalog,
} from '../templates/prompts'
import { getToolSet } from '../tools/prompts'
import { processStream } from '../tools/stream-parser'

import type { AgentTemplate } from '../templates/types'
import type { StreamChunk } from '@codebuff/common/types/contracts/llm'
import type { PrintModeEvent, PrintModeToolResult } from '@codebuff/common/types/print-mode'
import type { ToolSet } from 'ai'

const child: AgentTemplate = {
  id: 'local-reader',
  displayName: 'Local reader',
  spawnerPrompt: 'Test child',
  model: 'claude-3-5-sonnet-20241022',
  inputSchema: { params: z.object({ label: z.string() }) },
  outputMode: 'last_message',
  includeMessageHistory: false,
  inheritParentSystemPrompt: false,
  mcpServers: {},
  toolNames: ['end_turn'],
  spawnableAgents: [],
  systemPrompt: '',
  instructionsPrompt: '',
  stepPrompt: '',
}

const parent: AgentTemplate = {
  ...child,
  id: 'dispatch-parent',
  inputSchema: {},
  toolNames: ['spawn_agents'],
  spawnableAgents: ['local-reader', 'missing-reader', 'git-committer'],
  spawnableAgentToolMode: 'generic',
}

const input = {
  agents: [
    { agent_type: 'off-roster', params: { label: 'denied' } },
    { agent_type: 'local_reader', params: { label: 'first' } },
    { agent_type: 'missing-reader', params: { label: 'unavailable' } },
    { agent_type: 'local-reader', params: { extra: 'invalid-secret' } },
    {
      agent_type: 'local-reader',
      params: { label: 'overclaimed' },
      handoff: {
        schemaVersion: 1,
        taskId: 'test-task',
        role: 'specialist',
        objective: 'Read',
        requirements: [],
        acceptanceCriteria: [],
        context: {},
        nonGoals: [],
        findings: [],
        permissions: { allowedTools: ['write_file'], readablePaths: [], writablePaths: [] },
      },
    },
    { agent_type: 'git_committer' },
    { agent_type: 'local-reader', params: { label: 'last' } },
  ],
}

const publishedChildId = 'acme/local-reader@1.0.0'

async function dispatch(batch: unknown, options: {
  toolName?: string
  xml?: boolean
  agentTemplate?: AgentTemplate
  agentTemplates?: Record<string, AgentTemplate>
  unboundTools?: ToolSet
  dispatchTemplate?: AgentTemplate
  dispatchRegistry?: Record<string, AgentTemplate>
} = {}) {
  const agentTemplate = options.agentTemplate ?? parent
  const localAgentTemplates = {
    [agentTemplate.id]: agentTemplate,
    [child.id]: child,
    'off-roster': { ...child, id: 'off-roster' },
    'git-committer': { ...child, id: 'git-committer' },
    ...options.agentTemplates,
  }
  const { mainAgentState: agentState } = getInitialSessionState(mockFileContext)
  Object.assign(agentState, { canSuggestFollowups: false })
  const events: PrintModeEvent[] = []
  const warnings: unknown[] = []
  const logger = { ...TEST_AGENT_RUNTIME_IMPL.logger, warn: (...args: unknown[]) => { warnings.push(args) } }
  const catalogParams = {
    ...TEST_AGENT_RUNTIME_IMPL,
    spawnableAgents: agentTemplate.spawnableAgents,
    spawnableAgentToolMode: agentTemplate.spawnableAgentToolMode,
    agentTemplates: localAgentTemplates,
    logger,
  }
  const catalog = await resolveModelSpawnCatalog(catalogParams)
  const tools = options.unboundTools ?? await getToolSet({
    toolNames: modelToolNamesWithSpawnCatalog(agentTemplate.toolNames, catalog),
    agentTools: await buildAgentToolSet({ ...catalogParams, modelSpawnCatalog: catalog }),
    spawnableAgentTypes: catalog.targets.map(target => target.agentType),
    additionalToolDefinitions: async () => ({}),
    skills: {},
  })
  if (!options.unboundTools) bindModelSpawnCatalog(tools, catalog)

  const toolName = options.toolName ?? 'spawn_agents'
  const childModels: AgentTemplate['model'][] = []
  async function* stream(): AsyncGenerator<StreamChunk, ReturnType<typeof promptSuccess<string>>> {
    if (options.xml) {
      yield { type: 'text', text: `<codebuff_tool_call>${JSON.stringify({ cb_tool_name: toolName, ...(batch as object) })}</codebuff_tool_call>` }
    } else {
      yield { type: 'tool-call', toolName, toolCallId: 'mixed-spawn', input: batch as Record<string, unknown> }
    }
    return promptSuccess('parent-message')
  }
  const result = await processStream({
    ...TEST_AGENT_RUNTIME_IMPL,
    sendAction: () => {},
    sendSubagentChunk: () => {},
    promptAiSdkStream: async function* ({ model }) {
      childModels.push(model)
      yield { type: 'text', text: 'Child completed locally.' }
      yield { type: 'tool-call', toolName: 'end_turn', toolCallId: 'child-end', input: {} }
      return promptSuccess('child-message')
    },
    agentContext: {},
    agentState,
    agentStepId: 'parent-step',
    agentTemplate: options.dispatchTemplate ?? agentTemplate,
    ancestorRunIds: [],
    clientSessionId: 'test-session',
    fileContext: mockFileContext,
    fingerprintId: 'test-fingerprint',
    fullResponse: '',
    localAgentTemplates: { ...localAgentTemplates, ...options.dispatchRegistry },
    logger,
    fetch: Object.assign(
      () => { throw new Error('Unexpected provider request in hermetic spawn test') },
      { preconnect: () => { throw new Error('Unexpected network preconnect in hermetic spawn test') } },
    ),
    requestToolCall: async () => { throw new Error('Unexpected host tool dispatch in hermetic spawn test') },
    messages: [],
    prompt: 'Submit a mixed batch',
    repoId: undefined,
    repoUrl: undefined,
    runId: 'parent-run',
    signal: new AbortController().signal,
    stream: stream(),
    system: 'test system',
    tools,
    userId: 'test-user',
    userInputId: 'test-input',
    onCostCalculated: async () => {},
    onResponseChunk: (chunk) => { if (typeof chunk !== 'string') events.push(chunk) },
  })
  return { result, events, childPrompts: childModels.length, childModels, history: agentState.messageHistory, tools, warnings }
}

test.each([false, true])('native/text direct catalog dispatch retains its provider pair (XML: %s)', async (xml) => {
  const directParent = { ...parent, spawnableAgentToolMode: undefined, toolNames: [], spawnableAgents: [publishedChildId] }
  const { result, tools, events, childModels, history } = await dispatch({
    params: { label: 'body' }, agent_type: 'off-roster', agents: [{ agent_type: 'off-roster' }],
  }, {
    xml, toolName: 'local_reader', agentTemplate: directParent,
    // Change the live roster after publication. Only the original bound target is authorized.
    dispatchTemplate: { ...directParent, spawnableAgents: ['off-roster'] },
    agentTemplates: { [publishedChildId]: child },
    dispatchRegistry: { [publishedChildId]: { ...child, model: 'not-the-published-model' } },
  })
  expect(Object.keys(tools)).toEqual(['local_reader'])
  expect(childModels).toEqual([child.model])
  expect(result.toolCalls[0]).toMatchObject({ toolName: 'spawn_agents', input: { agents: [{ agent_type: publishedChildId }] } })
  const callId = result.toolCalls[0]?.toolCallId
  expect(events.find(event => event.type === 'subagent_start')).toMatchObject({ spawnIndex: 0, spawnToolCallId: callId })
  expect(history).toMatchObject([
    { role: 'assistant', content: [{ type: 'tool-call', toolName: 'local_reader', toolCallId: callId, input: { params: { label: 'body' } } }] },
    { role: 'tool', toolName: 'local_reader', toolCallId: callId },
  ])
  expect(JSON.stringify(history)).not.toContain('off-roster')
  const fakeGenericCall = await dispatch({
    agents: [{ agent_type: publishedChildId, params: { label: 'no generic grant' } }],
    directSpawnToolName: 'local_reader',
  }, { xml, agentTemplate: directParent, agentTemplates: { [publishedChildId]: child } })
  expect(fakeGenericCall.childPrompts).toBe(0)
  expect(fakeGenericCall.history.map(message => message.role)).toEqual(['user'])
})

test.each([false, true])('generic routes only published selectors and keeps omissions diagnostic (XML: %s)', async (xml) => {
  const agentTemplate = {
    ...parent, id: 'base', toolNames: ['spawn_agents', 'spawn_agent_inline'],
    spawnableAgents: [publishedChildId, 'lost-reader', 'clash-id', 'clash_id', 'apply-patch', 'read-slices', 'pruner-alias'],
  }
  const agentTemplates = { [publishedChildId]: child, 'pruner-alias': { ...child, id: 'context-pruner' } }
  const selectors = ['off-roster', 'local_reader', 'lost_reader', 'clash_id', 'apply_patch', 'read_slices', 'pruner_alias', 'acme/local_reader@1.0.0', 'elsewhere/local_reader@1.0.0', 'acme/local_reader@2.0.0']
  const { result, tools, childPrompts, warnings, history } = await dispatch({ agents: selectors.map(agent_type => ({ agent_type, params: { label: agent_type } })) }, { xml, agentTemplate, agentTemplates })
  expect(Object.keys(tools)).toEqual(['spawn_agents'])
  // These names may be diagnosed on request, but appear in neither schema nor callable aliases.
  const schema = JSON.stringify(tools.spawn_agents?.inputSchema)
  const allowed = ['local_reader', 'acme/local_reader@1.0.0']
  for (const selector of selectors) expect(schema.includes(`"${selector}"`), selector).toBe(allowed.includes(selector))
  expect(JSON.stringify(warnings)).toContain('lost-reader')
  expect(childPrompts).toBe(2)
  const resultMessage = result.toolResults[0]
  expect(resultMessage?.content).toMatchObject([{
    type: 'json', value: [
      { spawnIndex: 0, value: { errorCode: 'spawn_not_allowed' } },
      { spawnIndex: 1, agentType: publishedChildId, agentReceipt: {} },
      { spawnIndex: 2, value: { errorCode: 'spawn_unavailable' } },
      { spawnIndex: 3, value: { errorCode: 'spawn_not_allowed', reason: 'ambiguous_alias' } },
      { spawnIndex: 4, value: { errorCode: 'spawn_not_allowed', reason: 'reserved_alias' } },
      { spawnIndex: 5, value: { errorCode: 'spawn_not_allowed', reason: 'reserved_alias' } },
      { spawnIndex: 6, value: { errorCode: 'spawn_not_allowed', reason: 'internal_only' } },
      { spawnIndex: 7, agentType: publishedChildId, agentReceipt: {} },
      { spawnIndex: 8, value: { errorCode: 'spawn_not_allowed' } },
      { spawnIndex: 9, value: { errorCode: 'spawn_not_allowed' } },
    ],
  }])
  expect(history.filter(message => message.role === 'tool')).toEqual([resultMessage!])

  for (const [toolName, args] of [
    ['local_reader', { params: { label: 'hidden' } }],
    ['spawn_agent_inline', { agent_type: 'pruner-alias' }],
    ['constructor', {}],
  ] as const) {
    const denied = await dispatch(args, { xml, toolName, agentTemplate, agentTemplates })
    expect(denied.childPrompts, toolName).toBe(0)
    expect(denied.events.map(event => event.type), toolName).toEqual(['error'])
    expect(denied.history.map(message => message.role), toolName).toEqual(['user'])
  }
})

test.each([false, true])('an unpublished direct alias is refused even by the fallback (XML: %s)', async (xml) => {
  const directParent = { ...parent, spawnableAgentToolMode: undefined, toolNames: [] }
  for (const unboundTools of [undefined, {}]) {
    const missing = await dispatch({ params: { label: 'never runs' } }, { xml, toolName: 'missing_reader', agentTemplate: directParent, unboundTools })
    expect(missing.childPrompts).toBe(0)
    expect(missing.history.map(message => message.role)).toEqual(['user'])
    if (!unboundTools) expect(JSON.stringify(missing.events)).toContain('unresolved_target')
  }
  const unboundSurfaces: ToolSet[] = [{}, { local_reader: { inputSchema: z.object({}) } }]
  for (const unboundTools of unboundSurfaces) {
    const hidden = await dispatch({ params: { label: 'never runs' } }, { xml, toolName: 'local_reader', agentTemplate: directParent, unboundTools })
    expect(hidden.childPrompts).toBe(0)
    expect(hidden.history.map(message => message.role)).toEqual(['user'])
  }
})

test.each([false, true])('an unbound configured ToolSet cannot widen the generic selector enum (XML: %s)', async (xml) => {
  const unboundTools = await getToolSet({
    toolNames: ['spawn_agents'], agentTools: {}, spawnableAgentTypes: [child.id],
    additionalToolDefinitions: async () => ({}), skills: {},
  })
  const agentTemplate = { ...parent, spawnableAgents: [child.id, 'off-roster'] }
  const args = { agents: [
    { agent_type: 'off-roster', params: { label: 'not published' } },
    { agent_type: 'local_reader', params: { label: 'published' } },
  ] }
  const { childPrompts, result } = await dispatch(args, { xml, agentTemplate, unboundTools })
  expect(childPrompts).toBe(1)
  expect(result.toolResults[0]?.content).toMatchObject([{ type: 'json', value: [
    { spawnIndex: 0, value: { errorCode: 'spawn_not_allowed', reason: 'not_advertised' } },
    { spawnIndex: 1, agentType: child.id, agentReceipt: {} },
  ] }])

  const reboundId = 'other/local-reader@2.0.0'
  const staleAlias = await dispatch({ agents: [args.agents[1]] }, {
    xml, unboundTools,
    agentTemplate: { ...agentTemplate, spawnableAgents: [reboundId] },
    agentTemplates: { [reboundId]: child },
  })
  expect(staleAlias.childPrompts).toBe(0)
  expect(staleAlias.result.toolResults[0]?.content).toMatchObject([{ type: 'json', value: [
    { spawnIndex: 0, value: { errorCode: 'spawn_not_allowed', reason: 'not_advertised' } },
  ] }])

  const emptySurface = await getToolSet({
    toolNames: [], agentTools: {}, additionalToolDefinitions: async () => ({}), skills: {},
  })
  const denied = await dispatch(args, { xml, agentTemplate, unboundTools: emptySurface })
  expect(denied.childPrompts).toBe(0)
  expect(denied.history.map(message => message.role)).toEqual(['user'])
})

test('applies the commit gate to the resolved identity, not the selector spelling', async () => {
  const alias = 'acme/delegated-commit@1.0.0'
  const { result, childPrompts } = await dispatch({ agents: [
    { agent_type: 'delegated_commit', params: { label: 'blocked' } },
    { agent_type: 'local_reader', params: { label: 'permitted' } },
  ] }, {
    agentTemplate: { ...parent, spawnableAgents: [alias, child.id] },
    agentTemplates: { [alias]: { ...child, id: 'git-committer' } },
  })
  expect(childPrompts).toBe(1)
  expect(result.toolResults[0]?.content).toMatchObject([{ type: 'json', value: [
    { spawnIndex: 0, value: { errorCode: 'spawn_gate_blocked' } },
    { spawnIndex: 1, agentType: child.id, agentReceipt: {} },
  ] }])
})

test('a wholly malformed bounded batch retains one typed refusal per original position', async () => {
  const { result, events, childPrompts, history } = await dispatch({ agents: [{ agent_type: 'local_reader', background: 17 }, null] })
  expect(childPrompts).toBe(0)
  expect(events.map(event => event.type)).toEqual(['error'])
  expect(history.map(message => message.role)).toEqual(['user'])
  expect(result.toolResults).toMatchObject([{ toolCallId: 'mixed-spawn', content: [{ type: 'json', value: [
    { spawnIndex: 0, agentType: 'local_reader', value: { status: 'rejected', errorCode: 'spawn_invalid_arguments' } },
    { spawnIndex: 1, agentType: 'unknown', value: { status: 'rejected', errorCode: 'spawn_invalid_arguments' } },
  ] }] }])
})

test('stream-to-handler spawn preflight keeps receipts and child events at submitted indices', async () => {
  const { result, events, childPrompts, history } = await dispatch(input)
  expect(childPrompts).toBe(2)
  const starts = events.filter((event) => event.type === 'subagent_start')
  expect(starts.map((event) => event.spawnIndex).sort()).toEqual([1, 6])
  expect(starts.map((event) => event.spawnToolCallId)).toEqual(['mixed-spawn', 'mixed-spawn'])

  expect(result.toolResults).toHaveLength(1)
  const retained = result.toolResults[0]!
  const resultEvent = events.find((event): event is PrintModeToolResult =>
    event.type === 'tool_result' && event.toolCallId === 'mixed-spawn',
  )
  expect(resultEvent?.toolCallId).toBe('mixed-spawn')
  expect(resultEvent?.output).toEqual(retained.content)
  const output = retained.content[0]
  expect(output?.type).toBe('json')
  if (output?.type !== 'json') throw new Error('Missing spawn JSON result')
  expect(output.value).toMatchObject([
    { spawnIndex: 0, agentType: 'off-roster', value: { status: 'rejected', errorCode: 'spawn_not_allowed' } },
    { spawnIndex: 1, agentType: 'local-reader', agentReceipt: {} },
    { spawnIndex: 2, agentType: 'missing-reader', value: { status: 'rejected', errorCode: 'spawn_unavailable' } },
    { spawnIndex: 3, agentType: 'local-reader', value: { status: 'rejected', errorCode: 'spawn_invalid_arguments' } },
    { spawnIndex: 4, agentType: 'local-reader', value: { status: 'rejected', errorCode: 'spawn_preflight_failed' } },
    { spawnIndex: 5, agentType: 'git_committer', value: { status: 'rejected', errorCode: 'spawn_gate_blocked' } },
    { spawnIndex: 6, agentType: 'local-reader', agentReceipt: {} },
  ])
  expect(JSON.stringify(retained.content)).not.toContain('invalid-secret')
  const published = events.find((event) => event.type === 'tool_call')
  expect(published?.toolCallId).toBe('mixed-spawn')
  expect(published?.input.agents).toHaveLength(input.agents.length)
  expect(history.filter((message) => message.role === 'tool').map((message) => message.toolCallId)).toEqual(['mixed-spawn'])
})

test('a malformed entry in a bounded wire batch cannot suppress or shift a sibling', async () => {
  const { result, events, childPrompts } = await dispatch({
    agent: JSON.stringify([
      { agentType: 'local_reader', background: 17, params: { label: 'never runs' } },
      { agentType: 'local_reader', params: { label: 'valid' } },
    ]),
  })
  expect(childPrompts).toBe(1)
  expect(events.filter((event) => event.type === 'subagent_start').map((event) => event.spawnIndex)).toEqual([1])
  expect(result.toolResults[0]?.content).toMatchObject([{
    type: 'json',
    value: [
      { spawnIndex: 0, agentType: 'local_reader', value: { errorCode: 'spawn_invalid_arguments', status: 'rejected' } },
      { spawnIndex: 1, agentType: 'local-reader', agentReceipt: {} },
    ],
  }])
})

test('mixed recovery does not reduce an oversized batch into a runnable request', async () => {
  const { result, events, childPrompts } = await dispatch({
    agents: [
      ...Array.from({ length: 12 }, () => ({ agent_type: 'local-reader', background: 42 })),
      { agent_type: 'local-reader', params: { label: 'do not start' } },
    ],
  })
  expect(childPrompts).toBe(0)
  expect(result.toolCalls).toEqual([])
  expect(events.map((event) => event.type)).toEqual(['error'])
})

test('an all-gated spawn reports refusals without adding an orphan to model history', async () => {
  const { result, events, childPrompts, history } = await dispatch({ agents: [{ agent_type: 'git_committer' }] })
  expect(childPrompts).toBe(0)
  expect(events.map((event) => event.type)).toEqual(['error'])
  expect(history.map((message) => message.role)).toEqual(['user'])
  expect(result.toolResults).toMatchObject([{
    toolCallId: 'mixed-spawn',
    content: [{ type: 'json', value: [{ spawnIndex: 0, value: { status: 'rejected', errorCode: 'spawn_gate_blocked' } }] }],
  }])
})
