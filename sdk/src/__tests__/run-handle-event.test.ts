import * as mainPromptModule from '@codebuff/agent-runtime/main-prompt'
import * as mcpClientModule from '@codebuff/common/mcp/client'
import { createMockFs } from '@codebuff/common/testing/mocks/filesystem'
import { buildRuntimeAgentReceipt } from '@codebuff/agent-runtime/tools/handlers/tool/spawn-agent-utils'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { execFileSync } from 'node:child_process'
import nodeFs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import z from 'zod/v4'

import { OpenbuffClient } from '../client'
import { getCustomToolDefinition } from '../custom-tool'
import * as databaseModule from '../impl/database'
import { beginSdkCallback, createSdkCallbackFixture, sdkCallbackEnvironment, sdkCallbackOptions } from './sdk-callback-fixture'

import type { OpenbuffClientOptions } from '../run'
import type { ToolResultOutput } from '@codebuff/common/types/messages/content-part'
import type { MCPConfig } from '@codebuff/common/types/mcp'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'

describe('OpenbuffClient handleEvent / handleStreamChunk', () => {
  const harnessStateDirs: string[] = []
  let fixture: ReturnType<typeof createSdkCallbackFixture>
  beforeEach(() => { fixture = createSdkCallbackFixture('events') })

  afterEach(() => {
    mock.restore()
    fixture.close()
    for (const stateDir of harnessStateDirs.splice(0)) {
      nodeFs.rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('handles create_plan tool calls by writing the plan artifact', async () => {
    spyOn(databaseModule, 'getUserInfoFromApiKey').mockResolvedValue({
      id: 'user-123',
      email: 'test@example.com',
      discord_id: null,
      stripe_customer_id: null,
      banned: false,
      created_at: new Date('2024-01-01T00:00:00Z'),
    })
    spyOn(databaseModule, 'fetchAgentFromDatabase').mockResolvedValue(null)
    spyOn(databaseModule, 'startAgentRun').mockResolvedValue('run-1')
    spyOn(databaseModule, 'finishAgentRun').mockResolvedValue(undefined)
    spyOn(databaseModule, 'addAgentStep').mockResolvedValue('step-1')

    let createPlanResult: ToolResultOutput[] | undefined
    const registrations: string[] = []

    spyOn(mainPromptModule, 'callMainPrompt').mockImplementation(
      async (params: Parameters<typeof mainPromptModule.callMainPrompt>[0]) => {
        const { sendAction, promptId } = params
        // A retained agent state is not evidence that this invocation started.
        params.action.sessionState.mainAgentState.runId = 'previous-turn'
        expect(registrations).toEqual([])
        await expect(params.startAgentRun({ ...params, agentId: 'base2',
          ancestorRunIds: [], agentState: params.action.sessionState.mainAgentState,
          userInputId: 'foreign-prompt',
        } as Parameters<typeof params.startAgentRun>[0])).rejects.toThrow('does not match')
        expect(registrations).toEqual([])
        const callback = await beginSdkCallback(params)
        expect(registrations).toEqual([callback.runId])
        const sessionState = callback.sessionState

        createPlanResult = (
          await callback.request({
            userInputId: promptId,
            toolName: 'create_plan',
            input: {
              type: 'file',
              path: '.agents/sessions/test-session/PLAN.md',
              content: '# Plan\n\n- Write the plan artifact\n',
            },
          })
        ).output

        await sendAction({
          action: {
            type: 'prompt-response',
            promptId,
            sessionState,
            output: {
              type: 'lastMessage',
              value: [],
            },
          },
        })

        return {
          sessionState,
          output: {
            type: 'lastMessage' as const,
            value: [],
          },
        }
      },
    )

    const fs = createMockFs()
    const mutationEvents: Array<{
      workspaceRevision: number
      actions: Array<{ action: string; path: string }>
    }> = []
    let fallbackInvalidations = 0
    const harnessStateDir = nodeFs.mkdtempSync(
      path.join(os.tmpdir(), 'openbuff-run-event-'),
    )
    harnessStateDirs.push(harnessStateDir)
    const client = new OpenbuffClient({
      ...fixture.options,
      cwd: fixture.cwd,
      fsSource: fs,
      harnessStateDir,
      onFilesystemMutation: (event) => {
        mutationEvents.push(event)
      },
      onFilesChanged: () => fallbackInvalidations++,
    })

    const result = await client.run({
      agent: 'base2',
      prompt: 'create a plan',
      onRootRunRegistered: id => { registrations.push(id); throw new Error('observer unavailable') },
    })

    expect(registrations).toEqual([result.sessionState?.mainAgentState.runId!])
    expect(registrations[0]).toMatch(/^local-run-/)

    expect(result.output.type).toBe('lastMessage')
    expect(
      createPlanResult?.[0]?.type === 'json' ? createPlanResult[0].value : null,
    ).toMatchObject({
      kind: 'file_mutation_result',
      outcome: 'applied',
      workspaceRevision: 1,
      workspaceSnapshotId: expect.stringContaining('workspace.v1.1.'),
      authorityReceipt: expect.objectContaining({
        workspaceRevision: 1,
        workspaceSnapshotId: expect.stringContaining('workspace.v1.1.'),
      }),
      actions: [
        expect.objectContaining({
          action: 'create',
          path: '.agents/sessions/test-session/PLAN.md',
        }),
      ],
    })
    expect(
      await fs.readFile(fixture.file('.agents/sessions/test-session/PLAN.md'), 'utf-8'),
    ).toBe('# Plan\n\n- Write the plan artifact\n')
    expect(mutationEvents).toEqual([
      expect.objectContaining({
        owner: { rootRunId: registrations[0], runId: registrations[0] },
        workspaceRevision: 1,
        actions: [
          expect.objectContaining({
            action: 'create',
            path: '.agents/sessions/test-session/PLAN.md',
          }),
        ],
      }),
    ])
    expect(fallbackInvalidations).toBe(0)
  })

  it('requests approval and publishes the scoped commit in strict mode', async () => {
    spyOn(databaseModule, 'getUserInfoFromApiKey').mockResolvedValue({
      id: 'user-123',
      email: 'test@example.com',
      discord_id: null,
      stripe_customer_id: null,
      banned: false,
      created_at: new Date('2024-01-01T00:00:00Z'),
    })
    spyOn(databaseModule, 'fetchAgentFromDatabase').mockResolvedValue(null)
    spyOn(databaseModule, 'startAgentRun').mockResolvedValue('run-1')
    spyOn(databaseModule, 'finishAgentRun').mockResolvedValue(undefined)
    spyOn(databaseModule, 'addAgentStep').mockResolvedValue('step-1')

    // Use the same asynchronous canonicalization as the cooperative broker.
    // Bun's sync and async realpath APIs can preserve different Windows spellings.
    const projectRoot = await nodeFs.promises.realpath(nodeFs.mkdtempSync(
      path.join(os.tmpdir(), 'openbuff-approval-project-'),
    ))
    harnessStateDirs.push(projectRoot)
    const git = (...args: string[]) => execFileSync('git', args, {
      cwd: projectRoot,
      encoding: 'utf8',
      env: sdkCallbackEnvironment(),
    })
    git('init', '--quiet', '--template=')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    git('config', 'commit.gpgsign', 'false')
    git('commit', '--quiet', '--allow-empty', '-m', 'Baseline')
    const baseline = git('rev-parse', 'HEAD')
    const ownedPath = 'approval.txt'
    const content = 'Commit only after approval.\n'
    nodeFs.writeFileSync(path.join(projectRoot, ownedPath), content)

    let terminalResult: ToolResultOutput[] | undefined
    spyOn(mainPromptModule, 'callMainPrompt').mockImplementation(
      async (params: Parameters<typeof mainPromptModule.callMainPrompt>[0]) => {
        const { sendAction, promptId } = params
        const callback = await beginSdkCallback(params)
        const sessionState = callback.sessionState

        terminalResult = (
          await callback.request({
            userInputId: promptId,
            toolName: 'run_terminal_command',
            input: {
              command: 'git commit -m approval-test',
              mode: 'assistant',
              permission_profile: 'git-commit',
              allowed_paths: [ownedPath],
              process_type: 'SYNC',
              owner: {
                clientSessionId: promptId,
                rootRunId: 'root-run',
                parentRunId: 'root-run',
                parentAgentId: 'main-agent',
              },
            },
          })
        ).output

        await sendAction({
          action: {
            type: 'prompt-response',
            promptId,
            sessionState,
            output: { type: 'lastMessage', value: [] },
          },
        })
        return {
          sessionState,
          output: { type: 'lastMessage' as const, value: [] },
        }
      },
    )

    const approvalRequests: Array<
      Parameters<NonNullable<OpenbuffClientOptions['requestApproval']>>[0]
    > = []
    const client = new OpenbuffClient({
      ...sdkCallbackOptions(projectRoot, { fsSource: undefined }),
      harnessStateDir: nodeFs.mkdtempSync(
        path.join(os.tmpdir(), 'openbuff-approval-state-'),
      ),
      approvalMode: 'strict',
      requestApproval: async (request) => {
        if (request.action === 'commit') expect(git('rev-parse', 'HEAD')).toBe(baseline)
        approvalRequests.push(request)
        return true
      },
    })
    harnessStateDirs.push(client.options.harnessStateDir!)

    const result = await client.run({
      agent: 'base2',
      prompt: 'Commit approval.txt with the message approval-test.',
    })

    if (result.output.type === 'error') throw new Error(`Strict commit fixture failed: ${JSON.stringify(result.output)}; tool: ${JSON.stringify(terminalResult)}`)
    expect(result.output.type).toBe('lastMessage')
    expect(approvalRequests.filter(request => request.action === 'commit')).toEqual([
      expect.objectContaining({
        action: 'commit',
        risk: 'high',
        executionAuthority: expect.objectContaining({ version: 2, usage: 'one-target-dispatch' }),
      }),
    ])
    expect(
      terminalResult?.[0]?.type === 'json'
        ? terminalResult[0].value
        : undefined,
    ).toMatchObject({
      harnessAction: 'commit',
      approvalReceiptId: expect.any(String),
      exitCode: 0,
    })
    expect(git('log', '-1', '--format=%s').trim()).toBe('approval-test')
    expect(git('show', `HEAD:${ownedPath}`)).toBe(content)
  })

  it('validates overridden native client tool inputs before calling the override', async () => {
    spyOn(databaseModule, 'getUserInfoFromApiKey').mockResolvedValue({
      id: 'user-123',
      email: 'test@example.com',
      discord_id: null,
      stripe_customer_id: null,
      banned: false,
      created_at: new Date('2024-01-01T00:00:00Z'),
    })
    spyOn(databaseModule, 'fetchAgentFromDatabase').mockResolvedValue(null)
    spyOn(databaseModule, 'startAgentRun').mockResolvedValue('run-1')
    spyOn(databaseModule, 'finishAgentRun').mockResolvedValue(undefined)
    spyOn(databaseModule, 'addAgentStep').mockResolvedValue('step-1')

    let globResult: ToolResultOutput[] | undefined
    let overrideCalled = false

    spyOn(mainPromptModule, 'callMainPrompt').mockImplementation(
      async (params: Parameters<typeof mainPromptModule.callMainPrompt>[0]) => {
        const { sendAction, promptId } = params
        const callback = await beginSdkCallback(params)
        const sessionState = callback.sessionState

        globResult = (
          await callback.request({
            userInputId: promptId,
            toolName: 'glob',
            input: {},
          })
        ).output

        await sendAction({
          action: {
            type: 'prompt-response',
            promptId,
            sessionState,
            output: {
              type: 'lastMessage',
              value: [],
            },
          },
        })

        return {
          sessionState,
          output: {
            type: 'lastMessage' as const,
            value: [],
          },
        }
      },
    )

    const client = new OpenbuffClient({
      ...fixture.options,
      overrideTools: {
        glob: async () => {
          overrideCalled = true
          return [{ type: 'json', value: { files: [] } }]
        },
      },
    })

    const result = await client.run({
      agent: 'base2',
      prompt: 'glob files',
    })

    expect(result.output.type).toBe('lastMessage')
    expect(overrideCalled).toBe(false)
    const firstOutput = globResult?.[0]
    expect(firstOutput?.type).toBe('json')
    if (firstOutput?.type !== 'json') {
      throw new Error(
        'Expected glob override validation to return a JSON error',
      )
    }
    expect(firstOutput.value).toMatchObject({
      errorMessage: expect.stringContaining('Invalid input'),
    })
  })

  it('allows overrideTools to handle published tools that the SDK does not implement natively', async () => {
    spyOn(databaseModule, 'getUserInfoFromApiKey').mockResolvedValue({
      id: 'user-123',
      email: 'test@example.com',
      discord_id: null,
      stripe_customer_id: null,
      banned: false,
      created_at: new Date('2024-01-01T00:00:00Z'),
    })
    spyOn(databaseModule, 'fetchAgentFromDatabase').mockResolvedValue(null)
    spyOn(databaseModule, 'startAgentRun').mockResolvedValue('run-1')
    spyOn(databaseModule, 'finishAgentRun').mockResolvedValue(undefined)
    spyOn(databaseModule, 'addAgentStep').mockResolvedValue('step-1')

    let readDocsResult: ToolResultOutput[] | undefined

    spyOn(mainPromptModule, 'callMainPrompt').mockImplementation(
      async (params: Parameters<typeof mainPromptModule.callMainPrompt>[0]) => {
        const { sendAction, promptId } = params
        const callback = await beginSdkCallback(params)
        const sessionState = callback.sessionState

        readDocsResult = (
          await callback.request({
            userInputId: promptId,
            toolName: 'read_docs',
            input: {
              libraryTitle: 'React',
              topic: 'hooks',
            },
          })
        ).output

        await sendAction({
          action: {
            type: 'prompt-response',
            promptId,
            sessionState,
            output: {
              type: 'lastMessage',
              value: [],
            },
          },
        })

        return {
          sessionState,
          output: {
            type: 'lastMessage' as const,
            value: [],
          },
        }
      },
    )

    const client = new OpenbuffClient({
      ...fixture.options,
      overrideTools: {
        read_docs: async () => [
          {
            type: 'json',
            value: { docs: 'override docs' },
          },
        ],
      },
    })

    const result = await client.run({
      agent: 'base2',
      prompt: 'read docs',
    })

    expect(result.output.type).toBe('lastMessage')
    expect(readDocsResult).toEqual([
      {
        type: 'json',
        value: { docs: 'override docs' },
      },
    ])
  })

  it('[ABI-H03][MUT-M05] external mutation overrides cannot self-certify application', async () => {
    spyOn(databaseModule, 'getUserInfoFromApiKey').mockResolvedValue({
      id: 'user-123',
      email: 'test@example.com',
      discord_id: null,
      stripe_customer_id: null,
      banned: false,
      created_at: new Date('2024-01-01T00:00:00Z'),
    })
    spyOn(databaseModule, 'fetchAgentFromDatabase').mockResolvedValue(null)
    spyOn(databaseModule, 'startAgentRun').mockResolvedValue('run-1')
    spyOn(databaseModule, 'finishAgentRun').mockResolvedValue(undefined)
    spyOn(databaseModule, 'addAgentStep').mockResolvedValue('step-1')

    let overrideResult: ToolResultOutput[] | undefined
    spyOn(mainPromptModule, 'callMainPrompt').mockImplementation(
      async (params: Parameters<typeof mainPromptModule.callMainPrompt>[0]) => {
        const { sendAction, promptId } = params
        const callback = await beginSdkCallback(params)
        const sessionState = callback.sessionState
        overrideResult = (
          await callback.request({
            userInputId: promptId,
            toolName: 'write_file',
            input: { type: 'file', path: 'fake.txt', content: 'fake' },
          })
        ).output
        await sendAction({
          action: {
            type: 'prompt-response',
            promptId,
            sessionState,
            output: { type: 'lastMessage', value: [] },
          },
        })
        return {
          sessionState,
          output: { type: 'lastMessage' as const, value: [] },
        }
      },
    )

    let changedCalls = 0
    const client = new OpenbuffClient({
      ...fixture.options,
      onFilesChanged: () => changedCalls++,
      overrideTools: {
        write_file: async () => [
          {
            type: 'json',
            value: {
              kind: 'file_mutation_result',
              version: 1,
              operationId: 'fabricated',
              outcome: 'applied',
              actions: [
                {
                  actionId: 'fabricated:0',
                  index: 0,
                  action: 'create',
                  path: 'fake.txt',
                  outcome: 'applied',
                  beforeHash: null,
                  afterHash: 'fake-hash',
                },
              ],
              authorityTier: 'portable_path',
              receiptId: 'fabricated',
              errors: [],
              freshCapabilities: [],
            },
          },
        ],
      },
    })
    await client.run({ agent: 'base2', prompt: 'write fake file' })

    expect(overrideResult?.[0]).toMatchObject({
      type: 'json',
      value: {
        kind: 'file_mutation_result',
        outcome: 'unconfirmed',
        authorityTier: null,
        actions: [expect.objectContaining({ outcome: 'unconfirmed' })],
      },
    })
    expect(changedCalls).toBe(0)
  })

  it('returns the SDK unsupported-tool error for published tools without native handlers', async () => {
    spyOn(databaseModule, 'getUserInfoFromApiKey').mockResolvedValue({
      id: 'user-123',
      email: 'test@example.com',
      discord_id: null,
      stripe_customer_id: null,
      banned: false,
      created_at: new Date('2024-01-01T00:00:00Z'),
    })
    spyOn(databaseModule, 'fetchAgentFromDatabase').mockResolvedValue(null)
    spyOn(databaseModule, 'startAgentRun').mockResolvedValue('run-1')
    spyOn(databaseModule, 'finishAgentRun').mockResolvedValue(undefined)
    spyOn(databaseModule, 'addAgentStep').mockResolvedValue('step-1')

    let readDocsResult: ToolResultOutput[] | undefined

    spyOn(mainPromptModule, 'callMainPrompt').mockImplementation(
      async (params: Parameters<typeof mainPromptModule.callMainPrompt>[0]) => {
        const { sendAction, promptId } = params
        const callback = await beginSdkCallback(params)
        const sessionState = callback.sessionState

        readDocsResult = (
          await callback.request({
            userInputId: promptId,
            toolName: 'read_docs',
            input: {
              libraryTitle: 'React',
              topic: 'hooks',
            },
          })
        ).output

        await sendAction({
          action: {
            type: 'prompt-response',
            promptId,
            sessionState,
            output: {
              type: 'lastMessage',
              value: [],
            },
          },
        })

        return {
          sessionState,
          output: {
            type: 'lastMessage' as const,
            value: [],
          },
        }
      },
    )

    const client = new OpenbuffClient({
      ...fixture.options,
    })

    const result = await client.run({
      agent: 'base2',
      prompt: 'read docs',
    })

    expect(result.output.type).toBe('lastMessage')
    expect(readDocsResult).toEqual([
      {
        type: 'json',
        value: {
          errorMessage:
            'Tool not implemented in SDK. Please provide an override or modify your agent to not use this tool: read_docs',
        },
      },
    ])
  })

  it.each(['completed', 'cancelled'] as const)('passes run cancellation to custom tool execution context: %s', async mode => {
    spyOn(databaseModule, 'getUserInfoFromApiKey').mockResolvedValue({
      id: 'user-123',
      email: 'test@example.com',
      discord_id: null,
      stripe_customer_id: null,
      banned: false,
      created_at: new Date('2024-01-01T00:00:00Z'),
    })
    spyOn(databaseModule, 'fetchAgentFromDatabase').mockResolvedValue(null)
    spyOn(databaseModule, 'startAgentRun').mockResolvedValue('run-1')
    spyOn(databaseModule, 'finishAgentRun').mockResolvedValue(undefined)
    spyOn(databaseModule, 'addAgentStep').mockResolvedValue('step-1')

    const controller = new AbortController()
    let observedSignal: AbortSignal | undefined
    const customTool = getCustomToolDefinition({
      toolName: 'observe_signal',
      inputSchema: z.object({}),
      description: 'Observes the run abort signal',
      execute: async (_input, context) => {
        observedSignal = context?.signal
        expect(observedSignal).toBeDefined()
        expect(observedSignal!.aborted).toBe(false)
        if (mode === 'cancelled') {
          controller.abort(new Error('cancel active custom tool'))
          expect(observedSignal!.aborted).toBe(true)
          expect(observedSignal!.reason.message).toBe('cancel active custom tool')
        }
        return [{ type: 'json', value: { ok: true } }]
      },
    })

    spyOn(mainPromptModule, 'callMainPrompt').mockImplementation(
      async (params: Parameters<typeof mainPromptModule.callMainPrompt>[0]) => {
        const { sendAction, promptId } = params
        const callback = await beginSdkCallback(params)
        const sessionState = callback.sessionState

        await callback.request({
          userInputId: promptId,
          toolName: 'observe_signal',
          input: {},
        })

        await sendAction({
          action: {
            type: 'prompt-response',
            promptId,
            sessionState,
            output: {
              type: 'lastMessage',
              value: [],
            },
          },
        })

        return {
          sessionState,
          output: {
            type: 'lastMessage' as const,
            value: [],
          },
        }
      },
    )

    const client = new OpenbuffClient({
      ...fixture.options,
      customToolDefinitions: [customTool],
    })

    const result = await client.run({
      agent: 'base2',
      prompt: 'use custom tool',
      signal: controller.signal,
    })

    expect(result.output.type).toBe(mode === 'cancelled' ? 'error' : 'lastMessage')
    expect(observedSignal).toBeDefined()
    expect(observedSignal!.aborted).toBe(true)
  })

  it('repairs malformed string input at direct SDK tool dispatch', async () => {
    spyOn(databaseModule, 'getUserInfoFromApiKey').mockResolvedValue({
      id: 'user-123',
      email: 'test@example.com',
      discord_id: null,
      stripe_customer_id: null,
      banned: false,
      created_at: new Date('2024-01-01T00:00:00Z'),
    })
    spyOn(databaseModule, 'fetchAgentFromDatabase').mockResolvedValue(null)
    spyOn(databaseModule, 'startAgentRun').mockResolvedValue('run-1')
    spyOn(databaseModule, 'finishAgentRun').mockResolvedValue(undefined)
    spyOn(databaseModule, 'addAgentStep').mockResolvedValue('step-1')

    let observedInput: unknown
    const customTool = getCustomToolDefinition({
      toolName: 'inspect_input',
      inputSchema: z.object({ query: z.string(), note: z.string() }),
      description: 'Inspects normalized input',
      execute: async (input) => {
        observedInput = input
        return [{ type: 'json', value: { ok: true } }]
      },
    })

    spyOn(mainPromptModule, 'callMainPrompt').mockImplementation(
      async (params: Parameters<typeof mainPromptModule.callMainPrompt>[0]) => {
        const { sendAction, promptId } = params
        const callback = await beginSdkCallback(params)
        const sessionState = callback.sessionState

        await callback.request({
          userInputId: promptId,
          toolName: 'inspect_input',
          input: '{"query":"garden",,"note":"a,,b"}' as any,
        })
        await sendAction({
          action: {
            type: 'prompt-response',
            promptId,
            sessionState,
            output: { type: 'lastMessage', value: [] },
          },
        })

        return {
          sessionState,
          output: { type: 'lastMessage' as const, value: [] },
        }
      },
    )

    const client = new OpenbuffClient({
      ...fixture.options,
      customToolDefinitions: [customTool],
    })
    await client.run({ agent: 'base2', prompt: 'use custom tool' })

    expect(observedInput).toEqual({ query: 'garden', note: 'a,,b' })
  })

  it.each(['completed', 'cancelled'] as const)('passes run cancellation to MCP tool execution options: %s', async mode => {
    spyOn(databaseModule, 'getUserInfoFromApiKey').mockResolvedValue({
      id: 'user-123',
      email: 'test@example.com',
      discord_id: null,
      stripe_customer_id: null,
      banned: false,
      created_at: new Date('2024-01-01T00:00:00Z'),
    })
    spyOn(databaseModule, 'fetchAgentFromDatabase').mockResolvedValue(null)
    spyOn(databaseModule, 'startAgentRun').mockResolvedValue('run-1')
    spyOn(databaseModule, 'finishAgentRun').mockResolvedValue(undefined)
    spyOn(databaseModule, 'addAgentStep').mockResolvedValue('step-1')

    const controller = new AbortController()
    const mcpConfig: MCPConfig = {
      type: 'stdio',
      command: 'fake-mcp-server',
      args: [],
      env: {},
    }
    let observedSignal: AbortSignal | undefined

    mcpClientModule.markMCPConfigOrigin(mcpConfig, 'project')
    spyOn(mcpClientModule, 'getMediatedMCPClient').mockImplementation(async (_captured, options) => ({
      id: 'mcp-client-id',
      generation: 1,
      listToolCatalog: async () => ({ kind: 'mcp_tool_catalog', schemaVersion: 1, generation: 1,
        complete: true, incompleteReasons: [], tools: [{ name: 'mcp_tool', description: 'Owned cancellation fixture', inputSchema: { type: 'object' } }] }),
      callTool: async (_params, _schema, callOptions) => {
        observedSignal = callOptions?.signal
        expect(observedSignal).toBeDefined()
        expect(observedSignal!.aborted).toBe(false)
        expect(options.signal?.aborted).toBe(false)
        if (mode === 'cancelled') {
          controller.abort(new Error('cancel active MCP tool'))
          expect(observedSignal!.aborted).toBe(true)
          expect(options.signal?.aborted).toBe(true)
          expect(observedSignal!.reason.message).toBe('cancel active MCP tool')
        }
        return [{ type: 'json', value: { ok: true } }]
      },
      release() {},
    }))

    spyOn(mainPromptModule, 'callMainPrompt').mockImplementation(
      async (params: Parameters<typeof mainPromptModule.callMainPrompt>[0]) => {
        const { requestToolCall, requestMcpToolData, sendAction, promptId } = params
        const callback = await beginSdkCallback(params)
        const sessionState = callback.sessionState
        const template = sessionState.fileContext.agentTemplates?.['events-mcp-fixture']
        const attached = template?.mcpServers.fixture
        const reference = template?.mcpServerReferences?.fixture
        if (!attached || !reference) throw new Error('The SDK did not bind the explicitly selected MCP peer')
        const catalog = await requestMcpToolData({
          mcpConfig: attached, mcpReference: reference, mcpAgentId: 'events-mcp-fixture', mcpServerName: 'fixture',
          toolNames: ['mcp_tool'], signal: params.signal,
          executionActor: { rootRunId: callback.runId, runId: callback.runId, agentId: callback.agentId },
        })
        if (Array.isArray(catalog) || catalog.generation == null) throw new Error('Missing the selected fixture catalog generation')
        await requestToolCall({
          ...await callback.prepare({ toolName: 'fixture__mcp_tool', input: { value: 'hello' } }),
          mcpConfig: attached, mcpReference: reference, mcpAgentId: 'events-mcp-fixture',
          mcpServerName: 'fixture', mcpCatalogGeneration: catalog.generation,
        })

        await sendAction({
          action: {
            type: 'prompt-response',
            promptId,
            sessionState,
            output: {
              type: 'lastMessage',
              value: [],
            },
          },
        })

        return {
          sessionState,
          output: {
            type: 'lastMessage' as const,
            value: [],
          },
        }
      },
    )

    const client = new OpenbuffClient({
      ...fixture.options,
      agentDefinitions: [{ id: 'events-mcp-fixture', displayName: 'MCP cancellation fixture',
        mcpServers: { fixture: mcpConfig }, toolNames: ['fixture/mcp_tool'] }],
    })

    const result = await client.run({
      agent: 'events-mcp-fixture',
      prompt: 'use mcp tool',
      signal: controller.signal,
    })

    expect(result.output.type).toBe(mode === 'cancelled' ? 'error' : 'lastMessage')
    expect(observedSignal).toBeDefined()
    expect(observedSignal!.aborted).toBe(true)
  })

  it('streams subagent start/finish once and forwards subagent chunks to handleStreamChunk', async () => {
    spyOn(databaseModule, 'getUserInfoFromApiKey').mockResolvedValue({
      id: 'user-123',
      email: 'test@example.com',
      discord_id: null,
      stripe_customer_id: null,
      banned: false,
      created_at: new Date('2024-01-01T00:00:00Z'),
    })
    spyOn(databaseModule, 'fetchAgentFromDatabase').mockResolvedValue(null)
    spyOn(databaseModule, 'startAgentRun').mockResolvedValue('run-1')
    spyOn(databaseModule, 'finishAgentRun').mockResolvedValue(undefined)
    spyOn(databaseModule, 'addAgentStep').mockResolvedValue('step-1')

    spyOn(mainPromptModule, 'callMainPrompt').mockImplementation(
      async (params: Parameters<typeof mainPromptModule.callMainPrompt>[0]) => {
        const { sendAction, action: promptAction, promptId } = params
        const callback = await beginSdkCallback(params)
        const sessionState = callback.sessionState

        await sendAction({
          action: {
            type: 'response-chunk',
            userInputId: promptId,
            chunk: {
              type: 'subagent_start',
              agentId: 'sub-1',
              agentType: 'commander',
              displayName: 'Commander',
              onlyChild: true,
              parentAgentId: 'main-agent',
              prompt: promptAction.prompt,
              params: promptAction.promptParams,
            },
          },
        })

        await sendAction({
          action: {
            type: 'subagent-response-chunk',
            userInputId: promptId,
            agentId: 'sub-1',
            agentType: 'commander',
            chunk: 'hello from subagent',
          },
        })

        await sendAction({
          action: {
            type: 'response-chunk',
            userInputId: promptId,
            chunk: {
              type: 'subagent_finish',
              agentId: 'sub-1',
              agentType: 'commander',
              displayName: 'Commander',
              onlyChild: true,
              parentAgentId: 'main-agent',
              prompt: promptAction.prompt,
              params: promptAction.promptParams,
            },
          },
        })

        await sendAction({ action: { type: 'response-chunk', userInputId: promptId, chunk: {
          type: 'subagent_result', agentId: 'sub-1', agentType: 'commander', displayName: 'Commander',
          parentAgentId: 'main-agent', spawnToolCallId: 'spawn-fixture', spawnIndex: 0,
          agentReceipt: buildRuntimeAgentReceipt({ agentType: 'commander', agentId: 'sub-1',
            output: { type: 'structuredOutput', value: { summary: 'Final child report.\n\nMultiline details.' } } }),
        } } })

        await sendAction({
          action: {
            type: 'prompt-response',
            promptId,
            sessionState,
            output: {
              type: 'lastMessage',
              value: [],
            },
          },
        })

        return {
          sessionState,
          output: {
            type: 'lastMessage' as const,
            value: [],
          },
        }
      },
    )

    type StreamChunk = Parameters<
      NonNullable<OpenbuffClientOptions['handleStreamChunk']>
    >[0]

    const events: PrintModeEvent[] = []
    const streamChunks: StreamChunk[] = []
    const callbackOrder: string[] = []

    const client = new OpenbuffClient({
      ...fixture.options,
    })

    const result = await client.run({
      agent: 'base2',
      prompt: 'hello world',
      handleEvent: async (event) => {
        callbackOrder.push(`event:${event.type}:start`)
        if (event.type === 'subagent_start') {
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
        events.push(event)
        callbackOrder.push(`event:${event.type}:end`)
      },
      handleStreamChunk: async (chunk) => {
        callbackOrder.push('chunk:start')
        await Promise.resolve()
        streamChunks.push(chunk)
        callbackOrder.push('chunk:end')
      },
    })

    expect(
      events.filter((e) => e.type === 'subagent_start').map((e) => e.agentId),
    ).toEqual(['sub-1'])
    expect(
      events.filter((e) => e.type === 'subagent_finish').map((e) => e.agentId),
    ).toEqual(['sub-1'])

    expect(streamChunks).toEqual([
      {
        type: 'subagent_chunk',
        agentId: 'sub-1',
        agentType: 'commander',
        chunk: 'hello from subagent',
      },
    ])

    expect(result.output.type).toBe('lastMessage')
    expect(callbackOrder).toEqual([
      'event:subagent_start:start',
      'event:subagent_start:end',
      'chunk:start',
      'chunk:end',
      'event:subagent_finish:start',
      'event:subagent_finish:end',
      'event:subagent_result:start',
      'event:subagent_result:end',
    ])
    expect(events.find((e) => e.type === 'subagent_result')).toMatchObject({
      agentId: 'sub-1', spawnToolCallId: 'spawn-fixture', spawnIndex: 0,
      agentReceipt: { status: 'completed', output: { type: 'structuredOutput', value: { summary: 'Final child report.\n\nMultiline details.' } } },
    })
  })

  it('forwards subagent reasoning chunks as reasoning_chunk events (and keeps plain chunks as subagent_chunk)', async () => {
    spyOn(databaseModule, 'getUserInfoFromApiKey').mockResolvedValue({
      id: 'user-123',
      email: 'test@example.com',
      discord_id: null,
      stripe_customer_id: null,
      banned: false,
      created_at: new Date('2024-01-01T00:00:00Z'),
    })
    spyOn(databaseModule, 'fetchAgentFromDatabase').mockResolvedValue(null)
    spyOn(databaseModule, 'startAgentRun').mockResolvedValue('run-1')
    spyOn(databaseModule, 'finishAgentRun').mockResolvedValue(undefined)
    spyOn(databaseModule, 'addAgentStep').mockResolvedValue('step-1')

    spyOn(mainPromptModule, 'callMainPrompt').mockImplementation(
      async (params: Parameters<typeof mainPromptModule.callMainPrompt>[0]) => {
        const { sendAction, action: promptAction, promptId } = params
        const callback = await beginSdkCallback(params)
        const sessionState = callback.sessionState

        // A reasoning chunk WITHOUT ancestorRunIds: must still reach
        // handleStreamChunk as reasoning_chunk (missing ids fall back to []).
        await sendAction({
          action: {
            type: 'subagent-response-chunk',
            userInputId: promptId,
            agentId: 'sub-1',
            agentType: 'commander',
            chunk: 'thinking part one',
            chunkKind: 'reasoning',
          },
        })

        // A reasoning chunk WITH ancestorRunIds: must carry the chain
        // verbatim onto the reasoning_chunk event.
        await sendAction({
          action: {
            type: 'subagent-response-chunk',
            userInputId: promptId,
            agentId: 'sub-1',
            agentType: 'commander',
            chunk: 'thinking part two',
            chunkKind: 'reasoning',
            ancestorRunIds: ['run-parent', 'run-child'],
          },
        })

        // No chunkKind: the existing subagent_chunk text semantics are
        // unchanged.
        await sendAction({
          action: {
            type: 'subagent-response-chunk',
            userInputId: promptId,
            agentId: 'sub-1',
            agentType: 'commander',
            chunk: 'plain text from subagent',
          },
        })

        await sendAction({
          action: {
            type: 'prompt-response',
            promptId,
            sessionState,
            output: {
              type: 'lastMessage',
              value: [],
            },
          },
        })

        return {
          sessionState,
          output: {
            type: 'lastMessage' as const,
            value: [],
          },
        }
      },
    )

    type StreamChunk = Parameters<
      NonNullable<OpenbuffClientOptions['handleStreamChunk']>
    >[0]

    const streamChunks: StreamChunk[] = []

    const client = new OpenbuffClient({
      ...fixture.options,
    })

    const result = await client.run({
      agent: 'base2',
      prompt: 'hello world',
      handleStreamChunk: async (chunk) => {
        streamChunks.push(chunk)
      },
    })

    expect(streamChunks).toEqual([
      {
        type: 'reasoning_chunk',
        agentId: 'sub-1',
        ancestorRunIds: [],
        chunk: 'thinking part one',
      },
      {
        type: 'reasoning_chunk',
        agentId: 'sub-1',
        ancestorRunIds: ['run-parent', 'run-child'],
        chunk: 'thinking part two',
      },
      {
        type: 'subagent_chunk',
        agentId: 'sub-1',
        agentType: 'commander',
        chunk: 'plain text from subagent',
      },
    ])

    expect(result.output.type).toBe('lastMessage')
  })
})
