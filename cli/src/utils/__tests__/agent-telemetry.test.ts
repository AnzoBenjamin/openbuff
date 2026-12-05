import { describe, expect, test } from 'bun:test'
import { printModeEventSchema } from '@codebuff/common/types/print-mode'
import { userMessage } from '@codebuff/common/util/messages'
import { createTestAgentRuntimeParams } from '@codebuff/common/testing/fixtures/agent-runtime'
import { getAgentStreamFromTemplate } from '../../../../packages/agent-runtime/src/prompt-agent-stream'
import { loopAgentSteps } from '../../../../packages/agent-runtime/src/run-agent-step'
import { recordMemoryDecision } from '../../../../packages/agent-runtime/src/orchestration/discovery-coordinator'
import { sanitizeBridgeParams } from '../../../../packages/agent-runtime/src/supervision/child-bridge-client'
import { getInitialAgentState } from '@codebuff/common/types/session-state'
import { promptSuccess } from '@codebuff/common/util/error'
import { promptAiSdkStream } from '../../../../sdk/src/impl/llm'
import { providerContextFor, silentLogger, startFakeLlmServer } from '../../../../sdk/src/__tests__/fixtures/fake-llm-server'
import { createAgentTelemetryStore, formatAgentTelemetryLines, isChildTelemetry } from '../agent-telemetry'
import { createEventHandler } from '../sdk-event-handlers'
import { createMessageUpdater } from '../message-updater'
import { usageSnapshot, clearUsageObservations } from '../usage-observations'
import { useChatStore } from '../../state/chat-store'
import type { EventHandlerState } from '../sdk-event-handlers'
import type { AgentContentBlock, ChatMessage, ContentBlock } from '../../types/chat'
import type { PrintModeUsage, PrintModeEvent } from '@codebuff/common/types/print-mode'

const card = (agentId: string, blocks?: ContentBlock[]): AgentContentBlock => ({
  type: 'agent', agentId, agentName: 'Worker', agentType: 'same-template', content: '', status: 'running', ...(blocks ? { blocks } : {}),
})
const usage = (agentInstanceId: string, requestId: string, overrides: Partial<PrintModeUsage> = {}): PrintModeUsage => ({
  type: 'usage', runId: `run-${agentInstanceId}`, agentId: 'same-template', agentInstanceId,
  ancestorRunIds: ['root'], scope: 'subagent', requestId, inputTokens: 10, outputTokens: 2,
  complete: true, ...overrides,
})
const memory = (agentInstanceId?: string): Extract<PrintModeEvent, { type: 'memory_reuse' }> => ({
  type: 'memory_reuse', ...(agentInstanceId ? { agentInstanceId, runId: `run-${agentInstanceId}`, ancestorRunIds: ['root'] } : {}),
  receipt: { schemaVersion: 1, turnId: 'turn', skip: 1, narrow: 2, full: 3, recordsServed: 4, gapsRemaining: 5, recordedDecisions: 6, conceptExpanded: 0 },
})

describe('agent telemetry projection', () => {
  test('isolates same-template siblings and a grandchild by actual instance, preserving root', () => {
    const store = createAgentTelemetryStore()
    store.observe(usage('one', 'a'))
    store.observe(usage('two', 'b', { inputTokens: 50 }))
    store.observe(usage('grandchild', 'c', { agentId: 'rewritten-parent', ancestorRunIds: ['root', 'run-one'] }))
    store.observe({ type: 'context_window', used: 30, max: 200, agentInstanceId: 'grandchild', runId: 'run-grandchild', ancestorRunIds: ['root', 'run-one'] })
    expect(store.observe(usage('root-instance', 'root', { ancestorRunIds: [], scope: 'root' }))).toBe(false)
    const projected = store.hydrate([card('one', [card('grandchild')]), card('two')]) as AgentContentBlock[]
    expect(projected[0]!.telemetry?.tokens?.input.observed).toBe(10)
    expect(projected[1]!.telemetry?.tokens?.input.observed).toBe(50)
    expect((projected[0]!.blocks![0] as AgentContentBlock).telemetry?.context).toEqual({ used: 30, max: 200 })
    expect(store.hydrate(projected)).toBe(projected)
  })

  test('keeps missing counts unknown and observed subtotals explicitly partial', () => {
    const store = createAgentTelemetryStore()
    store.observe(usage('one', 'a', { inputTokens: undefined, outputTokens: undefined, complete: false }))
    let projected = store.hydrate([card('one')]) as AgentContentBlock[]
    expect(projected[0]!.telemetry?.tokens?.input).toEqual({ complete: false })
    expect(formatAgentTelemetryLines(projected[0]!.telemetry).join('\n')).toContain('input unknown')
    store.observe(usage('one', 'b', { inputTokens: 0, outputTokens: 4, cachedInputTokens: 0 }))
    projected = store.hydrate(projected) as AgentContentBlock[]
    expect(projected[0]!.telemetry?.tokens?.input).toEqual({ observed: 0, complete: false })
    expect(projected[0]!.telemetry?.tokens?.output).toEqual({ observed: 4, complete: false })
    expect(projected[0]!.telemetry?.tokens?.complete).toBe(false)
    expect(formatAgentTelemetryLines(projected[0]!.telemetry).join('\n')).toContain('input 0 (partial)')
  })

  test('deduplicates request IDs, not equal counts, and bounds pending agents and request keys', () => {
    const store = createAgentTelemetryStore({ agents: 2, requests: 2 })
    expect(store.observe(usage('one', 'a'))).toBe(true)
    expect(store.observe(usage('one', 'a'))).toBe(false)
    store.observe(usage('one', 'b'))
    expect((store.hydrate([card('one')])[0] as AgentContentBlock).telemetry?.tokens?.requests).toBe(2)
    store.observe(usage('two', 'c'))
    store.observe(usage('three', 'd'))
    expect((store.hydrate([card('one')])[0] as AgentContentBlock).telemetry).toBeUndefined()
    expect(store.observe(usage('one', 'a'))).toBe(true)
  })

  test('hydrates early events with pure replay and formats measured memory counters', () => {
    const store = createAgentTelemetryStore()
    store.observe(memory('one'))
    expect(store.hydrate([])).toEqual([])
    const original = [card('one')]
    const first = store.hydrate(original) as AgentContentBlock[]
    const replay = store.hydrate(original) as AgentContentBlock[]
    expect(first[0]!.telemetry).toEqual(replay[0]!.telemetry)
    expect(formatAgentTelemetryLines(first[0]!.telemetry)).toEqual([
      'Memory · 1 skip / 2 narrow / 3 full reads · reused 4 evidence · gaps 5 · recorded 6 decisions',
    ])
    expect(isChildTelemetry({ type: 'context_window', used: 1, max: 2 })).toBe(false)
    expect(isChildTelemetry({ type: 'context_window', used: 1, max: 2, ancestorRunIds: ['root'] })).toBe(true)
  })

  test('legacy schemas still validate and correlated schemas preserve new identity', () => {
    expect(printModeEventSchema.parse({ type: 'context_window', used: 1, max: 2 })).toEqual({ type: 'context_window', used: 1, max: 2 })
    expect(printModeEventSchema.parse(usage('one', 'request'))).toMatchObject({ agentInstanceId: 'one', ancestorRunIds: ['root'], requestId: 'request' })
    expect(printModeEventSchema.parse(memory('one'))).toMatchObject({ agentInstanceId: 'one', runId: 'run-one' })
  })
})

test('real CLI handlers isolate child context/memory, hydrate early events, and retain usage recording', () => {
  clearUsageObservations()
  const rootContext: unknown[] = [], notices: unknown[] = []
  let messages: ChatMessage[] = [{ id: 'ai', variant: 'ai', content: '', blocks: [], timestamp: 'now' }]
  const updater = createMessageUpdater('ai', update => { messages = update(messages) })
  const state = {
    message: { aiMessageId: 'ai', updater, hasReceivedContentRef: { current: false } },
    streaming: { setContextWindowUsage: (value: unknown) => rootContext.push(value), setCompactionNotice: (value: unknown) => notices.push(value) },
    logger: silentLogger,
  } as unknown as EventHandlerState
  const handler = createEventHandler(state)
  handler({ type: 'context_window', used: 1, max: 100 })
  handler({ type: 'context_window', used: 20, max: 200, ancestorRunIds: ['root'], agentInstanceId: 'one', evictedTokens: 10 })
  handler(memory('one'))
  handler(usage('one', 'a'))
  expect(rootContext).toEqual([{ used: 1, max: 100 }])
  expect(notices).toEqual([])
  expect(messages[0]!.blocks).toEqual([])
  updater.updateAiMessageBlocks(blocks => state.agentTelemetry!.hydrate([...blocks, card('one')]))
  const child = messages[0]!.blocks![0] as AgentContentBlock
  expect(child.telemetry?.context).toEqual({ used: 20, max: 200 })
  expect(child.telemetry?.memory?.recordsServed).toBe(4)
  expect(child.telemetry?.tokens?.requests).toBe(1)
  expect(usageSnapshot(useChatStore.getState().chatSessionId).observations).toBe(1)
  handler(memory())
  expect(messages[0]!.blocks![1]).toMatchObject({ type: 'memory', state: 'reuse' })
  clearUsageObservations()
})

for (const child of [false, true]) {
  test(`runtime stamps context/memory and provider metadata for ${child ? 'child' : 'root'} run`, async () => {
    const fixture = createTestAgentRuntimeParams()
    const events: PrintModeEvent[] = []
    const requests: Parameters<typeof promptAiSdkStream>[0][] = []
    const state = getInitialAgentState()
    state.agentId = child ? 'child-instance' : 'root-instance'
    state.parentId = child ? 'parent-instance' : undefined
    state.stepsRemaining = 3
    const ancestors = child ? ['root-run', 'parent-run'] : []
    state.ancestorRunIds = ancestors
    const result = await loopAgentSteps({
      ...fixture,
      agentTemplate: {
        ...fixture.agentTemplate, mcpServers: {}, outputMode: 'last_message',
        handleSteps: function* ({ agentState }) {
          recordMemoryDecision(agentState)
          yield 'STEP'
        },
      },
      agentType: 'test-agent', agentState: state, ancestorRunIds: ancestors,
      localAgentTemplates: {}, userInputId: 'turn', clientSessionId: 'session', fingerprintId: 'session',
      userId: undefined, repoId: undefined, repoUrl: undefined, prompt: 'hello', spawnParams: undefined,
      signal: new AbortController().signal,
      onResponseChunk: event => { if (typeof event !== 'string') events.push(event) },
      promptAiSdkStream: async function* (params) {
        requests.push(params)
        yield { type: 'text', text: 'done' }
        return promptSuccess('response')
      },
    })
    expect(result.agentState.runOutcome?.termination).not.toBe('failed')
    expect(requests).toHaveLength(1)
    expect(requests[0]!.agentId).toBe('test-agent')
    expect(requests[0]!.extraCodebuffMetadata).toMatchObject({ agent_instance_id: state.agentId, ancestor_run_ids: JSON.stringify(ancestors) })
    expect(events.filter(event => event.type === 'context_window').length).toBeGreaterThan(0)
    expect(events.find(event => event.type === 'context_window')).toMatchObject({ runId: 'test-run-id', agentInstanceId: state.agentId, ancestorRunIds: ancestors })
    expect(events.filter(event => event.type === 'memory_reuse')).toEqual([
      expect.objectContaining({ agentInstanceId: state.agentId, ancestorRunIds: ancestors, receipt: expect.objectContaining({ recordedDecisions: 1 }) }),
    ])
  })
}

test('provider boundary and supervised metadata transport retain instance identity without changing routing agentId', async () => {
  const server = startFakeLlmServer()
  const { context, cleanup } = providerContextFor({
    defaultModel: 'fixture/model',
    providers: { fixture: { type: 'openai-compatible', baseURL: `${server.baseURL}/v1`, models: ['model'] } },
  })
  const fixture = createTestAgentRuntimeParams()
  const events: PrintModeEvent[] = []
  try {
    const stream = getAgentStreamFromTemplate({
      ...fixture, apiKey: 'fixture', agentId: 'routing-template', requestScope: 'subagent',
      runId: 'child-run', userInputId: 'turn', fingerprintId: 'session', clientSessionId: 'session',
      template: { ...fixture.agentTemplate, model: undefined, mcpServers: {}, outputMode: 'last_message' },
      tools: {}, localAgentTemplates: {}, messages: [userMessage('hello')], signal: new AbortController().signal,
      logger: silentLogger, trackEvent() {}, userId: undefined,
      extraCodebuffMetadata: { agent_instance_id: 'actual-child', ancestor_run_ids: JSON.stringify(['root', 'parent']) },
      promptAiSdkStream: async function* (params) {
        // Prompt callbacks are replaced parent-side by the supervision bridge.
        // JSON preserves the metadata transport used to carry exact identity.
        const wire = JSON.parse(JSON.stringify(sanitizeBridgeParams({ extraCodebuffMetadata: params.extraCodebuffMetadata })))
        return yield* promptAiSdkStream({ ...params, ...wire, maxRetries: 0 }, { providerContext: context })
      },
      sendAction({ action }) {
        if (action.type === 'response-chunk' && typeof action.chunk !== 'string') events.push(action.chunk)
      },
    })
    for await (const _chunk of stream) { /* Consume real provider usage. */ }
    expect(server.requests).toHaveLength(1)
    expect(events.find(event => event.type === 'usage')).toMatchObject({
      runId: 'child-run', agentId: 'routing-template', agentInstanceId: 'actual-child', ancestorRunIds: ['root', 'parent'], scope: 'subagent', requestId: expect.any(String),
    })
  } finally {
    cleanup()
    server.stop()
  }
})
