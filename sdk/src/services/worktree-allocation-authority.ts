import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

import { z } from 'zod/v4'

import { RepositoryAuthorityClient, RepositoryAuthorityRefusal, type RepositoryLandingChange, type RepositoryLaneValidation } from './repository-authority-client'
import { holdPrivateStateWriter, openPrivateStateFile } from './private-state-file'
import { openWorkspaceWorkerAuthority, workspaceWorkerApprovalSchema } from './workspace-worker-authority'
import { RepositoryChildCustody } from './repository-child-custody'
import { validateWorktreeLane, type WorktreeValidationContract } from './worktree-lane-validation'
import { createWorktreeBoundWorkerHost } from './workspace-worker-host'
import {
  contains, manualWorktree, openWorktreeGit, sourceApprovalSchema, sourceBasisSchema, worktreeBindingSchema,
} from './worktree-allocation-git'

import type { run } from '../run'
import type { WorkspaceWorkerHost, WorkspaceWorkerHostOptions } from './workspace-worker-host'
import type { SourceBasis } from './worktree-allocation-git'

const MAX_ALLOCATIONS = 32
const workerApprovalSchema = workspaceWorkerApprovalSchema.omit({ cwd: true, mode: true, approvalMode: true, maxConcurrent: true })
const allocateSchema = z.strictObject({
  approval: z.literal('operator-approved'),
  source: sourceApprovalSchema,
  worker: workerApprovalSchema,
})
const previewSchema = z.strictObject({ source: sourceApprovalSchema.omit({ commit: true }), worker: workerApprovalSchema })
const selectionSchema = z.strictObject({ allocationId: z.uuid(), receiptId: z.string().regex(/^[a-f0-9]{64}$/) })
const decisionSchema = z.strictObject({
  decision: z.enum(['keep-separate', 'review-manual-integration']),
  receipts: z.array(selectionSchema).min(2).max(8).refine((items) => new Set(items.map(({ allocationId }) => allocationId)).size === items.length),
})
const intentSchema = z.strictObject({ id: z.uuid(), source: sourceBasisSchema })
const ownedSchema = intentSchema.extend({ binding: worktreeBindingSchema, grantId: z.uuid() })
const allocationSchema = z.discriminatedUnion('phase', [
  intentSchema.extend({ phase: z.literal('allocating') }),
  ownedSchema.extend({ phase: z.literal('allocated') }),
  ownedSchema.extend({ phase: z.enum(['removing', 'removed']), receiptId: selectionSchema.shape.receiptId }),
])
const stateSchema = z.strictObject({
  version: z.literal(1),
  allocations: z.array(allocationSchema).max(MAX_ALLOCATIONS).refine((rows) => new Set(rows.map(({ id }) => id)).size === rows.length),
})
type Allocation = z.infer<typeof allocationSchema>
type OwnedAllocation = z.infer<typeof ownedSchema>
type WorkerOptions = Omit<WorkspaceWorkerHostOptions, 'authority' | 'cwd' | 'stateDirectory' | 'reviewEdit'> &
  Required<Pick<WorkspaceWorkerHostOptions, 'reviewEdit'>>

const retained = (reason: string) => ({ status: 'retained' as const, reason })
const refused = (reason: string) => ({ status: 'refused' as const, reason, alternative: manualWorktree })
type WorktreeConflict = { allocationId: string; path: string; otherAllocationId?: string; otherPath: string }
const blocked = (reason: string, conflict?: WorktreeConflict) => ({ status: 'blocked' as const, reason, reviewCredit: 'none' as const, ...(conflict && { conflict }) })
const view = ({ id, source, binding, grantId }: OwnedAllocation) => ({
  id, cwd: binding.root.path, grantId, source: source.approval, head: { kind: 'detached' as const, commit: source.approval.commit },
})

/** Internal operator control plane. No caller from model/relay dispatch, and no merge or job replay. */
export function openWorktreeAllocationAuthority(directory: string, options: {
  gitExecutable: string; runWorker?: typeof run
  daemonSocket?: string; validationContract?: WorktreeValidationContract
}) {
  if (process.platform !== 'linux') throw new Error(`Worktree allocation authority is Linux-only. ${manualWorktree}`)
  const git = openWorktreeGit(options.gitExecutable)
  const runWorker = options.runWorker
  const lease = holdPrivateStateWriter(join(directory, 'worktree-allocations.lock'), 'Worktree allocation state')
  try {
    const file = openPrivateStateFile(join(directory, 'worktree-allocations.json'), {
      parse: (input) => stateSchema.parse(input), initial: { version: 1, allocations: [] },
      maxBytes: 1024 * 1024, unavailable: `Worktree allocation state is unavailable. ${manualWorktree}`,
    })
    const workers = openWorkspaceWorkerAuthority(directory)
    const hosts = new Map<string, WorkspaceWorkerHost>()
    let closed = false
    let closing: Promise<void> | undefined
    const read = () => {
      if (closed) throw new Error('Worktree allocation authority is closed.')
      lease.assertHeld()
      return file.read()
    }
    const save = (row: Allocation) => {
      const { allocations } = read()
      const next = [...allocations.filter(({ id }) => id !== row.id), row]
      if (file.replace({ version: 1, allocations: next }) !== 'ok') throw new Error('Worktree allocation state is full.')
    }
    const find = (id: string) => read().allocations.find((row) => id === row.id)
    const slotFor = (id: string) => join(directory, `allocation-${id}`)
    const owned = (row: OwnedAllocation) => {
      try {
        lease.assertHeld()
        return !closed && row.binding.slot.path === slotFor(row.id) && row.binding.root.path === join(slotFor(row.id), 'checkout') &&
          git.owns(row.source, row.binding)
      } catch { return false }
    }
    const workerState = (row: OwnedAllocation, { grants, reservations } = workers.snapshot()) => {
      const grant = grants.find(({ id, worktree }) => id === row.grantId && worktree.cwd === row.binding.root.path &&
        worktree.dev === row.binding.root.dev && worktree.ino === row.binding.root.ino)
      const jobs = reservations.filter(({ grantId }) => grantId === row.grantId)
      return { grant, jobs, unsettled: jobs.some(({ phase }) => phase !== 'settled' && phase !== 'released') }
    }
    const receiptFor = (row: Allocation | undefined) => {
      if (!row) return retained('unavailable')
      if (row.phase === 'allocating') return retained('allocation-unconfirmed')
      if (row.phase === 'removing' || row.phase === 'removed') return retained(row.phase === 'removing' ? 'removal-unconfirmed' : 'removed')
      if (!owned(row)) return retained('basis-unconfirmed')
      try {
        const { grant, jobs, unsettled } = workerState(row)
        if (!grant) return retained('basis-unconfirmed')
        if (unsettled) return retained('worker-unsettled')
        const { id, ...workspace } = view(row)
        const evidence = {
          allocationId: id, ...workspace, reviewCredit: 'none' as const,
          jobs: jobs.filter(({ phase }) => phase === 'settled').map(({ sessionId, runId, terminal }) => ({ sessionId, runId, outcome: terminal?.outcome ?? 'unknown' as const })),
          changes: git.changes(row.source, row.binding),
        }
        const receiptId = createHash('sha256').update(JSON.stringify({ version: 1, binding: row.binding, evidence })).digest('hex')
        return { status: 'observed' as const, receipt: { ...evidence, receiptId } }
      } catch { return retained('basis-unconfirmed') }
    }

    const admissionRefusal = (cwd: string, expiresAt: number) => {
      if (expiresAt <= Date.now() || contains(directory, cwd) || contains(cwd, directory)) return refused('invalid-scope')
      if (read().allocations.length >= MAX_ALLOCATIONS) return refused('capacity')
      return undefined
    }
    /** Each approval creates one detached checkout and a separate, strict writer grant. */
    const allocate = (input: unknown, previewed?: SourceBasis) => {
      const parsed = allocateSchema.safeParse(input)
      if (!parsed.success) return refused('invalid-approval')
      const { source: approval, worker } = parsed.data
      const refusal = admissionRefusal(approval.cwd, worker.expiresAt)
      if (refusal) return refusal
      let source
      try { source = git.select(approval) } catch { return refused('source-unconfirmed') }
      if (previewed && JSON.stringify(previewed) !== JSON.stringify(source)) return refused('source-unconfirmed')
      const id = randomUUID()
      const slot = slotFor(id)
      const cwd = join(slot, 'checkout')
      try { save({ id, source, phase: 'allocating' }) } catch { return refused('state-unavailable') }
      try {
        mkdirSync(slot, { mode: 0o700 })
        const binding = git.add(source, slot, cwd)
        if (git.changes(source, binding).length) throw new Error('Checkout bytes do not match the approved base.')
        git.verifyRef(source)
        const grant = workers.approveGrant({ ...worker, cwd, mode: 'write', approvalMode: 'strict', maxConcurrent: 1 })
        const row = { id, source, binding, grantId: grant.id, phase: 'allocated' as const }
        save(row)
        return { status: 'allocated' as const, allocation: view(row) }
      } catch {
        // Git or the ledger may have partially applied. Do not guess, retry,
        // prune, or delete a path that could now contain user data.
        return { status: 'unconfirmed' as const, allocationId: id, cwd, alternative: manualWorktree }
      }
    }
    const decide = (input: z.input<typeof decisionSchema>, landing?: RepositoryLandingChange[]) => {
      const parsed = decisionSchema.safeParse(input)
      if (!parsed.success) return blocked('invalid-selection')
      const { decision, receipts } = parsed.data
      const selected = []
      for (const { allocationId, receiptId } of receipts) {
        const row = find(allocationId)
        const current = receiptFor(row)
        if (row?.phase !== 'allocated' || current.status !== 'observed' || current.receipt.receiptId !== receiptId)
          return blocked('stale-receipt')
        selected.push({ row, receipt: current.receipt })
      }
      const evidence = { receipts, reviewCredit: 'none' as const }
      if (decision === 'keep-separate') return { status: 'kept-separate' as const, ...evidence }
      const basis = selected[0]!.row.source
      if (selected.some(({ row }) => JSON.stringify(row.source) !== JSON.stringify(basis))) return blocked('different-base')
      try { git.verifyRef(basis) } catch { return blocked('source-moved') }
      if (selected.some(({ receipt }) => !receipt.jobs.length || receipt.jobs.some(({ outcome }) => outcome !== 'completed')))
        return blocked('incomplete-worker')
      if (selected.every(({ receipt }) => !receipt.changes.length)) return blocked('nothing-to-review')
      const prior = new Map<string, string>()
      for (const { receipt: { allocationId, changes } } of selected) {
        for (const { path } of changes) {
          for (const [otherPath, otherAllocationId] of prior) {
            if (otherAllocationId !== allocationId && (contains(path, otherPath) || contains(otherPath, path)))
              return blocked('overlap', { allocationId, path, otherAllocationId, otherPath })
          }
          prior.set(path, allocationId)
        }
      }
      try {
        const path = git.integrationConflict(basis, selected.flatMap(({ receipt }) => receipt.changes))
        if (path) return blocked('source-worktree-conflict', {
          allocationId: prior.get(path)!, path, otherPath: path,
        })
        const merge = git.previewMerge(basis, selected.map(({ row, receipt }) => ({ binding: row.binding, changes: receipt.changes })), landing)
        if (selected.some(({ row, receipt }) => {
          const current = receiptFor(row)
          return current.status !== 'observed' || current.receipt.receiptId !== receipt.receiptId
        })) return blocked('stale-receipt')
        return { status: 'manual-review-required' as const, ...evidence, merge }
      } catch { return blocked('source-checkout-unconfirmed') }
    }
    return {
      allocate: (input: unknown) => allocate(input),
      /** Read-only Git preview; recheck the captured root, metadata and ref on one explicit approval. */
      preview(input: unknown) {
        const parsed = previewSchema.safeParse(input)
        if (!parsed.success) return refused('invalid-preview')
        const { source: selection, worker } = parsed.data
        const refusal = admissionRefusal(selection.cwd, worker.expiresAt)
        if (refusal) return refusal
        let source: SourceBasis
        try { source = git.select(selection) } catch { return refused('source-unconfirmed') }
        let consumed = false
        return {
          status: 'previewed' as const, source: { ...source.approval },
          approve() {
            if (consumed) return refused('preview-consumed')
            consumed = true
            return allocate({ approval: 'operator-approved', source: source.approval, worker }, source)
          },
        }
      },
      /** Retain partial/removed entries. Only the original Lead gets a job or launch grant. */
      list(cwd: string, leadSessionId: string) {
        const state = workers.snapshot()
        return read().allocations.filter(({ source }) => source.approval.cwd === cwd).map((row) => {
          const summary = { id: row.id, cwd: join(slotFor(row.id), 'checkout'), source: row.source.approval, phase: row.phase }
          if (row.phase !== 'allocated') return { ...summary, grant: undefined, worker: undefined }
          const { grant, jobs } = workerState(row, state)
          if (grant?.leadSessionId !== leadSessionId) return { ...summary, grant: undefined, worker: undefined }
          const job = jobs.find(({ phase }) => phase !== 'released' && phase !== 'settled') ?? jobs.at(-1)
          const worker = job && (hosts.get(row.id)?.inspect(leadSessionId, job.sessionId) ?? { ...job, live: false, stopping: false })
          return { ...summary, grant, worker }
        })
      },
      openWorker(id: string, workerOptions: WorkerOptions) {
        const refused = { status: 'refused' as const }
        const row = find(id)
        if (row?.phase !== 'allocated' || hosts.has(id) || typeof workerOptions.reviewEdit !== 'function' || !owned(row)) return refused
        const { grant, unsettled } = workerState(row)
        if (!grant || unsettled || grant.revokedAt !== undefined || grant.paused || grant.expiresAt <= Date.now()) return refused
        const custody = options.daemonSocket ? new RepositoryChildCustody(
          row.source.approval.cwd, options.daemonSocket, grant.leadSessionId,
        ) : undefined
        const host = createWorktreeBoundWorkerHost({ ...workerOptions, authority: workers, cwd: row.binding.root.path, stateDirectory: row.binding.slot.path },
          { grantId: row.grantId, ownsWorktree: () => owned(row),
            ...(custody && { admit: (job, cancel) => custody.begin({
              childId: `lane:${row.id}:${job.sessionId}`, kind: 'lane',
              runId: job.runId, parentId: row.id,
            }, cancel) }),
          }, runWorker)
        hosts.set(id, host)
        return { status: 'opened' as const, host }
      },
      receipt(id: string) { return receiptFor(find(id)) },
      decide: (input: z.input<typeof decisionSchema>) => decide(input),
      async land(input: { receipts: z.input<typeof decisionSchema>['receipts']; expectedTree: string; socketPath: string; leadSessionId: string }) {
        const { expectedTree, socketPath, leadSessionId } = input
        const receipts = input.receipts.map(receipt => ({ ...receipt }))
        if (!isAbsolute(socketPath) || !leadSessionId ||
            (options.daemonSocket && options.daemonSocket !== socketPath)) return blocked('authority-unavailable')
        const changes: RepositoryLandingChange[] = []
        const preview = decide({ decision: 'review-manual-integration', receipts }, changes)
        if (preview.status === 'blocked') return preview
        if (preview.status !== 'manual-review-required' || preview.merge.tree !== expectedTree)
          return blocked('stale-preview')
        const contentHexLength = changes.reduce((total, change) => total + (change.contentHex?.length ?? 0), 0)
        if (changes.length > 256 || contentHexLength > 8 * 1024 * 1024 ||
            Buffer.byteLength(JSON.stringify(changes)) > 8 * 1024 * 1024 + 60 * 1024)
          return blocked('landing-too-large')
        const first = find(receipts[0]!.allocationId)
        if (first?.phase !== 'allocated') return blocked('stale-receipt')
        const { cwd, ref: baseRef, commit: baseCommit } = first.source.approval
        if (receipts.some(({ allocationId }) => {
          const row = find(allocationId)
          return row?.phase !== 'allocated' || workerState(row).grant?.leadSessionId !== leadSessionId
        })) return blocked('selection-owner-changed')
        const landingId = createHash('sha256').update(JSON.stringify({
          baseRef, baseCommit, expectedTree,
          receipts: [...receipts].sort((a, b) => a.allocationId.localeCompare(b.allocationId)),
        })).digest('hex')
        const validationContract = options.validationContract
        if (!validationContract) return blocked('lane-validation-required')
        const scope = `.openbuff/landings/${landingId}`
        let connected: Awaited<ReturnType<typeof RepositoryAuthorityClient.connect>> | undefined
        try {
          connected = await RepositoryAuthorityClient.connect({ socketPath, timeoutMs: 30_000 })
          const { client, record } = connected
          if (record.root !== cwd || record.backend !== 'native') return blocked('authority-unavailable')
          const validations: RepositoryLaneValidation[] = []
          for (const selected of receipts) {
            const lane = find(selected.allocationId)
            const observed = receiptFor(lane)
            if (lane?.phase !== 'allocated' || observed.status !== 'observed' ||
                observed.receipt.receiptId !== selected.receiptId) return blocked('stale-receipt')
            const checkout = lane.binding.root
            const validationScope = `.openbuff/lane-validations/${lane.id}`
            const validationAttempt = randomUUID()
            const { ticket } = await client.register({
              sessionId: leadSessionId, runId: observed.receipt.jobs.at(-1)!.runId, turnId: landingId,
              taskId: lane.id, actionId: 'validate-worktree-lane', attemptId: validationAttempt,
            })
            const { generation } = await client.leaseAcquire(record.epoch, ticket, validationScope, 120_000)
            try {
              const { contractDigest, ...outcome } = await validateWorktreeLane(checkout.path, validationContract)
              const refreshed = receiptFor(find(lane.id))
              if (refreshed.status !== 'observed' || refreshed.receipt.receiptId !== selected.receiptId)
                return blocked('lane-validation-stale')
              const result = await client.recordLaneValidation({
                epoch: record.epoch, ticket, generation, laneId: lane.id, receiptId: selected.receiptId,
                baseCommit, contractDigest, checkout: checkout.path,
                checkoutIdentity: `${checkout.dev}:${checkout.ino}`, outcome,
              })
              if (!outcome.passed) return blocked('lane-validation-failed')
              validations.push({ laneId: lane.id, receiptId: selected.receiptId, validationId: result.validationId })
            } finally {
              await client.leaseRelease(record.epoch, ticket, validationScope, generation).catch(() => {})
            }
          }
          const { ticket } = await client.register({
            sessionId: leadSessionId, runId: landingId, turnId: landingId, taskId: landingId,
            actionId: 'land-worktrees', attemptId: landingId,
          })
          const { generation } = await client.leaseAcquire(record.epoch, ticket, scope, 60_000)
          try {
            const refreshed = decide({ decision: 'review-manual-integration', receipts })
            if (refreshed.status !== 'manual-review-required' || refreshed.merge.tree !== expectedTree)
              return blocked('stale-preview')
            const result = await client.land({
              epoch: record.epoch, ticket, generation, landingId, baseRef, baseCommit, tree: expectedTree, changes, validations,
            })
            return { ...result, validations, status: 'landed' as const }
          } finally {
            // Publication can be confirmed independently of lease release.
            await client.leaseRelease(record.epoch, ticket, scope, generation).catch(() => {})
          }
        } catch (error) {
          return error instanceof RepositoryAuthorityRefusal && error.code !== 'store-error'
            ? blocked(error.code)
            : { status: 'unconfirmed' as const, ref: `refs/openbuff/landings/${landingId}` }
        } finally {
          connected?.client.close()
        }
      },
      cleanup(input: z.input<typeof selectionSchema>) {
        const parsed = selectionSchema.safeParse(input)
        if (!parsed.success) return retained('invalid-selection')
        const { allocationId, receiptId } = parsed.data
        const row = find(allocationId)
        const removed = { status: 'removed' as const, allocationId, receiptId }
        if (row?.phase === 'removed' && row.receiptId === receiptId) return removed
        const current = receiptFor(row)
        if (row?.phase !== 'allocated' || current.status !== 'observed') return current.status === 'retained' ? current : retained('unavailable')
        if (current.receipt.receiptId !== receiptId) return retained('stale-receipt')
        if (current.receipt.changes.length) return retained('dirty')
        try {
          if (!workers.revokeGrant(row.grantId)) return retained('basis-unconfirmed')
          save({ ...row, phase: 'removing', receiptId })
          git.removeClean(row.source, row.binding)
          save({ ...row, phase: 'removed', receiptId })
          return removed
        } catch { return retained('removal-unconfirmed') }
      },
      close() {
        if (closing) return closing
        closed = true
        closing = Promise.allSettled([...hosts.values()].map((host) => host.close())).then(() => {
          try { workers.close() } finally { lease.close() }
        })
        return closing
      },
    }
  } catch (error) {
    lease.close()
    throw error
  }
}
