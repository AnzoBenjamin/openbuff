import z from 'zod/v4'

/** Durable journal retention is independent of the worker's execution outcome. */
export const backgroundSettlementPersistenceSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('confirmed') }),
  z.strictObject({
    status: z.literal('unconfirmed'),
    reason: z.enum([
      'owner-lost', 'deadline', 'write-failed', 'receipt-unavailable',
      'terminal-proof-missing', 'terminal-proof-conflict',
    ]),
  }),
])

export type BackgroundSettlementPersistence = z.infer<typeof backgroundSettlementPersistenceSchema>
