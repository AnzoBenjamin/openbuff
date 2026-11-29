import { TEST_USER_ID } from '@codebuff/common/old-constants'
import { TEST_AGENT_RUNTIME_IMPL } from '@codebuff/common/testing/impl/agent-runtime'
import { agentReceiptSchema } from '@codebuff/common/types/agent-handoff'
import {
  getInitialAgentState,
  getInitialSessionState,
} from '@codebuff/common/types/session-state'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'
import { z } from 'zod/v4'

import * as runAgentStep from '../run-agent-step'
import { mockFileContext } from './test-utils'
import { handleSpawnAgentInline } from '../tools/handlers/tool/spawn-agent-inline'
import {
  buildRuntimeAgentReceipt,
  normalizeSpawnedAgentOutput,
} from '../tools/handlers/tool/spawn-agent-utils'

import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import type { CodebuffToolCall } from '@codebuff/common/tools/list'
import type { ParamsExcluding } from '@codebuff/common/types/function-params'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { ActionOutcome } from '@codebuff/common/types/run-outcome'
import type { AgentState } from '@codebuff/common/types/session-state'

/**
 * Filters the writeToClient mock's captured calls, returning only the
 * PrintModeEvent objects (dropping plain-string chunks like "Thinking...").
 */
function capturedEventChunks(
  calls: ReturnType<typeof mock>['mock']['calls'],
): PrintModeEvent[] {
  return calls
    .map((args) => args[0])
    .filter((chunk): chunk is PrintModeEvent => typeof chunk !== 'string')
}

const createMockAgent = (id: string): AgentTemplate => ({
  id,
  displayName: `Mock ${id}`,
  outputMode: 'last_message' as const,
  inputSchema: {
    prompt: z.string(),
  },
  spawnerPrompt: '',
  model: '',
  includeMessageHistory: true,
  inheritParentSystemPrompt: false,
  mcpServers: {},
  toolNames: [],
  spawnableAgents: [],
  systemPrompt: '',
  instructionsPrompt: '',
  stepPrompt: '',
})

const createInlineToolCall = (
  agentType: string,
  prompt = 'test prompt',
): CodebuffToolCall<'spawn_agent_inline'> => ({
  toolName: 'spawn_agent_inline' as const,
  toolCallId: 'inline-tool-call-id',
  input: { agent_type: agentType, prompt },
})

function appliedMutationResult(path: string, id: string) {
  const operationId = `operation-${id}`
  const receiptId = `receipt-${id}`
  const action = {
    actionId: `action-${id}`,
    index: 0,
    action: 'update' as const,
    path,
    beforeHash: `before-${id}`,
    afterHash: `after-${id}`,
  }
  return {
    kind: 'file_mutation_result' as const,
    version: 1 as const,
    operationId,
    outcome: 'applied' as const,
    actions: [{ ...action, outcome: 'applied' as const }],
    authorityTier: 'conditional_commit' as const,
    receiptId,
    authorityReceipt: {
      kind: 'commit_receipt' as const,
      version: 1 as const,
      receiptId,
      operationId,
      callId: `call-${id}`,
      authorityTier: 'conditional_commit' as const,
      status: 'committed' as const,
      actions: [{ ...action, status: 'committed' as const }],
      finalHashes: { [path]: action.afterHash },
    },
    errors: [],
    freshCapabilities: [],
  }
}

/**
 * Runtime-recorded ActionOutcome shaped like the ones trackToolAttempt appends
 * to agentState.actionOutcomes at tool-result time for a committed
 * edit_transaction — durable evidence that survives the group-kill which
 * discards the child's messageHistory (and its mutation attestations).
 */
function confirmedEditActionOutcome(params?: {
  confirmedPaths?: string[]
  receiptIds?: string[]
  status?: 'confirmed' | 'partial' | 'unobserved'
}): ActionOutcome {
  const {
    status = 'confirmed',
    receiptIds = ['receipt-1'],
    confirmedPaths = ['src/fixed.ts'],
  } = params ?? {}
  return {
    actionId: 'call-1',
    attemptId: 'att-1',
    runId: 'child-run-1',
    toolName: 'edit_transaction',
    basis: { inputHash: 'sha256:x', workspaceRevision: 3 },
    outcome: 'succeeded',
    effect: { status, receiptIds, confirmedPaths },
  }
}

describe('spawn_agent_inline onResponseChunk parentAgentId nesting', () => {
  let writeToClient: ReturnType<typeof mock>
  let capturedChildAgentId: string | undefined
  let capturedParentAgentId: string | undefined
  let handleSpawnAgentInlineBaseParams: ParamsExcluding<
    typeof handleSpawnAgentInline,
    'agentState' | 'agentTemplate' | 'localAgentTemplates' | 'toolCall'
  >

  beforeEach(() => {
    writeToClient = mock(() => {})
    capturedChildAgentId = undefined
    capturedParentAgentId = undefined

    handleSpawnAgentInlineBaseParams = {
      ...TEST_AGENT_RUNTIME_IMPL,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fingerprintId: 'test-fingerprint',
      fileContext: mockFileContext,
      repoId: undefined,
      repoUrl: undefined,
      previousToolCallFinished: Promise.resolve(),
      sendSubagentChunk: mock(() => {}),
      signal: new AbortController().signal,
      system: 'Test system prompt',
      tools: {},
      userId: TEST_USER_ID,
      userInputId: 'test-input',
      writeToClient,
    } as unknown as ParamsExcluding<
      typeof handleSpawnAgentInline,
      'agentState' | 'agentTemplate' | 'localAgentTemplates' | 'toolCall'
    >
  })

  afterEach(() => {
    mock.restore()
  })

  /**
   * Runs the inline spawn handler with a mocked loopAgentSteps that emits the
   * provided child chunk events through options.onResponseChunk before
   * returning. Returns the captured PrintModeEvents written to the client.
   */
  async function runInlineSpawnWithChildEvents(
    agentType: string,
    childChunks: PrintModeEvent[],
  ): Promise<PrintModeEvent[]> {
    spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async (options) => {
        capturedChildAgentId = options.agentState.agentId
        for (const chunk of childChunks) {
          options.onResponseChunk?.(chunk)
        }
        return {
          agentState: options.agentState,
          output: { type: 'lastMessage', value: [] },
        }
      },
    )

    const parentAgent = {
      ...createMockAgent('parent'),
      // The parent must be allowed to spawn the child agent type.
      spawnableAgents: ['test-writer', 'context-pruner'],
      toolNames: ['spawn_agent_inline'],
    }
    const childAgent = createMockAgent(agentType)
    const sessionState = getInitialSessionState(mockFileContext)
    capturedParentAgentId = sessionState.mainAgentState.agentId

    await handleSpawnAgentInline({
      ...handleSpawnAgentInlineBaseParams,
      tools: {},
      agentState: sessionState.mainAgentState,
      agentTemplate: parentAgent,
      localAgentTemplates: { [agentType]: childAgent },
      toolCall: createInlineToolCall(agentType),
    })

    return capturedEventChunks(writeToClient.mock.calls)
  }

  it('nests tool_call events inside the child agent block via parentAgentId', async () => {
    const toolCallEvent: PrintModeEvent = {
      type: 'tool_call',
      toolCallId: 'child-tool-1',
      toolName: 'read_files',
      input: { paths: ['foo.ts'] },
    }

    const events = await runInlineSpawnWithChildEvents('test-writer', [
      toolCallEvent,
    ])

    const toolCalls = events.filter((e) => e.type === 'tool_call')
    expect(toolCalls).toHaveLength(1)
    expect(capturedChildAgentId).toBeTruthy()

    // The fix: tool_call events must carry parentAgentId = child's agentId so
    // the CLI's handleRegularToolCall nests them INSIDE the child agent block,
    // not the orchestrator's block.
    const tc = toolCalls[0] as Extract<PrintModeEvent, { type: 'tool_call' }>
    expect(tc.parentAgentId).toBe(capturedChildAgentId)
    expect(tc.parentAgentId).not.toBe(capturedParentAgentId)
  })

  it('preserves a pre-existing tool_call parentAgentId for deep inline-nesting (reviewer finding 2)', async () => {
    // When a programmatic inline child itself spawns an inline grandchild,
    // run-programmatic-step.ts sets parentAgentId on the grandchild's tool_call
    // events to the grandchild's intending-parent id (NOT the child's). The
    // inline handler must preserve that pre-existing lineage via
    // `chunk.parentAgentId ?? childAgentState.agentId` instead of
    // unconditionally overwriting it. Without the fix, a grandchild's tool
    // calls would be mis-nested under the child, breaking deep nesting.
    const grandchildParentId = 'grandchild-intended-parent-id'
    const toolCallEvent: PrintModeEvent = {
      type: 'tool_call',
      toolCallId: 'grandchild-tool-1',
      toolName: 'read_files',
      input: { paths: ['bar.ts'] },
      parentAgentId: grandchildParentId,
    }

    const events = await runInlineSpawnWithChildEvents('test-writer', [
      toolCallEvent,
    ])

    const toolCalls = events.filter((e) => e.type === 'tool_call')
    expect(toolCalls).toHaveLength(1)

    const tc = toolCalls[0] as Extract<PrintModeEvent, { type: 'tool_call' }>
    // The pre-existing parentAgentId must be preserved, NOT overwritten with
    // capturedChildAgentId (the behavior the reviewer flagged).
    expect(tc.parentAgentId).toBe(grandchildParentId)
    expect(tc.parentAgentId).not.toBe(capturedChildAgentId)
  })

  it('nests tool_result events inside the child agent block via parentAgentId', async () => {
    const toolResultEvent: PrintModeEvent = {
      type: 'tool_result',
      toolCallId: 'child-tool-1',
      toolName: 'read_files',
      output: [{ type: 'json', value: 'ok' }],
    }

    const events = await runInlineSpawnWithChildEvents('test-writer', [
      toolResultEvent,
    ])

    const toolResults = events.filter((e) => e.type === 'tool_result')
    expect(toolResults).toHaveLength(1)

    const tr = toolResults[0] as Extract<
      PrintModeEvent,
      { type: 'tool_result' }
    >
    expect(tr.parentAgentId).toBe(capturedChildAgentId)
    expect(tr.parentAgentId).not.toBe(capturedParentAgentId)
  })

  it("tags text events with the child's agentId so prose attributes to the child block", async () => {
    // Reviewer finding: spawn_agents has a dedicated text branch that sets
    // agentId = subAgentState.agentId. The inline handler must do the same so
    // child prose doesn't render as if the orchestrator wrote it.
    const textEvent: PrintModeEvent = {
      type: 'text',
      text: 'I am the child agent writing prose.',
    }

    const events = await runInlineSpawnWithChildEvents('test-writer', [
      textEvent,
    ])

    const texts = events.filter((e) => e.type === 'text')
    expect(texts).toHaveLength(1)
    const text = texts[0] as Extract<PrintModeEvent, { type: 'text' }>
    expect(text.agentId).toBe(capturedChildAgentId)
    expect(text.agentId).not.toBe(capturedParentAgentId)
    expect(text.text).toBe('I am the child agent writing prose.')
  })

  it('preserves a pre-existing text agentId for deep inline-nesting (grandchild attribution)', async () => {
    // When a programmatic inline child itself spawns an inline grandchild,
    // run-programmatic-step.ts sets agentId on the grandchild's text events
    // to the grandchild's own id (NOT the child's). The inline handler must
    // preserve that pre-existing attribution via
    // `chunk.agentId ?? childAgentState.agentId` instead of unconditionally
    // retagging with the child's id. Without the fix, a grandchild's prose
    // would be mis-attributed to the child in the TUI.
    const grandchildAgentId = 'grandchild-text-author-id'
    const textEvent: PrintModeEvent = {
      type: 'text',
      text: 'I am the grandchild agent writing prose.',
      agentId: grandchildAgentId,
    }

    const events = await runInlineSpawnWithChildEvents('test-writer', [
      textEvent,
    ])

    const texts = events.filter((e) => e.type === 'text')
    expect(texts).toHaveLength(1)
    const text = texts[0] as Extract<PrintModeEvent, { type: 'text' }>
    // The pre-existing agentId must be preserved, NOT overwritten with
    // capturedChildAgentId.
    expect(text.agentId).toBe(grandchildAgentId)
    expect(text.agentId).not.toBe(capturedChildAgentId)
  })

  it('drops empty text events (matches spawn_agents text-injection guard)', async () => {
    // spawn_agents only forwards text when chunk.text is truthy; the inline
    // handler mirrors the same guard so empty text fragments aren't sent.
    const events = await runInlineSpawnWithChildEvents('test-writer', [
      { type: 'text', text: '' },
    ])

    const texts = events.filter((e) => e.type === 'text')
    expect(texts).toHaveLength(0)
  })

  it('forwards subagent_start with parentAgentId set to the parent orchestrator (not the child)', async () => {
    // executeSubagent emits subagent_start itself with parentAgentId already
    // set to parentAgentState.agentId. The onResponseChunk callback must
    // preserve / fall back to that parent id (not override it with the child's id).
    const events = await runInlineSpawnWithChildEvents('test-writer', [])

    const starts = events.filter((e) => e.type === 'subagent_start')
    expect(starts).toHaveLength(1)

    const start = starts[0] as Extract<
      PrintModeEvent,
      { type: 'subagent_start' }
    >
    expect(start.parentAgentId).toBe(capturedParentAgentId)
    expect(start.parentAgentId).not.toBe(capturedChildAgentId)
  })

  it('forwards subagent_finish with parentAgentId set to the parent orchestrator', async () => {
    const events = await runInlineSpawnWithChildEvents('test-writer', [])

    const finishes = events.filter((e) => e.type === 'subagent_finish')
    expect(finishes).toHaveLength(1)

    const finish = finishes[0] as Extract<
      PrintModeEvent,
      { type: 'subagent_finish' }
    >
    expect(finish.parentAgentId).toBe(capturedParentAgentId)
    expect(finish.parentAgentId).not.toBe(capturedChildAgentId)
  })

  it('passes through non-nesting PrintModeEvent types unchanged (no parentAgentId injection)', async () => {
    // reasoning_delta does not carry an optional parentAgentId field; the
    // callback must forward it verbatim and not inject extra fields.
    const reasoningDelta: PrintModeEvent = {
      type: 'reasoning_delta',
      text: 'hmm',
      ancestorRunIds: [],
      runId: 'run-1',
    }

    const events = await runInlineSpawnWithChildEvents('test-writer', [
      reasoningDelta,
    ])

    const deltas = events.filter((e) => e.type === 'reasoning_delta')
    expect(deltas).toHaveLength(1)
    const delta = deltas[0] as Extract<
      PrintModeEvent,
      { type: 'reasoning_delta' }
    >
    expect(delta).toEqual(reasoningDelta)
  })

  it('suppresses ALL events when agentType is context-pruner (silent-pruner regression guard)', async () => {
    // The context-pruner branch is gated before the nesting logic: nothing
    // should reach writeToClient. executeSubagent's own start/finish events
    // go through the SAME onResponseChunk closure, so they get silenced too.
    const childChunks: PrintModeEvent[] = [
      {
        type: 'tool_call',
        toolCallId: 'pruner-tool-1',
        toolName: 'read_files',
        input: { paths: ['a.ts'] },
      },
      {
        type: 'tool_result',
        toolCallId: 'pruner-tool-1',
        toolName: 'read_files',
        output: [{ type: 'json', value: 'ok' }],
      },
    ]

    const events = await runInlineSpawnWithChildEvents(
      'context-pruner',
      childChunks,
    )

    expect(events).toHaveLength(0)
  })

  it('forwards plain string chunks verbatim (not wrapped or altered)', async () => {
    spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async (options) => {
        options.onResponseChunk?.('plain text fragment')
        return {
          agentState: options.agentState,
          output: { type: 'lastMessage', value: [] },
        }
      },
    )

    const parentAgent = {
      ...createMockAgent('parent'),
      spawnableAgents: ['test-writer'],
      toolNames: ['spawn_agent_inline'],
    }
    const childAgent = createMockAgent('test-writer')
    const sessionState = getInitialSessionState(mockFileContext)

    await handleSpawnAgentInline({
      ...handleSpawnAgentInlineBaseParams,
      tools: {},
      agentState: sessionState.mainAgentState,
      agentTemplate: parentAgent,
      localAgentTemplates: { 'test-writer': childAgent },
      toolCall: createInlineToolCall('test-writer'),
    })

    const allChunks = writeToClient.mock.calls.map((args) => args[0])
    const stringChunks = allChunks.filter(
      (c): c is string => typeof c === 'string',
    )
    expect(stringChunks).toContain('plain text fragment')
  })

  it('nests a mixed tool_call + tool_result sequence under the child id consistently', async () => {
    const childChunks: PrintModeEvent[] = [
      {
        type: 'tool_call',
        toolCallId: 'mixed-1',
        toolName: 'read_files',
        input: { paths: ['a.ts'] },
      },
      {
        type: 'tool_result',
        toolCallId: 'mixed-1',
        toolName: 'read_files',
        output: [{ type: 'json', value: 'content' }],
      },
      {
        type: 'tool_call',
        toolCallId: 'mixed-2',
        toolName: 'code_search',
        input: { pattern: 'foo' },
      },
    ]

    const events = await runInlineSpawnWithChildEvents(
      'test-writer',
      childChunks,
    )

    const nested = events.filter(
      (e) => e.type === 'tool_call' || e.type === 'tool_result',
    )
    expect(nested).toHaveLength(3)
    for (const ev of nested) {
      expect((ev as { parentAgentId?: string }).parentAgentId).toBe(
        capturedChildAgentId,
      )
    }
    expect(capturedChildAgentId).not.toBe(capturedParentAgentId)
  })

  it('does not copy ordinary inline-agent private history back to the parent', async () => {
    let initialChildHistory: unknown[] = []
    let initialChildSystemPrompt = ''
    spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async (options) => {
        initialChildHistory = [...options.agentState.messageHistory]
        initialChildSystemPrompt = options.agentState.systemPrompt
        options.agentState.messageHistory = [
          ...options.agentState.messageHistory,
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'private child analysis' }],
          },
          {
            role: 'tool',
            toolName: 'read_files',
            toolCallId: 'private-read',
            content: [{ type: 'json', value: 'large private file body' }],
          },
        ]
        return {
          agentState: options.agentState,
          output: { type: 'structuredOutput', value: { message: 'done' } },
        }
      },
    )

    const parentAgent = {
      ...createMockAgent('parent'),
      spawnableAgents: ['test-writer'],
      toolNames: ['spawn_agent_inline'],
    }
    const childAgent = createMockAgent('test-writer')
    const sessionState = getInitialSessionState(mockFileContext)
    sessionState.mainAgentState.messageHistory = [
      {
        role: 'user',
        content: [{ type: 'text', text: 'original parent request' }],
      },
    ]
    const originalHistory = [...sessionState.mainAgentState.messageHistory]

    await handleSpawnAgentInline({
      ...handleSpawnAgentInlineBaseParams,
      tools: {},
      agentState: sessionState.mainAgentState,
      agentTemplate: parentAgent,
      localAgentTemplates: { 'test-writer': childAgent },
      toolCall: createInlineToolCall('test-writer'),
    })

    expect(sessionState.mainAgentState.messageHistory).toEqual(originalHistory)
    expect(JSON.stringify(initialChildHistory)).not.toContain(
      'original parent request',
    )
    expect(initialChildSystemPrompt).toBe('')
  })

  it('applies only the confirmed, parent-authorized context-pruner replacement', async () => {
    spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async (options) => {
        options.compactionEditor!.propose([
          { role: 'user', content: [{ type: 'text', text: 'compacted parent memory' }] },
        ], options.agentState.taskMemory)
        options.agentState.messageHistory = [
          { role: 'user', content: [{ type: 'text', text: 'private child scaffolding' }] },
        ]
        options.agentState.runOutcome = { termination: 'completed' }
        return {
          agentState: options.agentState,
          output: { type: 'lastMessage', value: [] },
        }
      },
    )

    const parentAgent = {
      ...createMockAgent('parent'),
      spawnableAgents: ['context-pruner'],
      toolNames: ['spawn_agent_inline'],
    }
    const childAgent = createMockAgent('context-pruner')
    const sessionState = getInitialSessionState(mockFileContext)
    sessionState.mainAgentState.messageHistory = [{
      role: 'user', content: [{ type: 'text', text: 'original parent fact '.repeat(100) }],
    }]

    await handleSpawnAgentInline({
      ...handleSpawnAgentInlineBaseParams,
      takeParentCompactionPermit: () => ({ budget: { triggerBudgetTokens: 100, targetBudgetTokens: 50 } }),
      tools: {},
      agentState: sessionState.mainAgentState,
      agentTemplate: parentAgent,
      localAgentTemplates: { 'context-pruner': childAgent },
      toolCall: createInlineToolCall('context-pruner'),
    })

    expect(sessionState.mainAgentState.messageHistory).toEqual([
      {
        role: 'user',
        content: [{ type: 'text', text: 'compacted parent memory' }],
      },
    ])
  })

  it('preserves reviewer evidence that fits the parent output budget', () => {
    const longEvidence = `prefix-${'x'.repeat(600)}-suffix`
    const normalized = normalizeSpawnedAgentOutput({
      type: 'structuredOutput',
      value: {
        schemaVersion: 1,
        family: 'reviewer',
        verdict: 'BLOCKING',
        findings: [
          {
            id: 'reviewer:dimension:finding',
            severity: 'high',
            evidence: [longEvidence, 'second', 'third', 'fourth'],
          },
        ],
        requirementCoverage: [
          {
            requirement: 'Keep context bounded',
            status: 'missing',
            evidence: ['one', 'two', 'three'],
          },
        ],
      },
    }) as any

    const findingEvidence = normalized.value.findings[0].evidence
    expect(findingEvidence).toEqual([longEvidence, 'second', 'third', 'fourth'])
    expect(normalized.value.requirementCoverage[0].evidence).toEqual([
      'one',
      'two',
      'three',
    ])
  })

  it('preserves ordinary child output that fits the parent budget', () => {
    const longAnswer = 'x'.repeat(120_000)
    const normalized = normalizeSpawnedAgentOutput(
      {
        type: 'lastMessage',
        value: [
          {
            role: 'assistant',
            content: [{ type: 'text', text: longAnswer }],
          },
        ],
      },
      'general-agent',
    )

    const serialized = JSON.stringify(normalized)
    expect(serialized).toContain(longAnswer)
    expect(serialized).not.toContain('[truncated]')
  })

  it('preserves both ordinary and answer fields within the parent budget', () => {
    const normalized = normalizeSpawnedAgentOutput(
      {
        type: 'structuredOutput',
        value: {
          note: 'y'.repeat(20_000),
          summary: 'z'.repeat(20_000),
        },
      },
      'general-agent',
    ) as { value: { note: string; summary: string } }

    expect(normalized.value.note).toHaveLength(20_000)
    expect(normalized.value.summary).toHaveLength(20_000)
  })

  it('preserves compact diagnostics from deeply nested child output', () => {
    const normalized = normalizeSpawnedAgentOutput(
      {
        type: 'lastMessage',
        value: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool-result',
                value: {
                  result: {
                    value: {
                      nested: {
                        output: {
                          digest: '42 matches across 8 service files',
                          artifacts: [
                            '.agents/sessions/a/findings/services.md',
                          ],
                        },
                      },
                    },
                  },
                },
              },
            ],
          },
        ],
      },
      'general-agent',
    )
    const serialized = JSON.stringify(normalized)

    expect(serialized).toContain('truncatedNestedAgentOutput')
    expect(serialized).toContain('42 matches across 8 service files')
    expect(serialized).toContain('.agents/sessions/a/findings/services.md')
  })

  // Relaxed completion contract: a general agent that produced a usable final
  // answer completes without an explicit task_completed call.
  it('credits a general agent final answer without explicit task_completed', () => {
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'general-agent',
      agentId: 'general-1',
      output: {
        type: 'lastMessage',
        value: [
          { role: 'assistant', content: [{ type: 'text', text: 'Working' }] },
        ],
      },
    })

    expect(receipt.status).toBe('completed')
    expect(
      receipt.errors.some((error) => error.message.includes('task_completed')),
    ).toBe(false)
  })

  // Early-exit contract: a realistic spawn finish shape often has the final
  // answer only on agentState.messageHistory (not also re-wrapped in output).
  // The relaxed contract credits that recoverable answer even without
  // task_completed.
  it('credits a messageHistory final answer without task_completed (relaxed contract)', () => {
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'general-agent',
      agentId: 'general-message-history-only',
      output: {
        type: 'lastMessage',
        value: [],
      },
      agentState: {
        messageHistory: [
          {
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: 'Here is the final answer without an explicit completion tool call.',
              },
            ],
          },
        ],
      } as any,
    })

    expect(receipt.status).toBe('completed')
    expect(
      receipt.errors.some((error) => error.message.includes('task_completed')),
    ).toBe(false)
  })

  // Completion credit for a harvested-fallback general agent must come from
  // the harvest flag alone, never from turn-ending behavior. Otherwise the
  // same harvest suppresses the retryable 'no task_completed' error on one
  // exit path and not the other.
  it('credits a harvested-fallback general agent without the text-only counter', () => {
    const harvestedOutput = {
      summary: 'Harvested final answer for the parent.',
      harvestedFromFallback: true,
    }
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'general-agent',
      agentId: 'general-harvested-fallback',
      output: { type: 'structuredOutput', value: harvestedOutput },
      agentState: {
        output: harvestedOutput,
        messageHistory: [
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Harvested final answer for the parent.' },
            ],
          },
        ],
      } as any,
    })

    expect(receipt.status).toBe('completed')
    expect(receipt.errors).toEqual([])
    expect(
      receipt.errors.some((error) => error.message.includes('task_completed')),
    ).toBe(false)
  })

  // The harvest always emits set_output so the parent never sees value: null,
  // but an answerless / step-capped run only recovered a placeholder summary
  // and marks itself with noHarvestedAnswer. Crediting that as explicit
  // completion would report a step-capped child as completed with zero errors,
  // leaving the parent no signal to re-spawn.
  it('does not credit an answerless harvest as explicit completion', () => {
    const harvestedOutput = {
      summary:
        'No answer text was produced before this agent hit its step cap, so there is no harvested final answer to report.',
      harvestedFromFallback: true,
      noHarvestedAnswer: true,
    }
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'general-agent',
      agentId: 'general-answerless-harvest',
      output: { type: 'structuredOutput', value: harvestedOutput },
      agentState: {
        output: harvestedOutput,
        messageHistory: [
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Maximum number of steps reached.' },
            ],
            tags: ['STEP_CAP_REACHED'],
          },
        ],
      } as any,
    })

    expect(receipt.status).toBe('partial')
    expect(
      receipt.errors.some(
        (error) => error.retryable && error.message.includes('task_completed'),
      ),
    ).toBe(true)
  })

  it('RF-2/RF-7/RF-11/RF-16 completes blocked repair-editor output when mutations are attested', () => {
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'repair-editor',
      agentId: 'repair-1',
      output: {
        type: 'structuredOutput',
        value: {
          status: 'blocked',
          changedFiles: [],
          findingsAddressed: [],
        },
      },
      agentState: {
        messageHistory: [
          {
            role: 'tool',
            toolName: 'edit_transaction',
            toolCallId: 'call-valid',
            content: [
              {
                type: 'json',
                value: appliedMutationResult('src/fixed.ts', 'valid'),
              },
            ],
          },
        ],
      } as any,
    })

    expect(receipt.status).toBe('completed')
    expect(receipt.changedFiles.map((f) => f.path)).toEqual(['src/fixed.ts'])
    expect(receipt.output).toMatchObject({
      type: 'structuredOutput',
      value: {
        status: 'completed',
        changedFiles: ['src/fixed.ts'],
      },
    })
  })

  it('RF-2/RF-7/RF-11/RF-16 synthesizes completed output for null editor output with attested mutations', () => {
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'editor',
      agentId: 'editor-null-output',
      output: null,
      agentState: {
        messageHistory: [
          {
            role: 'tool',
            toolName: 'edit_transaction',
            toolCallId: 'call-genuine',
            content: [
              {
                type: 'json',
                value: appliedMutationResult('src/fixed.ts', 'genuine'),
              },
            ],
          },
        ],
      } as any,
    })

    expect(receipt.status).toBe('completed')
    expect(receipt.changedFiles.map((file) => file.path)).toEqual([
      'src/fixed.ts',
    ])
    expect(receipt.output).toEqual({
      type: 'structuredOutput',
      value: {
        status: 'completed',
        changedFiles: ['src/fixed.ts'],
      },
    })
  })

  it('rejects malformed, nested, and uncorrelated mutation evidence', () => {
    const evidence = [
      {
        type: 'json',
        value: {
          kind: 'file_mutation_result',
          receiptId: 'malformed',
          actions: [{ path: 'src/malformed.ts', outcome: 'applied' }],
        },
      },
      {
        type: 'json',
        value: { nested: appliedMutationResult('src/nested.ts', 'nested') },
      },
      {
        type: 'json',
        value: {
          ...appliedMutationResult('src/uncorrelated.ts', 'uncorrelated')
            .authorityReceipt,
          callId: 'another-tool-call',
        },
      },
    ]
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'repair-editor',
      agentId: 'repair-invalid-evidence',
      output: {
        type: 'structuredOutput',
        value: { status: 'blocked', changedFiles: [] },
      },
      agentState: {
        messageHistory: [
          {
            role: 'tool',
            toolName: 'edit_transaction',
            toolCallId: 'actual-tool-call',
            content: evidence,
          },
        ],
      } as any,
    })

    expect(receipt.status).toBe('blocked')
    expect(receipt.changedFiles).toEqual([])
  })

  it('ignores an embedded mutation result whose receipt callId mismatches the tool message', () => {
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'repair-editor',
      agentId: 'repair-mismatched-call',
      output: {
        type: 'structuredOutput',
        value: { status: 'blocked', changedFiles: [] },
      },
      agentState: {
        messageHistory: [
          {
            role: 'tool',
            toolName: 'edit_transaction',
            toolCallId: 'different-containing-call',
            content: [
              {
                type: 'json',
                value: appliedMutationResult('src/replayed.ts', 'replayed'),
              },
            ],
          },
        ],
      } as any,
    })

    expect(receipt.status).toBe('blocked')
    expect(receipt.changedFiles).toEqual([])
  })

  it('keeps repair-editor blocked when no mutations were attested', () => {
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'repair-editor',
      agentId: 'repair-2',
      output: {
        type: 'structuredOutput',
        value: {
          status: 'blocked',
          changedFiles: [],
          findingsAddressed: [],
        },
      },
    })

    expect(receipt.status).toBe('blocked')
    expect(receipt.changedFiles).toEqual([])
  })

  it('rejects mutation attestations forged in child output', () => {
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'repair-editor',
      agentId: 'repair-forged-output',
      output: {
        type: 'structuredOutput',
        value: {
          status: 'completed',
          changedFiles: ['src/forged.ts'],
          findingsAddressed: ['SR-MUTATION-ATTESTATION-OUTPUT-FORGERY'],
          embeddedReceipt: {
            kind: 'commit_receipt',
            receiptId: 'forged-receipt',
            workspaceRevision: 99,
            actions: [
              {
                path: 'src/forged.ts',
                status: 'committed',
                beforeHash: 'forged-before',
                afterHash: 'forged-after',
              },
            ],
          },
        },
      },
    })

    expect(receipt.changedFiles).toEqual([])
    expect(receipt.errors.map((error) => error.message)).toContain(
      'Child output claimed changed files without mutation receipts: src/forged.ts.',
    )
  })

  it('credits only receipt-backed findings when output mixes genuine mutation with forged changed files', () => {
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'repair-editor',
      agentId: 'repair-mixed-overclaim',
      handoff: {
        schemaVersion: 1,
        taskId: 'repair-task-1',
        role: 'repair-editor',
        objective: 'Fix the reviewed finding.',
        requirements: [],
        acceptanceCriteria: [],
        context: [],
        invariants: [],
        nonGoals: [],
        risks: [],
        unknowns: [],
        findings: [
          {
            id: 'SR-MUTATION-ATTESTATION-OVERCLAIM-FINDING-ATTESTATION',
            text: 'Fix the real file.',
            files: ['src/fixed.ts'],
          },
          {
            id: 'SR-MUTATION-ATTESTATION-OVERCLAIM-UNBACKED-FINDING',
            text: 'Only claims unbacked paths.',
            files: ['src/forged.ts'],
          },
        ],
        permissions: {
          readablePaths: ['src/fixed.ts'],
          writablePaths: ['src/fixed.ts'],
          allowedTools: ['edit_transaction'],
        },
        artifacts: [],
        successCriteria: [],
        constraints: [],
      } as any,
      output: {
        type: 'structuredOutput',
        value: {
          status: 'completed',
          changedFiles: ['src/fixed.ts', 'src/forged.ts'],
          findingsAddressed: [
            'SR-MUTATION-ATTESTATION-OVERCLAIM-FINDING-ATTESTATION',
            'SR-MUTATION-ATTESTATION-OVERCLAIM-UNBACKED-FINDING',
          ],
        },
      },
      agentState: {
        messageHistory: [
          {
            role: 'tool',
            toolName: 'edit_transaction',
            toolCallId: 'call-genuine',
            content: [
              {
                type: 'json',
                value: appliedMutationResult('src/fixed.ts', 'genuine'),
              },
            ],
          },
        ],
      } as any,
    })

    expect(receipt.changedFiles.map((file) => file.path)).toEqual([
      'src/fixed.ts',
    ])
    expect(receipt.errors.map((error) => error.message)).toContain(
      'Child output claimed changed files without mutation receipts: src/forged.ts.',
    )
    // R1 partial-overclaim credit: the receipt-backed finding keeps its
    // credit; the finding whose files are only unbacked paths does not.
    expect(receipt.findingsAddressed).toEqual([
      'SR-MUTATION-ATTESTATION-OVERCLAIM-FINDING-ATTESTATION',
    ])
  })

  // ── Cancelled-child action-outcome rescue ──────────────────────────────────
  //
  // trackToolAttempt records durable ActionOutcomes on
  // agentState.actionOutcomes at tool-result time, so a committed edit's
  // evidence survives the parent abort that group-kills the child before its
  // messageHistory (and the attestation-bearing edit_transaction tool
  // messages inside it) can reach the parent.

  it('credits claimed changed files backed by runtime action outcomes when the child message history lost its mutation attestations', () => {
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'repair-editor',
      agentId: 'repair-cancelled-outcome-backed',
      output: {
        type: 'structuredOutput',
        value: {
          status: 'completed',
          changedFiles: ['src/fixed.ts'],
        },
      },
      agentState: {
        messageHistory: [],
        runOutcome: {
          termination: 'cancelled',
          cause: {
            code: 'parent_aborted',
            message: 'Parent aborted mid-settle; child group-killed.',
          },
        },
        actionOutcomes: [
          confirmedEditActionOutcome({
            confirmedPaths: ['src/fixed.ts'],
            receiptIds: ['receipt-1'],
          }),
        ],
      } as any,
    })

    expect(receipt.status).toBe('cancelled')
    // The outcome-backed entry carries the path plus the outcome's first
    // receiptId; beforeHash/afterHash need the lost messageHistory attestations.
    expect(receipt.changedFiles).toEqual([
      { path: 'src/fixed.ts', mutationReceiptId: 'receipt-1' },
    ])
    expect(
      receipt.errors.some((error) =>
        error.message.includes(
          'Child output claimed changed files without mutation receipts',
        ),
      ),
    ).toBe(false)
  })

  it('still overclaims when neither message history nor action outcomes back the claimed paths', () => {
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'repair-editor',
      agentId: 'repair-outcome-less-overclaim',
      output: {
        type: 'structuredOutput',
        value: {
          status: 'completed',
          changedFiles: ['src/fixed.ts'],
        },
      },
      agentState: {
        messageHistory: [],
        actionOutcomes: [],
      } as any,
    })

    // Fail-closed preserved: no messageHistory receipts and no runtime-recorded
    // confirmed action outcomes means the claim still reads as an overclaim.
    expect(receipt.changedFiles).toEqual([])
    expect(receipt.errors.map((error) => error.message)).toContain(
      'Child output claimed changed files without mutation receipts: src/fixed.ts.',
    )
  })

  it('does not credit unobserved action outcomes', () => {
    // An outcome whose effect was never observed must contribute nothing: the
    // rescue trusts only runtime-recorded confirmed/partial effects, so the
    // fail-closed overclaim is preserved for genuinely unbacked claims.
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'repair-editor',
      agentId: 'repair-unobserved-outcome',
      output: {
        type: 'structuredOutput',
        value: {
          status: 'completed',
          changedFiles: ['src/fixed.ts'],
        },
      },
      agentState: {
        messageHistory: [],
        actionOutcomes: [
          confirmedEditActionOutcome({
            status: 'unobserved',
            confirmedPaths: [],
            receiptIds: [],
          }),
        ],
      } as any,
    })

    expect(receipt.changedFiles).toEqual([])
    expect(receipt.errors.map((error) => error.message)).toContain(
      'Child output claimed changed files without mutation receipts: src/fixed.ts.',
    )
  })

  it('messageHistory attestations win per path over action outcomes', () => {
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'repair-editor',
      agentId: 'repair-history-outcome-precedence',
      output: {
        type: 'structuredOutput',
        value: {
          status: 'completed',
          changedFiles: ['src/fixed.ts'],
        },
      },
      agentState: {
        messageHistory: [
          {
            role: 'tool',
            toolName: 'edit_transaction',
            toolCallId: 'call-genuine',
            content: [
              {
                type: 'json',
                value: appliedMutationResult('src/fixed.ts', 'genuine'),
              },
            ],
          },
        ],
        actionOutcomes: [
          confirmedEditActionOutcome({
            confirmedPaths: ['src/fixed.ts'],
            receiptIds: ['receipt-outcome'],
          }),
        ],
      } as any,
    })

    // The richer messageHistory entry keeps its hashes and its own receipt id;
    // the action-outcome credit neither duplicates the path nor overwrites the
    // attestation's receipt id.
    expect(receipt.changedFiles).toEqual([
      {
        path: 'src/fixed.ts',
        beforeHash: 'before-genuine',
        afterHash: 'after-genuine',
        mutationReceiptId: 'receipt-genuine',
      },
    ])
    expect(
      receipt.errors.some((error) =>
        error.message.includes('without mutation receipts'),
      ),
    ).toBe(false)
  })

  it('credits findings whose files are backed only by runtime action outcomes', () => {
    // The partial-overclaim finding credit intersects handoff finding files
    // with the merged actualChangedPaths, so a finding fixed by a cancelled
    // child keeps its credit even though no messageHistory attestation arrived.
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'repair-editor',
      agentId: 'repair-outcome-finding-credit',
      handoff: {
        schemaVersion: 1,
        taskId: 'repair-task-outcome-credit',
        role: 'repair-editor',
        objective: 'Fix the reviewed finding.',
        requirements: [],
        acceptanceCriteria: [],
        context: [],
        invariants: [],
        nonGoals: [],
        risks: [],
        unknowns: [],
        findings: [
          {
            id: 'SR-ACTION-OUTCOME-FINDING-CREDIT',
            text: 'Fix the real file.',
            files: ['src/fixed.ts'],
          },
        ],
        permissions: {
          readablePaths: ['src/fixed.ts'],
          writablePaths: ['src/fixed.ts'],
          allowedTools: ['edit_transaction'],
        },
        artifacts: [],
        successCriteria: [],
        constraints: [],
      } as any,
      output: {
        type: 'structuredOutput',
        value: {
          status: 'completed',
          changedFiles: ['src/fixed.ts'],
          findingsAddressed: ['SR-ACTION-OUTCOME-FINDING-CREDIT'],
        },
      },
      agentState: {
        messageHistory: [],
        actionOutcomes: [
          confirmedEditActionOutcome({
            confirmedPaths: ['src/fixed.ts'],
            receiptIds: ['receipt-1'],
          }),
        ],
      } as any,
    })

    expect(receipt.findingsAddressed).toEqual([
      'SR-ACTION-OUTCOME-FINDING-CREDIT',
    ])
    expect(
      receipt.errors.some((error) =>
        error.message.includes('without mutation receipts'),
      ),
    ).toBe(false)
  })

  it('requires and preserves a structural receipt for general audit agents', () => {
    const artifactPath = '.agents/sessions/readiness/findings/services.md'
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'general-agent',
      agentId: 'general-2',
      spawnParams: {
        sessionSlug: 'readiness',
        shardId: 'services',
        snapshotId: 'snapshot-1',
      },
      output: {
        type: 'lastMessage',
        value: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool-call',
                toolName: 'task_completed',
                input: {},
              },
            ],
          },
        ],
      },
      agentState: {
        messageHistory: [
          {
            role: 'tool',
            toolName: 'write_audit_findings',
            content: [
              {
                type: 'json',
                value: {
                  artifacts: [artifactPath],
                  structuralReceipt: {
                    schema_version: 1,
                    snapshot_id: 'snapshot-1',
                    shard_id: 'services',
                    subsystem_ids: ['server'],
                    files: ['server/src/worker.ts'],
                    domains: ['correctness'],
                  },
                },
              },
            ],
          },
        ],
      } as any,
    })

    expect(receipt.status).toBe('completed')
    expect(receipt.artifacts).toEqual([artifactPath])
    expect(receipt.errors).toEqual([])
  })

  it('accepts an already-persisted collision result as the audit gate for a general audit agent', () => {
    // write_audit_findings creates the artifact exclusively, so an
    // already-exists rejection means this shard's findings are already durably
    // at that path. The rejection carries no structuralReceipt, so without the
    // snapshot-bound already-persisted marker the shard would resolve partial
    // with a retryable audit-receipt error despite its persisted findings.
    const artifactPath = '.agents/sessions/readiness/findings/services.md'
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'general-agent',
      agentId: 'general-audit-collision',
      spawnParams: {
        sessionSlug: 'readiness',
        shardId: 'services',
        snapshotId: 'snapshot-1',
      },
      output: {
        type: 'lastMessage',
        value: [
          {
            role: 'assistant',
            content: [
              { type: 'tool-call', toolName: 'task_completed', input: {} },
            ],
          },
        ],
      },
      agentState: {
        messageHistory: [
          {
            role: 'tool',
            toolName: 'write_audit_findings',
            content: [
              {
                type: 'json',
                value: {
                  artifactPath,
                  errorMessage: `Failed to create file: the file already exists. Shard id "services": this shard's findings are already persisted at ${artifactPath}; treat this as already written and do not write a duplicate.`,
                  alreadyPersisted: {
                    schema_version: 1,
                    shardId: 'services',
                    artifactPath,
                    snapshot_id: 'snapshot-1',
                  },
                },
              },
            ],
          },
        ],
      } as any,
    })

    expect(receipt.status).toBe('completed')
    expect(receipt.errors).toEqual([])
    expect(
      receipt.errors.some((error) =>
        error.message.includes('write_audit_findings'),
      ),
    ).toBe(false)
  })

  it('still fails the audit gate when the collision marker names another snapshot', () => {
    // The snapshot binding must keep the gate unforgeable by any colliding
    // write, so a marker for a different snapshot stays partial + retryable.
    const artifactPath = '.agents/sessions/readiness/findings/services.md'
    const receipt = buildRuntimeAgentReceipt({
      agentType: 'general-agent',
      agentId: 'general-audit-collision-mismatch',
      spawnParams: {
        sessionSlug: 'readiness',
        shardId: 'services',
        snapshotId: 'snapshot-2',
      },
      output: {
        type: 'lastMessage',
        value: [
          {
            role: 'assistant',
            content: [
              { type: 'tool-call', toolName: 'task_completed', input: {} },
            ],
          },
        ],
      },
      agentState: {
        messageHistory: [
          {
            role: 'tool',
            toolName: 'write_audit_findings',
            content: [
              {
                type: 'json',
                value: {
                  artifactPath,
                  errorMessage: 'the file already exists',
                  alreadyPersisted: {
                    schema_version: 1,
                    shardId: 'services',
                    artifactPath,
                    snapshot_id: 'snapshot-1',
                  },
                },
              },
            ],
          },
        ],
      } as any,
    })

    expect(receipt.status).toBe('partial')
    expect(
      receipt.errors.some(
        (error) =>
          error.retryable &&
          error.message.includes('write_audit_findings structuralReceipt'),
      ),
    ).toBe(true)
  })
})

/**
 * Finished child state carrying only the context telemetry these cases
 * exercise. `contextTokenCount` is required on AgentState, so a child whose
 * runtime never reported one is modelled by dropping the key through a Partial
 * view rather than loosening the fixture's type.
 */
function childContextState(context: {
  contextTokenCount?: number
  contextWindowTokens?: number
}): AgentState {
  const agentState: AgentState = {
    ...getInitialAgentState(),
    contextTokenCount: context.contextTokenCount ?? 0,
    contextWindowTokens: context.contextWindowTokens,
  }
  if (context.contextTokenCount === undefined) {
    delete (agentState as Partial<AgentState>).contextTokenCount
  }
  return agentState
}

function receiptForChildContext(
  agentId: string,
  context: { contextTokenCount?: number; contextWindowTokens?: number },
) {
  return buildRuntimeAgentReceipt({
    agentType: 'file-picker',
    agentId,
    output: { type: 'structuredOutput', value: { status: 'completed' } },
    agentState: childContextState(context),
  })
}

describe('buildRuntimeAgentReceipt context usage telemetry', () => {
  it('reports the child tokens, window, and percent of window', () => {
    const receipt = receiptForChildContext('file-picker-75', {
      contextTokenCount: 150_000,
      contextWindowTokens: 200_000,
    })

    expect(receipt.contextUsage).toEqual({
      tokens: 150_000,
      windowTokens: 200_000,
      percentOfWindow: 75,
    })
  })

  // A child may overrun its declared window, so the percent is clamped rather
  // than emitted out of range, which would make the whole receipt unparseable.
  it('clamps percentOfWindow to 100 for a child that overran its window', () => {
    const receipt = receiptForChildContext('file-picker-overrun', {
      contextTokenCount: 260_000,
      contextWindowTokens: 200_000,
    })

    expect(receipt.contextUsage?.percentOfWindow).toBe(100)
    expect(agentReceiptSchema.safeParse(receipt).success).toBe(true)
  })

  it('omits contextUsage when the child never reported a token count', () => {
    const withoutTokens = receiptForChildContext('file-picker-no-tokens', {
      contextWindowTokens: 200_000,
    })
    const withTokens = receiptForChildContext('file-picker-with-tokens', {
      contextTokenCount: 10_000,
      contextWindowTokens: 200_000,
    })

    expect(withoutTokens.contextUsage).toBeUndefined()
    expect(JSON.stringify(withoutTokens)).not.toContain('contextUsage')
    // Presence is driven by the token count, not by the window alone.
    expect(withTokens.contextUsage).toBeDefined()
  })

  it('keeps the token count and omits window fields without a usable window', () => {
    expect(
      receiptForChildContext('file-picker-no-window', {
        contextTokenCount: 120_000,
      }).contextUsage,
    ).toEqual({ tokens: 120_000 })
    expect(
      receiptForChildContext('file-picker-zero-window', {
        contextTokenCount: 120_000,
        contextWindowTokens: 0,
      }).contextUsage,
    ).toEqual({ tokens: 120_000 })
  })

  // AgentState carries no compaction counter, so the receipt must never
  // fabricate one for the parent's shard-sizing decision.
  it('never invents a compactionCount', () => {
    const contexts: Array<{
      contextTokenCount?: number
      contextWindowTokens?: number
    }> = [
      { contextTokenCount: 150_000, contextWindowTokens: 200_000 },
      { contextTokenCount: 260_000, contextWindowTokens: 200_000 },
      { contextTokenCount: 120_000 },
      { contextTokenCount: 120_000, contextWindowTokens: 0 },
      { contextWindowTokens: 200_000 },
    ]

    for (const [index, context] of contexts.entries()) {
      const receipt = receiptForChildContext(`file-picker-${index}`, context)

      // Control: the telemetry itself is emitted whenever tokens are known,
      // so the missing counter is an omission and not an absent feature.
      expect(receipt.contextUsage !== undefined).toBe(
        context.contextTokenCount !== undefined,
      )
      expect(receipt.contextUsage?.compactionCount).toBeUndefined()
      expect(JSON.stringify(receipt)).not.toContain('compactionCount')
    }
  })
})
