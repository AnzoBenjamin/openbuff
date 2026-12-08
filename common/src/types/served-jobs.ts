import { z } from 'zod/v4'

export const WORKSPACE_JOBS_METHOD = '_openbuff.dev/jobs/v1'
export const CANCEL_WORKSPACE_JOBS_WAIT = '_openbuff.dev/jobs/v1/cancel-wait'
export const WORKSPACE_JOBS_VERSION = 1
export const WORKSPACE_JOB_ORIGINS_VERSION = 1
export const WORKSPACE_JOBS_MAX_ROWS = 128
export const WORKSPACE_JOB_MAX_OUTPUT = 24_000
export const WORKSPACE_JOBS_RECENT_RECEIPTS = 16

const capability = z.enum(['available', 'unavailable'])
export const workspaceJobsCapabilitiesSchema = z.strictObject({
  output: capability,
  stop: capability,
  interactive: capability,
  resize: capability,
  reattach: capability,
})
export type WorkspaceJobsCapabilities = z.infer<
  typeof workspaceJobsCapabilitiesSchema
>

const key = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9_.:-]+$/)
const position = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const when = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const generation = z.uuid()
const jobState = z.enum([
  'queued',
  'running',
  'stopping',
  'completed',
  'error',
  'stopped',
  'lost',
  'cancelled',
])

const before = z.strictObject({
  sequence: position.min(1),
  offset: position.max(1_048_576),
})
export type WorkspaceJobOutputCursor = z.infer<typeof before>

export const workspaceJobSummarySchema = z.strictObject({
  jobId: key,
  label: z.string().min(1).max(160),
  state: jobState,
  runId: z.string().min(1).max(256),
  sessionId: key.optional(),
  agentId: z.string().min(1).max(256),
  createdAt: when,
  completedAt: when.optional(),
  exitCode: z.number().int().nullable().optional(),
  cleanup: z.enum(['confirmed', 'unconfirmed']).optional(),
  canStop: z.boolean(),
})
export const workspaceJobStopReceiptSchema = z
  .strictObject({
    requestId: key,
    jobId: key,
    generation,
    status: z.enum(['requested', 'confirmed', 'unconfirmed', 'not-running']),
    requestedAt: when,
    updatedAt: when,
    state: jobState.optional(),
  })
  .refine((value) => value.updatedAt >= value.requestedAt)
export type WorkspaceJobStopReceipt = z.infer<
  typeof workspaceJobStopReceiptSchema
>

export const servedJobsRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('snapshot') }),
  z.strictObject({
    op: z.literal('wait'),
    generation,
    revision: position,
    waitId: key,
  }),
  z.strictObject({
    op: z.literal('output'),
    generation,
    jobId: key,
    before: before.optional(),
  }),
  z.strictObject({
    op: z.literal('stop'),
    generation,
    jobId: key,
    requestId: key,
  }),
  z.strictObject({ op: z.literal('receipt'), requestId: key }),
])
export type ServedJobsRequest = z.infer<typeof servedJobsRequestSchema>
export const servedJobsParamsSchema = z.strictObject({
  sessionId: key,
  request: servedJobsRequestSchema,
})
export const cancelServedJobsWaitSchema = z.strictObject({
  sessionId: key,
  waitId: key,
})

const snapshot = z.strictObject({
  generation,
  revision: position,
  // Additive so older hosts remain readable. Missing capability data is
  // rendered as the conservative unavailable state by clients.
  capabilities: workspaceJobsCapabilitiesSchema.optional(),
  jobs: z.array(workspaceJobSummarySchema).max(WORKSPACE_JOBS_MAX_ROWS),
  omitted: position,
  receipts: z
    .array(workspaceJobStopReceiptSchema)
    .max(WORKSPACE_JOBS_RECENT_RECEIPTS),
})
const output = z.strictObject({
  text: z.string().max(WORKSPACE_JOB_MAX_OUTPUT),
  truncated: z.boolean(),
  nextBefore: before.optional(),
})
export const servedJobsReplySchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), snapshot }),
  z.strictObject({ status: z.literal('output'), output }),
  z.strictObject({
    status: z.literal('receipt'),
    receipt: workspaceJobStopReceiptSchema,
  }),
  z.strictObject({ status: z.literal('unsupported') }),
  z.strictObject({ status: z.literal('unavailable') }),
  z.strictObject({ status: z.literal('stale') }),
  z.strictObject({ status: z.literal('full') }),
])
export type ServedJobsReply = z.infer<typeof servedJobsReplySchema>
export type ServedJobsSnapshot = z.infer<typeof snapshot>
export type ServedJobsOutput = z.infer<typeof output>

/** Origins are additive only for ACP peers that negotiate the projection. */
export function withoutWorkspaceJobOrigins(
  reply: ServedJobsReply,
): ServedJobsReply {
  if (reply.status !== 'ok') return reply
  return {
    ...reply,
    snapshot: {
      ...reply.snapshot,
      jobs: reply.snapshot.jobs.map(({ sessionId: _origin, ...job }) => job),
    },
  }
}
