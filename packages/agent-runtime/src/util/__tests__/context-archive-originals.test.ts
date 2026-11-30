import { describe, expect, it } from 'bun:test'
import { archivedVisibleMessageText, conversationArchiveKey } from '@codebuff/common/util/context-archive-message'
import { handleRecallContext } from '../../tools/handlers/tool/recall-context'
import { protectActiveRequest } from '../active-compaction-context'
import { getInitialAgentState } from '@codebuff/common/types/session-state'
import type {
  Message,
  ToolMessage,
} from '@codebuff/common/types/messages/codebuff-message'
import {
  archiveEvictedToolResults,
  archivePreCompaction,
  recallFromArchiveByToolCallId,
} from '../context-archive'
import { evictStaleToolResults } from '../tool-result-eviction'

const result = (id: string, text: string): ToolMessage => ({
  role: 'tool',
  toolCallId: id,
  toolName: 'read_files',
  content: [{ type: 'json', value: text }],
})
const stateFor = (runId = 'original-run') => ({
  ...getInitialAgentState(),
  runId,
})
const optionsFor = (state: ReturnType<typeof stateFor>, extra = {}) => ({
  bodies: state.contextArchiveBodies,
  maxBytes: 65_536,
  ...extra,
})

describe('B13 original result provenance and bounded byte recall', () => {
  it('captures full user and assistant text and retains the active user outside the snapshot tail', () => {
    const state = stateFor()
    const body = 'older question ' + '🦉'.repeat(2_000) + ' exact mid-turn requirement'
    const reply = 'original reply ' + 'β'.repeat(4_500)
    archivePreCompaction(state, [
      { role: 'user', tags: ['USER_PROMPT'], content: [{ type: 'text', text: body }] },
      ...Array.from({ length: 210 }, (): Message => ({ role: 'assistant', content: [{ type: 'text', text: 'filler' }] })),
      { role: 'assistant', content: [{ type: 'reasoning', text: 'private scratch' }, { type: 'text', text: reply }] },
    ], 'semantic_compaction', 0, 100)
    const snapshot = state.compactionArchive?.at(-1)
    expect(snapshot?.messages.length).toBeLessThanOrEqual(200)
    for (const [role, original] of [['user', body], ['assistant', reply]] as const) {
      const entry = role === 'user' ? snapshot?.provenance?.find((p) => p.message?.role === role) : snapshot?.provenance?.at(-1)
      expect(entry?.message?.role).toBe(role)
      const page = recallFromArchiveByToolCallId(state.compactionArchive, conversationArchiveKey(entry!.message!), optionsFor(state, { sourceRunId: state.runId }))
      expect(page.status).toBe('ok')
      expect(page.matches[0]?.snippet).toBe(original)
    }
  })
  it('keeps buried requirements and a resolvable typed reference when verbatim active text will not fit', async () => {
    const state = stateFor()
    const now = Date.now()
    const constraint = 'Never change the public idempotency key format.'
    const text = ['Migrate the client.', 'diagnostic data '.repeat(1200), constraint, 'other data '.repeat(1000)].join('\n')
    const request: import('@codebuff/common/types/messages/codebuff-message').UserMessage = { role: 'user', tags: ['USER_PROMPT'], content: [{ type: 'text', text }] }
    archivePreCompaction(state, [request], 'semantic_compaction', 0, now)
    const protectedRequest = protectActiveRequest(request, state, 2_000)!
    expect(protectedRequest.tags).toContain('ACTIVE_REQUEST_REFERENCE')
    const preview = archivedVisibleMessageText(protectedRequest)
    expect(preview).toContain(constraint)
    expect(preview.length).toBeLessThan(2200)
    const locator = JSON.parse(preview.match(/^recall_context: (.+)$/m)![1]!)
    const recalled = await handleRecallContext({
      agentState: state,
      previousToolCallFinished: Promise.resolve(),
      toolCall: { toolCallId: 'fixture', toolName: 'recall_context', input: { ...locator, maxBytes: 65_536 } },
    })
    const match = (recalled.output[0].value as { matches: Array<{ message: unknown; snippet: string; toolCallId?: string }> }).matches[0]!
    expect(match.message).toEqual(locator.message)
    expect(match.toolCallId).toBeUndefined()
    expect(match.snippet).toBe(text)
  })

  it('uses edited-branch retained sources for both search backends without reading the host', async () => {
    const state = { ...stateFor('retained-before-edit'), contextArchiveHydration: 'in-memory-only' as const }
    const text = 'A🙂€B branch fact --'
    archivePreCompaction(state, [
      { role: 'assistant', content: [{ type: 'text', text }] },
    ], 'semantic_compaction', 0)
    state.runId = 'edited-branch'
    let hostProbes = 0
    const call = async (input: Parameters<typeof handleRecallContext>[0]['toolCall']['input']) => {
      const { output } = await handleRecallContext({
        agentState: state, previousToolCallFinished: Promise.resolve(),
        toolCall: { toolCallId: 'fixture', toolName: 'recall_context', input },
        executionIdentity: { runId: state.runId, rootRunId: state.runId, agentId: 'agent', actionId: 'id', attemptId: 'attempt', basisId: 'basis', basis: { inputHash: 'fixture' } },
        userInputId: 'turn',
        searchContextArchive: async () => { hostProbes++; throw new Error('host search must not run') },
        readContextArchiveBodyPage: async () => { hostProbes++; throw new Error('host read must not run') },
      })
      const value = output[0].value
      if (!('matches' in value)) throw new Error(value.errorMessage)
      return value
    }
    for (const [query, indexState] of [['branch fact', 'indexed'], ['--', 'fallback']] as const) {
      const searched = await call({ query })
      expect(searched).toHaveProperty('indexState', indexState)
      const [hit] = searched.matches
      expect(hit).toMatchObject({ message: { role: 'assistant' }, runId: 'retained-before-edit',
        provenance: { kind: 'excerpt', sourceRunId: 'retained-before-edit' } })
      expect(hit.toolCallId).toBeUndefined()
      expect(hit.page).toBeUndefined()
      const selector = {
        message: hit.message!,
        sourceRunId: hit.provenance!.sourceRunId,
        expectedSha256: hit.body!.sha256,
      }
      const first = (await call({ ...selector, maxBytes: 5 })).matches[0]
      expect(first).toMatchObject({ snippet: 'A🙂', page: { nextOffset: 5 } })
      const next = (await call({ ...selector, offsetBytes: first.page!.nextOffset! })).matches[0]
      expect(first.snippet + next.snippet).toBe(text)
      expect(await call({ ...selector, sourceRunId: state.runId })).toMatchObject({ status: 'missing', matches: [] })
    }
    expect(hostProbes).toBe(0)
  })

  it('does not retrieve another run’s legacy tool text through the snapshot owner', () => {
    const state = stateFor('snapshot-owner')
    const archive = [{
      runId: state.runId,
      archivedAt: 100,
      action: 'semantic_compaction' as const,
      keepRecentSteps: 0,
      messages: [result('shared', 'FOREIGN LEGACY TEXT')],
      provenance: [{ kind: 'unknown' as const, step: 9, sourceRunId: 'retained-source', toolCallId: 'shared' }],
    }]
    expect(recallFromArchiveByToolCallId(archive, 'shared', { sourceRunId: state.runId }).matches).toEqual([])
    expect(recallFromArchiveByToolCallId(archive, 'shared', { sourceRunId: 'retained-source' })).toMatchObject({
      status: 'degraded',
      matches: [{ snippet: 'FOREIGN LEGACY TEXT', step: 9, runId: 'retained-source', provenance: { kind: 'unknown', sourceRunId: 'retained-source' } }],
    })
  })

  it('a later real eviction pointer cannot shadow the original 32 KiB body', () => {
    const text = `RESULT-000\n${'x'.repeat(32_748)}\nTAIL-000`
    expect(Buffer.byteLength(text)).toBe(32_768)
    const state = stateFor()
    const messages: Message[] = [
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'result-000',
            toolName: 'read_files',
            input: {},
          },
        ],
      },
      result('result-000', text),
    ]
    const evicted = evictStaleToolResults(messages, {
      keepRecentSteps: 0,
      minSavingsTokens: 1,
    })
    expect(evicted.evictedCount).toBe(1)
    archiveEvictedToolResults(state, evicted.evicted!, 100)
    for (let pass = 0; pass < 3; pass++) {
      archivePreCompaction(
        state,
        structuredClone(evicted.messages),
        'semantic_compaction',
        0,
        101 + pass,
      )
    }
    const recalled = recallFromArchiveByToolCallId(
      state.compactionArchive,
      'result-000',
      optionsFor(state),
    )
    expect(recalled.matches[0]?.snippet).toBe(text)
    expect(recalled.matches[0]?.provenance?.kind).toBe('original')
    expect(recalled.matches[0]?.body?.utf8Bytes).toBe(32_768)
    expect(Object.keys(state.contextArchiveBodies ?? {})).toHaveLength(1)
  })

  it('captures the immutable original before either archive excerpt limit', () => {
    const text = `${'begin\n'}${'y'.repeat(100_000)}\nORIGINAL-TAIL`
    const state = stateFor()
    archivePreCompaction(
      state,
      [result('large', text)],
      'mechanical_trim',
      0,
      100,
    )
    expect(JSON.stringify(state.compactionArchive![0].messages)).toContain(
      'truncated in archive',
    )
    let offsetBytes = 0
    const pages: string[] = []
    do {
      const recalled = recallFromArchiveByToolCallId(
        state.compactionArchive,
        'large',
        optionsFor(state, { offsetBytes, maxBytes: 4_096 }),
      )
      const match = recalled.matches[0]
      expect(match).toBeDefined()
      expect(Buffer.byteLength(match.snippet)).toBeLessThanOrEqual(4_096)
      pages.push(match.snippet)
      if (match.page?.nextOffset === null) break
      expect(match.page?.nextOffset).toBeGreaterThan(offsetBytes)
      offsetBytes = match.page!.nextOffset!
    } while (pages.length < 30)
    expect(pages.join('')).toBe(text)
  })

  it('uses UTF-8 byte cursors without cutting a code point or accepting an interior cursor', () => {
    const state = stateFor()
    archiveEvictedToolResults(
      state,
      [
        {
          toolCallId: 'unicode',
          toolName: 'read_files',
          content: result('unicode', 'A🙂€B').content,
          stepIndex: 7,
        },
      ],
      100,
    )
    const first = recallFromArchiveByToolCallId(
      state.compactionArchive,
      'unicode',
      optionsFor(state, { maxBytes: 5 }),
    )
    expect(first.matches[0]?.snippet).toBe('A🙂')
    expect(first.matches[0]?.page?.nextOffset).toBe(5)
    const second = recallFromArchiveByToolCallId(
      state.compactionArchive,
      'unicode',
      optionsFor(state, { offsetBytes: 5, maxBytes: 3 }),
    )
    expect(second.matches[0]?.snippet).toBe('€')
    expect(second.matches[0]?.page?.nextOffset).toBe(8)
    const invalid = recallFromArchiveByToolCallId(
      state.compactionArchive,
      'unicode',
      optionsFor(state, { offsetBytes: 2 }),
    )
    expect(invalid.status).toBe('invalid-cursor')
    expect(invalid.matches).toEqual([])
  })

  it('rejects conflicting originals and cannot overwrite an earlier immutable body', () => {
    const state = stateFor()
    archivePreCompaction(
      state,
      [result('same', 'first original')],
      'semantic_compaction',
      0,
      100,
    )
    archivePreCompaction(
      state,
      [result('same', 'different original')],
      'mechanical_trim',
      0,
      101,
    )
    const recalled = recallFromArchiveByToolCallId(
      state.compactionArchive,
      'same',
      optionsFor(state),
    )
    expect(recalled.status).toBe('corrupt')
    expect(recalled.matches).toEqual([])
    expect(
      Object.values(state.contextArchiveBodies ?? {}).map((body) => body.text),
    ).not.toContain('different original')
  })

  it('requires source-run disambiguation and an expected body hash when supplied', () => {
    const one = stateFor('run-one'),
      two = stateFor('run-two')
    archivePreCompaction(
      one,
      [result('shared-id', 'one')],
      'semantic_compaction',
      0,
      100,
    )
    archivePreCompaction(
      two,
      [result('shared-id', 'two')],
      'semantic_compaction',
      0,
      101,
    )
    const archive = [...one.compactionArchive!, ...two.compactionArchive!]
    const bodies = { ...one.contextArchiveBodies, ...two.contextArchiveBodies }
    expect(
      recallFromArchiveByToolCallId(archive, 'shared-id', { bodies }).status,
    ).toBe('ambiguous')
    const selected = recallFromArchiveByToolCallId(archive, 'shared-id', {
      bodies,
      sourceRunId: 'run-one',
    })
    expect(selected.matches[0]?.snippet).toBe('one')
    const wrongHash = recallFromArchiveByToolCallId(archive, 'shared-id', {
      bodies,
      sourceRunId: 'run-one',
      expectedSha256: '0'.repeat(64),
    })
    expect(wrongHash.status).toBe('corrupt')
    expect(wrongHash.matches).toEqual([])
  })
})
