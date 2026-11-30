import { TEST_USER_ID } from '@codebuff/common/old-constants'
import { TEST_AGENT_RUNTIME_IMPL } from '@codebuff/common/testing/impl/agent-runtime'
import { getInitialSessionState } from '@codebuff/common/types/session-state'
import { assistantMessage } from '@codebuff/common/util/messages'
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

import { mockFileContext } from './test-utils'
import * as runAgentStep from '../run-agent-step'
import { handleSpawnAgentInline } from '../tools/handlers/tool/spawn-agent-inline'
import {
  BASE_AGENT_IDS,
  buildSpawnParamsWithHandoff,
  deriveSpawnTemplateCapabilities,
  getMatchingSpawn,
  isBaseAgent,
  normalizeSpawnAgentType,
  toolNotAgentError,
  validateAgentInput,
} from '../tools/handlers/tool/spawn-agent-utils'
import { handleSpawnAgents } from '../tools/handlers/tool/spawn-agents'
import { getFileProcessingValues } from '../tools/handlers/tool/write-file'
import { executeToolCall } from '../tools/tool-executor'

import type { CodebuffToolCall } from '@codebuff/common/tools/list'
import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import type { ParamsExcluding } from '@codebuff/common/types/function-params'

describe('Spawn Agents Permissions', () => {
  let handleSpawnAgentsBaseParams: ParamsExcluding<
    typeof handleSpawnAgents,
    'agentState' | 'agentTemplate' | 'localAgentTemplates' | 'toolCall'
  >
  let handleSpawnAgentInlineBaseParams: ParamsExcluding<
    typeof handleSpawnAgentInline,
    'agentState' | 'agentTemplate' | 'localAgentTemplates' | 'toolCall'
  >

  const createMockAgent = (
    id: string,
    spawnableAgents: string[] = [],
  ): AgentTemplate => ({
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
    spawnableAgents,
    systemPrompt: '',
    instructionsPrompt: '',
    stepPrompt: '',
  })

  beforeEach(() => {
    handleSpawnAgentsBaseParams = {
      ...TEST_AGENT_RUNTIME_IMPL,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      previousToolCallFinished: Promise.resolve(),
      repoId: undefined,
      repoUrl: undefined,
      sendSubagentChunk: mock(() => {}),
      signal: new AbortController().signal,
      system: 'Test system prompt',
      userId: TEST_USER_ID,
      userInputId: 'test-input',
      writeToClient: () => {},
    }
    handleSpawnAgentInlineBaseParams = {
      ...handleSpawnAgentsBaseParams,
      tools: {},
    }
    spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async (options) => ({
        agentState: {
          ...options.agentState,
          messageHistory: [assistantMessage('Mock agent response')],
        },
        output: {
          type: 'lastMessage',
          value: [assistantMessage('Mock agent response')],
        },
      }),
    )
  })

  afterEach(() => {
    mock.restore()
  })

  it('matches underscored agent names to hyphenated spawnable agents', () => {
    expect(getMatchingSpawn(['file-picker'], 'file_picker')).toBe('file-picker')
    expect(
      getMatchingSpawn(['openbuff/file-picker@1.0.0'], 'file_picker'),
    ).toBe('openbuff/file-picker@1.0.0')
  })

  it('normalizes underscored spawn agent types to hyphenated ids', () => {
    expect(normalizeSpawnAgentType('file_picker')).toBe('file-picker')
  })

  it('normalizes string handoff context to a structured object', () => {
    expect(
      buildSpawnParamsWithHandoff({
        agentType: 'editor',
        handoff: { context: 'Follow the existing dashboard pattern.' },
      }),
    ).toEqual({
      handoff: {
        context: { text: 'Follow the existing dashboard pattern.' },
      },
    })
  })

  it('allows spawning when the child agent is spawnable', async () => {
    const parentAgent = createMockAgent('parent', ['thinker'])
    const childAgent = createMockAgent('thinker')
    const sessionState = getInitialSessionState(mockFileContext)
    const toolCall: CodebuffToolCall<'spawn_agents'> = {
      toolName: 'spawn_agents',
      toolCallId: 'spawn-thinker',
      input: { agents: [{ agent_type: 'thinker', prompt: 'Think' }] },
    }

    const { output } = await handleSpawnAgents({
      ...handleSpawnAgentsBaseParams,
      agentState: sessionState.mainAgentState,
      agentTemplate: parentAgent,
      localAgentTemplates: { thinker: childAgent },
      toolCall,
    })

    expect(JSON.stringify(output)).toContain('Mock agent response')
  })

  it('derives a discovery question for params-only file-picker spawns', async () => {
    const parentAgent = createMockAgent('parent', ['file-picker'])
    const childAgent = createMockAgent('file-picker')
    const sessionState = getInitialSessionState(mockFileContext)
    const toolCall: CodebuffToolCall<'spawn_agents'> = {
      toolName: 'spawn_agents',
      toolCallId: 'spawn-file-picker-without-prompt',
      input: {
        agents: [
          {
            agent_type: 'file-picker',
            params: {
              directories: ['server/src/__tests__'],
            },
          },
        ],
      },
    }

    const { output } = await handleSpawnAgents({
      ...handleSpawnAgentsBaseParams,
      agentState: sessionState.mainAgentState,
      agentTemplate: parentAgent,
      localAgentTemplates: { 'file-picker': childAgent },
      toolCall,
    })

    expect(JSON.stringify(output)).toContain('Mock agent response')
    expect(sessionState.mainAgentState.discoveryCoverage?.shards).toHaveLength(
      1,
    )
    expect(
      sessionState.mainAgentState.discoveryCoverage?.shards[0],
    ).toMatchObject({
      agentType: 'file-picker',
      status: 'completed',
    })
    expect(
      sessionState.mainAgentState.discoveryCoverage?.shards[0].question,
    ).toContain('server/src/__tests__')
  })

  it('serves existing discovery receipt when a batch has duplicates', async () => {
    const parentAgent = createMockAgent('parent', ['file-picker'])
    const childAgent = createMockAgent('file-picker')
    const sessionState = getInitialSessionState(mockFileContext)
    const duplicate = {
      agent_type: 'file-picker' as const,
      params: {
        directories: ['server/src/__tests__'],
      },
    }

    const { output } = await handleSpawnAgents({
      ...handleSpawnAgentsBaseParams,
      agentState: sessionState.mainAgentState,
      agentTemplate: parentAgent,
      localAgentTemplates: { 'file-picker': childAgent },
      toolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-duplicate-file-pickers',
        input: { agents: [duplicate, duplicate] },
      },
    })

    const reports =
      output[0]?.type === 'json' ? (output[0].value as unknown[]) : undefined
    expect(Array.isArray(reports)).toBe(true)
    expect(reports).toHaveLength(2)
    for (const report of reports as unknown[]) {
      expect(JSON.stringify(report)).toContain('Mock agent response')
    }

    expect(sessionState.mainAgentState.discoveryCoverage?.shards).toHaveLength(
      1,
    )
    expect(
      sessionState.mainAgentState.discoveryCoverage?.shards[0],
    ).toMatchObject({
      agentType: 'file-picker',
      status: 'completed',
    })
  })

  it('attenuates terminal authority throughout plan-only spawn ancestry', () => {
    const parentAgent = createMockAgent('base2-plan', ['basher'])
    parentAgent.programmaticConfig = { planOnly: true }
    const childAgent = createMockAgent('basher')
    childAgent.toolNames = ['run_terminal_command']
    childAgent.terminalPermissionProfile = 'workspace-write'

    const derived = deriveSpawnTemplateCapabilities({
      agentTemplate: childAgent,
      parentAgentTemplate: parentAgent,
      handoff: undefined,
      projectRoot: mockFileContext.projectRoot,
    })

    expect(derived.terminalPermissionProfile).toBe('read-only')
    expect(derived.programmaticConfig?.planOnly).toBe(true)
    expect(childAgent.terminalPermissionProfile).toBe('workspace-write')
  })

  it('preserves normal child terminal authority outside plan-only ancestry', () => {
    const parentAgent = createMockAgent('base2', ['basher'])
    const childAgent = createMockAgent('basher')
    childAgent.toolNames = ['run_terminal_command']
    childAgent.terminalPermissionProfile = 'workspace-write'

    const derived = deriveSpawnTemplateCapabilities({
      agentTemplate: childAgent,
      parentAgentTemplate: parentAgent,
      handoff: undefined,
      projectRoot: mockFileContext.projectRoot,
    })

    expect(derived).toBe(childAgent)
    expect(derived.terminalPermissionProfile).toBe('workspace-write')
  })

  const createVersionedHandoff = (
    allowedTools: string[],
  ): Parameters<typeof deriveSpawnTemplateCapabilities>[0]['handoff'] => ({
    schemaVersion: 1,
    taskId: 'T1',
    role: 'repair-editor',
    objective: 'Repair the finding.',
    requirements: [{ id: 'R1', text: 'Fix finding RF-1', required: true }],
    acceptanceCriteria: [
      {
        id: 'A1',
        behavior: 'RF-1 is repaired.',
        verification: 'Targeted validation passes.',
      },
    ],
    context: [],
    invariants: [],
    nonGoals: [],
    risks: [],
    unknowns: [],
    findings: [
      {
        id: 'RF-1',
        text: 'Fix the bug.',
        files: ['src/a.ts'],
        snapshotFingerprint: 'v3:test',
      },
    ],
    permissions: {
      readablePaths: [],
      writablePaths: ['src/a.ts'],
      allowedTools,
    },
    artifacts: [],
    successCriteria: [],
    constraints: [],
  })

  it('grants a read-only discovery tool not in the child static set', () => {
    const parentAgent = createMockAgent('orchestrator', ['repair-editor'])
    const childAgent = createMockAgent('repair-editor')
    childAgent.toolNames = ['edit_transaction']

    const derived = deriveSpawnTemplateCapabilities({
      agentTemplate: childAgent,
      parentAgentTemplate: parentAgent,
      handoff: createVersionedHandoff([
        'edit_transaction',
        'code_search',
        'glob',
      ]),
      projectRoot: mockFileContext.projectRoot,
    })

    // code_search and glob are read-only discovery tools: they are grantable
    // even though they are absent from the child's static tool set, and they
    // are surfaced into the child effective tools so it can actually call them.
    expect(derived.toolNames).toContain('code_search')
    expect(derived.toolNames).toContain('glob')
    expect(derived.toolNames).toContain('edit_transaction')
    // The shared template must not be mutated by the grant.
    expect(childAgent.toolNames).toEqual(['edit_transaction'])
  })

  it('still throws the widen error for a mutation tool outside the child static set', () => {
    const parentAgent = createMockAgent('orchestrator', ['repair-editor'])
    const childAgent = createMockAgent('repair-editor')
    childAgent.toolNames = ['code_search']

    expect(() =>
      deriveSpawnTemplateCapabilities({
        agentTemplate: childAgent,
        parentAgentTemplate: parentAgent,
        handoff: createVersionedHandoff(['code_search', 'write_file']),
        projectRoot: mockFileContext.projectRoot,
      }),
    ).toThrow(
      'Handoff attempted to widen repair-editor tool authority with: write_file.',
    )
  })

  it('does not grant read_files through the discovery carve-out', () => {
    const parentAgent = createMockAgent('orchestrator', ['repair-editor'])
    const childAgent = createMockAgent('repair-editor')
    childAgent.toolNames = ['code_search']

    expect(() =>
      deriveSpawnTemplateCapabilities({
        agentTemplate: childAgent,
        parentAgentTemplate: parentAgent,
        handoff: createVersionedHandoff(['code_search', 'read_files']),
        projectRoot: mockFileContext.projectRoot,
      }),
    ).toThrow(
      'Handoff attempted to widen repair-editor tool authority with: read_files.',
    )
  })

  it('passes through a tool already in the child static set unchanged', () => {
    const parentAgent = createMockAgent('orchestrator', ['repair-editor'])
    const childAgent = createMockAgent('repair-editor')
    childAgent.toolNames = ['code_search']

    const derived = deriveSpawnTemplateCapabilities({
      agentTemplate: childAgent,
      parentAgentTemplate: parentAgent,
      handoff: createVersionedHandoff(['code_search']),
      projectRoot: mockFileContext.projectRoot,
    })

    expect(derived.toolNames).toEqual(['code_search'])
  })

  it('does not lock reads to [] when handoff readablePaths is empty', () => {
    const parentAgent = createMockAgent('orchestrator', ['repair-editor'])
    const childAgent = createMockAgent('repair-editor')
    childAgent.toolNames = ['edit_transaction']

    const derived = deriveSpawnTemplateCapabilities({
      agentTemplate: childAgent,
      parentAgentTemplate: parentAgent,
      handoff: createVersionedHandoff(['edit_transaction']),
      projectRoot: mockFileContext.projectRoot,
    })

    // Empty readablePaths must preserve unrestricted static scope, not emit [].
    expect(derived.filesystemScope?.read).toBeUndefined()
    expect(derived.filesystemScope?.write).toEqual(['src/a.ts'])
  })

  // The legacy allowedTools list still treats empty as no further narrowing.
  it('preserves the static tool set when handoff allowedTools is empty', () => {
    const parentAgent = createMockAgent('orchestrator', ['repair-editor'])
    const childAgent = createMockAgent('repair-editor')
    childAgent.toolNames = ['edit_transaction', 'read_outline']

    const derived = deriveSpawnTemplateCapabilities({
      agentTemplate: childAgent,
      parentAgentTemplate: parentAgent,
      handoff: createVersionedHandoff([]),
      projectRoot: mockFileContext.projectRoot,
    })

    expect(derived.toolNames).toEqual(['edit_transaction', 'read_outline'])
  })

  it('still narrows static tools when handoff allowedTools lists a subset', () => {
    const parentAgent = createMockAgent('orchestrator', ['repair-editor'])
    const childAgent = createMockAgent('repair-editor')
    childAgent.toolNames = ['edit_transaction', 'code_search']

    const derived = deriveSpawnTemplateCapabilities({
      agentTemplate: childAgent,
      parentAgentTemplate: parentAgent,
      handoff: createVersionedHandoff(['code_search']),
      projectRoot: mockFileContext.projectRoot,
    })

    expect(derived.toolNames).toEqual(['code_search'])
  })

  it('still narrows filesystem scope when handoff lists non-empty paths', () => {
    const parentAgent = createMockAgent('orchestrator', ['repair-editor'])
    const childAgent = createMockAgent('repair-editor')
    childAgent.toolNames = ['edit_transaction']

    const handoff = createVersionedHandoff(['edit_transaction'])!
    handoff.permissions.readablePaths = ['src/a.ts']
    handoff.permissions.writablePaths = ['src/a.ts']

    const derived = deriveSpawnTemplateCapabilities({
      agentTemplate: childAgent,
      parentAgentTemplate: parentAgent,
      handoff,
      projectRoot: mockFileContext.projectRoot,
    })

    expect(derived.filesystemScope?.read).toBeDefined()
    expect(derived.filesystemScope?.read).not.toEqual([])
    expect(
      derived.filesystemScope?.read?.some((pattern) =>
        pattern.includes('src/a.ts'),
      ),
    ).toBe(true)
    expect(derived.filesystemScope?.write).toBeDefined()
    expect(
      derived.filesystemScope?.write?.some((pattern) =>
        pattern.includes('src/a.ts'),
      ),
    ).toBe(true)
  })

  it('keeps child static spawnableAgents after handoff', () => {
    const parentAgent = createMockAgent('orchestrator', ['repair-editor'])
    const childAgent = createMockAgent('repair-editor', ['file-picker'])
    childAgent.toolNames = ['edit_transaction']

    const derived = deriveSpawnTemplateCapabilities({
      agentTemplate: childAgent,
      parentAgentTemplate: parentAgent,
      handoff: createVersionedHandoff(['edit_transaction']),
      projectRoot: mockFileContext.projectRoot,
    })

    expect(derived.spawnableAgents).toEqual(['file-picker'])
  })

  it('keeps programmatic tools after handoff even when not in allowedTools', () => {
    const parentAgent = createMockAgent('orchestrator', ['repair-editor'])
    const childAgent = createMockAgent('repair-editor')
    childAgent.toolNames = ['edit_transaction']
    childAgent.programmaticToolNames = ['set_output']

    const derived = deriveSpawnTemplateCapabilities({
      agentTemplate: childAgent,
      parentAgentTemplate: parentAgent,
      handoff: createVersionedHandoff(['edit_transaction']),
      projectRoot: mockFileContext.projectRoot,
    })

    expect(derived.programmaticToolNames).toEqual(['set_output'])
    expect(derived.toolNames).toEqual(['edit_transaction'])
  })

  it('does not let running background jobs block foreground analysis', async () => {
    const parentAgent = createMockAgent('parent', ['thinker'])
    const childAgent = createMockAgent('thinker')
    const sessionState = getInitialSessionState(mockFileContext)
    sessionState.mainAgentState.backgroundAgentJobs = Array.from(
      { length: 8 },
      (_, index) => ({
        jobId: `job-${index}`,
        agentType: 'researcher',
        status: 'running' as const,
        startedAt: index,
      }),
    )

    const { output } = await handleSpawnAgents({
      ...handleSpawnAgentsBaseParams,
      agentState: sessionState.mainAgentState,
      agentTemplate: parentAgent,
      localAgentTemplates: { thinker: childAgent },
      toolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-foreground-with-background-full',
        input: { agents: [{ agent_type: 'thinker', prompt: 'Think' }] },
      },
    })

    expect(JSON.stringify(output)).toContain('Mock agent response')
  })

  it('keeps mixed background and foreground reports in input order', async () => {
    const parentAgent = createMockAgent('parent', ['thinker'])
    const childAgent = createMockAgent('thinker')
    const sessionState = getInitialSessionState(mockFileContext)
    const toolCall: CodebuffToolCall<'spawn_agents'> = {
      toolName: 'spawn_agents',
      toolCallId: 'spawn-mixed',
      input: {
        agents: [
          { agent_type: 'thinker', prompt: 'background', background: true },
          { agent_type: 'thinker', prompt: 'foreground' },
        ],
      },
    }

    const { output } = await handleSpawnAgents({
      ...handleSpawnAgentsBaseParams,
      agentState: sessionState.mainAgentState,
      agentTemplate: parentAgent,
      localAgentTemplates: { thinker: childAgent },
      toolCall,
    })
    const reports = output[0]?.type === 'json' ? output[0].value : undefined
    expect(Array.isArray(reports)).toBe(true)
    expect((reports as any[])[0].value).toMatchObject({ background: true })
    expect(JSON.stringify((reports as any[])[1].value)).toContain(
      'Mock agent response',
    )
  })

  it('rejects inline spawning when the child agent is not spawnable', async () => {
    const parentAgent = createMockAgent('parent', ['thinker'])
    const childAgent = createMockAgent('reviewer')
    const sessionState = getInitialSessionState(mockFileContext)
    const toolCall: CodebuffToolCall<'spawn_agent_inline'> = {
      toolName: 'spawn_agent_inline',
      toolCallId: 'spawn-reviewer',
      input: { agent_type: 'reviewer', prompt: 'Review' },
    }

    await expect(
      handleSpawnAgentInline({
        ...handleSpawnAgentInlineBaseParams,
        agentState: sessionState.mainAgentState,
        agentTemplate: parentAgent,
        localAgentTemplates: { reviewer: childAgent },
        toolCall,
      }),
    ).rejects.toThrow('is not allowed to spawn child agent type reviewer')
  })

  it('lists the parent spawnable agents when a tool name is passed as agent_type', async () => {
    const parentAgent = createMockAgent('parent', ['thinker', 'reviewer'])
    const sessionState = getInitialSessionState(mockFileContext)
    const toolCall: CodebuffToolCall<'spawn_agent_inline'> = {
      toolName: 'spawn_agent_inline',
      toolCallId: 'spawn-tool-inline',
      input: { agent_type: 'read_files', prompt: 'Read a file' },
    }

    await expect(
      handleSpawnAgentInline({
        ...handleSpawnAgentInlineBaseParams,
        agentState: sessionState.mainAgentState,
        agentTemplate: parentAgent,
        localAgentTemplates: {},
        toolCall,
      }),
    ).rejects.toThrow(
      '"read_files" is a tool, not an agent. Call it directly as a tool instead of wrapping it in spawn_agents. Available agents to spawn: thinker, reviewer.',
    )
  })

  it('keeps the legacy unrestricted policy limited to trusted non-PLAN roots', async () => {
    const parent = createMockAgent('base')
    const child = createMockAgent('legacy-child')
    for (const [context, admitted] of [
      ['root', true], ['nested', false], ['plan', false], ['declared', false],
    ] as const) {
      const { mainAgentState: agentState } = getInitialSessionState(mockFileContext)
      const toolResults: Parameters<typeof executeToolCall>[0]['toolResults'] = []
      if (context === 'nested') agentState.ancestorRunIds = ['owner-root']
      await executeToolCall({
        ...handleSpawnAgentsBaseParams,
        ancestorRunIds: agentState.ancestorRunIds,
        toolName: 'spawn_agents',
        toolCallId: 'legacy-spawn',
        input: { agents: [{ agent_type: 'legacy_child', prompt: 'Read' }] },
        agentTemplate: {
          ...parent,
          programmaticToolNames: ['spawn_agents'],
          ...(context === 'plan' && { programmaticConfig: { planOnly: true } }),
          ...(context === 'declared' && { spawnableAgents: ['other-child'] }),
        },
        agentContext: {}, agentState, agentStepId: '', fullResponse: '',
        fromHandleSteps: true, localAgentTemplates: { [child.id]: child },
        fileProcessingState: getFileProcessingValues({}), prompt: undefined,
        runId: 'legacy-root', tools: {}, toolCalls: [], toolCallsToAddToMessageHistory: [],
        toolResults, toolResultsToAddToMessageHistory: [],
        onCostCalculated: async () => {}, onResponseChunk: () => {},
      })
      const content = JSON.stringify(toolResults)
      expect(content.includes('Mock agent response'), context).toBe(admitted)
      if (!admitted) expect(content, context).toContain('spawn_not_allowed')
    }
  })

  it('checks a resolved pruner identity on inline dispatch and consumes a runtime permit only', async () => {
    const parent = createMockAgent('parent', ['compactor-alias'])
    const pruner = createMockAgent('context-pruner')
    const { mainAgentState: agentState } = getInitialSessionState(mockFileContext)
    const params = {
      ...handleSpawnAgentInlineBaseParams,
      agentTemplate: parent, agentState, localAgentTemplates: { 'compactor-alias': pruner },
      toolCall: {
        toolName: 'spawn_agent_inline' as const, toolCallId: 'aliased-pruner',
        input: { agent_type: 'compactor-alias', prompt: 'A model prompt is not permission' },
      },
    }
    const refused = await handleSpawnAgentInline(params)
    expect(JSON.stringify(refused.output)).toContain('did not authorize')
    expect(runAgentStep.loopAgentSteps).not.toHaveBeenCalled()

    const takePermit = mock(() => ({ budget: { triggerBudgetTokens: 10, targetBudgetTokens: 5 } }))
    await handleSpawnAgentInline({ ...params, takeParentCompactionPermit: takePermit })
    expect(takePermit).toHaveBeenCalledTimes(1)
    expect(runAgentStep.loopAgentSteps).toHaveBeenCalledTimes(1)
  })

  it('rejects spawn batches above the sibling fan-out limit', async () => {
    const parentAgent = createMockAgent('parent', ['thinker'])
    const childAgent = createMockAgent('thinker')
    const sessionState = getInitialSessionState(mockFileContext)
    const toolCall = {
      toolName: 'spawn_agents',
      toolCallId: 'spawn-too-many',
      input: {
        agents: Array.from({ length: 13 }, (_, index) => ({
          agent_type: 'thinker',
          prompt: `task ${index}`,
        })),
      },
    } as CodebuffToolCall<'spawn_agents'>

    await expect(
      handleSpawnAgents({
        ...handleSpawnAgentsBaseParams,
        agentState: sessionState.mainAgentState,
        agentTemplate: parentAgent,
        localAgentTemplates: { thinker: childAgent },
        toolCall,
      }),
    ).rejects.toThrow('at most 12 agents')
  })
})

describe('base-agent spawn helpers', () => {
  it('exposes the canonical set of base agent ids', () => {
    // Guard against accidental additions/removals — runtime spawn-permission
    // checks and the tool-executor pre-validation block must agree.
    expect([...BASE_AGENT_IDS].sort()).toEqual([
      'base',
      'base-experimental',
      'base-free',
      'base-max',
    ])
  })

  it('isBaseAgent returns true for every entry in BASE_AGENT_IDS', () => {
    for (const id of BASE_AGENT_IDS) {
      expect(isBaseAgent(id)).toBe(true)
    }
  })

  it('isBaseAgent returns false for non-base agents and arbitrary strings', () => {
    expect(isBaseAgent('thinker')).toBe(false)
    expect(isBaseAgent('reviewer')).toBe(false)
    expect(isBaseAgent('file-picker')).toBe(false)
    expect(isBaseAgent('base-fork')).toBe(false)
    expect(isBaseAgent('Base')).toBe(false) // case-sensitive
    expect(isBaseAgent('')).toBe(false)
    expect(isBaseAgent(' base')).toBe(false) // whitespace-sensitive
  })

  it('toolNotAgentError formats the canonical tool-vs-agent message', () => {
    expect(toolNotAgentError('read_files')).toBe(
      `"read_files" is a tool, not an agent. Call it directly as a tool instead of wrapping it in spawn_agents.`,
    )
    expect(toolNotAgentError('code_search')).toContain('"code_search"')
    expect(toolNotAgentError('code_search')).toContain(
      'is a tool, not an agent',
    )
  })

  it('toolNotAgentError preserves empty and special-char inputs verbatim', () => {
    // Edge-case inputs are passed through unchanged so the error string stays
    // useful for debugging in logs and reviewer output.
    expect(toolNotAgentError('')).toBe(
      `"" is a tool, not an agent. Call it directly as a tool instead of wrapping it in spawn_agents.`,
    )
    expect(toolNotAgentError('weird name!')).toContain('"weird name!"')
  })

  it('toolNotAgentError appends available spawnable agents when provided', () => {
    expect(toolNotAgentError('read_files', ['thinker', 'reviewer'])).toBe(
      `"read_files" is a tool, not an agent. Call it directly as a tool instead of wrapping it in spawn_agents. Available agents to spawn: thinker, reviewer.`,
    )
  })

  it('toolNotAgentError keeps the prefix-only message for an empty agent list', () => {
    expect(toolNotAgentError('read_files', [])).toBe(
      `"read_files" is a tool, not an agent. Call it directly as a tool instead of wrapping it in spawn_agents.`,
    )
  })
})

describe('editor implementation brief validation', () => {
  const editorTemplate = {
    id: 'editor',
    inputSchema: {
      prompt: z.string(),
    },
  } as unknown as AgentTemplate

  it('rejects empty, incidental, and placeholder-only sections', () => {
    expect(() =>
      validateAgentInput(
        editorTemplate,
        'editor',
        [
          'Requirements:',
          'N/A',
          'Target files:',
          'N/A',
          'Constraints/non-goals:',
          'N/A',
          'Patterns:',
          'N/A',
          'Risks:',
          'N/A',
        ].join('\n'),
      ),
    ).toThrow('Missing brief fields/sections')
    expect(() =>
      validateAgentInput(
        editorTemplate,
        'editor',
        'The requirements mention target files, constraints, patterns and risks in passing.',
      ),
    ).toThrow('Missing brief fields/sections')
  })

  it('accepts non-empty multiline labeled sections', () => {
    expect(() =>
      validateAgentInput(
        editorTemplate,
        'editor',
        [
          'Requirements:',
          '- Add the behavior.',
          'Target files:',
          '- src/a.ts',
          'Constraints/non-goals:',
          '- Do not change APIs.',
          'Patterns:',
          '- Follow src/b.ts.',
          'Risks:',
          '- Preserve compatibility.',
        ].join('\n'),
      ),
    ).not.toThrow()
  })

  it('accepts non-empty Markdown heading sections without colons', () => {
    expect(() =>
      validateAgentInput(
        editorTemplate,
        'editor',
        [
          '## Requirements',
          '- Add the behavior.',
          '## Target files',
          '- src/a.ts',
          '## Constraints/non-goals',
          '- Do not change APIs.',
          '## Patterns',
          '- Follow src/b.ts.',
          '## Risks',
          '- Preserve compatibility.',
        ].join('\n'),
      ),
    ).not.toThrow()
  })

  it('reports every actually missing editor brief section', () => {
    expect(() =>
      validateAgentInput(
        editorTemplate,
        'editor',
        ['## Requirements', '- Add the requested behavior.'].join('\n'),
      ),
    ).toThrow(
      expect.objectContaining({
        message: expect.stringContaining(
          [
            '- Target files',
            '- Constraints/non-goals',
            '- Patterns',
            '- Risks',
          ].join('\n'),
        ),
      }),
    )
  })

  it('adds actionable recovery for required Basher and compatibility snapshot params', () => {
    const basherTemplate = {
      id: 'basher',
      inputSchema: { params: z.object({ command: z.string().min(1) }) },
    } as unknown as AgentTemplate
    expect(() =>
      validateAgentInput(basherTemplate, 'basher', undefined, {}),
    ).toThrow('A command mentioned only in prompt prose is never executed')

    const compatibilityTemplate = {
      id: 'compatibility-reviewer',
      inputSchema: {
        params: z.object({
          snapshot_id: z.string().regex(/^v3:[a-f0-9]{64}$/),
        }),
      },
    } as unknown as AgentTemplate
    // No snapshot_id key supplied: a single omit-and-wait directive.
    expect(() =>
      validateAgentInput(
        compatibilityTemplate,
        'compatibility-reviewer',
        'Review compatibility.',
        {},
      ),
    ).toThrow('manual spawns omit `params.snapshot_id` entirely')
    try {
      validateAgentInput(
        compatibilityTemplate,
        'compatibility-reviewer',
        'Review compatibility.',
        {},
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      expect(message).toContain('params.files')
      expect(message).toContain('wait for the gate')
      expect(message).not.toContain('set params.snapshot_id')
      expect(message).not.toContain('gate-assigned opaque v3:')
      expect(message).not.toMatch(
        /exact current snapshot fingerprint from get_change_review_bundle/i,
      )
    }

    // Supplied-but-invalid snapshot_id: a single no-self-minting directive.
    expect(() =>
      validateAgentInput(
        compatibilityTemplate,
        'compatibility-reviewer',
        'Review compatibility.',
        { snapshot_id: 'v3:' + 'a'.repeat(63) },
      ),
    ).toThrow(
      // Gate-assigned opaque v3 token — bare bundle hex is evidence-only.
      'gate-assigned opaque v3:',
    )
    try {
      validateAgentInput(
        compatibilityTemplate,
        'compatibility-reviewer',
        'Review compatibility.',
        { snapshot_id: 'v3:' + 'a'.repeat(63) },
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      expect(message).toContain('the supplied params.snapshot_id is invalid')
      expect(message).toContain('evidence-only')
      // No-self-minting: the hint never names a caller-side recompute path.
      expect(message).not.toMatch(/hashGateSnapshotDetails/i)
      expect(message).not.toMatch(/recompute|re-mint/i)
      // A manual caller that supplied an invalid token gets the
      // omit-for-manual contract, not a recipe for sourcing a replacement.
      expect(message).toContain('omit params.snapshot_id entirely')
      expect(message).toContain('wait for the runtime-owned gate')
      expect(message).not.toMatch(
        /exact current snapshot fingerprint from get_change_review_bundle/i,
      )
    }
  })

  it('accepts a manual security-reviewer spawn with both schema-required keys (omit-for-manual exception)', () => {
    // security-reviewer is the documented exception to the omit-for-manual
    // contract: its schema hard-requires changed_files + snapshot_fingerprint
    // on manual spawns too, and imposes no v3 pattern on the fingerprint, so
    // the manual pre-edit security-review path stays usable with a
    // caller-supplied stable value.
    const securityReviewerTemplate = {
      id: 'security-reviewer',
      inputSchema: {
        params: z
          .object({
            changed_files: z.array(z.string()),
            snapshot_fingerprint: z.string(),
          })
          .strict(),
      },
    } as unknown as AgentTemplate
    expect(() =>
      validateAgentInput(
        securityReviewerTemplate,
        'security-reviewer',
        'Review the auth change.',
        {
          changed_files: ['src/auth/login.ts'],
          snapshot_fingerprint: 'pre-edit-review-fingerprint',
        },
      ),
    ).not.toThrow()
  })

  it('accepts a concrete prose brief with actionable target files', () => {
    expect(() =>
      validateAgentInput(
        editorTemplate,
        'editor',
        'Implement the IP dashboard in client/src/routes/dashboard.ip.tsx and update client/src/components/dashboard/Sidebar.tsx to add navigation. Follow the existing dashboard component patterns and preserve unrelated routes.',
      ),
    ).not.toThrow()
  })

  it('enforces the editor brief for fully-qualified spawn ids', () => {
    expect(() =>
      validateAgentInput(
        editorTemplate,
        'openbuff/editor@1.0.0',
        'Please make the change.',
      ),
    ).toThrow('Missing brief fields/sections')
  })
})
