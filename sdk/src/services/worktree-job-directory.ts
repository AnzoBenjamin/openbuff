import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'

import {
  WORKSPACE_JOBS_MAX_ROWS,
  WORKSPACE_JOBS_RECENT_RECEIPTS,
  type ServedJobsReply,
  type ServedJobsRequest,
  type ServedJobsSnapshot,
  type WorkspaceJobStopReceipt,
  type WorkspaceJobsCapabilities,
} from '@codebuff/common/types/served-jobs'
import type {
  WorktreeServiceRequest,
  WorktreeServiceReply,
} from '@codebuff/common/types/worktree-services'

import {
  openWorkspaceJobStopStore,
  type WorkspaceJobStopStore,
  type StoredWorkspaceJobStop,
} from '../serve/workspace-job-stop-store'
import { localBackgroundWorktreeKey } from '../tools/background-jobs'
import {
  MAX_OWNERS,
  directorySchema,
  publicJobId as publicId,
  worktreeOwnerProjectionSchema,
  type DirectoryState,
  type WorktreeOwnerProjection,
  type WorktreeOwnerCensus as Owner,
} from './worktree-job-census'
export {
  worktreeScopeSchema,
  ownerGenerationSchema,
  worktreeOwnerProjectionSchema,
} from './worktree-job-census'
export type { WorktreeOwnerProjection } from './worktree-job-census'
import { openPrivateStateFile } from './private-state-file'
import {
  tryOpenWorktreeServiceReservations,
  type WorktreeServiceReservations,
} from './worktree-service-reservations'

import { createWorktreeServiceCustody } from './worktree-service-supervision'

const RETAIN_MS = 24 * 60 * 60 * 1_000
const WAIT_MS = 20_000
const OWNER_LEASE_MS = 30_000
const unavailable = { status: 'unavailable' } as const
const RETAINED_WORKTREE_JOBS_CAPABILITIES: WorkspaceJobsCapabilities = Object.freeze({
  output: 'available',
  stop: 'available',
  interactive: 'unavailable',
  resize: 'unavailable',
  reattach: 'unavailable',
})
const digestText = (text: string) =>
  createHash('sha256').update(text).digest('hex')
export const worktreeScope = (cwd: string) =>
  digestText(localBackgroundWorktreeKey(cwd))
type File = ReturnType<typeof openPrivateStateFile<DirectoryState>>
export type OwnedWorktreeJobRequest = Extract<
  ServedJobsRequest,
  { op: 'output' | 'stop' }
>
export type WorktreeJobOwner = Readonly<{
  publish(projection: WorktreeOwnerProjection): void
  close(): void
}>

type OwnerLease = {
  ready: boolean
  timer?: ReturnType<typeof setTimeout>
  forward: (
    request: OwnedWorktreeJobRequest,
    signal?: AbortSignal,
  ) => Promise<ServedJobsReply>
}
const active = (state: string) =>
  state === 'queued' || state === 'running' || state === 'stopping'
const operatorFor = (operatorId: string) => digestText(operatorId)

/** The relay owns routing and receipts, never a process or a shell launch. */
export class WorktreeJobDirectory {
  readonly generation = randomUUID()
  readonly #file: File
  readonly #stops: WorkspaceJobStopStore
  readonly #leases = new Map<string, OwnerLease>()
  readonly #watches = new Map<
    string,
    { revision: number; listeners: Set<() => void> }
  >()
  #revision = 0
  readonly #serviceCustody: ReturnType<typeof createWorktreeServiceCustody>

  constructor(
    file: File,
    stops: WorkspaceJobStopStore,
    services?: WorktreeServiceReservations,
  ) {
    this.#file = file
    this.#stops = stops
    this.#serviceCustody = createWorktreeServiceCustody(services, {
      census: () => this.#file.read().owners,
      isLive: (id) => this.#leases.get(id)?.ready === true,
      stop: (action) =>
        this.control(
          action.scope,
          'internal service cleanup',
          {
            op: 'stop',
            generation: this.generation,
            jobId: action.jobId,
            requestId: `service-stop-${action.serviceId}`,
          },
          new AbortController().signal,
        ),
    })
    for (const row of stops.read())
      if (row.receipt.status === 'requested') this.#finish(row, 'unconfirmed')
  }

  controlService(
    scope: string,
    operator: string,
    request: WorktreeServiceRequest,
    signal: AbortSignal,
  ): WorktreeServiceReply {
    return this.#serviceCustody.control(scope, operator, request, signal)
  }

  attachOwner(
    scope: string,
    id: string,
    secret: string,
    forward: OwnerLease['forward'],
  ): WorktreeJobOwner {
    const state = this.#file.read()
    const proof = digestText(JSON.stringify([scope, id, secret]))
    const previous = state.owners.find((owner) => owner.id === id)
    if (
      this.#leases.has(id) ||
      (previous &&
        (previous.scope !== scope ||
          !timingSafeEqual(
            Buffer.from(previous.proof, 'hex'),
            Buffer.from(proof, 'hex'),
          )))
    )
      throw new Error('Workspace Jobs owner is unavailable.')
    if (!previous) {
      const now = Date.now()
      let retained = state.owners.filter(
        (owner) => this.#leases.has(owner.id) || now - owner.at < RETAIN_MS,
      )
      if (retained.length >= MAX_OWNERS) {
        const expiredHistory = retained
          .filter(
            (owner) =>
              !this.#leases.has(owner.id) &&
              owner.projection.jobs.every(
                (job) =>
                  !active(job.state) &&
                  job.cleanup !== 'unconfirmed' &&
                  job.state !== 'lost',
              ),
          )
          .sort((a, b) => a.at - b.at)[0]
        if (expiredHistory)
          retained = retained.filter((owner) => owner !== expiredHistory)
      }
      if (
        retained.length >= MAX_OWNERS ||
        this.#file.replace({
          version: 1,
          owners: [
            ...retained,
            { scope, id, proof, at: now, projection: { jobs: [], omitted: 0, capabilities: RETAINED_WORKTREE_JOBS_CAPABILITIES } },
          ],
        }) === 'full'
      )
        throw new Error('Workspace Jobs owner capacity reached.')
    }
    const lease: OwnerLease = { ready: false, forward }
    this.#leases.set(id, lease)
    const abandon = () => {
      try {
        for (const row of this.#pending(scope, id))
          this.#finish(row, 'unconfirmed')
      } catch {
        /* Never retain control on a failed report. */
      }
      this.#change(scope)
      this.#serviceCustody.sync(scope)
    }
    return {
      publish: (value) => {
        if (this.#leases.get(id) !== lease)
          throw new Error('Workspace Jobs owner is unavailable.')
        const projection = worktreeOwnerProjectionSchema.parse(value)
        const current = this.#file.read()
        const record = current.owners.find((item) => item.id === id)!
        const changed =
          JSON.stringify(record.projection) !== JSON.stringify(projection)
        const now = Date.now()
        if (
          (changed || !lease.ready || now - record.at >= 60_000) &&
          this.#file.replace({
            version: 1,
            owners: current.owners.map((item) =>
              item === record ? { ...item, at: now, projection } : item,
            ),
          }) === 'full'
        )
          throw new Error('Workspace Jobs directory capacity reached.')
        const first = !lease.ready
        lease.ready = true
        clearTimeout(lease.timer)
        lease.timer = setTimeout(() => {
          if (this.#leases.get(id) !== lease || !lease.ready) return
          lease.ready = false
          abandon()
        }, OWNER_LEASE_MS)
        lease.timer.unref?.()
        let settled = false
        for (const row of this.#pending(scope, id)) {
          const job = projection.jobs.find(
            (item) => publicId(id, item.jobId) === row.receipt.jobId,
          )
          if (job?.cleanup === 'confirmed')
            settled = this.#finish(row, 'confirmed', job.state) || settled
          else if (
            job?.cleanup === 'unconfirmed' ||
            (!job && projection.omitted === 0)
          )
            settled = this.#finish(row, 'unconfirmed', job?.state) || settled
        }
        if (changed || first || settled) this.#change(scope)
        this.#serviceCustody.sync(scope)
      },
      close: () => {
        if (this.#leases.get(id) !== lease) return
        this.#leases.delete(id)
        clearTimeout(lease.timer)
        abandon()
      },
    }
  }

  #pending(scope: string, ownerId: string) {
    return this.#stops
      .read()
      .filter(
        (row) =>
          row.scope === scope &&
          row.receipt.status === 'requested' &&
          row.receipt.jobId.startsWith(`${ownerId}:`),
      )
  }

  #finish(
    row: StoredWorkspaceJobStop,
    status: 'confirmed' | 'unconfirmed' | 'not-running',
    state?: WorkspaceJobStopReceipt['state'],
  ): boolean {
    const latest = this.#find(row.scope, row.sessionId, row.receipt.requestId)
    if (latest?.status !== 'requested') return false
    try {
      return (
        this.#stops.put({
          ...row,
          receipt: {
            ...row.receipt,
            status,
            updatedAt: Math.max(Date.now(), latest.updatedAt),
            ...(state && { state }),
          },
        }) === 'ok'
      )
    } catch {
      return false
    }
  }

  #find(scope: string, sessionId: string, requestId: string) {
    return this.#stops
      .read()
      .find(
        (item) =>
          item.scope === scope &&
          item.sessionId === sessionId &&
          item.receipt.requestId === requestId,
      )?.receipt
  }

  #change(scope: string) {
    const scopeWatch = this.#watches.get(scope)
    if (!scopeWatch) return
    scopeWatch.revision = ++this.#revision
    for (const notify of [...scopeWatch.listeners]) notify()
  }

  #watch(scope: string) {
    let watch = this.#watches.get(scope)
    if (!watch) {
      if (this.#watches.size >= 128) {
        const idle = [...this.#watches].find(
          ([, candidate]) => candidate.listeners.size === 0,
        )
        if (!idle) throw new Error('Workspace Jobs watch capacity reached.')
        this.#watches.delete(idle[0])
      }
      this.#watches.set(
        scope,
        (watch = { revision: ++this.#revision, listeners: new Set() }),
      )
    }
    return watch
  }

  #snapshot(scope: string, sessionId: string): ServedJobsSnapshot {
    let omitted = 0
    const rows = this.#file
      .read()
      .owners.flatMap((owner) => {
        if (owner.scope !== scope) return []
        const live = this.#leases.get(owner.id)?.ready === true
        if (!live && Date.now() - owner.at >= RETAIN_MS) return []
        omitted += owner.projection.omitted
        return owner.projection.jobs.map(({ service: _service, ...job }) => ({
          ...job,
          jobId: publicId(owner.id, job.jobId),
          canStop: live && job.canStop,
          ...(!live &&
            active(job.state) && {
              state: 'lost' as const,
              cleanup: 'unconfirmed' as const,
            }),
        }))
      })
      .sort(
        (a, b) =>
          Number(active(b.state)) - Number(active(a.state)) ||
          b.createdAt - a.createdAt ||
          a.jobId.localeCompare(b.jobId),
      )
    return {
      generation: this.generation,
      revision: this.#watch(scope).revision,
      capabilities: RETAINED_WORKTREE_JOBS_CAPABILITIES,
      jobs: rows.slice(0, WORKSPACE_JOBS_MAX_ROWS),
      omitted: omitted + Math.max(0, rows.length - WORKSPACE_JOBS_MAX_ROWS),
      receipts: this.#stops
        .read()
        .filter((row) => row.scope === scope && row.sessionId === sessionId)
        .map(({ receipt }) => receipt)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, WORKSPACE_JOBS_RECENT_RECEIPTS),
    }
  }

  #wait(scope: string, revision: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const watch = this.#watch(scope)
    if (watch.revision !== revision) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer)
        watch.listeners.delete(done)
        signal.removeEventListener('abort', abort)
      }
      const done = () => {
        clear()
        resolve()
      }
      const abort = () => {
        clear()
        reject(signal.reason)
      }
      const timer = setTimeout(done, WAIT_MS)
      watch.listeners.add(done)
      signal.addEventListener('abort', abort, { once: true })
    })
  }

  async control(
    scope: string,
    operator: string,
    request: ServedJobsRequest,
    signal: AbortSignal,
  ): Promise<ServedJobsReply> {
    try {
      signal.throwIfAborted()
      const sessionId = operatorFor(operator)
      if (request.op === 'snapshot' || request.op === 'wait') {
        if (request.op === 'wait' && request.generation === this.generation)
          await this.#wait(scope, request.revision, signal)
        signal.throwIfAborted()
        return { status: 'ok', snapshot: this.#snapshot(scope, sessionId) }
      }
      if (request.op === 'receipt' || request.op === 'stop') {
        const receipt = this.#find(scope, sessionId, request.requestId)
        if (request.op === 'receipt')
          return receipt ? { status: 'receipt', receipt } : unavailable
        if (receipt)
          return receipt.jobId === request.jobId &&
            receipt.generation === request.generation
            ? { status: 'receipt', receipt }
            : unavailable
      }
      if (request.generation !== this.generation) return { status: 'stale' }
      const ownerId = request.jobId.slice(0, 36)
      const rawId = request.jobId.slice(37)
      if (publicId(ownerId, rawId) !== request.jobId) return unavailable
      const lease = this.#leases.get(ownerId)
      const owner = this.#file
        .read()
        .owners.find((item) => item.id === ownerId && item.scope === scope)
      const job = owner?.projection.jobs.find((item) => item.jobId === rawId)
      if (!lease?.ready || !job) return unavailable
      if (request.op === 'output') {
        const result = await lease.forward(
          { ...request, generation: ownerId, jobId: rawId },
          signal,
        )
        signal.throwIfAborted()
        return this.#leases.get(ownerId) === lease && result.status === 'output'
          ? result
          : unavailable
      }
      const now = Date.now()
      const inFlight = this.#pending(scope, ownerId).some(
        (row) => row.receipt.jobId === request.jobId,
      )
      const receipt: WorkspaceJobStopReceipt = {
        jobId: request.jobId,
        requestId: request.requestId,
        generation: request.generation,
        requestedAt: now,
        updatedAt: now,
        state: job.state,
        status: job.canStop && !inFlight ? 'requested' : 'not-running',
      }
      const row = { scope, sessionId, receipt }
      if (this.#stops.put(row) === 'full') return { status: 'full' }
      this.#change(scope)
      if (receipt.status === 'requested') {
        // Once committed, the operator disconnect cannot turn an admitted
        // stop into a replayable command. Only the exact live owner is called.
        try {
          const ownerRequestId = digestText(
            JSON.stringify([
              scope,
              sessionId,
              request.requestId,
              request.generation,
            ]),
          )
          const result = await lease.forward({
            ...request,
            generation: ownerId,
            jobId: rawId,
            requestId: ownerRequestId,
          })
          const observed =
            result.status === 'receipt' &&
            result.receipt.generation === ownerId &&
            result.receipt.jobId === rawId &&
            result.receipt.requestId === ownerRequestId
          if (!observed) this.#finish(row, 'unconfirmed')
          else if (result.receipt.status !== 'requested')
            this.#finish(row, result.receipt.status, result.receipt.state)
        } catch {
          this.#finish(row, 'unconfirmed')
        }
        this.#change(scope)
      }
      return {
        status: 'receipt',
        receipt: this.#find(scope, sessionId, request.requestId) ?? receipt,
      }
    } catch {
      signal.throwIfAborted()
      return unavailable
    }
  }
}

export function openWorktreeJobDirectory(
  directoryFile: string,
  stopFile: string,
  serviceFile?: string,
): WorktreeJobDirectory {
  return new WorktreeJobDirectory(
    openPrivateStateFile(directoryFile, {
      parse: (input) => directorySchema.parse(input),
      initial: { version: 1, owners: [] },
      maxBytes: 4 * 1024 * 1024,
      unavailable: 'Workspace Jobs directory is unavailable.',
    }),
    openWorkspaceJobStopStore(stopFile),
    tryOpenWorktreeServiceReservations(serviceFile),
  )
}
