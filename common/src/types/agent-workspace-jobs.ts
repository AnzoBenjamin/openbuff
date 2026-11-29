import { z } from 'zod/v4'

import { serviceNameSchema } from './worktree-services'

const jobId = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9_.:-]+$/)
const ports = z.array(z.number().int().min(1).max(65_535)).max(16)
export const agentWorkspaceJobSchema = z.strictObject({
  jobId,
  state: z.enum([
    'queued',
    'running',
    'stopping',
    'completed',
    'error',
    'stopped',
    'lost',
    'cancelled',
  ]),
  cleanup: z.enum(['confirmed', 'unconfirmed']).optional(),
})
export type AgentWorkspaceJob = z.infer<typeof agentWorkspaceJobSchema>

/** Only references and intent leave the model. No shell, cwd, grants, or process handles. */
export const agentWorkspaceRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list-jobs') }),
  z.strictObject({ action: z.literal('list-services') }),
  z.strictObject({
    action: z.literal('borrow-service'),
    name: serviceNameSchema,
  }),
  z.strictObject({ action: z.literal('release-service'), leaseId: z.uuid() }),
  z.strictObject({ action: z.literal('stop-job'), jobId }),
])
export type AgentWorkspaceRequest = z.infer<typeof agentWorkspaceRequestSchema>

const readyService = z.strictObject({ name: serviceNameSchema, jobId, ports })
export const agentWorkspaceResultSchema = z.strictObject({
  jobs: z.array(agentWorkspaceJobSchema).max(64).optional(),
  omitted: z.number().int().nonnegative().optional(),
  services: z.array(readyService).max(32).optional(),
  lease: readyService.extend({ leaseId: z.uuid() }).optional(),
  stop: z
    .strictObject({
      jobId,
      status: z.enum(['requested', 'confirmed', 'unconfirmed', 'not-running']),
    })
    .optional(),
})
export type AgentWorkspaceResult = z.infer<typeof agentWorkspaceResultSchema>
