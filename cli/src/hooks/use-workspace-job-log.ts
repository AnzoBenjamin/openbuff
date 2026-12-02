import { useId, useLayoutEffect, useRef, useState } from 'react'

import { createTextDocument, type OutputDocument } from '../utils/output-document'
import { jobIdentityKey, jobLabel, observationTime, type JobIdentity } from '../utils/workspace-jobs-view'

import type { LocalWorkspaceJobs, ServedJobsOutput, WorkspaceJobOutputCursor, WorkspaceJobSummary } from '@openbuff/sdk'
import type { useServedWorkspaceJobs } from './use-served-workspace-jobs'

const MAX_NEWER_CAPTURES = 8

type Page = {
  document: OutputDocument
  capturedAt: number
  nextBefore?: WorkspaceJobOutputCursor
}
type LogView = {
  target: JobIdentity
  page: Page
  newer: Page[]
  omittedNewer: boolean
}

export function useWorkspaceJobLog({ local, remote, suspended, currentJob }: {
  local?: LocalWorkspaceJobs
  remote: ReturnType<typeof useServedWorkspaceJobs>
  suspended?: boolean
  currentJob(target: JobIdentity): WorkspaceJobSummary | undefined
}) {
  const id = useId()
  const current = useRef<LogView | undefined>(undefined)
  const pending = useRef<object | undefined>(undefined)
  const [view, setView] = useState<LogView>()
  const [status, setStatus] = useState('')
  const [loading, setLoading] = useState(false)
  const freeze = (next?: LogView) => {
    current.current = next
    setView(next)
  }
  const cancelPending = (notice = '') => {
    if (!pending.current) return
    pending.current = undefined
    setLoading(false)
    setStatus(notice)
  }
  useLayoutEffect(() => {
    // Do not let a page replace the suspended reader, or a reply from a prior
    // authenticated connection replace the capture of a newer connection.
    cancelPending(suspended ? '' : 'Read interrupted. Showing any retained capture.')
  }, [suspended, remote.connection, local])
  useLayoutEffect(() => () => { pending.current = undefined }, [])

  async function capture(target: JobIdentity, before?: WorkspaceJobOutputCursor) {
    if (suspended || pending.current) return
    const job = currentJob(target)
    const old = current.current
    if (!job || job.state === 'lost') {
      setStatus('The exact job or its owner is unavailable.')
      return
    }
    const attempt = {}
    pending.current = attempt
    let output: ServedJobsOutput | undefined
    if (local && !before) {
      try {
        const tail = local.output(target.jobId)
        // The local port cannot accept a cursor, even if its object has one.
        if (tail) output = { text: tail.text, truncated: tail.truncated }
      } catch { /* The local capture may no longer be available. */ }
    } else if (target.generation) {
      setLoading(true)
      setStatus(before ? 'Reading older output…' : old ? 'Refreshing the captured tail…' : 'Reading captured output…')
      const reply = await remote.request({
        op: 'output', generation: target.generation, jobId: target.jobId,
        ...(before && { before }),
      })
      if (reply?.status === 'output') output = reply.output
    }
    if (pending.current !== attempt) return
    pending.current = undefined
    setLoading(false)
    const latest = currentJob(target)
    if (!output || !latest || latest.state === 'lost') {
      setStatus(old ? 'Requested page unavailable; showing the retained capture.' : 'No captured output is available for this job.')
      return
    }
    if (before && old && !output.text && !output.nextBefore) {
      freeze({ ...old, page: { ...old.page, nextBefore: undefined } })
      setStatus('No older text is retained in that range. Showing this capture.')
      return
    }
    const capturedAt = Date.now()
    const boundary = before ? `Before retained event ${before.sequence}, offset ${before.offset}` : 'Tail at capture time'
    const extent = output.nextBefore ? 'Older page available' : output.truncated ? 'Earlier output omitted' : 'No older page reported'
    const document = createTextDocument({
      id: `jobs:${id}:${jobIdentityKey(target)}:${before ? `${before.sequence}:${before.offset}` : 'tail'}`,
      title: `${jobLabel(job.label)} · log ${before ? 'page' : 'tail'}`,
      text: output.text,
      availability: output.truncated ? 'limited' : 'retained',
      notice: `${local ? 'Tail only' : before ? 'Older capture' : 'Captured tail'} · ${!output.text ? 'No output captured' : extent}`,
      provenance: { source: 'capture', freshness: 'captured', exact: true },
      coverage: {
        captured: new TextEncoder().encode(output.text).length,
        unit: 'UTF-8 bytes in this capture',
        reasons: [boundary, extent, `Captured ${observationTime(capturedAt)}`],
      },
    })
    const newer = before && old ? [...old.newer, old.page] : []
    freeze({
      target,
      page: { document, nextBefore: output.nextBefore, capturedAt },
      newer: newer.slice(-MAX_NEWER_CAPTURES),
      omittedNewer: !!before && (newer.length > MAX_NEWER_CAPTURES || !!old?.omittedNewer),
    })
    setStatus('')
  }

  function close() {
    if (suspended) return
    cancelPending()
    setStatus('')
    freeze()
  }
  function newer() {
    if (suspended || pending.current) return
    const old = current.current
    const page = old?.newer.at(-1)
    if (!old || !page) return
    freeze({ ...old, page, newer: old.newer.slice(0, -1) })
    setStatus('')
  }
  const refresh = () => {
    if (current.current) void capture(current.current.target)
  }
  const older = () => {
    const log = current.current
    if (log?.page.nextBefore) void capture(log.target, log.page.nextBefore)
  }
  return { view, current, status, loading, capture, cancelPending, close, newer, refresh, older }
}
