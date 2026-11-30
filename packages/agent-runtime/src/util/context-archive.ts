import { redactSecretValues } from '@codebuff/common/util/redact-secrets'
import {
  archivedVisibleMessageText,
  contextArchiveLocator,
  isReservedConversationArchiveKey,
} from '@codebuff/common/util/context-archive-message'
import type { AgentState } from '@codebuff/common/types/session-state'
import type {
  Message,
  ToolMessage,
} from '@codebuff/common/types/messages/codebuff-message'
import type {
  ContextArchiveSnapshot,
  ContextArchiveBody,
  ContextArchiveMessageProvenance,
  ContextArchiveBodyReference,
} from '@codebuff/common/types/context-archive'
import {
  pageContextArchiveBody,
  createContextArchiveBody,
  CONTEXT_ARCHIVE_MAX_PAGE_BYTES,
} from '@codebuff/common/util/context-archive-body'
import {
  archiveToolText,
  captureArchiveOriginals,
  publishArchiveState,
  selectArchiveOriginal,
  type ArchiveState,
} from './context-archive-bodies'

export type { ContextArchiveSnapshot }

/**
 * Durable capped archive of the transcript as it existed immediately before a
 * compaction pass rewrote it — the RECALL leg of the fidelity pipeline. The
 * extraction layer (knowledge memory) and eviction tombstones lose information
 * by design; this archive makes that loss recoverable via `recall_context`.
 * Never enters the model context directly; captures are keyed by array
 * IDENTITY so re-settling the same array is a no-op. D26 supersedes the old
 * "eviction is deliberately NOT archived" decision:
 * `archiveEvictedToolResults` now records tombstoned tool-result segments as
 * bounded, identity-keyed `tool_result_eviction` snapshots carrying the FULL
 * original content plus step provenance, so a stale tombstone no longer means
 * unrecoverable detail. Semantic passes, the mechanical trim, and evictions
 * all archive, because those rewrites have no other recovery path.
 */
export const MAX_ARCHIVE_SNAPSHOTS = 8
export const MAX_RETAINED_TRANSCRIPT_BATCHES = 24
const MAX_TRANSCRIPT_BATCH_MESSAGES = 40
export const isHistoryRewriteArchive = (action: ContextArchiveSnapshot['action']) => action === 'semantic_compaction' || action === 'mechanical_trim'
/**
 * D26 recall honesty: eviction snapshots carry the ORIGINAL (pre-tombstone)
 * tool-result bodies, so they get their OWN dedicated snapshot cap instead of
 * sharing MAX_ARCHIVE_SNAPSHOTS with semantic/mechanical snapshots. Sharing
 * the 8-snapshot cap let routine compaction passes evict eviction records
 * before recall ever ran. The eviction cap applies ONLY to
 * `tool_result_eviction` snapshots (dropped oldest-first when it overflows);
 * semantic/mechanical snapshots keep their own MAX_ARCHIVE_SNAPSHOTS cap and
 * oldest-dropped-first ordering unchanged.
 */
export const MAX_EVICTION_ARCHIVE_SNAPSHOTS = 16
export const MAX_ARCHIVE_MESSAGES = 200
export const MAX_ARCHIVE_MESSAGE_CHARS = 4_000
/**
 * D26 recall honesty: per-message truncation bound for EVICTION snapshots.
 * The default MAX_ARCHIVE_MESSAGE_CHARS (4k) contradicted the full-content
 * recall claim for evicted tool results — the tombstone leaves no other copy
 * of the body, so a 4k clip destroyed most of the recallable content.
 * Eviction snapshots therefore persist bodies up to this larger bound.
 * Semantic/mechanical snapshots keep the 4k bound unchanged.
 */
export const EVICTION_ARCHIVE_MESSAGE_CHARS = 64_000
export const RECALL_MAX_RESULTS = 6
export const RECALL_SNIPPET_CHARS = 600

/** Bounded index line carried by semantic memory; the archive remains the source. */
const ARCHIVE_POINTER_LINE_CHARS = 240
/** Keep the visible index shallow even if archive retention grows later. */
const ARCHIVE_POINTER_MAX_SNAPSHOTS = 24

const truncateWithCap = (value: string, maxChars: number): string =>
  value.length <= maxChars
    ? value
    : value.slice(0, maxChars) + '…[truncated in archive]'

const truncate = (value: string): string =>
  truncateWithCap(value, MAX_ARCHIVE_MESSAGE_CHARS)

const archiveMessageWithCap = (message: Message, maxChars: number): Message => {
  if (message.role === 'tool') {
    return {
      ...message,
      content: message.content.map((part) =>
        part.type === 'json'
          ? {
              ...part,
              value:
                typeof part.value === 'string'
                  ? truncateWithCap(part.value, maxChars)
                  : truncateWithCap(JSON.stringify(part.value), maxChars),
            }
          : part,
      ),
    }
  }

  // Conversation text is just as recoverable as a tool result, but must obey
  // the archive's per-message size contract. Without this cap a single huge
  // user or assistant message bypassed the archive bound entirely.
  return {
    ...message,
    content: message.content.map((part) =>
      part.type === 'text' || part.type === 'reasoning'
        ? { ...part, text: truncateWithCap(redactSecretValues(part.text), maxChars) }
        : part,
    ),
  } as Message
}

const archiveMessage = (message: Message): Message =>
  archiveMessageWithCap(message, MAX_ARCHIVE_MESSAGE_CHARS)

/**
 * Within-process identity dedupe: the same pre-compaction array settling
 * twice archives once. A module-level WeakSet rather than a snapshot-field
 * comparison because snapshots store MAPPED copies (truncation pass), never
 * the source reference itself. Serialized sessions reload into fresh arrays
 * anyway, so a missed dedupe after a reload is at worst a duplicate snapshot
 * — an optimization gap, never a correctness issue. Weak keys mean evicted
 * snapshots and dead transcripts are collectable.
 */
const archivedSources = new WeakMap<Message[], WeakSet<object>>()

/**
 * Collision-safe `archivedAt` minting (M3-T4): multiple compaction passes can
 * archive in the same millisecond (e.g. a semantic pass plus a mechanical trim
 * in one iteration), and downstream consumers key coverage and provenance per
 * `archivedAt` value — duplicate timestamps would mark BOTH same-tick
 * snapshots covered off a single consolidation, or report one snapshot's
 * timestamp twice. Monotonic per process: the wall clock when it advances,
 * bumped just past the previous mint on a same-millisecond collision.
 */
let lastMintedArchivedAt = 0
/**
 * A forward clock jump (NTP correction, VM resume) must not permanently
 * inflate the mint: without a bound, one jump makes lastMintedArchivedAt far
 * ahead of the wall clock and every later archive across ALL agent states
 * inherits timestamps minutes/hours ahead of reality, corrupting the
 * archivedAt provenance consumers sort and key coverage by (reliability
 * finding mintarchivedat-shared-monotonic-counter). Detections beyond this
 * window resync to the wall clock; same-millisecond collisions within the
 * window still bump monotonically.
 */
const MAX_MINT_AHEAD_OF_WALL_CLOCK_MS = 5_000
const mintArchivedAt = (now: number): number => {
  if (lastMintedArchivedAt > now + MAX_MINT_AHEAD_OF_WALL_CLOCK_MS) {
    lastMintedArchivedAt = now
  }
  lastMintedArchivedAt = Math.max(lastMintedArchivedAt + 1, now)
  return lastMintedArchivedAt
}

/**
 * Dedicated-cap append (D26 recall honesty): append `snapshot` and cap ONLY
 * the snapshots matched by `isCappedKind` at `keepNewestOfKind`, dropping that
 * kind's OLDEST entries first while leaving every other snapshot untouched
 * (each kind is capped by its own append path). Chronological order is
 * preserved, so an archive containing only the capped kind trims exactly like
 * the historical `.slice(-cap)`.
 */
function appendSnapshotWithDedicatedCap(
  existing: ContextArchiveSnapshot[] | undefined,
  snapshot: ContextArchiveSnapshot,
  isCappedKind: (action: ContextArchiveSnapshot['action']) => boolean,
  keepNewestOfKind: number,
): ContextArchiveSnapshot[] {
  const merged = [...(existing ?? []), snapshot]
  let kindSeen = 0
  const kept: ContextArchiveSnapshot[] = []
  for (let i = merged.length - 1; i >= 0; i--) {
    const entry = merged[i]
    if (isCappedKind(entry.action)) {
      if (kindSeen >= keepNewestOfKind) continue
      kindSeen += 1
    }
    kept.push(entry)
  }
  return kept.reverse()
}

/** Archive a pre-compaction transcript on `agentState`. Identity-keyed. */
export function archivePreCompaction(
  agentState: ArchiveState,
  messages: Message[],
  action: ContextArchiveSnapshot['action'],
  keepRecentSteps: number,
  now?: number,
): void {
  const source = messages
  if (archivedSources.get(source)?.has(agentState)) return
  const start = Math.max(0, source.length - MAX_ARCHIVE_MESSAGES)
  const liveIndex = source.findLastIndex((message) => {
    if (message.role !== 'user' || !message.tags?.includes('USER_PROMPT') || message.tags?.includes('ACTIVE_REQUEST_REFERENCE')) return false
    const text = message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n').trim()
      .replace(/^<user_message>\s*/, '').replace(/\s*<\/user_message>$/, '').trim()
    return !/^\/compact(?:\s|$)|^compact$/i.test(text)
  })
  const earlierLive = liveIndex >= 0 && liveIndex < start
  const stored = earlierLive ? [source[liveIndex]!, ...source.slice(start + 1)] : source.slice(start)
  const snapshot: ContextArchiveSnapshot = {
    archivedAt: mintArchivedAt(now ?? Date.now()),
    action,
    keepRecentSteps,
    stepBase: earlierLive ? liveIndex : start,
    ...(earlierLive ? { steps: [liveIndex, ...stored.slice(1).map((_, index) => start + index + 1)] } : {}),
    messages: stored.map(archiveMessage),
  }
  // Semantic/mechanical snapshots keep their historical MAX_ARCHIVE_SNAPSHOTS
  // cap and oldest-dropped-first ordering; eviction snapshots are NOT counted
  // against it (they have their own MAX_EVICTION_ARCHIVE_SNAPSHOTS cap), so a
  // routine compaction pass can no longer evict eviction records.
  const captured = captureArchiveOriginals(agentState, snapshot, stored)
  const next = appendSnapshotWithDedicatedCap(
    agentState.compactionArchive,
    captured.snapshot,
    isHistoryRewriteArchive,
    MAX_ARCHIVE_SNAPSHOTS,
  )
  if (publishArchiveState(agentState, next, captured.bodies)) {
    const owners = archivedSources.get(source) ?? new WeakSet<object>()
    owners.add(agentState)
    archivedSources.set(source, owners)
  }
}

/** Append settled visible evidence only, without giving archive membership tool authority. */
export function archiveSettledTranscript(state: AgentState, delta: readonly Message[], now: number): ContextArchiveMessageProvenance[] {
  const runId = state.runId
  if (!runId || state.parentId || state.ancestorRunIds.length > 0) return []
  const retained: ContextArchiveMessageProvenance[] = []
  const visible: Message[] = []
  for (const message of delta) {
    if (message.role === 'system' || message.tags?.some((tag) => ['COMPACTED_CONVERSATION', 'ACTIVE_REQUEST_REFERENCE', 'INSTRUCTIONS_PROMPT', 'SUBAGENT_SPAWN'].includes(tag))) continue
    if (message.role === 'tool') {
      // Keep the exact existing body encoding so later compaction references the same tool original.
      if (!message.content.length || message.content.some((part) => part.type !== 'json')) continue
      visible.push({ role: 'tool', toolCallId: message.toolCallId, toolName: message.toolName, content: message.content })
    } else {
      const content = message.content.flatMap((part) => part.type === 'text' ? [{ type: 'text' as const, text: part.text }] : [])
      if (content.length && content.some((part) => part.text.trim())) visible.push({ role: message.role, content, sentAt: message.sentAt,
        ...(message.role === 'user' ? { tags: ['USER_PROMPT'] } : {}) })
    }
  }
  const cursor = state.retainedTranscriptCursor
  let ordinal = cursor?.runId === runId && Number.isSafeInteger(cursor.nextOrdinal) && cursor.nextOrdinal >= 0 && cursor.nextOrdinal < Number.MAX_SAFE_INTEGER - 1_000 ? cursor.nextOrdinal : 0
  for (let start = 0; start < visible.length; start += MAX_TRANSCRIPT_BATCH_MESSAGES) {
    const messages = visible.slice(start, start + MAX_TRANSCRIPT_BATCH_MESSAGES)
    const snapshot: ContextArchiveSnapshot = { action: 'transcript_retention', archivedAt: mintArchivedAt(now), keepRecentSteps: 0, stepBase: ordinal, messages: messages.map(archiveMessage) }
    ordinal += messages.length
    const captured = captureArchiveOriginals(state, snapshot, messages)
    const next = appendSnapshotWithDedicatedCap(state.compactionArchive, captured.snapshot,
      (action) => action === 'transcript_retention', MAX_RETAINED_TRANSCRIPT_BATCHES)
    if (publishArchiveState(state, next, captured.bodies)) {
      for (const provenance of captured.snapshot.provenance ?? []) {
        if (provenance.body && state.contextArchiveBodies?.[provenance.body.bodyId]) retained.push(provenance)
      }
      const oldRuns = Array.isArray(state.retainedTranscriptRuns) ? state.retainedTranscriptRuns : []
      state.retainedTranscriptRuns = [...oldRuns.filter((old) => typeof old === 'string' && old !== runId && old.length <= 2_048), runId].slice(-16)
    }
  }
  if (visible.length) state.retainedTranscriptCursor = { runId, nextOrdinal: ordinal }
  return retained
}

/**
 * Build the bounded archive index that semantic compaction places in pinned
 * knowledge memory. It intentionally carries only provenance and a digest;
 * `recall_context` retrieves the archived content on demand.
 */
export function buildCompactionArchivePointers(
  archive: ContextArchiveSnapshot[] | undefined,
): string[] | undefined {
  if (!archive || archive.length === 0) return undefined
  const pointers = archive
    .filter((snapshot) => snapshot.action !== 'transcript_retention')
    .slice(-ARCHIVE_POINTER_MAX_SNAPSHOTS)
    .map((snapshot) => {
      const stepRange =
        Array.isArray(snapshot.steps) && snapshot.steps.length > 0
          ? `steps=${snapshot.steps[0]}-${snapshot.steps[snapshot.steps.length - 1]}`
          : `steps=${snapshot.stepBase ?? 0}-${(snapshot.stepBase ?? 0) + Math.max(snapshot.messages.length - 1, 0)}`
      const refs =
        snapshot.provenance?.flatMap((entry) =>
          entry.body
            ? [
                {
                  sourceRunId: entry.sourceRunId,
                  toolCallId: entry.toolCallId,
                  message: entry.message,
                  ...entry.body,
                },
              ]
            : [],
        ) ?? []
      const first = refs.find((ref) => !ref.message) ?? refs[0]
      const locator = first?.message
        ? `message=${first.message.role}:${first.message.messageId}`
        : `toolCallId=${first?.toolCallId}`
      const digest =
        `${snapshot.reason ?? `${snapshot.messages.length} archived messages`}${first ? `; original refs=${refs.length}; recall_context ${locator} sourceRunId=${first.sourceRunId ?? 'unknown'}` : ''}`
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 170)
      return `[action=${snapshot.action} ${stepRange} msgs=${snapshot.messages.length}] ${digest}`.slice(
        0,
        ARCHIVE_POINTER_LINE_CHARS,
      )
    })
  return pointers.length > 0 ? pointers : undefined
}

/** D26: why-clause stored on every `tool_result_eviction` snapshot. */
export const EVICTION_ARCHIVE_REASON =
  'deterministic tool-result eviction (stale recency)'

/**
 * D26: archive tombstoned tool-result segments as recoverable records
 * (content + provenance + eviction reason), bounded per run.
 *
 * Mirrors `archivePreCompaction` exactly where it matters: identity-keyed (a
 * toolCallId already recorded in an earlier `tool_result_eviction` snapshot is
 * skipped), the same append-new/shift-old discipline (the OLDEST eviction
 * snapshot is dropped when MAX_EVICTION_ARCHIVE_SNAPSHOTS would overflow,
 * never a semantic/mechanical snapshot), and the same collision-safe
 * `mintArchivedAt` timestamp threading. Bounded persisted size: at most
 * MAX_ARCHIVE_MESSAGES entries per snapshot (newest kept), and each archived
 * body routed through `archiveMessageWithCap` at the DEDICATED
 * EVICTION_ARCHIVE_MESSAGE_CHARS (64k) bound — larger than the 4k bound the
 * other snapshots use, because the evictor's tombstone leaves no other copy
 * of the body and the D26 recall claim is only honest if most of it survives.
 * In-memory only (on `agentState.compactionArchive`); no I/O.
 */
export function archiveEvictedToolResults(
  agentState: ArchiveState,
  evicted: Array<{
    toolCallId: string
    toolName: string
    content: ToolMessage['content']
    stepIndex: number
  }>,
  now?: number,
): void {
  if (evicted.length === 0) return
  const existing = agentState.compactionArchive ?? []
  const archivedCallIds = new Set<string>()
  for (const snapshot of existing) {
    if (snapshot.action !== 'tool_result_eviction') continue
    for (const message of snapshot.messages) {
      if (message.role === 'tool') archivedCallIds.add(message.toolCallId)
    }
  }
  const fresh = evicted.filter(
    (entry) => !archivedCallIds.has(entry.toolCallId),
  )
  if (fresh.length === 0) return
  // Same per-snapshot message cap as `archivePreCompaction` (newest entries
  // win); only the per-message CHAR bound differs (see
  // EVICTION_ARCHIVE_MESSAGE_CHARS).
  const bounded = fresh.slice(-MAX_ARCHIVE_MESSAGES)
  const snapshot: ContextArchiveSnapshot = {
    archivedAt: mintArchivedAt(now ?? Date.now()),
    action: 'tool_result_eviction',
    // Eviction snapshots are not tied to a recency window of the archive
    // itself; provenance lives in `steps` instead.
    keepRecentSteps: 0,
    steps: bounded.map((entry) => entry.stepIndex),
    reason: EVICTION_ARCHIVE_REASON,
    // Routed through `archiveMessageWithCap` at the eviction-specific bound:
    // the tombstone left no other copy of these bodies, so the D26 recall
    // claim needs the larger EVICTION_ARCHIVE_MESSAGE_CHARS truncation.
    messages: bounded
      .map(
        (entry): Message => ({
          role: 'tool',
          toolCallId: entry.toolCallId,
          toolName: entry.toolName,
          content: entry.content,
        }),
      )
      .map((message) =>
        archiveMessageWithCap(message, EVICTION_ARCHIVE_MESSAGE_CHARS),
      ),
  }
  // Eviction snapshots cap at their DEDICATED MAX_EVICTION_ARCHIVE_SNAPSHOTS
  // (oldest eviction snapshot dropped first); semantic/mechanical snapshots
  // in the same archive are untouched (they cap at MAX_ARCHIVE_SNAPSHOTS via
  // their own append path).
  const originals: Message[] = bounded.map((entry) => ({
    role: 'tool',
    toolCallId: entry.toolCallId,
    toolName: entry.toolName,
    content: entry.content,
  }))
  const captured = captureArchiveOriginals(agentState, snapshot, originals)
  publishArchiveState(
    agentState,
    appendSnapshotWithDedicatedCap(
      existing,
      captured.snapshot,
      (snapshotAction) => snapshotAction === 'tool_result_eviction',
      MAX_EVICTION_ARCHIVE_SNAPSHOTS,
    ),
    captured.bodies,
  )
}

/** Reject tombstones when retention cannot keep the immutable source bodies. */
export function stageRecallableToolEviction(
  owner: ArchiveState,
  evicted: Parameters<typeof archiveEvictedToolResults>[1] | undefined,
  now: number,
): ArchiveState | undefined {
  if (!evicted?.length) return undefined
  const staged: ArchiveState = {
    runId: owner.runId,
    compactionArchive: owner.compactionArchive,
    contextArchiveBodies: owner.contextArchiveBodies,
    contextArchiveRetention: owner.contextArchiveRetention,
  }
  archiveEvictedToolResults(staged, evicted, now)
  return evicted.every(({ toolCallId, toolName, content }) => {
    const selected = selectArchiveOriginal(staged.compactionArchive ?? [], toolCallId, { bodies: staged.contextArchiveBodies, now })
    return !!selected && 'body' in selected && selected.body.text === archiveToolText({ role: 'tool', toolCallId, toolName, content })
  }) ? staged : undefined
}

export type RecallContextResult = {
  matches: Array<{
    step: number
    toolName: string
    toolCallId: string
    snippet: string
    runId?: string
    provenance?: ContextArchiveMessageProvenance
    body?: ContextArchiveBodyReference
    page?: { startByte: number; endByte: number; nextOffset: number | null }
  }>
  status?:
    | 'ok'
    | 'degraded'
    | 'missing'
    | 'expired'
    | 'ambiguous'
    | 'corrupt'
    | 'unavailable'
    | 'invalid-cursor'
  reason?: string
  snapshotsSearched: number
  /** Archive timestamps, newest first — the same order matches return in. */
  archivedAt: number[]
}

export type ArchiveRecallEntry = {
  toolName: string
  toolCallId: string
  text: string
}

/**
 * Convert one archived message to a recall row. Earlier versions indexed only
 * tool results, leaving the user request and assistant decisions unrecoverable
 * after a mechanical trim. Conversation entries use stable synthetic provenance
 * while real tool entries keep their exact call ids.
 */
export const getArchiveRecallEntry = (
  message: Message,
  step: number,
): ArchiveRecallEntry => {
  if (message.role === 'tool') {
    return {
      toolName: message.toolName,
      toolCallId: message.toolCallId,
      text: message.content
        .map((part) =>
          part.type === 'json' ? JSON.stringify(part.value) : '[media]',
        )
        .join(' '),
    }
  }

  const text = message.content
    .map((part) => {
      if (part.type === 'text' || part.type === 'reasoning') return part.text
      if (part.type === 'tool-call') {
        return `tool call ${part.toolName}: ${JSON.stringify(part.input)}`
      }
      if (part.type === 'file') return part.filename ?? '[file]'
      return '[media]'
    })
    .join(' ')
  return {
    toolName: 'conversation',
    toolCallId: `conversation-${message.role}-${step}`,
    text,
  }
}

/**
 * Original-transcript step number for an archived tool message. D26
 * `tool_result_eviction` snapshots carry a parallel `steps` array holding the
 * ORIGINAL-transcript step of each archived tool message — reporting the
 * slice-local index would misstate provenance for archived evictions. Every
 * other snapshot (and legacy eviction snapshots without `steps`) falls back
 * to `stepBase`-based slice-local numbering, per the documented contract.
 */
export const stepProvenance = (
  snapshot: ContextArchiveSnapshot,
  index: number,
): number => {
  if (
    snapshot.action === 'tool_result_eviction' &&
    Array.isArray(snapshot.steps) &&
    typeof snapshot.steps[index] === 'number'
  ) {
    return snapshot.steps[index]
  }
  return index + (snapshot.stepBase ?? 0)
}

type RecallContextMatch = RecallContextResult['matches'][number]

export type ArchiveRecallRow = Omit<RecallContextMatch, 'snippet' | 'page'> & {
  archivedAt: number
  text: string
}

/** Both search backends use the same retained source identity, not the owner of the snapshot. */
export function getArchiveRecallRow(
  snapshot: ContextArchiveSnapshot,
  index: number,
): ArchiveRecallRow | undefined {
  const message = snapshot.messages[index]
  if (
    message.role === 'tool' &&
    (isReservedConversationArchiveKey(message.toolCallId) ||
      message.toolName.startsWith('@openbuff/transcript:'))
  ) {
    return undefined
  }

  const metadata = snapshot.provenance?.[index]
  const locator = contextArchiveLocator(message, metadata)
  const sourceRunId = metadata?.sourceRunId ?? snapshot.runId
  const step = metadata?.step ?? stepProvenance(snapshot, index)
  const { text, toolCallId, toolName } = locator?.message
    ? { text: archivedVisibleMessageText(message), toolCallId: locator.id, toolName: locator.name }
    : getArchiveRecallEntry(message, step)
  if (!text) return undefined

  const body = locator && sourceRunId && !metadata?.conflict
    ? metadata?.body
    : undefined
  return {
    archivedAt: snapshot.archivedAt,
    step,
    toolName,
    toolCallId,
    text,
    ...(sourceRunId ? { runId: sourceRunId } : {}),
    ...(body ? { body } : {}),
    ...(metadata || sourceRunId
      ? {
          provenance: {
            // A keyword hit is not a byte page or proof that a full original survives.
            kind: 'excerpt',
            sourceRunId,
            step,
            toolCallId,
            ...(locator?.message ? { message: locator.message } : {}),
            ...(body ? { body } : {}),
            capturedAt: metadata?.capturedAt,
            conflict: metadata?.conflict,
          },
        }
      : {}),
  }
}

export function archiveRecallMatch(
  { text, archivedAt: _archivedAt, ...match }: ArchiveRecallRow,
  first: number,
): RecallContextMatch {
  const start = Math.max(0, first - 120)
  return { ...match, snippet: text.slice(start, start + RECALL_SNIPPET_CHARS) }
}

/**
 * Query the archive: case-insensitive whole-word terms, ALL of which must
 * appear in a result's text (AND semantics). Scans EVERY snapshot regardless
 * of `action`: `tool_result_eviction` snapshots (D26) are first-class recall
 * sources and share this same bounded-snippet scanner. Newest snapshots win. Returns
 * bounded snippets plus provenance (archive timestamps) so the caller knows
 * the content is PRE-COMPACTION and possibly stale — verify against live
 * files before acting on it.
 */
export function recallFromArchive(
  archive: ContextArchiveSnapshot[] | undefined,
  query: string,
): RecallContextResult {
  const empty: RecallContextResult = {
    matches: [],
    snapshotsSearched: 0,
    archivedAt: [],
  }
  if (!archive || archive.length === 0) return empty
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
  if (terms.length === 0) return empty

  const matches: RecallContextResult['matches'] = []
  // snapshotsSearched must report the scan's ACTUAL progress, not the archive
  // length: an early exit (result cap hit) stops mid-archive, so only the
  // snapshots actually visited count as searched.
  let snapshotsSearched = 0
  for (const snapshot of [...archive].reverse()) {
    snapshotsSearched += 1
    for (let i = snapshot.messages.length - 1; i >= 0; i--) {
      if (matches.length >= RECALL_MAX_RESULTS) {
        return {
          matches,
          snapshotsSearched,
          archivedAt: [...archive].reverse().map((s) => s.archivedAt),
        }
      }
      const row = getArchiveRecallRow(snapshot, i)
      if (!row) continue
      const lowered = row.text.toLowerCase()
      if (!terms.every((term) => lowered.includes(term))) continue
      const first = Math.min(...terms.map((term) => lowered.indexOf(term)))
      matches.push(archiveRecallMatch(row, first))
    }
  }
  const archivedAt = [...archive].reverse().map((s) => s.archivedAt)
  return {
    matches,
    snapshotsSearched,
    archivedAt,
  }
}

/**
 * Exact source-call retrieval. Verified originals outrank newer pointers and
 * excerpts; conflicting source identities fail closed. A bounded UTF-8 byte page
 * carries its complete-text hash/reference. Legacy newest-copy behavior remains
 * available with explicitly unknown fullness and degraded status, never original
 * credit. This helper is pure; the tool handler adds host-bound durable lookup.
 */
export function recallFromArchiveByToolCallId(
  archive: ContextArchiveSnapshot[] | undefined,
  toolCallId: string,
  options: {
    bodies?: Record<string, ContextArchiveBody>
    sourceRunId?: string
    expectedSha256?: string
    offsetBytes?: number
    maxBytes?: number
    now?: number
  } = {},
): RecallContextResult {
  const conversation = isReservedConversationArchiveKey(toolCallId)
  const missingConversation = {
    status: 'missing' as const,
    reason: 'No exact retained conversation original exists for this reference.',
  }
  if (!archive || archive.length === 0) {
    return {
      matches: [], snapshotsSearched: 0, archivedAt: [],
      ...(conversation ? missingConversation : {}),
    }
  }
  const selected = selectArchiveOriginal(archive, toolCallId, options)
  if (selected) {
    const base = {
      snapshotsSearched: archive.length,
      archivedAt: [...archive].reverse().map((s) => s.archivedAt),
    }
    if ('status' in selected) return { ...base, ...selected, matches: [] }
    const page = pageContextArchiveBody(selected.body, options)
    if ('status' in page) return { ...base, ...page, matches: [] }
    const message = selected.snapshot.messages[selected.index]
    const provenance = {
      ...selected.provenance,
      kind:
        page.startByte === 0 && page.endByte === selected.body.utf8Bytes
          ? ('original' as const)
          : ('excerpt' as const),
      retainedRange: { startByte: page.startByte, endByte: page.endByte },
    }
    return {
      ...base,
      status: 'ok',
      matches: [
        {
          step: selected.provenance.step,
          toolName: contextArchiveLocator(message, provenance)?.name ?? 'conversation',
          toolCallId,
          runId: provenance.sourceRunId ?? selected.snapshot.runId,
          snippet: page.text,
          provenance,
          body: selected.provenance.body,
          page: {
            startByte: page.startByte,
            endByte: page.endByte,
            nextOffset: page.nextOffset,
          },
        },
      ],
    }
  }
  if (conversation) return {
    ...missingConversation, matches: [],
    snapshotsSearched: archive.length, archivedAt: [...archive].reverse().map((snapshot) => snapshot.archivedAt),
  }
  // Newest-first provenance, the same ordering `recallFromArchive` reports.
  const archivedAt = [...archive].reverse().map((s) => s.archivedAt)
  let snapshotsSearched = 0
  for (const snapshot of [...archive].reverse()) {
    snapshotsSearched += 1
    for (let i = snapshot.messages.length - 1; i >= 0; i--) {
      const message = snapshot.messages[i]
      // Legacy synthetic conversation IDs are not tool call selectors.
      if (
        message.role !== 'tool' || message.toolCallId !== toolCallId ||
        message.toolName.startsWith('@openbuff/transcript:')
      ) continue
      const metadata = snapshot.provenance?.[i]
      const sourceRunId = metadata?.sourceRunId ?? snapshot.runId
      if (options.sourceRunId !== undefined && sourceRunId !== options.sourceRunId) continue
      const step = metadata?.step ?? stepProvenance(snapshot, i)
      const entry = getArchiveRecallEntry(message, step)
      if (entry.text) {
        if (metadata && metadata.kind !== 'unknown')
          return {
            matches: [],
            snapshotsSearched,
            archivedAt,
            status: 'unavailable',
            reason:
              'This is an excerpt/pointer without a retained original; obtain the original from the host archive.',
          }
        if (options.expectedSha256 !== undefined)
          return {
            matches: [],
            snapshotsSearched,
            archivedAt,
            status: 'unavailable',
            reason:
              'Legacy unknown-fullness content cannot attest an expected original hash.',
          }
        const page = pageContextArchiveBody(
          createContextArchiveBody(
            // Do not re-encode strings already normalized at archive write time.
            archiveToolText(message),
          ),
          {
            offsetBytes: options.offsetBytes,
            maxBytes: options.maxBytes ?? CONTEXT_ARCHIVE_MAX_PAGE_BYTES,
          },
        )
        if ('status' in page)
          return { ...page, matches: [], snapshotsSearched, archivedAt }
        return {
          status: 'degraded',
          reason:
            'Legacy archive fullness is unknown; this page is not a verified original.',
          matches: [
            {
              step,
              toolName: entry.toolName,
              toolCallId,
              runId: sourceRunId,
              snippet: page.text,
              provenance: {
                kind: 'unknown',
                sourceRunId,
                step,
                toolCallId,
              },
              page: {
                startByte: page.startByte,
                endByte: page.endByte,
                nextOffset: page.nextOffset,
              },
            },
          ],
          snapshotsSearched,
          archivedAt,
        }
      }
    }
  }
  // Miss: the whole archive was visited; keep the identical result shape.
  return {
    matches: [],
    snapshotsSearched: archive.length,
    archivedAt,
  }
}
