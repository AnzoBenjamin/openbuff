import { expect, test } from 'bun:test'

import { getInitialAgentState } from '@codebuff/common/types/session-state'
import { assistantMessage } from '@codebuff/common/util/messages'
import { pageContextArchiveBody } from '@codebuff/common/util/context-archive-body'
import { findArchiveMatchSpan } from '@codebuff/common/util/context-archive-spans'
import { contextArchiveLocator } from '@codebuff/common/util/context-archive-message'

import { archivePreCompaction } from '../context-archive'
import { collectScopedArchiveExcerpts } from '../compaction-recovery'

function fixture() {
  const state = getInitialAgentState()
  state.runId = 'retained-root'
  const actor = {
    runId: 'current-root',
    rootRunId: 'current-root',
    agentId: state.agentId,
  }
  const now = Date.now()
  const text = `${'🦉 ordinary diagnostic '.repeat(1_000)}QuartzCutover acceptance: keep the public key format. Γ3`
  archivePreCompaction(
    state,
    [assistantMessage(text)],
    'semantic_compaction',
    6,
    now,
  )
  const snapshot = state.compactionArchive![0]
  const source = contextArchiveLocator(
    snapshot.messages[0],
    snapshot.provenance?.[0],
  )!
  const body =
    state.contextArchiveBodies![snapshot.provenance![0]!.body!.bodyId]
  return { state, actor, now, source, body, query: 'Check QuartzCutover' }
}

test('recovers the late match from retained full text instead of opening byte zero', async () => {
  const { state, actor, now, query } = fixture()
  const matches = await collectScopedArchiveExcerpts({
    state,
    actor,
    userInputId: 'input',
    now,
    query,
    deps: {},
  })
  expect(matches).toHaveLength(1)
  expect(matches[0]?.startByte).toBeGreaterThan(20_000)
  expect(matches[0]?.excerpt).toContain(
    'QuartzCutover acceptance: keep the public key format. Γ3',
  )
  expect(matches[0]?.excerpt).not.toContain('�')
})

test('reopens the exact authorized byte span on a reference-only restart and discards foreign candidates', async () => {
  const { state, actor, now, query, source, body } = fixture()
  delete state.contextArchiveBodies
  const hit = findArchiveMatchSpan(body.text, query)!
  const matches = await collectScopedArchiveExcerpts({
    state,
    actor,
    userInputId: 'input',
    now,
    query,
    deps: {
      searchContextArchive: async (request) => {
        expect(request.sourceRunIds).toEqual(['retained-root'])
        const match = {
          runId: 'retained-root',
          archivedAt: now,
          step: 0,
          toolName: source.name,
          toolCallId: source.id,
          body: {
            bodyId: body.bodyId,
            sha256: body.sha256,
            utf8Bytes: body.utf8Bytes,
          },
          snippet: 'QuartzCutover',
          matchOffsetBytes: hit.startByte,
        }
        return {
          matches: [{ ...match, runId: 'foreign-root' }, match],
          snapshotsSearched: 1,
        }
      },
      readContextArchiveBodyPage: async (request) => {
        expect(request.sourceRunId).toBe('retained-root')
        expect(request.offsetBytes).toBe(hit.startByte)
        const page = pageContextArchiveBody(body, request)
        if ('status' in page) return page
        return {
          status: 'ok',
          runId: 'retained-root',
          toolName: source.name,
          toolCallId: source.id,
          step: 0,
          bodyId: body.bodyId,
          sha256: body.sha256,
          utf8Bytes: body.utf8Bytes,
          ...page,
        }
      },
    },
  })
  expect(matches.map(({ sourceRunId }) => sourceRunId)).toEqual([
    'retained-root',
  ])
  expect(matches[0]?.excerpt).toContain('public key format')
})

test('never hides archive expiration with an earlier hot copy', async () => {
  const { state, actor, now, query } = fixture()
  const matches = await collectScopedArchiveExcerpts({
    state,
    actor: { ...actor, runId: state.runId! },
    userInputId: 'input',
    now,
    query,
    deps: {
      readContextArchiveBodyPage: async () => ({
        status: 'expired',
        reason: 'retention',
      }),
    },
  })
  expect(matches).toEqual([])
})
