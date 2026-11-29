import { createHash, randomUUID } from 'node:crypto'

import {
  agentWorkspaceRequestSchema,
  type AgentWorkspaceJob,
  type AgentWorkspaceRequest,
} from '@codebuff/common/types/agent-workspace-jobs'
import type { AgentInboxReply } from '@codebuff/common/types/agent-coordination'
import type { ExecutionActor } from '@codebuff/common/types/contracts/client'
import {
  borrowableServiceApprovalSchema,
  type BorrowableServiceApproval,
  type WorktreeServiceView,
} from '@codebuff/common/types/worktree-services'

import { worktreeScope } from './worktree-job-directory'
import {
  ownsWorktreeJobsScope,
  type WorktreeJobsViewer,
} from './worktree-jobs-relay'

/** Trusted embedding options. Raw command definitions and grants never reach the model. */
export type WorkspaceAgentJobsAccess = {
  connect(cwd: string, operator: string): Promise<WorktreeJobsViewer>
  /** Only approvals explicitly marked for borrowing. Re-read for every acquisition. */
  approvals?(): readonly BorrowableServiceApproval[]
  /** Distinct, explicit authority for a shared stop, never implied by visibility. */
  authorizeStop?(request: {
    actor: ExecutionActor
    job: AgentWorkspaceJob
    signal: AbortSignal
  }): boolean | Promise<boolean>
}

const unavailable = {
  status: 'unavailable',
  errorMessage: 'This workspace job action is not available or authorized.',
} as const
const MAX_ACTORS = 16
const MAX_RETIRED_ACTORS = 256
const MAX_ROWS = 64
const MAX_LEASES = 8
const actorKey = (actor: ExecutionActor) =>
  JSON.stringify([actor.rootRunId, actor.runId, actor.agentId])
const requestId = (actor: ExecutionActor, actionId: string) =>
  createHash('sha256')
    .update(JSON.stringify([actorKey(actor), actionId]))
    .digest('hex')
type Peer = {
  operator: string
  opening?: Promise<WorktreeJobsViewer>
  retired: boolean
  leases: Map<string, string>
  pending: Set<Promise<AgentInboxReply>>
  renewal?: ReturnType<typeof setInterval>
}

function publicJob(job: AgentWorkspaceJob): AgentWorkspaceJob {
  return {
    jobId: job.jobId,
    state: job.state,
    ...(job.cleanup && { cleanup: job.cleanup }),
  }
}
function readyService(row: WorktreeServiceView) {
  return row.phase === 'ready' && row.jobId
    ? { name: row.name, ports: row.ports, jobId: row.jobId }
    : undefined
}

/** Bound to one real worktree and one run; mailbox admission supplies the actor. */
export function createAgentWorkspaceJobs(
  cwd: string,
  access: WorkspaceAgentJobsAccess,
  lifetime?: AbortSignal,
) {
  const scope = worktreeScope(cwd)
  const peers = new Map<string, Peer>()
  const retired = new Set<string>()
  const retiring = new Map<string, Promise<void>>()
  let closed = false
  const inScope = () => {
    try {
      return worktreeScope(cwd) === scope
    } catch {
      return false
    }
  }
  const catalog = () =>
    (access.approvals?.() ?? []).slice(0, 32).flatMap((approval) => {
      const parsed = borrowableServiceApprovalSchema.safeParse(approval)
      return parsed.success ? [parsed.data] : []
    })

  const open = (peer: Peer) =>
    (peer.opening ??= Promise.resolve()
      .then(() => access.connect(cwd, peer.operator))
      .then(
        async (viewer) => {
          if (
            peer.retired ||
            closed ||
            !ownsWorktreeJobsScope(viewer, scope, peer.operator)
          ) {
            await viewer.close().catch(() => {})
            throw new Error('Workspace Jobs view unavailable.')
          }
          const opened = peer.opening
          void viewer.closed.then(() => {
            if (peer.opening === opened) peer.opening = undefined
          })
          return viewer
        },
        (error: unknown) => {
          peer.opening = undefined
          throw error
        },
      ))

  const settleLease = async (
    viewer: WorktreeJobsViewer,
    serviceId: string,
    leaseId: string,
  ) => {
    try {
      return (
        (
          await viewer.services(
            { op: 'release', serviceId, leaseId },
            { signal: AbortSignal.timeout(1_500) },
          )
        ).status === 'released'
      )
    } catch {
      return false
    }
  }
  const renewWhileActive = (peer: Peer) => {
    if (peer.renewal) return
    peer.renewal = setInterval(() => {
      if (
        closed ||
        lifetime?.aborted ||
        peer.retired ||
        !inScope() ||
        peer.leases.size === 0
      )
        return
      void open(peer)
        .then(async (viewer) => {
          if (closed || lifetime?.aborted || peer.retired || !inScope()) return
          await Promise.allSettled(
            [...peer.leases].map(([leaseId, serviceId]) =>
              viewer.services(
                { op: 'renew', serviceId, leaseId },
                { signal: AbortSignal.timeout(2_000) },
              ),
            ),
          )
        })
        .catch(() => {
          /* Without a renewal the existing lease expires. */
        })
    }, 30_000)
    peer.renewal.unref?.()
  }
  const retire = (key: string): Promise<void> => {
    const running = retiring.get(key)
    if (running) return running
    if (retired.size < MAX_RETIRED_ACTORS) retired.add(key)
    else closed = true
    const peer = peers.get(key)
    if (!peer) return Promise.resolve()
    peers.delete(key)
    peer.retired = true
    clearInterval(peer.renewal)
    const cleanup = (async () => {
      // A request admitted before retirement may have committed a lease.
      // Join its bounded reply before releasing explicitly known leases.
      await Promise.allSettled(peer.pending)
      let viewer: WorktreeJobsViewer | undefined
      try {
        viewer = await peer.opening
        if (
          peer.leases.size &&
          inScope() &&
          (!viewer || !ownsWorktreeJobsScope(viewer, scope, peer.operator))
        ) {
          await viewer?.close().catch(() => {})
          viewer = await access.connect(cwd, peer.operator)
        }
        if (viewer && ownsWorktreeJobsScope(viewer, scope, peer.operator))
          await Promise.allSettled(
            [...peer.leases].map(([leaseId, serviceId]) =>
              settleLease(viewer!, serviceId, leaseId),
            ),
          )
      } catch {
        /* No renewed lease survives retirement; the relay owns expiry. */
      } finally {
        await viewer?.close().catch(() => {})
      }
    })().finally(() => {
      retiring.delete(key)
    })
    retiring.set(key, cleanup)
    return cleanup
  }

  return {
    async control(
      actor: ExecutionActor,
      actionId: string,
      input: AgentWorkspaceRequest,
      signal: AbortSignal,
      readOnly: boolean,
    ): Promise<AgentInboxReply> {
      const parsed = agentWorkspaceRequestSchema.safeParse(input)
      const key = actorKey(actor)
      if (
        !parsed.success ||
        closed ||
        lifetime?.aborted ||
        signal.aborted ||
        retired.has(key) ||
        !inScope()
      )
        return unavailable
      const action = parsed.data
      const observing =
        action.action === 'list-jobs' || action.action === 'list-services'
      if (
        (!observing && readOnly) ||
        (action.action === 'stop-job' && !access.authorizeStop)
      )
        return unavailable
      let peer = peers.get(key)
      if (!peer) {
        if (peers.size + retiring.size >= MAX_ACTORS) return { status: 'full' }
        peer = {
          operator: `agent-job:${randomUUID()}`,
          retired: false,
          leases: new Map(),
          pending: new Set(),
        }
        peers.set(key, peer)
      }
      const current = () =>
        !closed &&
        !lifetime?.aborted &&
        !peer.retired &&
        !signal.aborted &&
        inScope()
      try {
        const viewer = await open(peer)
        if (!current()) return unavailable
        if (action.action === 'list-services') {
          const reply = await viewer.services(
            { op: 'borrowable', approvals: catalog() },
            { signal },
          )
          return current() && reply.status === 'list'
            ? {
                status: 'ok',
                workspace: {
                  services: reply.services
                    .flatMap((row) => readyService(row) ?? [])
                    .slice(0, 32),
                },
              }
            : unavailable
        }
        if (action.action === 'borrow-service') {
          const approved = catalog().find((row) => row.name === action.name)
          if (!approved) return unavailable
          if (peer.leases.size + peer.pending.size >= MAX_LEASES)
            return { status: 'full' }
          const owner = peer
          const acquire = (async (): Promise<AgentInboxReply> => {
            const reply = await viewer.services(
              {
                op: 'borrow',
                ...approved,
                requestId: requestId(actor, actionId),
              },
              { signal: AbortSignal.timeout(4_000) },
            )
            if (reply.status !== 'joined')
              return reply.status === 'full' ? { status: 'full' } : unavailable
            const service = readyService(reply.service)
            try {
              if (
                current() &&
                service &&
                catalog().some(
                  (row) =>
                    row.name === approved.name &&
                    row.approvalId === approved.approvalId,
                )
              ) {
                owner.leases.set(reply.leaseId, reply.service.id)
                renewWhileActive(owner)
                return {
                  status: 'ok',
                  workspace: { lease: { ...service, leaseId: reply.leaseId } },
                }
              }
            } catch {
              /* Lost approval is handled like a cancelled acquisition. */
            }
            await settleLease(viewer, reply.service.id, reply.leaseId)
            return unavailable
          })()
          owner.pending.add(acquire)
          try {
            return await acquire
          } finally {
            owner.pending.delete(acquire)
          }
        }
        if (action.action === 'release-service') {
          const serviceId = peer.leases.get(action.leaseId)
          if (
            !serviceId ||
            !(await settleLease(viewer, serviceId, action.leaseId))
          )
            return unavailable
          peer.leases.delete(action.leaseId)
          return { status: 'ok' }
        }
        const observed = await viewer.jobs({ op: 'snapshot' }, { signal })
        if (!current() || observed.status !== 'ok') return unavailable
        const { snapshot } = observed
        if (action.action === 'list-jobs')
          return {
            status: 'ok',
            workspace: {
              jobs: snapshot.jobs.slice(0, MAX_ROWS).map(publicJob),
              omitted:
                snapshot.omitted + Math.max(0, snapshot.jobs.length - MAX_ROWS),
            },
          }
        const target = snapshot.jobs.find((job) => job.jobId === action.jobId)
        if (
          !target?.canStop ||
          !(await access.authorizeStop?.({
            actor: { ...actor },
            job: publicJob(target),
            signal,
          })) ||
          !current()
        )
          return unavailable
        // Re-read the exact live job after any interactive authorization.
        const fresh = await viewer.jobs({ op: 'snapshot' }, { signal })
        if (
          !current() ||
          fresh.status !== 'ok' ||
          fresh.snapshot.generation !== snapshot.generation ||
          !fresh.snapshot.jobs.some(
            (job) => job.jobId === action.jobId && job.canStop,
          )
        )
          return unavailable
        const stopped = await viewer.jobs(
          {
            op: 'stop',
            jobId: action.jobId,
            generation: fresh.snapshot.generation,
            requestId: requestId(actor, actionId),
          },
          { signal },
        )
        if (!current() || stopped.status !== 'receipt') return unavailable
        return {
          status: stopped.receipt.status === 'requested' ? 'queued' : 'ok',
          workspace: {
            stop: {
              jobId: stopped.receipt.jobId,
              status: stopped.receipt.status,
            },
          },
        }
      } catch {
        return unavailable
      }
    },
    closeActor(actor: ExecutionActor) {
      return retire(actorKey(actor))
    },
    async close() {
      closed = true
      await Promise.allSettled([
        ...retiring.values(),
        ...[...peers.keys()].map(retire),
      ])
    },
  }
}
export type AgentWorkspaceJobsController = ReturnType<
  typeof createAgentWorkspaceJobs
>
