import { getInitialSessionState } from '@codebuff/common/types/session-state'
import { getStubProjectFileContext } from '@codebuff/common/util/file'
import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createWorkspaceSelectionAttachment } from '../source-selection'
import { bindWorkspaceReviewRun, createWorkspaceReviewRunStore } from '../workspace-review-run-links'
import type { FilesystemMutationEvent, RunState } from '@openbuff/sdk'

const noteId = 'a11ce000-0000-0000-0000-000000000000'
const revision = 'exact-saved-revision'
const secret = 'This note and patch are not copied into the link record.'

async function fixture(run: (f: Awaited<ReturnType<typeof createFixture>>) => Promise<void>) {
  const f = await createFixture()
  try { await run(f) } finally { await rm(f.tmp, { recursive: true, force: true }) }
}

async function createFixture() {
  const tmp = await mkdtemp(path.join(tmpdir(), 'review-run-links-'))
  const root = path.join(tmp, 'worktree'), state = path.join(tmp, 'profile-state')
  await mkdir(root)
  const saved = createWorkspaceSelectionAttachment({ root, path: 'source.ts', kind: 'changes',
    startLine: 5, endLine: 5, revision, truncated: false, text: secret,
  }, 'attachment', { noteId, revision, root })!
  const store = () => createWorkspaceReviewRunStore(root, state)
  let current = true, warnings = 0
  const tracker = (overrides: Partial<Parameters<typeof bindWorkspaceReviewRun>[0]> = {}) => bindWorkspaceReviewRun({
    attachments: [saved], root, stateDir: state, chatId: 'chat', chatSessionId: 'chat-session',
    userMessageId: 'user-message', aiMessageId: 'ai-message', isCurrent: () => current,
    onUnavailable: () => { warnings++ }, ...overrides,
  })
  return { tmp, root, state, saved, store, tracker, loseOwner: () => { current = false }, warnings: () => warnings }
}

function result(runId: string, termination: 'completed' | 'cancelled' = 'completed'): RunState {
  const sessionState = getInitialSessionState(getStubProjectFileContext())
  sessionState.mainAgentState.runId = runId
  return {
    sessionState,
    output: { type: 'lastMessage', value: [] },
    runOutcome: { termination, cause: { code: 'fixture_reason', message: secret } },
    taskAcceptance: { status: 'accepted', oracle: 'host-oracle', basis: secret },
  }
}

function mutation(overrides: Partial<FilesystemMutationEvent> = {}): FilesystemMutationEvent {
  return {
    owner: { rootRunId: 'actual-current-run', runId: 'actual-child-actor' },
    toolName: 'edit_transaction', callId: 'call-1', operationId: 'operation-1', receiptId: 'receipt-1',
    workspaceRevision: 1, workspaceSnapshotId: 'workspace.v1.1.digest',
    actions: [{ action: 'move', path: 'source.ts', destinationPath: 'renamed.ts',
      beforeHash: `sha256:${'a'.repeat(64)}`, afterHash: `sha256:${'a'.repeat(64)}` }], ...overrides,
  }
}

test('reopens exact private submission and upgrades the same ID to a registered run and bounded receipt evidence', () => fixture(async f => {
  const tracker = f.tracker({ attachments: [f.saved, { ...f.saved, id: 'duplicate-capture' }] })!
  expect(await f.store().list(noteId, revision)).toEqual([])
  await tracker.recordSubmission()
  const [submission] = await f.store().list(noteId, revision)
  expect(submission).toMatchObject({ kind: 'submission', noteId, revision, chatId: 'chat',
    chatSessionId: 'chat-session', userMessageId: 'user-message', aiMessageId: 'ai-message',
    contentDigest: f.saved.reviewProvenance?.contentDigest,
  })
  expect(submission && 'runId' in submission).toBe(false)

  tracker.onFilesystemMutation(mutation()) // No root registration yet.
  tracker.onRootRunRegistered('actual-current-run')
  tracker.onRootRunRegistered('not-a-second-registration')
  tracker.onFilesystemMutation(mutation({ owner: { rootRunId: 'foreign-run', runId: 'foreign-child' } }))
  tracker.onFilesystemMutation(mutation({ owner: undefined }))
  tracker.onFilesystemMutation(mutation())
  tracker.onFilesystemMutation(mutation()) // Duplicate observer event.
  await tracker.finish(result('actual-current-run'))
  tracker.onFilesystemMutation(mutation({ callId: 'late-call' }))

  const [link] = await f.store().list(noteId, revision)
  expect(link).toMatchObject({ id: submission?.id, kind: 'run', runId: 'actual-current-run',
    terminalOutcome: { termination: 'completed', causeCode: 'fixture_reason' },
    verifiedAcceptance: { status: 'accepted', oracle: 'host-oracle' },
    receipts: [{ runId: 'actual-child-actor', receiptId: 'receipt-1', callId: 'call-1', operationId: 'operation-1',
      actions: mutation().actions }], receiptsTruncated: false,
  })
  expect(JSON.stringify(link)).not.toContain(secret)
  expect(await f.store().list(noteId, revision + '-moved')).toEqual([])
  expect(await f.store().list('a11ce001-0000-0000-0000-000000000000', revision)).toEqual([])
  const other = path.join(f.tmp, 'other-worktree')
  await mkdir(other)
  expect(await createWorkspaceReviewRunStore(other, f.state).list(noteId, revision)).toEqual([])
  expect(await readdir(f.root)).toEqual([])
  const [directory] = await readdir(path.join(f.state, 'editor-recovery'))
  const location = path.join(f.state, 'editor-recovery', directory!)
  const [file] = await readdir(location)
  expect(await readFile(path.join(location, file!), 'utf8')).not.toContain(secret)
  if (process.platform !== 'win32') {
    expect((await stat(location)).mode & 0o777).toBe(0o700)
    expect((await stat(path.join(location, file!))).mode & 0o777).toBe(0o600)
  }
}))

test('does not use a prior session ID or unverified acceptance and keeps distinct chat turns', () => fixture(async f => {
  const submissionOnly = f.tracker()!
  const actualRun = f.tracker({ chatId: 'other-chat', aiMessageId: 'other-ai' })!
  await Promise.all([submissionOnly.recordSubmission(), actualRun.recordSubmission()])
  actualRun.onRootRunRegistered('actual-current-run')
  await Promise.all([submissionOnly.finish(result('previous-turn')), actualRun.finish(result('previous-turn', 'cancelled'))])
  const links = await f.store().list(noteId, revision)
  expect(links).toHaveLength(2)
  expect(links.find(link => link.kind === 'submission')).toMatchObject({
    chatId: 'chat', terminalOutcome: { termination: 'completed' },
  })
  expect(links.find(link => link.kind === 'run')).toMatchObject({
    chatId: 'other-chat', runId: 'actual-current-run', terminalOutcome: { termination: 'cancelled' },
  })
  expect(JSON.stringify(links)).not.toContain('previous-turn')
  expect(JSON.stringify(links)).not.toContain('verifiedAcceptance')
}))

test('records only bounded observations and refuses late callbacks after the Chat owner changes', () => fixture(async f => {
  const tracker = f.tracker()!
  await tracker.recordSubmission()
  tracker.onRootRunRegistered('actual-current-run')
  for (let i = 0; i < 50; i++) tracker.onFilesystemMutation(mutation({ callId: `bounded-${i}` }))
  f.loseOwner()
  tracker.onFilesystemMutation(mutation({ callId: 'late-call' }))
  await tracker.finish(result('actual-current-run'))
  const [link] = await f.store().list(noteId, revision)
  if (link?.kind !== 'run') throw new Error('Expected registered link')
  expect(link.receipts).toHaveLength(32)
  expect(link.receiptsTruncated).toBe(true)
  expect(link.terminalOutcome).toBeUndefined()
  expect(link.verifiedAcceptance).toBeUndefined()
}))

test('ignores altered attachment bytes and fails open when private storage is unusable', () => fixture(async f => {
  expect(f.tracker({ attachments: [{ ...f.saved, content: 'edited' }] })).toBeUndefined()
  const tracker = f.tracker({ stateDir: path.join(f.root, 'forbidden-in-tree') })!
  await tracker.recordSubmission()
  tracker.onRootRunRegistered('actual-current-run')
  tracker.onFilesystemMutation(mutation())
  await tracker.finish(result('actual-current-run'))
  expect(f.warnings()).toBe(1)
  expect(await readdir(f.root)).toEqual([])
}))

test('does not carry a bound submission across worktree replacement', () => fixture(async f => {
  const tracker = f.tracker()!
  await tracker.recordSubmission()
  await rename(f.root, `${f.root}-old`)
  await mkdir(f.root)
  tracker.onRootRunRegistered('actual-current-run')
  await tracker.finish(result('actual-current-run'))
  expect(f.warnings()).toBe(1)
  expect(await f.store().list(noteId, revision)).toEqual([])
}))

if (process.platform !== 'win32') test('does not follow a private-state symlink', () => fixture(async f => {
  const target = path.join(f.tmp, 'elsewhere')
  await mkdir(target)
  await symlink(target, f.state)
  const tracker = f.tracker()!
  await tracker.recordSubmission()
  expect(f.warnings()).toBe(1)
  expect(await readdir(target)).toEqual([])
  await expect(f.store().list(noteId, revision)).rejects.toThrow()
}))
