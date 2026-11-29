/** Internal trusted-only runtime boundary for a consumed workspace worker reservation. */
export const managedWorkspaceWorker = Symbol('managed-workspace-worker')

export type WorkspaceWorkerEditReview = Readonly<{
  sessionId: string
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
