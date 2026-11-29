import { redactWireErrorText } from '../serve/event-bridge'
import { projectRunOutcomes } from '../run-state'

import type { RunState } from '../run-state'
import type { CoordinationPort } from './coordination-session'
import type {
  CoordinationTaskCommand,
  CoordinationTaskRun,
} from '@codebuff/common/types/coordination-tasks'

export type CoordinationTaskCustody = Readonly<{ id: string; token: string }>
type Finish = Extract<CoordinationTaskCommand, { action: 'finish' }>

function refused(
  message: string,
  state?: RunState,
  cancelled = false,
): RunState {
  return projectRunOutcomes(
    { ...state, output: { type: 'error', message } },
    {
      runOutcome: {
        termination: cancelled ? 'cancelled' : 'failed',
        cause: { code: 'coordination_task_unavailable', message },
      },
      taskAcceptance: { status: 'unknown' },
    },
  )
}

function terminalReport(
  state: RunState,
  credentials: readonly string[],
): Pick<Finish, 'outcome' | 'summary'> {
  const outcome = (() => {
    switch (state.runOutcome?.termination) {
      case 'completed':
        return 'completed'
      case 'cancelled':
        return 'cancelled'
      case 'step_exhausted':
      case 'budget_exhausted':
        return 'partial'
      default:
        return state.runOutcome || state.output.type === 'error'
          ? 'failed'
          : 'completed'
    }
  })()
  // Local SDK output is an array of assistant/tool messages; some backends
  // expose a flat text-part array instead. Never forward tool or reasoning.
  const answer =
    state.output.type === 'lastMessage'
      ? state.output.value
          .flatMap((entry) => {
            if (entry === null || typeof entry !== 'object') return []
            if (entry.type === 'text' && typeof entry.text === 'string')
              return [entry.text]
            if (entry.role !== 'assistant' || !Array.isArray(entry.content))
              return []
            return entry.content.flatMap(
              (part: { type?: string; text?: string }) =>
                part.type === 'text' && typeof part.text === 'string'
                  ? [part.text]
                  : [],
            )
          })
          .join('\n')
      : ''
  const report =
    outcome === 'completed' && answer
      ? answer
      : typeof state.runOutcome?.cause?.message === 'string'
        ? state.runOutcome.cause.message
        : state.output.type === 'error'
          ? state.output.message
          : 'Structured result available in the worker session.'
  // Redact before bounding so a secret cut at the summary boundary is not leaked.
  const sanitized = redactWireErrorText(report, credentials).trim()
  return {
    outcome,
    summary:
      sanitized.length > 768
        ? `${sanitized.slice(0, 767)}…`
        : sanitized || `Task ${outcome}.`,
  }
}

/** Claim exactly one worker execution. Only an operator/host may call this, not the model. */
export async function runAssignedCoordinationTask(input: {
  id: string
  port?: CoordinationPort
  signal?: AbortSignal
  credentials?: readonly string[]
  execute(
    task: CoordinationTaskRun & CoordinationTaskCustody,
    signal: AbortSignal,
  ): Promise<RunState>
}): Promise<RunState> {
  const { id, port, signal } = input
  if (!port?.durable)
    return refused(
      'This assignment requires an owned durable coordination session.',
    )
  if (signal?.aborted)
    return refused('Assignment start was cancelled.', undefined, true)

  const ask = (
    command: CoordinationTaskCommand,
    callerSignal?: AbortSignal,
  ) => {
    const timeout = AbortSignal.timeout(5_000)
    return port.control(
      { op: 'task', command },
      callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout,
    )
  }
  let task: CoordinationTaskRun | undefined
  try {
    const claimed = await ask({ action: 'claim', id }, signal)
    if (claimed.status === 'ok') task = claimed.taskRun
  } catch {
    return refused(
      'Assignment admission is unavailable. Check its current status before starting again.',
      undefined,
      signal?.aborted,
    )
  }
  if (!task)
    return refused(
      'Assignment is not accepted by this worker, is already running, or was withdrawn.',
    )

  const controller = new AbortController()
  const lifetime = signal
    ? AbortSignal.any([controller.signal, signal])
    : controller.signal
  const checkOwnership = async () => {
    if (lifetime.aborted) return
    try {
      const reply = await ask({ action: 'status', id }, lifetime)
      if (reply.status !== 'ok' || reply.task?.status !== 'running')
        controller.abort()
    } catch {
      // Loss of the task authority must not permit unmonitored execution.
      controller.abort()
    }
  }
  let checking = false
  let changed = false
  let finished = false
  const observe = () => {
    if (finished || lifetime.aborted) return
    changed = true
    if (checking) return
    checking = true
    void (async () => {
      while (changed && !finished && !lifetime.aborted) {
        changed = false
        await checkOwnership()
      }
    })().finally(() => {
      checking = false
    })
  }

  let result: RunState
  let unsubscribe: (() => void) | undefined
  try {
    unsubscribe = port.subscribe(observe)
    await checkOwnership()
    result = lifetime.aborted
      ? refused('Assignment was withdrawn before execution.', undefined, true)
      : await input.execute({ id, ...task }, lifetime)
  } catch {
    result = refused(
      lifetime.aborted
        ? 'Assignment was cancelled.'
        : 'Worker execution failed before a receipt was available.',
      undefined,
      lifetime.aborted,
    )
  } finally {
    finished = true
    unsubscribe?.()
  }

  const report = terminalReport(result, input.credentials ?? [])
  const command: Finish = { action: 'finish', id, token: task.token, ...report }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const reply = await ask(command)
      if (reply.status === 'ok') return result
      if (reply.status === 'denied' || reply.status === 'unavailable') break
    } catch {
      // Retry a possible acknowledged-but-lost write with the exact same proof and receipt.
    }
    if (attempt < 2)
      await new Promise<void>((resolve) =>
        setTimeout(resolve, 50 * 2 ** attempt),
      )
  }
  return refused(
    'The worker stopped, but its task receipt could not be confirmed. Check the task before repeating any work.',
    result,
  )
}
