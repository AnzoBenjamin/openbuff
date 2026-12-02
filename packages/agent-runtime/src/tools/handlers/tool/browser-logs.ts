import { checkBrowserActionPolicy } from '@codebuff/common/tools/browser-policy'

import { isPlanLineage } from '../../plan-mode-guard'

import type { CodebuffToolHandlerFunction } from '../handler-function-type'
import type {
  ClientToolCall,
  CodebuffToolCall,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'
import type { AgentTemplate } from '@codebuff/common/types/agent-template'

export const handleBrowserLogs = (async (params: {
  previousToolCallFinished: Promise<void>
  toolCall: CodebuffToolCall<'browser_logs'>
  agentTemplate: AgentTemplate
  spawnParams?: Record<string, unknown>
  agentState?: {
    agentId: string
    runId?: string
    ancestorRunIds?: string[]
  }
  clientSessionId?: string
  requestClientToolCall: (
    toolCall: ClientToolCall<'browser_logs'>,
  ) => Promise<CodebuffToolOutput<'browser_logs'>>
}): Promise<{
  output: CodebuffToolOutput<'browser_logs'>
}> => {
  const {
    previousToolCallFinished,
    toolCall,
    requestClientToolCall,
    agentTemplate,
    spawnParams,
    agentState,
    clientSessionId,
  } = params

  await previousToolCallFinished
  const refusal = checkBrowserActionPolicy(toolCall.input, {
    interactionPolicy:
      spawnParams && Object.hasOwn(spawnParams, 'interactionPolicy')
        ? spawnParams.interactionPolicy
        : undefined,
    planOnly: isPlanLineage(agentTemplate),
  })
  if (refusal !== undefined) {
    return {
      output: [
        {
          type: 'json',
          value: {
            success: false,
            failure: 'policy_denied',
            action: toolCall.input.type,
            error: refusal,
            logs: [],
          },
        },
      ],
    }
  }

  // Preserve the legacy owner stamp for hosts that consume it. Build it from
  // runtime state only and overwrite any _browserOwner in the action input.
  const parentAgentId = agentState?.agentId ?? agentTemplate.id
  const parentRunId = agentState?.runId ?? parentAgentId
  const rootRunId = agentState?.ancestorRunIds?.[0] ?? parentRunId
  return {
    output: await requestClientToolCall({
      ...toolCall,
      input: {
        ...toolCall.input,
        _browserOwner: {
          clientSessionId: clientSessionId ?? rootRunId,
          rootRunId,
          parentRunId,
          parentAgentId,
        },
      },
    } as ClientToolCall<'browser_logs'>),
  }
}) satisfies CodebuffToolHandlerFunction<'browser_logs'>
