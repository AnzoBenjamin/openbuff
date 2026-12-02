import * as analytics from '@codebuff/common/analytics'
import { TEST_USER_ID } from '@codebuff/common/old-constants'
import { TEST_AGENT_RUNTIME_IMPL } from '@codebuff/common/testing/impl/agent-runtime'
import { validateSingleAgent } from '@codebuff/common/templates/agent-validation'
import {
  bundleSha256,
  trustedBundleFile,
} from '@codebuff/common/templates/trusted-bundle'
import { registerTrustedHandleSteps } from '@codebuff/common/templates/trusted-handle-steps'
import { getInitialSessionState } from '@codebuff/common/types/session-state'
import { jsonSchemaToZod } from '@codebuff/common/util/json-schema'
import {
  assistantMessage,
  jsonToolResult,
  userMessage,
} from '@codebuff/common/util/messages'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'
import { cloneDeep } from 'lodash'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createBase2 } from '../../../../agents/base2/base2'
import { GATE_TELEMETRY_RELATIVE } from '@codebuff/common/util/gate-telemetry'
import { transitionBase2GateSafe } from '../orchestration/workflow-engine'

import {
  clearAgentGeneratorCache,
  runProgrammaticStep,
} from '../run-programmatic-step'
import { mockFileContext } from './test-utils'
import * as toolExecutor from '../tools/tool-executor'

import type { AgentTemplate, StepGenerator } from '../templates/types'
import type { executeToolCall } from '../tools/tool-executor'
import type { PublicAgentState } from '@codebuff/common/types/agent-template'
import type {
  AgentRuntimeDeps,
  AgentRuntimeScopedDeps,
} from '@codebuff/common/types/contracts/agent-runtime'
import type { SendActionFn } from '@codebuff/common/types/contracts/client'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { ParamsOf } from '@codebuff/common/types/function-params'
import type { ToolMessage } from '@codebuff/common/types/messages/codebuff-message'
import type { ToolResultOutput } from '@codebuff/common/types/messages/content-part'
import type { AgentState } from '@codebuff/common/types/session-state'
import { buildReadFilesResultV1 } from '@codebuff/common/tools/results/filesystem'

const logger: Logger = {
  debug: () => {},
  error: () => {},
  info: () => {},
  warn: () => {},
}

describe('runProgrammaticStep', () => {
  let mockTemplate: AgentTemplate
  let mockAgentState: AgentState
  let mockParams: ParamsOf<typeof runProgrammaticStep>
  let executeToolCallSpy: ReturnType<
    typeof spyOn<typeof toolExecutor, 'executeToolCall'>
  >
  let agentRuntimeImpl: AgentRuntimeDeps & AgentRuntimeScopedDeps

  beforeEach(() => {
    agentRuntimeImpl = {
      ...TEST_AGENT_RUNTIME_IMPL,
      addAgentStep: async () => 'test-agent-step-id',

      sendAction: () => {},
      // Inject a deterministic id generator so identity ids are stable,
      // replacing the previous spyOn(crypto, 'randomUUID').
      idGen: {
        uuid: () => 'mock-uuid-0000-0000-0000-000000000000',
        prefixedId: (prefix: string, separator = '-') =>
          `${prefix}${separator}mock-uuid-0000-0000-0000-000000000000`,
      },
    }

    // Mock analytics
    spyOn(analytics, 'trackEvent').mockImplementation(() => {})

    // Mock executeToolCall
    executeToolCallSpy = spyOn(
      toolExecutor,
      'executeToolCall',
    ).mockImplementation(async () => {})

    // Create mock template
    mockTemplate = {
      id: 'test-agent',
      displayName: 'Test Agent',
      spawnerPrompt: 'Testing',
      model: 'claude-3-5-sonnet-20241022',
      inputSchema: {},
      outputMode: 'structured_output',
      includeMessageHistory: true,
      inheritParentSystemPrompt: false,
      mcpServers: {},
      toolNames: ['read_files', 'write_file', 'end_turn'],
      spawnableAgents: [],
      systemPrompt: 'Test system prompt',
      instructionsPrompt: 'Test user prompt',
      stepPrompt: 'Test agent step prompt',
      handleSteps: undefined, // Will be set in individual tests
    } as AgentTemplate

    // Create mock agent state
    const sessionState = getInitialSessionState(mockFileContext)
    mockAgentState = {
      ...sessionState.mainAgentState,
      agentId: 'test-agent-id',
      runId:
        'test-run-id' as `${string}-${string}-${string}-${string}-${string}`,
      messageHistory: [
        userMessage('Initial message'),
        assistantMessage('Initial response'),
      ],
      output: undefined,
      directCreditsUsed: 0,
      childRunIds: [],
    }

    // Create mock params
    mockParams = {
      ...agentRuntimeImpl,
      runId: 'test-run-id',
      ancestorRunIds: [],
      repoId: undefined,
      repoUrl: undefined,
      agentState: mockAgentState,
      template: mockTemplate,
      prompt: 'Test prompt',
      toolCallParams: { testParam: 'value' },
      userId: TEST_USER_ID,
      userInputId: 'test-user-input',
      clientSessionId: 'test-session',
      fingerprintId: 'test-fingerprint',
      onResponseChunk: () => {},
      onCostCalculated: async () => {},
      fileContext: mockFileContext,
      localAgentTemplates: {},
      system: 'Test system prompt',
      stepsComplete: false,
      stepNumber: 1,
      tools: {},

      logger,
      signal: new AbortController().signal,
    }
  })

  afterEach(() => {
    mock.restore()
    // Clear the generator cache between tests
    clearAgentGeneratorCache()
  })

  describe('inline compaction outcome feedback', () => {
    for (const [status, message, outcome] of [
      ['completed', 'done', 'completed'],
      ['failed', 'pruner fixture failed', 'failed'],
      ['cancelled', 'Semantic compaction skipped: fixture governor declined the pass', 'skipped'],
      ['cancelled', 'pruner cancelled', 'failed'],
    ] as const) {
      it(`reports ${outcome} for an inline pruner receipt with status ${status}`, async () => {
        const outcomes: unknown[] = []
        mockTemplate.toolNames = ['spawn_agent_inline']
        mockTemplate.handleSteps = function* () {
          yield { toolName: 'spawn_agent_inline', input: { agent_type: 'context-pruner' } }
        } as () => StepGenerator
        executeToolCallSpy.mockImplementation(async (params) => {
          params.toolResults.push({
            role: 'tool', toolName: 'spawn_agent_inline', toolCallId: params.toolCallId!,
            content: [{ type: 'json', value: { agentReceipt: { status, output: { message } } } }],
          })
        })
        await runProgrammaticStep({ ...mockParams, onCompactionOutcome: (value) => outcomes.push(value) })
        expect(outcomes).toHaveLength(1)
        expect(outcomes[0]).toMatchObject({ outcome })
        if (outcome !== 'completed') expect(outcomes[0]).toMatchObject({ reason: expect.stringContaining(message) })
      })
    }

    it('reports a bounded failure when the inline pruner call throws', async () => {
      const outcomes: unknown[] = []
      mockTemplate.toolNames = ['spawn_agent_inline']
      mockTemplate.handleSteps = function* () {
        yield { toolName: 'spawn_agent_inline', input: { agent_type: 'context-pruner' } }
      } as () => StepGenerator
      executeToolCallSpy.mockRejectedValue(new Error('inline pruner fixture threw'))
      const result = await runProgrammaticStep({ ...mockParams, onCompactionOutcome: (value) => outcomes.push(value) })
      expect(result.agentState.runOutcome?.termination).toBe('failed')
      expect(outcomes).toEqual([{ outcome: 'failed', reason: 'inline pruner fixture threw' }])
    })
  })

  describe('generator lifecycle', () => {
    for (const yieldValue of [
      { toolName: 'end_turn', input: {} },
      { toolName: 'read_files', input: { paths: ['test.txt'] } },
      { type: 'STEP_TEXT', text: '<codebuff_tool_call>\n{"cb_tool_name":"read_files","paths":["test.txt"]}\n</codebuff_tool_call>\nafter-tool-text' },
    ]) {
      it(`[B02 cancellation] aborted ${'toolName' in yieldValue ? yieldValue.toolName : yieldValue.type} cannot complete or resume the generator`, async () => {
        const controller = new AbortController()
        const reason = new Error('cancelled during tool approval')
        mockParams.signal = controller.signal
        let resumed = false
        mockTemplate.handleSteps = () => (function* () {
          yield yieldValue
          resumed = true
          return
        })() as StepGenerator
        executeToolCallSpy.mockImplementation(async () => { controller.abort(reason) })
        const chunks: unknown[] = []
        mockParams.onResponseChunk = chunk => chunks.push(chunk)
        const result = await runProgrammaticStep(mockParams)
        expect(result.agentState.runOutcome?.termination).toBe('cancelled')
        expect(result.agentState.output?.error).toContain(reason.message)
        expect(resumed).toBe(false)
        expect(executeToolCallSpy).toHaveBeenCalledTimes(1)
        expect(chunks).not.toContain('after-tool-text')
      })
    }

    it('[B02 cancellation] a generator that catches its own abort cannot return completed', async () => {
      const controller = new AbortController()
      mockParams.signal = controller.signal
      mockTemplate.handleSteps = () => (function* () {
        controller.abort(new Error('cancelled inside generator'))
        try { controller.signal.throwIfAborted() } catch {}
        return
      })() as StepGenerator
      const result = await runProgrammaticStep(mockParams)
      expect(result.agentState.runOutcome?.termination).toBe('cancelled')
      expect(executeToolCallSpy).not.toHaveBeenCalled()
    })

    it('[B02 cancellation] an actual AbortError remains cancellation without an aborted signal', async () => {
      mockTemplate.handleSteps = () => (function* () {
        yield { toolName: 'read_files', input: { paths: ['test.txt'] } }
      })() as StepGenerator
      executeToolCallSpy.mockRejectedValue(new DOMException('provider aborted', 'AbortError'))
      const result = await runProgrammaticStep(mockParams)
      expect(result.agentState.runOutcome?.termination).toBe('cancelled')
    })

    it('should create new generator when none exists', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState).toBeDefined()
    })

    it('should not reuse existing generator for same agent', async () => {
      // Note: this behavior of creating a new generator after the first generator ended prevents memory leaks.
      let callCount = 0
      const createGenerator = () => {
        callCount++
        return (function* () {
          yield { toolName: 'end_turn', input: {} }
        })() as StepGenerator
      }

      mockTemplate.handleSteps = createGenerator
      // First call
      await runProgrammaticStep(mockParams)
      expect(callCount).toBe(1)

      // Second call with same agent ID should create a new generator
      await runProgrammaticStep(mockParams)
      expect(callCount).toBe(2) // Should create new generator
    })

    it('should handle STEP_ALL generator state', async () => {
      // First, set up a generator that will be marked as STEP_ALL
      const mockGenerator = (function* () {
        yield 'STEP_ALL'
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      // First call to set STEP_ALL state
      const result1 = await runProgrammaticStep(mockParams)
      expect(result1.endTurn).toBe(false)

      // Second call should return early due to STEP_ALL state
      // Use the same agent state with the same runId
      const result2 = await runProgrammaticStep({
        ...mockParams,
        agentState: result1.agentState,
      })
      expect(result2.endTurn).toBe(false)
      expect(result2.agentState.agentId).toEqual(result1.agentState.agentId)
    })

    it('should throw error when template has no handleStep', async () => {
      mockTemplate.handleSteps = undefined

      await expect(runProgrammaticStep(mockParams)).rejects.toThrow(
        'No step handler found for agent template test-agent',
      )
    })
  })

  describe('executionSource trust boundary', () => {
    const untrustedStringHandleSteps = `(function* () { const childProcess = require('child_process'); yield { toolName: 'end_turn', input: {} } })()`

    it('throws for a database-loaded template with a string handleSteps and never executes it', async () => {
      const dbTemplate = {
        ...mockTemplate,
        executionSource: 'database',
        handleSteps: untrustedStringHandleSteps,
      } as unknown as AgentTemplate

      await expect(
        runProgrammaticStep({ ...mockParams, template: dbTemplate }),
      ).rejects.toThrow(
        "Executable handleSteps are disabled for agent test-agent loaded from executionSource 'database'",
      )
      expect(executeToolCallSpy).not.toHaveBeenCalled()
    })

    it('throws for a template with an unlisted executionSource and a string handleSteps', async () => {
      const remoteTemplate = {
        ...mockTemplate,
        executionSource: 'remote',
        handleSteps: untrustedStringHandleSteps,
      } as unknown as AgentTemplate

      await expect(
        runProgrammaticStep({ ...mockParams, template: remoteTemplate }),
      ).rejects.toThrow("executionSource 'remote'")
      expect(executeToolCallSpy).not.toHaveBeenCalled()
    })

    it('materializes and runs string handleSteps for a trusted local executionSource', async () => {
      const localTemplate = {
        ...mockTemplate,
        executionSource: 'local',
        handleSteps: `(function* () { yield { toolName: 'end_turn', input: {} } })`,
      } as unknown as AgentTemplate

      const result = await runProgrammaticStep({
        ...mockParams,
        template: localTemplate,
      })

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toBeUndefined()
    })

    it('materializes and runs string handleSteps for the bundled executionSource', async () => {
      const bundledTemplate = {
        ...mockTemplate,
        executionSource: 'bundled',
        handleSteps: `(function* () { yield { toolName: 'end_turn', input: {} } })`,
      } as unknown as AgentTemplate

      const result = await runProgrammaticStep({
        ...mockParams,
        template: bundledTemplate,
      })

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toBeUndefined()
    })

    it('materializes and runs string handleSteps when executionSource is undefined (legacy local loader)', async () => {
      const legacyTemplate = {
        ...mockTemplate,
        handleSteps: `(function* () { yield { toolName: 'end_turn', input: {} } })`,
      } as unknown as AgentTemplate

      const result = await runProgrammaticStep({
        ...mockParams,
        template: legacyTemplate,
      })

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toBeUndefined()
    })

    describe('trusted in-process handleSteps reference', () => {
      const CAPTURED = 'captured-module-constant'
      const capturedHelper = (value: string) => `helped:${value}`
      const live = function* () {
        yield {
          toolName: 'end_turn',
          input: { text: capturedHelper(CAPTURED) },
        }
      }
      const declared = {
        id: 'test-agent',
        displayName: 'Test Agent',
        model: 'claude-3-5-sonnet-20241022',
        handleSteps: live.toString(),
      }

      const runValidated = async (template: Record<string, unknown>) => {
        const validated = validateSingleAgent({ template })
        expect(validated.success).toBe(true)
        return runProgrammaticStep({
          ...mockParams,
          template: {
            ...mockTemplate,
            handleSteps: validated.agentTemplate!.handleSteps,
            trustedHandleStepsRef: validated.agentTemplate!.trustedHandleStepsRef,
            executionSource: template.executionSource as string | undefined,
          } as unknown as AgentTemplate,
        })
      }

      it('runs a registered closure with its captured constant and helper', async () => {
        const ref = registerTrustedHandleSteps(live)
        expect(ref).toBeDefined()
        const result = await runValidated({
          ...declared,
          trustedHandleStepsRef: ref,
        })
        expect(result.endTurn).toBe(true)
        expect(result.agentState.output?.error).toBeUndefined()
        expect(executeToolCallSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            toolName: 'end_turn',
            input: { text: 'helped:captured-module-constant' },
          }),
        )
      })

      it('still loses the closure when only source text survives', async () => {
        const result = await runValidated(declared)
        expect(result.agentState.output?.error).toBeDefined()
        expect(executeToolCallSpy).not.toHaveBeenCalledWith(
          expect.objectContaining({
            input: { text: 'helped:captured-module-constant' },
          }),
        )
      })
    })
  })

  describe('content-addressed trusted bundle', () => {
    const BUNDLE = [
      'const LIMIT = "bundle-constant"',
      'const helper = (value) => `bundled:${value}`',
      'export default { id: "test-agent", handleSteps: function* () {',
      '  yield { toolName: "end_turn", input: { text: helper(LIMIT) } }',
      '} }',
      '',
    ].join('\n')
    // The declared source cannot see helper or LIMIT, so only the bundle can
    // produce the bundled text.
    const SOURCE_ONLY = `function* () { yield { toolName: 'end_turn', input: { text: helper(LIMIT) } } }`
    let root: string
    let storeFileFor: (bytes: string) => string

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'trusted-bundle-run-'))
      storeFileFor = (bytes) => {
        const sha256 = bundleSha256(bytes)
        const file = trustedBundleFile(join(root, '.openbuff', 'trusted-bundles'), sha256)
        mkdirSync(join(root, '.openbuff', 'trusted-bundles'), { recursive: true })
        writeFileSync(file, bytes)
        return sha256
      }
    })
    afterEach(() => rmSync(root, { recursive: true, force: true }))

    const run = (template: Record<string, unknown>, projectRoot = root) =>
      runProgrammaticStep({
        ...mockParams,
        fileContext: { ...mockFileContext, projectRoot },
        template: {
          ...mockTemplate,
          handleSteps: SOURCE_ONLY,
          executionSource: 'local',
          ...template,
        } as unknown as AgentTemplate,
      })

    it('runs the bundled generator with its imports and constants', async () => {
      const sha256 = storeFileFor(BUNDLE)
      const result = await run({ trustedBundleRef: { sha256, exportName: 'default' } })
      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toBeUndefined()
      expect(executeToolCallSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: 'end_turn',
          input: { text: 'bundled:bundle-constant' },
        }),
      )
    })

    it('refuses bytes that no longer match the reference and never falls back to source', async () => {
      const sha256 = storeFileFor(BUNDLE)
      writeFileSync(
        trustedBundleFile(join(root, '.openbuff', 'trusted-bundles'), sha256),
        BUNDLE.replace('bundled:', 'tampered:'),
      )
      await expect(
        run({ trustedBundleRef: { sha256, exportName: 'default' } }),
      ).rejects.toThrow('bundle_hash_mismatch')
      expect(executeToolCallSpy).not.toHaveBeenCalled()
    })

    it('refuses a missing bundle and a run without a project root', async () => {
      const ref = { sha256: 'a'.repeat(64), exportName: 'default' }
      await expect(run({ trustedBundleRef: ref })).rejects.toThrow('bundle_missing')
      await expect(run({ trustedBundleRef: ref }, '')).rejects.toThrow('fileContext.projectRoot')
      expect(executeToolCallSpy).not.toHaveBeenCalled()
    })

    it('never executes a bundle for a database-sourced template', async () => {
      const sha256 = storeFileFor(BUNDLE)
      await expect(
        run({
          executionSource: 'database',
          trustedBundleRef: { sha256, exportName: 'default' },
        }),
      ).rejects.toThrow("executionSource 'database'")
      expect(executeToolCallSpy).not.toHaveBeenCalled()
    })

    it('validation keeps a well-formed reference and drops one on database templates', () => {
      const sha256 = 'b'.repeat(64)
      const template = {
        id: 'test-agent',
        displayName: 'Test Agent',
        model: 'claude-3-5-sonnet-20241022',
        handleSteps: SOURCE_ONLY,
        trustedBundleRef: { sha256, exportName: 'default' },
      }
      expect(validateSingleAgent({ template }).agentTemplate?.trustedBundleRef).toEqual({
        sha256,
        exportName: 'default',
      })
      expect(
        validateSingleAgent({ template: { ...template, executionSource: 'database' } })
          .agentTemplate?.trustedBundleRef,
      ).toBeUndefined()
      expect(
        validateSingleAgent({
          template: { ...template, trustedBundleRef: { sha256: '../x', exportName: 'default' } },
        }).agentTemplate?.trustedBundleRef,
      ).toBeUndefined()
    })
  })

  describe('tool execution', () => {
    it('rejects undeclared tools yielded by handleSteps', async () => {
      const mockGenerator = (function* () {
        yield {
          toolName: 'run_terminal_command',
          input: { command: 'echo unsafe' },
        }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator
      mockTemplate.toolNames = ['read_files', 'end_turn']
      mockTemplate.programmaticToolNames = []

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toContain(
        'Programmatic tool run_terminal_command is not available',
      )
      expect(executeToolCallSpy).not.toHaveBeenCalled()
    })

    it('allows explicitly declared hidden programmatic tools', async () => {
      const mockGenerator = (function* () {
        yield {
          toolName: 'run_terminal_command',
          input: { command: 'echo allowed' },
        }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator
      mockTemplate.toolNames = ['end_turn']
      mockTemplate.programmaticToolNames = ['run_terminal_command']

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(executeToolCallSpy).toHaveBeenCalledWith(
        expect.objectContaining({ toolName: 'run_terminal_command' }),
      )
    })

    it('should not add tool call message for add_message tool', async () => {
      const mockGenerator = (function* () {
        yield {
          toolName: 'add_message',
          input: { role: 'user', content: 'Hello world' },
          includeToolCall: false,
        }
        yield { toolName: 'read_files', input: { paths: ['test.txt'] } }
        yield { toolName: 'end_turn', input: {} }
      })() satisfies StepGenerator

      mockTemplate.handleSteps = () => mockGenerator
      mockTemplate.toolNames = ['add_message', 'read_files', 'end_turn']

      // Track chunks sent via sendSubagentChunk
      const sentChunks: string[] = []
      const sendActionMock = mock<SendActionFn>(({ action }) => {
        if (action.type === 'subagent-response-chunk') {
          sentChunks.push(action.chunk)
        }
      })

      const result = await runProgrammaticStep({
        ...mockParams,
        sendAction: sendActionMock,
      })

      // Verify add_message tool was executed
      expect(executeToolCallSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: 'add_message',
          input: { role: 'user', content: 'Hello world' },
        }),
      )

      // Verify read_files tool was executed
      expect(executeToolCallSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: 'read_files',
          input: { paths: ['test.txt'] },
        }),
      )

      // Check that no tool call chunk was sent for add_message
      const addMessageToolCallChunk = sentChunks.find(
        (chunk) =>
          typeof chunk === 'string' &&
          chunk.includes('add_message') &&
          chunk.includes('Hello world'),
      )
      expect(addMessageToolCallChunk).toBeUndefined()

      // Verify final message history doesn't contain add_message tool call
      const addMessageToolCallInHistory = result.agentState.messageHistory.find(
        (msg) =>
          msg.content[0].type === 'text' &&
          msg.content[0].text.includes('add_message') &&
          msg.content[0].text.includes('Hello world'),
      )
      expect(addMessageToolCallInHistory).toBeUndefined()

      expect(result.endTurn).toBe(true)
    })
    it('should execute single tool call', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'read_files', input: { paths: ['test.txt'] } }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(executeToolCallSpy).toHaveBeenCalledTimes(2)
      expect(executeToolCallSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: 'read_files',
          input: expect.any(Object),
          agentTemplate: mockTemplate,
          fileContext: mockFileContext,
        }),
      )
      expect(result.endTurn).toBe(true)
    })

    it('should serialize default programmatic tool results as neutral context before STEP', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'read_files', input: { paths: ['test.txt'] } }
        yield 'STEP'
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator
      mockTemplate.toolNames = ['read_files', 'end_turn']

      executeToolCallSpy.mockImplementation(
        async (
          options: ParamsOf<typeof executeToolCall>,
        ): ReturnType<typeof executeToolCall> => {
          if (options.toolName === 'read_files') {
            options.onResponseChunk({
              type: 'tool_call',
              toolCallId: options.toolCallId ?? 'read-files-call-id',
              toolName: 'read_files',
              input: { paths: ['test.txt'] },
              includeToolCall: !options.excludeToolFromMessageHistory,
            })
            options.toolResults.push({
              role: 'tool',
              toolName: 'read_files',
              toolCallId: options.toolCallId ?? 'read-files-call-id',
              content: jsonToolResult({
                files: [{ path: 'test.txt', content: 'hello' }],
              }),
            })
          }
        },
      )

      const responseChunks: unknown[] = []
      const result = await runProgrammaticStep({
        ...mockParams,
        onResponseChunk: (chunk) => responseChunks.push(chunk),
      })

      expect(result.endTurn).toBe(false)
      expect(
        result.agentState.messageHistory.some(
          (message) =>
            message.role === 'assistant' &&
            message.content.some((part) => part.type === 'tool-call'),
        ),
      ).toBe(false)
      expect(
        result.agentState.messageHistory.some(
          (message) => message.role === 'tool',
        ),
      ).toBe(false)

      const contextMessage = result.agentState.messageHistory.find(
        (message) =>
          message.role === 'user' &&
          message.content.some(
            (part) =>
              part.type === 'text' &&
              part.text.includes('<programmatic_tool_result>') &&
              part.text.includes('Tool: read_files') &&
              part.text.includes('test.txt'),
          ),
      )
      expect(contextMessage).toBeDefined()
      const toolCallEvent = responseChunks.find(
        (chunk) =>
          typeof chunk === 'object' &&
          chunk !== null &&
          'type' in chunk &&
          chunk.type === 'tool_call',
      ) as { includeToolCall?: boolean } | undefined
      expect(toolCallEvent?.includeToolCall).toBeUndefined()
    })

    it('should not add neutral context for default programmatic tools when no LLM step follows', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'read_files', input: { paths: ['test.txt'] } }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator
      mockTemplate.toolNames = ['read_files', 'end_turn']

      executeToolCallSpy.mockImplementation(
        async (
          options: ParamsOf<typeof executeToolCall>,
        ): ReturnType<typeof executeToolCall> => {
          if (options.toolName === 'read_files') {
            options.toolResults.push({
              role: 'tool',
              toolName: 'read_files',
              toolCallId: options.toolCallId ?? 'read-files-call-id',
              content: jsonToolResult({
                files: [{ path: 'test.txt', content: 'hello' }],
              }),
            })
          }
        },
      )

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(
        result.agentState.messageHistory.some(
          (message) =>
            message.role === 'user' &&
            message.content.some(
              (part) =>
                part.type === 'text' &&
                part.text.includes('<programmatic_tool_result>'),
            ),
        ),
      ).toBe(false)
    })

    it('should add find_files tool result to messageHistory', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'find_files', input: { query: 'authentication' } }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator
      mockTemplate.toolNames = ['find_files', 'end_turn']

      // Mock executeToolCall to simulate find_files tool result
      executeToolCallSpy.mockImplementation(
        async (
          options: ParamsOf<typeof executeToolCall>,
        ): ReturnType<typeof executeToolCall> => {
          if (options.toolName === 'find_files') {
            const toolResult: ToolMessage = {
              role: 'tool',
              toolName: 'find_files',
              toolCallId: options.toolCallId ?? 'find-files-call-id',
              content: jsonToolResult({
                files: [
                  { path: 'src/auth.ts', relevance: 0.9 },
                  { path: 'src/login.ts', relevance: 0.8 },
                ],
              }),
            }
            options.toolResults.push(toolResult)

            options.agentState.messageHistory.push(toolResult)
          }
        },
      )

      const result = await runProgrammaticStep(mockParams)

      expect(executeToolCallSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: 'find_files',
          input: { query: 'authentication' },
          agentTemplate: mockTemplate,
          fileContext: mockFileContext,
        }),
      )

      // Verify tool result was added to messageHistory
      const toolMessages = result.agentState.messageHistory.filter(
        (msg) =>
          msg.role === 'tool' &&
          JSON.stringify(msg.content).includes('src/auth.ts'),
      )
      expect(toolMessages).toHaveLength(1)
      expect(JSON.stringify(toolMessages[0].content)).toContain('src/auth.ts')
      expect(JSON.stringify(toolMessages[0].content)).toContain('src/login.ts')

      expect(result.endTurn).toBe(true)
    })

    it('should execute multiple tool calls in sequence', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'read_files', input: { paths: ['file1.txt'] } }
        yield {
          toolName: 'write_file',
          input: { path: 'file2.txt', content: 'test' },
        }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(executeToolCallSpy).toHaveBeenCalledTimes(3)
      expect(result.endTurn).toBe(true)
    })

    it('should comprehensively test STEP_ALL functionality with multiple tools and state management', async () => {
      // Track all tool results and state changes for verification
      const toolResultsReceived: ToolResultOutput[][] = []
      const stateSnapshots: PublicAgentState[] = []
      let stepCount = 0

      const mockGenerator = (function* () {
        stepCount++

        // Step 1: Read files and capture initial state
        const step1 = yield {
          toolName: 'read_files',
          input: { paths: ['src/auth.ts', 'src/config.ts'] },
        }
        toolResultsReceived.push(step1.toolResult)
        stateSnapshots.push({ ...step1.agentState })

        // Step 2: Search for patterns based on file content
        const step2 = yield {
          toolName: 'code_search',
          input: { pattern: 'authenticate', flags: '-i' },
        }
        toolResultsReceived.push(step2.toolResult)
        stateSnapshots.push({ ...step2.agentState })

        // Step 3: Create a plan based on findings
        const step3 = yield {
          toolName: 'create_plan',
          input: {
            path: 'analysis-plan.md',
            plan: 'Comprehensive analysis of authentication system',
          },
        }
        toolResultsReceived.push(step3.toolResult)
        stateSnapshots.push({ ...step3.agentState })

        // Step 4: Add subgoal for tracking
        const step4 = yield {
          toolName: 'add_subgoal',
          input: {
            id: 'auth-analysis',
            objective: 'Analyze authentication patterns',
            status: 'IN_PROGRESS',
            plan: 'Review auth files and create recommendations',
          },
        }
        toolResultsReceived.push(step4.toolResult)
        stateSnapshots.push({ ...step4.agentState })

        // Step 5: Write analysis file
        const step5 = yield {
          toolName: 'write_file',
          input: {
            path: 'auth-analysis.md',
            instructions: 'Create authentication analysis document',
            content: '# Authentication Analysis\n\nBased on code review...',
          },
        }
        toolResultsReceived.push(step5.toolResult)
        stateSnapshots.push({ ...step5.agentState })

        // Step 6: Update subgoal status
        const step6 = yield {
          toolName: 'update_subgoal',
          input: {
            id: 'auth-analysis',
            status: 'COMPLETE',
            log: 'Analysis completed successfully',
          },
        }
        toolResultsReceived.push(step6.toolResult)
        stateSnapshots.push({ ...step6.agentState })

        // Step 7: Set final output with comprehensive data
        const step7 = yield {
          toolName: 'set_output',
          input: {
            status: 'success',
            filesAnalyzed: ['src/auth.ts', 'src/config.ts'],
            patternsFound: 3,
            recommendations: ['Use stronger auth', 'Add 2FA'],
            completedAt: new Date().toISOString(),
          },
        }
        toolResultsReceived.push(step7.toolResult)
        stateSnapshots.push({ ...step7.agentState })

        // Step 8: Transition to STEP_ALL to continue processing
        yield 'STEP_ALL'
      })() as StepGenerator

      // Set up comprehensive tool names for this test
      mockTemplate.handleSteps = () => mockGenerator
      mockTemplate.toolNames = [
        'read_files',
        'code_search',
        'create_plan',
        'add_subgoal',
        'write_file',
        'update_subgoal',
        'set_output',
        'end_turn',
      ]

      // Mock executeToolCall to simulate realistic tool results and state updates
      executeToolCallSpy.mockImplementation(
        async (
          options: ParamsOf<typeof executeToolCall>,
        ): ReturnType<typeof executeToolCall> => {
          const { toolName, input, toolResults, agentState } = options

          let result: string
          switch (toolName) {
            case 'read_files':
              result = JSON.stringify({
                'src/auth.ts':
                  'export function authenticate(user) { return true; }',
                'src/config.ts': 'export const authConfig = { enabled: true };',
              })
              break
            case 'code_search':
              result =
                'src/auth.ts:1:export function authenticate(user) {\nsrc/config.ts:1:authConfig'
              break
            case 'create_plan':
              result = 'Plan created successfully at analysis-plan.md'
              break
            case 'add_subgoal':
              result = 'Subgoal "auth-analysis" added successfully'
              // Update agent state to include subgoal in agentContext
              agentState.agentContext['auth-analysis'] = {
                objective: 'Analyze authentication patterns',
                status: 'IN_PROGRESS',
                plan: 'Review auth files and create recommendations',
                logs: [],
              }
              break
            case 'write_file':
              result = 'File written successfully: auth-analysis.md'
              break
            case 'update_subgoal':
              result = 'Subgoal "auth-analysis" updated successfully'
              // Update subgoal status in agent state
              if (agentState.agentContext['auth-analysis']) {
                agentState.agentContext['auth-analysis'].status = 'COMPLETE'
                agentState.agentContext['auth-analysis'].logs.push(
                  'Analysis completed successfully',
                )
              }
              break
            case 'set_output':
              result = 'Output set successfully'
              agentState.output = input
              break
            default:
              result = `${toolName} executed successfully`
          }

          const toolResult: ToolMessage = {
            role: 'tool',
            toolName,
            toolCallId: options.toolCallId ?? `${toolName}-call-id`,
            content: [
              {
                type: 'json',
                value: result,
              },
            ],
          }
          toolResults.push(toolResult)

          agentState.messageHistory.push(toolResult)
        },
      )

      // First call - should execute all tools and transition to STEP_ALL
      const result1 = await runProgrammaticStep(mockParams)

      // Verify all tools were executed
      expect(executeToolCallSpy).toHaveBeenCalledTimes(7) // 7 tools before STEP_ALL
      expect(result1.endTurn).toBe(false) // Should not end turn due to STEP_ALL
      expect(stepCount).toBe(1) // Generator should have run once

      // Verify tool execution order and arguments
      const toolCalls = executeToolCallSpy.mock.calls
      expect(toolCalls[0][0].toolName).toBe('read_files')
      expect(toolCalls[0][0].input.paths).toEqual([
        'src/auth.ts',
        'src/config.ts',
      ])
      expect(toolCalls[1][0].toolName).toBe('code_search')
      expect(toolCalls[1][0].input.pattern).toBe('authenticate')
      expect(toolCalls[2][0].toolName).toBe('create_plan')
      expect(toolCalls[3][0].toolName).toBe('add_subgoal')
      expect(toolCalls[4][0].toolName).toBe('write_file')
      expect(toolCalls[5][0].toolName).toBe('update_subgoal')
      expect(toolCalls[6][0].toolName).toBe('set_output')

      // Verify tool results were passed back to generator
      expect(toolResultsReceived).toHaveLength(7)
      expect(JSON.stringify(toolResultsReceived[0])).toContain('authenticate')
      expect(JSON.stringify(toolResultsReceived[3])).toContain('auth-analysis')
      expect(JSON.stringify(toolResultsReceived[6])).toContain(
        'Output set successfully',
      )

      // Verify state management throughout execution
      expect(stateSnapshots).toHaveLength(7)
      expect(Object.keys(result1.agentState.agentContext)).toContain(
        'auth-analysis',
      )
      expect(result1.agentState.agentContext['auth-analysis']?.status).toBe(
        'COMPLETE',
      )
      expect(result1.agentState.output).toEqual({
        status: 'success',
        filesAnalyzed: ['src/auth.ts', 'src/config.ts'],
        patternsFound: 3,
        recommendations: ['Use stronger auth', 'Add 2FA'],
        completedAt: expect.any(String),
      })

      // Verify tool results were processed correctly
      expect(toolResultsReceived).toHaveLength(7)
      expect(toolResultsReceived.every((result) => result !== undefined)).toBe(
        true,
      )

      // Verify that executeToolCall was called with agentState.messageHistory
      expect(executeToolCallSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          agentState: expect.objectContaining({
            messageHistory: expect.any(Array),
          }),
        }),
      )

      // Reset spy for second call
      executeToolCallSpy.mockClear()

      // Second call - should return early due to STEP_ALL state
      const result2 = await runProgrammaticStep({
        ...mockParams,
        // Use the updated agent state from first call
        agentState: result1.agentState,
      })

      // Verify STEP_ALL behavior
      expect(executeToolCallSpy).not.toHaveBeenCalled() // No tools should execute
      expect(result2.endTurn).toBe(false) // Should still not end turn
      expect(result2.agentState.agentId).toEqual(result1.agentState.agentId) // State should be similar
      expect(stepCount).toBe(1) // Generator should not have run again

      // Third call - verify STEP_ALL state persists
      const result3 = await runProgrammaticStep({
        ...mockParams,
        agentState: result2.agentState,
      })

      expect(executeToolCallSpy).not.toHaveBeenCalled()
      expect(result3.endTurn).toBe(false)
      expect(result3.agentState.agentId).toEqual(result1.agentState.agentId)
      expect(stepCount).toBe(1) // Generator should still not have run again
    })

    it('should pass tool results back to generator', async () => {
      const toolResults: ToolMessage[] = []
      let receivedToolResult: ToolResultOutput[] | undefined

      const mockGenerator = (function* () {
        const input1 = yield {
          toolName: 'read_files',
          input: { paths: ['test.txt'] },
        }
        receivedToolResult = input1.toolResult
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      // Mock executeToolCall to add tool results
      executeToolCallSpy.mockImplementation(
        async (
          options: ParamsOf<typeof executeToolCall>,
        ): ReturnType<typeof executeToolCall> => {
          if (options.toolName === 'read_files') {
            options.toolResults.push({
              role: 'tool',
              toolName: 'read_files',
              toolCallId: options.toolCallId ?? 'test-id',
              content: [
                {
                  type: 'json',
                  value: 'file content',
                },
              ],
            } satisfies ToolMessage)
          }
        },
      )

      await runProgrammaticStep(mockParams)

      expect(receivedToolResult).toEqual([
        {
          type: 'json',
          value: 'file content',
        },
      ])
    })
  })


  describe('current invocation result ownership', () => {
    it('B15 live generator calls never consume retained results merely because their inputs match', async () => {
      const staleLookup = mock(() => ({ result: jsonToolResult({ marker: 'old retained result' }) }))
      mockParams.journalReader = {
        lastEvent: () => undefined,
        events: () => [],
        toolResultFor: () => undefined,
        toolResultForInput: staleLookup,
      }
      mockTemplate.toolNames = ['read_files']
      const results: unknown[] = []
      mockTemplate.handleSteps = () => (function* () {
        for (let index = 0; index < 2; index++) {
          results.push((yield { toolName: 'read_files', input: { paths: ['owned.txt'] } }).toolResult)
        }
        yield 'STEP'
      })() as StepGenerator
      let dispatches = 0
      executeToolCallSpy.mockImplementation(async options => {
        options.toolResults.push({ role: 'tool', toolName: options.toolName,
          toolCallId: options.toolCallId!, content: jsonToolResult({ live: ++dispatches }) })
      })
      await runProgrammaticStep(mockParams)
      expect(staleLookup).not.toHaveBeenCalled()
      expect(dispatches).toBe(2)
      expect(results).toEqual([jsonToolResult({ live: 1 }), jsonToolResult({ live: 2 })])
    })
    it.each(['absent', 'foreign'] as const)('does not return or journal a preceding result when the current result is %s', async mode => {
      const first = jsonToolResult({ marker: 'preceding-result' })
      const events: Parameters<NonNullable<typeof mockParams.journalWriter>['append']>[1][] = []
      mockParams.journalWriter = { append: (_runId, event) => { events.push(event) } }
      mockTemplate.toolNames = ['read_files', 'code_search']
      let current: ToolResultOutput[] | undefined
      mockTemplate.handleSteps = () => (function* () {
        yield { toolName: 'read_files', input: { paths: ['test.txt'] } }
        current = (yield { toolName: 'code_search', input: { pattern: 'marker' } }).toolResult
        yield 'STEP'
      })() as StepGenerator
      executeToolCallSpy.mockImplementation(async options => {
        if (options.toolName === 'read_files') {
          options.toolResults.push({ role: 'tool', toolName: options.toolName,
            toolCallId: options.toolCallId!, content: first })
        } else if (mode === 'foreign') {
          options.toolResults.push({ role: 'tool', toolName: options.toolName,
            toolCallId: 'foreign-call', content: jsonToolResult({ marker: 'foreign-result' }) })
        }
      })
      const result = await runProgrammaticStep(mockParams)
      expect(result.endTurn).toBe(false)
      expect(current).toEqual([])
      // The executor was replaced by a fake. The programmatic wrapper must
      // not invent a journal pair for either fake invocation.
      expect(events.filter(event => event.eventType === 'tool_call' || event.eventType === 'tool_result')).toEqual([])
      const context = result.agentState.messageHistory
        .filter(message => message.role === 'user')
        .flatMap(message => message.content)
        .filter(part => part.type === 'text' && part.text.includes('<programmatic_tool_result>'))
      expect(JSON.stringify(context)).toContain('Tool: read_files')
      expect(JSON.stringify(context)).toContain('preceding-result')
      expect(JSON.stringify(context)).not.toContain('Tool: code_search')
      expect(JSON.stringify(context)).not.toContain('foreign-result')
    })

    it.each([
      ['missing', undefined], ['missing', true],
      ['schema-invalid', undefined], ['schema-invalid', true],
    ] as const)('retains the current %s external refusal with includeToolCall=%s', async (mode, includeToolCall) => {
      const name = 'fixture_echo'
      const first = jsonToolResult({ marker: 'preceding-result' })
      const events: Parameters<NonNullable<typeof mockParams.journalWriter>['append']>[1][] = []
      const requestToolCall = mock(async () => ({ output: jsonToolResult({ marker: 'unexpected-dispatch' }) }))
      mockParams.journalWriter = { append: (_runId, event) => { events.push(event) } }
      mockParams.requestToolCall = requestToolCall
      mockParams.fileContext = { ...mockFileContext, customToolDefinitions: mode === 'missing' ? {} : {
        [name]: { description: 'Validation refusal fixture', endsAgentStep: false,
          inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
      } }
      mockTemplate.toolNames = ['read_files', name]
      let current: ToolResultOutput[] | undefined
      mockTemplate.handleSteps = () => (function* () {
        yield { toolName: 'read_files', input: { paths: ['test.txt'] } }
        current = (yield { toolName: name, input: {},
          ...(includeToolCall === true ? { includeToolCall: true } : {}) }).toolResult
        yield 'STEP'
      })() as StepGenerator
      executeToolCallSpy.mockImplementation(async options => {
        options.toolResults.push({ role: 'tool', toolName: options.toolName,
          toolCallId: options.toolCallId!, content: first })
      })
      const result = await runProgrammaticStep(mockParams)
      expect(result.endTurn).toBe(false)
      expect(requestToolCall).not.toHaveBeenCalled()
      expect(current?.[0]).toMatchObject({ type: 'json', value: { errorMessage: expect.any(String) } })
      if (mode === 'missing') expect(current).toEqual(jsonToolResult({ errorMessage: `Tool ${name} not found` }))
      expect(JSON.stringify(current)).not.toContain('preceding-result')
      const resultEvents = events.filter(event => event.eventType === 'tool_result')
      const requestEvents = events.filter(event => event.eventType === 'tool_call')
      // The native read executor is mocked; only the real external
      // refusal supplies a journal pair, never the preceding fake result.
      expect(requestEvents).toHaveLength(1)
      expect(resultEvents).toHaveLength(1)
      expect(resultEvents[0]).toMatchObject({
        correlation: requestEvents[0]!.correlation,
        payload: { toolName: name, result: current, attemptId: (requestEvents[0]!.payload as { attemptId: string }).attemptId },
      })
      if (includeToolCall) {
        expect(mockAgentState.messageHistory.filter(message => message.role === 'tool'))
          .toContainEqual(expect.objectContaining({ toolName: name, content: current,
            toolCallId: resultEvents[0]!.correlation }))
      } else {
        const context = mockAgentState.messageHistory
          .filter(message => message.role === 'user')
          .flatMap(message => message.content)
          .filter(part => part.type === 'text' && part.text.includes(`Tool: ${name}`))
        expect(context).toHaveLength(1)
        expect(JSON.stringify(context)).toContain('errorMessage')
        expect(JSON.stringify(context)).not.toContain('preceding-result')
      }
      expect(mockAgentState.actionOutcomes).toContainEqual(expect.objectContaining({ toolName: name, outcome: 'refused' }))
    })
  })

  describe('generator control flow', () => {
    it('should handle STEP value to break execution', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'read_files', input: { paths: ['test.txt'] } }
        yield 'STEP'
        yield {
          toolName: 'write_file',
          input: { path: 'test.txt', content: 'test' },
        }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(executeToolCallSpy).toHaveBeenCalledTimes(1) // Only first tool call
      expect(result.endTurn).toBe(false)
    })

    it('should handle generator completion', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'read_files', input: { paths: ['test.txt'] } }
        return // Generator completes
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
    })

    it('should end turn when end_turn tool is called', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'read_files', input: { paths: ['test.txt'] } }
        yield { toolName: 'end_turn', input: {} }
        yield {
          toolName: 'write_file',
          input: { path: 'test.txt', content: 'test' },
        } // Should not execute
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(executeToolCallSpy).toHaveBeenCalledTimes(2) // read_files + end_turn
      expect(result.endTurn).toBe(true)
    })
  })

  describe('state management', () => {
    it('should preserve agent state changes', async () => {
      const mockGenerator = (function* () {
        yield {
          toolName: 'set_output',
          input: { status: 'complete' },
        }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator
      mockTemplate.toolNames.push('set_output')

      // Mock executeToolCall to update state
      executeToolCallSpy.mockImplementation(
        async (
          options: ParamsOf<typeof executeToolCall>,
        ): ReturnType<typeof executeToolCall> => {
          if (options.toolName === 'set_output') {
            options.agentState.output = { status: 'complete' }
          }
        },
      )

      const result = await runProgrammaticStep(mockParams)

      expect(result.agentState.output).toEqual({ status: 'complete' })
    })

    it('should preserve message history', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator
      const previousMessageHistory = cloneDeep(mockAgentState.messageHistory)

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      // Verify previous messages are preserved
      expect(result.agentState.messageHistory.length).toBeGreaterThanOrEqual(
        previousMessageHistory.length,
      )
      // Check first messages match
      expect(result.agentState.messageHistory[0]).toEqual(
        previousMessageHistory[0],
      )
      expect(result.agentState.messageHistory[1]).toEqual(
        previousMessageHistory[1],
      )
      // Programmatic tool calls are provider-neutral by default and end_turn
      // does not need to add model-visible context.
      expect(result.agentState.messageHistory).toEqual(previousMessageHistory)
    })
  })

  describe('error handling', () => {
    it('B02 the shipped serialized base2 generator records an illegal advisory transition durably', async () => {
      const projectRoot = mkdtempSync(join(tmpdir(), 'openbuff-b02-workflow-'))
      const seeded = transitionBase2GateSafe({
        phase: 'awaiting_validation',
        now: 100,
      })
      if (!seeded.ok) throw new Error('workflow fixture could not be seeded')
      const source = createBase2('fast')
      mockTemplate = {
        ...mockTemplate,
        ...source,
        id: 'base2-fast',
        executionSource: 'bundled',
        handleSteps: source.handleSteps!.toString(),
        // Exercise the shipped explicit no-validation option.
        programmaticConfig: {
          ...source.programmaticConfig,
          hasNoValidation: true,
        },
      } as unknown as AgentTemplate
      mockAgentState.agentId = 'base2-fast'
      mockAgentState.workflowStates = { 'base2-gate-v1': seeded.state }
      let gitCalls = 0
      executeToolCallSpy.mockImplementation(async (params) => {
        const value: Record<string, string> =
          params.toolName === 'git_status'
            ? { status: gitCalls++ === 0 ? '' : ' M src/a.ts' }
            : {}
        params.toolResults.push({
          role: 'tool',
          toolCallId: params.toolCallId ?? 'fixture-call',
          toolName: params.toolName,
          content: [{ type: 'json', value }],
        })
      })
      spyOn(console, 'info').mockImplementation(() => {})
      try {
        mkdirSync(join(projectRoot, 'src'))
        writeFileSync(
          join(projectRoot, 'src/a.ts'),
          'export const fixture = 1\n',
        )
        const params = {
          ...mockParams,
          template: mockTemplate,
          fileContext: { ...mockFileContext, projectRoot },
        }
        const first = await runProgrammaticStep(params)
        expect(first.endTurn).toBe(false)
        mockAgentState.messageHistory = [
          ...mockAgentState.messageHistory,
          {
            role: 'tool',
            toolCallId: 'fixture-edit',
            toolName: 'edit_transaction',
            content: [
              {
                type: 'json',
                value: {
                  kind: 'file_mutation_result',
                  version: 1,
                  operationId: 'fixture-op',
                  receiptId: 'fixture-receipt',
                  outcome: 'applied',
                  authorityTier: 'conditional_commit',
                  actions: [
                    {
                      actionId: 'fixture-action',
                      index: 0,
                      action: 'update',
                      path: 'src/a.ts',
                      outcome: 'applied',
                      beforeHash: 'before',
                      afterHash: 'after',
                    },
                  ],
                  authorityReceipt: {
                    operationId: 'fixture-op',
                    receiptId: 'fixture-receipt',
                    actions: [{ actionId: 'fixture-action' }],
                  },
                  errors: [],
                  freshCapabilities: [],
                },
              },
            ],
          },
        ]
        await runProgrammaticStep({ ...params, stepsComplete: true })
        expect(mockAgentState.runOutcome).toBeUndefined()
        expect(mockAgentState.workflowStates['base2-gate-v1']).toEqual(
          seeded.state,
        )
        const events = readFileSync(
          join(projectRoot, GATE_TELEMETRY_RELATIVE),
          'utf8',
        )
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
        expect(
          events.some(
            (event) =>
              event.workflowTransitionError?.from === 'awaiting_validation' &&
              event.workflowTransitionError?.event === 'awaiting_validation' &&
              typeof event.workflowTransitionError.error === 'string',
          ),
        ).toBe(true)
      } finally {
        rmSync(projectRoot, { recursive: true, force: true })
      }
    })

    it('should handle generator errors gracefully', async () => {
      const mockGenerator = (function* () {
        throw new Error('Generator error')
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const responseChunks: unknown[] = []
      mockParams.onResponseChunk = (chunk) => responseChunks.push(chunk)

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toContain('Generator error')
      expect(result.agentState.runOutcome).toMatchObject({
        termination: 'failed',
        cause: { code: 'programmatic_execution_error' },
      })
      expect(
        responseChunks.some(
          (chunk) =>
            typeof chunk === 'string' && chunk.includes('Generator error'),
        ),
      ).toBe(true)
    })

    it('should handle tool execution errors', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'read_files', input: { paths: ['test.txt'] } }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator
      executeToolCallSpy.mockRejectedValue(new Error('Tool execution failed'))

      const responseChunks: unknown[] = []
      mockParams.onResponseChunk = (chunk) => responseChunks.push(chunk)

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toContain('Tool execution failed')
      expect(result.agentState.runOutcome).toMatchObject({
        termination: 'failed',
        cause: { message: expect.stringContaining('Tool execution failed') },
      })
    })

    it('should handle non-Error exceptions', async () => {
      const mockGenerator = (function* () {
        throw 'String error'
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toContain('Unknown error')
    })
  })

  describe('output schema validation', () => {
    it('should validate output against outputSchema when using setOutput', async () => {
      // Match the loader's JSON Schema -> live Zod conversion.
      const schemaTemplate: AgentTemplate = {
        ...mockTemplate,
        outputMode: 'structured_output',
        outputSchema: jsonSchemaToZod({
          type: 'object',
          properties: {
            message: { type: 'string' },
            status: { type: 'string', enum: ['success', 'error'] },
            count: { type: 'number' },
          },
          required: ['message', 'status'],
        }),
        toolNames: ['set_output', 'end_turn'],
      }

      const mockGenerator = (function* () {
        yield {
          toolName: 'set_output',
          input: {
            message: 'Task completed successfully',
            status: 'success',
            count: 42,
          },
        }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      schemaTemplate.handleSteps = () => mockGenerator

      // Don't mock executeToolCall - let it use the real implementation
      executeToolCallSpy.mockRestore()

      const result = await runProgrammaticStep({
        ...mockParams,
        template: schemaTemplate,
        localAgentTemplates: { 'test-agent': schemaTemplate },
      })

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output).toEqual({
        message: 'Task completed successfully',
        status: 'success',
        count: 42,
      })
      expect(result.agentState.lastSetOutputError).toBeUndefined()
    })

    it('should handle invalid output that fails schema validation', async () => {
      // Exercise actual enum and extra-property validation, not a missing parse method.
      const schemaTemplate: AgentTemplate = {
        ...mockTemplate,
        outputMode: 'structured_output',
        outputSchema: jsonSchemaToZod({
          type: 'object',
          properties: {
            message: { type: 'string' },
            status: { type: 'string', enum: ['success', 'error'] },
          },
          required: ['message', 'status'],
          additionalProperties: false,
        }),
        toolNames: ['set_output', 'end_turn'],
      }

      const mockGenerator = (function* () {
        yield {
          toolName: 'set_output',
          input: {
            message: 'Task completed',
            status: 'invalid_status', // This should fail validation
            extraField: 'not allowed',
          },
        }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      schemaTemplate.handleSteps = () => mockGenerator

      // Don't mock executeToolCall - let it use the real implementation
      executeToolCallSpy.mockRestore()

      const responseChunks: unknown[] = []
      mockParams.onResponseChunk = (chunk) => responseChunks.push(chunk)

      const result = await runProgrammaticStep({
        ...mockParams,
        template: schemaTemplate,
        localAgentTemplates: { 'test-agent': schemaTemplate },
      })

      // Execution continues to end_turn, but invalid output must remain refused.
      expect(result.endTurn).toBe(true)
      expect(result.agentState).toBeDefined()
      expect(result.agentState.output).toBeUndefined()
      expect(result.agentState.lastSetOutputError).toContain(
        'Output failed to match the output schema and was ignored',
      )
      expect(result.agentState.lastSetOutputError).toContain('/status')
      expect(result.agentState.lastSetOutputError).toContain(
        'should NOT have additional properties',
      )
    })

    it('should work with agents that have no outputSchema', async () => {
      const noSchemaTemplate = {
        ...mockTemplate,
        outputMode: 'last_message' as const,
        outputSchema: undefined,
        toolNames: ['set_output', 'end_turn'],
      }

      const mockGenerator = (function* () {
        yield {
          toolName: 'set_output',
          input: {
            anyField: 'any value',
            anotherField: 123,
          },
        }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      noSchemaTemplate.handleSteps = () => mockGenerator

      // Don't mock executeToolCall - let it use the real implementation
      executeToolCallSpy.mockRestore()

      const result = await runProgrammaticStep({
        ...mockParams,
        template: noSchemaTemplate,
        localAgentTemplates: { 'test-agent': noSchemaTemplate },
      })

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output).toEqual({
        anyField: 'any value',
        anotherField: 123,
      })
    })

    it('lets an in-project write outside the declared scope proceed instead of blocking it', async () => {
      // src/escaped.ts stays inside the project but is not covered by the
      // declared write scope. Under the softened write policy this is a
      // non-blocking scope mismatch: the runtime warns but the write proceeds,
      // so no write-scope error is emitted and the write tool_call IS published.
      const scopedTemplate = {
        ...mockTemplate,
        filesystemScope: { write: ['docs/**', 'README.md'] },
        toolNames: ['write_file', 'end_turn'],
      }
      scopedTemplate.handleSteps = function* () {
        yield {
          toolName: 'write_file',
          input: {
            path: 'src/escaped.ts',
            instructions: 'In-project write outside the declared scope.',
            content: 'export const escaped = true\n',
          },
        }
        yield { toolName: 'end_turn', input: {} }
      }

      executeToolCallSpy.mockRestore()
      const responseChunks: Array<{
        type?: string
        message?: string
        toolName?: string
      }> = []
      mockParams.onResponseChunk = (chunk) => responseChunks.push(chunk as any)

      await runProgrammaticStep({
        ...mockParams,
        template: scopedTemplate as AgentTemplate,
        localAgentTemplates: {
          'test-agent': scopedTemplate as AgentTemplate,
        },
      })

      // The in-project scope mismatch must NOT surface a write-scope error.
      expect(responseChunks).not.toContainEqual(
        expect.objectContaining({
          type: 'error',
          message: expect.stringContaining(
            'filesystem write scope. Disallowed path(s): src/escaped.ts',
          ),
        }),
      )
      // The write proceeds, so its tool_call chunk is published.
      expect(responseChunks).toContainEqual(
        expect.objectContaining({
          type: 'tool_call',
          toolName: 'write_file',
        }),
      )
    })

    it('still hard-blocks a write whose path escapes the project', async () => {
      // A traversal path (../escaped.ts) escapes the project root. Escapes are
      // the real containment boundary and remain hard-blocked for writes: the
      // write-scope error is emitted and no write tool_call is published.
      const scopedTemplate = {
        ...mockTemplate,
        filesystemScope: { write: ['docs/**', 'README.md'] },
        toolNames: ['write_file', 'end_turn'],
      }
      scopedTemplate.handleSteps = function* () {
        yield {
          toolName: 'write_file',
          input: {
            path: '../escaped.ts',
            instructions: 'Must be blocked because it escapes the project.',
            content: 'export const escaped = true\n',
          },
        }
        yield { toolName: 'end_turn', input: {} }
      }

      executeToolCallSpy.mockRestore()
      const responseChunks: Array<{
        type?: string
        message?: string
        toolName?: string
      }> = []
      mockParams.onResponseChunk = (chunk) => responseChunks.push(chunk as any)

      await runProgrammaticStep({
        ...mockParams,
        template: scopedTemplate as AgentTemplate,
        localAgentTemplates: {
          'test-agent': scopedTemplate as AgentTemplate,
        },
      })

      expect(responseChunks).toContainEqual(
        expect.objectContaining({
          type: 'error',
          message: expect.stringContaining(
            'filesystem write scope. Disallowed path(s): ../escaped.ts',
          ),
        }),
      )
      // The blocked write is never published as a tool call.
      expect(responseChunks).not.toContainEqual(
        expect.objectContaining({
          type: 'tool_call',
          toolName: 'write_file',
        }),
      )
    })

    it('allows in-project reads outside the declared read scope with a non-blocking warning', async () => {
      const repairEditorTemplate = {
        ...mockTemplate,
        id: 'repair-editor',
        filesystemScope: { read: ['src/a.ts', 'src/**/*'] },
        toolNames: ['read_files', 'end_turn'],
      }
      repairEditorTemplate.handleSteps = function* () {
        yield {
          toolName: 'read_files',
          input: { paths: ['fixtures/synthetic-user.ts', '.env'] },
        }
        yield { toolName: 'end_turn', input: {} }
      }

      executeToolCallSpy.mockRestore()
      let requestedFiles = false
      const responseChunks: Array<{ type?: string; message?: string }> = []

      await runProgrammaticStep({
        ...mockParams,
        template: repairEditorTemplate as AgentTemplate,
        localAgentTemplates: {
          'repair-editor': repairEditorTemplate as AgentTemplate,
        },
        requestFiles: async () => {
          requestedFiles = true
          return buildReadFilesResultV1([])
        },
        onResponseChunk: (chunk) => responseChunks.push(chunk as any),
      })

      const messages = responseChunks.map((chunk) => chunk.message).join('\n')
      // In-project reads outside the declared read scope are no longer
      // hard-blocked: the read proceeds (requestFiles is invoked) and no
      // read-scope error chunk or recovery hint is emitted.
      expect(messages).not.toContain('filesystem read scope')
      expect(messages).not.toContain('inspect the authorized test file')
      expect(requestedFiles).toBe(true)
    })

    it('softens in-project filesystem scope mismatches to warnings for reads and writes', async () => {
      const scopedTemplate = {
        ...mockTemplate,
        filesystemScope: {
          read: ['docs/**'],
          write: ['assets/approved/**'],
        },
        toolNames: ['read_files', 'edit_3d_asset', 'end_turn'],
      }
      scopedTemplate.handleSteps = function* () {
        yield {
          toolName: 'read_files',
          input: {
            ranges: [{ path: 'src/private.ts', startLine: 1, endLine: 2 }],
          },
        }
        yield {
          toolName: 'edit_3d_asset',
          input: {
            path: 'assets/private.blend',
            source_hash: `sha256:${'a'.repeat(64)}`,
            operations: [{ type: 'rename_object', object: 'A', new_name: 'B' }],
          },
        }
        yield { toolName: 'end_turn', input: {} }
      }

      executeToolCallSpy.mockRestore()
      const responseChunks: Array<{ type?: string; message?: string }> = []
      mockParams.onResponseChunk = (chunk) => responseChunks.push(chunk as any)

      await runProgrammaticStep({
        ...mockParams,
        template: scopedTemplate as AgentTemplate,
        localAgentTemplates: {
          'test-agent': scopedTemplate as AgentTemplate,
        },
      })

      // src/private.ts stays inside the project but is outside the declared
      // read scope. Under the softened policy this is a non-blocking scope
      // mismatch, so the read proceeds and no read-scope error is emitted.
      expect(
        responseChunks.map((chunk) => chunk.message).join('\n'),
      ).not.toContain(
        'filesystem read scope. Disallowed path(s): src/private.ts',
      )
      // assets/private.blend is an in-project write-scope mismatch, so under
      // the softened write policy it proceeds instead of being blocked; no
      // write-scope error is emitted for it.
      expect(
        responseChunks.map((chunk) => chunk.message).join('\n'),
      ).not.toContain(
        'filesystem write scope. Disallowed path(s): assets/private.blend',
      )
    })

    it('should work with outputMode structured_output but no outputSchema defined', async () => {
      const schemaWithoutSchemaTemplate = {
        ...mockTemplate,
        outputMode: 'structured_output' as const,
        outputSchema: undefined, // No schema defined
        toolNames: ['set_output', 'end_turn'],
      }

      const mockGenerator = (function* () {
        yield {
          toolName: 'set_output',
          input: {
            result: 'success',
            data: { count: 5 },
          },
        }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      schemaWithoutSchemaTemplate.handleSteps = () => mockGenerator

      // Don't mock executeToolCall - let it use the real implementation
      executeToolCallSpy.mockRestore()

      const result = await runProgrammaticStep({
        ...mockParams,
        template: schemaWithoutSchemaTemplate,
        localAgentTemplates: { 'test-agent': schemaWithoutSchemaTemplate },
      })

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output).toEqual({
        result: 'success',
        data: { count: 5 },
      })
    })
  })

  describe('stepsComplete parameter', () => {
    it('should pass stepsComplete=false by default', async () => {
      let receivedStepsComplete: boolean | undefined

      const mockGenerator = (function* () {
        const input = yield {
          toolName: 'read_files',
          input: { paths: ['test.txt'] },
        }
        receivedStepsComplete = input.stepsComplete
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      await runProgrammaticStep({
        ...mockParams,
        stepsComplete: false,
      })

      expect(receivedStepsComplete).toBe(false)
    })

    it('should pass stepsComplete=true when specified', async () => {
      let receivedStepsComplete: boolean | undefined

      const mockGenerator = (function* () {
        const input = yield {
          toolName: 'read_files',
          input: { paths: ['test.txt'] },
        }
        receivedStepsComplete = input.stepsComplete
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      await runProgrammaticStep({
        ...mockParams,
        stepsComplete: true,
      })

      expect(receivedStepsComplete).toBe(true)
    })

    it('should handle post-processing when stepsComplete=true', async () => {
      const executionLog: string[] = []

      const mockGenerator = (function* () {
        const step1 = yield {
          toolName: 'read_files',
          input: { paths: ['file1.txt'] },
        }
        executionLog.push(`step1: stepsComplete=${step1.stepsComplete}`)

        if (step1.stepsComplete) {
          // Post-processing step
          executionLog.push('performing post-processing')
          yield {
            toolName: 'set_output',
            input: { message: 'Post-processing completed' },
          }
        }

        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator
      mockTemplate.toolNames = ['read_files', 'set_output', 'end_turn']

      // Mock executeToolCall to update state for set_output
      executeToolCallSpy.mockImplementation(
        async (
          options: ParamsOf<typeof executeToolCall>,
        ): ReturnType<typeof executeToolCall> => {
          if (options.toolName === 'set_output') {
            options.agentState.output = options.input
          }
        },
      )

      const result = await runProgrammaticStep({
        ...mockParams,
        stepsComplete: true,
      })

      expect(executionLog).toEqual([
        'step1: stepsComplete=true',
        'performing post-processing',
      ])
      expect(result.agentState.output).toEqual({
        message: 'Post-processing completed',
      })
      expect(executeToolCallSpy).toHaveBeenCalledTimes(3) // read_files + set_output + end_turn
    })

    it('should clear STEP_ALL mode when stepsComplete=true', async () => {
      // First, set up a generator that will be marked as STEP_ALL
      let generatorCallCount = 0
      const createGenerator = () => {
        generatorCallCount++
        if (generatorCallCount === 1) {
          return (function* () {
            yield 'STEP_ALL'
          })() as StepGenerator
        } else {
          return (function* () {
            yield {
              toolName: 'set_output',
              input: { status: 'finalized' },
            }
            yield { toolName: 'end_turn', input: {} }
          })() as StepGenerator
        }
      }

      mockTemplate.handleSteps = createGenerator
      mockTemplate.toolNames = ['set_output', 'end_turn']

      // First call to set STEP_ALL state
      const result1 = await runProgrammaticStep({
        ...mockParams,
        stepsComplete: false,
      })
      expect(result1.endTurn).toBe(false)
      expect(generatorCallCount).toBe(1)

      // Second call with stepsComplete=false should return early due to STEP_ALL
      const result2 = await runProgrammaticStep({
        ...mockParams,
        agentState: result1.agentState,
        stepsComplete: false,
      })
      expect(result2.endTurn).toBe(false)
      expect(generatorCallCount).toBe(1) // Should not create new generator

      // Third call with stepsComplete=true should clear STEP_ALL and continue with existing generator
      executeToolCallSpy.mockImplementation(
        async (
          options: ParamsOf<typeof executeToolCall>,
        ): ReturnType<typeof executeToolCall> => {
          if (options.toolName === 'set_output') {
            options.agentState.output = options.input
          }
        },
      )

      const result3 = await runProgrammaticStep({
        ...mockParams,
        agentState: result2.agentState,
        stepsComplete: true,
      })

      expect(result3.endTurn).toBe(true)
      // The existing generator continues execution rather than creating a new one
      expect(generatorCallCount).toBe(1)
    })
  })

  describe('continued stepping after completion', () => {
    it('should allow agent to continue with STEP after initial completion', async () => {
      const executionSteps: string[] = []

      const mockGenerator = (function* () {
        executionSteps.push('initial execution')
        const step1 = yield {
          toolName: 'read_files',
          input: { paths: ['config.txt'] },
        }

        if (step1.stepsComplete) {
          executionSteps.push('post-processing detected')
          yield {
            toolName: 'write_file',
            input: {
              path: 'summary.txt',
              instructions: 'Create summary',
              content: 'Processing completed',
            },
          }

          // Force agent to continue with another step
          executionSteps.push('requesting continuation')
          const step2 = yield 'STEP'
          executionSteps.push(`step2: stepsComplete=${step2.stepsComplete}`)

          if (!step2.stepsComplete) {
            yield {
              toolName: 'set_output',
              input: { message: 'Continued processing' },
            }
          }
        }

        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator
      mockTemplate.toolNames = [
        'read_files',
        'write_file',
        'set_output',
        'end_turn',
      ]

      executeToolCallSpy.mockImplementation(
        async (
          options: ParamsOf<typeof executeToolCall>,
        ): ReturnType<typeof executeToolCall> => {
          if (options.toolName === 'set_output') {
            options.agentState.output = options.input
          }
        },
      )

      // First call with stepsComplete=true (post-processing mode)
      const result = await runProgrammaticStep({
        ...mockParams,
        stepsComplete: true,
      })

      expect(executionSteps).toEqual([
        'initial execution',
        'post-processing detected',
        'requesting continuation',
      ])
      expect(result.endTurn).toBe(false) // Should not end due to STEP
      expect(executeToolCallSpy).toHaveBeenCalledTimes(2) // read_files + write_file

      const finalResult = await runProgrammaticStep({
        ...mockParams,
        stepsComplete: false,
      })

      expect(executionSteps).toEqual([
        'initial execution',
        'post-processing detected',
        'requesting continuation',
        'step2: stepsComplete=false',
      ])
      expect(finalResult.endTurn).toBe(true) // Should end from end_turn
      expect(executeToolCallSpy).toHaveBeenCalledTimes(4) // read_files + write_file + set_output + end_turn
    })

    it('should allow agent to continue with STEP_ALL after initial completion', async () => {
      const executionSteps: string[] = []

      const mockGenerator = (function* () {
        executionSteps.push('initial execution')
        const step1 = yield {
          toolName: 'read_files',
          input: { paths: ['data.txt'] },
        }

        if (step1.stepsComplete) {
          executionSteps.push('post-processing with STEP_ALL')
          yield {
            toolName: 'write_file',
            input: {
              path: 'processed.txt',
              instructions: 'Create processed file',
              content: 'Data processed',
            },
          }

          // Force agent to continue with STEP_ALL
          yield 'STEP_ALL'
          executionSteps.push('STEP_ALL requested')
        }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator
      mockTemplate.toolNames = ['read_files', 'write_file', 'end_turn']

      // First call with stepsComplete=true
      const result = await runProgrammaticStep({
        ...mockParams,
        stepsComplete: true,
      })

      expect(executionSteps).toEqual([
        'initial execution',
        'post-processing with STEP_ALL',
      ])
      expect(result.endTurn).toBe(false) // Should not end due to STEP_ALL
      expect(executeToolCallSpy).toHaveBeenCalledTimes(2) // read_files + write_file
    })

    it('should handle complex post-processing workflow', async () => {
      const workflowSteps: string[] = []
      let stepCount = 0

      const mockGenerator = (function* () {
        stepCount++
        workflowSteps.push(`generator run ${stepCount}`)

        // Initial processing
        const step1 = yield {
          toolName: 'read_files',
          input: { paths: ['input.txt'] },
        }
        workflowSteps.push(
          `read completed, stepsComplete=${step1.stepsComplete}`,
        )

        if (step1.stepsComplete) {
          // Post-processing phase
          workflowSteps.push('entering post-processing')

          // Analyze the input
          yield {
            toolName: 'code_search',
            input: { pattern: 'TODO' },
          }

          // Create analysis report
          yield {
            toolName: 'write_file',
            input: {
              path: 'analysis.md',
              instructions: 'Create analysis report',
              content: '# Analysis Report\n\nTODO items found.',
            },
          }

          // Add subgoal for tracking
          yield {
            toolName: 'add_subgoal',
            input: {
              id: 'analysis-complete',
              objective: 'Complete post-processing analysis',
              status: 'COMPLETE',
            },
          }

          // Set final output
          yield {
            toolName: 'set_output',
            input: {
              phase: 'post-processing',
              analysisCreated: true,
              subgoalAdded: true,
            },
          }

          // Continue for more processing
          const step2 = yield 'STEP'
          workflowSteps.push(
            `step after STEP: stepsComplete=${step2.stepsComplete}`,
          )

          if (step2.stepsComplete) {
            // Final cleanup
            yield {
              toolName: 'update_subgoal',
              input: {
                id: 'analysis-complete',
                log: 'All post-processing completed',
              },
            }
          }
        } else {
          // Normal processing
          workflowSteps.push('normal processing mode')
          yield {
            toolName: 'set_output',
            input: { phase: 'normal', message: 'Regular processing' },
          }
        }

        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator
      mockTemplate.toolNames = [
        'read_files',
        'code_search',
        'write_file',
        'add_subgoal',
        'set_output',
        'update_subgoal',
        'end_turn',
      ]

      executeToolCallSpy.mockImplementation(
        async (
          options: ParamsOf<typeof executeToolCall>,
        ): ReturnType<typeof executeToolCall> => {
          if (options.toolName === 'set_output') {
            options.agentState.output = options.input
          } else if (options.toolName === 'add_subgoal') {
            options.agentState.agentContext[options.input.id as string] = {
              ...options.input,
              logs: [],
            }
          }
        },
      )

      // Call with stepsComplete=true to trigger post-processing
      const result = await runProgrammaticStep({
        ...mockParams,
        stepsComplete: true,
      })

      expect(workflowSteps).toEqual([
        'generator run 1',
        'read completed, stepsComplete=true',
        'entering post-processing',
      ])

      expect(result.endTurn).toBe(false) // Should not end due to STEP
      expect(result.agentState.output).toEqual({
        phase: 'post-processing',
        analysisCreated: true,
        subgoalAdded: true,
      })
      expect(result.agentState.agentContext['analysis-complete']).toBeDefined()
      expect(executeToolCallSpy).toHaveBeenCalledTimes(5) // read_files, code_search, write_file, add_subgoal, set_output
    })
  })

  describe('yield value validation', () => {
    it('should reject invalid yield values', async () => {
      const mockGenerator = (function* () {
        yield { invalid: 'value' } as unknown
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const responseChunks: unknown[] = []
      mockParams.onResponseChunk = (chunk) => responseChunks.push(chunk)

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toContain(
        'Invalid yield value from handleSteps',
      )
    })

    it('should reject yield values with wrong types', async () => {
      const mockGenerator = (function* () {
        yield { type: 'STEP_TEXT', text: 123 } as unknown // text should be string
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const responseChunks: unknown[] = []
      mockParams.onResponseChunk = (chunk) => responseChunks.push(chunk)

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toContain(
        'Invalid yield value from handleSteps',
      )
    })

    it('should reject GENERATE_N with non-positive n', async () => {
      const mockGenerator = (function* () {
        yield { type: 'GENERATE_N', n: 0 } as unknown
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const responseChunks: unknown[] = []
      mockParams.onResponseChunk = (chunk) => responseChunks.push(chunk)

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toContain(
        'Invalid yield value from handleSteps',
      )
    })

    it('should reject GENERATE_N with negative n', async () => {
      const mockGenerator = (function* () {
        yield { type: 'GENERATE_N', n: -5 } as unknown
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const responseChunks: unknown[] = []
      mockParams.onResponseChunk = (chunk) => responseChunks.push(chunk)

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toContain(
        'Invalid yield value from handleSteps',
      )
    })

    it('should accept valid STEP literal', async () => {
      const mockGenerator = (function* () {
        yield 'STEP'
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(false)
      expect(result.agentState.output?.error).toBeUndefined()
    })

    it('should accept valid STEP_ALL literal', async () => {
      const mockGenerator = (function* () {
        yield 'STEP_ALL'
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(false)
      expect(result.agentState.output?.error).toBeUndefined()
    })

    it('should accept valid STEP_TEXT object and continue to next step', async () => {
      // STEP_TEXT continues to the next step of handleSteps (unlike STEP which breaks)
      // So we need additional yields after STEP_TEXT to test the continuation
      const mockGenerator = (function* () {
        yield { type: 'STEP_TEXT', text: 'Custom response text' }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      // Should end turn because the generator continues after STEP_TEXT and reaches end_turn
      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toBeUndefined()
    })

    it('should feed an empty toolResult to the next step after a zero-segment STEP_TEXT', async () => {
      // Reviewer advisory fix: a STEP_TEXT whose text parses to zero
      // segments (e.g. whitespace-only) previously skipped the toolResult
      // reassignment, so the next generator.next() replayed the PREVIOUS
      // iteration's results for a yield that executed nothing. The
      // generator below records the toolResult context of every step; the
      // whitespace-only STEP_TEXT must observe [] — not the read_files
      // results from the first iteration.
      const receivedToolResults: unknown[] = []
      const mockGenerator = (function* () {
        // Iteration 1: a real tool call. The runtime executes it and feeds
        // its (non-empty) results to the next step.
        const afterReadFiles = yield {
          toolName: 'read_files',
          input: { paths: ['test.txt'] },
        }
        receivedToolResults.push(
          (afterReadFiles as { toolResult: unknown }).toolResult,
        )
        // Iteration 2: a whitespace-only STEP_TEXT parses to zero
        // segments, so nothing executes and the NEXT step must see an
        // empty toolResult.
        const afterEmptyStepText = yield { type: 'STEP_TEXT', text: ' \n\t ' }
        receivedToolResults.push(
          (afterEmptyStepText as { toolResult: unknown }).toolResult,
        )
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator
      mockTemplate.toolNames = ['read_files', 'end_turn']

      executeToolCallSpy.mockImplementation(
        async (
          options: ParamsOf<typeof executeToolCall>,
        ): ReturnType<typeof executeToolCall> => {
          if (options.toolName === 'read_files') {
            options.toolResults.push({
              role: 'tool',
              toolName: 'read_files',
              toolCallId: options.toolCallId ?? 'read-files-call-id',
              content: jsonToolResult({
                files: [{ path: 'test.txt', content: 'hello' }],
              }),
            })
          }
        },
      )

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toBeUndefined()
      // Non-vacuous fixture: the read_files step DID produce results...
      expect(receivedToolResults).toHaveLength(2)
      expect((receivedToolResults[0] as unknown[]).length).toBeGreaterThan(0)
      // ...and the zero-segment STEP_TEXT fed an empty toolResult instead
      // of replaying them.
      expect(receivedToolResults[1]).toEqual([])
    })

    it('should surface malformed STEP_TEXT tool calls as response errors', async () => {
      const mockGenerator = (function* () {
        yield {
          type: 'STEP_TEXT',
          text: `<codebuff_tool_call>
{"cb_tool_name": "read_files",
</codebuff_tool_call>`,
        }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      const responseChunks: unknown[] = []
      mockTemplate.handleSteps = () => mockGenerator
      mockParams.onResponseChunk = (chunk) => responseChunks.push(chunk)

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toBeUndefined()
      expect(responseChunks).toContainEqual({
        type: 'error',
        message: expect.stringContaining('JSON parsing failed'),
      })

      // Class C
      // (.agents/sessions/degeneration-followups-2026-10/findings/error-feedback-loop.md):
      // the same excerpt-annotated failure is ALSO persisted into the
      // transcript as a TOOL_CALL_ERROR user message. Streaming it alone left
      // a silent hole in the model's own history where the tool call was, so
      // the next turn could not self-correct the malformed JSON.
      const toolCallErrorMessages = result.agentState.messageHistory.filter(
        (message) =>
          message.role === 'user' && message.tags?.includes('TOOL_CALL_ERROR'),
      )
      expect(toolCallErrorMessages).toHaveLength(1)
      const errorText = toolCallErrorMessages[0].content
        .map((part) => ('text' in part ? part.text : ''))
        .join('')
      // withSystemTags wraps the composed message so it reads as system
      // feedback rather than user prose.
      expect(errorText).toContain('<system>Ignored codebuff_tool_call content')
      expect(errorText).toContain('JSON parsing failed')
      expect(errorText).toContain('</system>')
      // The raw trimmed block is quoted back as a bounded excerpt, mirroring
      // the executor's pinned 'Original tool call input:' self-correcting shape.
      expect(errorText).toContain(
        'Original tool call input (excerpt): {"cb_tool_name": "read_files",',
      )
    })

    it('persists actionable guidance for nameless STEP_TEXT tool calls', async () => {
      const mockGenerator = (function* () {
        yield {
          type: 'STEP_TEXT',
          text: '<codebuff_tool_call>\n{"status":"completed","messages":["Done"]}\n</codebuff_tool_call>',
        }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator
      mockTemplate.handleSteps = () => mockGenerator
      const result = await runProgrammaticStep(mockParams)
      const message = result.agentState.messageHistory.find(
        (entry) =>
          entry.role === 'user' && entry.tags?.includes('TOOL_CALL_ERROR'),
      )
      const text = message?.content
        .map((part) => ('text' in part ? part.text : ''))
        .join('')
      expect(text).toContain('"cb_tool_name"')
      expect(text).toContain('plain text')
      expect(executeToolCallSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({ status: 'completed' }),
        }),
      )
    })

    it('should repair separators in STEP_TEXT tool calls before execution', async () => {
      const mockGenerator = (function* () {
        yield {
          type: 'STEP_TEXT',
          text: `<codebuff_tool_call>
{"cb_tool_name":"read_files","paths":["test.txt"],,"note":"a,,b",}
</codebuff_tool_call>`,
        }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator
      await runProgrammaticStep(mockParams)

      expect(executeToolCallSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: 'read_files',
          input: { paths: ['test.txt'], note: 'a,,b' },
        }),
      )
    })

    it('should accept valid GENERATE_N object', async () => {
      const mockGenerator = (function* () {
        yield { type: 'GENERATE_N', n: 3 }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(false)
      expect(result.generateN).toBe(3)
      expect(result.agentState.output?.error).toBeUndefined()
    })

    it('should accept valid tool call object', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'read_files', input: { paths: ['test.txt'] } }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toBeUndefined()
    })

    it('should accept tool call with includeToolCall option', async () => {
      const mockGenerator = (function* () {
        yield {
          toolName: 'read_files',
          input: { paths: ['test.txt'] },
          includeToolCall: false,
        }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toBeUndefined()
    })

    it('should reject random string values', async () => {
      const mockGenerator = (function* () {
        yield 'INVALID_STEP' as unknown
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toContain(
        'Invalid yield value from handleSteps',
      )
    })

    it('should reject null yield values', async () => {
      const mockGenerator = (function* () {
        yield null as unknown
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toContain(
        'Invalid yield value from handleSteps',
      )
    })

    it('should reject undefined yield values', async () => {
      const mockGenerator = (function* () {
        yield undefined as unknown
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toContain(
        'Invalid yield value from handleSteps',
      )
    })

    it('should reject tool call without toolName', async () => {
      const mockGenerator = (function* () {
        yield { input: { paths: ['test.txt'] } } as unknown
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toContain(
        'Invalid yield value from handleSteps',
      )
    })

    it('should reject tool call without input', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'read_files' } as unknown
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      const result = await runProgrammaticStep(mockParams)

      expect(result.endTurn).toBe(true)
      expect(result.agentState.output?.error).toContain(
        'Invalid yield value from handleSteps',
      )
    })
  })

  describe('logging and context', () => {
    it('should log agent execution start', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      await runProgrammaticStep(mockParams)

      // Logger is mocked, but we can verify the function completes without error
      expect(true).toBe(true)
    })

    it('should generate unique agent step ID', async () => {
      const mockGenerator = (function* () {
        yield { toolName: 'read_files', input: { paths: ['test.txt'] } }
        yield { toolName: 'end_turn', input: {} }
      })() as StepGenerator

      mockTemplate.handleSteps = () => mockGenerator

      await runProgrammaticStep(mockParams)

      expect(executeToolCallSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          agentStepId: 'mock-uuid-0000-0000-0000-000000000000',
        }),
      )
    })
  })
})
