import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod/v4'

import { captureWorkspaceWorkerWorktree, exactWorkspaceWorkerWorktree, readWorkspaceWorkerLedger, workspaceWorkerWorktreeMatches } from './workspace-worker-authority'
import { safeWorkspaceWorkerReservation } from './workspace-worker-observation'
import { readWorkerPrivateDirectory } from './workspace-worker-private-read'
import { contains, openWorktreeGit, sourceBasisSchema, worktreeBindingSchema } from './worktree-allocation-git'

import type { WorkspaceWorkerReadScope } from './workspace-worker-observation'
import type { WorkspaceWorkerGrant, WorkspaceWorkerReservation, WorkspaceWorkerWorktree } from './workspace-worker-authority'
import type { SourceApproval } from './worktree-allocation-git'
import type { openWorktreeAllocationAuthority } from './worktree-allocation-authority'

type AllocationAuthority = ReturnType<typeof openWorktreeAllocationAuthority>
const intent = z.strictObject({ id: z.uuid(), source: sourceBasisSchema })
const binding = intent.extend({ binding: worktreeBindingSchema, grantId: z.uuid() })
// Version 1 only. This reader never reconciles, creates or updates allocation
// state. An unconfirmed v1 row needs independently captured approval attribution.
const allocation = z.discriminatedUnion('phase', [
  intent.extend({ phase: z.literal('allocating') }), binding.extend({ phase: z.literal('allocated') }),
  binding.extend({ phase: z.enum(['removing', 'removed']), receiptId: z.string().regex(/^[a-f0-9]{64}$/) }),
])
const documents = z.strictObject({ version: z.literal(1), allocations: z.array(allocation).max(32)
  .refine((rows) => rows.length === new Set(rows.map(({ id }) => id)).size) })
export type WorkspaceWorkerAllocationIntent = Readonly<{ allocationId: string; source: SourceApproval; worktree: WorkspaceWorkerWorktree; leadSessionId: string }>
type AllocationReadScope = WorkspaceWorkerReadScope & { localIntents?: readonly WorkspaceWorkerAllocationIntent[] }
type SelectedAllocation = {
  row: z.infer<typeof allocation>
  summary: Pick<ReturnType<AllocationAuthority['list']>[number], 'id' | 'cwd' | 'source' | 'phase'>
  jobs: WorkspaceWorkerReservation[]
  grant: WorkspaceWorkerGrant | undefined
}

export function readWorkspaceWorkerAllocations(directory: string, scope: AllocationReadScope): ReturnType<AllocationAuthority['list']> | undefined {
  try { return readAllocations(directory, scope, ({ summary, grant, jobs }) => {
    const job = jobs.find(({ phase }) => phase !== 'released' && phase !== 'settled') ?? jobs.at(-1)
    return grant ? { ...summary, grant, worker: job && { ...safeWorkspaceWorkerReservation(job), live: false, stopping: false } }
      : { ...summary, grant: undefined, worker: undefined }
  }) } catch { return undefined }
}

/** Exact old allocation receipt, recomputed without a writer for explicit inspection. */
export function readWorkspaceWorkerAllocationReceipt(directory: string, scope: AllocationReadScope, allocationId: string, gitExecutable: string): ReturnType<AllocationAuthority['receipt']> {
  const retained = (reason: string) => ({ status: 'retained' as const, reason })
  try {
    const selected = readAllocations(directory, scope, ({ row, summary, jobs }) => {
      if (row.id !== allocationId) return undefined
      if (row.phase !== 'allocated') return retained(row.phase === 'allocating' ? 'allocation-unconfirmed' : row.phase === 'removed' ? 'removed' : 'removal-unconfirmed')
      if (jobs.some(({ phase }) => phase !== 'settled' && phase !== 'released')) return retained('worker-unsettled')
      const { cwd, source } = summary
      const git = openWorktreeGit(gitExecutable)
      const evidence = {
        allocationId, cwd, grantId: row.grantId, source, head: { kind: 'detached' as const, commit: source.commit }, reviewCredit: 'none' as const,
        jobs: jobs.filter(({ phase }) => phase === 'settled').map(({ sessionId, runId, terminal }) => ({ sessionId, runId, outcome: terminal?.outcome ?? 'unknown' as const })),
        changes: git.changes(row.source, row.binding),
      }
      const receiptId = createHash('sha256').update(JSON.stringify({ version: 1, binding: row.binding, evidence })).digest('hex')
      return { status: 'observed' as const, receipt: { ...evidence, receiptId } }
    })
    return selected.find((item) => item !== undefined) ?? retained('unavailable')
  } catch { return retained('basis-unconfirmed') }
}

function readAllocations<T>(directory: string, scope: AllocationReadScope, visit: (input: SelectedAllocation) => T): T[] {
  const worktree = captureWorkspaceWorkerWorktree(scope.cwd)
  if ((scope.worktree && !exactWorkspaceWorkerWorktree(scope.worktree, worktree)) || contains(worktree.cwd, directory) || contains(directory, worktree.cwd))
    throw new Error('Worktree allocation scope changed.')
  return readWorkerPrivateDirectory(directory, ({ document }) => {
    const text = document('worktree-allocations.json', 1024 * 1024)
    if (text === undefined) return []
    const allocations = documents.parse(JSON.parse(text))
    if (JSON.stringify(allocations) !== text) throw new Error('Invalid allocation document.')
    const ledger = readWorkspaceWorkerLedger(document)
    const result = selectRows(directory, worktree, scope, allocations, ledger).map(visit)
    if (!workspaceWorkerWorktreeMatches(worktree)) throw new Error('Worktree allocation scope changed.')
    return result
  }) ?? []
}

function selectRows(directory: string, worktree: WorkspaceWorkerWorktree, scope: AllocationReadScope,
  state: z.infer<typeof documents>, ledger: ReturnType<typeof readWorkspaceWorkerLedger>): SelectedAllocation[] {
  const grants = new Map(ledger?.grants.filter((grant) => grant.leadSessionId === scope.leadSessionId).map((grant) => [grant.id, grant]))
  const intents = new Map(scope.localIntents?.slice(-32).map((intent) => [intent.allocationId, intent]))
  return state.allocations.flatMap((row): SelectedAllocation[] => {
    if (row.source.approval.cwd !== worktree.cwd || row.source.root.path !== worktree.cwd ||
        row.source.root.dev !== worktree.dev || row.source.root.ino !== worktree.ino) return []
    const slot = join(directory, `allocation-${row.id}`)
    const cwd = join(slot, 'checkout')
    const summary = { id: row.id, cwd, source: row.source.approval, phase: row.phase }
    if (row.phase === 'allocating') {
      const known = intents.get(row.id)
      if (!known || known.leadSessionId !== scope.leadSessionId || !exactWorkspaceWorkerWorktree(known.worktree, worktree) ||
          known.source.cwd !== summary.source.cwd || known.source.ref !== summary.source.ref || known.source.commit !== summary.source.commit) return []
      return [{ row, summary, jobs: [], grant: undefined }]
    }
    const grant = grants.get(row.grantId)
    if (!grant || row.binding.slot.path !== slot || row.binding.root.path !== cwd || grant.worktree.cwd !== cwd ||
        grant.worktree.dev !== row.binding.root.dev || grant.worktree.ino !== row.binding.root.ino) return []
    const jobs = ledger?.reservations.filter(({ grantId }) => grantId === row.grantId) ?? []
    // Metadata for a replaced checkout has no grant controls; explicit receipt
    // views do their own Git/custody checks before returning evidence.
    return [{ row, summary, jobs, grant: row.phase === 'allocated' && workspaceWorkerWorktreeMatches(grant.worktree) ? grant : undefined }]
  })
}
