import { randomBytes, randomUUID } from 'node:crypto'

import {
  projectWorkspaceJobSummary,
  WORKSPACE_JOB_MAX_OUTPUT,
  type ServedJobsReply,
  type WorkspaceJobStopReceipt,
} from '@codebuff/common/types/served-jobs'
import { jobRegistry } from '@codebuff/common/util/job-registry'

import { redactWireErrorText } from '../serve/event-bridge'
import { workspaceJobOutputMask } from '../serve/workspace-jobs'
import {
  localBackgroundWorktreeKey,
  workspaceBackgroundJobOwner,
  workspaceBackgroundServiceEvidence,
} from '../tools/background-jobs'
import {
  openLocalWorkspaceJobs,
  type LiveWorkspaceJobs,
} from './workspace-jobs'
import {
  worktreeScope,
  type OwnedWorktreeJobRequest,
} from './worktree-job-directory'
import type { WorktreeJobsPublisherPort } from './worktree-jobs-relay'

export type WorktreeJobsOwnerIdentity = {
  cwd: string
  scope: string
  ownerId: string
  secret: string
  handle(request: OwnedWorktreeJobRequest, signal: AbortSignal): ServedJobsReply
}

function retryAfter(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    timer.unref?.()
    signal.addEventListener('abort', finish, { once: true })
  })
}

function ownRequest(
  jobs: LiveWorkspaceJobs,
  id: string,
  mask: ReturnType<typeof workspaceJobOutputMask>,
  credentials: readonly string[],
  request: OwnedWorktreeJobRequest,
  signal: AbortSignal,
): ServedJobsReply {
  if (signal.aborted || request.generation !== id)
    return { status: 'unavailable' }
  const job = jobs.job(request.jobId)
  if (!job) return { status: 'unavailable' }
  if (request.op === 'output') {
    const output = jobs.outputPage(request.jobId, request.before, mask)
    return output
      ? {
          status: 'output',
          output: {
            ...output,
            text: redactWireErrorText(output.text, credentials).slice(
              0,
              WORKSPACE_JOB_MAX_OUTPUT,
            ),
          },
        }
      : { status: 'unavailable' }
  }
  const now = Date.now()
  let status: WorkspaceJobStopReceipt['status'] = 'not-running'
  if (job.canStop) {
    const accepted = jobs.stop(request.jobId)
    status = accepted === 'unavailable' ? 'unconfirmed' : accepted
  }
  const after = jobs.job(request.jobId)
  if (status === 'requested' && after?.cleanup === 'confirmed')
    status = 'confirmed'
  return {
    status: 'receipt',
    receipt: {
      jobId: request.jobId,
      generation: id,
      requestId: request.requestId,
      status,
      requestedAt: now,
      updatedAt: now,
      state: after?.state ?? job.state,
    },
  }
}

/** Register actual launch adapters, not the focused chat's idea of a workspace. */
export function publishWorkspaceJobs(options: {
  connect(
    identity: WorktreeJobsOwnerIdentity,
  ): Promise<WorktreeJobsPublisherPort>
  credentialValues?: () => readonly string[]
}): { close(publishFinal?: boolean): Promise<void> } {
  const stop = new AbortController()
  const publishers = new Map<string, Promise<void>>()
  const finalizers = new Map<string, () => Promise<void>>()
  let closing: Promise<void> | undefined

  const register = (jobId: string) => {
    if (closing || stop.signal.aborted || publishers.size >= 16) return
    const owner = workspaceBackgroundJobOwner(jobId)
    if (!owner || publishers.has(owner.key)) return
    let jobs: LiveWorkspaceJobs, scope: string
    try {
      if (localBackgroundWorktreeKey(owner.cwd) !== owner.key) return
      jobs = openLocalWorkspaceJobs(owner.cwd)
      scope = worktreeScope(owner.cwd)
    } catch {
      return
    }
    const ownerId = randomUUID()
    const secret = randomBytes(32).toString('hex')
    let credentials: readonly string[] = []
    try {
      credentials = options.credentialValues?.() ?? []
    } catch {
      /* Generic wire redaction remains in force. */
    }
    const mask = workspaceJobOutputMask(credentials)
    const current = () => {
      try {
        return !stop.signal.aborted && worktreeScope(owner.cwd) === scope
      } catch {
        return false
      }
    }
    const identity: WorktreeJobsOwnerIdentity = {
      cwd: owner.cwd,
      scope,
      ownerId,
      secret,
      handle: (request, signal) =>
        current()
          ? ownRequest(jobs, ownerId, mask, credentials, request, signal)
          : { status: 'unavailable' },
    }
    const run = async () => {
      let backoff = 125
      while (current()) {
        let port: WorktreeJobsPublisherPort | undefined
        let unsubscribe: (() => void) | undefined
        let timer: ReturnType<typeof setTimeout> | undefined
        let pulse: ReturnType<typeof setInterval> | undefined
        let force = false
        let sending: Promise<void> | undefined
        let dirty = false
        let last = ''
        let activePort = true
        const disconnect = () => {
          if (port) void port.close().catch(() => {})
        }
        const flush = () => {
          if (!activePort || !port || !dirty || sending) return sending
          dirty = false
          const destination = port
          sending = (async () => {
            try {
              if (!current()) {
                disconnect()
                return
              }
              const { jobs: rows, omitted } = jobs.snapshot()
              const projection = {
                omitted,
                jobs: rows.map((row) => ({
                  ...projectWorkspaceJobSummary(row, true),
                  service: workspaceBackgroundServiceEvidence(
                    owner.key,
                    row.jobId,
                  ),
                  label:
                    redactWireErrorText(
                      mask(row.label, true),
                      credentials,
                    ).slice(0, 160) || 'Background process',
                })),
              }
              const serialized = JSON.stringify(projection)
              const heartbeat = force
              force = false
              if (heartbeat || serialized !== last) {
                await destination.publish(projection)
                last = serialized
              }
            } catch {
              disconnect()
            }
          })().finally(() => {
            sending = undefined
            if (dirty) changed()
          })
          return sending
        }
        const publishFinal = async () => {
          // Join the in-flight publication, then take a new snapshot. A
          // debounced update may contain the only terminal cleanup evidence.
          await sending
          if (!activePort || !port) return
          clearTimeout(timer)
          timer = undefined
          dirty = true
          await flush()
        }
        const changed = () => {
          if (!activePort) return
          dirty = true
          timer ??= setTimeout(() => {
            timer = undefined
            void flush()
          }, 75)
          timer.unref?.()
        }
        try {
          port = await options.connect(identity)
          if (!current()) break
          stop.signal.addEventListener('abort', disconnect, { once: true })
          unsubscribe = jobs.subscribe(changed)
          finalizers.set(owner.key, publishFinal)
          pulse = setInterval(() => {
            force = true
            changed()
          }, 10_000)
          pulse.unref?.()
          dirty = true
          await flush()
          if (last) backoff = 125
          await port.closed
        } catch {
          /* A broken relay cannot act on the underlying job. */
        } finally {
          stop.signal.removeEventListener('abort', disconnect)
          activePort = false
          if (finalizers.get(owner.key) === publishFinal)
            finalizers.delete(owner.key)
          clearTimeout(timer)
          clearInterval(pulse)
          unsubscribe?.()
          if (port) await port.close().catch(() => {})
        }
        await retryAfter(backoff, stop.signal)
        backoff = Math.min(5_000, backoff * 2)
      }
    }
    const working = run().finally(() => publishers.delete(owner.key))
    publishers.set(owner.key, working)
  }
  const unsubscribe = jobRegistry.subscribeAll((job, event) => {
    if (
      job.kind === 'process' &&
      event.payload.type === 'lifecycle' &&
      event.payload.state === 'running'
    )
      queueMicrotask(() => register(job.jobId))
  })
  for (const job of jobRegistry.list())
    if (job.kind === 'process') register(job.jobId)
  return {
    close(publishFinal = false) {
      return (closing ??= (async () => {
        unsubscribe()
        if (publishFinal)
          await Promise.allSettled(
            [...finalizers.values()].map((flush) => flush()),
          )
        stop.abort()
        await Promise.allSettled([...publishers.values()])
      })())
    },
  }
}
