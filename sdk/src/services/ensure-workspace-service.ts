import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import {
  serviceNameSchema,
  servicePortsSchema,
  workspaceServiceLaunchTagSchema,
  type WorktreeServiceReply,
  type WorktreeServiceView,
} from '@codebuff/common/types/worktree-services'

import {
  localBackgroundWorktreeKey,
  stopWorkspaceBackgroundJob,
  workspaceBackgroundServiceEvidence,
} from '../tools/background-jobs'
import { runTerminalCommand } from '../tools/run-terminal-command'
import { worktreeScope } from './worktree-job-directory'
import {
  ownsWorktreeJobsScope,
  type WorktreeJobsViewer,
} from './worktree-jobs-relay'

type Terminal = Omit<
  Parameters<typeof runTerminalCommand>[0],
  | 'process_type'
  | 'workspaceService'
  | 'workspaceServiceApproval'
  | 'detach'
  | 'signal'
>
export type ApprovedWorkspaceService = {
  name: string
  ports: number[]
  readyLine: string
  terminal: Terminal & {
    executionContext: NonNullable<Terminal['executionContext']>
  }
  /** Optional host fingerprint for approved configuration outside terminal argv/env. */
  configurationIdentity?: string
  /** Private catalog binding for ready-only borrowing by explicitly approved agents. */
  approvalId?: string
}
export type WorkspaceServiceLease = Readonly<{
  service: WorktreeServiceView & { phase: 'ready'; jobId: string }
  leaseId: string
  /** Present only for the host that actually launched and bound the local job. */
  localJobId?: string
  renew(signal?: AbortSignal): Promise<WorktreeServiceReply>
  release(signal?: AbortSignal): Promise<WorktreeServiceReply>
}>
export type EnsureWorkspaceServiceResult =
  | { status: 'ready'; lease: WorkspaceServiceLease }
  | {
      status:
        | 'conflict'
        | 'blocked'
        | 'unavailable'
        | 'failed'
        | 'cancelled'
        | 'full'
      reason?: string
    }

function delay(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

/**
 * Trusted SDK host only. The caller provides its existing execution authority
 * and approved command; neither command nor approval is sent to the relay.
 * Keep the owning host and publishWorkspaceJobs() alive while the service runs.
 */
export async function ensureWorkspaceService(options: {
  viewer: WorktreeJobsViewer
  approved: ApprovedWorkspaceService
  requestId?: string
  /** Synchronous host recheck for an external, revocable approval. */
  stillApproved?: () => boolean
  /** Observe the exact local job even when acquisition is later cancelled. */
  onLocalLaunch?: (jobId: string) => void
  signal?: AbortSignal
}): Promise<EnsureWorkspaceServiceResult> {
  const { viewer, approved, signal } = options
  const stillApproved = options.stillApproved ?? (() => true)
  const revoked = {
    status: 'unavailable',
    reason: 'The service approval was withdrawn.',
  } as const
  let serviceId: string | undefined
  let leaseId: string | undefined
  let launched: { id: string; rawJobId: string; key: string } | undefined
  let bound = false
  let acquired = false
  try {
    const source = approved.terminal
    const terminal = {
      ...source,
      allowed_paths: source.allowed_paths && [...source.allowed_paths],
      terminalShell: source.terminalShell && {
        ...source.terminalShell,
        args: [...source.terminalShell.args],
      },
      timeoutPolicy: source.timeoutPolicy && { ...source.timeoutPolicy },
    }
    signal?.throwIfAborted()
    if (!stillApproved()) return revoked
    const name = serviceNameSchema.parse(approved.name)
    const ports = servicePortsSchema.parse(approved.ports)
    const key = localBackgroundWorktreeKey(
      terminal.executionContext.projectRoot,
    )
    const scope = worktreeScope(terminal.executionContext.projectRoot)
    if (!ownsWorktreeJobsScope(viewer, scope))
      return {
        status: 'unavailable',
        reason: 'Service viewer does not own the approved worktree.',
      }
    const env = terminal.env
      ? Object.fromEntries(
          Object.entries(terminal.env).sort(([a], [b]) => a.localeCompare(b)),
        )
      : undefined
    const cwd = resolve(terminal.cwd)
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          scope,
          name,
          ports,
          readyLine: approved.readyLine,
          command: terminal.command,
          cwd,
          env,
          shell: terminal.terminalShell,
          profile: terminal.executionContext.profile.policy,
          mode: terminal.executionContext.mode,
          terminalPermissions: terminal.permission_profile,
          allowedPaths: terminal.allowed_paths,
          timeout: terminal.timeout_seconds,
          timeoutPolicy: terminal.timeoutPolicy,
          identity: approved.configurationIdentity,
        }),
      )
      .digest('hex')
    // Validate the local readiness declaration before taking a reservation.
    const readyLine = workspaceServiceLaunchTagSchema.shape.readyLine.parse(
      approved.readyLine,
    )
    const approvalId = approved.approvalId
    const reserve = await viewer.services(
      {
        op: 'reserve',
        name,
        ports,
        fingerprint,
        ...(approvalId && { approvalId }),
        requestId: options.requestId ?? randomUUID(),
      },
      { signal },
    )
    if (reserve.status !== 'launch' && reserve.status !== 'joined') {
      if (reserve.status === 'conflict')
        return { status: 'conflict', reason: reserve.reason }
      return {
        status:
          reserve.status === 'blocked' || reserve.status === 'full'
            ? reserve.status
            : 'unavailable',
      }
    }
    let current = reserve.service
    serviceId = current.id
    leaseId = reserve.leaseId
    // A ready job may be borrowed after the original startup window. Only
    // acquisition of a not-yet-ready service is bounded by that window.
    const deadline = AbortSignal.timeout(
      Math.max(1, Math.min(30_000, current.startBy - Date.now())),
    )
    const waiting = signal ? AbortSignal.any([signal, deadline]) : deadline
    if (reserve.status === 'launch') {
      if (!stillApproved()) return revoked
      const begun = await viewer.services(
        { op: 'begin', serviceId, launchProof: reserve.launchProof },
        { signal: waiting },
      )
      if (
        begun.status !== 'begun' ||
        !ownsWorktreeJobsScope(viewer, scope) ||
        localBackgroundWorktreeKey(terminal.executionContext.projectRoot) !==
          key
      )
        return { status: 'unavailable' }
      waiting.throwIfAborted()
      if (!stillApproved()) return revoked
      const output = await runTerminalCommand({
        ...terminal,
        cwd,
        env,
        process_type: 'BACKGROUND',
        detach: false,
        // Acquisition can be cancelled or time out, but an admitted service
        // belongs to its host, not the acquiring consumer. Recheck immediately
        // before dispatch without binding a borrower/startup signal to the job.
        workspaceService: { id: serviceId, fingerprint, readyLine },
        workspaceServiceApproval: () => !waiting.aborted && stillApproved(),
      })
      const value = output.find((part) => part.type === 'json')?.value as
        | { jobId?: unknown }
        | undefined
      if (typeof value?.jobId !== 'string')
        return {
          status: 'failed',
          reason: 'The approved local terminal did not admit a background job.',
        }
      launched = { id: serviceId, rawJobId: value.jobId, key }
      try {
        options.onLocalLaunch?.(value.jobId)
      } catch {
        /* Observation cannot change custody. */
      }
      // Publication is independent of this caller and may reach the relay
      // just after terminal admission returns; only the publisher can attest it.
      while (!waiting.aborted) {
        const reply = await viewer.services(
          {
            op: 'bind',
            serviceId,
            launchProof: reserve.launchProof,
            jobId: value.jobId,
          },
          { signal: waiting },
        )
        if (reply.status === 'bound') {
          current = reply.service
          bound = true
          break
        }
        if (reply.status === 'blocked' || reply.status === 'full')
          return { status: 'blocked' }
        await delay(100, waiting)
      }
      if (!bound)
        return {
          status: 'failed',
          reason:
            'The relay could not verify the original job owner before startup expired.',
        }
    }
    while (current.phase === 'starting' || current.phase === 'reserved') {
      signal?.throwIfAborted()
      if (waiting.aborted)
        return {
          status: 'failed',
          reason:
            'The owned process did not report readiness before startup expired.',
        }
      await delay(150, waiting)
      signal?.throwIfAborted()
      if (waiting.aborted)
        return {
          status: 'failed',
          reason:
            'The owned process did not report readiness before startup expired.',
        }
      const view = await viewer.services({ op: 'list' }, { signal: waiting })
      const next =
        view.status === 'list'
          ? view.services.find((row) => row.id === serviceId)
          : undefined
      if (!next) return { status: 'unavailable' }
      current = next
    }
    if (current.phase !== 'ready' || !current.jobId)
      return {
        status: 'blocked',
        reason: 'The original service is not verified ready.',
      }
    signal?.throwIfAborted()
    if (!launched && !stillApproved()) return revoked
    const id = serviceId,
      ownedLease = leaseId
    acquired = true
    return {
      status: 'ready',
      lease: Object.freeze({
        service: Object.freeze({
          ...current,
          phase: 'ready' as const,
          jobId: current.jobId,
        }),
        leaseId: ownedLease,
        ...(launched && { localJobId: launched.rawJobId }),
        renew: (signal?: AbortSignal) =>
          viewer.services(
            { op: 'renew', serviceId: id, leaseId: ownedLease },
            { signal },
          ),
        release: (signal?: AbortSignal) =>
          viewer.services(
            { op: 'release', serviceId: id, leaseId: ownedLease },
            { signal },
          ),
      }),
    }
  } catch {
    return signal?.aborted
      ? { status: 'cancelled' }
      : {
          status: launched ? 'failed' : 'unavailable',
          reason: 'Could not establish a verified service lease.',
        }
  } finally {
    if (!acquired && serviceId && leaseId) {
      try {
        await viewer.services(
          { op: 'release', serviceId, leaseId },
          { signal: AbortSignal.timeout(1_500) },
        )
      } catch {
        /* Lease expires if the relay disappeared. */
      }
      // If binding was never confirmed, only stop our own, not-ready job.
      // A lost response must not kill a service that another consumer saw ready.
      if (launched && !bound) {
        const evidence = workspaceBackgroundServiceEvidence(
          launched.key,
          launched.rawJobId,
        )
        if (evidence?.id === launched.id && !evidence.ready)
          stopWorkspaceBackgroundJob(launched.key, launched.rawJobId)
      }
    }
  }
}
