import z from 'zod/v4'
import { jsonToolResultSchema } from '../utils'
import {
  routingDiscoveryFields, routingInvocationSchema, routingStatusSchema, routingWorkspaceSchema,
} from './get-affected-tests'
import type { $ToolParams } from '../../constants'

export const getBuildTargetsParams = {
  toolName: 'get_build_targets',
  endsAgentStep: true,
  description:
    'Reports owning projects and separately scoped checks for changed files. Discovery only; it does not execute or pass checks.',
  inputSchema: z.object({ files: z.array(z.string().min(1)).min(1) }),
  outputSchema: jsonToolResultSchema(
    z.object({
      ...routingDiscoveryFields,
      targets: z.array(
        z.object({
          packageRoot: z.string(),
          scripts: z.array(z.string()),
          manifest: z.string(),
          manager: z.string().optional(),
          commands: z.array(z.string()).optional().describe('Display-only; use the scoped checks for invocation evidence.'),
          confidence: z.enum(['confirmed', 'inferred', 'unknown']).optional(),
          status: routingStatusSchema.optional(),
          workspace: routingWorkspaceSchema.optional(),
          checks: z.array(routingInvocationSchema.safeExtend({
            basis: z.enum(['package-script', 'workspace-manifest']),
            kind: z.enum(['test', 'build', 'typecheck', 'lint']),
          })).optional(),
        }),
      ),
      owningTargets: z
        .array(
          z.object({
            file: z.string(),
            ecosystem: z.string(),
            confidence: z.enum(['confirmed', 'inferred', 'unknown']),
            targets: z.array(
              z.object({
                name: z.string(),
                kind: z.enum(['package', 'crate', 'module', 'project', 'target']),
                root: z.string(),
                testCommand: z.string().optional(),
                buildCommand: z.string().optional(),
              }),
            ),
          }),
        )
        .optional()
        .describe(
          'Best-effort per-file ownership hints; an unknown file has no owning targets. Command strings are display-only.',
        ),
    }),
  ),
} satisfies $ToolParams
