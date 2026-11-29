import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openWorkspaceWorkerAuthority } from '../services/workspace-worker-authority'

const linuxTest = test.skipIf(process.platform !== 'linux')
const cleanup: Array<() => void> = []
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose() })

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ob-worker-admission-')))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'worktree')
  const other = join(root, 'other-worktree')
  mkdirSync(cwd)
  mkdirSync(other)
  let tick = 100
  const open = () => {
    const worker = openWorkspaceWorkerAuthority(root, { now: () => tick })
    cleanup.push(() => worker.close())
    return worker
  }
  const grant = { cwd, leadSessionId: 'lead', roster: ['builder'], mode: 'write' as const,
    approvalMode: 'strict' as const, capUsdMicros: 100, maxConcurrent: 2, expiresAt: 1_000 }
  const request = { leadSessionId: 'lead', requestId: 'once', taskId: 'task', agentId: 'builder', budgetUsdMicros: 60 }
  return { root, cwd, other, open, grant, request, setTime: (now: number) => { tick = now } }
}

function reserved(decision: ReturnType<ReturnType<typeof openWorkspaceWorkerAuthority>['reserve']>) {
  if (decision.status !== 'reserved') throw new Error(`Expected reservation: ${decision.status}`)
  return decision.reservation
}

linuxTest('Lead intent never mints a grant; reservations retry exactly without substituting a worker or task', () => {
  const { open, grant, request } = fixture()
  const host = open()
  expect(host.reserve({ ...request, grantId: '9a90ef76-ac26-4bd8-8f3a-d903a47f8a00' })).toEqual({ status: 'denied' })
  const approved = host.approveGrant(grant)
  const offer = { ...request, grantId: approved.id }
  expect(host.reserve({ ...offer, leadSessionId: 'other-lead' })).toEqual({ status: 'denied' })
  expect(host.reserve({ ...offer, agentId: 'unapproved' })).toEqual({ status: 'denied' })
  expect(host.reserve({ ...offer, cwd: '/foreign' } as typeof offer)).toEqual({ status: 'denied' })
  const reservation = reserved(host.reserve(offer))
  expect(host.reserve(offer)).toEqual({ status: 'existing', reservation })
  expect(host.reserve({ ...offer, taskId: 'wrong-task' })).toEqual({ status: 'conflict' })
  expect(host.reserve({ ...offer, requestId: 'another-key' })).toEqual({ status: 'conflict' })
  expect(reservation.sessionId).not.toBe(reservation.runId)
  expect(host.snapshot().reservations).toEqual([reservation])
})

linuxTest('one-use admission inherits caps and exact host-verified cleanup is required to release a worktree writer', () => {
  const { root, open, grant, request } = fixture()
  const host = open()
  const approved = host.approveGrant(grant)
  const competing = host.approveGrant({ ...grant, leadSessionId: 'other-lead' })
  const first = reserved(host.reserve({ ...request, grantId: approved.id }))
  const otherRequest = { ...request, grantId: competing.id, leadSessionId: competing.leadSessionId, requestId: 'competing' }
  expect(host.reserve(otherRequest)).toEqual({ status: 'capacity' })
  expect(host.admitLaunch({ reservationId: first.sessionId, leadSessionId: 'other-lead' })).toEqual({ status: 'denied' })
  const admission = host.admitLaunch({ reservationId: first.sessionId, leadSessionId: 'lead' })
  if (admission.status !== 'admitted') throw new Error('Expected launch admission')
  expect(admission.grant).toEqual(approved)
  expect(admission.reservation).toMatchObject({ sessionId: first.sessionId, runId: first.runId, phase: 'admitted', budgetUsdMicros: 60 })
  expect(host.admitLaunch({ reservationId: first.sessionId, leadSessionId: 'lead' })).toEqual({ status: 'denied' })
  const file = readFileSync(join(root, 'workspace-workers.json'), 'utf8')
  expect(file).not.toContain(admission.proof)
  expect(JSON.stringify(host.snapshot())).not.toContain('proofDigest')
  const receipt = { reservationId: first.sessionId, runId: first.runId, proof: admission.proof, cleanup: 'confirmed' as const }
  expect(host.recordCleanup({ ...receipt, proof: 'e'.repeat(64) })).toBe(false)
  expect(host.recordCleanup({ ...receipt, runId: crypto.randomUUID() })).toBe(false)
  expect(host.recordCleanup({ ...receipt, cleanup: 'unconfirmed' })).toBe(true)
  expect(host.reserve(otherRequest)).toEqual({ status: 'capacity' })
  expect(host.recordCleanup(receipt)).toBe(true)
  expect(host.reserve({ ...request, grantId: approved.id, requestId: 'next', taskId: 'next' })).toEqual({ status: 'budget' })
  expect(host.reserve(otherRequest).status).toBe('reserved')
})

linuxTest('read-only parallelism and separate reviewed worktrees stay bounded by grant budgets and capacity', () => {
  const { open, grant, request, other } = fixture()
  const host = open()
  const approved = host.approveGrant({ ...grant, mode: 'read-only' })
  const capped = { ...request, grantId: approved.id, budgetUsdMicros: 20 }
  const first = reserved(host.reserve(capped))
  reserved(host.reserve({ ...capped, requestId: 'two', taskId: 'two' }))
  expect(host.reserve({ ...capped, requestId: 'three', taskId: 'three' })).toEqual({ status: 'capacity' })
  const writer = host.approveGrant(grant)
  reserved(host.reserve({ ...request, grantId: writer.id, requestId: 'writer', taskId: 'writer' }))
  const nestedCwd = join(grant.cwd, 'nested')
  mkdirSync(nestedCwd)
  const nested = host.approveGrant({ ...grant, cwd: nestedCwd })
  expect(host.reserve({ ...request, grantId: nested.id, requestId: 'nested', taskId: 'nested' })).toEqual({ status: 'capacity' })
  const separate = host.approveGrant({ ...grant, cwd: other })
  reserved(host.reserve({ ...request, grantId: separate.id, requestId: 'separate', taskId: 'separate' }))
  expect(host.releaseReservation({ reservationId: first.sessionId, leadSessionId: 'lead' })).toBe(true)
  expect(host.reserve(capped)).toMatchObject({ status: 'existing', reservation: { phase: 'released' } })
  expect(host.reserve({ ...capped, requestId: 'three', taskId: 'three' }).status).toBe('reserved')
})

linuxTest('revoke, expiry, and a replaced worktree fence launch before its durable admission', () => {
  const { cwd, open, grant, request, setTime } = fixture()
  const host = open()
  const expires = host.approveGrant(grant)
  const before = reserved(host.reserve({ ...request, grantId: expires.id }))
  setTime(1_000)
  expect(host.admitLaunch({ reservationId: before.sessionId, leadSessionId: 'lead' })).toEqual({ status: 'denied' })
  expect(host.reserve({ ...request, grantId: expires.id, requestId: 'new-future', taskId: 'new-future' })).toEqual({ status: 'denied' })
  const revoked = host.approveGrant({ ...grant, mode: 'read-only', expiresAt: 2_000 })
  const denied = reserved(host.reserve({ ...request, requestId: 'revoked', taskId: 'revoked', grantId: revoked.id }))
  expect(host.revokeGrant(revoked.id)).toBe(true)
  expect(host.admitLaunch({ reservationId: denied.sessionId, leadSessionId: 'lead' })).toEqual({ status: 'denied' })
  const approved = host.approveGrant({ ...grant, mode: 'read-only', expiresAt: 2_000 })
  const reservedBeforeSwap = reserved(host.reserve({ ...request, requestId: 'swapped', taskId: 'swapped', grantId: approved.id }))
  renameSync(cwd, `${cwd}-retired`)
  mkdirSync(cwd)
  expect(host.admitLaunch({ reservationId: reservedBeforeSwap.sessionId, leadSessionId: 'lead' })).toEqual({ status: 'denied' })
  setTime(900)
  expect(() => host.admitLaunch({ reservationId: before.sessionId, leadSessionId: 'lead' })).toThrow('clock moved backward')
})

linuxTest('a second host cannot race the file; restart never reissues an admitted worker or frees uncertain custody', () => {
  const { root, open, grant, request } = fixture()
  const host = open()
  expect(() => open()).toThrow('Workspace worker state already has an owner')
  const source = new URL('../services/workspace-worker-authority.ts', import.meta.url).pathname
  const contender = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', '-e', `
    import { openWorkspaceWorkerAuthority } from ${JSON.stringify(source)}
    try { openWorkspaceWorkerAuthority(process.argv[1]).close() }
    catch (error) {
      if (!String(error).includes('Workspace worker state already has an owner')) throw error
      console.log('writer-fenced')
    }
  `, '--', root], { timeout: 5_000 })
  expect(contender.exitCode).toBe(0)
  expect(contender.stdout.toString().trim()).toBe('writer-fenced')
  const approved = host.approveGrant(grant)
  const first = reserved(host.reserve({ ...request, grantId: approved.id }))
  expect(host.admitLaunch({ reservationId: first.sessionId, leadSessionId: 'lead' }).status).toBe('admitted')
  host.close()
  const restarted = open()
  expect(restarted.snapshot().reservations[0]).toMatchObject({ sessionId: first.sessionId, phase: 'cleanup-unconfirmed' })
  expect(restarted.reserve({ ...request, grantId: approved.id })).toMatchObject({ status: 'existing', reservation: { sessionId: first.sessionId } })
  expect(restarted.admitLaunch({ reservationId: first.sessionId, leadSessionId: 'lead' })).toEqual({ status: 'denied' })
  const replacement = restarted.approveGrant(grant)
  expect(restarted.reserve({ ...request, grantId: replacement.id, requestId: 'replacement', taskId: 'replacement' })).toEqual({ status: 'capacity' })
})
