import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { Database } from 'bun:sqlite'
import { z } from 'zod'
import path from 'node:path'

export const WORKSPACE_LIFECYCLE_SCHEMA_VERSION = 1

export type WorkspaceLifecycleState = 'attached' | 'detached' | 'disconnected' | 'stopping' | 'stopped'

export type OwnedJobCustody = Readonly<{
  jobId: string
  generation: string
  label: string
  cleanup: 'running' | 'confirmed' | 'unconfirmed'
  notice?: string
}>

export type WorkspaceLayoutSnapshot = Readonly<{
  activeRoute: 'chat' | 'files' | 'changes' | 'workboard'
  openTabs: readonly string[]
  activeTab?: string
  dockOpen?: boolean
}>

export type WorkspaceSessionRecord = Readonly<{
  schemaVersion: typeof WORKSPACE_LIFECYCLE_SCHEMA_VERSION
  sessionId: string
  hostId: string
  worktreeIdentity: string
  worktreeRoot: string
  clientGeneration: number
  leaseToken: string
  state: WorkspaceLifecycleState
  layout: WorkspaceLayoutSnapshot
  dirtyDraftIds: readonly string[]
  ownedJobs: readonly OwnedJobCustody[]
  partialCleanup: readonly OwnedJobCustody[]
  updatedAt: string
}>

export type ReattachRequest = Readonly<{
  hostId: string
  worktreeIdentity: string
  leaseToken?: string
  takeover?: boolean
  now?: string
}>

export type ReattachResult =
  | Readonly<{
      ok: true
      record: WorkspaceSessionRecord
      retainedObservations: Readonly<{
        layout: WorkspaceLayoutSnapshot
        dirtyDraftIds: readonly string[]
        ownedJobs: readonly OwnedJobCustody[]
        partialCleanup: readonly OwnedJobCustody[]
      }>
      verifiedLive: false
      replayAllowed: false
      displacedPriorClient: boolean
    }>
  | Readonly<{
      ok: false
      code: 'HOST_MISMATCH' | 'WORKTREE_MISMATCH' | 'COMPETING_CLIENT' | 'SESSION_STOPPED'
      reason: string
      replayAllowed: false
    }>

export type LifecycleTransitionResult =
  | Readonly<{ ok: true; record: WorkspaceSessionRecord }>
  | Readonly<{
      ok: false
      code: 'STALE_LEASE' | 'INVALID_STATE'
      reason: string
    }>

const MAX_TABS = 32
const MAX_DRAFTS = 64
export function jobCustodyKey(job: Pick<OwnedJobCustody, 'jobId' | 'generation'>) {
  return JSON.stringify([job.jobId, job.generation])
}

const validIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f]/.test(value)

function sanitizeTabs(tabs: readonly string[]): readonly string[] {
  return Object.freeze(Array.from(new Set(tabs.filter(validIdentifier))).slice(0, MAX_TABS))
}

function sanitizeIds(ids: readonly string[], max: number): readonly string[] {
  return Object.freeze(Array.from(new Set(ids.filter(validIdentifier))).slice(0, max))
}

function sanitizeLayout(layout?: WorkspaceLayoutSnapshot): WorkspaceLayoutSnapshot {
  return Object.freeze({
    activeRoute: layout?.activeRoute ?? 'chat',
    openTabs: sanitizeTabs(layout?.openTabs ?? []),
    ...(validIdentifier(layout?.activeTab) ? { activeTab: layout.activeTab } : {}),
    ...(layout?.dockOpen !== undefined ? { dockOpen: layout.dockOpen } : {}),
  })
}

function freezeJob(job: OwnedJobCustody): OwnedJobCustody {
  return Object.freeze({
    jobId: job.jobId,
    generation: job.generation,
    label: job.label,
    cleanup: job.cleanup,
    ...(job.notice ? { notice: job.notice } : {}),
  })
}

export function createWorkspaceSessionRecord(input: {
  sessionId?: string
  hostId: string
  worktreeIdentity: string
  worktreeRoot: string
  layout?: WorkspaceLayoutSnapshot
  dirtyDraftIds?: readonly string[]
  ownedJobs?: readonly OwnedJobCustody[]
  now?: string
}): WorkspaceSessionRecord {
  const layout = sanitizeLayout(input.layout)
  const ownedJobs = Object.freeze((input.ownedJobs ?? []).map(freezeJob))
  const partialCleanup = Object.freeze(ownedJobs.filter((j) => j.cleanup === 'unconfirmed'))
  return Object.freeze({
    schemaVersion: WORKSPACE_LIFECYCLE_SCHEMA_VERSION,
    sessionId: input.sessionId ?? randomUUID(),
    hostId: input.hostId,
    worktreeIdentity: input.worktreeIdentity,
    worktreeRoot: input.worktreeRoot,
    clientGeneration: 1,
    leaseToken: randomUUID(),
    state: 'attached',
    layout,
    dirtyDraftIds: sanitizeIds(input.dirtyDraftIds ?? [], MAX_DRAFTS),
    ownedJobs,
    partialCleanup,
    updatedAt: input.now ?? new Date().toISOString(),
  })
}

/** Explicit detach preserves owned jobs, layout, and dirty draft pointers without stopping or replaying anything. */
export function detachWorkspaceSession(
  record: WorkspaceSessionRecord,
  leaseToken: string,
  now?: string,
): LifecycleTransitionResult {
  if (record.leaseToken !== leaseToken) {
    return { ok: false, code: 'STALE_LEASE', reason: 'Session lease is stale; detach refused.' }
  }
  if (record.state === 'stopped' || record.state === 'stopping') {
    return { ok: false, code: 'INVALID_STATE', reason: 'Stopped session cannot be detached.' }
  }
  return {
    ok: true,
    record: Object.freeze({
      ...record,
      state: 'detached',
      updatedAt: now ?? new Date().toISOString(),
    }),
  }
}

/** Mark an attached session disconnected (e.g., transport drop) without releasing job custody. */
export function markWorkspaceSessionDisconnected(
  record: WorkspaceSessionRecord,
  now?: string,
): WorkspaceSessionRecord {
  if (record.state !== 'attached') return record
  return Object.freeze({
    ...record,
    state: 'disconnected',
    updatedAt: now ?? new Date().toISOString(),
  })
}

/**
 * Explicit stop: only clears custody for jobs with confirmed cleanup.
 * Any job with unconfirmed cleanup remains owned and visible in `partialCleanup` and `ownedJobs`.
 */
export function stopWorkspaceSession(
  record: WorkspaceSessionRecord,
  leaseToken: string,
  cleanupOutcomes: ReadonlyMap<string, { cleanup: 'confirmed' | 'unconfirmed'; notice?: string }>,
  now?: string,
): LifecycleTransitionResult {
  if (record.leaseToken !== leaseToken) {
    return { ok: false, code: 'STALE_LEASE', reason: 'Session lease is stale; stop refused.' }
  }
  const remaining: OwnedJobCustody[] = []
  for (const job of record.ownedJobs) {
    const outcome = cleanupOutcomes.get(jobCustodyKey(job))
    if (outcome?.cleanup === 'confirmed') {
      continue
    }
    remaining.push(
      freezeJob({
        ...job,
        cleanup: 'unconfirmed',
        notice: outcome?.notice ?? job.notice ?? 'Cleanup outcome was not confirmed; job remains owned.',
      }),
    )
  }
  const partialCleanup = Object.freeze(remaining)
  return {
    ok: true,
    record: Object.freeze({
      ...record,
      state: partialCleanup.length === 0 ? 'stopped' : 'stopping',
      ownedJobs: partialCleanup,
      partialCleanup,
      updatedAt: now ?? new Date().toISOString(),
    }),
  }
}

/**
 * Cheap record recovery & reattach without eager runtime start or effect replay.
 * Enforces exact host + worktree scope and protects against silent competing-client takeover.
 */
export function reattachWorkspaceSession(
  record: WorkspaceSessionRecord,
  request: ReattachRequest,
): ReattachResult {
  if (record.hostId !== request.hostId) {
    return {
      ok: false,
      code: 'HOST_MISMATCH',
      reason: `Session belongs to host ${record.hostId}, not ${request.hostId}.`,
      replayAllowed: false,
    }
  }
  if (record.worktreeIdentity !== request.worktreeIdentity) {
    return {
      ok: false,
      code: 'WORKTREE_MISMATCH',
      reason: 'Session worktree identity does not match the target worktree.',
      replayAllowed: false,
    }
  }
  if (record.state === 'stopped' || record.state === 'stopping') {
    return {
      ok: false,
      code: 'SESSION_STOPPED',
      reason: 'Session is stopped or awaiting cleanup.',
      replayAllowed: false,
    }
  }

  const sameLease = request.leaseToken !== undefined && request.leaseToken === record.leaseToken
  if (record.state === 'attached' && !sameLease && !request.takeover) {
    return {
      ok: false,
      code: 'COMPETING_CLIENT',
      reason:
        'Another client is currently attached to this session. Pass explicit takeover to displace it.',
      replayAllowed: false,
    }
  }

  const displacedPriorClient = record.state === 'attached' && !sameLease && Boolean(request.takeover)
  const nextRecord: WorkspaceSessionRecord = Object.freeze({
    ...record,
    clientGeneration: record.clientGeneration + 1,
    leaseToken: randomUUID(),
    state: 'attached',
    updatedAt: request.now ?? new Date().toISOString(),
  })

  return {
    ok: true,
    record: nextRecord,
    retainedObservations: Object.freeze({
      layout: record.layout,
      dirtyDraftIds: record.dirtyDraftIds,
      ownedJobs: record.ownedJobs,
      partialCleanup: record.partialCleanup,
    }),
    verifiedLive: false,
    replayAllowed: false,
    displacedPriorClient,
  }
}

const identifier = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^\x00-\x1f]+$/)
const custodySchema = z.object({
  jobId: identifier,
  generation: identifier,
  label: z.string(),
  cleanup: z.enum(['running', 'confirmed', 'unconfirmed']),
  notice: z.string().optional(),
})
const recordSchema = z.object({
  schemaVersion: z.literal(WORKSPACE_LIFECYCLE_SCHEMA_VERSION),
  sessionId: identifier,
  hostId: identifier,
  worktreeIdentity: identifier,
  worktreeRoot: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^[^\x00-\x1f]+$/),
  clientGeneration: z.number().int().positive().safe(),
  leaseToken: identifier,
  state: z.enum(['attached', 'detached', 'disconnected', 'stopping', 'stopped']),
  layout: z.object({
    activeRoute: z.enum(['chat', 'files', 'changes', 'workboard']),
    openTabs: z.array(identifier).max(MAX_TABS),
    activeTab: identifier.optional(),
    dockOpen: z.boolean().optional(),
  }),
  dirtyDraftIds: z.array(identifier).max(MAX_DRAFTS),
  ownedJobs: z.array(custodySchema),
  partialCleanup: z.array(custodySchema),
  updatedAt: identifier,
})

function validateRecord(value: unknown, sessionId: string): WorkspaceSessionRecord {
  const record = recordSchema.parse(value)
  const keys = record.ownedJobs.map(jobCustodyKey)
  if (
    sessionId !== record.sessionId ||
    new Set(keys).size !== keys.length ||
    (record.state === 'stopped' && keys.length > 0) ||
    JSON.stringify(record.partialCleanup) !==
      JSON.stringify(record.ownedJobs.filter((job) => job.cleanup === 'unconfirmed'))
  ) {
    throw new Error('Inconsistent workspace identity or job custody.')
  }
  return Object.freeze(record)
}

/** Serializes cross-process admission and all subsequent lease transitions.
 * Old JSON records are read only by exact ID. Never treat unreadable as new.
 */
export function createWorkspaceLifecycleStore(storageDir: string) {
  function transaction<T>(action: (db: Database) => T): T {
    mkdirSync(storageDir, { recursive: true, mode: 0o700 })
    const stat = lstatSync(storageDir)
    if (
      !stat.isDirectory() ||
      (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))
    ) {
      throw new Error('Workspace storage must be a private directory.')
    }
    const file = path.join(storageDir, 'lifecycle.sqlite')
    const info = lstatSync(file, { throwIfNoEntry: false })
    if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('Invalid workspace store.')
    const db = new Database(file, { create: true })
    try {
      db.run('PRAGMA busy_timeout = 5000')
      db.run('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, record TEXT NOT NULL)')
      return db.transaction(() => action(db)).immediate()
    } finally {
      db.close()
    }
  }

  function read(db: Database, id: string): WorkspaceSessionRecord | undefined {
    identifier.parse(id)
    const row = db.query<{ record: string }, [string]>('SELECT record FROM sessions WHERE id=?').get(id)
    if (row) return validateRecord(JSON.parse(row.record), id)
    if (!/^[a-zA-Z0-9._-]+$/.test(id)) return
    const legacy = path.join(storageDir, id + '.lifecycle.json')
    const stat = lstatSync(legacy, { throwIfNoEntry: false })
    if (!stat) return
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid legacy workspace record.')
    return validateRecord(JSON.parse(readFileSync(legacy, 'utf8')), id)
  }

  function write(db: Database, next: WorkspaceSessionRecord) {
    db.run('INSERT OR REPLACE INTO sessions VALUES (?,?)', [
      next.sessionId,
      JSON.stringify(validateRecord(next, next.sessionId)),
    ])
  }

  function load(id: string) {
    try {
      return transaction((db) => {
        const record = read(db, id)
        return record
          ? { ok: true as const, record }
          : { ok: false as const, reason: 'Unknown session.' }
      })
    } catch {
      return { ok: false as const, reason: 'Workspace session is unreadable or malformed.' }
    }
  }

  // Initial creation only. An unconditional replacement would bypass fencing.
  function save(record: WorkspaceSessionRecord) {
    transaction((db) => {
      if (record.clientGeneration !== 1 || read(db, record.sessionId))
        throw new Error('Workspace already exists or lease is stale.')
      write(db, record)
    })
  }

  // A new launch may reuse a name only after exact cleanup. Never recycle
  // the client generation, even across separate lifetimes of the same name.
  function start(record: WorkspaceSessionRecord) {
    return transaction((db) => {
      const prior = read(db, record.sessionId)
      if (prior && prior.state !== 'stopped') throw new Error('Workspace session already recorded.')
      const next = { ...record, clientGeneration: (prior?.clientGeneration ?? 0) + 1 }
      write(db, next)
      return next
    })
  }

  function confirmHostExit(id: string, generation: string) {
    return transaction((db) => {
      const current = read(db, id)
      if (
        !current ||
        !current.ownedJobs.some((job) => job.jobId === 'workspace-host' && job.generation === generation)
      )
        return false
      const result = stopWorkspaceSession(
        current,
        current.leaseToken,
        new Map([[jobCustodyKey({ jobId: 'workspace-host', generation }), { cleanup: 'confirmed' }]]),
      )
      if (!result.ok) return false
      write(db, result.record)
      return true
    })
  }

  function reattach(id: string, request: ReattachRequest, expectedGeneration: number): ReattachResult {
    return transaction((db) => {
      const current = read(db, id)
      if (!current || current.clientGeneration !== expectedGeneration) {
        return {
          ok: false as const,
          code: 'COMPETING_CLIENT' as const,
          replayAllowed: false as const,
          reason: 'Workspace generation changed.',
        }
      }
      const result = reattachWorkspaceSession(current, request)
      if (result.ok) write(db, result.record)
      return result
    })
  }

  function transition(
    lease: WorkspaceSessionRecord,
    apply: (current: WorkspaceSessionRecord) => LifecycleTransitionResult,
  ): LifecycleTransitionResult {
    return transaction((db) => {
      const current = read(db, lease.sessionId)
      if (
        !current ||
        current.leaseToken !== lease.leaseToken ||
        current.clientGeneration !== lease.clientGeneration ||
        current.state !== lease.state
      ) {
        return {
          ok: false as const,
          code: 'STALE_LEASE' as const,
          reason: 'Workspace lease or state changed.',
        }
      }
      const result = apply(current)
      if (result.ok) write(db, result.record)
      return result
    })
  }

  // Only the original pane publishes observations. Read the current client
  // lease inside the transaction so a simultaneous detach cannot be undone.
  function updateHost(id: string, generation: string, change: (record: WorkspaceSessionRecord) => WorkspaceSessionRecord | undefined) {
    return transaction(db => {
      const record = read(db, id)
      if (!record || record.state === 'stopped' || record.state === 'stopping' ||
        !record.ownedJobs.some(job => job.jobId === 'workspace-host' && job.generation === generation)) return false
      const next = change(record)
      if (!next) return false
      write(db, { ...next, updatedAt: new Date().toISOString() })
      return true
    })
  }

  function checkpointHost(id: string, generation: string, root: string, layout: WorkspaceLayoutSnapshot, dirtyDraftIds: string[]) {
    const cleanLayout = sanitizeLayout(layout)
    const cleanDrafts = sanitizeIds(dirtyDraftIds, MAX_DRAFTS)
    return updateHost(id, generation, record => record.worktreeRoot === root ? { ...record, layout: cleanLayout, dirtyDraftIds: cleanDrafts } : undefined)
  }

  function observeHostTerminal(id: string, generation: string, job: OwnedJobCustody) {
    if (!job.jobId.startsWith('terminal:')) return false
    return updateHost(id, generation, record => {
      const existing = record.ownedJobs.find(other => other.jobId === job.jobId)
      if (existing && existing.generation !== job.generation) return
      const ownedJobs = record.ownedJobs.filter(other => other !== existing)
      if (job.cleanup !== 'confirmed') ownedJobs.push(job)
      return { ...record, ownedJobs, partialCleanup: ownedJobs.filter(other => other.cleanup === 'unconfirmed') }
    })
  }

  return {
    save,
    load,
    start,
    checkpointHost,
    observeHostTerminal,
    confirmHostExit,
    reattach,
    detach: (lease: WorkspaceSessionRecord) =>
      transition(lease, (current) => detachWorkspaceSession(current, lease.leaseToken)),
    disconnect: (lease: WorkspaceSessionRecord) =>
      transition(lease, (current) => ({ ok: true, record: markWorkspaceSessionDisconnected(current) })),
    stop: (lease: WorkspaceSessionRecord, outcomes: Parameters<typeof stopWorkspaceSession>[2]) =>
      transition(lease, (current) => stopWorkspaceSession(current, lease.leaseToken, outcomes)),
  }
}
