import { jsonToolResult } from '@codebuff/common/util/messages'

import { stageToolTier } from './base2-tool-disclosure'

import type { CodebuffToolHandlerFunction } from '../handler-function-type'

type LoadParams = Pick<
  Parameters<CodebuffToolHandlerFunction<'tool_load'>>[0],
  'agentState' | 'agentTemplate' | 'toolCall'
>

export const handleToolLoad = (async ({
  agentState,
  agentTemplate,
  toolCall,
}: LoadParams) => {
  return {
    output: jsonToolResult(
      stageToolTier(agentTemplate, agentState, toolCall.input.tier),
    ),
  }
}) satisfies CodebuffToolHandlerFunction<'tool_load'>
