import z from 'zod/v4'

import { executionRefusalSchema } from '../execution-refusal'
import { jsonToolResultSchema } from '../utils'

import type { $ToolParams } from '../../constants'

const toolName = 'run_targeted_validation'
const endsAgentStep = true

const targetedCheckSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('hook'),
    hookName: z.string().min(1),
    command: z.string().min(1),
    exitCode: z.number().int().nonnegative(),
    validationRoot: z.string().optional(),
    contractGroup: z.string().optional(),
  }),
  z.object({ kind: z.literal('diagnostic-delta') }),
])
export type TargetedValidationCheck = z.infer<typeof targetedCheckSchema>

export const runTargetedValidationParams = {
  toolName,
  endsAgentStep,
  description:
    'Runs configured validation hooks selected by the supplied files against an expected change-review snapshot. artifact_kinds are requested labels only; executedChecks and attestedChecks report observable checks separately. Fails closed on stale or changed snapshots. This scoped evidence does not replace the review gate.',
  inputSchema: z.object({
    snapshot_id: z.string().min(1),
    files: z.array(z.string().min(1)).min(1),
    artifact_kinds: z
      .array(z.string().min(1))
      .default([])
      .optional()
      .describe(
        'Optional labels echoed in the result; hook selection depends on files, not these labels.',
      ),
  }),
  outputSchema: jsonToolResultSchema(
    z.object({
      schemaVersion: z.literal(1),
      snapshotId: z.string(),
      workspaceRevision: z.number().int().nonnegative().optional(),
      workspaceSnapshotId: z.string().optional(),
      files: z.array(z.string()),
      artifactKinds: z.array(z.string()),
      // Optional for historical tool outputs. Current producers include both.
      executedChecks: z.array(targetedCheckSchema).optional(),
      attestedChecks: z.array(targetedCheckSchema).optional(),
      contracts: z.array(z.object({
        group: z.string(),
        status: z.enum(['passed', 'failed']),
        checks: z.array(targetedCheckSchema),
      })).optional(),
      status: z.enum(['passed', 'failed', 'skipped']),
      assurance: z.enum(['full', 'reduced', 'none']),
      summary: z.string(),
      executionRefusal: executionRefusalSchema.optional(),
      results: z.array(z.record(z.string(), z.any())),
    }),
  ),
} satisfies $ToolParams
