import { readLocalJobs } from '../hooks/use-local-workspace-jobs'
import { createTextDocument, type OutputDocument } from '../utils/output-document'
import { inspectWorkspaceAttention, projectWorkspaceAttention, type WorkspaceAttentionSource } from '../utils/workspace-attention'
import { projectWorkboard, sameWorkboardItem, type WorkboardItem } from './workboard'
import { createReviewExport, type WorkspaceReviewPort } from './workspace-review'
import type { LocalWorkspaceJobs } from '@openbuff/sdk'

type Ports = {
  assignments: WorkspaceAttentionSource
  assignmentScope: string
  viewedAssignments: Set<string>
  jobs?: LocalWorkspaceJobs
  review?: Pick<WorkspaceReviewPort, 'list'>
}

/** Produces only read-only evidence for the selected scope/observation. No work is accepted or restarted. */
export async function inspectWorkboardItem(item: WorkboardItem, ports: Ports, current: () => boolean): Promise<OutputDocument | undefined> {
  if (!current()) return
  const target = item.target
  if (target.kind === 'assignment') {
    if (item.freshness !== 'live' || ports.assignments.snapshot?.id !== target.inbox) return
    const attention = projectWorkspaceAttention(ports.assignmentScope, ports.assignments).find(entry => entry.task.id === target.task.id &&
      entry.task.worker === target.task.worker && entry.task.lead === target.task.lead && entry.task.createdAt === target.task.createdAt &&
      entry.task.updatedAt === target.task.updatedAt && entry.task.status === target.task.status)
    if (attention) {
      let document: OutputDocument | undefined
      const ok = await inspectWorkspaceAttention({ scope: ports.assignmentScope, source: ports.assignments, item: attention,
        viewed: ports.viewedAssignments, isCurrent: current, open: value => { document = value }, pick: 'selected' })
      return ok && current() ? document : undefined
    }
    const result = await ports.assignments.control({ op: 'snapshot' })
    if (!current() || result.status !== 'ok' || result.snapshot?.id !== target.inbox ||
        result.snapshot.revision < (ports.assignments.snapshot?.revision ?? 0)) return
    const fresh = projectWorkboard({ scope: item.scope, sessions: [], assignments: { ...ports.assignments, snapshot: result.snapshot } })
    if (!sameWorkboardItem(item, fresh.find(row => row.key === item.key))) return
    return createTextDocument({ id: item.stamp, title: 'Assignment · retained status',
      text: `${item.title}\nTask: ${target.task.id}\nLead: ${target.task.lead}\nWorker: ${target.task.worker}\nStatus: ${item.status}\n\n${target.task.summary ?? 'No report supplied.'}`,
      notice: 'Read-only task observation · not an acceptance or validation' })
  }
  if (target.kind === 'note') {
    const notes = await ports.review?.list()
    if (!current()) return
    const matches = notes?.filter(note => note.id === target.note.id)
    const fresh = matches?.length === 1 ? matches[0] : undefined
    if (!fresh || fresh.resolved || fresh.revision !== target.note.revision || JSON.stringify(fresh) !== JSON.stringify(target.note)) return
    return createReviewExport([fresh], () => undefined, 'markdown', 'unresolved')
  }
  if (target.kind === 'job') {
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
