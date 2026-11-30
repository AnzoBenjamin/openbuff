import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { validateSingleAgent } from '@codebuff/common/templates/agent-validation'
import {
  fileMutationResultV1Schema,
  readFilesResultV1Schema,
} from '@codebuff/common/tools/results/filesystem'
import { getExactContentHash } from '@codebuff/common/util/content-hash'

import { createStreamController } from '../../cli/src/hooks/stream-state'
import { createMessageUpdater } from '../../cli/src/utils/message-updater'
import { createEventHandler } from '../../cli/src/utils/sdk-event-handlers'
import { validateAgentInput } from '../../packages/agent-runtime/src/tools/handlers/tool/spawn-agent-utils'
import {
  fixtureTool,
  withOfflineSdkRepo,
} from '../../sdk/src/__tests__/fixtures/offline-sdk-repo'
import { createBase2 } from '../base2/base2'
import editor from '../editor/editor'

import type { ChatMessage } from '../../cli/src/types/chat'
import type { EventHandlerState } from '../../cli/src/utils/sdk-event-handlers'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type {
  PrintModeSubagentStart,
  PrintModeToolResult,
} from '@codebuff/common/types/print-mode'

const source = 'src/lifecycle.ts'
const before = 'export const state = "pending"\n'
const after = 'export const state = "ready"\n'
const brief = [
  '## Requirements',
  '- Change the lifecycle state from pending to ready while preserving its public API.',
  '## Target files',
  `- ${source} (read before editing).`,
  '## Constraints/non-goals',
  '- Do not change unrelated files or run parent validation.',
  '## Patterns',
  '- Follow the existing lifecycle state transition style.',
  '## Risks',
  '- Preserve retry idempotency and mutation receipt correlation.',
].join('\n')

function resultValue(event: PrintModeToolResult | undefined): unknown {
  const part = event?.output[0]
  if (part?.type !== 'json')
    throw new Error(`Expected a JSON tool result: ${event?.toolName}`)
  return part.value
}

function createCliContext() {
  let messages: ChatMessage[] = [
    {
      id: 'ai-1',
      variant: 'ai',
      content: '',
      blocks: [],
      timestamp: 'now',
    },
  ]
  const updater = createMessageUpdater('ai-1', (update) => {
    messages = update(messages)
  })
  const noop = () => {}
  const ctx: EventHandlerState = {
    streaming: {
      streamRefs: createStreamController(),
      setStreamingAgents: noop,
      setStreamStatus: noop,
      setContextWindowUsage: noop,
      setCompactionNotice: noop,
    },
    message: {
      aiMessageId: 'ai-1',
      updater,
      hasReceivedContentRef: { current: false },
    },
    subagents: { addActiveSubagent: noop, removeActiveSubagent: noop },
    mode: { agentMode: 'DEFAULT', setHasReceivedPlanResponse: noop },
    logger: {
      info: noop,
      warn: noop,
      error: noop,
      debug: noop,
    } as Logger,
    setIsRetrying: noop,
  }
  return { ctx, getMessages: () => messages }
}

describe('editor to orchestrator contract e2e', () => {
  test('the actual editor admission schema accepts a complete brief and rejects an underspecified brief', () => {
    const { agentTemplate, error } = validateSingleAgent({ template: editor })
    expect(error).toBeUndefined()
    expect(agentTemplate).toBeDefined()
    expect(() =>
      validateAgentInput(agentTemplate!, 'editor', brief),
    ).not.toThrow()
    expect(() =>
      validateAgentInput(agentTemplate!, 'editor', 'Make it better.'),
    ).toThrow(/Missing brief fields\/sections/)
  })

  test('the real editor receipt joins the Base2 gate and the CLI consumes its correlated events', async () => {
    await withOfflineSdkRepo(
      { models: ['root', 'editor'], routes: { editor: 'fixture/editor' } },
      async ({ cwd, git, events, mutations, requests, run }) => {
        mkdirSync(path.join(cwd, 'src'))
        const file = path.join(cwd, source)
        writeFileSync(file, before)
        git('add', '--', source)
        const { ctx, getMessages } = createCliContext()
        const handleEvent = createEventHandler(ctx)
        const root = {
          id: 'base2',
          ...createBase2('default', { maxReviewerNoVerdictRetries: 1 }),
          // Bound this observation at the deliberately incomplete gate rather
          // than handing it a fabricated validation/review pass.
          maxSteps: 3,
        }
        const steps = new Map<string, number>()
        const state = await run(
          {
            agent: root,
            agentDefinitions: [editor],
            agentCoordination: false,
            prompt: `Change the lifecycle state from pending to ready in ${source}.`,
          },
          (request) => {
            const model = String(request.body.model)
            const step = steps.get(model) ?? 0
            steps.set(model, step + 1)
            if (model === 'root' && step === 0) {
              return fixtureTool('spawn_agents', {
                agents: [{ agent_type: 'editor', prompt: brief }],
              })
            }
            if (model === 'editor' && step === 0) {
              const read = events.findLast(
                (event) =>
                  event.type === 'tool_result' &&
                  event.toolName === 'read_files',
              )
              if (!read || read.type !== 'tool_result')
                throw new Error('Editor did not pre-read the declared target')
              expect(
                readFilesResultV1Schema.parse(resultValue(read)),
              ).toMatchObject({
                results: [
                  {
                    path: source,
                    complete: true,
                    content: expect.stringContaining(before.trim()),
                  },
                ],
              })
              return fixtureTool('edit_transaction', {
                edits: [
                  {
                    type: 'str_replace',
                    path: source,
                    replacements: [
                      { oldString: before.trim(), newString: after.trim() },
                    ],
                  },
                ],
              })
            }
            if (model === 'editor' && step === 1)
              return { text: 'Submitted the lifecycle change.' }
            // No configured hooks or reviewer in this narrow fixture. No gate
            // pass is claimed just because the joined editor committed bytes.
            if (model === 'root' && step < 3)
              return { text: 'The lifecycle edit was submitted.' }
            throw new Error(`Unexpected ${model} step ${step}`)
          },
        )

        expect(
          state.runOutcome?.termination,
          JSON.stringify(state.output),
        ).toBe('step_exhausted')
        expect(
          requests.filter(({ body }) => body.model === 'editor'),
        ).toHaveLength(2)
        expect(readFileSync(file)).toEqual(Buffer.from(after))
        const starts = events.filter(
          (event): event is PrintModeSubagentStart =>
            event.type === 'subagent_start' && event.agentType === 'editor',
        )
        expect(starts).toHaveLength(1)
        const editorStart = starts[0]!
        expect(editorStart.spawnToolCallId).toBeString()
        expect(
          events.find(
            (event) =>
              event.type === 'subagent_finish' &&
              event.agentId === editorStart.agentId,
          ),
        ).toMatchObject({
          runOutcome: { termination: 'completed' },
        })
        const results = events.filter((event) => event.type === 'tool_result')
        const edit = results.find(
          (event) =>
            event.toolName === 'edit_transaction' &&
            event.agentId === editorStart.agentId,
        )
        const applied = fileMutationResultV1Schema.parse(resultValue(edit))
        const receiptId = applied.receiptId
        expect(receiptId).toBeString()
        expect(applied).toMatchObject({
          outcome: 'applied',
          receiptId,
          authorityReceipt: {
            status: 'committed',
            receiptId,
            callId: edit!.toolCallId,
            finalHashes: { [source]: getExactContentHash(after) },
          },
        })
        expect(mutations).toMatchObject([
          { callId: edit!.toolCallId, receiptId },
        ])
        const join = results.find(
          (event) => event.toolCallId === editorStart.spawnToolCallId,
        )
        expect(resultValue(join)).toMatchObject([
          {
            agentType: 'editor',
            agentReceipt: {
              agentId: editorStart.agentId,
              status: 'completed',
              changedFiles: [{ path: source, mutationReceiptId: receiptId }],
            },
          },
        ])
        const hooks = results.filter(
          (event) => event.toolName === 'run_file_change_hooks',
        )
        expect(hooks).toHaveLength(1)
        expect(resultValue(hooks[0])).toMatchObject([
          { validationStatus: 'no_hooks_configured', changedFiles: [source] },
        ])
        expect(state.sessionState?.mainAgentState).toMatchObject({
          base2ActiveWork: {
            changedFiles: [source],
            pendingGateFiles: [source],
          },
          canSuggestFollowups: false,
        })
        expect(
          state.sessionState?.mainAgentState.base2GateVerification,
        ).toBeUndefined()

        // Replay only the correlated editor activity into the real SDK event
        // consumer. Nothing here invents a CLI event, receipt, or final status.
        for (const event of events) {
          if (
            ('agentId' in event && event.agentId === editorStart.agentId) ||
            ('toolCallId' in event &&
              event.toolCallId === editorStart.spawnToolCallId)
          ) {
            handleEvent(event)
          }
        }
        const editorBlock = getMessages()[0].blocks?.find(
          (block) =>
            block.type === 'agent' && block.agentId === editorStart.agentId,
        )
        if (editorBlock?.type !== 'agent')
          throw new Error('CLI did not retain the joined editor card')
        expect(editorBlock).toMatchObject({
          agentType: 'editor',
          status: 'complete',
          spawnToolCallId: editorStart.spawnToolCallId,
          runOutcome: { termination: 'completed' },
        })
        expect(editorBlock.blocks).toContainEqual(
          expect.objectContaining({
            type: 'tool',
            toolName: 'edit_transaction',
            toolCallId: edit!.toolCallId,
            lifecycle: 'succeeded',
            actionOutcome: expect.objectContaining({
              effect: expect.objectContaining({
                status: 'confirmed',
                receiptIds: [receiptId],
                confirmedPaths: [source],
              }),
            }),
          }),
        )
      },
    )
  }, 35_000)
})
