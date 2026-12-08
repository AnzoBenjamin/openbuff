import { z } from 'zod/v4'

export const WORKSPACE_JOBS_METHOD = '_openbuff.dev/jobs/v1'
export const CANCEL_WORKSPACE_JOBS_WAIT = '_openbuff.dev/jobs/v1/cancel-wait'
export const WORKSPACE_JOBS_VERSION = 1
export const WORKSPACE_JOB_ORIGINS_VERSION = 1
export const WORKSPACE_JOBS_CAPABILITIES_VERSION = 1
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
  // An absent report is unknown. Jobs v1 output and per-row canStop still apply.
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

/** An observation about the built-in retained Jobs surface, not a grant on any job. */
export const RETAINED_WORKSPACE_JOBS_CAPABILITIES: WorkspaceJobsCapabilities = Object.freeze({
  output: 'available', stop: 'available', interactive: 'unavailable', resize: 'unavailable', reattach: 'unavailable',
})

export function workspaceJobsReplyFeatures(meta?: Record<string, unknown>) {
  return {
    origins: meta?.workspaceJobOrigins === WORKSPACE_JOB_ORIGINS_VERSION,
    capabilities: meta?.workspaceJobsCapabilities === WORKSPACE_JOBS_CAPABILITIES_VERSION,
  }
}

/** Select wire fields rather than serializing a local adapter or an owner census row. */
export function projectWorkspaceJobSummary(job: z.infer<typeof workspaceJobSummarySchema>, origins: boolean) {
  const { jobId, label, state, runId, sessionId, agentId, createdAt, completedAt, exitCode, cleanup, canStop } = job
  return {
    jobId, label, state, runId, ...(origins && sessionId !== undefined && { sessionId }), agentId, createdAt,
    ...(completedAt !== undefined && { completedAt }), ...(exitCode !== undefined && { exitCode }),
    ...(cleanup !== undefined && { cleanup }), canStop,
  }
}

/** Origins and host feature reports are independent opt-ins on strict v1 replies. */
export function projectWorkspaceJobsReply(
  reply: ServedJobsReply,
  features: ReturnType<typeof workspaceJobsReplyFeatures>,
): ServedJobsReply {
  if (reply.status !== 'ok') return reply
  const { generation, revision, jobs, omitted, receipts, capabilities } = reply.snapshot
  return {
    status: 'ok',
    snapshot: {
      generation, revision, jobs: jobs.map((job) => projectWorkspaceJobSummary(job, features.origins)), omitted, receipts,
      ...(features.capabilities && capabilities && { capabilities }),
    },
  }
}
