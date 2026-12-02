import { cleanActivityText } from './agent-activity'

import type { WorkspaceJobStopReceipt, WorkspaceJobSummary } from '@openbuff/sdk'

export type JobsSourceKind = 'process' | 'shared' | 'attached'
export const jobsSourceLabel: Record<JobsSourceKind, string> = {
  process: 'This Openbuff process',
  shared: 'Shared worktree',
  attached: 'Attached worktree',
}

export type JobIdentity = { jobId: string; generation?: string; createdAt: number }
export const identifyJob = (job: WorkspaceJobSummary, generation?: string): JobIdentity => ({
  jobId: job.jobId, generation, createdAt: job.createdAt,
})
export const jobIdentityKey = (target: JobIdentity) =>
  JSON.stringify([target.generation ?? null, target.jobId, target.createdAt])
export const matchesJob = (target: JobIdentity, job: WorkspaceJobSummary, generation?: string) =>
  target.jobId === job.jobId && target.generation === generation && target.createdAt === job.createdAt

export const jobLabel = (text: string) => cleanActivityText(text).replace(/\s+/g, ' ').trim() || 'Background process'
const stateLabels: Record<WorkspaceJobSummary['state'], string> = {
  queued: 'Queued', running: 'Running', stopping: 'Stopping', completed: 'Exited',
  error: 'Failed', stopped: 'Stopped', lost: 'Lost', cancelled: 'Cancelled',
}
export const jobState = (job: WorkspaceJobSummary) => stateLabels[job.state]

export function jobAge(job: WorkspaceJobSummary, observedAt: number) {
  if (job.exitCode != null) return `exit ${job.exitCode}`
  const seconds = Math.max(0, Math.floor(((job.completedAt ?? observedAt) - job.createdAt) / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`
  return `${Math.floor(seconds / 86400)}d`
}

export function filterJobs(jobs: readonly WorkspaceJobSummary[], query: string) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return words.length === 0 ? jobs : jobs.filter((job) => {
    const text = `${jobLabel(job.label)} ${jobState(job)} ${job.exitCode == null ? '' : `exit ${job.exitCode}`}`.toLowerCase()
    return words.every((word) => text.includes(word))
  })
}

export const observationTime = (time: number) =>
  new Date(time).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'

export type StopStatus = WorkspaceJobStopReceipt['status'] | 'sending' | 'unknown' | 'full' | 'stale' | 'unavailable'
export type JobStopObservation = Omit<JobIdentity, 'createdAt'> & {
  createdAt?: number
  requestId: string
  label?: string
  status: StopStatus
  /** Display order; server clocks do not reorder already observed local intent. */
  at: number
  priorUnconfirmed?: boolean
}

export const isUnsettledStop = (status: StopStatus) =>
  status === 'sending' || status === 'unknown' || status === 'requested'

const MAX_STOP_OBSERVATIONS = 64
function createStopHistory() {
  let stops: readonly JobStopObservation[] = []
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => stops,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    hasRoom: () => stops.length < MAX_STOP_OBSERVATIONS || stops.some((stop) => !isUnsettledStop(stop.status)),
    remember(next: JobStopObservation): boolean {
      const known = stops.find((stop) => stop.requestId === next.requestId)
      if (known) {
        if (known.jobId !== next.jobId || known.generation !== next.generation ||
          (known.createdAt !== undefined && next.createdAt !== undefined && known.createdAt !== next.createdAt)) return false
        if (!isUnsettledStop(known.status) ||
          (known.status === 'requested' && (next.status === 'sending' || next.status === 'unknown')))
          return false
        if (known.status === next.status && (known.label || !next.label)) return true
        next = { ...known, status: next.status, label: known.label ?? next.label, createdAt: known.createdAt ?? next.createdAt }
        stops = stops.map((stop) => stop === known ? next : stop)
      } else {
        if (stops.length >= MAX_STOP_OBSERVATIONS) {
          const reclaim = stops.findLast((stop) => !isUnsettledStop(stop.status))
          if (!reclaim || (!isUnsettledStop(next.status) && next.at < reclaim.at)) return false
          stops = stops.filter((stop) => stop !== reclaim)
        }
        stops = [...stops, next].sort((a, b) => b.at - a.at)
      }
      for (const listener of listeners) listener()
      return true
    },
  }
}

export type JobsViewMemory = {
  selection?: JobIdentity
  filter: string
  stops: ReturnType<typeof createStopHistory>
}

function createViewMemory(): JobsViewMemory {
  return { filter: '', stops: createStopHistory() }
}

function createNavigation() {
  return {
    localOnly: false,
    process: createViewMemory(),
    shared: createViewMemory(),
    attached: createViewMemory(),
  }
}

const rememberedScopes = new Map<string, ReturnType<typeof createNavigation>>()
export function rememberJobsNavigation(scope?: string) {
  // Without the caller's exact worktree/authority identity, never share state
  // across visits. All of this is transient UI memory, not an authority cache.
  if (!scope) return createNavigation()
  const navigation = rememberedScopes.get(scope) ?? createNavigation()
  rememberedScopes.delete(scope)
  rememberedScopes.set(scope, navigation)
  if (rememberedScopes.size > 32) rememberedScopes.delete(rememberedScopes.keys().next().value!)
  return navigation
}
