import { z } from 'zod/v4'

const key = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9_.:-]+$/)
const id = z.uuid()
export const serviceFingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/)
export const serviceNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/)
/** Local, trusted launch metadata. The expected line is never published. */
export const workspaceServiceLaunchTagSchema = z.strictObject({
  id,
  fingerprint: serviceFingerprintSchema,
  readyLine: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^\x00-\x1f\x7f]+$/),
})
export type WorkspaceServiceLaunchTag = z.infer<
  typeof workspaceServiceLaunchTagSchema
>
export const servicePortsSchema = z
  .array(z.number().int().min(1).max(65_535))
  .max(16)
  .refine((ports) => new Set(ports).size === ports.length)
  .transform((ports) => [...ports].sort((a, b) => a - b))

export const borrowableServiceApprovalSchema = z.strictObject({
  name: serviceNameSchema,
  approvalId: id,
})
export type BorrowableServiceApproval = z.infer<
  typeof borrowableServiceApprovalSchema
>

export const worktreeServiceRequestSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('borrowable'),
    approvals: z.array(borrowableServiceApprovalSchema).max(32),
  }),
  z.strictObject({
    op: z.literal('borrow'),
    name: serviceNameSchema,
    approvalId: id,
    requestId: key,
  }),
  z.strictObject({ op: z.literal('list') }),
  z.strictObject({
    op: z.literal('reserve'),
    name: serviceNameSchema,
    fingerprint: serviceFingerprintSchema,
    approvalId: id.optional(),
    ports: servicePortsSchema,
    requestId: key,
  }),
  z.strictObject({
    op: z.literal('begin'),
    serviceId: id,
    launchProof: serviceFingerprintSchema,
  }),
  z.strictObject({
    op: z.literal('bind'),
    serviceId: id,
    launchProof: serviceFingerprintSchema,
    jobId: key,
  }),
  z.strictObject({ op: z.literal('release'), serviceId: id, leaseId: id }),
  z.strictObject({ op: z.literal('renew'), serviceId: id, leaseId: id }),
])
export type WorktreeServiceRequest = z.infer<
  typeof worktreeServiceRequestSchema
>

export const worktreeServicePhaseSchema = z.enum([
  'reserved',
  'starting',
  'ready',
  'stopping',
  'unconfirmed',
  'retired',
])
const view = z.strictObject({
  id,
  name: serviceNameSchema,
  phase: worktreeServicePhaseSchema,
  ports: servicePortsSchema,
  consumers: z.number().int().nonnegative().max(32),
  startBy: z.number().int().nonnegative(),
  jobId: key.optional(),
})
export type WorktreeServiceView = z.infer<typeof view>
const lease = { service: view, leaseId: id }
export const worktreeServiceReplySchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('launch'),
    ...lease,
    launchProof: serviceFingerprintSchema,
  }),
  z.strictObject({ status: z.literal('joined'), ...lease }),
  z.strictObject({ status: z.literal('renewed'), ...lease }),
  z.strictObject({ status: z.literal('released'), ...lease }),
  z.strictObject({ status: z.literal('begun'), service: view }),
  z.strictObject({ status: z.literal('bound'), service: view }),
  z.strictObject({
    status: z.literal('list'),
    services: z.array(view).max(128),
  }),
  z.strictObject({
    status: z.literal('conflict'),
    reason: z.enum(['configuration', 'port', 'request-id']),
  }),
  z.strictObject({ status: z.literal('blocked'), service: view }),
  z.strictObject({ status: z.literal('full') }),
  z.strictObject({ status: z.literal('unavailable') }),
])
export type WorktreeServiceReply = z.infer<typeof worktreeServiceReplySchema>
