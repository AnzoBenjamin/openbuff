import type { JSONValue } from '@codebuff/common/types/json'
import type { ManagedWorkerCommand, ManagedWorkerLeadPort } from '@codebuff/common/types/managed-workspace-workers'

/** Attribution captured by the authenticated Lead mailbox, never from model text. */
export type WorkspaceWorkerLeadSource = Readonly<{ turnId: string; actorId: string; actionId: string }>
export type WorkspaceWorkerLeadDispatchPort = Omit<ManagedWorkerLeadPort, 'execute'> & {
  execute(command: ManagedWorkerCommand, signal: AbortSignal, source?: WorkspaceWorkerLeadSource): Promise<JSONValue>
}

/** Internal trusted-only runtime boundary for a consumed workspace worker reservation. */
export const managedWorkspaceWorker = Symbol('managed-workspace-worker')

export type WorkspaceWorkerEditReview = Readonly<{
  sessionId: string
  leadSessionId: string
  runId: string
  actionId: string
  cwd: string
  changes: unknown
  signal: AbortSignal
}>

export type ManagedWorkspaceWorkerRun = Readonly<{
  runId: string
  owns(): boolean
  allowedTools: ReadonlySet<string>
  reviewEdit?(actionId: string, changes: unknown, signal: AbortSignal): Promise<boolean>
}>
