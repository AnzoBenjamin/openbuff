import type { IndexManager } from '@codebuff/indexer'

export const INDEX_MAINTENANCE_INTERVAL_MS = 30_000

type MaintenanceScheduler = (tick: () => void, intervalMs: number) => () => void

const scheduleMaintenance: MaintenanceScheduler = (tick, intervalMs) => {
  const timer = setInterval(tick, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

/** Host-owned background refresh, separate from the read-only status poll. */
export function startIndexMaintenance(
  manager: Pick<IndexManager, 'refreshIfNeeded'>,
  schedule: MaintenanceScheduler = scheduleMaintenance,
): () => void {
  let active = true
  const stop = schedule(() => {
    if (active) manager.refreshIfNeeded()
  }, INDEX_MAINTENANCE_INTERVAL_MS)
  return () => {
    if (!active) return
    active = false
    stop()
  }
}
