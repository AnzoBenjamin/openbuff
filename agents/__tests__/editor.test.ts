import { describe, test, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { applyPatch } from 'diff'
import { editTransactionParams } from '@codebuff/common/tools/params/tool/edit-transaction'
import { readFilesParams } from '@codebuff/common/tools/params/tool/read-files'
import { readFilesResultV1Schema } from '@codebuff/common/tools/results/filesystem'
import { handleEditTransaction } from '@codebuff/agent-runtime/tools/handlers/tool/edit-transaction'
import { handleReadFiles } from '@codebuff/agent-runtime/tools/handlers/tool/read-files'
import {
  buildReadFilesResponseV1,
  confirmedMutationOutput,
  createFileProcessingState,
  defaultTestHandlerAuthority,
  defaultTestAuthorityScope,
} from '@codebuff/agent-runtime/__tests__/read-files-edit-state-fixtures'

import editor, { createCodeEditor } from '../editor/editor'
import repairEditor from '../editor/repair-editor'
import { extractInlineFunctionSource } from './helpers/extract-inline-function-source'

import type { AgentState } from '../types/agent-definition'

describe('editor agent', () => {
  test('editor and repair-editor declare an explicit output token ceiling', () => {
    // Without an explicit ceiling, provider defaults (the Anthropic path
    // defaults to ~4k output tokens) truncate large multi-edit
    // edit_transaction payloads mid-JSON before the editor can finish. 32k
    // still truncated the largest multi-file transactions plus the think-tag
    // preamble, so the ceiling is the opus-4.7 output maximum.
    expect(createCodeEditor({ model: 'opus' }).maxOutputTokens).toBe(64000)
    expect(editor.maxOutputTokens).toBe(64000)
    expect(repairEditor.maxOutputTokens).toBe(64000)
  })

  const withCommittedReceipt = (value: any) => {
    const receiptId = `${value.operationId}:receipt`
    return {
      ...value,
      receiptId,
      authorityReceipt: {
        kind: 'commit_receipt',
        version: 1,
        receiptId,
        operationId: value.operationId,
        callId: `${value.operationId}:call`,
        authorityTier: value.authorityTier,
        status: 'committed',
        actions: value.actions.map((action: any) => ({
          ...action,
          status: 'committed',
        })),
        finalHashes: Object.fromEntries(
          value.actions.map((action: any) => [
            action.action === 'move' ? action.destinationPath : action.path,
            action.afterHash,
          ]),
        ),
      },
    }
  }
  // Shared no-op logger so each handleSteps test can pass a silent logger
  // without re-declaring the same literal.
  const noopLogger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  }
  const createMockAgentState = (messageHistory: any[] = []): AgentState => ({
    agentId: 'editor-test',
    runId: 'test-run',
    parentId: undefined,
    messageHistory,
    output: undefined,
    systemPrompt: '',
    toolDefinitions: {},
    contextTokenCount: 0,
  })

  describe('default editor definition', () => {
    test('has correct id', () => {
      expect(editor.id).toBe('editor')
    })

    test('has display name', () => {
      expect(editor.displayName).toBe('Code Editor')
    })

    test('uses opus model by default', () => {
      expect(editor.model).toBe('anthropic/claude-opus-4.7')
    })

    test('has output mode set to structured_output', () => {
      expect(editor.outputMode).toBe('structured_output')
    })

    test('does not include parent message history', () => {
      expect(editor.includeMessageHistory).toBe(false)
    })

    test('does not inherit parent system prompt orchestration duties', () => {
      expect(editor.inheritParentSystemPrompt).toBe(false)
    })

    test('documents structured implementation briefs', () => {
      expect(editor.spawnerPrompt).toContain(
        'compact, self-contained implementation brief',
      )
      expect(editor.spawnerPrompt).toContain('requirements, target files')
      expect(editor.spawnerPrompt).toContain(
        'Do not include validation commands',
      )
      expect(editor.spawnerPrompt).not.toContain(
        'expected validation, and risks',
      )
      expect(editor.spawnerPrompt).not.toContain(
        'inherits the context of the entire conversation',
      )
      expect(editor.instructionsPrompt).toContain(
        "Treat the spawn prompt's implementation-scoped requirements",
      )
      expect(editor.instructionsPrompt).toContain(
        'Treat changed tests as first-class review targets',
      )
      expect(editor.instructionsPrompt).toContain(
        'report missing coverage only when no covering test exists',
      )
      expect(editor.instructionsPrompt).toContain(
        'Do not perform or attempt parent-orchestrator responsibilities',
      )
      expect(editor.instructionsPrompt).toContain('You cannot run validation')
      expect(editor.instructionsPrompt).toContain(
        'shell-based cleanup/deletion',
      )
      expect(editor.instructionsPrompt).toContain(
        'parent responsibilities after you return',
      )
      expect(editor.instructionsPrompt).toContain('If edit_transaction rejects preflight')
      expect(editor.instructionsPrompt).toContain('a line range is not whole-file authority')
      expect(editor.instructionsPrompt).not.toContain('cap.v3')
      expect(editor.instructionsPrompt).toContain(
        'rebuild the whole related transaction',
      )
      expect(editor.instructionsPrompt).toContain(
        'Never use ultra-broad anchors',
      )
      expect(editor.instructionsPrompt).toContain('many occurrences')
      expect(editor.instructionsPrompt).toContain('Do not create scratch')
      expect(editor.instructionsPrompt).toContain('Code Craftsmanship')
      expect(editor.instructionsPrompt).not.toContain(
        'run configured validation hooks',
      )
      expect(editor.instructionsPrompt).not.toContain('Spawn a code-reviewer')
      expect(editor.instructionsPrompt).not.toContain('git push')
      expect(editor.instructionsPrompt).not.toContain('basher')
    })

    test('has correct tool names', () => {
      expect(editor.toolNames).toEqual([
        'read_files',
        'read_outline',
        'edit_transaction',
      ])
      expect(editor.programmaticToolNames).toEqual(['set_output'])
      expect(editor.toolNames).not.toContain('set_output')
      expect(editor.toolNames).not.toContain('write_file')
      expect(editor.toolNames).not.toContain('str_replace')
      expect(editor.toolNames).not.toContain('replace_range')
      expect(editor.toolNames).not.toContain('rewrite_symbol')
      expect(editor.toolNames).not.toContain('read_slices')
    })
  })

  describe('createCodeEditor', () => {
    test('creates opus editor by default', () => {
      const opusEditor = createCodeEditor({ model: 'opus' })
      expect(opusEditor.model).toBe('anthropic/claude-opus-4.7')
    })

    test('creates gpt-5 editor', () => {
      const gpt5Editor = createCodeEditor({ model: 'gpt-5' })
      expect(gpt5Editor.model).toBe('openai/gpt-5.3')
    })

    test('creates glm editor', () => {
      const glmEditor = createCodeEditor({ model: 'glm' })
      expect(glmEditor.model).toBe('z-ai/glm-4.7')
    })

    test('creates kimi editor', () => {
      const kimiEditor = createCodeEditor({ model: 'kimi' })
      expect(kimiEditor.model).toBe('moonshotai/kimi-k2.6')
    })

    test('creates deepseek editor', () => {
      const deepseekEditor = createCodeEditor({ model: 'deepseek' })
      expect(deepseekEditor.model).toBe('deepseek/deepseek-v4-pro')
    })

    test('creates minimax editor', () => {
      const minimaxEditor = createCodeEditor({ model: 'minimax' })
      expect(minimaxEditor.model).toBe('minimax/minimax-m2.7')
    })

    test('non-opus editors do not include think tags in instructions', () => {
      for (const model of [
        'gpt-5',
        'glm',
        'kimi',
        'deepseek',
        'minimax',
      ] as const) {
        const codeEditor = createCodeEditor({ model })
        expect(codeEditor.instructionsPrompt).not.toContain('<think>')
        expect(codeEditor.instructionsPrompt).not.toContain('</think>')
      }
    })

    test('opus editor includes think tags in instructions', () => {
      const opusEditor = createCodeEditor({ model: 'opus' })
      expect(opusEditor.instructionsPrompt).toContain('<think>')
      expect(opusEditor.instructionsPrompt).toContain('</think>')
    })

    test('cheap variants include recovery guidance in instructions', () => {
      for (const model of [
        'gpt-5',
        'glm',
        'kimi',
        'deepseek',
        'minimax',
      ] as const) {
        const codeEditor = createCodeEditor({ model })
        expect(codeEditor.instructionsPrompt).toContain('Recovery guidance:')
        expect(codeEditor.instructionsPrompt).toContain(
          'return status "blocked" with a precise blockedReason and unresolved note',
        )
      }
    })

    test('opus editor does not include recovery guidance in instructions', () => {
      const opusEditor = createCodeEditor({ model: 'opus' })
      expect(opusEditor.instructionsPrompt).not.toContain('Recovery guidance:')
    })

    test('all variants have same base properties', () => {
      const opusEditor = createCodeEditor({ model: 'opus' })
      const gpt5Editor = createCodeEditor({ model: 'gpt-5' })
      const glmEditor = createCodeEditor({ model: 'glm' })

      expect(opusEditor.displayName).toBe(gpt5Editor.displayName)
      expect(gpt5Editor.displayName).toBe(glmEditor.displayName)
      expect(opusEditor.outputMode).toBe(gpt5Editor.outputMode)
      expect(gpt5Editor.outputMode).toBe(glmEditor.outputMode)
      expect(opusEditor.toolNames).toEqual(gpt5Editor.toolNames)
      expect(gpt5Editor.toolNames).toEqual(glmEditor.toolNames)
    })
  })

  describe('instructions prompt', () => {
    test('contains str_replace format example', () => {
      expect(editor.instructionsPrompt).toContain('str_replace')
      expect(editor.instructionsPrompt).toContain('replacements')
      expect(editor.instructionsPrompt).toContain('"oldString"')
      expect(editor.instructionsPrompt).toContain('"newString"')
      expect(editor.instructionsPrompt).not.toContain('    },\n  ]')
    })

    test('explains edit intents, mixed-mode constraints, and post-edit reuse', () => {
      expect(editor.instructionsPrompt).toContain(
        'default to str_replace for localized exact edits',
      )
      expect(editor.instructionsPrompt).toContain(
        'use rewrite_symbol only when replacing a complete',
      )
      expect(editor.instructionsPrompt).toContain(
        'use replace_range for an authenticated range returned directly',
      )
      expect(editor.instructionsPrompt).toContain(
        'original spans are disjoint and provenance maps unambiguously',
      )
      expect(editor.instructionsPrompt).toContain(
        "action's post-edit editAnchor.readCapability",
      )
      expect(editor.instructionsPrompt).toContain(
        'automatic confirmed whole-file authorization',
      )
      expect(editor.instructionsPrompt).toContain(
        'Re-read only when you need a different region',
      )
      expect(editor.instructionsPrompt).toContain(
        'action anchor is missing or oversized',
      )
      expect(editor.instructionsPrompt).not.toContain(
        're-read the region before the next edit',
      )
    })

    test('contains replace_range guidance and format example', () => {
      expect(editor.instructionsPrompt).toContain('replace_range')
      expect(editor.instructionsPrompt).toContain('editAnchor.readCapability')
      expect(editor.instructionsPrompt).toContain('"type": "replace_range"')
      expect(editor.instructionsPrompt).toContain('"readCapability"')
      expect(editor.instructionsPrompt).not.toContain(
        '"cb_tool_name": "replace_range"',
      )
      expect(editor.instructionsPrompt).not.toContain('"expectedHash"')
      expect(editor.instructionsPrompt).toContain('"newContent"')
    })

    test('advertises whole overwrite only with a complete paths read', () => {
      expect(editor.instructionsPrompt).toContain(
        'write_file only for a necessary whole-file rewrite',
      )
      expect(editor.instructionsPrompt).toContain('using paths, not ranges')
    })

    test('read and edit examples use real capabilities and reject a full-span line token for overwrite', async () => {
      type Example = { cb_tool_name: string } & Record<string, unknown>
      const examples = Array.from(editor.instructionsPrompt!.matchAll(
        /<codebuff_tool_call>\s*(\{[\s\S]*?\})\s*<\/codebuff_tool_call>/g,
      ), ([, json]) => JSON.parse(json) as Example)
      expect(examples.map(({ cb_tool_name }) => cb_tool_name)).toEqual([
        'read_files', 'edit_transaction',
        'read_files', 'edit_transaction',
        'read_files', 'edit_transaction',
      ])

      const before: Record<string, string> = {
        'src/config.ts': 'export const timeout = 1000\n',
        'src/client.ts': 'export const client = true\n',
        'src/large-file.ts': '// context\n'.repeat(11) +
          'export function loadConfig() {\n  return { timeout: 1000 }\n}\n',
        'src/defaults.ts': '\uFEFFexport const timeout = 1000\r\n',
      }
      const after = {
        'src/config.ts': 'export const timeout = 1500\n',
        'src/client.ts': "import { timeout } from './config'\n\nexport const client = true\n",
        'src/large-file.ts': before['src/large-file.ts'].replace('1000', '1500'),
        'src/defaults.ts': 'export const timeout = 1500\n',
      }
      const verify = async (read: Example, edit: Example, refused = false) => {
        const fileProcessingState = createFileProcessingState()
        fileProcessingState.strictReadBeforeEdit = true
        const common = {
          ...defaultTestHandlerAuthority,
          previousToolCallFinished: Promise.resolve(),
          logger: noopLogger,
          requestOptionalFile: async ({ filePath }: { filePath: string }) => before[filePath] ?? null,
        }
        const { output: readOutput } = await handleReadFiles({
          ...common,
          toolCall: {
            toolCallId: 'editor-example-read',
            toolName: 'read_files',
            input: readFilesParams.inputSchema.parse(read),
          },
          fileProcessingState,
          requestFiles: async (input) => buildReadFilesResponseV1(input, (path) => before[path] ?? null),
        })
        const readResult = readFilesResultV1Schema.parse(readOutput[0]?.value)
        expect(readResult.status).toBe('ok')
        const anchor = 'editAnchor' in readResult.results[0] && readResult.results[0].editAnchor
        expect(anchor).toBeTruthy()
        if (!anchor) throw new Error('The example read must issue a capability')
        const hasLines = (read.ranges as unknown[] | undefined)?.length
        expect(anchor.rawBasis?.scope).toBe(hasLines ? 'lines' : 'whole')
        const editInput = JSON.parse(JSON.stringify(edit).replace(
          /CAPABILITY_FROM_THIS_(?:WHOLE|RANGE)_READ/g, anchor.readCapability,
        ))
        expect(editTransactionParams.providerInputSchema.safeParse(editInput).success).toBe(true)
        const input = editTransactionParams.inputSchema.parse(editInput)
        const applied: Record<string, string> = {}
        const explicit = input.edits.some((edit) => edit.type === 'write_file' || edit.type === 'replace_range')
        const { output } = await handleEditTransaction({
          ...common,
          toolCall: { toolCallId: 'editor-example-edit', toolName: 'edit_transaction', input },
          // Prove these explicit tokens work without relying on sticky authority.
          fileProcessingState: explicit ? { ...createFileProcessingState(), strictReadBeforeEdit: true } : fileProcessingState,
          requestClientToolCall: async (call) => {
            for (const change of call.input) {
              if (!('content' in change)) throw new Error('Expected a content edit')
              const next = change.type === 'file' ? change.content : applyPatch(before[change.path], change.content)
              if (next === false) throw new Error(`Could not apply example edit: ${change.path}`)
              applied[change.path] = next
            }
            return confirmedMutationOutput(call, applied, defaultTestAuthorityScope) as any
          },
        })
        if (refused) {
          expect(applied).toEqual({})
          expect(output[0]?.value).toMatchObject({
            errorMessage: expect.any(String),
            failures: [expect.objectContaining({
              errorMessage: expect.stringContaining('a range capability cannot authorize a whole-file overwrite'),
            })],
          })
          return
        }
        expect(output[0]?.value).not.toHaveProperty('errorMessage')
        expect(applied).toEqual(Object.fromEntries(input.edits.map(({ path }) => [
          path, after[path as keyof typeof after],
        ])))
      }

      for (let index = 0; index < examples.length; index += 2) {
        await verify(examples[index], examples[index + 1])
      }
      await verify({
        cb_tool_name: 'read_files', ranges: [{ path: 'src/defaults.ts', startLine: 1, endLine: 2 }],
      }, examples[5], true)
    })

    test('contains edit_transaction format example', () => {
      expect(editor.instructionsPrompt).toContain(
        '"cb_tool_name": "edit_transaction"',
      )
      expect(editor.instructionsPrompt).toContain('preflight together')
      expect(editor.instructionsPrompt).toContain('"edits"')
      expect(editor.instructionsPrompt).toContain('"type": "str_replace"')
      expect(editor.instructionsPrompt).toContain('"type": "structured"')
      expect(editor.instructionsPrompt).toContain('"oldString"')
      expect(editor.instructionsPrompt).toContain('"newString"')
      expect(editor.instructionsPrompt).toContain('insert_import')
    })

    test('contains codebuff_tool_call format', () => {
      expect(editor.instructionsPrompt).toContain('<codebuff_tool_call>')
      expect(editor.instructionsPrompt).toContain('</codebuff_tool_call>')
    })

    test('instructs not to call set_output', () => {
      expect(editor.instructionsPrompt).toContain('set_output')
      expect(editor.instructionsPrompt).toContain('should not be used')
    })

    test('mentions being an expert code editor', () => {
      expect(editor.instructionsPrompt).toContain('expert code editor')
    })

    test('mentions comprehensive changes', () => {
      expect(editor.instructionsPrompt).toContain(
        'Be complete and comprehensive',
      )
    })

    test('mentions project conventions', () => {
      expect(editor.instructionsPrompt).toContain(
        "Follow the project's conventions and patterns",
      )
    })
  })

  describe('spawner prompt', () => {
    test('describes the editor purpose', () => {
      expect(editor.spawnerPrompt).toContain('code changes')
    })

    test('requires an implementation-only spawn prompt', () => {
      expect(editor.spawnerPrompt).toContain('Spawn this agent with a compact')
      expect(editor.includeMessageHistory).toBe(false)
      expect(editor.spawnerPrompt).not.toContain(
        'Do not specify an input prompt',
      )
    })

    test('mentions reading files for target context', () => {
      expect(editor.spawnerPrompt).toContain(
        'read exact target files to recover missing or stale context',
      )
    })
  })

  describe('handleSteps', () => {
    test('yields STEP with initial state tracking', () => {
      const initialMessages = [
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      ]
      const mockAgentState = createMockAgentState(initialMessages)
      const mockLogger = noopLogger

      const generator = editor.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: {},
      })

      expect(generator.next().value).toBe('STEP')
    })

    test('captures new messages after STEP', () => {
      const initialMessages = [
        { role: 'user', content: [{ type: 'text', text: 'Initial' }] },
      ]
      const mockAgentState = createMockAgentState(initialMessages)
      const mockLogger = noopLogger

      const generator = editor.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: {},
      })

      generator.next()

      const updatedState = createMockAgentState([
        ...initialMessages,
        { role: 'assistant', content: [{ type: 'text', text: 'Response' }] },
      ])

      const result = generator.next({
        agentState: updatedState,
        toolResult: undefined,
        stepsComplete: true,
      })

      const toolCall = result.value as unknown as {
        toolName: string
        input: { output: { messages: any[] } }
      }
      expect(toolCall.toolName).toBe('set_output')
      expect(toolCall.input.output.messages).toHaveLength(1)
      expect(toolCall.input.output.messages[0].role).toBe('assistant')
    })

    test('returns only new messages in output', () => {
      const initialMessages = [
        { role: 'user', content: [{ type: 'text', text: 'Message 1' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Response 1' }] },
      ]
      const mockAgentState = createMockAgentState(initialMessages)
      const mockLogger = noopLogger

      const generator = editor.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: {},
      })

      generator.next()

      const updatedState = createMockAgentState([
        ...initialMessages,
        { role: 'user', content: [{ type: 'text', text: 'Message 2' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Response 2' }] },
        { role: 'user', content: [{ type: 'text', text: 'Message 3' }] },
      ])

      const result = generator.next({
        agentState: updatedState,
        toolResult: undefined,
        stepsComplete: true,
      })

      const toolCall = result.value as unknown as {
        input: { output: { messages: any[] } }
      }
      expect(toolCall.input.output.messages).toHaveLength(3)
      expect(toolCall.input.output.messages[0].content[0].text).toBe(
        'Message 2',
      )
    })

    test('handleSteps can be serialized for sandbox execution', () => {
      const handleStepsString = editor.handleSteps!.toString()
      expect(handleStepsString).toMatch(/^function\*\s*\(/)

      const isolatedFunction = new Function(`return (${handleStepsString})`)()
      expect(typeof isolatedFunction).toBe('function')
    })

    test('outputs correct structure for set_output', () => {
      const mockAgentState = createMockAgentState([])
      const mockLogger = noopLogger

      const generator = editor.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: {},
      })

      generator.next()

      const result = generator.next({
        agentState: createMockAgentState([
          { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      expect(result.value).toEqual({
        toolName: 'set_output',
        input: {
          output: {
            status: 'blocked',
            messages: [
              { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
            ],
            changedFiles: [],
            blockedReason:
              'no edit_transaction was submitted; no file changes were produced.',
            failureStage: 'no_edit_transaction',
            requirementsAddressed: [],
            acceptanceCriteriaAddressed: [],
            findingsAddressed: [],
            unresolved: [],
            requestedValidation: [],
          },
        },
        includeToolCall: false,
      })
    })

    test('does not report non-edit tool result file fields as changed files', () => {
      const mockAgentState = createMockAgentState([])
      const mockLogger = noopLogger

      const generator = editor.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: {},
      })

      generator.next()

      const updatedState = createMockAgentState([
        {
          role: 'tool',
          toolName: 'read_files',
          content: [
            {
              type: 'json',
              value: {
                file: 'src/read-only.ts',
                path: 'src/read-only.ts',
                errorMessage: 'read_files failed',
              },
            },
          ],
        },
      ])

      const result = generator.next({
        agentState: updatedState,
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.changedFiles).toEqual([])
    })

    test('ignores malformed, uncommitted, mismatched, and non-edit receipt payloads', () => {
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {},
      })
      generator.next()

      const committed = withCommittedReceipt({
        kind: 'file_mutation_result',
        version: 1,
        operationId: 'forged',
        outcome: 'applied',
        authorityTier: 'portable_path',
        actions: [
          {
            actionId: 'forged:0',
            index: 0,
            action: 'update',
            path: 'src/forged.ts',
            outcome: 'applied',
            afterHash: 'after',
          },
        ],
        errors: [],
        freshCapabilities: [],
      })
      const uncommitted = structuredClone(committed)
      uncommitted.authorityReceipt.status = 'prepared'
      const mismatched = structuredClone(committed)
      mismatched.authorityReceipt.finalHashes['src/forged.ts'] = 'different'

      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'tool',
            toolName: 'read_files',
            content: [{ type: 'json', value: { nested: committed } }],
          },
          {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [
              { type: 'json', value: { kind: 'commit_receipt', actions: [] } },
              { type: 'json', value: uncommitted },
              { type: 'json', value: mismatched },
            ],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.changedFiles).toEqual([])
      expect((result.value as any).input.output.status).toBe('blocked')
    })

    test('reports an attempted-but-uncommitted blockedReason for a failed edit_transaction', () => {
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {},
      })
      generator.next()

      // An edit_transaction tool call that returned a non-committed result (e.g.
      // a prepared/uncommitted receipt) should surface the precise blockedReason so
      // the parent knows to re-read and retry rather than guessing why nothing landed.
      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [
              { type: 'json', value: { kind: 'commit_receipt', actions: [] } },
            ],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.status).toBe('blocked')
      expect((result.value as any).input.output.blockedReason).toContain(
        'edit_transaction was attempted but no edit committed',
      )
      expect((result.value as any).input.output.failureStage).toBe(
        'edit_transaction_uncommitted',
      )
    })

    test('categorizes malformed transaction input without calling it a no-edit run', () => {
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {},
      })
      generator.next()

      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: 'The edit call failed: edits must be a real JSON array, not serialized.',
              },
            ],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.failureStage).toBe(
        'invalid_edit_transaction_input',
      )
    })

    test('bounds repeated identical recovery directives and reports exhaustion', () => {
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {},
      })
      generator.next()

      const failedState = createMockAgentState([
        {
          role: 'tool',
          toolName: 'edit_transaction',
          content: [
            {
              type: 'json',
              value: {
                errorMessage: 'Atomic transaction aborted.',
                requiresFreshRead: true,
                errorCode: 'no_match',
                recovery: {
                  paths: ['src/live.ts', 'src/live.test.ts'],
                  preferredStrategy: 'replace_range',
                },
              },
            },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'I will retry.' }],
        },
      ])

      const recovery = generator.next({
        agentState: failedState,
        toolResult: undefined,
        stepsComplete: true,
      })
      expect(recovery.value).toEqual({
        toolName: 'add_message',
        input: {
          role: 'user',
          content: expect.stringContaining('<editor_recovery>'),
        },
        includeToolCall: false,
      })
      expect((recovery.value as any).input.content).toContain('src/live.ts')
      expect((recovery.value as any).input.content).toContain(
        'real JSON array',
      )

      expect(
        generator.next({
          agentState: failedState,
          toolResult: undefined,
          stepsComplete: false,
        }).value,
      ).toBe('STEP')

      // A second directive is allowed for a provider that stopped prematurely.
      const secondRecovery = generator.next({
        agentState: failedState,
        toolResult: undefined,
        stepsComplete: true,
      })
      expect((secondRecovery.value as any).toolName).toBe('add_message')
      expect((secondRecovery.value as any).input.content).toContain(
        '<editor_recovery>',
      )

      expect(
        generator.next({
          agentState: failedState,
          toolResult: undefined,
          stepsComplete: false,
        }).value,
      ).toBe('STEP')

      const thirdRecovery = generator.next({
        agentState: failedState,
        toolResult: undefined,
        stepsComplete: true,
      })
      expect((thirdRecovery.value as any).toolName).toBe('add_message')
      generator.next({ agentState: failedState, toolResult: undefined, stepsComplete: false })

      // The fourth identical continuation stops even without a step cap.
      const finalReceipt = generator.next({
        agentState: failedState,
        toolResult: undefined,
        stepsComplete: true,
      })
      expect((finalReceipt.value as any).input.output.failureStage).toBe(
        'edit_recovery_exhausted',
      )
      expect((finalReceipt.value as any).input.output.recovery).toEqual({
        paths: ['src/live.ts', 'src/live.test.ts'],
        preferredStrategy: 'replace_range',
        errorCode: 'no_match',
        attempts: 3,
      })
    })

    test('directs a retry after a successful required recovery read', () => {
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]), logger: noopLogger as any, params: {},
      })
      generator.next()
      const state = createMockAgentState([
        { role: 'tool', toolName: 'edit_transaction', content: [{ type: 'json', value: {
          requiresFreshRead: true, recovery: { paths: ['src/live.ts'] },
        } }] },
        { role: 'tool', toolName: 'read_files', content: [{ type: 'json', value: {
          results: [{ path: 'src/live.ts', status: 'ok', editAnchor: { readCapability: 'cap.v3.fresh' } }],
        } }] },
      ])
      const result = generator.next({ agentState: state, toolResult: undefined, stepsComplete: true })
      const directive = (result.value as any).input.content
      expect(directive).toContain('Required reads are complete or unnecessary')
      expect(directive).not.toContain('Read the exact current source for:')
    })

    test('does not require a read when structured recovery says it is unnecessary', () => {
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]), logger: noopLogger as any, params: {},
      })
      generator.next()
      const state = createMockAgentState([{ role: 'tool', toolName: 'edit_transaction', content: [{
        type: 'json', value: { recovery: { paths: ['src/live.ts'], requiresFreshRead: false } },
      }] }])
      const result = generator.next({ agentState: state, toolResult: undefined, stepsComplete: true })
      expect((result.value as any).input.content).toContain('Required reads are complete or unnecessary')
    })

    test('includes Attempted paths from extractAttemptedEditFiles in blockedReason', () => {
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {},
      })
      generator.next()

      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'assistant',
            content: [
              {
                type: 'tool-call',
                toolName: 'edit_transaction',
                input: {
                  edits: [{ type: 'str_replace', path: 'src/attempted.ts' }],
                },
              },
            ],
          },
          {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [
              { type: 'json', value: { kind: 'commit_receipt', actions: [] } },
            ],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.status).toBe('blocked')
      expect((result.value as any).input.output.blockedReason).toContain(
        'Attempted paths: src/attempted.ts',
      )
    })

    test('reports committed-but-unrecognized blockedReason when receipts commit without a correlated file', () => {
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {},
      })
      generator.next()

      const committed = withCommittedReceipt({
        kind: 'file_mutation_result',
        version: 1,
        operationId: 'blocked-reason-commit',
        outcome: 'applied',
        authorityTier: 'portable_path',
        actions: [
          {
            actionId: 'blocked:0',
            index: 0,
            action: 'update',
            path: 'src/blocked.ts',
            outcome: 'applied',
            afterHash: 'after',
          },
        ],
        errors: [],
        freshCapabilities: [],
      })
      // Break the finalHashes correlation so the committed receipt is not recognized
      // as a changed file; status stays blocked and the reason should indicate the
      // commit did not correlate to an edited file.
      committed.authorityReceipt.finalHashes['src/blocked.ts'] = 'different'

      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [{ type: 'json', value: committed }],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.status).toBe('blocked')
      expect((result.value as any).input.output.blockedReason).toContain(
        'committed but the change was not recognized as an edited file',
      )
    })

    test('reports committed-but-unrecognized blockedReason for a standalone commit_receipt', () => {
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {},
      })
      generator.next()

      // Seed a standalone commit_receipt whose finalHashes entry does NOT match the
      // action's afterHash, so the receipt is not recognized as a changed file and
      // the committed-but-unrecognized blockedReason resolves to the committed variant.
      const standaloneReceipt = {
        kind: 'commit_receipt',
        version: 1,
        receiptId: 'standalone-unrecognized',
        operationId: 'op-standalone-unrecognized',
        callId: 'call-standalone-unrecognized',
        authorityTier: 'conditional_commit',
        status: 'committed',
        actions: [
          {
            actionId: 'a1',
            index: 0,
            action: 'update',
            path: 'src/from-commit-receipt-unrecognized.ts',
            status: 'committed',
            beforeHash: 'before',
            afterHash: 'after',
          },
        ],
        finalHashes: {
          'src/from-commit-receipt-unrecognized.ts': 'different',
        },
      }

      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [{ type: 'json', value: standaloneReceipt }],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.status).toBe('blocked')
      expect((result.value as any).input.output.blockedReason).toContain(
        'committed but the change was not recognized as an edited file',
      )
    })

    test('does not attach blockedReason when status is completed', () => {
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {},
      })
      generator.next()

      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [
              {
                type: 'json',
                value: withCommittedReceipt({
                  kind: 'file_mutation_result',
                  version: 1,
                  operationId: 'completed-reason',
                  outcome: 'applied',
                  authorityTier: 'portable_path',
                  actions: [
                    {
                      actionId: 'c0',
                      index: 0,
                      action: 'update',
                      path: 'src/done.ts',
                      outcome: 'applied',
                      afterHash: 'after',
                    },
                  ],
                  errors: [],
                  freshCapabilities: [],
                }),
              },
            ],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.status).toBe('completed')
      expect((result.value as any).input.output.blockedReason).toBeUndefined()
    })

    test('rejects receipts with missing authority fields or ambiguous action correlation', () => {
      const canonical = withCommittedReceipt({
        kind: 'file_mutation_result',
        version: 1,
        operationId: 'adversarial',
        outcome: 'applied',
        authorityTier: 'portable_path',
        actions: [
          {
            actionId: 'adversarial:0',
            index: 0,
            action: 'update',
            path: 'src/adversarial.ts',
            outcome: 'applied',
            afterHash: 'after',
          },
        ],
        errors: [],
        freshCapabilities: [],
      })
      const missingCallId = structuredClone(canonical)
      delete missingCallId.authorityReceipt.callId
      const missingAuthorityTier = structuredClone(canonical)
      delete missingAuthorityTier.authorityReceipt.authorityTier
      const duplicateIndex = structuredClone(canonical)
      duplicateIndex.authorityReceipt.actions.push({
        ...duplicateIndex.authorityReceipt.actions[0],
        actionId: 'adversarial:conflicting-index',
      })
      const duplicateActionId = structuredClone(canonical)
      duplicateActionId.authorityReceipt.actions.push({
        ...duplicateActionId.authorityReceipt.actions[0],
        index: 1,
      })

      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {},
      })
      generator.next()
      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [
              { type: 'json', value: missingCallId },
              { type: 'json', value: missingAuthorityTier },
              { type: 'json', value: duplicateIndex },
              { type: 'json', value: duplicateActionId },
            ],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.changedFiles).toEqual([])
      expect((result.value as any).input.output.status).toBe('blocked')
    })

    test('reports every updated path from a multi-action edit_transaction receipt', () => {
      const mockAgentState = createMockAgentState([])
      const mockLogger = noopLogger

      const generator = editor.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: {},
      })

      generator.next()

      const updatedState = createMockAgentState([
        {
          role: 'tool',
          toolName: 'edit_transaction',
          content: [
            {
              type: 'json',
              value: withCommittedReceipt({
                kind: 'file_mutation_result',
                version: 1,
                operationId: 'editor-multi',
                outcome: 'applied',
                authorityTier: 'portable_path',
                actions: [
                  {
                    actionId: 'a',
                    index: 0,
                    action: 'update',
                    path: 'src/from-apply-patch.ts',
                    outcome: 'applied',
                    beforeHash: 'before',
                    afterHash: 'after',
                  },
                  {
                    actionId: 'b',
                    index: 1,
                    action: 'update',
                    path: 'src/from-smart-patch.ts',
                    outcome: 'applied',
                    beforeHash: 'before',
                    afterHash: 'after',
                  },
                ],
                errors: [],
                freshCapabilities: [],
              }),
            },
          ],
        },
      ])

      const result = generator.next({
        agentState: updatedState,
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.changedFiles).toEqual([
        'src/from-apply-patch.ts',
        'src/from-smart-patch.ts',
      ])
    })

    test('reports changed files from a standalone commit_receipt artifact', () => {
      const mockAgentState = createMockAgentState([])
      const mockLogger = noopLogger

      const generator = editor.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: {},
      })

      generator.next()

      const updatedState = createMockAgentState([
        {
          role: 'tool',
          toolName: 'edit_transaction',
          content: [
            {
              type: 'json',
              value: {
                kind: 'commit_receipt',
                version: 1,
                receiptId: 'standalone-commit',
                operationId: 'op-standalone',
                callId: 'call-standalone',
                authorityTier: 'conditional_commit',
                status: 'committed',
                actions: [
                  {
                    actionId: 'a1',
                    index: 0,
                    action: 'update',
                    path: 'src/from-commit-receipt.ts',
                    status: 'committed',
                    beforeHash: 'before',
                    afterHash: 'after',
                  },
                ],
                finalHashes: {
                  'src/from-commit-receipt.ts': 'after',
                },
              },
            },
          ],
        },
      ])

      const result = generator.next({
        agentState: updatedState,
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.changedFiles).toEqual([
        'src/from-commit-receipt.ts',
      ])
      expect((result.value as any).input.output.status).toBe('completed')
    })

    test('reports the destination from a committed move receipt', () => {
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {},
      })
      generator.next()

      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [
              {
                type: 'json',
                value: withCommittedReceipt({
                  kind: 'file_mutation_result',
                  version: 1,
                  operationId: 'editor-move',
                  outcome: 'applied',
                  authorityTier: 'portable_path',
                  actions: [
                    {
                      actionId: 'move',
                      index: 0,
                      action: 'move',
                      path: 'src/old-name.ts',
                      destinationPath: 'src/new-name.ts',
                      outcome: 'applied',
                      beforeHash: 'before',
                      afterHash: 'after',
                    },
                  ],
                  errors: [],
                  freshCapabilities: [],
                }),
              },
            ],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.changedFiles).toEqual([
        'src/new-name.ts',
      ])
      expect((result.value as any).input.output.status).toBe('completed')
    })

    test('rejects move evidence with action or destination receipt mismatches', () => {
      const makeMoveResult = (operationId: string) =>
        withCommittedReceipt({
          kind: 'file_mutation_result',
          version: 1,
          operationId,
          outcome: 'applied',
          authorityTier: 'portable_path',
          actions: [
            {
              actionId: `${operationId}:0`,
              index: 0,
              action: 'move',
              path: `src/${operationId}-old.ts`,
              destinationPath: `src/${operationId}-new.ts`,
              outcome: 'applied',
              beforeHash: 'before',
              afterHash: 'after',
            },
          ],
          errors: [],
          freshCapabilities: [],
        })
      const actionMismatch = makeMoveResult('action-mismatch')
      actionMismatch.authorityReceipt.actions[0].action = 'update'
      const destinationMismatch = makeMoveResult('destination-mismatch')
      destinationMismatch.authorityReceipt.actions[0].destinationPath =
        'src/unauthorized-destination.ts'

      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {},
      })
      generator.next()
      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [
              { type: 'json', value: actionMismatch },
              { type: 'json', value: destinationMismatch },
            ],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.changedFiles).toEqual([])
      expect((result.value as any).input.output.status).toBe('blocked')
    })

    test('attests only handoff findings backed by committed edits', () => {
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {
          handoff: {
            findings: [
              {
                id: 'review-finding',
                files: ['src/finding.ts', 'src/finding.test.ts'],
              },
              {
                id: 'unrelated-finding',
                files: ['src/unrelated.ts'],
              },
            ],
          },
        },
      } as any)
      generator.next()

      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [
              {
                type: 'json',
                value: withCommittedReceipt({
                  kind: 'file_mutation_result',
                  version: 1,
                  operationId: 'unrelated-all-files',
                  outcome: 'applied',
                  authorityTier: 'portable_path',
                  actions: [
                    {
                      actionId: 'source',
                      index: 0,
                      action: 'update',
                      path: 'src/finding.ts',
                      outcome: 'applied',
                      afterHash: 'source-after',
                    },
                    {
                      actionId: 'test',
                      index: 1,
                      action: 'update',
                      path: 'src/finding.test.ts',
                      outcome: 'applied',
                      afterHash: 'test-after',
                    },
                  ],
                  errors: [],
                  freshCapabilities: [],
                }),
              },
            ],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.changedFiles).toEqual([
        'src/finding.ts',
        'src/finding.test.ts',
      ])
      expect((result.value as any).input.output.findingsAddressed).toEqual([
        'review-finding',
      ])
    })

    test.each(['complete', 'unresolved sibling', 'pending recovery'] as const)('repair-editor measures completion by findings, not every cited file (%s)', (scenario) => {
      const hasUnresolvedSibling = scenario === 'unresolved sibling'
      const hasPendingRecovery = scenario === 'pending recovery'
      const pendingPaths = hasUnresolvedSibling ? ['src/other.ts']
        : hasPendingRecovery ? ['src/supporting.ts'] : []
      const generator = repairEditor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        prompt: 'Repair the reviewer findings.\n\nTarget files\n- src/repaired.ts\n- src/supporting.ts',
        params: {
          handoff: {
            role: 'repair-editor',
            findings: [
              { id: 'repair-finding', files: ['src/repaired.ts', 'src/supporting.ts'] },
              ...(hasUnresolvedSibling ? [{ id: 'other-finding', files: ['src/other.ts'] }] : []),
            ],
          },
        },
      } as any)
      // A selective repair should let the model choose exact diagnostic reads,
      // rather than automatically reading every cited or writable companion.
      expect(generator.next().value).toBe('STEP')

      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [
              {
                type: 'json',
                value: withCommittedReceipt({
                  kind: 'file_mutation_result',
                  version: 1,
                  operationId: 'repair-finding',
                  outcome: 'applied',
                  authorityTier: 'portable_path',
                  actions: [
                    {
                      actionId: 'repair',
                      index: 0,
                      action: 'update',
                      path: 'src/repaired.ts',
                      outcome: 'applied',
                      afterHash: 'repaired-after',
                    },
                  ],
                  errors: [],
                  freshCapabilities: [],
                }),
              },
            ],
          },
          ...(hasPendingRecovery ? [{
            role: 'tool',
            toolName: 'edit_transaction',
            content: [{ type: 'json', value: {
              requiresFreshRead: true,
              errorCode: 'no_match',
              recovery: { paths: ['src/supporting.ts'] },
            } }],
          }] : []),
        ]),
        toolResult: undefined,
        stepsComplete: true,
        hitStepCap: hasPendingRecovery,
      })

      expect(result.value).toMatchObject({
        toolName: 'set_output',
        input: { output: {
          status: scenario === 'complete' ? 'completed' : 'partial',
          changedFiles: ['src/repaired.ts'],
          findingsAddressed: ['repair-finding'],
          findingOutcomes: [
            { id: 'repair-finding', status: 'edited' },
            ...(hasUnresolvedSibling ? [{ id: 'other-finding', status: 'unresolved' }] : []),
          ],
          unresolved: pendingPaths,
          targetFileProgress: { pendingTargetFiles: pendingPaths },
        } },
      })
      expect((result.value as any).input.output.mutationReceipts).toEqual([
        {
          operationId: 'repair-finding',
          receiptId: 'repair-finding:receipt',
          paths: ['src/repaired.ts'],
          actionIds: ['repair'],
        },
      ])
    })

    test('works with empty initial message history', () => {
      const mockAgentState = createMockAgentState([])
      const mockLogger = noopLogger

      const generator = editor.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: {},
      })

      generator.next()

      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'assistant',
            content: [{ type: 'text', text: 'First response' }],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      const toolCall = result.value as unknown as {
        input: { output: { messages: any[] } }
      }
      expect(toolCall.input.output.messages).toHaveLength(1)
    })

    test('excludes automatic target pre-read messages from output', () => {
      const initialState = createMockAgentState([])
      const generator = editor.handleSteps!({
        agentState: initialState,
        logger: noopLogger as any,
        params: {},
        prompt: ['Target files:', '- src/target.ts'].join('\n'),
      } as any)

      expect(generator.next().value).toEqual({
        toolName: 'read_files',
        input: { paths: ['src/target.ts'] },
      })

      const preReadMessages = [
        {
          role: 'assistant' as const,
          content: [
            {
              type: 'tool-call' as const,
              toolCallId: 'automatic-pre-read',
              toolName: 'read_files',
              input: { paths: ['src/target.ts'] },
            },
          ],
        },
        {
          role: 'tool' as const,
          toolCallId: 'automatic-pre-read',
          toolName: 'read_files',
          content: [
            {
              type: 'json' as const,
              value: { path: 'src/target.ts', content: 'entire source file' },
            },
          ],
        },
      ]
      const preReadState = createMockAgentState(preReadMessages)
      expect(
        generator.next({
          agentState: preReadState,
          toolResult: undefined,
          stepsComplete: false,
        }).value,
      ).toBe('STEP')

      const editorMessage = {
        role: 'assistant' as const,
        content: [
          { type: 'text' as const, text: 'Subsequent editor activity' },
        ],
      }
      const actionRequired = generator.next({
        agentState: createMockAgentState([...preReadMessages, editorMessage]),
        toolResult: undefined,
        stepsComplete: true,
      })
      expect((actionRequired.value as any).toolName).toBe('add_message')
      expect((actionRequired.value as any).input.content).toContain(
        '<editor_action_required>',
      )

      const controlMessage = {
        role: 'user' as const,
        content: (actionRequired.value as any).input.content,
      }
      expect(
        generator.next({
          agentState: createMockAgentState([
            ...preReadMessages,
            editorMessage,
            controlMessage,
          ]),
          toolResult: undefined,
          stepsComplete: false,
        }).value,
      ).toBe('STEP')

      // A second stepsComplete without edits still gets a retry, within the
      // no-edit retry budget.
      const secondActionRequired = generator.next({
        agentState: createMockAgentState([
          ...preReadMessages,
          editorMessage,
          controlMessage,
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })
      expect((secondActionRequired.value as any).toolName).toBe('add_message')
      expect((secondActionRequired.value as any).input.content).toContain(
        '<editor_action_required>',
      )

      expect(
        generator.next({
          agentState: createMockAgentState([
            ...preReadMessages,
            editorMessage,
            controlMessage,
          ]),
          toolResult: undefined,
          stepsComplete: false,
        }).value,
      ).toBe('STEP')

      // The receipt is reached only when the run stopped at the explicit step
      // cap (hitStepCap: true), which the generator must honor by breaking out
      // of the continuation loop.
      const result = generator.next({
        agentState: createMockAgentState([
          ...preReadMessages,
          editorMessage,
          controlMessage,
        ]),
        toolResult: undefined,
        stepsComplete: true,
        hitStepCap: true,
      })

      expect((result.value as any).input.output.messages).toEqual([
        editorMessage,
      ])
    })

    test('reports a blocked receipt after bounded completions without an edit', () => {
      const state = createMockAgentState([])
      const generator = editor.handleSteps!({
        agentState: state,
        logger: noopLogger as any,
        prompt: 'Target files:\n- src/target.ts',
        params: {},
      })
      expect(generator.next().value).toMatchObject({ toolName: 'read_files' })
      const stepResult = { agentState: state, toolResult: undefined, stepsComplete: true }
      expect(generator.next(stepResult).value).toBe('STEP')
      for (let attempt = 0; attempt < 3; attempt++) {
        expect(generator.next(stepResult).value).toMatchObject({ toolName: 'add_message' })
        expect(generator.next(stepResult).value).toBe('STEP')
      }
      expect(generator.next(stepResult).value).toMatchObject({
        toolName: 'set_output',
        input: { output: { status: 'blocked', failureStage: 'no_edit_transaction' } },
      })
    })

    describe('no-action convergence', () => {
      const path = 'src/target.ts'
      const source = 'export const limit = 2'
      const read = (call: number, content = source) => ({
        role: 'tool',
        toolName: 'read_files',
        toolCallId: `read-${call}`,
        content: [{
          type: 'json' as const,
          value: {
            kind: 'read_files_result',
            version: 1,
            results: [{
              selector: 'file',
              path,
              status: 'ok',
              complete: true,
              content,
              editAnchor: {
                startLine: 1,
                endLine: 1,
                contentHash: `hash:${content}`,
                readCapability: `cap.v4.fixture-${call}`,
              },
            }],
          },
        }],
      })
      const rejected = (call: number) => ({
        role: 'tool',
        toolName: 'edit_transaction',
        toolCallId: `edit-${call}`,
        content: [{
          type: 'json',
          value: {
            requiresFreshRead: true,
            errorCode: 'no_match',
            recovery: { paths: [path], preferredStrategy: 'replace_range' },
          },
        }],
      })
      const start = (preRead?: ReturnType<typeof read>, params = {}, additionalTarget?: string) => {
        let messages: unknown[] = []
        const handleSteps = new Function(
          `return (${editor.handleSteps!.toString()})`,
        )() as NonNullable<typeof editor.handleSteps>
        const generator = handleSteps({
          agentState: createMockAgentState(),
          logger: noopLogger as any,
          prompt: `Requirements:\n- Set the limit to 2\n\nTarget files:\n- ${path}${additionalTarget ? `\n- ${additionalTarget}` : ''}`,
          params,
        })
        const step = (stepsComplete: boolean, ...newMessages: unknown[]) => {
          messages = [...messages, ...newMessages]
          return generator.next({
            agentState: createMockAgentState(messages),
            toolResult: undefined,
            stepsComplete,
          }).value
        }
        const first = generator.next().value
        if (preRead || !('handoff' in params)) {
          expect(first).toMatchObject({ toolName: 'read_files' })
          expect(generator.next({
            agentState: createMockAgentState(messages),
            toolResult: preRead?.content,
            stepsComplete: false,
          }).value).toBe('STEP')
        } else {
          expect(first).toBe('STEP')
        }
        const resume = (directive: unknown) => {
          expect(directive).toMatchObject({ toolName: 'add_message' })
          const { input } = directive as { input: { content: string } }
          expect(step(false, { role: 'user', content: input.content })).toBe('STEP')
        }
        return { step, resume }
      }

      test('stops repeated identical read-only evidence across completion and in-progress steps', () => {
        const { step, resume } = start(read(0))
        expect(step(false, read(1))).toBe('STEP')
        resume(step(true, {
          role: 'assistant',
          content: [{ type: 'text', text: 'Looking at the file again.' }],
        }))
        expect(step(false, read(2))).toBe('STEP')
        expect(step(false, read(3))).toMatchObject({
          toolName: 'set_output',
          input: { output: {
            status: 'blocked',
            failureStage: 'no_edit_transaction',
            blockedReason: expect.stringContaining('without new evidence'),
            changedFiles: [],
            requirementsAddressed: [],
            unresolved: [path],
            targetFileProgress: { pendingTargetFiles: [path] },
          } },
        })
      })

      test('stops repeated identical transaction recovery even when tools keep the step open', () => {
        const { step } = start()
        for (let call = 1; call <= 3; call++) {
          expect(step(false, rejected(call))).toBe('STEP')
        }
        expect(step(false, rejected(4))).toMatchObject({
          toolName: 'set_output',
          input: { output: {
            status: 'blocked',
            failureStage: 'edit_recovery_exhausted',
            changedFiles: [],
            unresolved: [path],
            recovery: { paths: [path], errorCode: 'no_match', attempts: 0 },
          } },
        })
      })

      test('allows fresh source evidence and fruitful recovery after three no-action completions', () => {
        const { step, resume } = start(read(0))
        for (let attempt = 0; attempt < 3; attempt++) resume(step(true))
        resume(step(true, read(1, 'export const limit = 3')))
        resume(step(true, rejected(2)))
        expect(step(false, read(3, 'export const limit = 4'))).toBe('STEP')
        for (let edit = 1; edit <= 5; edit++) {
          const operationId = `productive-${edit}`
          expect(step(false, {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [{ type: 'json', value: withCommittedReceipt({
              kind: 'file_mutation_result',
              version: 1,
              operationId,
              outcome: 'applied',
              authorityTier: 'portable_path',
              actions: [{
                index: 0,
                actionId: `${operationId}:0`,
                action: 'update',
                path,
                outcome: 'applied',
                afterHash: `after-${edit}`,
              }],
              errors: [],
              freshCapabilities: [],
            }) }],
          })).toBe('STEP')
        }
        expect(step(true)).toMatchObject({
          toolName: 'set_output',
          input: { output: {
            status: 'completed',
            changedFiles: [path],
            unresolved: [],
            mutationReceipts: Array.from({ length: 5 }, (_, index) => ({
              operationId: `productive-${index + 1}`,
            })),
          } },
        })
      })

      test.each([true, false])('finishes an explicit no-op only when the source supports its quote (%s)', (supported) => {
        const { step, resume } = start(read(0))
        for (let attempt = 0; attempt < 3; attempt++) resume(step(true))
        const evidence = [{
          path,
          quote: supported ? source : 'export const limit = 99',
          reason: 'The requested limit is already set.',
        }]
        const result = step(true, {
          role: 'assistant',
          content: [{ type: 'text', text: `Verified the live source.\n<editor_noop>${JSON.stringify(evidence)}</editor_noop>\nNo change is needed.` }],
        })
        expect(result).toMatchObject({
          toolName: 'set_output',
          input: { output: supported
            ? { status: 'completed', completionKind: 'noop', changedFiles: [], evidence, unresolved: [] }
            : { status: 'blocked', failureStage: 'no_edit_transaction', changedFiles: [], unresolved: [path] },
          },
        })
      })

      test('reports a source-backed already-satisfied finding separately from committed edits', () => {
        const id = 'reviewer:source:limit'
        const { step } = start(undefined, {
          handoff: { role: 'repair-editor', findings: [{ id, files: [path] }] },
        }, 'src/optional-companion.ts')
        expect(step(false, read(1))).toBe('STEP')
        const evidence = [{ path, quote: source, reason: 'The requested limit is already set.', findingId: id }]
        expect(step(true, {
          role: 'assistant',
          content: [{ type: 'text', text: `Verified. <editor_noop>${JSON.stringify(evidence)}</editor_noop>` }],
        })).toMatchObject({
          toolName: 'set_output',
          input: { output: {
            status: 'completed', completionKind: 'noop', evidence, unresolved: [],
            findingsAddressed: [], findingOutcomes: [{ id, status: 'already_satisfied' }],
          } },
        })
      })
    })

    test('reports target file progress when one target remains unchanged', () => {
      const mockAgentState = createMockAgentState([])
      const mockLogger = noopLogger

      const generator = editor.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: {},
        prompt: [
          'Implement the requested change.',
          '',
          'Target files:',
          '- agents/base2/base2.ts',
          '- agents/__tests__/base2.test.ts',
        ].join('\n'),
      } as any)

      expect(generator.next().value).toEqual({
        toolName: 'read_files',
        input: {
          paths: ['agents/base2/base2.ts', 'agents/__tests__/base2.test.ts'],
        },
      })

      expect(
        generator.next({
          agentState: mockAgentState,
          toolResult: undefined,
          stepsComplete: false,
        }).value,
      ).toBe('STEP')

      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [
              {
                type: 'json',
                value: withCommittedReceipt({
                  kind: 'file_mutation_result',
                  version: 1,
                  operationId: 'editor-progress',
                  outcome: 'applied',
                  authorityTier: 'portable_path',
                  actions: [
                    {
                      actionId: 'edit',
                      index: 0,
                      action: 'update',
                      path: 'agents/base2/base2.ts',
                      outcome: 'applied',
                      beforeHash: 'before',
                      afterHash: 'after',
                    },
                  ],
                  errors: [],
                  freshCapabilities: [],
                }),
              },
            ],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.changedFiles).toEqual([
        'agents/base2/base2.ts',
      ])
      expect((result.value as any).input.output.targetFileProgress).toEqual({
        targetFiles: [
          'agents/base2/base2.ts',
          'agents/__tests__/base2.test.ts',
        ],
        changedTargetFiles: ['agents/base2/base2.ts'],
        pendingTargetFiles: ['agents/__tests__/base2.test.ts'],
      })
    })

    test('ignores backticked non-target references outside the target section', () => {
      const mockAgentState = createMockAgentState([])
      const generator = editor.handleSteps!({
        agentState: mockAgentState,
        logger: noopLogger as any,
        params: {},
        prompt: [
          'Target files:',
          '- `src/target.ts`',
          'Relevant pattern:',
          '- Follow `src/reference.ts`.',
        ].join('\n'),
      } as any)

      expect(generator.next().value).toEqual({
        toolName: 'read_files',
        input: { paths: ['src/target.ts'] },
      })
      expect(
        generator.next({
          agentState: mockAgentState,
          toolResult: undefined,
          stepsComplete: false,
        }).value,
      ).toBe('STEP')

      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [
              {
                type: 'json',
                value: withCommittedReceipt({
                  kind: 'file_mutation_result',
                  version: 1,
                  operationId: 'target-only',
                  outcome: 'applied',
                  authorityTier: 'portable_path',
                  actions: [
                    {
                      actionId: 'target',
                      index: 0,
                      action: 'update',
                      path: 'src/target.ts',
                      outcome: 'applied',
                      afterHash: 'after',
                    },
                  ],
                  errors: [],
                  freshCapabilities: [],
                }),
              },
            ],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      expect((result.value as any).input.output.targetFileProgress).toEqual({
        targetFiles: ['src/target.ts'],
        changedTargetFiles: ['src/target.ts'],
        pendingTargetFiles: [],
      })
      expect((result.value as any).input.output.status).toBe('completed')
    })

    test('pre-reads targets from Markdown heading briefs without colons', () => {
      const mockAgentState = createMockAgentState([])
      const generator = editor.handleSteps!({
        agentState: mockAgentState,
        logger: noopLogger as any,
        params: {},
        prompt: [
          '## Requirements',
          '- Implement the change.',
          '## Target files',
          '- server/src/db/elastic.ts',
          '- server/src/db/elastic.test.ts',
          '## Constraints/non-goals',
          '- Preserve the existing API.',
        ].join('\n'),
      } as any)

      expect(generator.next().value).toEqual({
        toolName: 'read_files',
        input: {
          paths: ['server/src/db/elastic.ts', 'server/src/db/elastic.test.ts'],
        },
      })
    })

    test('emits non-empty requestedValidation and requirementsAddressed into set_output for a completed run', () => {
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {},
      })
      generator.next()

      // End-to-end wiring check: the brief-derived requirements and the
      // changed-files-derived validation commands must flow into set_output,
      // not just work in isolation.
      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: [
                  '## Requirements',
                  '- Repair the three open reviewer findings.',
                  '- Keep the loader body unchanged.',
                ].join('\n'),
              },
            ],
          },
          {
            role: 'tool',
            toolName: 'edit_transaction',
            content: [
              {
                type: 'json',
                value: withCommittedReceipt({
                  kind: 'file_mutation_result',
                  version: 1,
                  operationId: 'editor-e2e-wiring',
                  outcome: 'applied',
                  authorityTier: 'portable_path',
                  actions: [
                    {
                      actionId: 'router',
                      index: 0,
                      action: 'update',
                      path: 'packages/foo/src/router.ts',
                      outcome: 'applied',
                      beforeHash: 'before',
                      afterHash: 'after',
                    },
                  ],
                  errors: [],
                  freshCapabilities: [],
                }),
              },
            ],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      const output = (result.value as any).input.output
      expect(output.status).toBe('completed')
      expect(output.changedFiles).toContain('packages/foo/src/router.ts')
      // Trailing periods are stripped by the brief-list helper.
      expect(output.requirementsAddressed).toEqual([
        'Repair the three open reviewer findings',
        'Keep the loader body unchanged',
      ])
      expect(output.requestedValidation).toEqual([
        'cd packages/foo && bun run typecheck && bun test',
      ])
    })

    test('bounds oversized tool-result strings in the receipt messages', () => {
      // The receipt historically inlined full read_files contents, making it
      // the largest payload of the run and prone to transport truncation.
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {},
      })
      generator.next()

      const huge = 'x'.repeat(3000)
      const result = generator.next({
        agentState: createMockAgentState([
          {
            role: 'tool',
            toolName: 'read_files',
            content: [
              { type: 'json', value: { stdout: huge } },
            ],
          },
        ]),
        toolResult: undefined,
        stepsComplete: true,
      })

      const serialized = JSON.stringify(
        (result.value as any).input.output.messages,
      )
      expect(serialized).toContain('[truncated 3000 chars]')
      expect(serialized.length).toBeLessThan(5000)
    })

    test('retries the receipt with tighter bounds while output is unset', () => {
      // A rejected receipt leaves agentState.output unset; the generator must
      // retry with progressively tighter bounds instead of delivering nothing.
      const generator = editor.handleSteps!({
        agentState: createMockAgentState([]),
        logger: noopLogger as any,
        params: {},
      })
      generator.next()

      const huge = 'x'.repeat(3000)
      const history = [
        {
          role: 'tool' as const,
          toolName: 'read_files',
          content: [{ type: 'json' as const, value: { stdout: huge } }],
        },
      ]

      const first = generator.next({
        agentState: createMockAgentState(history),
        toolResult: undefined,
        stepsComplete: true,
      })
      expect((first.value as any).toolName).toBe('set_output')
      const firstText = JSON.stringify((first.value as any).input.output)

      // Output still unset → first retry with tighter bounds.
      const retry = generator.next({
        agentState: createMockAgentState(history),
        toolResult: undefined,
        stepsComplete: true,
      })
      expect((retry.value as any).toolName).toBe('set_output')
      const retryText = JSON.stringify((retry.value as any).input.output)
      expect(retryText.length).toBeLessThan(firstText.length)

      // Output set → the generator completes without further retries.
      const final = generator.next({
        agentState: {
          ...createMockAgentState([]),
          output: { status: 'completed' },
        },
        toolResult: undefined,
        stepsComplete: true,
      })
      expect(final.done).toBe(true)
    })
  })

  describe('inline brief/validation helpers (serialized handleSteps)', () => {
    type InlineEditorHelpers = {
      collectText: (value: unknown, texts: string[]) => void
      normalizeFilePath: (file: string) => string
      extractBriefListItems: (
        history: unknown[],
        headingPattern: RegExp,
      ) => string[]
      inferValidationCommands: (files: string[]) => string[]
    }

    const loadInlineHelpers = (): InlineEditorHelpers => {
      // Same transpile+extract pattern as the specialist-router parity suite:
      // the four helpers are authored as sibling function declarations inside
      // createCodeEditor, OUTSIDE the serialized handleSteps generator body,
      // so extraction targets the whole transpiled module source rather than
      // the serialized generator. Strip remaining TS with Bun.Transpiler,
      // slice out the authored helper declarations with the shared extractor,
      // and rebuild them via new Function so drift in the authored
      // declarations is still caught.
      const editorModuleSource = readFileSync(
        new URL('../editor/editor.ts', import.meta.url),
        'utf8',
      )
      const transpiledEditorModule = new Bun.Transpiler({
        loader: 'ts',
      }).transformSync(editorModuleSource)
      const helperNames = [
        'collectText',
        'normalizeFilePath',
        'extractBriefListItems',
        'inferValidationCommands',
      ]
      const helperSource = helperNames
        .map((name) =>
          extractInlineFunctionSource(transpiledEditorModule, name),
        )
        .join('\n\n')
      // extractBriefListItems closes over handleSteps' `prompt` parameter, so
      // bind it as a factory argument and neutralize it to undefined: the
      // rebuilt helpers then parse only the history passed to them. The other
      // three helpers have no closure deps beyond each other.
      const buildHelpers = new Function(
        'prompt',
        `"use strict";\n${helperSource}\nreturn { ${helperNames.join(', ')} }`,
      ) as (prompt: unknown) => InlineEditorHelpers

      return buildHelpers(undefined)
    }

    let cachedInlineHelpers: InlineEditorHelpers | undefined
    // Memoized lazy singleton: editor.ts is read/transpiled at most once per
    // test-file run no matter how many helper tests request the helpers.
    const getInlineHelpers = (): InlineEditorHelpers => {
      if (!cachedInlineHelpers) {
        cachedInlineHelpers = loadInlineHelpers()
      }
      return cachedInlineHelpers
    }

    test('extractBriefListItems parses bullet items under Requirements and Acceptance criteria headings', () => {
      const helpers = getInlineHelpers()
      const brief = [
        '## Requirements',
        '- Implement the deterministic specialist router.',
        '* Mirror the inline fallback.',
        '1. Keep implementer prompts self-checking.',
        '',
        '## Target files',
        '- src/router.ts',
      ].join('\n')

      // Trailing punctuation is stripped by the helper, so expectations omit it.
      expect(helpers.extractBriefListItems([brief], /requirements?/i)).toEqual([
        'Implement the deterministic specialist router',
        'Mirror the inline fallback',
        'Keep implementer prompts self-checking',
      ])
    })

    test('extractBriefListItems stops at the next heading and strips backticks and trailing punctuation', () => {
      const helpers = getInlineHelpers()
      const brief = [
        'Requirements:',
        '- Ship `bun run typecheck`.',
        'Acceptance criteria:',
        '- Parity suite passes;',
        '## Constraints/non-goals',
        '- Preserve the frozen router.',
      ].join('\n')

      expect(helpers.extractBriefListItems([brief], /requirements?/i)).toEqual([
        'Ship bun run typecheck',
      ])
      expect(
        helpers.extractBriefListItems([brief], /acceptance criteria/i),
      ).toEqual(['Parity suite passes'])
    })

    test('extractBriefListItems dedupes across history entries preserving first-seen order', () => {
      const helpers = getInlineHelpers()
      const history = [
        [
          '## Requirements',
          '- Add the parity test.',
          '- Add the parity test.',
        ].join('\n'),
        [
          '## Requirements',
          '- Add the parity test.',
          '- Cover the negative case.',
        ].join('\n'),
      ]

      expect(helpers.extractBriefListItems(history, /requirements?/i)).toEqual([
        'Add the parity test',
        'Cover the negative case',
      ])
    })

    test('extractBriefListItems caps at 50 items of 300 characters', () => {
      const helpers = getInlineHelpers()
      const sixtyBullets = Array.from(
        { length: 60 },
        (_, index) => `- Requirement ${index + 1}.`,
      )
      expect(
        helpers.extractBriefListItems(
          [['## Requirements', ...sixtyBullets].join('\n')],
          /requirements?/i,
        ),
      ).toHaveLength(50)

      const oversizedBullet = `- ${'Very long requirement text '.repeat(15)}`
      const items = helpers.extractBriefListItems(
        ['## Requirements', oversizedBullet].join('\n'),
        /requirements?/i,
      )
      expect(items).toHaveLength(1)
      expect(items[0]).toHaveLength(300)
    })

    test('inferValidationCommands maps workspace-owned paths onto their owning workspace checks', () => {
      const helpers = getInlineHelpers()

      expect(
        helpers.inferValidationCommands(['packages/foo/src/x.ts']),
      ).toEqual(['cd packages/foo && bun run typecheck && bun test'])
      expect(helpers.inferValidationCommands(['agents/base2/y.ts'])).toEqual([
        'cd agents && bun run typecheck && bun test',
      ])
      expect(helpers.inferValidationCommands(['common/src/z.ts'])).toEqual([
        'cd common && bun run typecheck && bun test',
      ])
      expect(helpers.inferValidationCommands(['cli/src/a.tsx'])).toEqual([
        'cd cli && bun run typecheck && bun test',
      ])
      expect(helpers.inferValidationCommands(['x.py'])).toEqual(['pytest'])
      expect(helpers.inferValidationCommands(['x.go'])).toEqual([
        'go test ./...',
      ])
      expect(helpers.inferValidationCommands(['x.rs'])).toEqual(['cargo test'])
      expect(helpers.inferValidationCommands(['x.ts'])).toEqual(['bun test'])
    })

    test('inferValidationCommands dedupes commands and caps at 6', () => {
      const helpers = getInlineHelpers()

      expect(
        helpers.inferValidationCommands([
          'packages/foo/src/a.ts',
          'packages/foo/__tests__/b.test.ts',
          'packages/bar/src/c.ts',
        ]),
      ).toEqual([
        'cd packages/foo && bun run typecheck && bun test',
        'cd packages/bar && bun run typecheck && bun test',
      ])

      // Seven distinct workspaces plus one overflow mapping: only the first
      // six commands survive the cap.
      const capped = helpers.inferValidationCommands([
        ...Array.from(
          { length: 7 },
          (_, index) => `packages/p${index}/src/a.ts`,
        ),
        'x.py',
      ])
      expect(capped).toHaveLength(6)
      expect(
        capped.every((command) => command.startsWith('cd packages/')),
      ).toBe(true)
    })
  })

  describe('style notes in instructions', () => {
    test('mentions try/catch blocks', () => {
      expect(editor.instructionsPrompt).toContain('try/catch')
    })

    test('uses language-idiomatic argument conventions', () => {
      expect(editor.instructionsPrompt).toContain(
        'defaults, optionals, builders, or overloads',
      )
    })

    test('mentions new components in new files', () => {
      expect(editor.instructionsPrompt).toContain('new file')
    })

    test('recovery guidance is not added to the default editor', () => {
      expect(editor.instructionsPrompt).not.toContain('Recovery guidance:')
    })
  })
})
