import z from 'zod/v4'

import { $getNativeToolCallExampleString, jsonToolResultSchema } from '../utils'
import { executionRefusalSchema } from '../execution-refusal'

import type { $ToolParams } from '../../constants'

const gitOid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const workspaceBasisSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('observed'),
    checkoutRoot: z.string().min(1),
    headCommit: z.string().regex(gitOid),
    confirmedDeletions: z.array(z.string().min(1)),
  }),
  z.object({
    kind: z.literal('missing'),
    reason: z.literal('unborn-head'),
    checkoutRoot: z.string().min(1),
  }),
  z.object({
    kind: z.literal('unavailable'),
    reason: z.enum([
      'checkout-unavailable', 'checkout-root-mismatch', 'checkout-changed',
      'head-unavailable', 'head-changed', 'status-unavailable',
    ]),
  }),
])

/** Native evidence for `capture_basis`; legacy status text is not an attestation. */
export type GitStatusWorkspaceBasis = z.infer<typeof workspaceBasisSchema>

const toolName = 'git_status'
const endsAgentStep = true
const inputSchema = z
  .object({
    capture_basis: z.boolean().optional().describe('Return the exact commit basis and machine-readable full worktree path membership.'),
    include_diff: z
      .boolean()
      .default(false)
      .optional()
      .describe(
        'When true, also return the unified diff of uncommitted changes.',
      ),
    staged: z
      .boolean()
      .default(false)
      .optional()
      .describe(
        'When true with include_diff, returns the staged diff instead of unstaged.',
      ),
    path: z
      .string()
      .optional()
      .describe(
        'Optional path to scope status/diff to (relative to project root).',
      ),
    max_chars: z
      .number()
      .int()
      .min(500)
      .max(200_000)
      .default(40_000)
      .optional()
      .describe(
        'Maximum characters of diff output to return. Defaults to 40,000.',
      ),
  })
  .describe(
    'Read-only git status and (optionally) diff for the current project.',
  )

const description = `
Read-only \`git status --short\` (and optionally \`git diff\`) for the current project. Use this when you need a quick "what changed" view without shelling out via run_terminal_command. If nothing changed since the previous git_status observation this turn, the tool may instead return a small suppression payload of the form { unchanged: true, note } (with no status/diff/branch fields), meaning the earlier observation is still current.

Example:
${$getNativeToolCallExampleString({
  toolName,
  inputSchema,
  input: {
    include_diff: true,
  },
  endsAgentStep,
})}
`.trim()

export const gitStatusParams = {
  toolName,
  endsAgentStep,
  description,
  inputSchema,
  outputSchema: jsonToolResultSchema(
    z.union([
      z.object({
        branch: z.string().optional(),
        comparisonBasis: z.string().regex(/^(?:unborn|[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
        changes: z.array(z.object({ path: z.string().min(1), xy: z.string().length(2) })).optional(),
        workspaceBasis: workspaceBasisSchema.optional(),
        status: z.string(),
        diff: z.string().optional(),
        truncated: z.boolean().optional(),
      }),
      z.object({
        errorMessage: z.string(),
        executionRefusal: executionRefusalSchema.optional(),
        workspaceBasis: workspaceBasisSchema.optional(),
      }),
      // Suppressed variant: the per-turn change-gate (applyGitStatusGate)
      // swaps the full observation for this payload when the worktree is
      // byte-identical to the prior observation — it deliberately omits
      // status/diff/branch so an empty status can't read as "clean tree".
      z.object({
        unchanged: z.literal(true),
        note: z.string(),
      }),
    ]),
  ),
} satisfies $ToolParams
