import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const WORKSPACE_LIFECYCLE_SCHEMA_VERSION = 1

export type WorkspaceLifecycleState =
  | 'attached'
  | 'detached'
  | 'disconnected'
  | 'stopping'
  | 'stopped'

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
      code:
        | 'HOST_MISMATCH'
        | 'WORKTREE_MISMATCH'
        | 'COMPETING_CLIENT'
        | 'SESSION_STOPPED'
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
const MAX_JOBS = 64

function sanitizeTabs(tabs: readonly string[]): readonly string[] {
  return Object.freeze(
    Array.from(new Set(tabs.filter((t) => typeof t === 'string' && t.length > 0 && !t.includes('\0')))).slice(
      0,
      MAX_TABS,
    ),
  )
}

function sanitizeIds(ids: readonly string[], max: number): readonly string[] {
  return Object.freeze(
    Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.length > 0 && !id.includes('\0')))).slice(
      0,
      max,
    ),
  )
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
  const layout: WorkspaceLayoutSnapshot = Object.freeze({
    activeRoute: input.layout?.activeRoute ?? 'chat',
    openTabs: sanitizeTabs(input.layout?.openTabs ?? []),
    ...(input.layout?.activeTab ? { activeTab: input.layout.activeTab } : {}),
    ...(input.layout?.dockOpen !== undefined ? { dockOpen: input.layout.dockOpen } : {}),
  })
  const ownedJobs = Object.freeze((input.ownedJobs ?? []).slice(0, MAX_JOBS).map(freezeJob))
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
  if (record.state === 'stopped') {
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
  if (record.state === 'stopped') return record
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
    const outcome = cleanupOutcomes.get(job.jobId)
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
  if (record.state === 'stopped' && record.partialCleanup.length === 0) {
    return {
      ok: false,
      code: 'SESSION_STOPPED',
      reason: 'Session is already stopped with no remaining owned cleanup.',
      replayAllowed: false,
    }
  }

  const sameLease = request.leaseToken !== undefined && request.leaseToken === record.leaseToken
  if (record.state === 'attached' && !sameLease && !request.takeover) {
    return {
      ok: false,
      code: 'COMPETING_CLIENT',
      reason: 'Another client is currently attached to this session. Pass explicit takeover to displace it.',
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

/** Private atomic persistence for versioned session lifecycle records. */
export function createWorkspaceLifecycleStore(storageDir: string) {
  const filePath = (sessionId: string) => {
    const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_')
    return path.join(storageDir, `${safe}.lifecycle.json`)
  }

  const save = (record: WorkspaceSessionRecord): void => {
    mkdirSync(storageDir, { recursive: true, mode: 0o700 })
    const target = filePath(record.sessionId)
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, target)
  }

  const load = (sessionId: string): { ok: true; record: WorkspaceSessionRecord } | { ok: false; reason: string } => {
    try {
      const raw = readFileSync(filePath(sessionId), 'utf8')
      const parsed = JSON.parse(raw) as Partial<WorkspaceSessionRecord>
      if (
        !parsed ||
        parsed.schemaVersion !== WORKSPACE_LIFECYCLE_SCHEMA_VERSION ||
        typeof parsed.sessionId !== 'string' ||
        typeof parsed.hostId !== 'string' ||
        typeof parsed.worktreeIdentity !== 'string' ||
        typeof parsed.leaseToken !== 'string' ||
        typeof parsed.clientGeneration !== 'number'
      ) {
        return { ok: false, reason: 'Unsupported or malformed workspace lifecycle record.' }
      }
      return { ok: true, record: Object.freeze(parsed as WorkspaceSessionRecord) }
    } catch {
      return { ok: false, reason: 'Workspace lifecycle record is unavailable or unreadable.' }
    }
  }

  const remove = (sessionId: string): void => {
    try {
      unlinkSync(filePath(sessionId))
    } catch {
      // Already absent.
    }
  }

  return { save, load, remove }
}
