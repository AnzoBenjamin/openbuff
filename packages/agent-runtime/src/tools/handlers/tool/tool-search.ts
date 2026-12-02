import { jsonToolResult } from '@codebuff/common/util/messages'

import { getAvailableToolTiers, stageToolTier } from './base2-tool-disclosure'

import type { CodebuffToolHandlerFunction } from '../handler-function-type'

const normalize = (text: string) =>
  text.trim().replace(/\s+/g, ' ').toLowerCase()

type SearchParams = Pick<
  Parameters<CodebuffToolHandlerFunction<'tool_search'>>[0],
  'agentState' | 'agentTemplate' | 'toolCall'
>

export const handleToolSearch = (async ({
  agentState,
  agentTemplate,
  toolCall,
}: SearchParams): ReturnType<CodebuffToolHandlerFunction<'tool_search'>> => {
  const query = toolCall.input.query?.trim() ?? ''
  const availableTiers = getAvailableToolTiers(agentTemplate)
  if (!availableTiers) {
    return {
      output: jsonToolResult({ status: 'unavailable', query, tiers: [] }),
    }
  }

  const normalizedQuery = normalize(query)
  const includesQuery = (text: string) =>
    normalize(text).includes(normalizedQuery)
  const tiers = availableTiers
    .map((entry) => {
      const entireTier =
        includesQuery(entry.tier) || includesQuery(entry.summary)
      const toolDetails = entireTier
        ? entry.toolDetails
        : entry.toolDetails.filter(
            ({ name, purpose, aliases }) =>
              includesQuery(name) ||
              includesQuery(purpose) ||
              aliases.some(includesQuery),
          )
      return {
        ...entry,
        tools: toolDetails.map(({ name }) => name),
        toolDetails,
      }
    })
    .filter(({ tools }) => tools.length > 0)

  // Match against the mode-filtered catalogue. A unique substring or
  // description match isn't enough to expand the next request's tool set.
  const exact =
    normalizedQuery && toolCall.input.loadIfExact !== false
      ? tiers.flatMap(({ tier, toolDetails }) =>
          toolDetails
            .filter(
              ({ name, aliases }) =>
                normalize(name) === normalizedQuery ||
                aliases.some((alias) => normalize(alias) === normalizedQuery),
            )
            .map(({ name }) => ({ tier, tool: name })),
        )
      : []
  const [match] = exact
  const autoLoaded =
    exact.length === 1 &&
    match &&
    stageToolTier(agentTemplate, agentState, match.tier).available
      ? match
      : undefined

  return {
    output: jsonToolResult({
      status: 'ok',
      query,
      tiers,
      ...(autoLoaded ? { autoLoaded } : {}),
    }),
  }
}) satisfies CodebuffToolHandlerFunction<'tool_search'>
