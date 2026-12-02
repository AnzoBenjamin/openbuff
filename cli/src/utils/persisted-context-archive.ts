import type { RunState } from '../../../sdk/src/run-state'
import type { AgentState } from '@codebuff/common/types/session-state'
import { rehashContextArchiveBodies } from '@codebuff/common/util/context-archive-body'
import {
  archivedVisibleMessageText,
  contextArchiveLocator,
} from '@codebuff/common/util/context-archive-message'
import type {
  ContextArchiveRetentionReceipt,
  ContextArchiveSnapshot,
} from '@codebuff/common/types/context-archive'
import { redactSecretValues } from '@codebuff/common/util/redact-secrets'
import type { Message } from '@codebuff/common/types/messages/codebuff-message'

const MAX_CONVERSATION_EXCERPT_CHARS = 4_000

const boundedConversationExcerpt = (text: string) =>
  redactSecretValues(text)
    .slice(0, MAX_CONVERSATION_EXCERPT_CHARS)
    .replace(/[\ud800-\udbff]$/, '')

/** Keep the original role; no reasoning, tool inputs, media, or provider metadata. */
function conversationTextMessage(message: Message, text: string): Message {
  if (message.role !== 'user' && message.role !== 'assistant') return message
  return { role: message.role, content: text ? [{ type: 'text', text }] : [] }
}

/** Both SQLite and the chat envelope publish the same reference-only projection. */
export function projectArchiveBodyReferences(
  snapshot: ContextArchiveSnapshot,
  fallbackRunId = '',
): ContextArchiveSnapshot {
  if (!snapshot.provenance) return snapshot
  const provenance = [...snapshot.provenance]
  const messages = snapshot.messages.map((message, index): Message => {
    const entry = provenance[index]
    const locator = contextArchiveLocator(message, entry)
    if (!locator) return message
    if (!entry.body)
      return locator.message && entry.kind !== 'original'
        ? conversationTextMessage(
            message,
            entry.kind === 'pointer' ? '' : boundedConversationExcerpt(archivedVisibleMessageText(message)),
          )
        : message
    const { bodyId, sha256, utf8Bytes } = entry.body
    const reference = { bodyId, sha256, utf8Bytes }
    let kind: 'pointer' | 'excerpt' = 'pointer'
    let projected = message
    if (locator.message) {
      const excerpt =
        entry.kind === 'original' || entry.kind === 'excerpt'
          ? boundedConversationExcerpt(archivedVisibleMessageText(message))
          : ''
      if (excerpt) kind = 'excerpt'
      projected = conversationTextMessage(message, excerpt)
    } else if (message.role === 'tool') {
      projected = {
        ...message,
        content: [
          {
            type: 'json',
            value: {
              kind: 'context_archive_body_reference',
              version: 1,
              toolCallId: locator.id,
              sourceRunId: entry.sourceRunId ?? snapshot.runId ?? fallbackRunId,
              ...reference,
            },
          },
        ],
      }
    }
    provenance[index] = { ...entry, kind, body: reference, retainedRange: undefined }
    return projected
  })
  return { ...snapshot, snapshotId: undefined, messages, provenance }
}

export type ArchiveFlushOutcome = {
  persisted: number
  skipped: number
  status?: 'ok' | 'degraded' | 'unavailable'
  reasons?: string[]
  retention?: ContextArchiveRetentionReceipt
}

/** Called only on a sanitized private persistence tree, never on the live caller state. */
export function normalizePersistedArchive(runState: RunState): void {
  const main = runState.sessionState?.mainAgentState
  if (!main) return
  const pending = [main],
    seen = new Set<AgentState>()
  while (pending.length) {
    const state = pending.pop()!
    if (!state || seen.has(state)) continue
    seen.add(state)
    const prior = state.compactionArchive,
      inlineBodies = state.contextArchiveBodies
    rehashContextArchiveBodies(state)
    state.compactionArchive = state.compactionArchive?.map((snapshot, snapshotIndex) => {
      if (!snapshot.provenance?.some((entry) => entry?.message)) return snapshot
      const provenance = [...snapshot.provenance]
      const messages = snapshot.messages.map((message, index) => {
        const entry = provenance[index]
        if (!contextArchiveLocator(message, entry)?.message || !Array.isArray(message.content)) return message
        const previous = prior?.[snapshotIndex]?.provenance?.[index]
        // A subsequent compaction can add inline bodies beside already committed
        // references. Only missing inline values may continue to use that durable body.
        if (
          state.contextArchiveStorage === 'references' &&
          !entry.body &&
          previous?.body &&
          (previous.kind === 'excerpt' || previous.kind === 'pointer') &&
          !Object.hasOwn(inlineBodies ?? {}, previous.body.bodyId)
        )
          provenance[index] = previous
        const visible = archivedVisibleMessageText(message)
        return conversationTextMessage(
          message,
          provenance[index].kind === 'original'
            ? visible
            : provenance[index].kind === 'pointer'
              ? ''
              : boundedConversationExcerpt(visible),
        )
      })
      return { ...snapshot, snapshotId: undefined, messages, provenance }
    })
    if (Array.isArray(state.subagents)) pending.push(...state.subagents)
  }
}

/** Reference-only publication is allowed only after every snapshot commit and its lease release joined. */
export function projectCommittedArchive(
  runState: RunState,
  outcome: ArchiveFlushOutcome | undefined,
): void {
  const state = runState.sessionState?.mainAgentState
  if (!state?.compactionArchive?.length) return
  if (outcome?.retention) state.contextArchiveRetention = outcome.retention
  if (outcome?.retention?.status === 'cutoff' && outcome.skipped > 0) {
    // The storage receipt cannot attest which incoming references survived. Do not
    // publish guessed/dangling original refs or retain an overquota inline shadow.
    state.compactionArchive = state.compactionArchive.filter(
      (snapshot) => !snapshot.provenance?.some((provenance) => provenance.body),
    )
    state.contextArchiveBodies = undefined
    state.contextArchiveStorage = 'references'
    return
  }
  const referenced = new Set(
    state.compactionArchive.flatMap(
      (snapshot) =>
        snapshot.provenance?.flatMap((provenance) =>
          provenance.body ? [provenance.body.bodyId] : [],
        ) ?? [],
    ),
  )
  const confirmed =
    outcome &&
    outcome.status !== 'unavailable' &&
    outcome.skipped === 0 &&
    outcome.persisted === state.compactionArchive.length &&
    outcome.retention?.schemaVersion === 1 &&
    outcome.retention.retainedBodies >= referenced.size &&
    outcome.retention.status !== 'retention-capacity'
  if (!confirmed) {
    state.contextArchiveStorage = 'inline'
    return
  }
  state.compactionArchive = state.compactionArchive.map((snapshot) =>
    projectArchiveBodyReferences(snapshot, state.runId),
  )
  state.contextArchiveBodies = undefined
  state.contextArchiveStorage = 'references'
}
