import { RequestError } from '@agentclientprotocol/sdk'
import {
  ACTIVITY_MAX_ACTORS,
  ACTIVITY_MAX_CALL_DETAIL,
  ACTIVITY_MAX_CALLS_PER_ACTOR,
  ACTIVITY_MAX_LIVE_RETAINED_TURNS,
  ACTIVITY_MAX_OUTPUT,
  ACTIVITY_MAX_RECENT_TURNS,
  ACTIVITY_MAX_TASK,
  ACTIVITY_MAX_THINKING,
  type ServedActivity,
  type ServedActivityReply,
  type ServedActivityTool,
} from '@codebuff/common/types/served-activity'
import { classifyActionOutput } from '@codebuff/common/util/action-outcomes'

import {
  readDetachedWorkers,
  sendGuardedRunSteering,
  watchRunSteering,
  type RunSteering,
  type RunSteeringGuard,
} from '../run-steering'
import { redactServedText } from './conversation-checkpoint'
import { isSensitivePath, printModeToSessionUpdates } from './event-bridge'
import { OutboundHoldback } from './outbound'

import type { PrintModeEvent, PrintModeStart } from '@codebuff/common/types/print-mode'

type Turn = NonNullable<ServedActivity['turn']>
type Actor = Turn['actors'][number]
type Call = { actor: Capture; tool: ServedActivityTool; withholdResult: boolean }
type Capture = Omit<Actor, 'tools'> & { detached?: boolean; calls: Map<string, Call> }
type ActivityTurn = Omit<Turn, 'actors'> & {
  byId: Map<string, Capture>
  calls: Map<string, Call>
  steering?: RunSteering
  stopWatching?: () => void
  outputChars: number
}
const ROOT = 'root'
// The execution ID of the SDK's served root (the print 'start' event instead
// carries the agent template type). Never infer this from an unknown tool ID.
const SDK_ROOT = 'main-agent'
const TEXT_BUDGET = 40 * 1024
const TASK_BUDGET = 16 * 1024
const TOOL_BUDGET = 32 * 1024
const MAX_TURN_CALLS = 48
const ACTIVITY_INTERVAL_MS = 60
const privateTools = new Set([
  'agent_inbox', 'ask_user', 'check_background_agent', 'check_job', 'read_logs',
  'spawn_agents', 'spawn_agent_inline', 'list_jobs', 'end_turn',
])

// The existing ACP sink accepts PrintModeEvent. This host-only extension is
// passed directly to that sink, not to print-mode or ACP notification handlers.
export function observeActivityPrompt(event: (event: PrintModeEvent) => void, task: string) {
  const observation: PrintModeStart & { activityTask: string } = {
    type: 'start', messageHistoryLength: 0, activityTask: task,
  }
  event(observation)
}

/** Work only on bounded plain data; never serialize a live resource/getter.
 * Omit sensitive-path payloads, including nested selectors/actions, entirely.
 */
function projectValue(value: unknown, credentials: readonly string[]) {
  const limit = new Error('Activity detail unavailable')
  let nodes = 768
  let chars = 64 * 1024
  const text = (value: string) => {
    chars -= value.length
    if (chars < 0) throw limit
    const safe = redactServedText(value, credentials)
    chars -= Math.max(0, safe.length - value.length)
    if (chars < 0) throw limit
    return safe
  }
  function visit(value: unknown, depth: number, key?: string): unknown {
    if (--nodes < 0 || depth > 12) throw limit
    if (typeof value === 'string') {
      if (value.length > chars || isSensitivePath(value) ||
          (key === 'command' && value.split(/[\s"'`;&|<>()]+/).some(isSensitivePath)))
        throw limit
      return text(value)
    }
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return value
    if (Array.isArray(value)) {
      if (value.length > nodes) throw limit
      return value.map((part) => visit(part, depth + 1))
    }
    if (!value || typeof value !== 'object') throw limit
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) throw limit
    const copy: Record<string, unknown> = Object.create(null)
    for (const key in value) {
      const property = Object.getOwnPropertyDescriptor(value, key)
      if (!property) continue
      if (!('value' in property)) throw limit
      if (isSensitivePath(key)) throw limit
      if (property.value !== undefined) copy[text(key)] = visit(property.value, depth + 1, key)
    }
    return copy
  }
  try { return { value: visit(value, 0) } } catch { return undefined }
}

function capture(id: string, agentType: string, label: string, parent?: string): Capture {
  return { id, agentType, label, parent, status: 'running', steerable: false, text: '',
    truncated: false, calls: new Map() }
}

/** Owner-only projection, independent of ACP notifications and linked mailboxes. */
export class ServedActorActivity {
  readonly #credentials: string[]
  readonly #holdback = new OutboundHoldback()
  readonly #thoughts = new OutboundHoldback()
  readonly #waiters = new Set<() => void>()
  readonly #retained = new Map<string, ActivityTurn>()
  #turn?: ActivityTurn
  #omittedRetained = false
  #ordinal = 0
  #revision = 0
  #timer?: ReturnType<typeof setTimeout>

  constructor(credentials: readonly string[] = []) {
    this.#credentials = [...credentials]
  }

  start(turnId: string, steering: RunSteering, agentLabel = 'Orchestrator') {
    this.#trimRetained()
    const live = [...this.#retained.values()].filter((turn) => turn.steering).length +
      Number(!!this.#turn?.steering && [...this.#turn.byId.values()].some(
        (actor) => actor.detached && actor.status === 'running',
      ))
    // Called before the prompt handler/turn reservation. No new workflow is
    // admitted if its predecessor would push an exact live target off wire.
    if (live > ACTIVITY_MAX_LIVE_RETAINED_TURNS)
      throw new RequestError(-32600, 'Activity capacity reached. Join or stop a detached worker before starting another turn.', {
        'openbuff.dev': { code: 'activity_capacity' },
      })
    if (this.#turn?.running) this.finish(this.#turn.id, 'failed')
    if (this.#turn) this.#retained.set(this.#turn.id, this.#turn)
    const root = capture(ROOT, 'orchestrator', this.#safe(agentLabel, 128) || 'Orchestrator')
    this.#turn = {
      id: turnId, ordinal: ++this.#ordinal, running: true,
      byId: new Map([[ROOT, root]]), calls: new Map(),
      steering, outputChars: 0, omittedActors: false,
      stopWatching: watchRunSteering(steering, () => this.#changed(false)),
    }
    this.#trimRetained()
    this.#changed(true)
  }

  #find(turnId: string) {
    return this.#turn?.id === turnId ? this.#turn : this.#retained.get(turnId)
  }

  #key(id: string | undefined): id is string {
    return !!id && id.length <= 256 && !/[\u0000-\u001f\u007f]/.test(id) && this.#safe(id, 256) === id
  }

  #actor(turn: ActivityTurn, id?: string, parent?: string) {
    if (parent !== undefined && (id === undefined || id === ROOT || id === SDK_ROOT)) return undefined
    return turn.byId.get(id === undefined || id === SDK_ROOT ? ROOT : id)
  }

  #depth(turn: ActivityTurn, actor: Capture): number | undefined {
    const visited = new Set<string>()
    let cursor: Capture | undefined = actor
    while (cursor && !visited.has(cursor.id)) {
      if (cursor.id === ROOT) return visited.size
      visited.add(cursor.id)
      if (!cursor.parent) return undefined
      cursor = this.#actor(turn, cursor.parent)
    }
    return undefined
  }

  #add(turn: ActivityTurn, actor: Capture) {
    if (turn.byId.size >= ACTIVITY_MAX_ACTORS) {
      // A long run can cycle through hundreds of completed actors. History
      // never gets an active actor's place; known live detached workers also
      // have priority over an already-saturated foreground roster.
      const candidates = [...turn.byId.values()].filter((entry) => entry.id !== ROOT)
      const victim = candidates.find((entry) => entry.status !== 'running') ??
        (actor.detached ? candidates.find((entry) => !entry.detached) : undefined)
      turn.omittedActors = true
      if (!victim) return undefined
      this.#flush(turn, victim, false)
      turn.outputChars -= victim.text.length + (victim.thinking?.length ?? 0)
      for (const call of victim.calls.values()) this.#dropCall(turn, call)
      turn.byId.delete(victim.id)
    }
    turn.byId.set(actor.id, actor)
    return actor
  }

  #syncDetached(turn: ActivityTurn) {
    if (!turn.steering) return
    const workers = readDetachedWorkers(turn.steering)
    for (const worker of workers) {
      if (!this.#key(worker.agentId) || worker.agentId === ROOT || worker.agentId === SDK_ROOT) continue
      let actor = turn.byId.get(worker.agentId)
      if (!actor) {
        if (!worker.active) continue
        actor = this.#add(turn, {
          ...capture(worker.agentId, this.#safe(worker.agentType, 128) || 'worker',
            this.#safe(worker.label, 128) || 'Worker', this.#key(worker.parentAgentId) ? worker.parentAgentId : undefined),
          detached: true,
        })
      }
      if (!actor) continue
      actor.detached = true
      actor.status = worker.outcome ?? (worker.active ? 'running' : 'interrupted')
      if (!worker.active) this.#settleActor(turn, actor)
    }
    if (!turn.running && !workers.some((worker) => worker.active)) {
      turn.stopWatching?.()
      turn.stopWatching = undefined
      turn.steering = undefined
    }
  }

  #trimRetained() {
    if (this.#turn) this.#syncDetached(this.#turn)
    const completed: ActivityTurn[] = []
    for (const turn of this.#retained.values()) {
      this.#syncDetached(turn)
      if (!turn.steering) completed.push(turn)
    }
    for (const old of completed.slice(0, Math.max(0, completed.length - (ACTIVITY_MAX_RECENT_TURNS - 1)))) {
      this.#retained.delete(old.id)
      this.#omittedRetained = true
    }
  }

  #canAddress(turn: ActivityTurn, id?: string): boolean {
    if (!turn.steering || id === ROOT || id === SDK_ROOT) return false
    const foreground = this.#turn === turn && turn.running
    if (id === undefined) return foreground && turn.steering.canSend()
    const actor = turn.byId.get(id)
    return !!actor && actor.status === 'running' && (foreground || actor.detached === true) &&
      turn.steering.canSend(id)
  }

  event(turnId: string, event: PrintModeEvent) {
    const turn = this.#find(turnId)
    if (!turn || !turn.steering) return
    if (event.type === 'start') {
      if (!turn.running) return
      if (this.#key(event.agentId)) turn.byId.get(ROOT)!.agentType = event.agentId
      if ('activityTask' in event && typeof event.activityTask === 'string')
        this.#setTask(turn.byId.get(ROOT)!, event.activityTask)
      this.#changed(false)
      return
    }
    if (event.type === 'reasoning_delta') {
      // Nested in-process forwarders can overwrite agentId with the outer
      // worker. Refuse to attribute reasoning if its ancestry disagrees.
      const actor = this.#actor(turn, event.agentId)
      if (actor && this.#depth(turn, actor) === event.ancestorRunIds.length)
        this.#stream(turn, event.text, event.agentId, true)
      return
    }
    if (event.type === 'text') {
      this.#stream(turn, event.text, event.agentId, false)
      return
    }
    if (event.type === 'tool_call' || event.type === 'tool_result') {
      this.#toolEvent(turn, event)
      return
    }
    if (event.type !== 'subagent_start' && event.type !== 'subagent_finish') return
    if (!this.#key(event.agentId) || event.agentId === ROOT || event.agentId === SDK_ROOT) return
    this.#syncDetached(turn)
    let actor = turn.byId.get(event.agentId)
    if (!turn.running && !actor?.detached) return
    if (!actor) actor = this.#add(turn, capture(
      event.agentId, this.#safe(event.agentType, 128) || 'worker',
      this.#safe(event.displayName, 128) || 'Worker',
    ))
    if (actor) {
      if (event.type === 'subagent_start')
        actor.parent = this.#key(event.parentAgentId) ? event.parentAgentId : ROOT
      if (event.prompt !== undefined) this.#setTask(actor, event.prompt)
      if (event.type === 'subagent_finish') {
        const termination = event.runOutcome?.termination
        actor.status = termination === 'cancelled' ? 'cancelled'
          : event.error || (termination && termination !== 'completed') ? 'failed' : 'completed'
        this.#settleActor(turn, actor)
        if (event.error) this.#append(turn, actor, `\n${this.#safe(event.error, 1024)}`, false)
      }
    }
    this.#changed(true)
  }

  #setTask(actor: Capture, task: string) {
    const redacted = redactServedText(task, this.#credentials)
    actor.task = redacted.slice(0, ACTIVITY_MAX_TASK)
    actor.taskTruncated = redacted.length > actor.task.length || undefined
  }

  #dropCall(turn: ActivityTurn, call: Call) {
    turn.calls.delete(JSON.stringify([call.actor.id, call.tool.id]))
    call.actor.calls.delete(call.tool.id)
    call.actor.toolsOmitted = true
  }

  #toolEvent(turn: ActivityTurn, event: Extract<PrintModeEvent, { type: 'tool_call' | 'tool_result' }>) {
    const actor = this.#actor(turn, event.agentId, event.parentAgentId)
    if (!actor || actor.status !== 'running' || (!turn.running && !actor.detached)) return
    const existing = actor.calls.get(event.toolCallId)
    if (event.type === 'tool_call') {
      if (existing) return
      if (event.includeToolCall === false || privateTools.has(event.toolName) ||
          !this.#key(event.toolCallId) || !this.#key(event.toolName)) {
        actor.toolsOmitted = true
      } else {
        if (actor.calls.size >= ACTIVITY_MAX_CALLS_PER_ACTOR)
          this.#dropCall(turn, actor.calls.values().next().value!)
        if (turn.calls.size >= MAX_TURN_CALLS)
          this.#dropCall(turn, turn.calls.values().next().value!)
        const safe = projectValue(event.input, this.#credentials)
        const args = safe && JSON.stringify(safe.value, null, 2)
        const call: Call = { actor, withholdResult: !safe, tool: {
          id: event.toolCallId, name: event.toolName, state: 'pending',
          args: args?.slice(0, ACTIVITY_MAX_CALL_DETAIL),
          omitted: !args || args.length > ACTIVITY_MAX_CALL_DETAIL || undefined,
        } }
        actor.calls.set(event.toolCallId, call)
        turn.calls.set(JSON.stringify([actor.id, event.toolCallId]), call)
      }
    } else if (existing?.tool.name === event.toolName && existing.tool.state === 'pending') {
      // Result-only or unbound tool_start events cannot name an exact call.
      // Reuse the normal result projection on a private copy ONLY. The real
      // child result still goes through GV-16 in the regular bridge path.
      const { tool } = existing
      const outcome = event.actionOutcome ?? classifyActionOutput(event.toolName, event.output)
      tool.state = outcome.outcome === 'succeeded' ? 'completed' : 'failed'
      const parts = event.output.filter((part) => part.type === 'json')
      const safe = !existing.withholdResult && projectValue(parts, this.#credentials)
      const [update] = safe ? printModeToSessionUpdates({
        ...event, parentAgentId: undefined, browserEvidence: undefined,
        output: safe.value as typeof event.output,
      }, { sessionId: turn.id, runId: undefined, eventsMode: 'acp', projectRoot: '', toolKind: () => 'other' }) : []
      const payload = update as { content?: { type: string; content?: { type: string; text?: string } }[] } | undefined
      const result = payload?.content?.flatMap((entry) => entry.type === 'content' && entry.content?.type === 'text'
        ? [entry.content.text ?? ''] : []).join('\n')
      tool.result = result?.slice(0, ACTIVITY_MAX_CALL_DETAIL)
      tool.omitted ||= !result || result.length > ACTIVITY_MAX_CALL_DETAIL || parts.length < event.output.length || undefined
    } else if (!existing) {
      actor.toolsOmitted = true
    }
    this.#changed(false)
  }

  text(turnId: string, chunk: string, agentId?: string) {
    const turn = this.#find(turnId)
    if (!turn?.steering) return
    if (agentId !== undefined && !this.#actor(turn, agentId)) this.#syncDetached(turn)
    this.#stream(turn, chunk, agentId, false)
  }

  #stream(turn: ActivityTurn, chunk: string, agentId: string | undefined, thinking: boolean) {
    const actor = this.#actor(turn, agentId)
    if (!chunk || !actor || actor.status !== 'running' || (!turn.running && !actor.detached)) return
    const holdback = thinking ? this.#thoughts : this.#holdback
    this.#append(turn, actor, holdback.push(turn.id, actor.id, chunk, this.#credentials, Date.now()).join(''), thinking)
    this.#changed(false)
  }

  #append(turn: ActivityTurn, actor: Capture, text: string, thinking: boolean) {
    if (!text) return
    const current = (thinking ? actor.thinking : actor.text) ?? ''
    const next = current + text
    const limit = Math.min(thinking ? ACTIVITY_MAX_THINKING : ACTIVITY_MAX_OUTPUT,
      Math.max(0, TEXT_BUDGET - turn.outputChars + current.length))
    const captured = limit ? next.slice(-limit) : ''
    turn.outputChars += captured.length - current.length
    if (thinking) {
      actor.thinking = captured
      actor.thinkingTruncated ||= captured.length !== next.length
    } else {
      actor.text = captured
      actor.truncated ||= captured.length !== next.length
    }
  }

  #flush(turn: ActivityTurn, actor: Capture, stillRunning: boolean) {
    const method = stillRunning ? 'flushSafePrefix' : 'flush'
    this.#append(turn, actor, this.#holdback[method](turn.id, actor.id).join(''), false)
    this.#append(turn, actor, this.#thoughts[method](turn.id, actor.id).join(''), true)
  }

  #settleActor(turn: ActivityTurn, actor: Capture) {
    this.#flush(turn, actor, false)
    for (const { tool } of actor.calls.values()) if (tool.state === 'pending') tool.state = 'interrupted'
  }

  finish(turnId: string, status: 'completed' | 'cancelled' | 'failed') {
    const turn = this.#turn
    if (!turn?.running || turn.id !== turnId) return
    this.#syncDetached(turn)
    for (const actor of turn.byId.values()) {
      if (actor.detached && actor.status === 'running') this.#flush(turn, actor, true)
      else {
        if (actor.status === 'running') actor.status = actor.id === ROOT ? status : 'interrupted'
        this.#settleActor(turn, actor)
      }
    }
    turn.running = false
    this.#trimRetained()
    this.#changed(true)
  }

  #project(turn: ActivityTurn): Turn {
    let textLeft = TEXT_BUDGET
    let taskLeft = TASK_BUDGET
    let toolLeft = TOOL_BUDGET
    const actors = [...turn.byId.values()]
    // Prioritize the root and live actors when projecting optional bodies.
    const priority = actors.toSorted((a, b) =>
      Number(b.id === ROOT || b.status === 'running') - Number(a.id === ROOT || a.status === 'running'),
    )
    const projected = new Map<string, Actor>()
    for (const actor of priority) {
      const { task, thinking, text: body, calls, detached: _detached, ...metadata } = actor
      const text = textLeft ? body.slice(-textLeft) : ''
      textLeft -= text.length
      const thought = textLeft ? thinking?.slice(-textLeft) : undefined
      textLeft -= thought?.length ?? 0
      const prompt = task?.slice(0, taskLeft)
      taskLeft -= prompt?.length ?? 0
      const tools: ServedActivityTool[] = []
      for (const { tool } of [...calls.values()].reverse()) {
        const args = tool.args?.slice(0, toolLeft)
        toolLeft -= args?.length ?? 0
        const result = tool.result?.slice(0, toolLeft)
        toolLeft -= result?.length ?? 0
        tools.push({ ...tool, args: args || undefined, result: result || undefined,
          omitted: tool.omitted || args !== tool.args || result !== tool.result || undefined })
      }
      projected.set(actor.id, { ...metadata, text, truncated: actor.truncated || text !== body,
        parent: actor.parent === SDK_ROOT ? ROOT : actor.parent,
        task: prompt || undefined, taskTruncated: actor.taskTruncated || prompt !== task || undefined,
        thinking: thought || undefined, thinkingTruncated: actor.thinkingTruncated || thought !== thinking || undefined,
        ...(tools.length ? { tools: tools.reverse() } : {}),
        steerable: this.#canAddress(turn, actor.id === ROOT ? undefined : actor.id),
      })
    }
    return { id: turn.id, ordinal: turn.ordinal, running: turn.running, omittedActors: turn.omittedActors,
      actors: actors.map(({ id }) => projected.get(id)!) }
  }

  snapshot(): ServedActivity {
    if (!this.#turn) return { revision: this.#revision }
    this.#trimRetained()
    const retained = [...this.#retained.values()].reverse()
    return {
      revision: this.#revision, turn: this.#project(this.#turn),
      ...(retained.length ? { retainedTurns: retained.map((turn) => this.#project(turn)) } : {}),
      ...(this.#omittedRetained ? { omittedRetainedTurns: true } : {}),
    }
  }

  wait(revision: number, signal: AbortSignal): Promise<ServedActivity> {
    signal.throwIfAborted()
    if (revision !== this.#revision) return Promise.resolve(this.snapshot())
    return new Promise((resolve, reject) => {
      const clean = () => {
        this.#waiters.delete(notify)
        signal.removeEventListener('abort', abort)
      }
      const abort = () => { clean(); reject(signal.reason) }
      const notify = () => { clean(); resolve(this.snapshot()) }
      this.#waiters.add(notify)
      signal.addEventListener('abort', abort, { once: true })
    })
  }

  async steer(turnId: string, agentId: string | undefined, text: string, allowed?: RunSteeringGuard): Promise<ServedActivityReply> {
    const turn = this.#find(turnId)
    if (turn) this.#syncDetached(turn)
    if (!turn?.steering || !this.#canAddress(turn, agentId)) return { status: 'unavailable' }
    const receipt = sendGuardedRunSteering(turn.steering, text, agentId,
      () => this.#canAddress(turn, agentId) && (allowed?.() ?? true))
    return receipt.status === 'queued' ? { status: await receipt.settled }
      : { status: receipt.reason === 'full' ? 'full' : 'unavailable' }
  }

  #safe(text: string, limit: number) {
    return redactServedText(text, this.#credentials).slice(0, limit)
  }

  #changed(now: boolean) {
    if (now) {
      if (this.#timer) clearTimeout(this.#timer)
      this.#timer = undefined
      this.#revision++
      for (const notify of this.#waiters) notify()
    } else if (!this.#timer) {
      this.#timer = setTimeout(() => {
        this.#trimRetained()
        for (const turn of [this.#turn, ...this.#retained.values()]) {
          if (!turn?.steering) continue
          for (const actor of turn.byId.values()) this.#flush(turn, actor, actor.status === 'running')
        }
        this.#changed(true)
      }, ACTIVITY_INTERVAL_MS)
      this.#timer.unref?.()
    }
  }
}
