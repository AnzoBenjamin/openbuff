import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { z } from 'zod/v4'

import { holdPrivateStateWriter, openPrivateStateFile } from './private-state-file'
import { readWorkerPrivateDirectory } from './workspace-worker-private-read'

const MAX_LEDGER_BYTES = 1024 * 1024
const ledgerName = 'workspace-workers.json'
const MAX_GRANTS = 64
const MAX_RESERVATIONS = 256
const id = z.string().min(1).max(160).regex(/^[A-Za-z0-9_.:-]+$/)
const time = z.number().int().nonnegative().safe()
const money = z.number().int().positive().max(1_000_000_000_000)
const proofSchema = z.string().regex(/^[a-f0-9]{64}$/)
const cwdSchema = z.string().min(1).max(4096).refine((cwd) => isAbsolute(cwd) && !cwd.includes('\0'))
const inodeSchema = z.string().regex(/^\d{1,32}$/)
export const workspaceWorkerWorktreeSchema = z.strictObject({ cwd: cwdSchema, dev: inodeSchema, ino: inodeSchema })

export const workspaceWorkerApprovalSchema = z.strictObject({
  cwd: cwdSchema,
  leadSessionId: id,
  roster: z.array(id).min(1).max(16).refine((roster) => new Set(roster).size === roster.length),
  mode: z.enum(['read-only', 'write']),
  approvalMode: z.literal('strict'),
  capUsdMicros: money,
  maxConcurrent: z.number().int().min(1).max(8),
  expiresAt: time,
})
const grantSchema = workspaceWorkerApprovalSchema.omit({ cwd: true }).extend({
  id: z.uuid(),
  worktree: workspaceWorkerWorktreeSchema,
  approvedAt: time,
  revokedAt: time.optional(),
  paused: z.literal(true).optional(),
}).refine((grant) => grant.expiresAt > grant.approvedAt &&
  (grant.revokedAt === undefined || grant.revokedAt >= grant.approvedAt))
const requestSchema = z.strictObject({
  grantId: z.uuid(),
  leadSessionId: id,
  requestId: id,
  taskId: id,
  agentId: id,
  budgetUsdMicros: money,
  taskBasis: proofSchema.optional(),
  replacesSessionId: z.uuid().optional(),
})
const receiptSchema = z.strictObject({
  outcome: z.enum(['completed', 'partial', 'failed', 'cancelled']),
  summary: z.string().max(1024),
})
const reservationSchema = requestSchema.extend({
  sessionId: z.uuid(),
  runId: z.uuid(),
  createdAt: time,
  phase: z.enum(['reserved', 'released', 'admitted', 'cleanup-unconfirmed', 'settled']),
  proofDigest: proofSchema.optional(),
  terminal: receiptSchema.optional(),
}).refine((row) => (row.phase === 'reserved' || row.phase === 'released') === (row.proofDigest === undefined) &&
  (row.terminal === undefined || row.phase === 'settled'))
const exactReservation = z.strictObject({ reservationId: z.uuid(), leadSessionId: id })
const cleanupSchema = z.strictObject({ reservationId: z.uuid(), runId: z.uuid(), proof: proofSchema, cleanup: z.enum(['confirmed', 'unconfirmed']), terminal: receiptSchema.optional() })
  .refine((row) => row.terminal === undefined || row.cleanup === 'confirmed')

export type WorkspaceWorkerAuthority = ReturnType<typeof openWorkspaceWorkerAuthority>
export type WorkspaceWorkerTerminal = z.infer<typeof receiptSchema>
export type WorkspaceWorkerApproval = z.input<typeof workspaceWorkerApprovalSchema>
export type WorkspaceWorkerGrant = z.infer<typeof grantSchema>
export type WorkspaceWorkerRequest = z.input<typeof requestSchema>
type Reservation = z.infer<typeof reservationSchema>
export type WorkspaceWorkerReservation = Omit<Reservation, 'proofDigest'>
export type WorkspaceWorkerReserveResult =
  | { status: 'reserved' | 'existing'; reservation: WorkspaceWorkerReservation }
  | { status: 'denied' | 'conflict' | 'capacity' | 'budget' | 'full' }
export type WorkspaceWorkerLaunchResult =
  | { status: 'admitted'; grant: WorkspaceWorkerGrant; reservation: WorkspaceWorkerReservation; proof: string }
  | { status: 'denied' }

export type WorkspaceWorkerWorktree = z.infer<typeof workspaceWorkerWorktreeSchema>
type Worktree = WorkspaceWorkerWorktree
const isActive = ({ phase }: Reservation) => phase !== 'released' && phase !== 'settled'
const contains = (parent: string, child: string) => {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)
}
const overlappingWorktrees = (a: Worktree, b: Worktree) =>
  (a.dev === b.dev && a.ino === b.ino) || contains(a.cwd, b.cwd) || contains(b.cwd, a.cwd)
export const exactWorkspaceWorkerWorktree = (a: Worktree, b: Worktree) => a.cwd === b.cwd && a.dev === b.dev && a.ino === b.ino
const openGrant = (grant: WorkspaceWorkerGrant, now: number) => !grant.paused && grant.revokedAt === undefined && now < grant.expiresAt
const digest = (proof: string) => createHash('sha256').update(proof).digest('hex')
function matchingProof(row: Reservation | undefined, proof: string): row is Reservation {
  return !!row?.proofDigest && proofSchema.safeParse(proof).success &&
    timingSafeEqual(Buffer.from(row.proofDigest, 'hex'), Buffer.from(digest(proof), 'hex'))
}
function visible({ proofDigest: _proofDigest, ...reservation }: Reservation): WorkspaceWorkerReservation {
  return reservation
}
export function captureWorkspaceWorkerWorktree(cwd: string): Worktree {
  const canonical = realpathSync(cwd)
  const stat = lstatSync(canonical, { bigint: true })
  if (!stat.isDirectory() || realpathSync(canonical) !== canonical) throw new Error('Worker approval requires a canonical worktree directory.')
  return workspaceWorkerWorktreeSchema.parse({ cwd: canonical, dev: String(stat.dev), ino: String(stat.ino) })
}
export function workspaceWorkerWorktreeMatches(worktree: Worktree) {
  try { return exactWorkspaceWorkerWorktree(worktree, captureWorkspaceWorkerWorktree(worktree.cwd)) } catch { return false }
}

const ledgerSchema = z.strictObject({
  version: z.literal(1),
  observedThrough: time,
  grants: z.array(grantSchema).max(MAX_GRANTS),
  reservations: z.array(reservationSchema).max(MAX_RESERVATIONS),
}).refine((state) => {
  const grants = new Map(state.grants.map((grant) => [grant.id, grant]))
  if (grants.size !== state.grants.length || state.grants.some((grant) => (grant.revokedAt ?? grant.approvedAt) > state.observedThrough)) return false
  const identities = state.reservations.flatMap((row) => [row.sessionId, row.runId])
  const uniqueBy = (key: 'taskId' | 'requestId') => new Set(state.reservations.map((row) => JSON.stringify([row.leadSessionId, row[key]]))).size === state.reservations.length
  if (new Set(identities).size !== identities.length || !uniqueBy('requestId') || !uniqueBy('taskId')) return false
  const writers: Worktree[] = []
  for (const row of state.reservations) {
    const grant = grants.get(row.grantId)
    if (!grant || row.leadSessionId !== grant.leadSessionId || !grant.roster.includes(row.agentId) ||
      row.createdAt > state.observedThrough || row.createdAt < grant.approvedAt || row.createdAt >= grant.expiresAt) return false
    if (isActive(row) && grant.mode === 'write') {
      if (writers.some((earlier) => overlappingWorktrees(earlier, grant.worktree))) return false
      writers.push(grant.worktree)
    }
  }
  return state.grants.every((grant) => {
    const rows = state.reservations.filter((row) => row.grantId === grant.id)
    return rows.filter(isActive).length <= grant.maxConcurrent &&
      rows.filter((row) => row.phase !== 'released').reduce((sum, row) => sum + row.budgetUsdMicros, 0) <= grant.capUsdMicros
  })
})
type Ledger = z.infer<typeof ledgerSchema>
const publicSnapshot = (state: Ledger) => ({ grants: state.grants, reservations: state.reservations.map(visible) })
export type WorkspaceWorkerAuthoritySnapshot = ReturnType<typeof publicSnapshot>

export function parseWorkspaceWorkerLedger(text: string): WorkspaceWorkerAuthoritySnapshot {
  const state = ledgerSchema.parse(JSON.parse(text))
  if (JSON.stringify(state) !== text) throw new Error('Worker ledger is not a canonical document.')
  return publicSnapshot(state)
}

/** Internal observation adapter, never an execution/steering capability. */
export function readWorkspaceWorkerLedger(document: Parameters<Parameters<typeof readWorkerPrivateDirectory>[1]>[0]['document']) {
  const text = document(ledgerName, MAX_LEDGER_BYTES)
  return text === undefined ? undefined : parseWorkspaceWorkerLedger(text)
}

// The publisher can only use the original authority's private directory under
// its lifetime writer fence. A caller's run-state path is not that boundary.
const writerBoundaries = new WeakMap<object, { directory: string; assertHeld(): void }>()
export const workspaceWorkerWriterBoundary = (authority: WorkspaceWorkerAuthority) => writerBoundaries.get(authority)

/** Operator-only control plane. It never runs a model, starts a process, or grants approval to a Lead. */
export function openWorkspaceWorkerAuthority(directory: string, options?: { now?: () => number }) {
  if (!isAbsolute(directory) || resolve(directory) !== directory)
    throw new Error('Workspace worker state requires a private absolute directory.')
  const lease = holdPrivateStateWriter(join(directory, 'workspace-workers.lock'), 'Workspace worker state')
  try {
    const file = openPrivateStateFile(join(directory, ledgerName), {
      parse: (input) => ledgerSchema.parse(input),
      initial: { version: 1, observedThrough: 0, grants: [], reservations: [] } as Ledger,
      maxBytes: MAX_LEDGER_BYTES,
      unavailable: 'Workspace worker state is unavailable.',
    })
    const read = () => { lease.assertHeld(); return file.read() }
    const write = (state: Ledger) => {
      lease.assertHeld()
      if (file.replace(state) !== 'ok') throw new Error('Workspace worker state is full.')
    }
    const clock = () => time.parse(options?.now?.() ?? Date.now())
    const current = () => {
      const state = read()
      const now = clock()
      if (now < state.observedThrough) throw new Error('Workspace worker admission clock moved backward.')
      const expired = new Set(state.grants.filter((grant) => grant.revokedAt !== undefined || now >= grant.expiresAt).map(({ id }) => id))
      if (state.reservations.some((row) => row.phase === 'reserved' && expired.has(row.grantId))) {
        state.reservations = state.reservations.map((row) => row.phase === 'reserved' && expired.has(row.grantId) ? { ...row, phase: 'released' } : row)
        state.observedThrough = now
        write(state)
      }
      return { state, now }
    }
    const seenExpiry = (state: Ledger, now: number) => {
      if (now > state.observedThrough) write({ ...state, observedThrough: now })
    }
    // A lost owner is not proof of cleanup and a delivered admission is never replayable.
    const before = read()
    if (before.reservations.some(({ phase }) => phase === 'admitted'))
      write({ ...before, reservations: before.reservations.map((row) => row.phase === 'admitted' ? { ...row, phase: 'cleanup-unconfirmed' } : row) })

    const authority = {
      approveGrant(input: WorkspaceWorkerApproval): WorkspaceWorkerGrant {
        const { cwd, ...approval } = workspaceWorkerApprovalSchema.parse(input)
        const { state, now } = current()
        if (state.grants.length >= MAX_GRANTS) throw new Error('Workspace worker grant storage is full.')
        const grant = grantSchema.parse({ ...approval, id: randomUUID(), worktree: captureWorkspaceWorkerWorktree(cwd), approvedAt: now })
        write({ ...state, observedThrough: now, grants: [...state.grants, grant] })
        return grant
      },
      revokeGrant(grantId: string): boolean {
        const { state, now } = current()
        const grant = state.grants.find(({ id }) => id === grantId)
        if (!grant) return false
        if (grant.revokedAt !== undefined) return true
        write({ ...state, observedThrough: now,
          grants: state.grants.map((row) => row.id === grant.id ? { ...row, revokedAt: now } : row),
          reservations: state.reservations.map((row) => row.grantId === grant.id && row.phase === 'reserved' ? { ...row, phase: 'released' } : row),
        })
        return true
      },
      setGrantPaused(grantId: string, paused: boolean): boolean {
        const { state, now } = current()
        const grant = state.grants.find(({ id }) => id === grantId)
        if (!grant || grant.revokedAt !== undefined || now >= grant.expiresAt) return false
        const { paused: _paused, ...currentGrant } = grant
        const next = paused ? { ...currentGrant, paused: true as const } : currentGrant
        write({ ...state, observedThrough: now, grants: state.grants.map((row) => row === grant ? next : row) })
        return true
      },
      reserve(input: WorkspaceWorkerRequest): WorkspaceWorkerReserveResult {
        const request = requestSchema.safeParse(input)
        if (!request.success) return { status: 'denied' }
        const { state, now } = current()
        const basis = request.data
        const grant = state.grants.find((row) => row.id === basis.grantId && row.leadSessionId === basis.leadSessionId)
        if (!grant || !grant.roster.includes(basis.agentId)) return { status: 'denied' }
        const prior = state.reservations.find((row) => row.leadSessionId === basis.leadSessionId && (row.taskId === basis.taskId || row.requestId === basis.requestId))
        if (prior) return Object.entries(basis).every(([key, value]) => prior[key as keyof WorkspaceWorkerRequest] === value)
          ? { status: 'existing', reservation: visible(prior) } : { status: 'conflict' }
        if (!openGrant(grant, now)) { seenExpiry(state, now); return { status: 'denied' } }
        if (basis.replacesSessionId) {
          const predecessor = state.reservations.find((row) => row.sessionId === basis.replacesSessionId)
          if (!predecessor || predecessor.grantId !== grant.id || (predecessor.phase !== 'settled' && predecessor.phase !== 'released')) return { status: 'denied' }
          if (state.reservations.some((row) => row.replacesSessionId === predecessor.sessionId)) return { status: 'conflict' }
        }
        if (!workspaceWorkerWorktreeMatches(grant.worktree)) return { status: 'denied' }
        if (state.reservations.length >= MAX_RESERVATIONS) return { status: 'full' }
        const related = state.reservations.filter((row) => row.grantId === grant.id)
        if (related.filter(isActive).length >= grant.maxConcurrent) return { status: 'capacity' }
        if (grant.mode === 'write' && state.reservations.filter(isActive).some((row) => state.grants.some((other) =>
          other.id === row.grantId && other.mode === 'write' && overlappingWorktrees(other.worktree, grant.worktree)))) return { status: 'capacity' }
        const allocated = related.filter((row) => row.phase !== 'released').reduce((sum, row) => sum + row.budgetUsdMicros, 0)
        if (basis.budgetUsdMicros > grant.capUsdMicros - allocated) return { status: 'budget' }
        const reservation: Reservation = { ...basis, sessionId: randomUUID(), runId: randomUUID(), phase: 'reserved', createdAt: now }
        write({ ...state, observedThrough: now, reservations: [...state.reservations, reservation] })
        return { status: 'reserved', reservation: visible(reservation) }
      },
      admitLaunch(input: z.input<typeof exactReservation>): WorkspaceWorkerLaunchResult {
        const target = exactReservation.safeParse(input)
        if (!target.success) return { status: 'denied' }
        const { state, now } = current()
        const row = state.reservations.find((entry) => entry.sessionId === target.data.reservationId && entry.leadSessionId === target.data.leadSessionId)
        const grant = state.grants.find(({ id }) => id === row?.grantId)
        if (!row || !grant || row.phase !== 'reserved' || !openGrant(grant, now) || !workspaceWorkerWorktreeMatches(grant.worktree)) return { status: 'denied' }
        const proof = randomBytes(32).toString('hex')
        const reservation: Reservation = { ...row, phase: 'admitted', proofDigest: digest(proof) }
        write({ ...state, observedThrough: now, reservations: state.reservations.map((entry) => entry === row ? reservation : entry) })
        return { status: 'admitted', grant, reservation: visible(reservation), proof }
      },
      releaseReservation(input: z.input<typeof exactReservation>): boolean {
        const target = exactReservation.safeParse(input)
        if (!target.success) return false
        const { state, now } = current()
        const row = state.reservations.find((entry) => entry.sessionId === target.data.reservationId && entry.leadSessionId === target.data.leadSessionId)
        if (row?.phase === 'released') return true
        if (row?.phase !== 'reserved') return false
        write({ ...state, observedThrough: now, reservations: state.reservations.map((entry) => entry === row ? { ...row, phase: 'released' } : entry) })
        return true
      },
      /** Verification for the same live host only, not a means of recovering a worker after restart. */
      ownsLaunch(input: { reservationId: string; runId: string; proof: string }): boolean {
        const state = read()
        const row = state.reservations.find((entry) => entry.sessionId === input.reservationId && entry.runId === input.runId)
        const grant = state.grants.find(({ id }) => id === row?.grantId)
        return row?.phase === 'admitted' && matchingProof(row, input.proof) && !!grant && workspaceWorkerWorktreeMatches(grant.worktree)
      },
      /** Called only before crossing the run-dispatch boundary, by the holder of this launch proof. */
      releaseUndispatchedLaunch(input: { reservationId: string; runId: string; proof: string }): boolean {
        const state = read()
        const row = state.reservations.find((entry) => entry.sessionId === input.reservationId && entry.runId === input.runId)
        if (row?.phase !== 'admitted' || !matchingProof(row, input.proof)) return false
        const { proofDigest: _removed, ...reservation } = row
        write({ ...state, reservations: state.reservations.map((entry) => entry === row ? { ...reservation, phase: 'released' } : entry) })
        // A repeat cannot authenticate after proof destruction. The request itself
        // still resolves to the same released row and cannot launch again.
        return true
      },
      /** The caller must independently verify process/worker cleanup; the proof identifies that exact launch. */
      recordCleanup(input: z.input<typeof cleanupSchema>): boolean {
        const receipt = cleanupSchema.safeParse(input)
        if (!receipt.success) return false
        const state = read()
        const { reservationId, runId, proof, cleanup, terminal } = receipt.data
        const row = state.reservations.find((entry) => entry.sessionId === reservationId && entry.runId === runId)
        if (!matchingProof(row, proof)) return false
        if (row.phase === 'settled') return cleanup === 'confirmed' && (!terminal || JSON.stringify(row.terminal) === JSON.stringify(terminal))
        const phase = cleanup === 'confirmed' ? 'settled' : 'cleanup-unconfirmed'
        write({ ...state, reservations: state.reservations.map((entry) => entry === row ? { ...row, phase, ...(terminal && { terminal }) } : entry) })
        return true
      },
      snapshot() { return publicSnapshot(read()) },
      close: lease.close,
    }
    writerBoundaries.set(authority, { directory, assertHeld: lease.assertHeld })
    return authority
  } catch (error) {
    lease.close()
    throw error
  }
}
