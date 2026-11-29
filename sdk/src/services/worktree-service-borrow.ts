import { randomUUID } from 'node:crypto'

import type {
  WorktreeServiceReply,
  WorktreeServiceRequest,
} from '@codebuff/common/types/worktree-services'
import type { ReservedWorktreeService } from './worktree-service-reservations'
import { liveServiceLease } from './worktree-service-supervision'

type Row = ReservedWorktreeService
export const describeWorktreeService = (row: Row, now: number) => ({
  id: row.id,
  name: row.name,
  phase: row.phase,
  ports: row.ports,
  consumers: row.leases.filter((lease) => liveServiceLease(lease, now)).length,
  startBy: row.startBy,
  ...(row.jobId && { jobId: row.jobId }),
})

/** Ready-only path. No caller of this branch can receive a launch proof. */
export function borrowWorktreeService(input: {
  rows: readonly Row[]
  scope: string
  operator: string
  now: number
  expiresAt: number
  maxLeases: number
  request: Extract<WorktreeServiceRequest, { op: 'borrowable' | 'borrow' }>
}): { reply: WorktreeServiceReply; update?: { before: Row; next: Row } } {
  const { rows, scope, operator, now, request } = input
  const scoped = rows.filter((row) => row.scope === scope)
  const ready = (row: Row) =>
    row.phase === 'ready' &&
    !!row.jobId &&
    row.leases.some((lease) => liveServiceLease(lease, now))
  const matching = (row: Row, approval: { name: string; approvalId: string }) =>
    ready(row) &&
    row.name === approval.name &&
    row.approvalId === approval.approvalId
  if (request.op === 'borrowable')
    return {
      reply: {
        status: 'list',
        services: scoped
          .filter((row) =>
            request.approvals.some((approval) => matching(row, approval)),
          )
          .map((row) => describeWorktreeService(row, now)),
      },
    }
  const previous = scoped.find((row) =>
    row.leases.some(
      (lease) =>
        lease.operator === operator && lease.requestId === request.requestId,
    ),
  )
  if (previous) {
    const lease = previous.leases.find(
      (lease) =>
        lease.operator === operator && lease.requestId === request.requestId,
    )!
    if (
      !lease.borrowed ||
      previous.name !== request.name ||
      previous.approvalId !== request.approvalId
    )
      return { reply: { status: 'conflict', reason: 'request-id' } }
    if (!matching(previous, request) || !liveServiceLease(lease, now))
      return { reply: { status: 'unavailable' } }
    return {
      reply: {
        status: 'joined',
        service: describeWorktreeService(previous, now),
        leaseId: lease.id,
      },
    }
  }
  const before = scoped.find((row) => matching(row, request))
  if (!before) return { reply: { status: 'unavailable' } }
  if (before.leases.length >= input.maxLeases)
    return { reply: { status: 'full' } }
  const lease = {
    id: randomUUID(),
    operator,
    requestId: request.requestId,
    expiresAt: input.expiresAt,
    borrowed: true as const,
  }
  const next = { ...before, leases: [...before.leases, lease] }
  return {
    reply: {
      status: 'joined',
      service: describeWorktreeService(next, now),
      leaseId: lease.id,
    },
    update: { before, next },
  }
}
