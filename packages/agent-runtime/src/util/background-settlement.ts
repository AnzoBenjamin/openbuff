import { agentReceiptSchema } from '@codebuff/common/types/agent-handoff'
import { isDeepStrictEqual } from 'node:util'

import type { AgentReceipt } from '@codebuff/common/types/agent-handoff'
import type { BackgroundSettlementPersistence } from '@codebuff/common/types/background-settlement'
import type { JournalReader, JournalWriter } from '@codebuff/common/types/contracts/agent-runtime'

// Bounds apply to settlement, not to an active worker's productive time.
export const DETACHED_SETTLEMENT_TIMEOUT_MS = 1_000
const RETRY_DELAYS_MS = [25, 50]

type RecordedSettlement = {
  kind: 'recorded'
  agentType: string
  receipt: AgentReceipt
  childRunId?: string
  atMs?: number
}
export type BackgroundSettlementProof = RecordedSettlement | { kind: 'conflict' }

function sameReceipt(left: AgentReceipt, right: AgentReceipt): boolean {
  if (isDeepStrictEqual(left, right)) return true
  // Compare durable JSON, where explicit undefined optionals are absent.
  try {
    return isDeepStrictEqual(JSON.parse(JSON.stringify(left)), JSON.parse(JSON.stringify(right)))
  } catch {
    return false
  }
}

export function matchesBackgroundSettlementProof(
  proof: RecordedSettlement,
  expected: { agentType: string; childRunId?: string; receipt?: AgentReceipt },
): boolean {
  return proof.agentType === expected.agentType &&
    ((!expected.receipt && expected.childRunId === undefined) || proof.childRunId === expected.childRunId) &&
    (!expected.receipt || sameReceipt(proof.receipt, expected.receipt))
}

export function readBackgroundSettlementProofs(reader: JournalReader, parentRunId: string): Map<string, BackgroundSettlementProof> {
  const seen = new Map<string, BackgroundSettlementProof>()
  for (const row of reader.events(parentRunId)) {
    if (row.eventType !== 'spawn' || !row.correlation || !row.payload || typeof row.payload !== 'object') continue
    const payload = row.payload as Record<string, unknown>
    if (payload.backgroundSettled !== true) continue
    const previous = seen.get(row.correlation)
    if (previous?.kind === 'conflict') continue
    const parsed = agentReceiptSchema.safeParse(payload.receipt)
    const { agentType, childRunId } = payload
    if (payload.jobId !== row.correlation || !parsed.success || typeof agentType !== 'string' || !agentType ||
        (childRunId !== undefined && (typeof childRunId !== 'string' || !childRunId))) {
      seen.set(row.correlation, { kind: 'conflict' })
      continue
    }
    const proof: RecordedSettlement = {
      kind: 'recorded', agentType, receipt: parsed.data, childRunId, atMs: row.createdAt,
    }
    // Identical duplicate rows are idempotent; neither journal order nor a
    // reused receipt ID can make contradictory terminal evidence authoritative.
    if (!previous) seen.set(row.correlation, proof)
    else if (!matchesBackgroundSettlementProof(previous, proof)) seen.set(row.correlation, { kind: 'conflict' })
  }
  return seen
}

export async function withDetachedSettlementDeadline<T>(
  operation: () => T | Promise<T>,
  remainingMs = DETACHED_SETTLEMENT_TIMEOUT_MS,
): Promise<{ kind: 'value'; value: T } | { kind: 'timeout' } | { kind: 'error' }> {
  if (remainingMs <= 0) return { kind: 'timeout' }
  const deadline = performance.now() + remainingMs
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), remainingMs)
      }),
      (async () => {
        try { return { kind: 'value' as const, value: await operation() } }
        catch { return { kind: 'error' as const } }
      })(),
    ])
    // An adapter can block the event loop, making a late microtask beat the
    // timer callback. Elapsed time, not callback order, decides the ACK.
    return performance.now() >= deadline ? { kind: 'timeout' } : result
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function retainBackgroundSettlement(input: {
  append: NonNullable<JournalWriter['appendDurable']>
  reader?: JournalReader
  parentRunId: string
  jobId: string
  agentType: string
  childRunId?: string
  receipt?: AgentReceipt
  ownsInterest: () => boolean
}): Promise<BackgroundSettlementPersistence> {
  const { receipt, parentRunId, jobId, reader } = input
  if (!receipt) return { status: 'unconfirmed', reason: 'receipt-unavailable' }
  const deadline = performance.now() + DETACHED_SETTLEMENT_TIMEOUT_MS
  const fence = (): BackgroundSettlementPersistence | undefined => {
    if (!input.ownsInterest()) return { status: 'unconfirmed', reason: 'owner-lost' }
    if (performance.now() >= deadline) return { status: 'unconfirmed', reason: 'deadline' }
    return undefined
  }
  const inspect = (): BackgroundSettlementPersistence | undefined => {
    if (!reader) return
    let result: BackgroundSettlementPersistence | undefined
    try {
      const observed = readBackgroundSettlementProofs(reader, parentRunId).get(jobId)
      if (observed) {
        result = observed.kind === 'recorded' && matchesBackgroundSettlementProof(observed, input)
          ? { status: 'confirmed' }
          : { status: 'unconfirmed', reason: 'terminal-proof-conflict' }
      }
    } catch {
      // A configured but unreadable journal cannot rule out a conflict.
      result = { status: 'unconfirmed', reason: 'write-failed' }
    }
    return fence() ?? result
  }

  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    const preflight = fence() ?? inspect()
    if (preflight) return preflight
    const write = await withDetachedSettlementDeadline(() => input.append(parentRunId, {
      eventType: 'spawn', stepNumber: 0, correlation: jobId,
      payload: {
        backgroundSettled: true, jobId, agentType: input.agentType,
        ...(input.childRunId ? { childRunId: input.childRunId } : {}), receipt,
      },
    }), deadline - performance.now())
    const stopped = fence()
    if (stopped) return stopped
    // The append may still be in flight. Neither late success nor failure
    // can change this result; only a separate reconciliation may read proof.
    if (write.kind === 'timeout') return { status: 'unconfirmed', reason: 'deadline' }
    const observed = inspect()
    if (observed) return observed
    if (write.kind === 'value') {
      return reader
        ? { status: 'unconfirmed', reason: 'terminal-proof-missing' }
        : { status: 'confirmed' }
    }
    // A rejected ACK can follow a commit. Retry only if an owned, readable
    // journal shows absence, and check it again after the backoff.
    const delay = RETRY_DELAYS_MS[attempt]
    if (!reader || delay === undefined) break
    if (delay >= deadline - performance.now()) return { status: 'unconfirmed', reason: 'deadline' }
    await new Promise<void>((resolve) => setTimeout(resolve, delay))
  }
  return { status: 'unconfirmed', reason: 'write-failed' }
}
