import { expect, test } from 'bun:test'

import { activityTargetKey } from '../agent-activity'
import {
  createWorkspaceNavigationMemory,
  currentWorkspaceStatus,
  projectWorkspaceSessions,
  pushWorkspaceRoute,
  popWorkspaceRoute,
  workspaceRouteKey,
  workspaceActivityScope,
  workspaceSelectionScope,
} from '../workspace-navigation'

const current = { id: 'one', attached: false, active: false, stopping: false, waitingForInput: false, blocked: false }

test('drills through Activity and Coordination and unwinds to the exact parent', () => {
  const workspace = pushWorkspaceRoute([], { kind: 'workspace' })
  const activity = pushWorkspaceRoute(workspace, { kind: 'activity' })
  const peer = pushWorkspaceRoute(activity, { kind: 'coordination', peerId: 'peer-1' })
  const worker = pushWorkspaceRoute(peer, { kind: 'managed', workerId: 'worker-1', runId: 'run-1' })
  expect(popWorkspaceRoute(worker)).toEqual(peer)
  expect(popWorkspaceRoute(popWorkspaceRoute(worker))).toEqual(activity)
  expect(pushWorkspaceRoute(worker, { kind: 'workspace' })).toEqual(workspace)
  expect(pushWorkspaceRoute(peer, { kind: 'coordination', peerId: 'peer-1' })).toBe(peer)
  expect(workspaceRouteKey({ kind: 'managed', workerId: 'worker-1', runId: 'run-1' }))
    .not.toBe(workspaceRouteKey({ kind: 'managed', workerId: 'worker-1', runId: 'run-2' }))
})

test('Files and Changes are stable destinations that unwind to their exact origin', () => {
  const workspace = pushWorkspaceRoute([], { kind: 'workspace' })
  const files = pushWorkspaceRoute(workspace, { kind: 'files' })
  const changes = pushWorkspaceRoute(files, { kind: 'changes' })
  expect(popWorkspaceRoute(changes)).toEqual(files)
  expect(popWorkspaceRoute(files)).toEqual(workspace)
  expect(pushWorkspaceRoute(changes, { kind: 'files' })).toEqual(files)
  expect(workspaceRouteKey({ kind: 'files' })).not.toBe(workspaceRouteKey({ kind: 'changes' }))
})

test('prioritizes authoritative current lifecycle without inferring it from history', () => {
  expect(currentWorkspaceStatus({ ...current, active: true })).toBe('Active')
  expect(currentWorkspaceStatus({ ...current, active: true, waitingForInput: true })).toBe('Waiting for input')
  expect(currentWorkspaceStatus({ ...current, active: true, waitingForInput: true, stopping: true })).toBe('Stopping')
  expect(currentWorkspaceStatus({ ...current, blocked: true })).toBe('Blocked')
  expect(currentWorkspaceStatus({ ...current, termination: 'completed' })).toBe('Finished')
  expect(currentWorkspaceStatus({ ...current, termination: 'failed' })).toBe('Failed')
  expect(currentWorkspaceStatus({ ...current, termination: 'resource_failure' })).toBe('Failed')
  expect(projectWorkspaceSessions({ current: { ...current, termination: 'failed' } })[0]?.detail)
    .toContain('last run failed')
})

test('separates saved, current and linked identities, with no attached history fallback', () => {
  const saved = [{ chatId: 'one', lastPrompt: 'duplicate', timestamp: new Date(0), messageCount: 2 }, { chatId: 'two', lastPrompt: 'saved label', timestamp: new Date(0), messageCount: 2 }]
  const peers = [{ id: 'two', label: 'Private linked peer', role: 'lead' as const, grants: ['observe' as const], active: true }]
  const rows = projectWorkspaceSessions({ current, saved, peers, peerPresenceStale: true })
  expect(rows.map(({ key, status, available }) => [key, status, available])).toEqual([
    ['session:one', 'Ready', true], ['session:two', 'Saved', true], ['linked:two', 'Last seen active', false],
  ])
  expect(projectWorkspaceSessions({ current: { ...current, attached: true }, saved, peers }).map(({ kind }) => kind)).toEqual(['current', 'linked'])
})

test('saved outcomes retain their meaning without claiming live work', () => {
  const outcomes = ['completed', 'cancelled', 'cleanup_failure', 'budget_exhausted', 'step_exhausted', 'deadline_exhausted', 'failed', 'resource_failure', 'unknown']
  const rows = projectWorkspaceSessions({ current, saved: outcomes.map((terminalOutcome) => ({
    chatId: terminalOutcome, lastPrompt: 'Captured task', timestamp: new Date(0), messageCount: 2, terminalOutcome,
  })) }).slice(1)
  expect(rows.map(({ status }) => status)).toEqual([
    'Finished', 'Cancelled', 'Cleanup unconfirmed', 'Partial', 'Partial', 'Partial', 'Failed', 'Failed', 'Blocked',
  ])
  expect(rows.every(({ detail }) => detail?.includes('last captured state') && detail.includes('not a live connection'))).toBe(true)
})

test('Workspace keeps an attached last-seen checkpoint distinct from a live or finished session', () => {
  const status = { phase: 'running' as const, hasCheckpoint: true, omitted: true, liveTurn: false }
  const attached = { ...current, attached: true }
  expect(currentWorkspaceStatus({ ...attached, termination: 'completed' })).toBe('Unavailable')
  const live = projectWorkspaceSessions({ current: { ...attached, checkpoint: { status, freshness: 'live' } } })[0]
  expect(live).toMatchObject({ status: 'Interrupted', detail: 'Attached · interrupted turn · partial checkpoint retained' })
  const stale = projectWorkspaceSessions({ current: { ...attached, checkpoint: { status: { ...status, liveTurn: true }, freshness: 'last-seen' } } })[0]
  expect(stale).toMatchObject({ status: 'Last seen', detail: 'Last seen · turn active · partial checkpoint retained' })
})

test('composer destination remains exact to its worktree and chat scope', () => {
  const memory = createWorkspaceNavigationMemory()
  const firstScope = workspaceActivityScope(workspaceSelectionScope('worktree-a'), 'chat-a')
  const secondScope = workspaceActivityScope(workspaceSelectionScope('worktree-a'), 'chat-b')
  const guidance = { kind: 'guidance' as const, turnId: 'turn-a', agentId: 'worker-a' }
  memory.setComposerDestination(firstScope, { kind: 'lead', chatId: 'chat-a' })
  expect(memory.composerDestination(firstScope)).toEqual({ kind: 'lead', chatId: 'chat-a' })
  memory.setComposerDestination(firstScope, guidance)
  expect(memory.composerDestination(firstScope)).toEqual(guidance)
  expect(memory.composerDestination(secondScope)).toEqual({ kind: 'session' })
  memory.setComposerDestination(firstScope, { kind: 'session' })
  expect(memory.composerDestination(firstScope)).toEqual({ kind: 'session' })
})

test('selection and draft identities are per worktree; an unsent draft is never silently evicted', () => {
  const memory = createWorkspaceNavigationMemory()
  memory.select('root-a', 'session:two')
  expect(memory.selection('root-a')).toBe('session:two')
  expect(memory.selection('root-b')).toBeUndefined()
  const draft = { input: { text: 'unsent draft', cursorPosition: 4, lastEditDueToNav: false }, attachments: [] }
  for (let i = 0; i < 32; i++) expect(memory.saveDraft({ scope: 'root-a', chatId: `${i}` }, draft)).toBe(true)
  expect(memory.saveDraft({ scope: 'root-a', chatId: 'overflow' }, draft)).toBe(false)
  expect(memory.takeDraft({ scope: 'root-b', chatId: '0' })).toBeUndefined()
  expect(memory.takeDraft({ scope: 'root-a', chatId: '0' })).toEqual(draft)
  expect(memory.takeDraft({ scope: 'root-a', chatId: '0' })).toBeUndefined()
})

test('guidance drafts and Activity position survive remount by exact scope, turn and actor', () => {
  const memory = createWorkspaceNavigationMemory()
  const local = workspaceSelectionScope('worktree-a')
  const attached = workspaceSelectionScope('worktree-a', '/serve.sock')
  const session = workspaceActivityScope(local, 'session-1')
  const first = activityTargetKey('turn-1', 'worker')
  const later = activityTargetKey('turn-2', 'worker')
  const pending = {
    turnId: 'turn-1', agentId: 'worker', label: 'Worker', phase: 'queued' as const,
    receiptId: 'receipt-1', input: { text: 'keep this', cursorPosition: 4, lastEditDueToNav: false },
  }
  memory.select(session, first)
  memory.updateActivityDrafts(session, () => ({ [first]: pending }))
  expect(memory.activityDrafts(session)[later]).toBeUndefined()
  for (const otherScope of [
    workspaceActivityScope(local, 'session-2'),
    workspaceActivityScope(attached, 'session-1'),
    workspaceActivityScope(workspaceSelectionScope('worktree-b'), 'session-1'),
  ]) {
    expect(memory.selection(otherScope)).toBeUndefined()
    expect(memory.activityDrafts(otherScope)).toEqual({})
  }
  memory.updateActivityDrafts(session, (before) => ({ [first]: { ...before[first]!, phase: 'unavailable' } }))
  expect(memory.selection(session)).toBe(first)
  expect(memory.activityDrafts(session)[first]).toEqual({ ...pending, phase: 'unavailable' })
  for (let index = 1; index < 32; index++) memory.updateActivityDrafts(`session-${index}`, () => ({ [first]: pending }))
  expect(memory.canRetainActivityDraft('overflow')).toBe(false)
  memory.updateActivityDrafts('overflow', () => ({ [later]: pending }))
  expect(memory.activityDrafts('overflow')).toEqual({})
  expect(memory.activityDrafts(session)[first]?.input).toEqual(pending.input)
  memory.updateActivityDrafts(session, () => ({}))
  expect(memory.canRetainActivityDraft('overflow')).toBe(true)
})
