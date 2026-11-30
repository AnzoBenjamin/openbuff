import z from 'zod/v4'

import { $getNativeToolCallExampleString, jsonToolResultSchema } from '../utils'

import type { $ToolParams } from '../../constants'

const toolName = 'read_docs'
const endsAgentStep = true

// Context7 identifiers are provider-relative paths, never URLs or opaque
// capability tokens. A ref must fit in one version path segment.
const idSegment = '[A-Za-z0-9_][A-Za-z0-9._-]*'
export const context7LibraryIdSchema = z
  .string()
  .max(256)
  .regex(new RegExp(`^(?:/${idSegment}){1,3}$`))
export const context7RefSchema = z
  .string()
  .max(128)
  .regex(new RegExp(`^${idSegment}$`))

export const context7SelectionRequestSchema = z.object({
  libraryId: context7LibraryIdSchema.optional().describe(
    'Exact Context7 project ID (e.g. "/vercel/next.js") or versioned ID (e.g. "/vercel/next.js/v13.5.11"). Not a URL.',
  ),
  ref: context7RefSchema.optional().describe(
    'Exact Context7 reference (e.g. "v13.5.11"). Copy the literal published version, tag or ref segment, not a range or URL. Must agree with any versioned libraryId.',
  ),
})

const context7SelectionSchema = context7SelectionRequestSchema.extend({
  resolvedId: context7LibraryIdSchema.optional(),
  resolvedRef: context7RefSchema.optional(),
  candidates: z.array(z.object({ id: z.string(), branch: z.string() })).max(4).optional(),
})
export type Context7Selection = z.infer<typeof context7SelectionSchema>

const inputSchema = context7SelectionRequestSchema
  .extend({
    libraryTitle: z
      .string()
      .min(1, 'Library title cannot be empty')
      .describe(
        `The library or framework name (e.g., "Next.js", "MongoDB", "React"). Use the official name as it appears in documentation if possible. Only public libraries available in Context7's database are supported, so small or private libraries may not be available.`,
      ),
    topic: z
      .string()
      .describe(
        `Specific topic to focus on (e.g., "routing", "hooks", "authentication")`,
      ),
    max_tokens: z
      .number()
      .default(10_000)
      .optional()
      .describe(
        `Optional maximum number of tokens to return. Defaults to 10000. Values less than 10000 are automatically increased to 10000.`,
      ),
  })
  .describe(
    `Fetch public documentation for libraries and frameworks via Context7, optionally pinned to a verified project and ref.`,
  )
const description = `
Purpose: Get current, accurate documentation for popular libraries, frameworks, and technologies. This tool searches Context7's database of up-to-date documentation and returns relevant content.

**IMPORTANT**: The \`libraryTitle\` parameter should be the exact, official name of the library or framework, not a search query. Think of it as looking up a specific book title in a library catalog.

Correct examples:
- "Next.js" (not "nextjs tutorial" or "how to use nextjs")
- "React" (not "react hooks guide")
- "MongoDB" (not "mongodb database setup")
- "Express.js" (not "express server")

Use cases:
- Getting current API documentation for a library
- Finding usage examples and best practices
- Understanding how to implement specific features
- Checking the latest syntax and methods

The tool will search for the library and return the most relevant documentation content. If a topic is specified, it will focus the results on that specific area.

For a version-specific question, always pass the exact \`ref\` or a versioned \`libraryId\`; version text in the title or topic does not pin the result. Prefer giving the known Context7 project ID with the ref. Confirm \`selection.resolvedRef\` before using returned text as version-specific evidence. A typed gap is not permission to use current docs instead.

Example:
${$getNativeToolCallExampleString({
  toolName,
  inputSchema,
  input: {
    libraryTitle: 'Next.js',
    topic: 'app router',
    max_tokens: 15000,
  },
  endsAgentStep,
})}

${$getNativeToolCallExampleString({
  toolName,
  inputSchema,
  input: {
    libraryTitle: 'Next.js',
    topic: 'routing',
    libraryId: '/vercel/next.js',
    ref: 'v13.5.11',
  },
  endsAgentStep,
})}
`.trim()

export const readDocsParams = {
  toolName,
  endsAgentStep,
  description,
  inputSchema,
  outputSchema: jsonToolResultSchema(
    z.object({
      documentation: z.string(),
      library: z
        .object({
          id: z.string(),
          title: z.string(),
          branch: z.string(),
          lastUpdateDate: z.string(),
          trustScore: z.number().optional(),
          alternatives: z
            .array(
              z.object({
                id: z.string(),
                title: z.string(),
                branch: z.string(),
                trustScore: z.number().optional(),
              }),
            )
            .optional(),
        })
        .optional(),
      selection: context7SelectionSchema.optional().describe(
        'Explicit lookup request, with the verified Context7 endpoint ID/ref only on success. Candidates on failure are leads, not evidence.',
      ),
      errorMessage: z.string().optional(),
      status: z
        .enum([
          'auth_required',
          'rate_limited',
          'timeout',
          'cancelled',
          'network_error',
          'unavailable',
          'invalid_response',
          'invalid_selector',
          'wrong_version',
          'not_found',
        ])
        .optional()
        .describe(
          "Set on failure. Only 'not_found' means Context7 has no docs for the library.",
        ),
      reason: z.string().optional(),
      nextStep: z.string().optional(),
      httpStatus: z.number().optional(),
      retryAfterSeconds: z.number().optional(),
    }),
  ),
} satisfies $ToolParams
