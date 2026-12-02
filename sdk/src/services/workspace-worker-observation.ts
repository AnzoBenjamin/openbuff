import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod/v4'

import { openPrivateStateFile } from './private-state-file'
import {
  captureWorkspaceWorkerWorktree, exactWorkspaceWorkerWorktree, readWorkspaceWorkerLedger,
  workspaceWorkerWorktreeMatches, workspaceWorkerWorktreeSchema, workspaceWorkerWriterBoundary,
} from './workspace-worker-authority'
import { readWorkerPrivateDirectory } from './workspace-worker-private-read'
import {
  MAX_WORKER_EVENTS, progressEventSchema, safeWorkspaceWorkerLabel, workerExecutionSchema,
  workerLabelSchema, workerRunReceipt, workerTerminationSchema, workspaceWorkerRootActorId,
} from './workspace-worker-progress'

import type { WorkspaceWorkerAuthority, WorkspaceWorkerAuthoritySnapshot, WorkspaceWorkerGrant, WorkspaceWorkerReservation, WorkspaceWorkerWorktree } from './workspace-worker-authority'
import type { createWorkspaceWorkerProgress, WorkspaceWorkerProgressEvent } from './workspace-worker-progress'

const sidecarName = 'workspace-worker-observation.json'
const MAX_BYTES = 2 * 1024 * 1024
const MAX_ROWS = 256 // The v1 authority already bounds all reservations.
const MAX_RETAINED = 48
const UPDATE_MS = 50
const timestamp = z.number().int().nonnegative().safe()
const id = z.string().min(1).max(160).regex(/^[A-Za-z0-9_.:-]+$/)
export const workerLeadSourceSchema = z.strictObject({ turnId: id, actorId: id, actionId: id })
const profileSchema = z.strictObject({ path: z.string().max(4096), dev: z.string().regex(/^\d{1,32}$/), ino: z.string().regex(/^\d{1,32}$/) })
const progressSchema = z.strictObject({
  generation: z.uuid(),
  worktree: workspaceWorkerWorktreeSchema,
  grantId: z.uuid(), leadSessionId: id, taskId: id, requestId: id,
  sessionId: z.uuid(), runId: z.uuid(), agentId: id, actorId: z.literal(workspaceWorkerRootActorId),
  source: workerLeadSourceSchema.optional(),
  label: workerLabelSchema.refine((label) => safeWorkspaceWorkerLabel(label, []) === label).optional(),
  execution: workerExecutionSchema,
  observedAt: timestamp,
  events: z.array(progressEventSchema).max(MAX_WORKER_EVENTS).refine((events) => new Set(events.map(({ id }) => id)).size === events.length),
  omittedEvents: timestamp,
  blockedOnApproval: z.boolean(),
  cleanup: z.enum(['confirmed', 'unconfirmed']).optional(),
  termination: workerTerminationSchema.optional(),
  taskAcceptance: z.enum(['accepted', 'rejected', 'unknown']).optional(),
}).refine((row) => row.events.every(({ id }) => id.startsWith(`${row.runId}:`)) &&
  (row.execution === 'joined' || row.execution === 'never-dispatched') === (row.cleanup !== undefined) &&
  (!row.cleanup || !row.blockedOnApproval) && (!row.termination || row.execution === 'joined'))
const sidecarSchema = z.strictObject({
  version: z.literal(1), profile: profileSchema, generation: z.uuid(), revision: timestamp, observedAt: timestamp,
  records: z.array(progressSchema).max(MAX_ROWS),
}).refine(({ generation, records }) => records.every((row) => row.generation === generation) &&
  new Set(records.map(({ sessionId }) => sessionId)).size === records.length && new Set(records.map(({ runId }) => runId)).size === records.length)
type ObservedProgress = z.infer<typeof progressSchema>
type Sidecar = z.infer<typeof sidecarSchema>
type ProgressBinding = Pick<ObservedProgress, 'grantId' | 'leadSessionId' | 'taskId' | 'requestId' | 'sessionId' | 'runId' | 'agentId' | 'worktree' | 'source' | 'label'>

type ViewFreshness = 'live' | 'last-seen' | 'retained'
export type WorkspaceWorkerView = WorkspaceWorkerReservation & {
  live: boolean
  stopping: boolean
  /** Compatibility for existing consumers; worker model prose is not captured. */
  output?: string
  freshness?: ViewFreshness
  label?: string
  execution?: z.infer<typeof workerExecutionSchema>
  cleanup?: 'confirmed' | 'unconfirmed'
  termination?: z.infer<typeof workerTerminationSchema>
  taskAcceptance?: ObservedProgress['taskAcceptance']
  actorId?: string
  worktree?: WorkspaceWorkerWorktree
  publisherGeneration?: string
  source?: ObservedProgress['source']
  observedAt?: number
  events?: readonly WorkspaceWorkerProgressEvent[]
  omittedEvents?: number
  /** Payloads/model text were never captured, independent of event retention. */
  detailsOmitted?: true
  blockedOnApproval?: boolean
}
export type WorkspaceWorkerObservation = {
  freshness: 'live' | 'last-seen' | 'metadata' | 'empty' | 'unavailable' | 'unsupported'
  grants: WorkspaceWorkerGrant[]
  workers: WorkspaceWorkerView[]
  observedAt?: number
  revision?: number
}
export type WorkspaceWorkerReadScope = Readonly<{ cwd: string; leadSessionId: string; worktree?: WorkspaceWorkerWorktree }>
export const unavailableWorkspaceWorkerObservation = (): WorkspaceWorkerObservation => ({ freshness: 'unavailable', grants: [], workers: [] })

/** The old ledger can contain a prompt digest and unsanitized summaries. Neither is observation evidence. */
export function safeWorkspaceWorkerReservation({ taskBasis: _taskBasis, terminal, ...row }: WorkspaceWorkerReservation): WorkspaceWorkerReservation {
  const summary = terminal?.outcome === 'completed' ? 'Run ended normally; task success is not inferred.' : `Run outcome: ${terminal?.outcome}.`
  return { ...row, ...(terminal && { terminal: { outcome: terminal.outcome, summary } }) }
}

export function scopeWorkspaceWorkerAuthority(state: WorkspaceWorkerAuthoritySnapshot, worktree: WorkspaceWorkerWorktree, leadSessionId: string, grantId?: string) {
  const grants = state.grants.filter((grant) => grant.leadSessionId === leadSessionId && (!grantId || grant.id === grantId) && exactWorkspaceWorkerWorktree(grant.worktree, worktree))
  const lookup = new Map(grants.map((grant) => [grant.id, grant]))
  return { grants, lookup, reservations: state.reservations.filter((row) => lookup.has(row.grantId) && row.leadSessionId === leadSessionId) }
}
const matches = (record: ObservedProgress, grant: WorkspaceWorkerGrant, row: WorkspaceWorkerReservation) =>
  record.sessionId === row.sessionId && record.runId === row.runId && record.agentId === row.agentId && record.taskId === row.taskId &&
  record.requestId === row.requestId && record.grantId === row.grantId && record.leadSessionId === row.leadSessionId &&
  grant.leadSessionId === row.leadSessionId && record.actorId === workspaceWorkerRootActorId && exactWorkspaceWorkerWorktree(record.worktree, grant.worktree)

function project(state: WorkspaceWorkerAuthoritySnapshot, worktree: WorkspaceWorkerWorktree, leadSessionId: string, grantId: string | undefined,
  records: ReadonlyMap<string, ObservedProgress>, hasOwner?: (id: string) => boolean) {
  const { grants, lookup, reservations } = scopeWorkspaceWorkerAuthority(state, worktree, leadSessionId, grantId)
  const workers: WorkspaceWorkerView[] = reservations.map((row) => {
    const grant = lookup.get(row.grantId)!
    const record = records.get(row.sessionId)
    const observed = record && matches(record, grant, row) && row.phase !== 'reserved' ? record : undefined
    const base = safeWorkspaceWorkerReservation(row)
    const recordedCleanup = row.phase === 'settled' || row.phase === 'released' ? 'confirmed' : row.phase === 'cleanup-unconfirmed' ? 'unconfirmed' : undefined
    const cleanup = recordedCleanup ?? (observed?.cleanup === 'unconfirmed' ? 'unconfirmed' : undefined)
    const ownsObservation = hasOwner?.(row.sessionId) === true
    const live = !!(row.phase === 'admitted' && observed && !observed.cleanup && ownsObservation)
    const freshness = live ? 'live' : observed && !ownsObservation ? 'last-seen' : cleanup ? 'retained' : undefined
    const stopping = live && observed?.execution === 'stop-requested'
    return {
      ...base, live, stopping, worktree: { ...grant.worktree },
      ...(cleanup && { cleanup }), ...(freshness && { freshness }),
      ...(cleanup === 'unconfirmed' && { phase: 'cleanup-unconfirmed' }),
      ...(observed && {
        execution: observed.execution, actorId: observed.actorId, ...(observed.label && { label: observed.label }),
        ...(observed.source && { source: { ...observed.source } }), publisherGeneration: observed.generation, observedAt: observed.observedAt,
        events: observed.events.map((event) => ({ ...event })), omittedEvents: observed.omittedEvents, detailsOmitted: true,
        blockedOnApproval: live && observed.blockedOnApproval,
        ...(observed.termination && { termination: observed.termination }), ...(observed.taskAcceptance && { taskAcceptance: observed.taskAcceptance }),
        ...(base.terminal && observed.termination && workerRunReceipt(observed.termination).outcome === base.terminal.outcome &&
          { terminal: workerRunReceipt(observed.termination) }),
      }),
    }
  })
  return { grants: structuredClone(grants), workers }
}

/** Trusted local caller supplies an independently authenticated Lead and exact workspace; IDs alone aren't authentication. */
export function readWorkspaceWorkerObservation(directory: string, scope: WorkspaceWorkerReadScope): WorkspaceWorkerObservation {
  if (process.platform !== 'linux') return { ...unavailableWorkspaceWorkerObservation(), freshness: 'unsupported' }
  const empty: WorkspaceWorkerObservation = { freshness: 'empty', grants: [], workers: [] }
  if (!id.safeParse(scope.leadSessionId).success) return unavailableWorkspaceWorkerObservation()
  try {
    const worktree = captureWorkspaceWorkerWorktree(scope.cwd)
    if (scope.worktree && !exactWorkspaceWorkerWorktree(scope.worktree, worktree)) return unavailableWorkspaceWorkerObservation()
    return readWorkerPrivateDirectory(directory, ({ identity, document }): WorkspaceWorkerObservation => {
      const state = readWorkspaceWorkerLedger(document)
      if (!state) return empty
      let sidecar: Sidecar | undefined
      try {
        const text = document(sidecarName, MAX_BYTES)
        if (text !== undefined) {
          const parsed = sidecarSchema.parse(JSON.parse(text))
          if (parsed.profile.path === identity.path && parsed.profile.dev === identity.dev && parsed.profile.ino === identity.ino && JSON.stringify(parsed) === text) sidecar = parsed
        }
      } catch { /* A sidecar is optional. Its absence can't change valid ledger metadata. */ }
      if (!workspaceWorkerWorktreeMatches(worktree)) return unavailableWorkspaceWorkerObservation()
      const view = project(state, worktree, scope.leadSessionId, undefined, new Map(sidecar?.records.map((row) => [row.sessionId, row])))
      if (sidecar && view.workers.some(({ freshness }) => freshness === 'last-seen'))
        return { ...view, freshness: 'last-seen', observedAt: sidecar.observedAt, revision: sidecar.revision }
      return { ...view, freshness: view.grants.length ? 'metadata' : 'empty' }
    }) ?? empty
  } catch { return unavailableWorkspaceWorkerObservation() }
}

const publishers = new WeakMap<WorkspaceWorkerAuthority, ReturnType<typeof createPublisher>>()
export function workspaceWorkerPublisher(authority: WorkspaceWorkerAuthority) {
  const existing = publishers.get(authority)
  if (existing) return existing
  const publisher = createPublisher(authority)
  publishers.set(authority, publisher)
  return publisher
}

function createPublisher(authority: WorkspaceWorkerAuthority) {
  const generation = randomUUID()
  const boundary = workspaceWorkerWriterBoundary(authority)
  const listeners = new Set<() => void>()
  const entries = new Map<string, { owner: object; binding: ProgressBinding; progress: ReturnType<typeof createWorkspaceWorkerProgress>; grant: WorkspaceWorkerGrant; admitted: WorkspaceWorkerReservation }>()
  const pinnedProfile = (() => {
    try { return boundary && readWorkerPrivateDirectory(boundary.directory, ({ identity }) => identity) } catch { return undefined }
  })()
  let lastVerified: WorkspaceWorkerAuthoritySnapshot | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0
  let observedAt: number | undefined
  let file: ReturnType<typeof openPrivateStateFile<Sidecar>> | undefined
  let profile: Sidecar['profile'] | undefined
  let notifying: { state: WorkspaceWorkerAuthoritySnapshot; records: Map<string, ObservedProgress> } | undefined
  let delivering = false
  const recordFor = (entry: NonNullable<ReturnType<typeof entries.get>>): ObservedProgress =>
    ({ ...entry.binding, ...entry.progress.snapshot(), generation, actorId: workspaceWorkerRootActorId })
  const joinProgress = (state: WorkspaceWorkerAuthoritySnapshot) => {
    const scopedGrants = new Map(state.grants.map((grant) => [grant.id, grant]))
    const records = new Map<string, ObservedProgress>()
    for (const row of state.reservations) {
      const entry = entries.get(row.sessionId)
      const grant = scopedGrants.get(row.grantId)
      if (!entry || !grant) continue
      const record = recordFor(entry)
      if (matches(record, grant, row)) records.set(row.sessionId, record)
    }
    return { state, records }
  }
  const capture = () => joinProgress(lastVerified = authority.snapshot())
  const retained = (worktree: WorkspaceWorkerWorktree, leadSessionId: string, grantId: string | undefined, owner: object): WorkspaceWorkerObservation => {
    try {
      if (!boundary || !pinnedProfile || !workspaceWorkerWorktreeMatches(worktree)) return unavailableWorkspaceWorkerObservation()
      const current = readWorkerPrivateDirectory(boundary.directory, ({ identity }) => identity)
      if (!current || current.dev !== pinnedProfile.dev || current.ino !== pinnedProfile.ino) return unavailableWorkspaceWorkerObservation()
      const grants = new Map(lastVerified?.grants.map((grant) => [grant.id, grant]))
      const rows = new Map(lastVerified?.reservations.map((row) => [row.sessionId, row]))
      // The admitted record was independently confirmed before dispatch, even
      // if the receipt write now prevents a fresh ledger read. Never attach a
      // new grant/control or declare the old runtime live on this path.
      for (const [id, entry] of entries) {
        if (entry.owner !== owner) continue
        if (!grants.has(entry.grant.id)) grants.set(entry.grant.id, entry.grant)
        if (!rows.has(id)) rows.set(id, entry.admitted)
      }
      const sample = joinProgress({ grants: [...grants.values()], reservations: [...rows.values()] })
      const evidence = project(sample.state, worktree, leadSessionId, grantId, sample.records)
      return { freshness: 'unavailable', grants: [], workers: evidence.workers, ...(observedAt !== undefined && { observedAt, revision }) }
    } catch { return unavailableWorkspaceWorkerObservation() }
  }
  const flush = () => {
    if (delivering || !timer) return
    clearTimeout(timer)
    timer = undefined
    try {
      const sample = capture()
      revision++
      observedAt = Date.now()
      // Only forget retained records with durable proof that no capacity is
      // still held. The authority never consults this map or the sidecar.
      const settled = sample.state.reservations.filter(({ phase, sessionId }) =>
        (phase === 'settled' || phase === 'released') && sample.records.has(sessionId))
      for (const { sessionId } of settled.slice(0, Math.max(0, settled.length - MAX_RETAINED))) {
        entries.delete(sessionId)
        sample.records.delete(sessionId)
      }
      notifying = sample
      if (boundary && sample.records.size) {
        try {
          boundary.assertHeld()
          if (!file) {
            profile = readWorkerPrivateDirectory(boundary.directory, ({ identity }) => identity)
            if (!profile) throw new Error('Missing worker private directory.')
            file = openPrivateStateFile(join(boundary.directory, sidecarName), {
              parse: (input) => sidecarSchema.parse(input), maxBytes: MAX_BYTES,
              initial: { version: 1, profile, generation, revision: 0, observedAt: 0, records: [] },
              unavailable: 'Managed worker evidence could not be published.',
            })
          }
          boundary.assertHeld()
          file.replace({ version: 1, profile: profile!, generation, revision, observedAt, records: [...sample.records.values()] })
        } catch { /* No retry that could replace an unverified file or affect custody. */ }
      }
    } catch { notifying = undefined }
    delivering = true
    try {
      for (const listener of [...listeners]) { try { listener() } catch { /* Not execution authority. */ } }
    } finally { delivering = false; notifying = undefined }
  }
  return {
    schedule() { if (!timer) timer = setTimeout(flush, UPDATE_MS) },
    flush,
    register(owner: object, binding: ProgressBinding, progress: ReturnType<typeof createWorkspaceWorkerProgress>, grant: WorkspaceWorkerGrant, admitted: WorkspaceWorkerReservation) {
      entries.set(binding.sessionId, { owner, binding, progress, grant, admitted })
    },
    ownsRecord(owner: object, id: string) { return entries.get(id)?.owner === owner },
    projectAllocation(worktree: WorkspaceWorkerWorktree, grant: WorkspaceWorkerGrant, row: WorkspaceWorkerReservation, owner: object) {
      if (!exactWorkspaceWorkerWorktree(worktree, grant.worktree) || !workspaceWorkerWorktreeMatches(worktree)) return undefined
      const entry = entries.get(row.sessionId)
      if (entry?.owner !== owner) return undefined
      const record = recordFor(entry)
      if (!matches(record, grant, row)) return undefined
      return project({ grants: [grant], reservations: [row] }, worktree, row.leadSessionId, grant.id,
        new Map([[row.sessionId, record]]), () => true).workers[0]
    },
    observe(worktree: WorkspaceWorkerWorktree, leadSessionId: string, grantId: string | undefined, owner: object): WorkspaceWorkerObservation {
      if (!workspaceWorkerWorktreeMatches(worktree) || !id.safeParse(leadSessionId).success) return unavailableWorkspaceWorkerObservation()
      try {
        const sample = delivering ? notifying : capture()
        if (!sample) return retained(worktree, leadSessionId, grantId, owner)
        return { ...project(sample.state, worktree, leadSessionId, grantId, sample.records, (id) => entries.get(id)?.owner === owner), freshness: 'live',
          ...(observedAt !== undefined && { observedAt, revision }) }
      } catch { return retained(worktree, leadSessionId, grantId, owner) }
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}
