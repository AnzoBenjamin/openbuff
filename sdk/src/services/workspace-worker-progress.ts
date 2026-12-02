import { z } from 'zod/v4'

import { getInitialAgentState } from '@codebuff/common/types/session-state'
import { redactWireErrorText } from '../serve/event-bridge'

import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { WorkspaceWorkerTerminal } from './workspace-worker-authority'

// A fresh SDK run initializes this root actor before registering the pinned
// run ID. Never select an actor from a provider event or a roster display name.
export const workspaceWorkerRootActorId = getInitialAgentState().agentId
export const workerReadTools = ['read_files', 'list_directory', 'glob', 'end_turn', 'task_completed'] as const
export const workerWriteTools = ['read_files', 'end_turn', 'task_completed', 'edit_transaction'] as const
const knownTools = new Set<string>([...workerReadTools, ...workerWriteTools])
const toolStatuses = ['queued', 'running', 'result returned', 'succeeded', 'failed', 'refused', 'cancelled', 'uncertain'] as const
const toolStatusSchema = z.enum(toolStatuses)
const toolLabel = (tool: string, state: typeof toolStatuses[number]) => `${tool} · ${state}`
const phases = {
  gathering_context: 'Gathering context', planning: 'Planning', editing: 'Editing', reviewing: 'Reviewing',
  validating: 'Validating', summarizing: 'Summarizing', complete: 'Run finishing',
} as const
const phaseLabels = [
  'Run scheduled', 'Run dispatched', 'Cancellation requested', 'Run joined', 'Never dispatched',
  'Cleanup unconfirmed', 'Provider retrying', 'Provider failover', 'Provider recovered', ...Object.values(phases),
] as const
const approvalLabels = ['Edit awaiting approval', 'Edit approved once', 'Edit denied', 'Edit approval interrupted'] as const
const guidanceLabels = ['Guidance queued', 'Guidance applied', 'Guidance not delivered'] as const
const eventBase = { id: z.string().regex(/^[a-f0-9-]{36}:[1-9]\d{0,9}$/) }
export const progressEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...eventBase, kind: z.literal('phase'), label: z.enum(phaseLabels) }),
  z.strictObject({ ...eventBase, kind: z.literal('tool'), label: z.string().max(64).refine((label) => {
    const [name, status, rest] = label.split(' · ')
    return rest === undefined && knownTools.has(name!) && toolStatusSchema.safeParse(status).success
  }), effect: z.enum(['confirmed', 'partial']).optional() }),
  z.strictObject({ ...eventBase, kind: z.literal('approval'), label: z.enum(approvalLabels) }),
  z.strictObject({ ...eventBase, kind: z.literal('guidance'), label: z.enum(guidanceLabels) }),
])
export type WorkspaceWorkerProgressEvent = z.infer<typeof progressEventSchema>
type WithoutId<T> = T extends { id: string } ? Omit<T, 'id'> : never
type EventInput = WithoutId<WorkspaceWorkerProgressEvent>
export const MAX_WORKER_EVENTS = 24
export const workerTerminationSchema = z.enum([
  'completed', 'paused', 'failed', 'cancelled', 'budget_exhausted', 'step_exhausted', 'deadline_exhausted', 'resource_failure', 'cleanup_failure',
])
export const workerExecutionSchema = z.enum(['scheduled', 'running', 'stop-requested', 'joined', 'never-dispatched'])
export const workerLabelSchema = z.string().min(1).max(80).regex(/^[\p{L}\p{M}\p{N} .,:()&+_/-]+$/u)
  .refine((label) => label === label.trim() && !/ {2,}/.test(label))

export function safeWorkspaceWorkerLabel(input: string | undefined, credentials: readonly string[]) {
  if (typeof input !== 'string' || input.length > 512) return undefined
  const label = input.replace(/[\p{Cc}\p{Cf}\p{Z}]/gu, ' ').replace(/\s+/gu, ' ').trim().normalize('NFC')
  // This is operator-supplied metadata, not a model-text preview. Check both
  // forms before clipping; never expose a prefix of a known credential.
  if (redactWireErrorText(input, credentials) !== input || redactWireErrorText(label, credentials) !== label) {
    // The wire sanitizer also removes terminal controls. A safe normalized
    // title is still usable when the original contained only formatting.
    if (redactWireErrorText(label, credentials) !== label || credentials.some((value) => input.includes(value))) return undefined
  }
  if (/(?:\b(?:bearer|token|password|secret|api[_ -]?key)\s*[:=]|\bBearer\s+\S{8,}|(?:sk|ghp|github_pat|xox[baprs])[-_]\S{8,})/i.test(label)) return undefined
  let clipped = ''
  for (const character of label) {
    if (clipped.length + character.length > 80) break
    clipped += character
  }
  clipped = clipped.trimEnd()
  return workerLabelSchema.safeParse(clipped).success ? clipped : undefined
}

export function workerRunReceipt(termination: z.infer<typeof workerTerminationSchema>): WorkspaceWorkerTerminal {
  const outcome = termination === 'completed' ? 'completed' : termination === 'cancelled' ? 'cancelled'
    : termination === 'budget_exhausted' || termination === 'step_exhausted' || termination === 'deadline_exhausted' || termination === 'paused' ? 'partial' : 'failed'
  return { outcome, summary: termination === 'completed' ? 'Run ended normally; task success is not inferred.' : `Run ended: ${termination.replaceAll('_', ' ')}.` }
}

export function createWorkspaceWorkerProgress(runId: string, allowedTools: ReadonlySet<string>, changed: () => void) {
  let execution: z.infer<typeof workerExecutionSchema> = 'scheduled'
  let cleanup: 'confirmed' | 'unconfirmed' | undefined
  let termination: z.infer<typeof workerTerminationSchema> | undefined
  let taskAcceptance: 'accepted' | 'rejected' | 'unknown' | undefined
  let observedAt = Date.now()
  let sequence = 0
  let omittedEvents = 0
  const events: WorkspaceWorkerProgressEvent[] = []
  const calls = new Map<string, { id: string; tool: string; done?: boolean }>()
  const approvals = new Set<string>()
  const guidance = new Set<string>()
  const dirty = () => { observedAt = Date.now(); changed() }
  const add = (event: EventInput) => {
    const id = `${runId}:${++sequence}`
    events.push({ ...event, id })
    if (events.length > MAX_WORKER_EVENTS) {
      const dropped = events.shift()!
      const stale = [...calls].find(([, call]) => call.id === dropped.id)
      if (stale) calls.delete(stale[0])
      guidance.delete(dropped.id)
      omittedEvents++
    }
    dirty()
    return id
  }
  const update = (id: string, event: EventInput) => {
    const index = events.findIndex((item) => item.id === id)
    if (index === -1 || (events[index]!.label === event.label && !('effect' in event))) return
    events[index] = { ...event, id }
    dirty()
  }
  const addPhase = (label: typeof phaseLabels[number]) => {
    if (events.at(-1)?.label !== label) add({ kind: 'phase', label })
  }
  addPhase('Run scheduled')
  return {
    snapshot() {
      return { execution, observedAt, events: events.map((event) => ({ ...event })), omittedEvents,
        blockedOnApproval: approvals.size > 0, ...(cleanup && { cleanup }), ...(termination && { termination }), ...(taskAcceptance && { taskAcceptance }) }
    },
    start() { execution = 'running'; addPhase('Run dispatched') },
    stop() { execution = 'stop-requested'; addPhase('Cancellation requested') },
    settle(result: {
      dispatched: boolean; confirmed: boolean; termination?: z.infer<typeof workerTerminationSchema>; taskAcceptance?: typeof taskAcceptance
    }) {
      for (const id of approvals) update(id, { kind: 'approval', label: 'Edit approval interrupted' })
      for (const id of guidance) update(id, { kind: 'guidance', label: 'Guidance not delivered' })
      approvals.clear(); guidance.clear(); calls.clear()
      cleanup = result.confirmed ? 'confirmed' : 'unconfirmed'
      termination = result.termination
      taskAcceptance = result.taskAcceptance
      execution = result.dispatched ? 'joined' : 'never-dispatched'
      addPhase(result.confirmed ? (result.dispatched ? 'Run joined' : 'Never dispatched') : 'Cleanup unconfirmed')
    },
    event(event: PrintModeEvent) {
      if (execution !== 'running') return
      if ('agentId' in event && event.agentId !== undefined && event.agentId !== workspaceWorkerRootActorId) return
      if (event.type === 'phase') {
        const label = phases[event.phase]
        if (label) addPhase(label)
      } else if (event.type === 'provider_status') {
        if (event.status === 'retrying') addPhase('Provider retrying')
        if (event.status === 'failover') addPhase('Provider failover')
        if (event.status === 'recovered') addPhase('Provider recovered')
      } else if (event.type === 'tool_call' || event.type === 'tool_result' || event.type === 'tool_start') {
        const { toolCallId } = event
        if (typeof toolCallId !== 'string' || toolCallId.length < 1 || toolCallId.length > 256) return
        const prior = calls.get(toolCallId)
        if (prior?.done) return
        if (event.type === 'tool_start') {
          if (prior) update(prior.id, { kind: 'tool', label: toolLabel(prior.tool, 'running') })
          return
        }
        const tool = event.toolName
        if (!knownTools.has(tool) || !allowedTools.has(tool) || event.parentAgentId !== undefined || (prior && prior.tool !== tool)) return
        if (event.type === 'tool_call') {
          if (!prior) calls.set(toolCallId, { id: add({ kind: 'tool', label: toolLabel(tool, event.queued ? 'queued' : 'running') }), tool })
          return
        }
        const outcome = event.actionOutcome
        if (outcome && (outcome.runId !== runId || outcome.actionId !== toolCallId || outcome.toolName !== tool)) return
        const status = outcome ? toolStatusSchema.safeParse(outcome.outcome) : undefined
        const effect = outcome?.effect?.status
        const facts = { kind: 'tool' as const, label: toolLabel(tool, status?.success ? status.data : 'result returned'),
          ...(effect === 'confirmed' || effect === 'partial' ? { effect } : {}) }
        // A result with neither a matching call nor exact actor / run evidence
        // is not attributable. Never classify arbitrary tool output as success.
        if (prior) { prior.done = true; update(prior.id, facts) }
        else if (outcome && event.agentId === workspaceWorkerRootActorId) calls.set(toolCallId, { id: add(facts), tool, done: true })
      }
    },
    openApproval() {
      if (execution !== 'running' || approvals.size >= 8) return undefined
      const id = add({ kind: 'approval', label: 'Edit awaiting approval' })
      approvals.add(id)
      return id
    },
    answerApproval(id: string, verdict: 'allowed' | 'denied' | 'interrupted') {
      if (!approvals.delete(id)) return
      update(id, { kind: 'approval', label: verdict === 'allowed' ? 'Edit approved once' : verdict === 'denied' ? 'Edit denied' : 'Edit approval interrupted' })
      dirty()
    },
    queueGuidance() { const id = add({ kind: 'guidance', label: 'Guidance queued' }); guidance.add(id); return id },
    answerGuidance(id: string, applied: boolean) {
      if (guidance.delete(id)) update(id, { kind: 'guidance', label: applied ? 'Guidance applied' : 'Guidance not delivered' })
    },
  }
}
