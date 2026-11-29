import { z } from 'zod/v4'

import type { JSONValue } from './json'

const requestId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/)
const intent = {
  grantId: z.uuid(), requestId,
  agentId: z.string().min(1).max(160).regex(/^[A-Za-z0-9_.:-]+$/),
  budgetUsdMicros: z.number().int().positive().max(1_000_000_000_000),
  prompt: z.string().min(1).max(4096).regex(/\S/),
}
export const managedWorkerCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('delegate'), ...intent }),
  z.strictObject({ action: z.literal('reassign'), ...intent, sessionId: z.uuid() }),
  z.strictObject({ action: z.literal('inspect'), sessionId: z.uuid() }),
  z.strictObject({ action: z.literal('cancel'), sessionId: z.uuid() }),
  z.strictObject({ action: z.literal('wait'), sessionId: z.uuid(), timeoutSeconds: z.number().int().min(1).max(30) }),
])
export type ManagedWorkerCommand = z.infer<typeof managedWorkerCommandSchema>

/** An in-process host port, not part of the relay or ACP authority. */
export interface ManagedWorkerLeadPort {
  readonly leadSessionId: string
  execute(command: ManagedWorkerCommand, signal: AbortSignal): Promise<JSONValue>
}
