import type { ServedConversationStatus } from '@codebuff/common/types/served-conversation'
import type { CoordinationPeer, WorkspaceWorkerView } from '@openbuff/sdk'

import type { ActivityDrafts } from './agent-activity'
import type { ChatHistoryEntry } from './chat-history'
import type { InputValue, PendingAttachment } from '../types/store'

export type WorkspaceRoute =
  | { readonly kind: 'workspace' | 'activity' | 'jobs' | 'extensions' | 'changes' | 'terminal' | 'problems' | 'workboard' | 'views' | 'preferences' | 'dock' | 'keymap' }
  | { readonly kind: 'files'; readonly location?: Readonly<{ path: string; line: number }> }
  | { readonly kind: 'history'; readonly chatId?: string }
  | { readonly kind: 'coordination'; readonly peerId?: string }
  | { readonly kind: 'managed'; readonly workerId?: string; readonly runId?: string }

export function workspaceRouteKey(route: WorkspaceRoute) {
  switch (route.kind) {
    case 'history': return JSON.stringify([route.kind, route.chatId])
    case 'coordination': return JSON.stringify([route.kind, route.peerId])
    case 'managed': return JSON.stringify([route.kind, route.workerId, route.runId])
    default: return route.kind
  }
}

export function pushWorkspaceRoute(stack: readonly WorkspaceRoute[], next: WorkspaceRoute): readonly WorkspaceRoute[] {
  const key = workspaceRouteKey(next)
  const previous = stack.findIndex((route) => workspaceRouteKey(route) === key)
  if (previous < 0) return stack.length < 8 ? [...stack, next] : stack
  // A new explicit location targets the one retained Files pane; never mount a second editor owner.
  if (next.kind === 'files' && next.location) {
    // A Problems jump reuses the one editor, but Back must return to the selected diagnostic.
    if (stack.at(-1)?.kind === 'problems') return [...stack.filter((_, index) => index !== previous), next]
    return [...stack.slice(0, previous), next]
  }
  return previous === stack.length - 1 ? stack : stack.slice(0, previous + 1)
}

export function popWorkspaceRoute(stack: readonly WorkspaceRoute[]): readonly WorkspaceRoute[] {
  return stack.length ? stack.slice(0, -1) : stack
}

export type WorkspaceStatus =
  | 'Ready' | 'Active' | 'Waiting for input' | 'Blocked' | 'Stopping' | 'Finished'
  | 'Saved' | 'Unavailable' | 'Idle' | 'Presence not shared' | 'Last seen active' | 'Last seen idle'
  | 'Interrupted' | 'Last seen' | 'Admitted' | 'Reserved' | 'Cancelled' | 'Partial' | 'Failed' | 'Never launched' | 'Cleanup unconfirmed'

export type WorkspaceCheckpointObservation = {
  freshness: 'live' | 'last-seen'
  status: ServedConversationStatus
}

export type WorkspaceSessionRow = Readonly<{
  key: string
  id: string
  kind: 'current' | 'saved' | 'linked' | 'managed'
  runId?: string
  title: string
  status: WorkspaceStatus
  available: boolean
  lastSeen?: boolean
  detail?: string
}>

export type CurrentWorkspaceSession = {
  id: string
  attached: boolean
  active: boolean
  stopping: boolean
  waitingForInput: boolean
  blocked: boolean
  termination?: string
  title?: string
  checkpoint?: WorkspaceCheckpointObservation
}

export function currentWorkspaceStatus(session: CurrentWorkspaceSession): WorkspaceStatus {
  if (session.stopping) return 'Stopping'
  if (session.waitingForInput) return 'Waiting for input'
  if (session.blocked) return 'Blocked'
  if (session.active) return 'Active'
  if (session.attached) {
    if (!session.checkpoint) return 'Unavailable'
    const { status, freshness } = session.checkpoint
    if (freshness === 'last-seen') return 'Last seen'
    if (status.liveTurn) return 'Active'
    if (status.phase === 'running') return 'Interrupted'
    if (status.phase === 'completed') return 'Finished'
    return 'Ready'
  }
  if (session.termination === 'completed') return 'Finished'
  if (session.termination === 'cancelled') return 'Cancelled'
  if (session.termination === 'cleanup_failure') return 'Cleanup unconfirmed'
  if (session.termination && ['budget_exhausted', 'step_exhausted', 'deadline_exhausted'].includes(session.termination)) return 'Partial'
  if (session.termination) return 'Blocked'
  return 'Ready'
}

function currentSessionDetail(session: CurrentWorkspaceSession) {
  if (!session.attached) return session.active || session.waitingForInput || session.stopping
    ? 'Local · current session'
    : 'Local · ready to type; no live work verified in this session'
  if (!session.checkpoint) return 'Attached · no authenticated checkpoint status'
  const { status, freshness } = session.checkpoint
  const phase = status.liveTurn ? 'turn active' : status.phase === 'running' ? 'interrupted turn' : status.phase === 'completed' ? 'settled' : 'empty session'
  const capture = !status.hasCheckpoint ? 'no checkpoint' : status.omitted ? 'partial checkpoint retained' : 'checkpoint retained'
  return `${freshness === 'live' ? 'Attached' : 'Last seen'} · ${phase} · ${capture}`
}

/** Linked presence is not a local or reattachable conversation. */
export function projectWorkspaceSessions(input: {
  current: CurrentWorkspaceSession
  saved?: readonly ChatHistoryEntry[]
  peers?: readonly CoordinationPeer[]
  peerPresenceStale?: boolean
}): WorkspaceSessionRow[] {
  const { current } = input
  const rows: WorkspaceSessionRow[] = [{
    key: `session:${current.id}`, id: current.id, kind: 'current',
    title: current.title || 'Current conversation', status: currentWorkspaceStatus(current),
    available: true, detail: currentSessionDetail(current),
  }]
  const seen = new Set(rows.map((row) => row.key))
  if (!current.attached) for (const item of input.saved ?? []) {
    const key = `session:${item.chatId}`
    if (seen.has(key)) continue
    seen.add(key)
    rows.push({
      key, id: item.chatId, kind: 'saved', title: item.lastPrompt,
      status: item.captureUnavailable ? 'Unavailable' : item.terminalOutcome === 'completed' ? 'Finished' : item.terminalOutcome === 'cancelled' ? 'Cancelled' : item.terminalOutcome ? 'Blocked' : 'Saved',
      available: !item.captureUnavailable,
      detail: 'Local history · not a live connection',
    })
  }
  for (const peer of input.peers ?? []) {
    const key = `linked:${peer.id}`
    if (seen.has(key)) continue
    seen.add(key)
    const observed = peer.grants.includes('observe') ? peer.active : undefined
    const status = observed === undefined ? 'Presence not shared' : observed
      ? input.peerPresenceStale ? 'Last seen active' : 'Active'
      : input.peerPresenceStale ? 'Last seen idle' : 'Idle'
    rows.push({ key, id: peer.id, kind: 'linked', title: peer.label, status,
      available: !input.peerPresenceStale, ...(input.peerPresenceStale && { lastSeen: true }),
      detail: `${peer.role === 'lead' ? 'Lead' : 'Orchestrator'} · Linked presence, not a local conversation`,
    })
  }
  return rows
}

export function projectWorkspaceWorkers(workers: readonly WorkspaceWorkerView[]): WorkspaceSessionRow[] {
  return workers.map((worker) => {
    const stale = worker.freshness === 'last-seen' || (worker.phase === 'admitted' && !worker.live)
    const terminal = worker.terminal?.outcome
    const status: WorkspaceStatus = worker.cleanup === 'unconfirmed' || worker.phase === 'cleanup-unconfirmed' ? 'Cleanup unconfirmed'
      : worker.phase === 'released' ? 'Never launched'
      : worker.phase === 'settled' ? terminal === 'completed' ? 'Finished' : terminal === 'cancelled' ? 'Cancelled'
        : terminal === 'partial' ? 'Partial' : terminal === 'failed' ? 'Failed' : 'Last seen'
      : stale ? 'Last seen'
      : worker.phase === 'reserved' ? 'Reserved'
      : worker.stopping ? 'Stopping'
      : worker.blockedOnApproval ? 'Waiting for input'
      : worker.execution === 'running' ? 'Active' : 'Admitted'
    const lastEvent = worker.events?.at(-1)?.label
    return {
      key: JSON.stringify(['worker', worker.sessionId, worker.runId]),
      kind: 'managed', id: worker.sessionId, runId: worker.runId,
      title: worker.label ?? `Assignment · ${worker.agentId}`, available: true, status,
      ...(stale && { lastSeen: true }),
      detail: [stale ? 'Last seen · no controls' : worker.live ? 'Live worker' : 'Retained assignment', lastEvent].filter(Boolean).join(' · '),
    }
  })
}

export type WorkspaceDraft = { input: InputValue; attachments: PendingAttachment[] }
export type WorkspaceDraftTarget = {
  scope: string
  chatId: string
  view?: { id: string; revision: string; savedChat: boolean }
  dockReturn?: true
}

export function workspaceSelectionScope(worktree: string, socketPath?: string) {
  return JSON.stringify(['workspace', worktree, socketPath ?? null])
}

export function workspaceActivityScope(workspace: string, chatId: string) {
  return JSON.stringify(['activity', workspace, chatId])
}

const MAX_RETAINED_SCOPES = 32
const EMPTY_ACTIVITY_DRAFTS: ActivityDrafts = Object.freeze({})

/** Transient operator UI state, never written to model history or shared with peers. */
export function createWorkspaceNavigationMemory() {
  const selections = new Map<string, string>()
  const drafts = new Map<string, WorkspaceDraft>()
  const guidance = new Map<string, ActivityDrafts>()
  const guidanceListeners = new Set<() => void>()
  const draftKey = (target: WorkspaceDraftTarget) => JSON.stringify([target.scope, target.chatId])
  const unusedGuidanceSlot = () => {
    for (const [scope, entries] of guidance)
      if (Object.values(entries).every((entry) => !entry.input.text && entry.phase !== 'queued')) return scope
    return undefined
  }
  return {
    selection(scope: string) { return selections.get(scope) },
    select(scope: string, key: string | null) {
      selections.delete(scope)
      if (key !== null) selections.set(scope, key)
      if (selections.size > MAX_RETAINED_SCOPES) selections.delete(selections.keys().next().value!)
    },
    activityDrafts(scope: string) { return guidance.get(scope) ?? EMPTY_ACTIVITY_DRAFTS },
    subscribeActivityDrafts(listener: () => void) {
      guidanceListeners.add(listener)
      return () => { guidanceListeners.delete(listener) }
    },
    canRetainActivityDraft(scope: string) {
      return guidance.has(scope) || guidance.size < MAX_RETAINED_SCOPES || unusedGuidanceSlot() !== undefined
    },
    updateActivityDrafts(scope: string, update: (drafts: ActivityDrafts) => ActivityDrafts) {
      const before = guidance.get(scope) ?? EMPTY_ACTIVITY_DRAFTS
      const next = update(before)
      if (next === before) return
      if (!Object.keys(next).length) guidance.delete(scope)
      else {
        if (!guidance.has(scope) && guidance.size >= MAX_RETAINED_SCOPES) {
          const reclaimable = unusedGuidanceSlot()
          if (reclaimable === undefined) return
          guidance.delete(reclaimable)
        }
        guidance.set(scope, next)
      }
      for (const listener of guidanceListeners) listener()
    },
    saveDraft(target: WorkspaceDraftTarget, draft: WorkspaceDraft) {
      const key = draftKey(target)
      if (!draft.input.text && !draft.attachments.length) { drafts.delete(key); return true }
      // Refuse navigation instead of silently evicting or truncating a draft.
      if (draft.input.text.length > 256 * 1024 || draft.attachments.length > 64 || (!drafts.has(key) && drafts.size >= MAX_RETAINED_SCOPES)) return false
      drafts.set(key, structuredClone(draft))
      return true
    },
    takeDraft(target: WorkspaceDraftTarget) {
      const key = draftKey(target)
      const draft = drafts.get(key)
      drafts.delete(key)
      return draft
    },
  }
}

export const workspaceNavigation = createWorkspaceNavigationMemory()
