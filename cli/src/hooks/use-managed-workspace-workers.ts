import { useEffect, useState } from 'react'

import { getLocalWorkspaceWorkerHost } from '../utils/managed-workspace-workers'

import type { WorkspaceWorkerGrant, WorkspaceWorkerView } from '@openbuff/sdk'

type View = {
  cwd: string; lead: string
  scope: NonNullable<ReturnType<typeof getLocalWorkspaceWorkerHost>>
  grants: WorkspaceWorkerGrant[]; workers: WorkspaceWorkerView[]
  refresh(): void
}
export function useManagedWorkspaceWorkers(cwd: string, lead: string | undefined, enabled: boolean) {
  const [view, setView] = useState<View>()
  useEffect(() => {
    if (!lead || !enabled) return
    const scope = getLocalWorkspaceWorkerHost(cwd, true)
    if (!scope) { setView(undefined); return }
    const refresh = () => {
      try {
        const { grants, reservations } = scope.host.list(lead)
        const workers = reservations.map((row) => scope.host.inspect(lead, row.sessionId)).filter((worker): worker is WorkspaceWorkerView => worker !== undefined)
        setView({ cwd, lead, scope, grants, workers, refresh })
      } catch { setView(undefined) }
    }
    const release = scope.host.subscribe(refresh)
    refresh()
    return release
  }, [cwd, lead, enabled])
  return enabled && view?.lead === lead && view?.cwd === cwd ? view : undefined
}
