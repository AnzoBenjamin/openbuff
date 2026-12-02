import { expect, test } from 'bun:test'
import { buildReadFilesResultV1, type ReadFilesItemV1 } from '@codebuff/common/tools/results/filesystem'
import type { JournalEventRow, JournalReader } from '@codebuff/common/types/contracts/agent-runtime'
import type { ToolMessage } from '@codebuff/common/types/messages/codebuff-message'
import type { ActionOutcome } from '@codebuff/common/types/run-outcome'
import { hashActionInput } from '@codebuff/common/util/action-outcomes'
import {
  getRetainedReadRefresh,
  getUnresolvedLiteralReadPath,
  parseReadFilesRecoveryPlan,
  takeReadFilesRecoveryWindow,
  type ReadFilesRecoveryState,
} from '../tools/read-files-recovery'

const paths = ['src/first.ts', 'src/second.ts']
const call = {
  toolName: 'read_files', toolCallId: 'read-1',
  input: { paths: ['src/file.ts'], around: paths.map(path => ({ path, match: 'anchor' })) },
}
const miss = (path: string, requestIndex: number) => ({
  selector: 'around' as const, requestIndex, path, status: 'error' as const,
  error: { code: 'no_match' as const, message: 'Not found', retryable: true, recovery: 'read_again' as const },
})
const wholeFile: ReadFilesItemV1 = {
  selector: 'file', requestIndex: 0, path: 'src/file.ts', status: 'ok', complete: true, template: false, content: 'file',
}
const around = (path: string, requestIndex: number): ReadFilesItemV1 => ({
  selector: 'around', requestIndex, path, status: 'ok', complete: true,
  content: 'anchor', sourceContent: 'anchor', startLine: 1, endLine: 1, totalLines: 1,
  match: 'anchor', occurrence: 1, totalOccurrences: 1,
})
function reply(items: ReadFilesItemV1[]): ToolMessage {
  return {
    role: 'tool', toolName: 'read_files', toolCallId: 'read-1', sentAt: 0,
    content: [{ type: 'json', value: buildReadFilesResultV1([wholeFile, ...items]) }],
  }
}

test('only a unique unresolved path from an exact preceding selector is eligible', () => {
  const oneMiss = reply([around(paths[0], 1), miss(paths[1], 2)])
  expect(getUnresolvedLiteralReadPath([call], [oneMiss])).toBe(paths[1])
  expect(getUnresolvedLiteralReadPath([call], [reply([miss(paths[1], 1), around(paths[0], 2)])])).toBeUndefined()
  expect(getUnresolvedLiteralReadPath([call], [reply([miss(paths[0], 1), miss(paths[1], 2)])])).toBeUndefined()
  expect(getUnresolvedLiteralReadPath([call], [reply([around(paths[0], 1), miss('src/unrequested.ts', 2)])])).toBeUndefined()
  expect(getUnresolvedLiteralReadPath([call], [{ ...oneMiss, toolCallId: 'another-call' }])).toBeUndefined()
  expect(getUnresolvedLiteralReadPath([call, { ...call, toolName: 'code_search' }], [oneMiss])).toBeUndefined()
})

test('a retained refresh requires a matching native receipt, a pending path, and uninterrupted paused lineage', () => {
  const file = 'src/pending.ts'
  const input = { around: [{ path: file, match: 'anchor' }] }
  const basis = { inputHash: hashActionInput('read_files', input) }
  const action: ActionOutcome = { runId: 'earlier', actionId: 'call', attemptId: 'attempt', toolName: 'read_files',
    outcome: 'succeeded', basis, effect: { status: 'unobserved', receiptIds: [], confirmedPaths: [] } }
  const fields = { toolName: action.toolName, attemptId: action.attemptId, basis }
  const pending = { terminal: true, runOutcome: { termination: 'paused', cause: { code: 'invalid_tool_calls_repeated' } } }
  const outcome = { ...fields, outcome: 'succeeded', result: [{ type: 'json', value: buildReadFilesResultV1([around(file, 0)]) }] }
  const reader: JournalReader & { eventsOfType: () => JournalEventRow[] } = {
    lastEvent: id => ({ eventType: 'step_boundary', seq: 1, stepNumber: 1, payload: id === 'unrelated' ? {} : pending }),
    events: () => [], toolResultForInput: () => undefined,
    toolResultFor: () => outcome,
    eventsOfType: () => [{ eventType: 'tool_call', seq: 0, stepNumber: 1, correlation: 'call', payload: { ...fields, input } }],
  }
  const params = { reader, previousRunId: 'latest', retainedRunIds: ['earlier', 'latest'],
    actions: [action], pendingFiles: [file] }
  expect(getRetainedReadRefresh(params)).toEqual({ ranges: [{ path: file, startLine: 1, endLine: 1 }] })
  expect(getRetainedReadRefresh({ ...params, pendingFiles: ['src/other.ts'] })).toBeUndefined()
  expect(getRetainedReadRefresh({ ...params, retainedRunIds: ['earlier', 'unrelated', 'latest'] })).toBeUndefined()
  expect(getRetainedReadRefresh({ ...params, actions: [{ ...action, attemptId: 'wrong-attempt' }] })).toBeUndefined()
  expect(getRetainedReadRefresh({ ...params, actions: [{ ...action, basis: { inputHash: 'wrong-basis' } }] })).toBeUndefined()
})

test('text recovery accepts only bounded explicit reads, never other actions', () => {
  expect(parseReadFilesRecoveryPlan('{"paths":["src/app.ts","tests/app.test.ts"]}')).toEqual({ paths: ['src/app.ts', 'tests/app.test.ts'] })
  const range = { path: 'src/app.ts', startLine: 2, endLine: 401 }
  expect(parseReadFilesRecoveryPlan('```json\n' + JSON.stringify({ ranges: [range] }) + '\n```')).toEqual({ ranges: [range] })
  for (const input of [
    '{}', '{"paths":[]}', '{"paths":["../outside.ts"]}', '{"paths":["/tmp/outside.ts"]}',
    '{"paths":["src/app.ts","src/app.ts"]}', '{"paths":["src/app.ts"],"edits":[]}',
    '{"ranges":[{"path":"src/app.ts","startLine":1,"endLine":401}]}',
    '{"ranges":[{"path":"src/app.ts","endLine":1}]}',
    'read_files({"paths":["src/app.ts"]})', '{"paths":["src/app.ts"]}\nextra', ' '.repeat(4097),
  ]) expect(parseReadFilesRecoveryPlan(input)).toBeUndefined()
})

test('a follow-up never replaces an explicit selector or retries more than once', () => {
  const state: ReadFilesRecoveryState = { pendingPath: paths[0], attempted: false }
  expect(takeReadFilesRecoveryWindow(state, { paths: [], around: [{ path: paths[1] }] })).toBeUndefined()
  expect(takeReadFilesRecoveryWindow(state, { paths: [] })).toEqual({ windows: [{ path: paths[0] }] })
  state.pendingPath = paths[1]
  expect(takeReadFilesRecoveryWindow(state, {})).toBeUndefined()
  expect(takeReadFilesRecoveryWindow({ attempted: false }, { paths: [] })).toBeUndefined()
})
