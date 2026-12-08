import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { parseJobSourceLocation } from '../utils/job-source-location'
import { createTextDocument, type OutputDocument } from '../utils/output-document'
import { jobIdentityKey, jobLabel, observationTime, type JobIdentity } from '../utils/workspace-jobs-view'
import { readWorkspaceLineWindow } from '../workspace/workspace-lines'

import type { LocalWorkspaceJobs, ServedJobsOutput, WorkspaceJobOutputCursor, WorkspaceJobSummary } from '@openbuff/sdk'
import type { useServedWorkspaceJobs } from './use-served-workspace-jobs'
import type { WorkspaceFilesPort } from '../workspace/workspace-files'

const MAX_NEWER_CAPTURES = 8

type Page = {
  document: OutputDocument
  capturedAt: number
  nextBefore?: WorkspaceJobOutputCursor
}
type LocalSource = { local: LocalWorkspaceJobs; root: string; files: WorkspaceFilesPort }
type LogView = {
  target: JobIdentity
  source?: LocalSource
  page: Page
  newer: Page[]
  omittedNewer: boolean
}

export function useWorkspaceJobLog({ local, remote, suspended, isInputActive, sourceRoot, sourceFiles, currentJob }: {
  local?: LocalWorkspaceJobs
  remote: ReturnType<typeof useServedWorkspaceJobs>
  suspended?: boolean
  isInputActive?: () => boolean
  sourceRoot?: string
  sourceFiles?: WorkspaceFilesPort
  currentJob(target: JobIdentity): WorkspaceJobSummary | undefined
}) {
  const id = useId()
  const current = useRef<LogView | undefined>(undefined)
  const source = useMemo(() => local && sourceRoot && sourceFiles?.readRange
    ? { local, root: sourceRoot, files: sourceFiles } : undefined, [local, sourceRoot, sourceFiles])
  const context = useRef({ source, suspended, isInputActive, currentJob })
  context.current = { source, suspended, isInputActive, currentJob }
  const active = useCallback(() => !context.current.suspended && context.current.isInputActive?.() !== false, [])
  const pending = useRef<object | undefined>(undefined)
  const captureRef = useRef<((target: JobIdentity, before?: WorkspaceJobOutputCursor) => Promise<void>) | undefined>(undefined)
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
  useLayoutEffect(() => () => {
    pending.current = undefined
    current.current = undefined
  }, [])

  async function capture(target: JobIdentity, before?: WorkspaceJobOutputCursor) {
    if (!active() || pending.current) return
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
    if (!active()) return
    const latest = context.current.currentJob(target)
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
      kind: 'log',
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
      source: local && !target.generation ? source : undefined,
      page: { document, nextBefore: output.nextBefore, capturedAt },
      newer: newer.slice(-MAX_NEWER_CAPTURES),
      omittedNewer: !!before && (newer.length > MAX_NEWER_CAPTURES || !!old?.omittedNewer),
    })
    setStatus('')
  }
  captureRef.current = capture

  const openSource = useCallback(async (
    capture: OutputDocument, line: number, signal: AbortSignal, complete: (result: OutputDocument | string) => void,
  ) => {
    const retained = current.current
    if (!retained || retained.page.document !== capture || !active() || signal.aborted) return
    if (retained.target.generation) {
      complete('Source preview is unavailable for shared or attached Jobs.')
      return
    }
    if (!source || retained.source !== source || source !== context.current.source) {
      complete('Source preview requires the local worktree files port for this capture.')
      return
    }
    const exactJob = () => {
      const job = context.current.currentJob(retained.target)
      return !!job && job.state !== 'lost'
    }
    if (!exactJob()) {
      complete('Source preview unavailable · the exact job or its owner is unavailable.')
      return
    }
    // The tail can begin in the middle of a token (even inside another path).
    if (line === 0 && capture.availability === 'limited') {
      complete('No source preview from the possibly incomplete first line of this tail.')
      return
    }
    const location = Number.isInteger(line) && line >= 0 && line < capture.lineCount
      ? parseJobSourceLocation(capture.copyLine(line), source.root) : undefined
    if (!location) {
      complete('No unique in-worktree absolute path:line on this captured line.')
      return
    }
    const stillCurrent = () => !signal.aborted && active() && current.current === retained &&
      context.current.source === source && exactJob()
    if (!stillCurrent()) return
    try {
      const window = await readWorkspaceLineWindow(source.files, location.path, location.line, signal)
      if (!stillCurrent()) return
      // Index bare CR as a newline like the workspace reader, without changing
      // the bytes retained for export. CRLF already has a logical newline.
      const detail = createTextDocument({
        id: JSON.stringify([capture.revision, 'source', location.path, location.line]),
        title: `${location.path}:${location.line}`,
        text: window.text.replace(/\r(?!\n)/g, '\n'),
        availability: window.truncated ? 'limited' : 'retained',
        notice: `Current source · not a job-time snapshot${window.truncated ? ' · bounded window' : ''}`,
        provenance: { source: 'capture', freshness: 'captured', exact: true, identity: location.path,
          version: window.version, startLine: window.startLine },
        coverage: { captured: window.nextOffset - window.offset, total: window.byteLength, unit: 'UTF-8 bytes',
          reasons: ['Read from the current worktree on request', ...(window.lineTruncated ? ['Last line is partial'] : [])] },
      })
      complete({ ...detail, text: window.text })
    } catch {
      if (stillCurrent()) complete('Current source could not be read at that line. Check the file or retry.')
    }
  }, [active, source])

  function close() {
    if (!active()) return
    cancelPending()
    setStatus('')
    freeze()
  }
  function newer() {
    if (!active() || pending.current) return
    const old = current.current
    const page = old?.newer.at(-1)
    if (!old || !page) return
    freeze({ ...old, page, newer: old.newer.slice(0, -1) })
    setStatus('')
  }
  const refresh = useCallback(() => {
    if (current.current) void captureRef.current?.(current.current.target)
  }, [])
  const older = () => {
    const log = current.current
    if (log?.page.nextBefore) void capture(log.target, log.page.nextBefore)
  }
  return { view, current, status, loading, capture, cancelPending, close, newer, refresh, older, openSource }
}
