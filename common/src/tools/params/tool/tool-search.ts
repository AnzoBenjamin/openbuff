import z from 'zod/v4'

import { jsonToolResultSchema } from '../utils'

import type { $ToolParams } from '../../constants'

const toolName = 'tool_search'
const endsAgentStep = true

const inputSchema = z.object({
  query: z
    .string()
    .optional()
    .describe('Tool name, purpose, or alias. Omit to browse tiers.'),
  loadIfExact: z
    .boolean()
    .optional()
    .describe('Defaults to true. Set false to search without loading a tier.'),
})

const outputValueSchema = z.object({
  status: z.enum(['ok', 'unavailable']),
  query: z.string(),
  tiers: z.array(
    z.object({
      tier: z.string(),
      summary: z.string(),
      tools: z.array(z.string()),
      toolDetails: z
        .array(
          z.object({
            name: z.string(),
            purpose: z.string(),
            aliases: z.array(z.string()),
          }),
        )
        .optional(),
    }),
  ),
  autoLoaded: z.object({ tier: z.string(), tool: z.string() }).optional(),
})

export const toolSearchParams = {
  toolName,
  endsAgentStep,
  description:
    'Search mode-available tools by name, purpose, or alias without sending their schemas. An exact, unique name or alias loads the tier for the next model step unless loadIfExact is false. If autoLoaded is absent, choose a tier with tool_load.',
  inputSchema,
  outputSchema: jsonToolResultSchema(outputValueSchema),
} satisfies $ToolParams
