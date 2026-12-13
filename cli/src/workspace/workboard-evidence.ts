import { readLocalJobs } from '../hooks/use-local-workspace-jobs'
import { createTextDocument, type OutputDocument } from '../utils/output-document'
import { inspectWorkspaceAttention, projectWorkspaceAttention, type WorkspaceAttentionSource } from '../utils/workspace-attention'
import { mergeWorkboardScopes, nextWorkboardItem, projectWorkboard, sameWorkboardItem, type WorkboardItem } from './workboard'
import { createReviewExport, type WorkspaceReviewPort } from './workspace-review'
import type { LocalWorkspaceJobs } from '@openbuff/sdk'

type Ports = {
  assignments: WorkspaceAttentionSource
  assignmentScope: string
  assignmentBoardScope?: string
  viewedAssignments: Set<string>
  viewed?: ReadonlySet<string>
  readDockJob?(): OutputDocument | undefined
  jobs?: LocalWorkspaceJobs
  review?: Pick<WorkspaceReviewPort, 'list'>
}

/** Produces only read-only evidence for the selected scope/observation. No work is accepted or restarted. */
export async function inspectWorkboardItem(item: WorkboardItem, ports: Ports, current: () => boolean, pick: 'next' | 'selected' = 'selected'): Promise<OutputDocument | undefined> {
  if (!current()) return
  const target = item.target
  const { assignments, assignmentScope, viewedAssignments, viewed } = ports
  const project = (snapshot: NonNullable<WorkspaceAttentionSource['snapshot']>) => projectWorkboard({
    scope: ports.assignmentBoardScope ?? item.scope, sessions: [], assignments: { ...assignments, snapshot },
    assignmentScope, viewedAssignments, viewed,
  })
  // The screen checks the other visible sources. A newer ledger can arrive before its next render.
  const stillFirst = (snapshot: NonNullable<WorkspaceAttentionSource['snapshot']>) => {
    const fresh = project(snapshot)
    const rows = target.kind === 'assignment' ? fresh : mergeWorkboardScopes([item], fresh)
    return sameWorkboardItem(item, nextWorkboardItem(rows))
  }
  const refresh = async () => {
    const original = assignments.snapshot
    if (!assignments.canObserve || assignments.error || !original) return
    const result = await assignments.control({ op: 'snapshot' })
    if (!current() || result.status !== 'ok' || result.snapshot?.id !== original.id || result.snapshot.revision < original.revision) return
    if (pick === 'next' && !stillFirst(result.snapshot)) return
    return result.snapshot
  }
  if (target.kind === 'assignment') {
    if (item.freshness !== 'live' || assignments.snapshot?.id !== target.inbox ||
        !sameWorkboardItem(item, project(assignments.snapshot).find(row => row.key === item.key))) return
    const attention = projectWorkspaceAttention(assignmentScope, assignments).find(entry => entry.task.id === target.task.id)
    if (attention) {
      let document: OutputDocument | undefined
      const ok = await inspectWorkspaceAttention({ scope: ports.assignmentScope, source: ports.assignments, item: attention,
        viewed: viewedAssignments, isCurrent: current, open: value => { document = value }, pick, stillFirst })
      return ok && current() ? document : undefined
    }
    const snapshot = await refresh()
    if (!snapshot || !sameWorkboardItem(item, project(snapshot).find(row => row.key === item.key))) return
    return createTextDocument({ id: item.stamp, title: 'Assignment · retained status',
      text: `${item.title}\nTask: ${target.task.id}\nLead: ${target.task.lead}\nWorker: ${target.task.worker}\nStatus: ${item.status}\n\n${target.task.summary ?? 'No report supplied.'}`,
      notice: 'Read-only task observation · not an acceptance or validation' })
  }
  const notes = target.kind === 'note' ? await ports.review?.list() : undefined
  if (!current()) return
  if (pick === 'next' && assignments.canObserve && assignments.snapshot && !assignments.error && !await refresh()) return
  if (target.kind === 'note') {
    const matches = notes?.filter(note => note.id === target.note.id)
    const fresh = matches?.length === 1 ? matches[0] : undefined
    if (!fresh || fresh.resolved || fresh.revision !== target.note.revision || JSON.stringify(fresh) !== JSON.stringify(target.note)) return
    return createReviewExport([fresh], () => undefined, 'markdown', 'unresolved')
  }
  if (target.kind === 'job') {
    if (ports.readDockJob) return ports.readDockJob()
    const snapshot = readLocalJobs(ports.jobs)
    if (!current() || !snapshot || item.freshness !== 'live' || snapshot.capabilities?.output === 'unavailable') return
    const candidates = projectWorkboard({ scope: item.scope, sessions: [], assignments: { canObserve: false, canLink: false },
      jobs: snapshot.jobs, jobsLive: true })
    if (!sameWorkboardItem(item, candidates.find(row => row.key === item.key))) return
    const output = ports.jobs?.output(target.job.jobId)
    if (!current() || !output) return
    return createTextDocument({ id: item.stamp, title: `Job log · ${item.title}`, text: output.text, kind: 'log',
      availability: output.truncated ? 'limited' : 'retained', notice: 'Exact local job tail · no effect or stop was requested' })
  }
  return createTextDocument({ id: item.stamp, title: `${item.source} · workboard observation`,
    text: `${item.title}\nStatus: ${item.status}\nSource: ${item.freshness}\nID: ${target.session.id}${target.session.runId ? '\nRun: ' + target.session.runId : ''}\n\n${item.detail ?? ''}`,
    notice: 'Read-only status, not authority to launch or resume · Esc Back' })
}
