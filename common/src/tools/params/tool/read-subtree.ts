import z from 'zod/v4'

import {
  $getNativeToolCallExampleString,
  coerceToArray,
  jsonToolResultSchema,
} from '../utils'
import { filesystemErrorSchema } from '../../results/filesystem'

import type { $ToolParams } from '../../constants'

const toolName = 'read_subtree'
const endsAgentStep = true

// Separate the bounded, canonical path projection from the legacy outline.
// A successful stat says what kind of entry exists, not that bytes were read.
export const readSubtreeInventorySchema = z.object({
  kind: z.literal('read_subtree_inventory'),
  version: z.literal(1),
  mode: z.enum(['paths', 'stat']),
  pathBasis: z.literal('project-relative'),
  rootPath: z.string(),
  provenance: z.enum(['live', 'cached']),
  status: z.enum(['complete', 'partial', 'stale']),
  filePaths: z.array(z.string()).max(5000),
  omissions: z.array(
    z.enum(['node_limit', 'entry_limit', 'scan_error', 'unrepresentable_path']),
  ),
})
export type ReadSubtreeInventory = z.infer<typeof readSubtreeInventorySchema>

const inputSchema = z
  .object({
    paths: z
      .preprocess(coerceToArray, z.array(z.string()))
      .optional()
      .describe(
        `List of paths to directories or files. Absolute or relative to the project root; access follows the configured sandbox policy. If omitted, the entire project tree is used.`,
      ),
    mode: z
      .enum(['paths', 'stat'])
      .optional()
      .describe(
        'Opt in to canonical project-relative inventory: paths lists bounded file paths; stat classifies only the named entries without walking directories. Omit for the legacy tree/symbol rendering.',
      ),
    maxTokens: z
      .number()
      .int()
      .positive()
      .default(4000)
      .describe(
        `Maximum token budget for the subtree blob; the tree will be truncated to fit within this budget by first dropping file variables and then removing the most-nested files and directories.`,
      ),
  })
  .describe(
    `Read one or more directory subtrees (as a blob including subdirectories, file names, and parsed variables within each source file) or return parsed variable names for files. If no paths are provided, returns the entire project tree.`,
  )
const description = `
Inventory directory subtrees (dirs, file names, parsed symbols) or file variable names. Omitting paths uses the whole project. Output truncates to maxTokens (avoid >10k in normal use).

Example:
${$getNativeToolCallExampleString({
  toolName,
  inputSchema,
  input: { paths: ['src', 'package.json'], maxTokens: 4000 },
  endsAgentStep,
})}
`.trim()

export const readSubtreeParams = {
  toolName,
  endsAgentStep,
  description,
  inputSchema,
  outputSchema: jsonToolResultSchema(
    z.array(
      z.union([
        z.object({
          path: z.string(),
          type: z.literal('directory'),
          printedTree: z.string(),
          inventory: readSubtreeInventorySchema.optional(),
          tokenCount: z.number(),
          truncationLevel: z.enum([
            'none',
            'unimportant-files',
            'tokens',
            'depth-based',
          ]),
          liveNodeCount: z.number().int().nonnegative().optional(),
          liveScanTruncated: z.boolean().optional(),
          liveScanMaxNodes: z.number().int().positive().optional(),
          status: z.enum(['complete', 'partial']).optional(),
          provenance: z.enum(['live', 'cached']).optional(),
          stale: z.boolean().optional(),
          errors: z
            .array(
              z.object({
                path: z.string(),
                error: filesystemErrorSchema,
              }),
            )
            .optional(),
          recovery: z.string().optional(),
        }),
        z.object({
          path: z.string(),
          type: z.literal('directory'),
          tokenCount: z.number(),
          truncationLevel: z.enum([
            'none',
            'unimportant-files',
            'tokens',
            'depth-based',
          ]),
          printedTreeOmittedForLength: z.literal(true),
          liveNodeCount: z.number().int().nonnegative().optional(),
          liveScanTruncated: z.boolean().optional(),
          liveScanMaxNodes: z.number().int().positive().optional(),
          status: z.enum(['complete', 'partial']).optional(),
          provenance: z.enum(['live', 'cached']).optional(),
          stale: z.boolean().optional(),
          errors: z
            .array(
              z.object({
                path: z.string(),
                error: filesystemErrorSchema,
              }),
            )
            .optional(),
          recovery: z.string().optional(),
        }),
        z.object({
          path: z.string(),
          type: z.literal('file'),
          variables: z.array(z.string()),
          inventory: readSubtreeInventorySchema.optional(),
          variablesSource: z.literal('cached').optional(),
          symbolsMayBeStale: z.boolean().optional(),
          provenance: z.enum(['live', 'cached']).optional(),
        }),
        z.object({
          path: z.string(),
          type: z.literal('file'),
          variablesOmittedForLength: z.literal(true),
        }),
        z.object({
          path: z.string(),
          errorMessage: z.string(),
          error: filesystemErrorSchema.optional(),
          provenance: z.enum(['live', 'cached']).optional(),
        }),
      ]),
    ),
  ),
} satisfies $ToolParams
