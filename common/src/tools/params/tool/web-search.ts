import z from 'zod/v4'

import { webArtifactSchema } from '../../../types/browser-evidence'
export {
  webArtifactSchema,
  type WebArtifact,
} from '../../../types/browser-evidence'

import { $getNativeToolCallExampleString, jsonToolResultSchema } from '../utils'

import type { $ToolParams } from '../../constants'

const toolName = 'web_search'
const endsAgentStep = true

export const researchBackendSchema = z.enum(['auto', 'agent-browser', 'search'])

const publicUrl = z.string().max(4096).url()
const tabId = z.string().regex(/^t[1-9]\d{0,8}$/)
export const browserResearchActionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('open'), url: publicUrl }),
  z.strictObject({ type: z.literal('read') }),
  z.strictObject({ type: z.literal('snapshot') }),
  z.strictObject({
    type: z.literal('wait_for_text'),
    text: z.string().min(1).max(500),
  }),
  z.strictObject({
    type: z.literal('follow'),
    snapshotId: z.string().uuid(),
    ref: z.string().regex(/^@?e[1-9]\d{0,8}$/),
  }),
  z.strictObject({ type: z.literal('tabs') }),
  z.strictObject({ type: z.literal('new_tab'), url: publicUrl }),
  z.strictObject({ type: z.literal('switch_tab'), tab: tabId }),
  z.strictObject({ type: z.literal('screenshot') }),
  z.strictObject({ type: z.literal('pdf') }),
])
export type BrowserResearchAction = z.infer<typeof browserResearchActionSchema>

export const webSourceObservationSchema = z.object({
  sourceId: z.string(),
  url: z.string().url(),
  title: z.string(),
  observedAt: z.string(),
  excerpt: z.string(),
  textSha256: z.string(),
  coverage: z.enum(['complete', 'partial']),
  backend: z.enum(['agent-browser', 'search']),
  artifact: webArtifactSchema.optional(),
})
export type WebSourceObservation = z.infer<typeof webSourceObservationSchema>

export const browserResearchResultSchema = z.object({
  backend: z.literal('agent-browser'),
  status: z.enum([
    'ok',
    'partial',
    'blocked',
    'error',
    'unavailable',
    'denied',
    'cancelled',
  ]),
  errorMessage: z.string().optional(),
  retryAfterSeconds: z.number().optional(),
  url: z.string().optional(),
  title: z.string().optional(),
  result: z.string().optional(),
  source: webSourceObservationSchema.optional(),
  cached: z.boolean().optional(),
  snapshotId: z.string().optional(),
  links: z
    .array(
      z.object({
        href: z.string(),
        text: z.string(),
        ref: z.string().optional(),
      }),
    )
    .optional(),
  tabs: z
    .array(
      z.object({
        id: tabId,
        url: z.string(),
        title: z.string(),
        active: z.boolean(),
      }),
    )
    .optional(),
  artifact: webArtifactSchema.optional(),
  artifactError: z.string().optional(),
})
export type BrowserResearchResult = z.infer<typeof browserResearchResultSchema>

const inputSchema = z
  .object({
    query: z
      .string()
      .optional()
      .describe('A search query to discover potential sources.'),
    url: publicUrl.optional().describe('A specific document URL to read.'),
    depth: z
      .enum(['standard', 'deep'])
      .optional()
      .default('standard')
      .describe('Search depth. Ignored for document URLs.'),
    include_links: z
      .boolean()
      .optional()
      .default(true)
      .describe('Include links when fetching a static HTML document.'),
    max_links: z.number().int().min(1).max(100).optional().default(40),
    browser: browserResearchActionSchema
      .optional()
      .describe(
        'A read-only rendered browser action for researcher-web. Do not combine with query or url.',
      ),
    documentMode: z
      .enum(['auto', 'direct'])
      .optional()
      .describe(
        'For a URL: auto follows the selected researcher backend; direct reads a static document when the browser is not required.',
      ),
    refresh: z
      .boolean()
      .optional()
      .describe(
        'For a URL: retrieve fresh content instead of reusing a run-local observation.',
      ),
  })
  .refine((input) => !input.browser || (!input.url && !input.query), {
    message: 'Use one browser action, URL, or query per call.',
  })
  .describe(
    'Search the web, fetch a public document, or inspect a rendered page using researcher-web.',
  )

const description = `
Search for potential sources with \`query\`, or read a specific public document with \`url\`. Search snippets are discovery leads, not retrieved source evidence. In a static read, follow worthwhile links with another URL call. Static reads can fetch raw GitHub READMEs for repository URLs.

For researcher-web:
- A URL uses the selected backend (auto prefers the managed browser). Use \`documentMode: "direct"\` to read a static document when the browser is not required. Use \`refresh: true\` to bypass the cache.
- For dynamic pages, use \`browser: {type: "open", url}\`, optionally \`wait_for_text\` with the expected text, then \`read\` for article content. A URL result may be cached without navigating the active tab; use \`open\` when tab state matters.
- \`snapshot\` shows current links with refs and a snapshotId; use both with \`follow\` to navigate to a link. Refresh the snapshot after navigation or tab changes. Snapshots aren't the article text.
- \`tabs\`, \`new_tab\` with a URL, and \`switch_tab\` with a tab ID manage the private research tabs. \`screenshot\` and \`pdf\` return artifact receipts if the bytes were retained.
- Cite final URLs from retrieved source observations. Blocked or unavailable pages are not evidence, and partial observations establish only the visible excerpt.

Examples:
${$getNativeToolCallExampleString({ toolName, inputSchema, input: { query: 'Bun test runner configuration', depth: 'standard' }, endsAgentStep })}

${$getNativeToolCallExampleString({ toolName, inputSchema, input: { url: 'https://bun.com/docs/test', documentMode: 'direct' }, endsAgentStep })}
`.trim()

const webResult = z.union([
  browserResearchResultSchema,
  z.object({
    result: z.string(),
    links: z.array(z.object({ href: z.string(), text: z.string() })).optional(),
    backend: z.literal('search').optional(),
    fallbackReason: z.string().optional(),
    source: webSourceObservationSchema.optional(),
    cached: z.boolean().optional(),
  }),
  z.object({
    resultOmittedForLength: z.literal(true),
    resultExcerpt: z.string().optional(),
    links: z
      .array(z.object({ href: z.string(), text: z.string() }))
      .max(5)
      .optional(),
  }),
  z.object({
    errorMessage: z.string(),
    status: z
      .enum(['blocked', 'error', 'no_results', 'unavailable'])
      .optional(),
    reason: z.string().optional(),
    nextStep: z.string().optional(),
    retryAfterSeconds: z.number().optional(),
    backend: z.literal('search').optional(),
    fallbackReason: z.string().optional(),
  }),
])

export const webSearchParams = {
  toolName,
  endsAgentStep,
  description,
  inputSchema,
  outputSchema: z.union([
    jsonToolResultSchema(webResult),
    z.tuple([
      z.object({ type: z.literal('json'), value: browserResearchResultSchema }),
      z.object({
        type: z.literal('media'),
        mediaType: z.literal('image/png'),
        data: z.string(),
      }),
    ]),
  ]),
} satisfies $ToolParams
