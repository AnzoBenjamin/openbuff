import { expect, test } from 'bun:test'
import { getInitialAgentState } from '@codebuff/common/types/session-state'
import { createContextArchiveBody, DEFAULT_CONTEXT_ARCHIVE_TTL_MS } from '@codebuff/common/util/context-archive-body'
import { conversationArchiveKey, conversationArchiveName } from '@codebuff/common/util/context-archive-message'
import { archivePreCompaction } from '../../../../util/context-archive'
import { handleRecallContext } from '../recall-context'

test('local excerpt lookup and exact ID cannot bypass archive expiry, including current run', async () => {
  const state = {
    ...getInitialAgentState(),
    runId: 'current',
    compactionArchive: [
      {
        runId: 'current',
        archivedAt: 10,
        action: 'semantic_compaction' as const,
        keepRecentSteps: 0,
        messages: [
          {
            role: 'tool' as const,
            toolName: 'read_files',
            toolCallId: 'call',
            content: [
              { type: 'json' as const, value: 'EXPIRED_ORIGINAL_CANARY' },
            ],
          },
        ],
      },
    ],
  }
  for (const input of [
    { query: 'EXPIRED_ORIGINAL_CANARY' },
    { toolCallId: 'call' },
  ]) {
    const result = await handleRecallContext({
      previousToolCallFinished: Promise.resolve(),
      agentState: state,
      toolCall: { toolName: 'recall_context', toolCallId: 'recall', input },
      clock: { now: () => 11 + DEFAULT_CONTEXT_ARCHIVE_TTL_MS },
    })
    expect(result.output[0].value).toHaveProperty('matches', [])
    expect(JSON.stringify(result.output)).not.toContain(
      'EXPIRED_ORIGINAL_CANARY',
    )
  }
})

test('degraded host reads keep same-run local bytes but do not fall back to another run', async () => {
  const state = { ...getInitialAgentState(), runId: 'current-run' }
  const text = 'A🙂€B local original'
  archivePreCompaction(state, [
    { role: 'user', content: [{ type: 'text', text }] },
  ], 'semantic_compaction', 0)
  const retained = state.compactionArchive![0].provenance![0]
  const message = retained.message!
  const invoke = async (hostRunId?: string) => {
    const foreign = createContextArchiveBody('A🙂€B FOREIGN CALLBACK')
    const result = await handleRecallContext({
      previousToolCallFinished: Promise.resolve(),
      agentState: state,
      executionIdentity: {
        runId: state.runId, rootRunId: state.runId, agentId: 'agent',
        actionId: 'recall', attemptId: 'attempt', basisId: 'basis', basis: { inputHash: 'fixture' },
      },
      userInputId: 'turn',
      toolCall: {
        toolName: 'recall_context', toolCallId: 'recall',
        input: { message, sourceRunId: retained.sourceRunId },
      },
      readContextArchiveBodyPage: async () => hostRunId
        ? {
            status: 'ok', runId: hostRunId, step: 0,
            toolCallId: conversationArchiveKey(message), toolName: conversationArchiveName(message.role),
            ...foreign, startByte: 0, endByte: foreign.utf8Bytes, nextOffset: null,
          }
        : { status: 'unavailable', reason: 'host reader is unavailable' },
    })
    return result.output[0].value
  }
  expect(await invoke()).toMatchObject({ status: 'degraded', matches: [{
    message, snippet: text, runId: 'current-run', provenance: { kind: 'original', sourceRunId: 'current-run' },
  }] })
  state.runId = 'different-run'
  expect(await invoke()).toMatchObject({ status: 'unavailable', matches: [] })
  const wrongPage = await invoke('foreign')
  expect(wrongPage).toMatchObject({ status: 'corrupt', matches: [] })
  expect(JSON.stringify(wrongPage)).not.toContain('FOREIGN CALLBACK')
})

test('search does not publish legacy conversation projections as exact tool IDs', async () => {
  const state = {
    ...getInitialAgentState(),
    compactionArchive: [{
      runId: 'legacy-run', archivedAt: Date.now(), action: 'semantic_compaction' as const,
      keepRecentSteps: 0,
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'legacy conversation body' }] }],
    }],
  }
  const invoke = async (input: Parameters<typeof handleRecallContext>[0]['toolCall']['input']) => {
    const result = await handleRecallContext({
      previousToolCallFinished: Promise.resolve(), agentState: state,
      toolCall: { toolName: 'recall_context', toolCallId: 'recall', input },
    })
    return result.output[0].value
  }
  const search = await invoke({ query: 'legacy conversation body' })
  expect(search).toMatchObject({ matches: [{
    toolName: 'conversation', runId: 'legacy-run', snippet: 'legacy conversation body',
    provenance: { kind: 'excerpt', sourceRunId: 'legacy-run' },
  }] })
  expect(JSON.stringify(search)).not.toContain('"toolCallId"')
  expect(JSON.stringify(search)).not.toContain('"body"')
  expect(await invoke({ toolCallId: 'conversation-user-0', sourceRunId: 'legacy-run' })).toMatchObject({ matches: [] })
})
