import { getInitialSessionState } from '@codebuff/common/types/session-state'
import { jobRegistry, type Job, type JobEvent } from '@codebuff/common/util/job-registry'

import { handleCheckBackgroundAgent } from '../../tools/handlers/tool/check-background-agent'
import {
  allocateBackgroundAgentJob,
  appendBackgroundAgentChunk,
  attachBackgroundAgentPromise,
} from '../../util/background-agent-jobs'
import { mockFileContext } from '../test-utils'

/** The registry, output codec, cursors and ownership check are all production. */
export async function captureBackgroundAgentPoll(
  end: 'partial' | 'failed' | 'cancelled',
  listen?: (job: Job, event: JobEvent) => void,
) {
  const { mainAgentState } = getInitialSessionState(mockFileContext)
  const clientSessionId = `cli-poll-fixture-${crypto.randomUUID()}`
  const owner = { clientSessionId, rootRunId: mainAgentState.agentId, userInputId: clientSessionId,
    parentRunId: mainAgentState.agentId, parentAgentId: mainAgentState.agentId }
  const unsubscribe = listen ? jobRegistry.subscribeAll((job, event) => {
    if (job.owner.clientSessionId === clientSessionId) listen(job, event)
  }) : undefined
  try {
    const job = allocateBackgroundAgentJob({
      agentType: 'reader', agentName: 'Reader', owner,
    })
    const poll = async (cancel = false) => (await handleCheckBackgroundAgent({
      previousToolCallFinished: Promise.resolve(),
      toolCall: {
        toolName: 'check_background_agent',
        toolCallId: 'poll-fixture',
        input: { jobId: job.jobId, cursor: 0, timeout_seconds: 0, cancel },
      },
      agentState: mainAgentState,
      clientSessionId,
      signal: new AbortController().signal,
    })).output
    appendBackgroundAgentChunk(job.jobId, { type: 'text', payload: 'early and ', timestamp: 1 })
    const running = await poll()
    appendBackgroundAgentChunk(job.jobId, { type: 'text', payload: 'late output', timestamp: 2 })
    if (end === 'cancelled') await poll(true)
    else {
      const result = end === 'failed'
        ? Promise.reject(new Error('Fixture child failed.'))
        : Promise.resolve({
            output: { type: 'structuredOutput', value: { message: 'Fixture partial result.' } },
            agentReceipt: { status: 'partial', errors: [{ message: 'Fixture did not finish all work.' }] },
          })
      attachBackgroundAgentPromise(job, result)
    }
    const settled = await poll()
    return { jobId: job.jobId, running, settled }
  } finally {
    unsubscribe?.()
  }
}
