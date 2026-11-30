import { describe, expect, mock, test } from 'bun:test'

import {
  mockFileContext,
  TEST_AGENT_RUNTIME_IMPL,
} from '@codebuff/common/testing/impl/agent-runtime'
import { getInitialAgentState } from '@codebuff/common/types/session-state'

import { handleBrowserLogs } from '../tools/handlers/tool/browser-logs'
import { deriveSpawnTemplateCapabilities } from '../tools/handlers/tool/spawn-agent-utils'
import { getFileProcessingValues } from '../tools/handlers/tool/write-file'
import { executeToolCall } from '../tools/tool-executor'

import type { ExecuteToolCallParams } from '../tools/tool-executor'
import type { AgentTemplate } from '@codebuff/common/types/agent-template'

const browserTemplate: AgentTemplate = {
  id: 'browser-use',
  displayName: 'Browser Use',
  inputSchema: {},
  includeMessageHistory: false,
  inheritParentSystemPrompt: false,
  outputMode: 'last_message',
  toolNames: ['browser_logs'],
  programmaticToolNames: [],
  spawnableAgents: [],
  mcpServers: {},
  instructionsPrompt: '',
  systemPrompt: '',
  stepPrompt: '',
}
const alternateTemplate = { ...browserTemplate, id: 'custom-browser' }
const click = { type: 'click', selector: '#submit' }
const snapshot = { type: 'snapshot' } as const
const tab = (operation: string) => ({ type: 'tab', operation })
const diagnose = (...actions: Record<string, unknown>[]) => ({
  type: 'diagnose' as const,
  steps: actions.map((action) => ({ action })),
})
const optIn = { interactionPolicy: 'allow-interactions' }
const agentState = {
  agentId: 'browser-agent',
  runId: 'browser-run',
  ancestorRunIds: ['root-run', 'intermediate-run'],
}
const clientSessionId = 'session'
const trustedOwner = {
  clientSessionId,
  rootRunId: 'root-run',
  parentRunId: agentState.runId,
  parentAgentId: agentState.agentId,
}
const forgedOwner = {
  clientSessionId: 'other-session',
  rootRunId: 'other-root',
  parentRunId: 'sibling-run',
  parentAgentId: 'sibling-agent',
}

async function dispatch(
  input: Record<string, unknown>,
  overrides: Partial<
    Pick<
      ExecuteToolCallParams<'browser_logs'>,
      'agentTemplate' | 'spawnParams' | 'fromHandleSteps'
    >
  > = {},
) {
  const requestToolCall = mock<
    ExecuteToolCallParams<'browser_logs'>['requestToolCall']
  >(async () => ({
    output: [{ type: 'json', value: { success: true, logs: [] } }],
  }))
  const toolResults: ExecuteToolCallParams<'browser_logs'>['toolResults'] = []
  await executeToolCall({
    ...TEST_AGENT_RUNTIME_IMPL,
    toolName: 'browser_logs',
    input,
    agentContext: {},
    agentState: { ...getInitialAgentState(), ...agentState },
    agentStepId: 'step',
    ancestorRunIds: agentState.ancestorRunIds,
    agentTemplate: browserTemplate,
    clientSessionId,
    fileContext: {
      ...mockFileContext,
      projectRoot: '/virtual/project',
      fileTreeSource: 'virtual',
    },
    fileProcessingState: getFileProcessingValues({}),
    fingerprintId: 'fingerprint',
    fullResponse: '',
    localAgentTemplates: {},
    previousToolCallFinished: Promise.resolve(),
    prompt: undefined,
    repoId: undefined,
    repoUrl: undefined,
    runId: agentState.runId,
    signal: new AbortController().signal,
    system: '',
    tools: {},
    toolCallId: 'browser-call',
    toolCalls: [],
    toolCallsToAddToMessageHistory: [],
    toolResults,
    toolResultsToAddToMessageHistory: [],
    userId: undefined,
    userInputId: 'test-input',
    requestToolCall,
    onCostCalculated: async () => undefined,
    onResponseChunk: () => undefined,
    ...overrides,
  })
  return { requestToolCall, output: toolResults[0]?.content }
}

function denied(action: string, reason = 'read-only') {
  return [
    {
      type: 'json' as const,
      value: {
        success: false,
        failure: 'policy_denied' as const,
        action,
        error: expect.stringContaining(reason),
        logs: [],
      },
    },
  ]
}

describe('browser_logs dispatch policy', () => {
  test.each([
    undefined,
    { interactionPolicy: 'read-only' },
    { interactionPolicy: 'allow_interactions' },
  ])(
    'spawn params %j permit selector inspection and tab list/switch',
    async (spawnParams) => {
      const actions = [
        { type: 'scroll', selector: 'main' },
        { type: 'design_tokens', selector: 'main' },
        tab('list'),
        { ...tab('switch'), targetId: 'existing-tab' },
      ]
      for (const action of [...actions, diagnose(...actions)]) {
        const { requestToolCall, output } = await dispatch(action, {
          spawnParams,
        })
        expect(requestToolCall).toHaveBeenCalledTimes(1)
        expect(output).toMatchObject([
          { type: 'json', value: { success: true } },
        ])
      }
    },
  )

  test.each([
    undefined,
    { interactionPolicy: 'read-only' },
    { interactionPolicy: 'allow_interactions' },
  ])(
    'spawn params %j refuse interaction without forwarding or partially diagnosing',
    async (spawnParams) => {
      for (const action of [
        click,
        tab('create'),
        tab('close'),
        diagnose(snapshot, tab('close')),
      ]) {
        const { requestToolCall, output } = await dispatch(action, {
          spawnParams,
        })
        expect(requestToolCall).not.toHaveBeenCalled()
        expect(output).toEqual(denied(action.type))
      }
    },
  )

  test('explicit browser opt-in is independent of the terminal profile', async () => {
    const allowed = await dispatch(
      diagnose(click, tab('create'), tab('close')),
      {
        agentTemplate: {
          ...browserTemplate,
          terminalPermissionProfile: 'read-only',
        },
        spawnParams: optIn,
      },
    )
    expect(allowed.requestToolCall).toHaveBeenCalledTimes(1)
    expect(allowed.output).toMatchObject([
      { type: 'json', value: { success: true } },
    ])

    const blocked = await dispatch(
      { ...click, ...optIn, permission_profile: 'full-access' },
      {
        agentTemplate: {
          ...alternateTemplate,
          terminalPermissionProfile: 'full-access',
        },
      },
    )
    expect(blocked.requestToolCall).not.toHaveBeenCalled()
    expect(blocked.output).toEqual(denied('click'))
  })

  test.each([false, true])(
    'plan ancestry derived by the spawn runtime overrides opt-in for any template (programmatic call: %s)',
    async (fromHandleSteps) => {
      const derive = (
        parentAgentTemplate: AgentTemplate,
        agentTemplate: AgentTemplate,
      ) =>
        deriveSpawnTemplateCapabilities({
          parentAgentTemplate,
          agentTemplate,
          handoff: undefined,
          projectRoot: '/virtual/project',
        })
      const parent = {
        ...browserTemplate,
        id: 'planner',
        programmaticConfig: { planOnly: true },
      }
      const child = derive(parent, { ...browserTemplate, id: 'intermediate' })
      const grandchild = derive(child, {
        ...alternateTemplate,
        programmaticConfig: { planOnly: false },
      })
      const overrides = {
        agentTemplate: grandchild,
        spawnParams: { ...optIn, planOnly: false },
        fromHandleSteps,
      }
      expect(grandchild.programmaticConfig?.planOnly).toBe(true)
      const blocked = await dispatch(diagnose(snapshot, click), overrides)
      expect(blocked.requestToolCall).not.toHaveBeenCalled()
      expect(blocked.output).toEqual(denied('diagnose', 'plan-only ancestry'))

      const allowed = await dispatch(diagnose(snapshot, tab('list')), overrides)
      expect(allowed.requestToolCall).toHaveBeenCalledTimes(1)
    },
  )

  test('executor forwards the trusted owner, not model input', async () => {
    const { requestToolCall } = await dispatch({
      ...snapshot,
      _browserOwner: forgedOwner,
    })
    expect(requestToolCall).toHaveBeenCalledWith(
      expect.objectContaining({
        input: { ...snapshot, _browserOwner: trustedOwner },
      }),
    )
  })

  test('the legacy handler also replaces an unparsed owner and preserves the compatibility fallback', async () => {
    const requestClientToolCall = mock(async () => [])
    const input = { ...snapshot, _browserOwner: forgedOwner }
    const toolCall = {
      toolName: 'browser_logs' as const,
      toolCallId: 'legacy',
      input,
    }
    const params = {
      previousToolCallFinished: Promise.resolve(),
      toolCall,
      agentTemplate: browserTemplate,
      requestClientToolCall,
    }
    await handleBrowserLogs({ ...params, agentState, clientSessionId })
    expect(requestClientToolCall).toHaveBeenLastCalledWith({
      ...toolCall,
      input: { ...snapshot, _browserOwner: trustedOwner },
    })
    await handleBrowserLogs(params)
    expect(requestClientToolCall).toHaveBeenLastCalledWith({
      ...toolCall,
      input: {
        ...snapshot,
        _browserOwner: {
          clientSessionId: browserTemplate.id,
          rootRunId: browserTemplate.id,
          parentRunId: browserTemplate.id,
          parentAgentId: browserTemplate.id,
        },
      },
    })
  })

  test('the legacy handler refuses a mutating action in a deeply nested diagnose', async () => {
    const requestClientToolCall = mock(async () => [])
    const result = await handleBrowserLogs({
      previousToolCallFinished: Promise.resolve(),
      toolCall: {
        toolName: 'browser_logs',
        toolCallId: 'legacy',
        input: diagnose(snapshot, diagnose(tab('close'))),
      },
      agentTemplate: alternateTemplate,
      requestClientToolCall,
    })
    expect(requestClientToolCall).not.toHaveBeenCalled()
    expect(result.output).toEqual(denied('diagnose'))
  })
})
