import { useEffect, useRef, useSyncExternalStore } from 'react'

import {
  identifyJob, isUnsettledStop, jobLabel, matchesJob,
  type JobsViewMemory, type JobStopObservation,
} from '../utils/workspace-jobs-view'
import type { useServedWorkspaceJobs } from './use-served-workspace-jobs'

import type { LocalWorkspaceJobs, WorkspaceJobStopReceipt, WorkspaceJobSummary } from '@openbuff/sdk'

type Remote = ReturnType<typeof useServedWorkspaceJobs>
type Inventory = ReturnType<LocalWorkspaceJobs['snapshot']>

export function useWorkspaceJobStops(memory: JobsViewMemory, remote: Remote, local?: Inventory) {
  const history = memory.stops
  const records = useSyncExternalStore(history.subscribe, history.getSnapshot)
  const sending = useRef(new Map<string, object | undefined>())
  const lookups = useRef<{ connection?: object; attempted: Map<string, number> }>({ attempted: new Map() })

  useEffect(() => {
    const { snapshot, connection } = remote
    if (!snapshot || !connection || remote.currentSnapshot(connection) !== snapshot) return
    const recent = new Set<string>()
    for (const receipt of snapshot.receipts) {
      recent.add(receipt.requestId)
      const job = receipt.generation === snapshot.generation
        ? snapshot.jobs.find((job) => job.jobId === receipt.jobId)
        : undefined
      mergeReceipt(receipt, job)
    }

    // Only lookup, never re-send. Stop replies in flight on the current lease
    // do not need a second request. A new lease (or an explicit retry) may
    // look up unresolved IDs immediately; ordinary revisions are throttled.
    if (lookups.current.connection !== connection)
      lookups.current = { connection, attempted: new Map() }
    const { attempted } = lookups.current
    for (const record of history.getSnapshot()) {
      if (!record.generation || !isUnsettledStop(record.status) || recent.has(record.requestId) ||
        sending.current.get(record.requestId) === connection) continue
      const last = attempted.get(record.requestId)
      if (last !== undefined && Date.now() - last < 20_000) continue
      attempted.set(record.requestId, Date.now())
      if (attempted.size > 64) attempted.delete(attempted.keys().next().value!)
      void remote.request({ op: 'receipt', requestId: record.requestId }).then((reply) => {
        if (reply?.status === 'receipt' && matchesReply(record, reply.receipt))
          mergeReceipt(reply.receipt)
        else if (record.status === 'sending') history.remember({ ...record, status: 'unknown' })
      })
    }
  }, [remote.snapshot, remote.connection, remote.currentSnapshot, remote.request, history, records])

  useEffect(() => {
    if (!local) return
    for (const stop of history.getSnapshot()) {
      if (stop.generation || stop.status !== 'requested' || stop.createdAt === undefined) continue
      const identity = { ...stop, createdAt: stop.createdAt }
      const job = local.jobs.find((job) => matchesJob(identity, job))
      if (job?.cleanup === 'confirmed') history.remember({ ...stop, status: 'confirmed' })
      else if ((job?.cleanup === 'unconfirmed' && !stop.priorUnconfirmed) || (!job && local.omitted === 0))
        history.remember({ ...stop, status: 'unconfirmed' })
    }
  }, [local, history])

  function mergeReceipt(receipt: WorkspaceJobStopReceipt, job?: WorkspaceJobSummary) {
    history.remember({
      ...receipt,
      at: receipt.requestedAt,
      ...(job && { label: jobLabel(job.label), createdAt: job.createdAt }),
    })
  }

  async function stopRemote(job: WorkspaceJobSummary, generation: string) {
    const record: JobStopObservation = {
      ...identifyJob(job, generation),
      requestId: crypto.randomUUID(), label: jobLabel(job.label), status: 'sending', at: Date.now(),
    }
    sending.current.set(record.requestId, remote.connection)
    if (!history.remember(record)) {
      sending.current.delete(record.requestId)
      return
    }
    const reply = await remote.request({ op: 'stop', generation, jobId: job.jobId, requestId: record.requestId })
    sending.current.delete(record.requestId)
    if (reply?.status === 'receipt' && matchesReply(record, reply.receipt)) mergeReceipt(reply.receipt, job)
    else history.remember({ ...record, status: reply?.status === 'full' || reply?.status === 'stale' ? reply.status : 'unknown' })
  }

  function stopLocal(job: WorkspaceJobSummary, jobs: LocalWorkspaceJobs) {
    const record: JobStopObservation = {
      ...identifyJob(job), requestId: crypto.randomUUID(), label: jobLabel(job.label),
      status: 'sending', at: Date.now(), priorUnconfirmed: job.cleanup === 'unconfirmed',
    }
    if (!history.remember(record)) return
    try { history.remember({ ...record, status: jobs.stop(job.jobId) }) }
    catch { history.remember({ ...record, status: 'unknown' }) }
  }

  return { records, stopRemote, stopLocal }
}

function matchesReply(target: JobStopObservation, receipt: WorkspaceJobStopReceipt) {
  return target.requestId === receipt.requestId && target.jobId === receipt.jobId && target.generation === receipt.generation
}
