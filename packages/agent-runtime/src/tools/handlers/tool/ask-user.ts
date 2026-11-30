import { askUserParams } from '@codebuff/common/tools/params/tool/ask-user'
import type { CodebuffToolHandlerFunction } from '../handler-function-type'
import type {
  CodebuffToolCall,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'

type ToolName = 'ask_user'

// Handler for ask_user - delegates to client
export const handleAskUser = (async (params: {
  previousToolCallFinished: Promise<void>
  toolCall: CodebuffToolCall<ToolName>
  requestClientToolCall: (toolCall: any) => Promise<any>
  signal?: AbortSignal
}): Promise<{ output: CodebuffToolOutput<ToolName> }> => {
  const { previousToolCallFinished, toolCall, requestClientToolCall, signal } = params

  const unavailable = (): { output: CodebuffToolOutput<ToolName> } => ({
    output: [{ type: 'json', value: { status: 'unavailable', errorCode: 'ask_user_unavailable', skipped: true, answers: [] } }],
  })
  await previousToolCallFinished
  signal?.throwIfAborted()
  let response: unknown
  try {
    response = await requestClientToolCall(toolCall)
  } catch (error) {
    if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error
    return unavailable()
  }
  signal?.throwIfAborted()
  const parsed = askUserParams.outputSchema.safeParse(response)
  const value = parsed.success && parsed.data.length === 1 ? parsed.data[0]?.value : undefined
  if (!value || value.status === 'unavailable' || value.errorCode) return unavailable()
  const answers = value.answers ?? []
  const validAnswers = answers.length > 0 && new Set(answers.map((answer) => answer.questionIndex)).size === answers.length &&
    answers.every((answer) =>
      Number.isSafeInteger(answer.questionIndex) && answer.questionIndex >= 0 && answer.questionIndex < toolCall.input.questions.length &&
      (typeof answer.selectedOption === 'string' && !!answer.selectedOption.trim() ||
        !!answer.selectedOptions?.some((option) => option.trim()) || typeof answer.otherText === 'string'),
    )
  if (value.skipped === true ? answers.length > 0 : !validAnswers) return unavailable()
  return { output: [{ type: 'json', value }] }
}) satisfies CodebuffToolHandlerFunction<ToolName>
