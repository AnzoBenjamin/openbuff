import {
  openLocalWorkspaceJobs,
  type WorkspaceServiceLease,
} from '@openbuff/sdk'
import type {
  WorktreeServiceReply,
  WorktreeServiceRequest,
} from '@codebuff/common/types/worktree-services'

type ServiceRequest = (
  request: WorktreeServiceRequest,
  signal?: AbortSignal,
) => Promise<WorktreeServiceReply>
type Notify = (status: string, message: string, data?: object) => void
const RENEW_MS = 30_000

export function pauseForService(ms: number, signal?: AbortSignal) {
  if (signal?.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

function watchOwnedCleanup(
  jobs: ReturnType<typeof openLocalWorkspaceJobs>,
  jobId: string,
) {
  let observed: 'confirmed' | 'unconfirmed' | undefined
  const ended = Promise.withResolvers<'confirmed' | 'unconfirmed'>()
  let unsubscribe = () => {}
  const inspect = () => {
    const job = jobs.job(jobId)
    // A missing row is not proof of exit. Never reach for a process ID.
    const outcome =
      job?.cleanup ?? (!job || job.state === 'lost' ? 'unconfirmed' : undefined)
    if (outcome) {
      observed = outcome
      ended.resolve(outcome)
      unsubscribe()
    }
  }
  unsubscribe = jobs.subscribe(inspect)
  inspect()
  return {
    get observed() {
      return observed
    },
    ended: ended.promise,
    close: unsubscribe,
  }
}

export async function retainWorkspaceServiceOwner(
  jobs: ReturnType<typeof openLocalWorkspaceJobs>,
  jobId: string,
  notify: Notify,
) {
  const owned = watchOwnedCleanup(jobs, jobId)
  try {
    if (!owned.observed)
      notify(
        'holding',
        'Retaining the original job owner until process cleanup is known. Use Jobs to inspect it.',
      )
    const outcome = await owned.ended
    notify(
      outcome === 'confirmed' ? 'stopped' : 'unconfirmed',
      outcome === 'confirmed'
        ? 'The owning host confirmed process cleanup.'
        : 'Process cleanup is unconfirmed; do not assume the service stopped.',
    )
    return outcome
  } finally {
    owned.close()
  }
}

/** The foreground process owns its own lease; the launching process also retains custody. */
export async function holdWorkspaceServiceLease(options: {
  lease: WorkspaceServiceLease
  jobs: ReturnType<typeof openLocalWorkspaceJobs>
  request: ServiceRequest
  signal: AbortSignal
  notify: Notify
}): Promise<number> {
  const { lease, jobs, request, signal, notify } = options
  const owned = lease.localJobId
    ? watchOwnedCleanup(jobs, lease.localJobId)
    : undefined
  const { id, name } = lease.service
  let failed = false
  let nextRenewal = Date.now() + RENEW_MS
  let unavailableSince: number | undefined
  try {
    while (!signal.aborted && !owned?.observed) {
      const renewing = Date.now() >= nextRenewal
      let reply: WorktreeServiceReply
      try {
        reply = await request(
          renewing
            ? { op: 'renew', serviceId: id, leaseId: lease.leaseId }
            : { op: 'list' },
          signal,
        )
      } catch {
        if (signal.aborted) break
        reply = { status: 'unavailable' }
      }
      if (signal.aborted) break
      if (reply.status === 'unavailable') {
        unavailableSince ??= Date.now()
        if (Date.now() - unavailableSince >= 8_000) {
          notify(
            'unavailable',
            'The service authority is unavailable. This lease cannot be kept alive safely.',
          )
          failed = true
          break
        }
      } else {
        unavailableSince = undefined
        const row =
          reply.status === 'renewed'
            ? reply.service
            : reply.status === 'list'
              ? reply.services.find((item) => item.id === id)
              : undefined
        if (row?.phase !== 'ready') {
          notify(
            'unavailable',
            'The original service is no longer verified ready.',
          )
          failed = true
          break
        }
        if (renewing && reply.status === 'renewed')
          nextRenewal = Date.now() + RENEW_MS
      }
      await pauseForService(1_000, signal)
    }
    if (owned?.observed && !signal.aborted && !failed) {
      // An exit during consumption is not a successful requested release.
      notify(
        'unavailable',
        'The owned service ended while this lease was active.',
      )
      failed = true
    }
    let release: WorktreeServiceReply
    try {
      release = await request(
        { op: 'release', serviceId: id, leaseId: lease.leaseId },
        AbortSignal.timeout(4_000),
      )
    } catch {
      release = { status: 'unavailable' }
    }
    if (release.status === 'released') {
      notify('released', `Released the lease on ${name}.`, {
        consumers: release.service.consumers,
      })
      if (owned && release.service.consumers > 0 && !owned.observed)
        notify(
          'holding',
          'Other leases are active. Keeping the original process owner alive.',
          { consumers: release.service.consumers },
        )
    } else {
      notify(
        'unconfirmed',
        'Lease release was not confirmed. It will expire if it cannot be renewed.',
      )
      failed = true
    }
    if (owned) {
      if (!owned.observed && release.status !== 'released')
        notify(
          'holding',
          'Keeping the original owner alive until cleanup is known. Use Jobs to inspect or stop it explicitly.',
        )
      if (
        !owned.observed &&
        release.status === 'released' &&
        release.service.phase === 'unconfirmed'
      )
        notify(
          'holding',
          'The relay cannot verify cleanup. The original owner will remain available in Jobs.',
        )
      const outcome = await owned.ended
      notify(
        outcome === 'confirmed' ? 'stopped' : 'unconfirmed',
        outcome === 'confirmed'
          ? 'The owning host confirmed process cleanup.'
          : 'Process cleanup is unconfirmed; do not assume the service stopped.',
      )
      if (outcome !== 'confirmed') failed = true
    }
    return failed ? 1 : 0
  } finally {
    owned?.close()
  }
}
