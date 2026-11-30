import Ajv from 'ajv'
import { describe, expect, it } from 'bun:test'
import { handleRecallContext } from '@codebuff/agent-runtime/tools/handlers/tool/recall-context'
import { compactToolInputSchemaForProvider } from '@codebuff/agent-runtime/tools/prompts'
import { recallContextParams } from '@codebuff/common/tools/params/tool/recall-context'
import type { ToolExecutionIdentity } from '@codebuff/common/types/contracts/client'
import type { ContextArchiveSearchMatch } from '@codebuff/common/types/context-archive-search'
import { getInitialAgentState } from '@codebuff/common/types/session-state'
import { createContextArchiveBody, pageContextArchiveBody } from '@codebuff/common/util/context-archive-body'
import { conversationArchiveKey, conversationArchiveName } from '@codebuff/common/util/context-archive-message'
import {
  buildContextArchiveBodyReader,
  buildContextArchiveSearchReader,
} from '../services/context-archive-reader'

const actor = { runId: 'run', rootRunId: 'run', agentId: 'agent' }
const body = createContextArchiveBody('A🙂€B')
const page = {
  status: 'ok' as const,
  runId: 'source',
  step: 7,
  toolName: 'read_files',
  toolCallId: 'call',
  ...body,
  startByte: 0,
  endByte: body.utf8Bytes,
  nextOffset: null,
}
const request = {
  actor,
  userInputId: 'turn',
  toolCallId: 'call',
  sourceRunId: 'source',
  maxBytes: 32,
}

describe('B13 host-bound archive body reader', () => {
  it('authenticates actors/tasks and never passes peer-selected authority to storage', async () => {
    const reads: unknown[] = []
    const reader = buildContextArchiveBodyReader({
      allowProjectArchive: true,
      registeredActor: (value) =>
        value.runId === actor.runId
          ? { actor, userInputId: 'turn' }
          : undefined,
      repository: {
        async readContextArchiveBodyPage(selector) {
          reads.push(selector)
          return page
        },
      },
    })
    expect((await reader({ ...request, userInputId: 'forged' })).status).toBe(
      'unavailable',
    )
    expect(
      (await reader({ ...request, actor: { ...actor, agentId: 'other' } }))
        .status,
    ).toBe('unavailable')
    expect(reads).toHaveLength(0)
    expect(
      (
        await reader({
          ...request,
          projectId: 'foreign',
          path: '/outside',
        } as never)
      ).status,
    ).toBe('ok')
    expect(reads).toEqual([
      {
        toolCallId: 'call',
        sourceRunId: 'source',
        expectedSha256: undefined,
        offsetBytes: 0,
        maxBytes: 32,
      },
    ])
  })
  it('withholds strict-reader and edited-branch canonical archive bytes', async () => {
    let reads = 0
    const base = {
      registeredActor: () => ({
        actor,
        userInputId: 'turn',
        strictProjectReads: true,
      }),
      repository: {
        async readContextArchiveBodyPage() {
          reads++
          return page
        },
      },
    }
    expect(
      (
        await buildContextArchiveBodyReader({
          ...base,
          allowProjectArchive: true,
        })(request)
      ).status,
    ).toBe('unavailable')
    expect(
      (
        await buildContextArchiveBodyReader({
          ...base,
          registeredActor: () => ({ actor, userInputId: 'turn' }),
          allowProjectArchive: false,
        })(request)
      ).status,
    ).toBe('missing')
    expect(reads).toBe(0)
  })
  it('requires a source run and matching role for a reserved conversation key', async () => {
    const message = { role: 'user', messageId: 'f'.repeat(64) } as const
    const toolCallId = conversationArchiveKey(message)
    let calls = 0
    const reader = buildContextArchiveBodyReader({
      allowProjectArchive: true,
      registeredActor: () => ({ actor, userInputId: 'turn' }),
      repository: {
        async readContextArchiveBodyPage() {
          calls++
          return { ...page, toolCallId }
        },
      },
    })
    expect((await reader({ ...request, toolCallId, sourceRunId: undefined })).status).toBe('invalid-cursor')
    expect(calls).toBe(0)
    expect((await reader({ ...request, toolCallId })).status).toBe('corrupt')
    expect(calls).toBe(1)
  })

  it('rejects wrong source/value/hash/range and preserves typed expiry', async () => {
    let outcome: unknown = { ...page, runId: 'different' }
    const reader = buildContextArchiveBodyReader({
      allowProjectArchive: true,
      registeredActor: () => ({ actor, userInputId: 'turn' }),
      repository: {
        async readContextArchiveBodyPage() {
          return outcome as never
        },
      },
    })
    expect((await reader(request)).status).toBe('corrupt')
    outcome = { ...page, text: 'WRONGTEXT' }
    expect((await reader(request)).status).toBe('corrupt')
    outcome = page
    expect(
      (await reader({ ...request, expectedSha256: '0'.repeat(64) })).status,
    ).toBe('corrupt')
    outcome = { status: 'expired', reason: 'retained cutoff' }
    expect(await reader(request)).toEqual({
      status: 'expired',
      reason: 'retained cutoff',
    })
    expect((await reader({ ...request, offsetBytes: -1 })).status).toBe(
      'invalid-cursor',
    )
  })
})

const searchRequest = { actor, userInputId: 'turn', query: 'archive match' }
const searchMatch: ContextArchiveSearchMatch = {
  runId: 'exact/source%1',
  archivedAt: 100,
  step: 7,
  toolName: 'read_files',
  toolCallId: 'call',
  snippet: 'archive match',
}

describe('host-bound durable archive search', () => {
  it('composes a host excerpt with a provider-validated exact UTF-8 page, not a different run', async () => {
    const message = { role: 'assistant', messageId: 'e'.repeat(64) } as const
    const toolCallId = conversationArchiveKey(message)
    const toolName = conversationArchiveName(message.role)
    const text = 'A🙂€B archive match'
    const { text: _text, ...reference } = createContextArchiveBody(text)
    const sourceRunId = 'retained/host-source'
    const executionIdentity: ToolExecutionIdentity = {
      ...actor,
      actionId: 'recall',
      attemptId: 'attempt',
      basisId: 'fixture',
      basis: { inputHash: 'fixture' },
    }
    const agentState = { ...getInitialAgentState(), runId: actor.runId }
    const host = { allowProjectArchive: true, registeredActor: () => ({ actor, userInputId: 'turn' }) }
    let stale = false
    let storageRunId = sourceRunId
    let hostProbes = 0
    const searchContextArchive = buildContextArchiveSearchReader({
      ...host,
      repository: {
        async searchContextArchive() {
          hostProbes++
          return {
            snapshotsSearched: 1,
            matches: [{ ...searchMatch, runId: sourceRunId, toolCallId, toolName, body: reference }],
          }
        },
      },
    })
    const readContextArchiveBodyPage = buildContextArchiveBodyReader({
      ...host,
      repository: {
        async readContextArchiveBodyPage(selector) {
          hostProbes++
          if (stale) return { status: 'missing', reason: 'original no longer retained' }
          const original = createContextArchiveBody(
            selector.sourceRunId === sourceRunId && storageRunId === sourceRunId
              ? text : 'A🙂€B FOREIGN-BODY-ONLY',
          )
          const selected = pageContextArchiveBody(original, selector)
          if ('status' in selected) return selected
          return { ...selected, status: 'ok', runId: storageRunId, step: 7, toolCallId, toolName,
            bodyId: original.bodyId, sha256: original.sha256, utf8Bytes: original.utf8Bytes }
        },
      },
    })
    const provider = new Ajv().compile(compactToolInputSchemaForProvider(
      recallContextParams.inputSchema, { toolName: 'recall_context' },
    ).jsonSchema as object)
    const call = async (input: unknown) => {
      expect(provider(input)).toBe(true)
      const result = await handleRecallContext({
        previousToolCallFinished: Promise.resolve(), agentState, executionIdentity, userInputId: 'turn',
        searchContextArchive, readContextArchiveBodyPage,
        toolCall: { toolName: 'recall_context', toolCallId: 'recall', input: recallContextParams.inputSchema.parse(input) },
      })
      const value = result.output[0].value
      if (!('matches' in value)) throw new Error(value.errorMessage)
      return value
    }
    const { matches: [hit] } = await call({ query: 'archive match' })
    expect(hit).toMatchObject({ message, runId: sourceRunId, snippet: 'archive match',
      body: reference, provenance: { kind: 'excerpt', sourceRunId } })
    expect(hit.toolCallId).toBeUndefined()
    expect(hit.page).toBeUndefined()
    const selector = { message: hit.message!, sourceRunId: hit.provenance!.sourceRunId }
    const exact = { ...selector, expectedSha256: hit.body!.sha256 }
    const first = (await call({ ...exact, maxBytes: 5 })).matches[0]
    expect(first).toMatchObject({ snippet: 'A🙂', page: { nextOffset: 5 }, provenance: { kind: 'excerpt', sourceRunId } })
    const next = (await call({ ...exact, offsetBytes: first.page?.nextOffset })).matches[0]
    expect(first.snippet + next.snippet).toBe(text)
    expect(await call({ ...exact, offsetBytes: 2 })).toMatchObject({ status: 'invalid-cursor', matches: [] })

    // Adversarial storage returns real bytes for a different run with the same key.
    storageRunId = 'foreign'
    const crossRun = await call(selector)
    expect(crossRun).toMatchObject({ status: 'corrupt', matches: [] })
    expect(JSON.stringify(crossRun)).not.toContain('FOREIGN-BODY-ONLY')
    stale = true
    expect(await call(exact)).toMatchObject({ status: 'missing', matches: [] })
    expect(hostProbes).toBe(6)
  })
  it('forwards only exact bounded selectors for its registered actor/task', async () => {
    const reads: unknown[] = []
    const params = {
      allowProjectArchive: true,
      registeredActor: () => ({ actor, userInputId: 'turn' }),
      repository: {
        async searchContextArchive(selector: unknown) {
          reads.push(selector)
          return { matches: [searchMatch], snapshotsSearched: 1 }
        },
      },
    }
    const reader = buildContextArchiveSearchReader(params)
    const scoped = { ...searchRequest, sourceRunIds: [searchMatch.runId] }
    for (const blocked of [
      { ...scoped, userInputId: 'foreign' },
      { ...scoped, actor: { ...actor, runId: 'foreign' } },
      { ...scoped, actor: { ...actor, rootRunId: 'foreign' } },
      { ...scoped, actor: { ...actor, agentId: 'foreign' } },
      { ...scoped, sourceRunIds: [] },
      { ...scoped, sourceRunIds: [searchMatch.runId, ' '] },
      { ...scoped, sourceRunIds: [null] },
      { ...scoped, sourceRunIds: ['\u0000'] },
      { ...scoped, sourceRunIds: ['\ud800'] },
      { ...scoped, sourceRunIds: 'exact/source%1' },
      { ...scoped, sourceRunIds: Array(17).fill(searchMatch.runId) },
    ]) {
      expect(await reader(blocked as never)).toMatchObject({ status: 'unavailable', matches: [] })
    }
    expect(await buildContextArchiveSearchReader({ ...params, allowProjectArchive: false })(scoped)).toMatchObject({ status: 'unavailable', matches: [] })
    expect(await buildContextArchiveSearchReader({ ...params, registeredActor: () => ({ actor, userInputId: 'turn', strictProjectReads: true }) })(scoped)).toMatchObject({ status: 'unavailable', matches: [] })
    expect(reads).toEqual([])
    expect((await reader({ ...scoped, projectId: 'foreign', path: '/outside' } as never)).matches).toHaveLength(1)
    expect((await reader(searchRequest)).matches).toHaveLength(1)
    expect(reads).toEqual([
      { query: 'archive match', limit: 6, sourceRunIds: ['exact/source%1'] },
      { query: 'archive match', limit: 6 },
    ])
  })

  it('drops unscoped hits and carries only validated byte offsets with body references', async () => {
    const message = { role: 'assistant', messageId: 'a'.repeat(64) } as const
    const clippedPrefix = '🙂'.repeat(2500)
    const { text: _text, ...bodyReference } = createContextArchiveBody(
      `${clippedPrefix}archive match`,
    )
    const checked = {
      ...searchMatch,
      role: message.role,
      message,
      toolName: '@openbuff/transcript:assistant',
      toolCallId: conversationArchiveKey(message),
      body: bodyReference,
      matchOffsetBytes: Buffer.byteLength(clippedPrefix, 'utf8'),
    }
    let matches: ContextArchiveSearchMatch[] = [
      { ...checked, runId: `${checked.runId}0` },
      checked,
    ]
    const reader = buildContextArchiveSearchReader({
      allowProjectArchive: true,
      registeredActor: () => ({ actor, userInputId: 'turn' }),
      repository: {
        async searchContextArchive() {
          return { matches, snapshotsSearched: matches.length }
        },
      },
    })
    const scoped = { ...searchRequest, sourceRunIds: [checked.runId] }
    expect((await reader(scoped)).matches).toEqual([checked])
    matches = [{ ...checked, matchOffsetBytes: 0 }]
    expect((await reader(scoped)).matches[0]?.matchOffsetBytes).toBe(0)
    for (const invalid of [
      { ...checked, body: undefined },
      { ...checked, matchOffsetBytes: -1 },
      { ...checked, matchOffsetBytes: 0.5 },
      { ...checked, matchOffsetBytes: bodyReference.utf8Bytes },
      { ...checked, matchOffsetBytes: bodyReference.utf8Bytes + 1 },
    ]) {
      matches = [invalid]
      expect(await reader(scoped)).toMatchObject({ status: 'unavailable', matches: [] })
    }
  })
})
