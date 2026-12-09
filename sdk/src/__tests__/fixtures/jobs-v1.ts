import { z } from 'zod/v4'

// Frozen Jobs v1 wire shapes. Deliberately do not derive these from today's
// schemas: two upgraded ends accepting the same extra field is not compatibility.
const key = z.string().min(1).max(160).regex(/^[A-Za-z0-9_.:-]+$/)
const position = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const state = z.enum(['queued', 'running', 'stopping', 'completed', 'error', 'stopped', 'lost', 'cancelled'])
const job = z.strictObject({
  jobId: key, label: z.string().min(1).max(160), state,
  runId: z.string().min(1).max(256), agentId: z.string().min(1).max(256),
  createdAt: position, completedAt: position.optional(), exitCode: z.int().nullable().optional(),
  cleanup: z.enum(['confirmed', 'unconfirmed']).optional(), canStop: z.boolean(),
})
const withOrigin = job.extend({ sessionId: key.optional() })
const receipt = z.strictObject({
  requestId: key, jobId: key, generation: z.uuid(),
  status: z.enum(['requested', 'confirmed', 'unconfirmed', 'not-running']),
  requestedAt: position, updatedAt: position, state: state.optional(),
}).refine((row) => row.updatedAt >= row.requestedAt)
const snapshot = z.strictObject({
  generation: z.uuid(), revision: position, jobs: z.array(job).max(128), omitted: position,
  receipts: z.array(receipt).max(16),
})
export const legacyJobsReply = z.strictObject({ status: z.literal('ok'), snapshot })
// The pre-capabilities relay and origins-aware ACP peers already knew sessionId.
export const legacyOriginsReply = legacyJobsReply.extend({
  snapshot: snapshot.extend({ jobs: z.array(withOrigin).max(128) }),
})
export const legacyOwnerProjection = z.strictObject({
  jobs: z.array(withOrigin.extend({
    service: z.strictObject({ id: z.uuid(), fingerprint: z.string().regex(/^[0-9a-f]{64}$/), ready: z.boolean() }).optional(),
  })).max(128),
  omitted: position.max(1_000_000),
}).refine(({ jobs }) => jobs.every((row) => row.jobId.length <= 123) && new Set(jobs.map((row) => row.jobId)).size === jobs.length)

export const captureFeatures = {
  output: 'available', stop: 'available', interactive: 'unavailable', resize: 'unavailable', reattach: 'unavailable',
} as const
