import type { ExecutionActor } from './contracts/client'
import type { BackgroundSettlementPersistence } from './background-settlement'
import type { AgentWorkspaceRequest, AgentWorkspaceResult } from './agent-workspace-jobs'
import type { CoordinationTaskCommand, CoordinationTaskRun, CoordinationTaskView } from './coordination-tasks'
import type { RunOutcome } from './run-outcome'

export const MAX_COORDINATION_TEXT = 4_096
export const MAX_COORDINATION_BATCH = 12

export type AgentAddress = `agent:${string}` | `session:${string}`
export type AgentMailKind = 'nudge' | 'handoff' | 'blocker'
export type AgentCompletionStatus =
  | 'completed'
  | 'partial'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'cleanup-unconfirmed'
export type AgentEnvelope = Readonly<{
  id: string
  kind: AgentMailKind | 'completion'
  from: AgentAddress
  label: string
  text: string
  createdAt: number
  completion?: Readonly<{
    jobId: string
    status: AgentCompletionStatus
    termination?: RunOutcome['termination']
    settlementPersistence?: BackgroundSettlementPersistence
    childRunId?: string
    truncated?: true
  }>
}>

import type { ManagedWorkerCommand } from './managed-workspace-workers'
import type { JSONValue } from './json'

export type AgentInboxInput =
  | { op: 'managed-task'; managedTask: ManagedWorkerCommand }
  | { op: 'workspace'; workspace: AgentWorkspaceRequest }
  | { op: 'task'; task:
      | { action: 'list' }
      | { action: 'offer'; to: string; text: string }
      | { action: 'status' | 'cancel'; id: string } }
  | { op: 'list'; after?: string }
  | { op: 'send'; to: string; kind: AgentMailKind; text: string }
  | { op: 'wait'; timeout_seconds?: number }
  | { op: 'cancel'; jobId: string }

export type AgentInboxReply = Readonly<{
  status:
    | 'ok'
    | 'queued'
    | 'ready'
    | 'timeout'
    | 'unavailable'
    | 'full'
    | 'cancelled'
    | 'too-late'
  id?: string
  errorMessage?: string
  targets?: readonly { address: AgentAddress; label: string; active: boolean }[]
  nextAfter?: AgentAddress
  pendingJobs?: readonly { jobId: string; label: string }[]
  task?: CoordinationTaskView
  tasks?: readonly CoordinationTaskView[]
  workspace?: AgentWorkspaceResult
  managedTask?: JSONValue
}>

export type AgentMailboxRequest = { actor: ExecutionActor } & (
  | { op: 'capabilities' | 'take' | 'closed' }
  | { op: 'await-owned'; signal?: AbortSignal }
  | { op: 'ack'; ids: readonly string[] }
  | {
      op: 'tool'
      actionId: string
      input: AgentInboxInput
      signal?: AbortSignal
    }
)

export type AgentMailboxReply = Readonly<{
  enabled?: boolean
  role?: CoordinationRole
  messages?: readonly AgentEnvelope[]
  toolReply?: AgentInboxReply
  /** The exit check waited for owned work, or an owned completion is ready to drain. */
  outstandingOwned?: boolean
}>
export type AgentMailboxFn = (
  request: AgentMailboxRequest,
) => AgentMailboxReply | Promise<AgentMailboxReply>

/** Exact worker custody supplied by the runtime, never by an operator request. */
export type DetachedWorkerIdentity = Readonly<{
  agentId: string
  agentType: string
  parentAgentId: string
  jobId: string
  label: string
}>

export type BackgroundAgentLifecycle = Readonly<{
  parent: ExecutionActor
  agentId: string
  agentType: string
  jobId: string
  state: 'launched' | 'settled'
  outcome?: AgentEnvelope
  /** This callback is trusted process-local and is never put on the wire. */
  cancel?: () => 'requested' | 'too-late' | 'unavailable'
}>

const hostOwnedBackgroundLifecycles = new WeakSet<object>()

/** Host-owned admission stays active even when the agent inbox is unavailable. */
export function keepHostBackgroundLifecycle<T extends (event: BackgroundAgentLifecycle) => unknown>(lifecycle: T): T {
  hostOwnedBackgroundLifecycles.add(lifecycle)
  return lifecycle
}

export function isHostBackgroundLifecycle(lifecycle: object | undefined): boolean {
  return lifecycle !== undefined && hostOwnedBackgroundLifecycles.has(lifecycle)
}

export type CoordinationGrant = 'observe' | 'message' | 'steer' | 'assign'
export type CoordinationRole = 'orchestrator' | 'lead'
export type CoordinationPeer = Readonly<{
  id: string
  grants: readonly CoordinationGrant[]
  label: string
  role: CoordinationRole
  active?: boolean
}>
export type CoordinationItem = AgentEnvelope &
  Readonly<{ read: boolean; sequence: number }>
export type CoordinationSnapshot = Readonly<{
  id: string
  label: string
  role: CoordinationRole
  revision: number
  peers: readonly CoordinationPeer[]
  inbox: readonly CoordinationItem[]
  tasks?: readonly CoordinationTaskView[]
}>
export type CoordinationControl =
  | { op: 'snapshot' }
  | { op: 'wait'; revision: number }
  | { op: 'invite'; grants: readonly CoordinationGrant[] }
  | { op: 'link'; code: string }
  | { op: 'unlink'; peer: string }
  | { op: 'read'; ids: readonly string[] }
  | { op: 'send'; peer: string; kind: AgentMailKind; text: string }
  | { op: 'steer'; peer: string; text: string }
  | { op: 'role'; role: CoordinationRole }
  | { op: 'task'; command: CoordinationTaskCommand }
export type CoordinationControlReply = Readonly<{
  status:
    | 'ok'
    | 'unavailable'
    | 'denied'
    | 'full'
    | 'queued'
    | 'not-delivered'
    | 'applied'
  message?: string
  code?: string
  snapshot?: CoordinationSnapshot
  task?: CoordinationTaskView
  tasks?: readonly CoordinationTaskView[]
  /** Full instructions only on an authenticated participant's explicit detail request. */
  taskPrompt?: string
  /** Returned only by the exact worker's successful host claim. */
  taskRun?: CoordinationTaskRun
}>
