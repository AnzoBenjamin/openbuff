import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { readBackgroundSettlementProofs } from '@codebuff/agent-runtime/util/background-settlement'
import type { JournalReader } from '@codebuff/common/types/contracts/agent-runtime'

import {
  createTransactionIntentLogForWorkspace,
  TRANSACTION_INTENT_LOG_MAX_BYTES,
} from '../tools/transaction-intent-log'
import {
  RepositoryAuthorityClient,
  RepositoryAuthorityRefusal,
  RepositoryAuthorityUnavailable,
  isRepositoryAuthorityEndpoint,
  type LegacyTransactionSnapshot,
  type LegacyChildSnapshot,
} from './repository-authority-client'
import { WorkspaceMutationBroker } from './workspace-mutation-broker'

async function legacySourceDigest(file: string) {
  let data: Uint8Array = new Uint8Array()
  try {
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const before = await handle.stat({ bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(TRANSACTION_INTENT_LOG_MAX_BYTES)) {
        throw new RepositoryAuthorityRefusal('legacy-recovery-required', 'the legacy intent source is not a bounded regular file')
      }
      const buffer = Buffer.alloc(Number(before.size))
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      const after = await handle.stat({ bigint: true })
      if (offset !== buffer.length || after.size !== before.size || after.ctimeNs !== before.ctimeNs) {
        throw new RepositoryAuthorityRefusal('legacy-recovery-required', 'the legacy intent source changed while reading')
      }
      data = buffer
    } finally { await handle.close() }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return `sha256:${createHash('sha256').update(data).digest('hex')}`
}

type EnumeratedJournal = JournalReader & { runIds(): string[] }

function captureLegacyChildren(journals: readonly EnumeratedJournal[]): LegacyChildSnapshot[] {
  const captured = new Map<string, LegacyChildSnapshot>()
  for (const journal of journals) {
    const runs = journal.runIds()
    if (runs.length > 4096)
      throw new RepositoryAuthorityRefusal('invalid-child-inventory', 'the legacy run journal exceeds the inspectable run bound')
    for (const parentId of runs) {
      const proofs = readBackgroundSettlementProofs(journal, parentId)
      for (const row of journal.events(parentId)) {
        if (row.eventType !== 'spawn' || !row.correlation || !row.payload || typeof row.payload !== 'object') continue
        const payload = row.payload as Record<string, unknown>
        if (payload.background !== true || payload.jobId !== row.correlation || payload.backgroundSettled === true) continue
        const childId = row.correlation
        const proof = proofs.get(childId)
        const receipt = proof?.kind === 'recorded' && proof.agentType === payload.agentType ? proof.receipt : undefined
        const termination = receipt?.runOutcome?.termination
        const outcome = receipt && termination && termination !== 'cleanup_failure' ? {
          status: receipt.status, termination, receiptId: receipt.receiptId,
          journalSequence: row.seq, childRunId: proof?.kind === 'recorded' ? proof.childRunId : undefined,
        } : undefined
        const snapshot: LegacyChildSnapshot = {
          childId, parentId, kind: 'detached',
          runId: proof?.kind === 'recorded' ? proof.childRunId : undefined,
          outcome,
        }
        const existing = captured.get(childId)
        if (!existing) captured.set(childId, snapshot)
        else if (JSON.stringify(existing) !== JSON.stringify(snapshot)) {
          throw new RepositoryAuthorityRefusal('children-block-cutover', 'the same legacy child has conflicting custody records')
        }
      }
    }
  }
  return [...captured.values()]
}

/** Host-selected cutover. The daemon owns the phase and checks the manifest CAS. */
export async function migrateRepositoryAuthority(input: {
  cwd: string
  stateDir: string
  socketPath: string
  drainTimeoutMs?: number
  legacyJournals?: readonly EnumeratedJournal[]
  signal?: AbortSignal
}) {
  const { stateDir, socketPath, signal } = input
  if (!isRepositoryAuthorityEndpoint(socketPath)) throw new RepositoryAuthorityUnavailable('select an absolute Unix socket or local Windows authority named pipe')
  const cwd = await realpath(input.cwd)
  const { client, record } = await RepositoryAuthorityClient.connect({ socketPath })
  try {
    if (record.root !== cwd) throw new RepositoryAuthorityUnavailable('migration and daemon refer to different repositories')
    if (record.backend === 'native') {
      await requireImportedLegacyTransactions(cwd, stateDir, socketPath)
      return await client.legacyStatus()
    }

    const { migrationId } = await client.quiesce()
    const drainTimeoutMs = input.drainTimeoutMs ?? 15_000
    if (!Number.isFinite(drainTimeoutMs) || drainTimeoutMs < 0 || drainTimeoutMs > 300_000)
      throw new RangeError('Invalid migration drain timeout')
    const deadline = performance.now() + drainTimeoutMs
    while ((await client.status()).enrollments.length) {
      if (performance.now() >= deadline)
        throw new RepositoryAuthorityRefusal('holders-block-cutover', 'TS operation holders did not drain before the selected deadline')
      await setTimeout(50, undefined, { signal })
    }
    signal?.throwIfAborted()

    const log = createTransactionIntentLogForWorkspace({ cwd, stateDir })
    const sourceDigest = await legacySourceDigest(log.filePath)
    const recovery = await log.recoverInterruptedTransactions()
    if (!recovery.ok || recovery.liveTransactionIds?.length)
      throw new RepositoryAuthorityRefusal('legacy-recovery-required', 'the legacy intent inventory has unreadable or live state')
    const transactions: LegacyTransactionSnapshot[] = []
    if (recovery.transactions.length) {
      const readReceipt = await WorkspaceMutationBroker.legacyReceiptReader({ cwd, stateDir })
      for (const transaction of recovery.transactions) {
        const snapshot: LegacyTransactionSnapshot = {
          transactionId: transaction.transactionId,
          operationId: transaction.operationId,
          startedAt: transaction.startedAt,
          mayAlreadyBeCommitted: !transaction.recovery && transaction.dispatchedThrough === transaction.entries.length - 1,
          entries: [],
        }
        for (const [index, entry] of transaction.entries.entries()) {
          const correlation = transaction.actions?.find(action => index >= action.from && index <= action.through)
          const receipt = correlation && !transaction.recovery?.unowned.includes(index) && await readReceipt({
            evidence: { correlation, stages: transaction.entries.slice(correlation.from, correlation.through + 1) },
            index,
            fullPath: path.join(cwd, entry.path),
          })
          const identity = receipt ? receipt.resultIdentity : undefined
          snapshot.entries.push({
            ...entry,
            afterKnown: entry.afterHash !== undefined,
            actionId: correlation?.actionId,
            ...(receipt && correlation ? { proof: {
              receiptId: receipt.receiptId,
              actionId: correlation.actionId,
              dev: identity?.dev,
              ino: identity?.ino,
              ctimeNs: identity?.ctimeNs,
              mode: identity?.mode,
            } } : {}),
          })
        }
        transactions.push(snapshot)
      }
    }
    if (sourceDigest !== await legacySourceDigest(log.filePath))
      throw new RepositoryAuthorityRefusal('legacy-recovery-required', 'the original intent inventory changed during capture')
    if (Buffer.byteLength(JSON.stringify(transactions)) > 8 * 1024 * 1024)
      throw new RepositoryAuthorityRefusal('legacy-recovery-required', 'the original intent inventory exceeds the migration wire limit')
    const staged = await client.stageLegacyTransactions({ epoch: record.epoch, migrationId, sourceDigest, transactions })
    signal?.throwIfAborted()
    if (sourceDigest !== await legacySourceDigest(log.filePath))
      throw new RepositoryAuthorityRefusal('legacy-recovery-required', 'the original intent inventory changed before activation')
    const legacyChildren = captureLegacyChildren(input.legacyJournals ?? [])
    const imported = await client.stageLegacyChildren({ epoch: record.epoch, migrationId, children: legacyChildren })
    const children = await client.childInventory()
    if (children.unresolved || imported.unknown)
      throw new RepositoryAuthorityRefusal('children-block-cutover', 'child custody still requires confirmed settlement')
    await client.activate(record.epoch, { unresolvedTransactions: staged.transactions, childState: children.total + imported.toImport, manifestDigest: staged.manifestDigest })
    return await client.legacyStatus()
  } finally {
    client.close()
  }
}

export async function requireImportedLegacyTransactions(cwd: string, stateDir: string, socketPath: string) {
  const log = createTransactionIntentLogForWorkspace({ cwd, stateDir })
  const outstanding = await log.recoverInterruptedTransactions()
  if (outstanding.ok && !outstanding.transactions.length && !outstanding.liveTransactionIds?.length) return
  const refusal = () => new RepositoryAuthorityRefusal('legacy-recovery-required', 'the workspace has unresolved transaction intent state outside the native inventory')
  if (!outstanding.ok || outstanding.liveTransactionIds?.length) throw refusal()
  const { client, record } = await RepositoryAuthorityClient.connect({ socketPath })
  try {
    if (record.backend !== 'native' || record.root !== await realpath(cwd)) throw refusal()
    const status = await client.legacyStatus()
    const ids = new Set(status.transactions.map(transaction => transaction.transactionId))
    if (status.sourceDigest !== await legacySourceDigest(log.filePath) ||
        outstanding.transactions.some(transaction => !ids.has(transaction.transactionId))) throw refusal()
  } finally {
    client.close()
  }
}
