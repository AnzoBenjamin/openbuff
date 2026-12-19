import { useEffect, useState } from 'react'

import { captureManagedWorkspaceWorkerAccess, captureManagedWorktreeOperator, managedWorkerAgentIds } from '../utils/managed-workspace-workers'

import type { WorkspaceWorkerHost, WorkspaceWorkerObservation } from '@openbuff/sdk'
import type { ManagedWorkerControlTarget } from '../utils/managed-workspace-workers'

type Access = ReturnType<typeof captureManagedWorkspaceWorkerAccess>
type View = WorkspaceWorkerObservation & {
  cwd: string
  lead: string
  agentIds: readonly string[]
  worktrees: ReturnType<typeof captureManagedWorktreeOperator>
  refresh(): void
  controlScope(target?: ManagedWorkerControlTarget): ReturnType<Access['controlScope']>
}

/** A mounted panel is only a reader. Explicit controls revalidate a different guard. */
export function useManagedWorkspaceWorkers(cwd: string, lead: string | undefined, enabled: boolean, isCurrent: (cwd: string, lead: string) => boolean,
  isAuthenticatedReader: (cwd: string, lead: string) => boolean) {
  const [view, setView] = useState<View>()
  useEffect(() => {
    if (!lead || !enabled) { setView(undefined); return }
    let active = true
    let host: WorkspaceWorkerHost | undefined
    let unsubscribe: (() => void) | undefined
    let last: WorkspaceWorkerObservation | undefined
    const currentOperator = () => active && isCurrent(cwd, lead)
    const access = captureManagedWorkspaceWorkerAccess(cwd, lead, currentOperator, () => active && isAuthenticatedReader(cwd, lead))
    const agentIds = managedWorkerAgentIds()
    const worktrees = captureManagedWorktreeOperator(cwd, lead, agentIds, currentOperator)
    const refresh = () => {
      if (!active) return
      const next = access.localHost()
      if (host !== next) {
        unsubscribe?.()
        host = next
        unsubscribe = host?.subscribe(refresh)
      }
      let sample = access.read()
      if (sample.freshness === 'unavailable') {
        if (last && access.exact() && sample.workers.length === 0) sample = { ...sample, observedAt: last.observedAt,
          workers: last.workers.map((row) => ({ ...row, live: false, stopping: false, blockedOnApproval: false,
            freshness: row.freshness === 'retained' ? 'retained' : 'last-seen' })) }
        else if (!access.exact()) last = undefined
      } else if (sample.freshness === 'metadata' && last) {
        // A failed sidecar read may still prove ledger facts, but it need not
        // erase evidence previously read for these exact surviving records.
        const previous = new Map(last.workers.map((row) => [row.sessionId, row]))
        sample = { ...sample, workers: sample.workers.map((row) => {
          const prior = previous.get(row.sessionId)
          if (!prior?.events || prior.runId !== row.runId || prior.grantId !== row.grantId) return row
          return { ...prior, ...row, terminal: row.terminal, cleanup: row.cleanup ?? (prior.cleanup === 'unconfirmed' ? 'unconfirmed' : undefined),
            freshness: 'last-seen', live: false, stopping: false, blockedOnApproval: false }
        }) }
        last = sample
      } else last = sample
      setView({ ...sample, cwd, lead, agentIds, worktrees, refresh, controlScope })
    }
    const controlScope: View['controlScope'] = (target) => {
      if (!active) return undefined
      return access.controlScope(target)
    }
    refresh()
    // Detect an independently published revision or a newly opened local host.
    const poll = setInterval(refresh, 1500)
    return () => { active = false; clearInterval(poll); unsubscribe?.() }
  }, [cwd, lead, enabled, isCurrent, isAuthenticatedReader])
  return enabled && view?.lead === lead && view?.cwd === cwd ? view : undefined
}
