import { expect, test } from 'bun:test'
import path from 'node:path'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

import { languageDiagnostics } from '../../editor/editor-language-actions'
import { WorkspaceProblems, isWorkspaceProblemLocation } from '../workspace-problems'

import type { ChatMessage } from '../../types/chat'

const root = path.resolve('/problem-fixture')
const file = 'src/file.ts'
const normalized = (message: string, version = 0) => languageDiagnostics({ items: [{ message, severity: 2,
  range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } },
}] }, { path: file, version, text: 'one\r\ntwo' })
const attempt = (problems: WorkspaceProblems, version = 0, isCurrent = () => true, name = file) =>
  problems.beginEditor({ path: name, revision: version, bufferVersion: version, isCurrent })!

const message = (id: string, fields: Partial<ChatMessage> = {}): ChatMessage => ({ id, variant: 'ai', timestamp: '', content: '', ...fields })

test('a new exact publication replaces its producer batch, including a successful empty publication', () => {
  const problems = new WorkspaceProblems(root)
  let changes = 0
  const stop = problems.subscribe(() => changes++)
  const first = attempt(problems)
  const offered = normalized('previous warning')
  expect(first.publish(offered)).toBe(true)
  const before = problems.getSnapshot()
  expect(problems.getSnapshot()).toBe(before)
  const prior = before.batches[0]!
  expect(Object.isFrozen(before.batches)).toBe(true)
  expect(Object.isFrozen(prior)).toBe(true)
  expect(Object.isFrozen(prior.diagnostics[0])).toBe(true)
  offered[0]!.message = 'mutated input'
  expect(prior.diagnostics[0]!.message).toBe('previous warning')
  expect(prior).toMatchObject({ source: 'editor', revision: 0, freshness: 'live' })
  expect(prior.diagnostics[0]).toMatchObject({ path: file, line: 2, column: 1, severity: 'warning' })

  const other = attempt(problems, 0, () => true, 'src/other.ts')
  expect(other.publish(normalized('other warning'))).toBe(true)
  const second = attempt(problems, 1)
  expect(second.publish(normalized('replacement warning', 1))).toBe(true)
  expect(problems.getSnapshot().batches.flatMap(batch => batch.diagnostics.map(row => row.message)).sort()).toEqual(['other warning', 'replacement warning'])
  expect(attempt(problems, 2).publish([])).toBe(true)
  expect(problems.getSnapshot().batches.flatMap(batch => batch.diagnostics.map(row => row.message))).toEqual(['other warning'])
  expect(before.batches[0]).toBe(prior)
  expect(changes).toBeGreaterThanOrEqual(4)
  stop()
})

test('preempted requests and mismatched or retired buffer evidence never regain a live location', () => {
  const problems = new WorkspaceProblems(root)
  let bufferVersion = 0
  const first = attempt(problems, 0, () => bufferVersion === 0)
  expect(first.publish(normalized('first'))).toBe(true)
  const published = problems.getSnapshot().batches[0]!
  const location = problems.editorLocation(published, published.diagnostics[0]!)!
  expect(location).toEqual({ path: file, line: 2 })
  expect(isWorkspaceProblemLocation(location)).toBe(true)
  expect(problems.canOpenEditor(location)).toBe(true)
  expect(new WorkspaceProblems(root).canOpenEditor(location)).toBe(false)

  const pending = attempt(problems, 0)
  expect(problems.canOpenEditor(location)).toBe(false)
  bufferVersion = 1
  const next = attempt(problems, 1, () => bufferVersion === 1)
  expect(pending.publish(normalized('late'))).toBe(false)
  pending.retire()
  expect(next.publish(normalized('current', 1))).toBe(true)
  const current = problems.getSnapshot().batches[0]!
  const reopened = problems.editorLocation(current, current.diagnostics[0]!)!
  bufferVersion++
  expect(problems.canOpenEditor(reopened)).toBe(false)
  problems.refreshEditor()
  expect(problems.getSnapshot().batches[0]!.freshness).toBe('stale')
  bufferVersion--
  expect(problems.canOpenEditor(reopened)).toBe(false)
  expect(problems.editorLocation(current, current.diagnostics[0]!)).toBeUndefined()
  expect(attempt(problems, 2).publish(normalized('wrong buffer version', 1))).toBe(false)
  expect(problems.getSnapshot().batches[0]!.diagnostics[0]!.message).toBe('current')
})

test('Task captures retain only bounded compiler locations with an unambiguous workspace basis', () => {
  const problems = new WorkspaceProblems(root)
  const output = [
    'arbitrary prose references src/pretend.ts:1',
    'src/file.ts(2,3): error TS2322: types differ',
    'prefix src/pretend.ts:3:1: error: may be a log prefix',
    `${path.join(root, 'src', 'absolute.ts')}:7:2: warning: selected capture`,
    'https://host.invalid/a.go:9:1: error: external',
    '..\\outside.ts:1:1: error: outside',
    '../outside.ts:1:1: error: outside',
    './.env:1:1: error: sensitive',
    '.git/config:1:1: error: internal',
    'src/zero.ts:0:1: error: invalid line',
    'src/last.ts:2:1: error: incomplete fragment',
  ].join('\n')
  expect(problems.observeTaskOutput({ id: 'task', revision: 2, text: output, truncated: true })).toBe(1)
  const earlier = problems.getSnapshot().batches[0]!
  expect(earlier.diagnostics[0]).toMatchObject({ path: 'src/absolute.ts', line: 7, severity: 'warning' })
  expect(problems.observeTaskOutput({ id: 'task', revision: 3, cwd: root, text: output, truncated: true })).toBe(2)
  const task = problems.getSnapshot().batches[0]!
  expect(task).toMatchObject({ source: 'task', freshness: 'captured', revision: 3, limited: true })
  expect(task.diagnostics.map(row => row.path)).toEqual([file, 'src/absolute.ts'])
  expect(problems.editorLocation(task, task.diagnostics[0]!)).toBeUndefined()
  expect(problems.observeTaskOutput({ id: 'task', revision: 1, cwd: root, text: 'src/old.ts:2: error: replay', truncated: false })).toBe(0)
  expect(problems.getSnapshot().batches[0]).toBe(task)
  expect(problems.beginEditor({ path: '../outside.ts', revision: 1, bufferVersion: 1, isCurrent: () => true })).toBeUndefined()
})

test('the current conversation supplies only declared tool diagnostics and provider causes', () => {
  const problems = new WorkspaceProblems(root)
  const row = { file, range: { start: { line: 2, column: 1 } }, severity: 'error', message: 'structured check', source: 'tsc', code: 'TS2322' }
  const evidence = message('turn', { content: 'src/no.ts:1: error: not a structured diagnostic',
    runOutcome: { termination: 'failed', cause: { origin: 'provider', code: 'rate_limit', message: 'retry later' } },
    blocks: [
      { type: 'tool', toolName: 'run_targeted_validation', toolCallId: 'check-1', input: {}, lifecycle: 'failed',
        outputRaw: [{ type: 'json', value: { schemaVersion: 1, workspaceRevision: 9, results: [{ hookName: 'check', diagnostics: [row, { ...row, file: '../elsewhere.ts' }] }] } }] },
      { type: 'tool', toolName: 'run_terminal_command', toolCallId: 'terminal-1', input: {},
        outputRaw: [{ type: 'json', value: { stdout: 'src/no.ts:2: error: prose', nested: { diagnostics: [row] } } }] },
    ] })
  problems.observeMessages([evidence])
  const snapshot = problems.getSnapshot()
  expect(snapshot.batches).toHaveLength(2)
  const check = snapshot.batches.find(batch => batch.receipt === 'check-1')!
  expect(check).toMatchObject({ revision: 9, freshness: 'captured', diagnostics: [{ path: file, line: 2, message: 'structured check' }] })
  expect(snapshot.batches.find(batch => batch.receipt === 'turn')?.diagnostics[0]).toMatchObject({ message: 'retry later', severity: 'error' })
  expect(problems.editorLocation(check, check.diagnostics[0]!)).toBeUndefined()
  problems.observeMessages([{ ...evidence, content: 'changed stream prose' }])
  expect(problems.getSnapshot()).toBe(snapshot)
  problems.observeMessages([message('unrelated')])
  expect(problems.getSnapshot().batches).toEqual([])
})

test('bounded captures never silently present the retained diagnostic prefix as complete', () => {
  const problems = new WorkspaceProblems(root)
  const line = 'src/file.ts:2:1: warning: retained\n'
  const text = Array.from({ length: 300 }, (_, index) => `${line.trim()} ${index}\n`).join('')
  const count = problems.observeTaskOutput({ id: 'bounded', revision: 1, cwd: root, text, truncated: false })
  expect(count).toBeGreaterThan(0)
  expect(count).toBeLessThan(300)
  expect(problems.getSnapshot().batches[0]!.limited).toBe(true)
})

test('TV-05c observeVerificationResult projects diagnostics with freshness, stale/revoked/dismissed handling, and path containment', () => {
  const problems = new WorkspaceProblems(root)
  const manifestHash = 'a'.repeat(64)
  const makeVerResult = (overrides?: Partial<VerificationResult>): VerificationResult => ({
    schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
    resultId: 'ver-res-1',
    planId: 'plan-1',
    adapterId: 'rust-cargo',
    adapterVersion: '1.0.0',
    toolchainVersion: 'rustc 1.99.1',
    projectRoot: root,
    scope: 'src',
    inputManifestHash: manifestHash,
    outcome: 'fail',
    freshness: 'fresh',
    claimKind: 'check',
    parserComplete: true,
    payload: {
      kind: 'diagnostics',
      truncated: false,
      items: [
        { file: 'src/lib.rs', line: 12, column: 5, severity: 'error', code: 'E0382', message: 'borrow of moved value' },
        { file: '../escape.rs', line: 1, column: 1, severity: 'error', code: 'E0001', message: 'escaped path must be dropped' },
      ],
    },
    evidenceRefs: [],
    ...overrides,
  })

  // 1. Fresh matching manifest projects as live and drops escaped paths
  problems.observeVerificationResult({ result: makeVerResult(), currentManifestHash: manifestHash })
  let batch = problems.getSnapshot().batches.find((b) => b.source === 'verification')
  expect(batch).toBeDefined()
  expect(batch!.freshness).toBe('live')
  expect(batch!.diagnostics).toHaveLength(1)
  expect(batch!.diagnostics[0]).toMatchObject({ path: 'src/lib.rs', line: 12, code: 'E0382', producer: 'rust-cargo' })
  // Verification batches never grant editor-buffer jump authority
  expect(problems.editorLocation(batch!, batch!.diagnostics[0]!)).toBeUndefined()

  // 2. Manifest drift marks the batch stale
  problems.observeVerificationResult({ result: makeVerResult(), currentManifestHash: 'b'.repeat(64) })
  batch = problems.getSnapshot().batches.find((b) => b.source === 'verification')
  expect(batch!.freshness).toBe('stale')

  // 3. Revoked receipt marks the batch stale even when manifest matches
  problems.observeVerificationResult({ result: makeVerResult(), currentManifestHash: manifestHash, revoked: true })
  batch = problems.getSnapshot().batches.find((b) => b.source === 'verification')
  expect(batch!.freshness).toBe('stale')

  // 4. Dismissing removes the batch cleanly
  problems.observeVerificationResult({ result: makeVerResult(), dismissed: true })
  expect(problems.getSnapshot().batches.find((b) => b.source === 'verification')).toBeUndefined()
})
