import { z } from 'zod/v4'

/** Runtime-owned custody for the task actually claimed under the plan lock. */
export const planExecutionClaimSchema = z.object({
  runId: z.string().min(1).max(512),
  session: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  taskId: z.string().min(1).max(128),
  planDigest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
export type PlanExecutionClaim = z.infer<typeof planExecutionClaimSchema>

/** Current-run, fresh validation + independent review evidence. Not model input. */
export const planExecutionProofSchema = z.object({
  version: z.literal(1),
  claim: planExecutionClaimSchema,
  receiptId: z.string().min(1).max(512),
  workspaceIdentity: z.string().regex(/^[a-f0-9]{64}$/),
  comparisonBasis: z.string().regex(/^(?:unborn|[a-f0-9]{40}|[a-f0-9]{64})$/),
  fingerprint: z.string().regex(/^v3:[a-f0-9]{64}$/),
  files: z.array(z.object({
    path: z.string().min(1).max(4096),
    marker: z.string().regex(/^sha256:[a-f0-9]{64}:\d+$/),
  }).strict()).min(1).max(512),
}).strict()
export type PlanExecutionProof = z.infer<typeof planExecutionProofSchema>
