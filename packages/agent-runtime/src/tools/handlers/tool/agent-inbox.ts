import { agentInboxInputSchema } from '@codebuff/common/tools/params/tool/agent-inbox'

import type { CodebuffToolHandlerFunction } from '../handler-function-type'

export const handleAgentInbox: CodebuffToolHandlerFunction<
  'agent_inbox'
> = async ({
  toolCall,
  previousToolCallFinished,
  agentMailbox,
  agentState,
  runId,
  signal,
}) => {
  await previousToolCallFinished
  signal.throwIfAborted()
  const parsed = agentInboxInputSchema.safeParse(toolCall.input)
  if (!parsed.success)
    return {
      output: [
        {
          type: 'json',
          value: {
            status: 'unavailable',
            errorMessage: 'Invalid inbox operation.',
          },
        },
      ],
    }
  const reply = await agentMailbox?.({
    op: 'tool',
    actor: {
      agentId: agentState.agentId,
      runId,
      rootRunId: agentState.ancestorRunIds[0] ?? runId,
    },
    actionId: toolCall.toolCallId,
    input: parsed.data,
    signal,
  })
  const value = reply?.toolReply
  return {
    output: [
      {
        type: 'json',
        value: value
          ? {
              status: value.status,
              ...(value.id ? { id: value.id } : {}),
              ...(value.task ? { task: value.task } : {}),
              ...(value.tasks ? { tasks: [...value.tasks] } : {}),
              ...(value.workspace ? { workspace: value.workspace } : {}),
              ...(value.managedTask !== undefined ? { managedTask: value.managedTask } : {}),
              ...(value.nextAfter ? { nextAfter: value.nextAfter } : {}),
              ...(value.errorMessage
                ? { errorMessage: value.errorMessage }
                : {}),
              ...(value.targets ? { targets: [...value.targets] } : {}),
              ...(value.pendingJobs
                ? { pendingJobs: [...value.pendingJobs] }
                : {}),
            }
          : {
              status: 'unavailable',
              errorMessage: 'This agent has no coordination inbox.',
            },
      },
    ],
  }
}
