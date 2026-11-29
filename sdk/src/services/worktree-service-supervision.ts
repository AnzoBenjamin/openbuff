import type { ServedJobsReply } from '@codebuff/common/types/served-jobs'
import type {
  WorktreeServiceRequest,
  WorktreeServiceReply,
  WorktreeServiceView,
} from '@codebuff/common/types/worktree-services'

import {
  findServiceEvidence,
  type WorktreeOwnerCensus,
} from './worktree-job-census'
import type { WorktreeServiceReservations } from './worktree-service-reservations'

export type WorktreeServiceEvidence = {
  jobId: string
  id: string
  fingerprint: string
  ready: boolean
  state: string
  canStop: boolean
  cleanup?: 'confirmed' | 'unconfirmed'
}
export type WorktreeServiceStop = {
  scope: string
  serviceId: string
  jobId: string
}

type Lease = { id: string; expiresAt: number; released?: true }
type ExpiringSlot = {
  phase: WorktreeServiceView['phase']
  startBy: number
  launchLease: string
  jobId?: string
  updatedAt: number
  leases: readonly Lease[]
}

export const liveServiceLease = (lease: Lease, now: number) =>
  !lease.released && lease.expiresAt > now

export function expireWorktreeService<T extends ExpiringSlot>(
  row: T,
  now: number,
): T {
  let phase = row.phase
  if (
    row.phase === 'reserved' &&
    (now >= row.startBy ||
      !row.leases.some(
        (lease) => lease.id === row.launchLease && liveServiceLease(lease, now),
      ))
  )
    phase = 'retired'
  const noConsumers = !row.leases.some((lease) => liveServiceLease(lease, now))
  if (
    (row.phase === 'starting' && (now >= row.startBy || noConsumers)) ||
    (row.phase === 'ready' && noConsumers)
  )
    phase = row.jobId ? 'stopping' : 'unconfirmed'
  return phase === row.phase
    ? row
    : { ...row, phase, updatedAt: Math.max(row.updatedAt, now) }
}

const unavailable = { status: 'unavailable' } as const

/** Route a service stop only after the ledger has durably taken its one stop latch. */
export function createWorktreeServiceCustody(
  services: WorktreeServiceReservations | undefined,
  io: {
    census(): WorktreeOwnerCensus[]
    isLive(owner: string): boolean
    stop(effect: WorktreeServiceStop): Promise<ServedJobsReply>
  },
) {
  const sync = (scope: string): boolean => {
    if (!services) return false
    try {
      const owners = io.census()
      for (const stop of services.reconcile(scope, (jobId) =>
        findServiceEvidence(owners, scope, jobId, io.isLive),
      )) {
        void io
          .stop(stop)
          .then((reply) => {
            // A missing or failed response is not evidence of process death.
            if (
              reply.status !== 'receipt' ||
              reply.receipt.status === 'unconfirmed'
            )
              services.stopUnconfirmed(stop)
          })
          .catch(() => {
            /* The persisted latch cannot be replayed on restart. */
          })
      }
      return true
    } catch {
      // A stored ready row is not enough when custody cannot be refreshed.
      return false
    }
  }
  return {
    sync,
    control(
      scope: string,
      operator: string,
      request: WorktreeServiceRequest,
      signal: AbortSignal,
    ): WorktreeServiceReply {
      signal.throwIfAborted()
      if (!services) return unavailable
      if (!sync(scope) && request.op !== 'release') return unavailable
      const evidence =
        request.op === 'bind'
          ? findServiceEvidence(
              io.census(),
              scope,
              request.jobId,
              io.isLive,
              request.serviceId,
            )
          : undefined
      const reply = services.control(scope, operator, request, evidence)
      sync(scope)
      return reply
    },
  }
}
