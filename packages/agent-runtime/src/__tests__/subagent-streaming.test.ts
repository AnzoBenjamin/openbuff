import { TEST_USER_ID } from '@codebuff/common/old-constants'
import { TEST_AGENT_RUNTIME_IMPL } from '@codebuff/common/testing/impl/agent-runtime'
import { getInitialSessionState } from '@codebuff/common/types/session-state'
import { assistantMessage } from '@codebuff/common/util/messages'
import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { z } from 'zod/v4'

import * as runAgentStep from '../run-agent-step'
import { mockFileContext } from './test-utils'
import { handleSpawnAgents } from '../tools/handlers/tool/spawn-agents'

import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { AgentTemplate } from '../templates/types'
import type { CodebuffToolCall } from '@codebuff/common/tools/list'

describe('Subagent Streaming', () => {
  afterEach(() => {
    mock.restore()
  })

  it('publishes each reconciled child result while a joined sibling is still running', async () => {
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve })
    let fastPublished!: () => void
    const firstResult = new Promise<void>((resolve) => { fastPublished = resolve })
    const events: PrintModeEvent[] = []
    spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(async (options) => {
      if (options.prompt === 'slow') await slowGate
      const output = { type: 'lastMessage' as const, value: [assistantMessage(`${options.prompt} final answer\n\nFull details.`)] }
      return { agentState: { ...options.agentState, messageHistory: output.value }, output }
    })
    const child: AgentTemplate = {
      id: 'thinker', displayName: 'Thinker', outputMode: 'last_message', inputSchema: { prompt: z.string() },
      spawnerPrompt: '', model: '', includeMessageHistory: true, inheritParentSystemPrompt: false,
      toolNames: [], spawnableAgents: [], systemPrompt: '', instructionsPrompt: '', stepPrompt: '', mcpServers: {},
    } as AgentTemplate
    const session = getInitialSessionState(mockFileContext)
    let joined = false
    const running = handleSpawnAgents({
      ...TEST_AGENT_RUNTIME_IMPL, ancestorRunIds: [], clientSessionId: 'test-session',
      fileContext: mockFileContext, fingerprintId: 'test-fingerprint', previousToolCallFinished: Promise.resolve(),
      repoId: undefined, repoUrl: undefined, sendSubagentChunk() {}, signal: new AbortController().signal,
      system: 'Fixture', tools: {}, userId: TEST_USER_ID, userInputId: 'test-input',
      writeToClient(event) {
        if (typeof event === 'string') return
        events.push(event)
        if (event.type === 'subagent_result' && event.spawnIndex === 0) fastPublished()
      },
      agentState: session.mainAgentState,
      agentTemplate: { id: 'base', spawnableAgents: ['thinker'] } as AgentTemplate,
      localAgentTemplates: { thinker: child },
      toolCall: { toolName: 'spawn_agents', toolCallId: 'joined-thinkers', input: { agents: [
        { agent_type: 'thinker', prompt: 'fast' }, { agent_type: 'thinker', prompt: 'slow' },
      ] } },
    }).then((result) => { joined = true; return result })
    try {
      await firstResult
      expect(joined).toBe(false)
      const results = events.filter((e) => e.type === 'subagent_result')
      expect(results).toHaveLength(1)
      expect(results[0]).toMatchObject({ spawnIndex: 0, spawnToolCallId: 'joined-thinkers',
        agentReceipt: { status: 'completed' } })
      expect(JSON.stringify(results[0])).toContain('fast final answer')
      releaseSlow()
      const result = await running
      const reports = result.output[0]?.type === 'json' ? result.output[0].value : undefined
      const finals = events.filter((e) => e.type === 'subagent_result')
      expect(finals).toHaveLength(2)
      expect(Array.isArray(reports)).toBe(true)
      if (!Array.isArray(reports)) throw new Error('Expected joined reports')
      for (const event of finals) {
        if (event.type !== 'subagent_result') continue
        expect(reports[event.spawnIndex!]).toMatchObject({ agentId: event.agentId, agentReceipt: event.agentReceipt })
      }
    } finally {
      releaseSlow()
      await running
    }
  }, 12_000)

  it('sends subagent start and finish events during agent execution', async () => {
    const writeToClient = mock(() => {})
    const sendSubagentChunk = mock(() => {})
    spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async (options) => {
        options.onResponseChunk?.('Thinking about the problem...')
        return {
          agentState: {
            ...options.agentState,
            messageHistory: [assistantMessage('Test response from subagent')],
          },
          output: {
            type: 'lastMessage',
            value: [assistantMessage('Test response from subagent')],
          },
        }
      },
    )

    const childTemplate = {
      id: 'thinker',
      displayName: 'Thinker',
      outputMode: 'last_message',
      inputSchema: {
        prompt: z.string(),
      },
      spawnerPrompt: '',
      model: '',
      includeMessageHistory: true,
      inheritParentSystemPrompt: false,
      toolNames: [],
      spawnableAgents: [],
      systemPrompt: '',
      instructionsPrompt: '',
      stepPrompt: '',
      mcpServers: {},
    } satisfies AgentTemplate as AgentTemplate
    const parentTemplate = {
      id: 'base',
      spawnableAgents: ['thinker'],
    } as unknown as AgentTemplate
    const sessionState = getInitialSessionState(mockFileContext)
    const toolCall: CodebuffToolCall<'spawn_agents'> = {
      toolName: 'spawn_agents',
      toolCallId: 'spawn-thinker',
      input: {
        agents: [{ agent_type: 'thinker', prompt: 'Think about this problem' }],
      },
    }

    await handleSpawnAgents({
      ...TEST_AGENT_RUNTIME_IMPL,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      previousToolCallFinished: Promise.resolve(),
      repoId: undefined,
      repoUrl: undefined,
      sendSubagentChunk,
      signal: new AbortController().signal,
      system: 'Test system prompt',
      tools: {},
      userId: TEST_USER_ID,
      userInputId: 'test-input',
      writeToClient,
      agentState: sessionState.mainAgentState,
      agentTemplate: parentTemplate,
      localAgentTemplates: { thinker: childTemplate },
      toolCall,
    })

    expect(writeToClient).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'subagent_start' }),
    )
    expect(writeToClient).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'subagent_finish' }),
    )
    expect(sendSubagentChunk).toHaveBeenCalled()
  })
})
