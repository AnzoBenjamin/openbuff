import { createHash } from 'node:crypto'
import { runFailureMessage, type RunOutcome, type TaskAcceptance } from '@codebuff/common/types/run-outcome'
import type { PrintModeJobUpdate } from '@codebuff/common/types/print-mode'
import type { DetachedWorkerActivity } from '@openbuff/sdk'

import { LIVE_BACKGROUND_AGENT_TURN } from '../types/chat'
import type { AgentContentBlock, ChatMessage, ContentBlock, TextContentBlock } from '../types/chat'
import { extractSpawnAgentResultContent } from './message-block-helpers'

type Status = AgentContentBlock['status']
type Receipt = { status?: string; errorMessage?: string; runOutcome?: RunOutcome; taskAcceptance?: TaskAcceptance }
type Observation = {
  jobId: string
  status: Status
  cursor?: number
  legacyCursor?: number
  events?: Array<{ sequence: number; text: string }>
  legacyText?: string
  error?: string
  result?: string
  receipt?: Receipt
  truncated?: boolean
  settledByOwner?: true
}

const OUTPUT_LIMIT = 50_000
const EVENT_LIMIT = 512
const snapshotSequence = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined
const tail = (value: string, max = OUTPUT_LIMIT) => {
  if (value.length <= max) return value
  const start = value.length - max
  return value.slice(start + (/^[\udc00-\udfff]/.test(value.slice(start, start + 1)) ? 1 : 0))
}

const statusFromState = (value: unknown): Status | undefined => {
  switch (value) {
    case 'queued': case 'running': case 'stopping': case 'partial': return value
    case 'completed': case 'complete': return 'complete'
    case 'failed': case 'error': case 'lost': return 'failed'
    case 'cancelled': case 'stopped': return 'cancelled'
    default: return undefined
  }
}

function eventText(payload: Record<string, unknown> | undefined): string | undefined {
  if (payload?.type === 'status') return text(payload.message)
  if (payload?.type === 'output') return text(payload.data)
  if (payload?.type !== 'agent_chunk') return undefined
  const kind = text(payload.chunkType)
  if (kind === 'text') return text(payload.data) ?? text(record(payload.data)?.text)
  if (kind?.startsWith('tool_call')) {
    const name = text(payload.data) ?? text(record(payload.data)?.toolName) ?? text(record(payload.data)?.tool)
    return name ? `[tool_call:${name.slice(0, 120)}]` : '[tool_call]'
  }
  if (kind?.startsWith('tool_result')) return '[tool_result]'
  if (kind?.startsWith('subagent_')) return `[${kind.slice(0, 64)}]`
  return undefined
}

/** Normalize the owned poll wire format; a not-found/refused lookup is not job state. */
export function backgroundAgentPoll(value: unknown, readReceipt: (value: unknown) => Receipt): Observation | undefined {
  const poll = record(value)
  const jobId = text(poll?.jobId)
  const modern = poll?.state !== undefined
  const phase = statusFromState(modern ? poll?.state : poll?.status)
  if (!poll || !jobId || !phase) return undefined
  const receipt = phase === 'complete' || phase === 'partial' || phase === 'failed' || phase === 'cancelled'
    ? readReceipt(poll.result) : undefined
  const resultRecord = record(poll.result)
  const result = receipt
    ? extractSpawnAgentResultContent(resultRecord?.agentReceipt
        ? resultRecord.output ?? resultRecord.value ?? record(resultRecord.agentReceipt)?.output
        : poll.result)
    : undefined
  const failure = receipt && runFailureMessage({ runOutcome: receipt.runOutcome })
  const status = phase === 'complete' || phase === 'partial'
    ? receipt?.runOutcome?.termination === 'cancelled' || receipt?.status === 'cancelled' ? 'cancelled'
      : failure || receipt?.status === 'failed' || result?.hasError ? 'failed'
        : receipt?.status === 'partial' || receipt?.status === 'blocked' ? 'partial' : phase
    : phase
  const page = modern && Array.isArray(poll.events) ? poll.events.slice(-EVENT_LIMIT) : []
  const events = page.flatMap((item) => {
    const event = record(item)
    const sequence = snapshotSequence(event?.sequence)
    const content = eventText(record(event?.payload))
    return sequence === undefined || !content ? [] : [{ sequence, text: tail(content, 2_000) }]
  })
  const legacyChunks = !modern && Array.isArray(poll.newChunks) ? poll.newChunks.slice(-EVENT_LIMIT) : []
  const legacyText = legacyChunks.map((item) => {
    const payload = record(item)?.payload
    return text(payload) ?? text(record(payload)?.text) ?? ''
  }).join('')
  const nextCursor = snapshotSequence(poll.nextCursor)
  return {
    jobId, status, events, legacyText: tail(legacyText),
    cursor: modern ? nextCursor : undefined,
    legacyCursor: modern ? undefined : nextCursor,
    receipt,
    result: result?.hasError ? undefined : text(result?.content),
    error: isTerminal(status)
      ? text(poll.error) ?? text(poll.errorMessage) ?? failure ?? receipt?.errorMessage ?? (result?.hasError ? result.content : undefined)
      : undefined,
    truncated: poll.truncated === true || (typeof poll.dropped === 'number' && poll.dropped > 0) ||
      (Array.isArray(poll.events) && poll.events.length > EVENT_LIMIT) || legacyText.length > OUTPUT_LIMIT,
  }
}

export function backgroundAgentUpdate(event: PrintModeJobUpdate): Observation | undefined {
  const status = statusFromState(event.state)
  const cursor = snapshotSequence(event.sequence)
  if (event.kind !== 'agent' || !status || cursor === undefined) return undefined
  return {
    jobId: event.jobId,
    status,
    cursor,
    events: event.outputDelta ? [{ sequence: cursor, text: tail(event.outputDelta, 2_000) }] : [],
    error: isTerminal(status) ? event.error : undefined,
  }
}

export const isTerminal = (status?: Status): boolean =>
  status === 'complete' || status === 'partial' || status === 'cancelled' || status === 'failed'

const phaseRank = (status: Status) => status === 'stopping' ? 3 : status === 'running' ? 2 : status === 'queued' ? 1 : 0

/** Replace one semantic slot without changing other blocks' order or identity. */
export function setAgentEvidence(
  blocks: ContentBlock[], role: NonNullable<TextContentBlock['agentEvidence']>, content: string,
): ContentBlock[] {
  const index = blocks.findIndex((block) => block.type === 'text' && block.agentEvidence === role)
  if (index >= 0 && (blocks[index] as TextContentBlock).content === content) return blocks
  const evidence: TextContentBlock = { type: 'text', textType: 'text', agentEvidence: role, content }
  if (index >= 0) return blocks.map((block, i) => i === index ? evidence : block)
  const next = role === 'job-events' || role === 'legacy-job-events'
    ? blocks.findIndex((block) => block.type === 'text' && (block.agentEvidence === 'final-result' || block.agentEvidence === 'job-error'))
    : -1
  return next < 0 ? [...blocks, evidence] : [...blocks.slice(0, next), evidence, ...blocks.slice(next)]
}

export function applyBackgroundAgentObservation(
  block: AgentContentBlock, observation: Observation, turnId: string,
): AgentContentBlock {
  if (block.backgroundJobId !== observation.jobId) return block
  const previous = block.backgroundJobCapture
  const capture = { ...previous }
  const { status, cursor, legacyCursor, receipt } = observation
  const older = !observation.settledByOwner && ((cursor !== undefined && previous?.cursor !== undefined && cursor < previous.cursor) ||
    (cursor === undefined && (previous?.cursor !== undefined ||
      (legacyCursor !== undefined && previous?.legacyCursor !== undefined && legacyCursor < previous.legacyCursor))))
  // Runtime jobs never resurrect. A completed registry delivery can be
  // refined at the same cursor by the child's structured receipt (e.g. partial).
  const sameTerminal = block.status === status
  const refinement = block.status === 'complete' && (!!receipt || observation.settledByOwner) && isTerminal(status)
  const acceptsState = !older && (isTerminal(block.status)
    ? sameTerminal || refinement
    : !!observation.settledByOwner || isTerminal(status) || phaseRank(status) >= phaseRank(block.status))
  let next = block
  if (acceptsState) {
    if (cursor !== undefined) capture.cursor = cursor
    if (legacyCursor !== undefined) capture.legacyCursor = legacyCursor
    if (block.status !== status || block[LIVE_BACKGROUND_AGENT_TURN] !== turnId ||
        (receipt?.runOutcome && !block.runOutcome) || (receipt?.taskAcceptance && !block.taskAcceptance)) {
      next = {
        ...block, status, [LIVE_BACKGROUND_AGENT_TURN]: turnId,
        runOutcome: block.runOutcome ?? receipt?.runOutcome,
        taskAcceptance: block.taskAcceptance ?? receipt?.taskAcceptance,
      }
    }
  }

  let blocks = block.blocks ?? []
  // Status position and output coverage are independent. Even after seeing
  // completion first, recover unseen earlier text in sequence order.
  if (observation.events?.length) {
    const offsets = Array.isArray(previous?.eventOffsets) ? previous.eventOffsets : []
    const known = new Set(offsets.map(([sequence]) => sequence))
    const additions = observation.events.filter(({ sequence }) => {
      if (known.has(sequence) || sequence <= (capture.discardedThrough ?? -1)) return false
      known.add(sequence)
      return true
    })
    if (additions.length) {
      const retained = blocks.find((entry): entry is TextContentBlock => entry.type === 'text' && entry.agentEvidence === 'job-events')?.content ?? ''
      let start = 0
      const events = offsets.map(([sequence, end]) => {
        const entry = { sequence, text: retained.slice(start, end) }
        start = end
        return entry
      }).concat(additions).sort((a, b) => a.sequence - b.sequence)
      let length = events.reduce((sum, entry) => sum + entry.text.length, 0)
      while (events.length > EVENT_LIMIT || length > OUTPUT_LIMIT) {
        const discarded = events.shift()!
        length -= discarded.text.length
        capture.discardedThrough = discarded.sequence
        capture.truncated = true
      }
      let end = 0
      capture.eventOffsets = events.map((event) => [event.sequence, end += event.text.length])
      blocks = setAgentEvidence(blocks, 'job-events', events.map((event) => event.text).join(''))
    }
  }
  if (observation.legacyText) {
    // Old unsequenced pages have no lossless overlap identity. Deduplicate exact
    // pages (or ignore an older cursor); never conflate them with registry events.
    const digest = createHash('sha256').update(observation.legacyText).digest('hex')
    const repeated = previous?.legacyPages?.includes(digest) ||
      (legacyCursor !== undefined && previous?.legacyCursor !== undefined && legacyCursor <= previous.legacyCursor)
    if (!repeated && previous?.cursor === undefined) {
      const retained = blocks.find((entry): entry is TextContentBlock => entry.type === 'text' && entry.agentEvidence === 'legacy-job-events')?.content ?? ''
      const combined = retained + observation.legacyText
      blocks = setAgentEvidence(blocks, 'legacy-job-events', tail(combined))
      capture.legacyPages = [...(previous?.legacyPages ?? []), digest].slice(-32)
      if (combined.length > OUTPUT_LIMIT) capture.truncated = true
    }
  }
  if (observation.truncated) capture.truncated = true
  if (acceptsState && isTerminal(status)) {
    if (observation.result) blocks = setAgentEvidence(blocks, 'final-result', tail(observation.result))
    if (observation.error && !block.jobErrorAppended) {
      blocks = setAgentEvidence(blocks, 'job-error', observation.error.split('\n').slice(0, 6).join('\n').slice(0, 4_000))
      next = { ...next, jobErrorAppended: true }
    }
  }
  if (blocks !== block.blocks && blocks.length) next = { ...next, blocks }
  if (Object.keys(capture).some((key) => capture[key as keyof typeof capture] !== previous?.[key as keyof typeof capture])) {
    next = { ...next, backgroundJobCapture: capture }
  }
  return next
}

/** The source supplied a job ID, not a neighboring turn/card. Fail closed on ambiguity. */
export function updateBackgroundAgentTranscript(
  messages: ChatMessage[], observation: Observation, turnId: string,
): ChatMessage[] {
  let target: { message: ChatMessage; path: number[]; block: AgentContentBlock } | undefined
  let ambiguous = false
  const visit = (message: ChatMessage, blocks: ContentBlock[], path: number[]) => {
    if (path.length >= 64 || ambiguous) return
    blocks.forEach((block, index) => {
      if (block.type !== 'agent' || ambiguous) return
      const address = [...path, index]
      if (block.backgroundJobId === observation.jobId) {
        if (target) { ambiguous = true; return }
        target = { message, path: address, block }
      }
      if (block.blocks?.length) visit(message, block.blocks, address)
    })
  }
  for (const message of messages) {
    if (message.variant === 'ai' || message.variant === 'agent') visit(message, message.blocks ?? [], [])
    if (ambiguous) return messages
  }
  const match = target
  if (!match) return messages
  const updated = applyBackgroundAgentObservation(match.block, observation, turnId)
  if (updated === match.block) return messages
  const replace = (blocks: ContentBlock[], depth: number): ContentBlock[] => blocks.map((block, index) => {
    if (index !== match.path[depth] || block.type !== 'agent') return block
    return depth === match.path.length - 1 ? updated : { ...block, blocks: replace(block.blocks!, depth + 1) }
  })
  return messages.map((message) => message === match.message ? { ...message, blocks: replace(message.blocks!, 0) } : message)
}

/** A retained steering watch reports settlements from the original job owner. */
export function reconcileDetachedWorkerMessages(
  messages: ChatMessage[], turnId: string, workers: readonly DetachedWorkerActivity[],
): ChatMessage[] {
  const matches = messages.flatMap((message, index) =>
    message.id === turnId && message.variant === 'ai' ? [index] : [])
  if (matches.length !== 1) return messages
  const index = matches[0]!
  const original = messages[index]!
  let turn = [original]
  for (const worker of workers) {
    if (worker.active || !worker.outcome) continue
    const status = ({ completed: 'complete', failed: 'failed', cancelled: 'cancelled', partial: 'partial',
      interrupted: 'unknown', 'cleanup-unconfirmed': 'unknown' } as const)[worker.outcome]
    turn = updateBackgroundAgentTranscript(turn, { jobId: worker.jobId, status, settledByOwner: true }, turnId)
  }
  return turn[0] === original ? messages : messages.map((message, at) => at === index ? turn[0]! : message)
}
