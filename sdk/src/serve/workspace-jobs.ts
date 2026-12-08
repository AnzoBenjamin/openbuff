import { createHash, randomUUID } from 'node:crypto'

import {
  WORKSPACE_JOB_MAX_OUTPUT,
  WORKSPACE_JOBS_RECENT_RECEIPTS,
  type ServedJobsReply,
  type ServedJobsRequest,
  type ServedJobsSnapshot,
  type WorkspaceJobStopReceipt,
  type WorkspaceJobsCapabilities,
} from '@codebuff/common/types/served-jobs'

import {
  openLocalWorkspaceJobs,
  type LiveWorkspaceJobs,
} from '../services/workspace-jobs'
import { localBackgroundWorktreeKey } from '../tools/background-jobs'
import { redactWireErrorText } from './event-bridge'
import { maskOutboundForPaging } from './outbound-filter'

import type {
  StoredWorkspaceJobStop,
  WorkspaceJobStopStore,
} from './workspace-job-stop-store'

const unavailable = { status: 'unavailable' } as const
const MAX_BOUND_SESSIONS = 32
const MAX_WAIT_MS = 20_000
const CHECK_INTERVAL_MS = 75

const SERVED_WORKSPACE_JOBS_CAPABILITIES: WorkspaceJobsCapabilities = Object.freeze({
  output: 'available',
  stop: 'available',
  interactive: 'unavailable',
  resize: 'unavailable',
  reattach: 'unavailable',
})

function keyFor(cwd: string): string {
  return createHash('sha256')
    .update(localBackgroundWorktreeKey(cwd))
    .digest('hex')
}

type WorktreeView = {
  cwd: string
  key: string
  jobs: LiveWorkspaceJobs
  revision: number
  listeners: Set<() => void>
  unsubscribe: () => void
  timer?: ReturnType<typeof setTimeout>
}

/** Mask before taking pages; a known credential must not straddle a cursor. */
export function workspaceJobOutputMask(values: readonly string[]) {
  const credentials = [...new Set(values.filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  )
  return (text: string, truncated: boolean) => {
    let prefix = 0
    let suffix = 0
    let masked = text
    for (const credential of credentials) {
      const edge = Math.min(credential.length - 1, text.length, 4096)
      for (
        let length = edge;
        length > Math.min(truncated ? prefix : edge, suffix);
        length--
      ) {
        if (
          truncated &&
          length > prefix &&
          text.startsWith(credential.slice(-length))
        )
          prefix = length
        if (length > suffix && text.endsWith(credential.slice(0, length)))
          suffix = length
      }
      if (credential.length <= text.length)
        masked = masked.replaceAll(credential, '*'.repeat(credential.length))
    }
    if (prefix) masked = '*'.repeat(prefix) + masked.slice(prefix)
    if (suffix) masked = masked.slice(0, -suffix) + '*'.repeat(suffix)
    return maskOutboundForPaging(masked)
  }
}

export type WorkspaceJobsAuthority = {
  bind(sessionId: string, cwd: string): void
  control(sessionId: string, request: ServedJobsRequest, signal: AbortSignal): Promise<ServedJobsReply>
  close(): void | Promise<void>
}

/** A listener-generation authority, constructed only under the socket lease. */
export class ServedWorkspaceJobs {
  readonly #generation = randomUUID()
  readonly #lifetime = new AbortController()
  readonly #bindings = new Map<string, { cwd: string; key: string }>()
  readonly #views = new Map<string, WorktreeView>()
  readonly #store: WorkspaceJobStopStore
  readonly #credentials: readonly string[]
  readonly #mask: ReturnType<typeof workspaceJobOutputMask>
  readonly #open: typeof openLocalWorkspaceJobs

  constructor(options: {
    store: WorkspaceJobStopStore
    credentialValues?: readonly string[]
    open?: typeof openLocalWorkspaceJobs
  }) {
    this.#store = options.store
    this.#credentials = options.credentialValues ?? []
    this.#mask = workspaceJobOutputMask(this.#credentials)
    this.#open = options.open ?? openLocalWorkspaceJobs
    // A persisted intent is not a recovered process capability. Never dispatch
    // or infer a successful stop in a different listener generation.
    for (const row of this.#store.read()) {
      if (row.receipt.status === 'requested') {
        this.#store.put({
          ...row,
          receipt: {
            ...row.receipt,
            status: 'unconfirmed',
            updatedAt: this.#now(row.receipt),
          },
        })
      }
    }
  }

  /** The ACP owner session supplies the cwd, never the extension request. */
  bind(sessionId: string, cwd: string): void {
    if (this.#lifetime.signal.aborted) return
    try {
      const key = keyFor(cwd)
      const previous = this.#bindings.get(sessionId)
      if (!previous && this.#bindings.size < MAX_BOUND_SESSIONS)
        this.#bindings.set(sessionId, { cwd, key })
    } catch {
      /* An unavailable worktree does not block a normal ACP session. */
    }
  }

  #view(sessionId: string): WorktreeView | undefined {
    const bound = this.#bindings.get(sessionId)
    if (!bound || this.#lifetime.signal.aborted) return undefined
    try {
      if (keyFor(bound.cwd) !== bound.key) return undefined
      const existing = this.#views.get(bound.key)
      if (existing) return existing
      const jobs = this.#open(bound.cwd)
      const view: WorktreeView = {
        ...bound,
        jobs,
        revision: 0,
        listeners: new Set(),
        unsubscribe: () => {},
      }
      view.unsubscribe = jobs.subscribe(() => {
        view.timer ??= setTimeout(() => {
          view.timer = undefined
          try {
            this.#refreshReceipts(view)
          } catch {
            /* A replaced store cannot grant new authority. */
          }
          this.#notify(view)
        }, CHECK_INTERVAL_MS)
      })
      this.#views.set(bound.key, view)
      return view
    } catch {
      return undefined
    }
  }

  #notify(view: WorktreeView) {
    view.revision++
    for (const listener of [...view.listeners]) listener()
  }

  #now(receipt?: WorkspaceJobStopReceipt) {
    return Math.max(Date.now(), receipt?.updatedAt ?? 0)
  }

  #refreshReceipts(view: WorktreeView) {
    for (const row of this.#store.read()) {
      if (
        row.scope !== view.key ||
        row.receipt.generation !== this.#generation ||
        row.receipt.status !== 'requested'
      )
        continue
      const job = view.jobs.job(row.receipt.jobId)
      const status =
        job?.cleanup === 'confirmed'
          ? 'confirmed'
          : !job || job.cleanup === 'unconfirmed'
            ? 'unconfirmed'
            : undefined
      if (!status) continue
      try {
        this.#store.put({
          ...row,
          receipt: {
            ...row.receipt,
            status,
            updatedAt: this.#now(row.receipt),
            ...(job && { state: job.state }),
          },
        })
      } catch {
        // Do not invent a terminal receipt if the store could not commit it.
        // The next observation retries; restart reports the old intent unknown.
      }
    }
  }

  #snapshot(view: WorktreeView, sessionId: string): ServedJobsSnapshot {
    const { jobs, omitted } = view.jobs.snapshot()
    return {
      generation: this.#generation,
      revision: view.revision,
      capabilities: SERVED_WORKSPACE_JOBS_CAPABILITIES,
      omitted,
      jobs: jobs.map((job) => ({
        ...job,
        label:
          redactWireErrorText(
            this.#mask(job.label, true),
            this.#credentials,
          ).slice(0, 160) || 'Background process',
      })),
      receipts: this.#store
        .read()
        .filter((row) => row.scope === view.key && row.sessionId === sessionId)
        .map(({ receipt }) => receipt)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, WORKSPACE_JOBS_RECENT_RECEIPTS),
    }
  }

  #wait(
    view: WorktreeView,
    revision: number,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted()
    if (view.revision !== revision) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        view.listeners.delete(complete)
      }
      const complete = () => {
        clear()
        resolve()
      }
      const abort = () => {
        clear()
        reject(signal.reason)
      }
      const timer = setTimeout(complete, MAX_WAIT_MS)
      view.listeners.add(complete)
      signal.addEventListener('abort', abort, { once: true })
    })
  }

  #stop(
    view: WorktreeView,
    sessionId: string,
    request: Extract<ServedJobsRequest, { op: 'stop' }>,
  ): ServedJobsReply {
    const { jobId, requestId, generation } = request
    const existing = this.#find(view, sessionId, requestId)
    if (existing)
      return existing.jobId === jobId && existing.generation === generation
        ? { status: 'receipt', receipt: existing }
        : unavailable
    if (generation !== this.#generation) return { status: 'stale' }
    const job = view.jobs.job(jobId)
    if (!job) return unavailable
    const now = this.#now()
    const receipt: WorkspaceJobStopReceipt = {
      requestId,
      jobId,
      generation,
      requestedAt: now,
      updatedAt: now,
      status: job.canStop ? 'requested' : 'not-running',
      state: job.state,
    }
    const row: StoredWorkspaceJobStop = { scope: view.key, sessionId, receipt }
    try {
      if (this.#store.put(row) === 'full') return { status: 'full' }
    } catch {
      return unavailable
    }
    if (job.canStop) {
      let result: ReturnType<LiveWorkspaceJobs['stop']>
      try {
        result = view.jobs.stop(jobId)
      } catch {
        result = 'unavailable'
      }
      if (result !== 'requested') {
        try {
          this.#store.put({
            ...row,
            receipt: {
              ...receipt,
              status: result === 'not-running' ? 'not-running' : 'unconfirmed',
            },
          })
        } catch {
          /* The persisted intent still says requested, not stopped. */
        }
      }
      this.#refreshReceipts(view)
    }
    this.#notify(view)
    return {
      status: 'receipt',
      receipt: this.#find(view, sessionId, requestId) ?? receipt,
    }
  }

  #find(view: WorktreeView, sessionId: string, id: string) {
    return this.#store
      .read()
      .find(
        (row) =>
          row.scope === view.key &&
          row.sessionId === sessionId &&
          row.receipt.requestId === id,
      )?.receipt
  }

  async control(
    sessionId: string,
    request: ServedJobsRequest,
    signal: AbortSignal,
  ): Promise<ServedJobsReply> {
    try {
      return await this.#control(sessionId, request, signal)
    } catch {
      signal.throwIfAborted()
      return unavailable
    }
  }

  async #control(
    sessionId: string,
    request: ServedJobsRequest,
    signal: AbortSignal,
  ): Promise<ServedJobsReply> {
    signal.throwIfAborted()
    const view = this.#view(sessionId)
    if (!view) return unavailable
    this.#refreshReceipts(view)
    switch (request.op) {
      case 'snapshot':
        return { status: 'ok', snapshot: this.#snapshot(view, sessionId) }
      case 'wait': {
        if (request.generation === this.#generation) {
          await this.#wait(
            view,
            request.revision,
            AbortSignal.any([signal, this.#lifetime.signal]),
          )
          signal.throwIfAborted()
          if (this.#view(sessionId) !== view) return unavailable
          this.#refreshReceipts(view)
        }
        return { status: 'ok', snapshot: this.#snapshot(view, sessionId) }
      }
      case 'stop':
        return this.#stop(view, sessionId, request)
      case 'receipt': {
        const receipt = this.#find(view, sessionId, request.requestId)
        return receipt ? { status: 'receipt', receipt } : unavailable
      }
      case 'output': {
        if (request.generation !== this.#generation) return { status: 'stale' }
        const output = view.jobs.outputPage(
          request.jobId,
          request.before,
          this.#mask,
        )
        return output
          ? {
              status: 'output',
              output: {
                ...output,
                text: redactWireErrorText(output.text, this.#credentials).slice(
                  0,
                  WORKSPACE_JOB_MAX_OUTPUT,
                ),
              },
            }
          : unavailable
      }
    }
  }

  close(): void {
    if (this.#lifetime.signal.aborted) return
    this.#lifetime.abort()
    for (const view of this.#views.values()) {
      clearTimeout(view.timer)
      view.unsubscribe()
      try {
        this.#refreshReceipts(view)
      } catch {
        /* Do not prevent listener cleanup. */
      }
    }
    this.#views.clear()
    this.#bindings.clear()
  }
}
