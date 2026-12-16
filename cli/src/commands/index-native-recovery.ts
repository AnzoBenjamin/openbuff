import { randomUUID } from 'node:crypto'
import { LOCK_RECEIPT_TTL_MS } from '@codebuff/indexer/index-store'
import type { RepositoryIntelligenceV2Client } from '@codebuff/indexer/repository-service-client'
import type { SourceIndexController } from '@codebuff/indexer/source-index'

type RecoveryClient = Pick<
  RepositoryIntelligenceV2Client,
  'handle' | 'getStatus' | 'recover'
>

// Native recover can quarantine generations. Retain one short-lived, single-use
// confirmation per client, scoped to the diagnosed view and the active chat.
const receipts = new WeakMap<
  RecoveryClient,
  {
    receipt: string
    expires: number
    basis: string
    source: SourceIndexController
  }
>()

export async function recoverNativeIndex(
  source: SourceIndexController,
  client: RecoveryClient,
  session: string,
  receipt: string | undefined,
  formatStatus: () => Promise<string>,
): Promise<string> {
  const status = await client.getStatus()
  const basis = JSON.stringify([
    source.root,
    session,
    client.handle,
    status.generation,
    status.sourceDigest,
    status.retrievalDigest,
    status.cursor,
    status.overlayRevision,
    status.pendingOverlayPaths,
    status.unresolvedGaps,
  ])
  if (!receipt) {
    const token = randomUUID()
    receipts.set(client, {
      receipt: token,
      basis,
      source,
      expires: Date.now() + LOCK_RECEIPT_TTL_MS,
    })
    return [
      'Index recovery diagnosis (read-only) · rust-sqlite',
      `Worktree: ${source.root}`,
      `Generation: ${status.generation ?? 'unknown'} (${status.totalIndexed ?? 0} indexed files)`,
      `Pending changes: ${status.pending ? 'yes' : 'no'}`,
      'Native recovery validates stored generations, quarantines corrupt ones and reconciles the worktree.',
      `Recovery receipt: ${token}`,
      `To apply: /index recover --apply ${token}`,
    ].join('\n')
  }
  const prior = receipts.get(client)
  if (
    !prior ||
    prior.receipt !== receipt ||
    prior.source !== source ||
    prior.basis !== basis ||
    prior.expires <= Date.now()
  ) {
    return 'Index recovery refused: receipt expired or does not match this chat and generation. Run /index recover again.'
  }
  receipts.delete(client)
  const result = await client.recover()
  if (result.state !== 'completed')
    return 'Native index recovery did not complete. Check /index status.'
  const reconciled = await source.reconcile(true)
  const summary = reconciled
    ? 'Native index recovery completed.'
    : 'Native index recovered, but reconciliation failed or is pending.'
  return `${summary}\n${await formatStatus()}`
}
