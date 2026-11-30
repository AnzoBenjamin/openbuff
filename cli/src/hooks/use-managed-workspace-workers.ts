import { useEffect, useState } from 'react'

import { captureManagedWorktreeOperator, getLocalWorkspaceWorkerHost } from '../utils/managed-workspace-workers'

import type { WorkspaceWorkerGrant, WorkspaceWorkerView } from '@openbuff/sdk'

type View = {
  cwd: string; lead: string
  scope: NonNullable<ReturnType<typeof getLocalWorkspaceWorkerHost>>
  worktrees: ReturnType<typeof captureManagedWorktreeOperator>
  grants: WorkspaceWorkerGrant[]; workers: WorkspaceWorkerView[]
  refresh(): void
}
export function useManagedWorkspaceWorkers(cwd: string, lead: string | undefined, enabled: boolean, isCurrent: (cwd: string, lead: string) => boolean) {
  const [view, setView] = useState<View>()
  useEffect(() => {
    if (!lead || !enabled) return
    const scope = getLocalWorkspaceWorkerHost(cwd, true)
    if (!scope) { setView(undefined); return }
    let active = true
    const worktrees = captureManagedWorktreeOperator(cwd, lead, scope.host.agentIds, () => active && isCurrent(cwd, lead))
    const refresh = () => {
      try {
        const { grants, reservations } = scope.host.list(lead)
        const workers = reservations.map((row) => scope.host.inspect(lead, row.sessionId)).filter((worker): worker is WorkspaceWorkerView => worker !== undefined)
        setView({ cwd, lead, scope, worktrees, grants, workers, refresh })
      } catch { setView(undefined) }
    }
    const release = scope.host.subscribe(refresh)
    refresh()
    return () => { active = false; release() }
  }, [cwd, lead, enabled, isCurrent])
  return enabled && view?.lead === lead && view?.cwd === cwd ? view : undefined
}
