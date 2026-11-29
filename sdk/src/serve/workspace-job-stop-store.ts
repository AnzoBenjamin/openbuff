import {
  workspaceJobStopReceiptSchema,
  type WorkspaceJobStopReceipt,
} from '@codebuff/common/types/served-jobs'
import { z } from 'zod/v4'

import { openPrivateStateFile } from '../services/private-state-file'

export type StoredWorkspaceJobStop = Readonly<{
  scope: string
  sessionId: string
  receipt: WorkspaceJobStopReceipt
}>
export type WorkspaceJobStopStore = {
  read(): readonly StoredWorkspaceJobStop[]
  put(record: StoredWorkspaceJobStop): 'ok' | 'full'
}

const MAX_RECORDS = 256
const record = z.strictObject({
  scope: z.string().regex(/^[0-9a-f]{64}$/),
  sessionId: z
    .string()
    .min(1)
    .max(160)
    .regex(/^[A-Za-z0-9_.:-]+$/),
  receipt: workspaceJobStopReceiptSchema,
})
const key = ({ scope, sessionId, receipt }: StoredWorkspaceJobStop) =>
  JSON.stringify([scope, sessionId, receipt.requestId])
const schema = z
  .strictObject({
    version: z.literal(1),
    records: z.array(record).max(MAX_RECORDS),
  })
  .refine(({ records }) => new Set(records.map(key)).size === records.length)

/** Open once under the exclusive listener lease that owns this path. */
export function openWorkspaceJobStopStore(
  filePath: string,
): WorkspaceJobStopStore {
  const file = openPrivateStateFile(filePath, {
    parse: (input) => schema.parse(input),
    initial: { version: 1, records: [] },
    maxBytes: 256 * 1024,
    unavailable: 'Workspace job stop store is unavailable.',
  })
  return {
    read: () => file.read().records,
    put(input) {
      const { records } = file.read()
      const row = record.parse(input)
      const id = key(row)
      const index = records.findIndex((entry) => key(entry) === id)
      const previous = records[index]
      if (previous) {
        const old = previous.receipt
        const next = row.receipt
        if (JSON.stringify(old) === JSON.stringify(next)) return 'ok'
        if (
          old.jobId !== next.jobId ||
          old.generation !== next.generation ||
          old.requestedAt !== next.requestedAt ||
          old.status !== 'requested' ||
          next.updatedAt < old.updatedAt
        )
          throw new Error('Inconsistent workspace job stop receipt.')
        records[index] = row
      } else {
        if (records.length >= MAX_RECORDS) {
          const oldest = records.reduce(
            (best, item, i) =>
              item.receipt.status !== 'requested' &&
              (best < 0 ||
                item.receipt.updatedAt < records[best]!.receipt.updatedAt)
                ? i
                : best,
            -1,
          )
          if (oldest < 0) return 'full'
          records.splice(oldest, 1)
        }
        records.push(row)
      }
      return file.replace({ version: 1, records })
    },
  }
}
