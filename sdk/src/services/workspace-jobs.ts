import { stripVTControlCharacters } from 'node:util'

import {
  jobRegistry,
  type Job,
  type JobState,
} from '@codebuff/common/util/job-registry'

import {
  localBackgroundWorktreeKey,
  pruneSettledJobs,
  stopWorkspaceBackgroundJob,
  workspaceBackgroundJobAdapter,
  type BackgroundJob,
} from '../tools/background-jobs'

import {
  WORKSPACE_JOBS_MAX_ROWS,
  WORKSPACE_JOB_MAX_OUTPUT,
  type ServedJobsOutput,
  type WorkspaceJobOutputCursor,
  type WorkspaceJobsCapabilities,
} from '@codebuff/common/types/served-jobs'

export type WorkspaceJobsSnapshot = Readonly<{
  jobs: readonly WorkspaceJobSummary[]
  omitted: number
  capabilities?: WorkspaceJobsCapabilities
}>
export type WorkspaceJobSummary = Readonly<{
  jobId: string
  label: string
  state: JobState
  runId: string
  sessionId?: string
  agentId: string
  createdAt: number
  completedAt?: number
  exitCode?: number | null
  cleanup?: 'confirmed' | 'unconfirmed'
  canStop: boolean
}>

type WorkspaceJobOutput = Readonly<{ text: string; truncated: boolean }>
export type WorkspaceJobStop = 'requested' | 'not-running' | 'unavailable'
export type LocalWorkspaceJobs = Readonly<{
  /** Whether the originally admitted worktree still occupies this path. */
  isCurrent?(): boolean
  snapshot(): WorkspaceJobsSnapshot
  output(jobId: string): WorkspaceJobOutput | undefined
  subscribe(listener: () => void): () => void
  stop(jobId: string): WorkspaceJobStop
}>

export const LOCAL_WORKSPACE_JOBS_CAPABILITIES: WorkspaceJobsCapabilities = Object.freeze({
  output: 'available',
  stop: 'available',
  interactive: 'unavailable',
  resize: 'unavailable',
  reattach: 'unavailable',
})

export type LiveWorkspaceJobs = LocalWorkspaceJobs &
  Readonly<{
    job(jobId: string): WorkspaceJobSummary | undefined
    outputPage(
      jobId: string,
      before?: WorkspaceJobOutputCursor,
      mask?: (text: string, truncated: boolean) => string,
    ): ServedJobsOutput | undefined
  }>

function displayText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r\n/g, '\n')
    .replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F\p{Cf}]/gu, '')
}

const active = (state: JobState) =>
  state === 'queued' || state === 'running' || state === 'stopping'

function summary(job: Job, adapter: BackgroundJob): WorkspaceJobSummary {
  const cleanup =
    adapter.processCleanup &&
    (adapter.processCleanup.status === 'complete' ? 'confirmed' : 'unconfirmed')
  const label = displayText(job.label).replace(/\s+/g, ' ').trim()
  return {
    jobId: job.jobId,
    label:
      label.length > 160
        ? `${label.slice(0, 159)}…`
        : label || 'Background process',
    state: job.state,
    runId: job.owner.rootRunId,
    ...(adapter.workspaceSessionId && { sessionId: adapter.workspaceSessionId }),
    agentId: job.owner.parentAgentId,
    createdAt: job.createdAt,
    ...(job.completedAt === undefined ? {} : { completedAt: job.completedAt }),
    ...(job.exitCode === undefined ? {} : { exitCode: job.exitCode }),
    ...(cleanup === undefined ? {} : { cleanup }),
    canStop:
      !!adapter.child.pid &&
      cleanup !== 'confirmed' &&
      (job.state === 'running' || cleanup === 'unconfirmed'),
  }
}

/** Operator-only local host projection. Does not recover jobs or expose a PID/log path. */
export function openLocalWorkspaceJobs(projectRoot: string): LiveWorkspaceJobs {
  const worktree = localBackgroundWorktreeKey(projectRoot)
  const isCurrent = () => {
    try {
      return localBackgroundWorktreeKey(projectRoot) === worktree
    } catch {
      return false
    }
  }
  const adapter = (id: string) => workspaceBackgroundJobAdapter(worktree, id)
  const outputPage: LiveWorkspaceJobs['outputPage'] = (jobId, before, mask) => {
    if (!isCurrent() || !adapter(jobId)) return undefined
    const snapshot = jobRegistry.snapshot(jobId)
    if (!snapshot) return undefined
    const chunks: { sequence: number; start: number; text: string }[] = []
    let length = 0
    for (const event of snapshot.events) {
      if (event.payload.type !== 'output' || !event.payload.data) continue
      chunks.push({
        sequence: event.sequence,
        start: length,
        text: event.payload.data,
      })
      length += event.payload.data.length
    }
    let end = length
    if (before) {
      const boundary = chunks.find(
        (chunk) => chunk.sequence === before.sequence,
      )
      if (!boundary || before.offset > boundary.text.length) {
        return snapshot.truncated &&
          before.sequence < (chunks[0]?.sequence ?? snapshot.nextCursor)
          ? { text: '', truncated: true }
          : undefined
      }
      end = boundary.start + before.offset
    }
    const raw = chunks.map(({ text }) => text).join('')
    const projected = mask ? mask(raw, snapshot.truncated) : raw
    // Source positions must stay stable after a credential is masked.
    if (projected.length !== raw.length) return undefined
    let start = Math.max(0, end - WORKSPACE_JOB_MAX_OUTPUT)
    if (start > 0 && /[\uDC00-\uDFFF]/.test(projected.charAt(start))) start++
    const oldest =
      start > 0 ? chunks.findLast((chunk) => chunk.start <= start) : undefined
    return {
      text: displayText(projected.slice(start, end)),
      truncated: start > 0 || snapshot.truncated,
      ...(oldest && {
        nextBefore: { sequence: oldest.sequence, offset: start - oldest.start },
      }),
    }
  }
  return Object.freeze({
    isCurrent,
    job(jobId: string) {
      if (!isCurrent()) return undefined
      const source = adapter(jobId)
      const record = source && jobRegistry.get(jobId)
      return source && record ? summary(record, source) : undefined
    },
    snapshot() {
      if (!isCurrent()) return { jobs: [], omitted: 0 }
      pruneSettledJobs()
      const rows = jobRegistry
        .list()
        .flatMap((job) => {
          if (job.kind !== 'process') return []
          const source = adapter(job.jobId)
          return source ? [summary(job, source)] : []
        })
        .sort(
          (a, b) =>
            Number(active(b.state)) - Number(active(a.state)) ||
            b.createdAt - a.createdAt ||
            a.jobId.localeCompare(b.jobId),
        )
      return {
        capabilities: LOCAL_WORKSPACE_JOBS_CAPABILITIES,
        jobs: rows.slice(0, WORKSPACE_JOBS_MAX_ROWS),
        omitted: Math.max(0, rows.length - WORKSPACE_JOBS_MAX_ROWS),
      }
    },
    output(jobId: string) {
      const page = outputPage(jobId)
      return page && { text: page.text, truncated: page.truncated }
    },
    outputPage,
    subscribe(listener: () => void) {
      let closed = false
      let queued = false
      const notify = () => {
        if (closed || queued) return
        queued = true
        queueMicrotask(() => {
          queued = false
          if (!closed) {
            try {
              listener()
            } catch {
              /* UI observation does not own the process. */
            }
          }
        })
      }
      const cancel = jobRegistry.subscribeAll((job, event) => {
        if (job.kind !== 'process') return
        if (adapter(job.jobId)) notify()
        else if (
          event.payload.type === 'lifecycle' &&
          event.payload.state === 'running'
        ) {
          // The adapter publishes its initialized scope in the same turn as
          // the registry start event. Never notify for another worktree.
          queueMicrotask(() => {
            if (adapter(job.jobId)) notify()
          })
        }
      })
      return () => {
        closed = true
        cancel()
      }
    },
    stop(jobId: string) {
      try {
        return isCurrent()
          ? stopWorkspaceBackgroundJob(worktree, jobId)
          : 'unavailable'
      } catch {
        return 'unavailable'
      }
    },
  })
}
