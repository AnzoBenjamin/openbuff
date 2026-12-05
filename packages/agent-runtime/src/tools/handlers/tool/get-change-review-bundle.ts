import type { CodebuffToolHandlerFunction } from '../handler-function-type'
import type {
  ClientToolCall,
  CodebuffToolCall,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'

type ToolName = 'get_change_review_bundle'

export const handleGetChangeReviewBundle = (async ({
  previousToolCallFinished,
  toolCall,
  requestClientToolCall,
}: {
  previousToolCallFinished: Promise<void>
  toolCall: CodebuffToolCall<ToolName>
  requestClientToolCall: (
    toolCall: ClientToolCall<ToolName>,
  ) => Promise<CodebuffToolOutput<ToolName>>
}): Promise<{ output: CodebuffToolOutput<ToolName> }> => {
  const clientToolCall: ClientToolCall<ToolName> = {
    toolName: 'get_change_review_bundle',
    toolCallId: toolCall.toolCallId,
    input: {
      max_chars: toolCall.input.max_chars,
      include_status: toolCall.input.include_status,
      skip_security_scan: toolCall.input.skip_security_scan,
      review_paths: toolCall.input.review_paths,
      expected_head: toolCall.input.expected_head,
      patch_offset: toolCall.input.patch_offset,
    },
  }
  await previousToolCallFinished
  return { output: await requestClientToolCall(clientToolCall) }
}) satisfies CodebuffToolHandlerFunction<ToolName>
