import z from 'zod/v4'
import { jsonToolResultSchema } from '../utils'
import type { $ToolParams } from '../../constants'

export const routingStatusSchema = z.enum(['candidate', 'unknown', 'partial'])
const controlCharacters = /[\x00-\x1f\x7f]/
const routingCwdSchema = z.string().regex(/^(?:\/|[A-Za-z]:[\\/]|\\\\)/)
  .refine((value) => !controlCharacters.test(value) && !value.split(/[\\/]/).some((segment) => segment === '.' || segment === '..'))
const routingEvidencePathSchema = z.string().min(1).max(1024)
  .refine((value) => !controlCharacters.test(value) && !/[\\:]/.test(value) &&
    value.split('/').every((segment) => segment && segment !== '.' && segment !== '..'))

export const routingWorkspaceSchema = z.object({
  root: z.string(),
  cwd: routingCwdSchema,
  manifest: routingEvidencePathSchema,
  ecosystem: z.string(),
  manager: z.string(),
  confidence: z.enum(['confirmed', 'inferred', 'unknown']),
  managerEvidence: z.string().optional(),
})
// Discovery evidence only. This schema is not accepted as terminal input and
// does not authorize a launch or certify that any tests executed.
export const routingInvocationSchema = z.object({
  cwd: routingCwdSchema,
  executable: z.enum(['bun', 'npm', 'pnpm', 'yarn', 'python', 'go', 'mvn', './mvnw', 'gradle', './gradlew', 'cargo', 'swift']),
  argv: z.array(z.string().min(1).max(1026).refine((value) => !controlCharacters.test(value))).min(1).max(8),
  basis: z.enum(['package-script', 'runner-path', 'go-package', 'workspace-manifest']),
  manifest: routingEvidencePathSchema,
  evidencePaths: z.array(routingEvidencePathSchema).min(1).max(16)
    .describe('Checked project-relative evidence paths, beginning with the owning manifest.'),
}).refine(({ manifest, evidencePaths }) => evidencePaths[0] === manifest, {
  path: ['evidencePaths'], message: 'The first evidence path must be the owning manifest.',
})
export type RoutingInvocationEvidence = z.infer<typeof routingInvocationSchema>

export const routingDiscoveryFields = {
  evidence: z.literal('discovery-only').optional(),
  scan: z.object({
    status: z.enum(['complete', 'partial']),
    reasons: z.array(z.enum([
      'directory-limit', 'depth-limit', 'unreadable-directory', 'inventory-limit',
      'file-limit', 'candidate-limit', 'ownership-limit', 'unverified-input', 'unverified-candidate',
      'workspace-unavailable', 'relationship-unavailable', 'build-graph-unavailable',
    ])),
    visitedDirectories: z.number(),
  }).optional(),
  truncated: z.boolean().optional(),
}

export const getAffectedTestsParams = {
  toolName: 'get_affected_tests',
  endsAgentStep: true,
  description:
    'Finds affected test candidates and separately scoped runner arguments. Discovery only; never runs tests or proves coverage.',
  inputSchema: z.object({
    files: z.array(z.string().min(1)).min(1),
    references: z.array(z.object({ source: z.string().min(1), path: z.string().min(1) })).max(500).optional()
      .describe('Previously retrieved index reference paths, grouped by source. They are advisory and are rechecked on disk.'),
  }),
  outputSchema: jsonToolResultSchema(
    z.object({
      ...routingDiscoveryFields,
      targets: z.array(
        z.object({
          source: z.string(),
          candidates: z.array(z.string()),
          packageRoot: z.string(),
          status: routingStatusSchema.optional(),
          workspace: routingWorkspaceSchema.optional(),
          selectors: z.array(routingInvocationSchema.safeExtend({
            scope: z.enum(['file', 'package', 'workspace']),
            paths: z.array(z.string()).optional(),
          })).optional(),
        }),
      ),
      impact: z
        .array(
          z.object({
            source: z.string(),
            packageRoot: z.string(),
            tiers: z.object({
              convention: z.array(z.string()),
              graph: z.array(z.string()),
              buildTool: z.array(z.string()),
              coverage: z.array(z.string()),
            }),
            candidates: z.array(
              z.object({
                path: z.string(),
                tier: z.enum(['convention', 'graph', 'build-tool', 'coverage']),
                confidence: z.enum(['high', 'medium', 'low']),
              }),
            ),
            graphNote: z
              .string()
              .optional()
              .describe(
                'Why the graph tier contributed nothing, when known.',
              ),
          }),
        )
        .optional(),
    }),
  ),
} satisfies $ToolParams
