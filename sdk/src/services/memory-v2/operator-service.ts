import { createHash } from 'node:crypto'

import {
  MemoryAppendOutcomeSchema,
  MemoryAppendRequestSchema,
  MemoryConsolidationOutcomeSchema,
  MemoryConsolidationRequestSchema,
  MemoryCorrectionOutcomeSchema,
  MemoryCorrectionRequestSchema,
  MemoryEventDraftSchema,
  MemoryEventEnvelopeSchema,
  MemoryExportManifestV2Schema,
  MemoryExportOutcomeSchema,
  MemoryExportRequestSchema,
  MemoryHealthSchema,
  MemoryManifestExportOutcomeSchema,
  MemoryManifestExportRequestSchema,
  MemoryManifestImportOutcomeSchema,
  MemoryManifestImportRequestSchema,
  MemoryCompactionOutcomeSchema,
  MemoryCompactionRequestSchema,
  MemoryProjectionRepairOutcomeSchema,
  MemoryProjectionRepairRequestSchema,
  MemoryQueryOutcomeSchema,
  MemoryRetrievalRequestSchema,
  MemoryRebuildOutcomeSchema,
  MemoryRebuildRequestSchema,
  MemoryRevalidationOutcomeSchema,
  MemoryRevalidationRequestSchema,
  MemoryVerifyOutcomeSchema,
  MemoryVerifyRequestSchema,
  type MemoryCompactionOutcome,
  type MemoryConsolidationOutcome,
  type MemoryCorrectionOutcome,
  type MemoryEventDraft,
  type MemoryEventEnvelope,
  type MemoryEventId,
  type MemoryExportManifestV2,
  type MemoryExportEventV2,
  type MemoryManifestExportOutcome,
  type MemoryManifestImportOutcome,
  type MemoryObservation,
  type MemoryOperationError,
  type MemoryProjectionRepairOutcome,
  type MemoryRevalidationOutcome,
  type MemorySelector,
  type ProjectId,
} from '@codebuff/common/types/memory-v2'

import { ReviewedMemoryProposalService } from './reviewed-proposals'
import { type ReviewedMemoryWorkspaceOptions } from './reviewed-workspace'
import type { MemoryRepositoryV2 } from './types'
import {
  COMPACTION_ELIGIBILITY_MODEL_VERSION,
  selectCompactionCandidates,
  type GCRelevantEnvelope,
} from '@codebuff/common/util/compaction-eligibility'

const EXPORT_PAGE_SIZE = 1_000
const MAX_CANONICAL_EVENTS = 10_000
const MAX_GROUP_SOURCES = 19
const MAX_MANIFEST_EVENTS_ENCODED_BYTES = 32 * 1024 * 1024
const MAX_EXPORT_WARNINGS = 100
const SHA256_ZERO = `sha256:${'0'.repeat(64)}`
const COMPACTION_STORE_BYTES_THRESHOLD = 134_217_728
const COMPACTION_EVENT_COUNT_THRESHOLD = 20_000
const COMPACTION_APPLY_MAX_EVENTS = 100
const MAX_COMPACTION_WARNINGS = 100

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function jsonStringEncodedBytes(value: string, budget: number): number {
  let bytes = 2
  for (let index = 0; index < value.length && bytes <= budget; index++) {
    const code = value.charCodeAt(index)
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      bytes += 2
    } else if (code <= 0x1f) {
      bytes += 6
    } else if (code <= 0x7f) {
      bytes++
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(index + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4
        index++
      } else {
        bytes += 6
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6
    } else {
      bytes += 3
    }
  }
  return bytes
}

function encodedJsonExceeds(value: unknown, budget: number): boolean {
  type Work =
    | { kind: 'value'; value: unknown }
    | { kind: 'leave'; value: object }
  const work: Work[] = [{ kind: 'value', value }]
  const active = new WeakSet<object>()
  let bytes = 0
  const add = (amount: number) => {
    bytes += amount
    return bytes > budget
  }
  while (work.length > 0 && bytes <= budget) {
    const item = work.pop()!
    if (item.kind === 'leave') {
      active.delete(item.value)
      continue
    }
    const current = item.value
    if (current === null) {
      add(4)
    } else if (typeof current === 'string') {
      add(jsonStringEncodedBytes(current, budget - bytes))
    } else if (typeof current === 'number') {
      add(Number.isFinite(current) ? String(current).length : 4)
    } else if (typeof current === 'boolean') {
      add(current ? 4 : 5)
    } else if (Array.isArray(current)) {
      if (active.has(current)) return true
      active.add(current)
      if (add(2 + Math.max(0, current.length - 1))) break
      work.push({ kind: 'leave', value: current })
      for (let index = current.length - 1; index >= 0; index--) {
        work.push({ kind: 'value', value: current[index] })
      }
    } else if (isRecord(current)) {
      if (active.has(current)) return true
      active.add(current)
      const entries = Object.entries(current)
      if (add(2 + Math.max(0, entries.length - 1) + entries.length)) break
      work.push({ kind: 'leave', value: current })
      for (let index = entries.length - 1; index >= 0; index--) {
        const [key, child] = entries[index]!
        work.push({ kind: 'value', value: child })
        work.push({ kind: 'value', value: key })
      }
    } else {
      add(4)
    }
  }
  return bytes > budget
}

function manifestEventsExceedBudget(input: unknown): boolean {
  if (
    !isRecord(input) ||
    !isRecord(input.manifest) ||
    !('events' in input.manifest)
  )
    return false
  return encodedJsonExceeds(
    input.manifest.events,
    MAX_MANIFEST_EVENTS_ENCODED_BYTES,
  )
}

function stableJson(value: unknown): string {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  ) {
    return JSON.stringify(value)
  }
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(null)
}

/**
 * Standard SHA-256 via node:crypto (the same capability the sdk memory-v2
 * coordinator already imports). Byte-identical to the removed hand-rolled
 * implementation (verified across empty/short/JSON/1MB/unicode vectors), so
 * derived event/observation ids and manifest checksums are unchanged.
 */
function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

const digest = (value: unknown): string => `sha256:${sha256(stableJson(value))}`
const derivedId = (kind: 'event' | 'observation', value: unknown): string =>
  `${kind}:${sha256(stableJson(value))}`

const operationalError = (
  code: MemoryOperationError['code'],
  message: string,
  retryable = false,
): MemoryOperationError => ({
  code,
  message: message.slice(0, 4_096),
  retryable,
})

class ExpectedOperationFailure extends Error {
  constructor(readonly operationError: MemoryOperationError) {
    super(operationError.message)
  }
}

const failedError = (error: unknown): MemoryOperationError =>
  error instanceof ExpectedOperationFailure
    ? error.operationError
    : operationalError('internal', 'Memory operator failed', true)

const eventOrder = (
  left: MemoryEventEnvelope,
  right: MemoryEventEnvelope,
): number =>
  left.sequence - right.sequence || left.eventId.localeCompare(right.eventId)

function selectorFacet(selector: MemorySelector): string {
  switch (selector.kind) {
    case 'file':
      return `file:${selector.path.replaceAll('\\', '/').toLowerCase()}`
    case 'line-range':
      return `line:${selector.path.replaceAll('\\', '/').toLowerCase()}:${selector.startLine}:${selector.endLine}`
    case 'symbol':
      return `symbol:${selector.path.replaceAll('\\', '/').toLowerCase()}:${selector.symbol}:${selector.occurrence}`
    case 'json-pointer':
      return `json:${selector.path.replaceAll('\\', '/').toLowerCase()}:${selector.pointer}`
    case 'uri-fragment':
      return `uri:${selector.uri.toLowerCase()}#${selector.fragment}`
    case 'chunk':
      return `chunk:${selector.path.replaceAll('\\', '/').toLowerCase()}#${selector.chunkId}:${selector.startLine}-${selector.endLine}`
  }
}

interface ActiveObservation {
  observation: MemoryObservation
  sourceEventId: MemoryEventEnvelope['eventId']
}

function activeObservations(
  events: MemoryEventEnvelope[],
): Map<string, ActiveObservation> {
  const active = new Map<string, ActiveObservation>()
  for (const event of events) {
    switch (event.eventType) {
      case 'observation.recorded':
        active.set(event.payload.observation.observationId, {
          observation: event.payload.observation,
          sourceEventId: event.eventId,
        })
        break
      case 'claim.consolidated':
        for (const id of event.payload.sourceObservationIds) active.delete(id)
        active.set(event.payload.canonicalObservation.observationId, {
          observation: event.payload.canonicalObservation,
          sourceEventId: event.eventId,
        })
        break
      case 'claim.corrected':
        active.delete(event.payload.observationId)
        active.set(event.payload.correction.observationId, {
          observation: event.payload.correction,
          sourceEventId: event.eventId,
        })
        break
      case 'claim.forgotten':
        for (const id of event.payload.observationIds) active.delete(id)
        break
      case 'claim.superseded':
        active.delete(event.payload.observationId)
        break
    }
  }
  return active
}

function observationTaskIds(
  events: MemoryEventEnvelope[],
): Map<string, string> {
  const tasks = new Map<string, string>()
  for (const event of events) {
    if (event.eventType === 'observation.recorded') {
      tasks.set(
        event.payload.observation.observationId,
        event.payload.observation.taskId,
      )
    } else if (event.eventType === 'claim.consolidated') {
      tasks.set(
        event.payload.canonicalObservation.observationId,
        event.payload.canonicalObservation.taskId,
      )
    } else if (event.eventType === 'claim.corrected') {
      tasks.set(
        event.payload.correction.observationId,
        event.payload.correction.taskId,
      )
    }
  }
  return tasks
}

function staleObservationReasons(
  events: MemoryEventEnvelope[],
): Map<string, Set<'forgotten' | 'superseded' | 'corrected'>> {
  const stale = new Map<string, Set<'forgotten' | 'superseded' | 'corrected'>>()
  const add = (
    id: string,
    reason: 'forgotten' | 'superseded' | 'corrected',
  ) => {
    const reasons = stale.get(id) ?? new Set()
    reasons.add(reason)
    stale.set(id, reasons)
  }
  for (const event of events) {
    if (event.eventType === 'claim.forgotten') {
      for (const id of event.payload.observationIds) add(id, 'forgotten')
    } else if (event.eventType === 'claim.superseded') {
      add(event.payload.observationId, 'superseded')
    } else if (event.eventType === 'claim.corrected') {
      add(event.payload.observationId, 'corrected')
    } else if (event.eventType === 'claim.consolidated') {
      for (const id of event.payload.sourceObservationIds) add(id, 'superseded')
    }
  }
  return stale
}

const normalizeSensitiveKey = (key: string): string =>
  key.replace(/[^A-Za-z0-9]/g, '').toLowerCase()
const SENSITIVE_KEYS = new Set([
  'excerpt',
  'content',
  'body',
  'stdout',
  'stderr',
  'log',
  'logs',
  'secret',
  'secrets',
  'token',
  'tokens',
  'password',
  'passwords',
  'passwd',
  'authorization',
  'cookie',
  'raw',
  'apikey',
  'clientsecret',
  'privatekey',
  'accesstoken',
  'refreshtoken',
])
const isSensitiveKey = (key: string): boolean =>
  SENSITIVE_KEYS.has(normalizeSensitiveKey(key))
const PRIVATE_KEY_PEM =
  /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g
const SECRET_ASSIGNMENT =
  /(\b(?:[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY)[A-Z0-9_]*|CLIENT[_-]?SECRET|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|apiKey|clientSecret|privateKey|accessToken|refreshToken|password)\s*[=:]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi
const BEARER_TOKEN = /(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi
const GITHUB_TOKEN = /\b(?:ghp_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+)\b/g
const AWS_ACCESS_ID = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g

interface SanitizationStats {
  redactedValues: number
}

function replaceRedacted(
  value: string,
  pattern: RegExp,
  replacement: string | ((match: string, ...groups: string[]) => string),
  stats: SanitizationStats,
): string {
  return value.replace(pattern, (...args: [string, ...unknown[]]) => {
    stats.redactedValues++
    if (typeof replacement === 'string') return replacement
    const groups = args.slice(1, -2).map(String)
    return replacement(args[0], ...groups)
  })
}

function redactString(value: string, stats: SanitizationStats): string {
  let redacted = replaceRedacted(value, PRIVATE_KEY_PEM, '[REDACTED]', stats)
  redacted = replaceRedacted(
    redacted,
    SECRET_ASSIGNMENT,
    (_match, prefix, secretValue) => {
      const quote =
        secretValue.startsWith('"') || secretValue.startsWith("'")
          ? secretValue[0]
          : ''
      return `${prefix}${quote}[REDACTED]${quote}`
    },
    stats,
  )
  redacted = replaceRedacted(
    redacted,
    BEARER_TOKEN,
    (_match, prefix) => `${prefix}[REDACTED]`,
    stats,
  )
  redacted = replaceRedacted(redacted, GITHUB_TOKEN, '[REDACTED]', stats)
  redacted = replaceRedacted(redacted, AWS_ACCESS_ID, '[REDACTED]', stats)
  redacted = replaceRedacted(
    redacted,
    /(?:^|\s)\/home\/[^\s/]+/g,
    ' [redacted-home]',
    stats,
  )
  redacted = replaceRedacted(
    redacted,
    /(?:^|\s)\/(?:Users|private|etc|var|tmp)\/[^\s]*/g,
    ' [redacted-path]',
    stats,
  )
  return replaceRedacted(
    redacted,
    /[A-Za-z]:\\Users\\[^\s\\]+(?:\\[^\s]*)?/g,
    '[redacted-home]',
    stats,
  ).trim()
}

function sanitizeJson(value: unknown, stats: SanitizationStats): unknown {
  if (typeof value === 'string') return redactString(value, stats)
  if (Array.isArray(value))
    return value.map((child) => sanitizeJson(child, stats))
  if (!isRecord(value)) return value
  const sanitized: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (isSensitiveKey(key)) {
      stats.redactedValues++
      continue
    }
    sanitized[key] = sanitizeJson(child, stats)
  }
  return sanitized
}

function sanitizeEvent(sourceEvent: MemoryEventEnvelope): {
  event?: MemoryEventEnvelope
  redactedValues: number
} {
  const candidate = structuredClone(sourceEvent)
  const stats: SanitizationStats = { redactedValues: 0 }
  const removeExcerpt = (evidence: { excerpt?: string }) => {
    if (evidence.excerpt !== undefined) {
      delete evidence.excerpt
      stats.redactedValues++
    }
  }
  if (candidate.eventType === 'observation.recorded') {
    for (const evidence of candidate.payload.observation.evidence)
      removeExcerpt(evidence)
  } else if (candidate.eventType === 'claim.consolidated') {
    for (const evidence of candidate.payload.canonicalObservation.evidence)
      removeExcerpt(evidence)
  } else if (candidate.eventType === 'claim.corrected') {
    for (const evidence of candidate.payload.correction.evidence)
      removeExcerpt(evidence)
  } else if (candidate.eventType === 'evidence.attached') {
    for (const evidence of candidate.payload.evidence) removeExcerpt(evidence)
  } else if (candidate.eventType === 'evidence.rebound') {
    removeExcerpt(candidate.payload.evidence)
  }
  const parsed = MemoryEventEnvelopeSchema.safeParse(
    sanitizeJson(candidate, stats),
  )
  return {
    ...(parsed.success ? { event: parsed.data } : {}),
    redactedValues: stats.redactedValues,
  }
}

const isVerificationLifecycleEvent = (event: MemoryEventEnvelope): boolean =>
  event.eventType === 'evidence.verified' ||
  event.eventType === 'evidence.invalidated' ||
  event.eventType === 'evidence.rebound'

function manifestChecksum(manifest: MemoryExportManifestV2): string {
  const { checksum: _checksum, ...unsigned } = manifest
  return digest(unsigned)
}

function renderMarkdown(manifest: MemoryExportManifestV2): string {
  const lines = [
    '# Memory V2 Export',
    '',
    '> Generated, non-authoritative artifact. Do not treat this file as canonical memory.',
    '',
    `- Project: \`${manifest.projectId}\``,
    `- Generated: ${manifest.generatedAt}`,
    `- Canonical events: ${manifest.canonicalEventCount}`,
    `- Included events: ${manifest.events.length}`,
    `- Checksum: \`${manifest.checksum}\``,
    `- Stale included: ${manifest.stalePolicy.includeStale}`,
    '',
    '## Events',
  ]
  for (const item of manifest.events) {
    lines.push(
      '',
      `- **${item.event.eventType}** \`${item.event.eventId}\` (sequence ${item.event.sequence}, ${item.lifecycle})`,
    )
  }
  return lines.join('\n').slice(0, 1_000_000)
}

function compactionWarnings(
  eventCount: number,
  bytes: number | null,
): string[] {
  const warnings: string[] = []
  if (bytes !== null && bytes >= COMPACTION_STORE_BYTES_THRESHOLD) {
    warnings.push(
      `Store size ${bytes} bytes exceeds 128MB compaction threshold (134217728 bytes).`.slice(
        0,
        512,
      ),
    )
  }
  if (eventCount >= COMPACTION_EVENT_COUNT_THRESHOLD) {
    warnings.push(
      `Event count ${eventCount} exceeds 20000 compaction threshold (20k events).`.slice(
        0,
        512,
      ),
    )
  }
  return warnings.slice(0, MAX_COMPACTION_WARNINGS)
}

export class MemoryV2OperatorService {
  private readonly reviewed = new Map<
    ProjectId,
    ReviewedMemoryProposalService
  >()

  private readonly reviewedWorkspace?: ReviewedMemoryWorkspaceOptions

  constructor(
    private readonly repository: MemoryRepositoryV2,
    reviewedWorkspace?: ReviewedMemoryWorkspaceOptions,
  ) {
    this.reviewedWorkspace = reviewedWorkspace && Object.freeze({ ...reviewedWorkspace })
  }

  /** Explicit operator-host composition, not a run/tool capability. A bare
   * client has no operator surface. The host must own project selection and
   * use an append-only repository with atomic expectedTail (including a new
   * tail for compaction); candidate data cannot opt itself into this path. */
  reviewedProposals(projectId: ProjectId): ReviewedMemoryProposalService {
    let service = this.reviewed.get(projectId)
    if (!service) {
      service = new ReviewedMemoryProposalService(
        projectId,
        () => this.allEvents(projectId, MAX_CANONICAL_EVENTS, true),
        (input, bound) => this.correctWithBasis(input, bound),
        this.reviewedWorkspace?.projectId === projectId ? this.reviewedWorkspace : undefined,
      )
      this.reviewed.set(projectId, service)
    }
    return service
  }

  private async allEvents(
    projectId: MemoryEventEnvelope['projectId'],
    maxEvents = MAX_CANONICAL_EVENTS,
    requireExact = false,
  ): Promise<MemoryEventEnvelope[]> {
    const events: MemoryEventEnvelope[] = []
    const eventIds = new Set<MemoryEventId>()
    let afterEventId: MemoryEventEnvelope['eventId'] | undefined
    const cursors = new Set<string>()
    while (true) {
      const request = MemoryExportRequestSchema.parse({
        schemaVersion: 2,
        projectId,
        ...(afterEventId ? { afterEventId } : {}),
        limit: EXPORT_PAGE_SIZE,
      })
      const outcome = MemoryExportOutcomeSchema.parse(
        await this.repository.export(request),
      )
      if (outcome.outcome !== 'page') {
        throw new ExpectedOperationFailure(
          operationalError(
            outcome.error.code,
            'Memory repository export failed',
            outcome.error.retryable,
          ),
        )
      }
      if (requireExact) {
        const pageTail = outcome.events.at(-1)?.eventId
        if (
          outcome.skippedUnknownCount ||
          outcome.rawTailEventId !== pageTail ||
          (outcome.nextAfterEventId !== null &&
            outcome.nextAfterEventId !== pageTail)
        )
          throw new Error('Incomplete canonical event page')
        let previousSequence = events.at(-1)?.sequence ?? -1
        for (const event of outcome.events) {
          if (
            event.projectId !== projectId ||
            event.sequence <= previousSequence ||
            eventIds.has(event.eventId)
          )
            throw new Error('Invalid canonical event order or identity')
          previousSequence = event.sequence
          eventIds.add(event.eventId)
        }
      }
      events.push(...outcome.events)
      if (events.length > maxEvents)
        throw new Error('Canonical event limit exceeded')
      if (outcome.nextAfterEventId === null) return events.sort(eventOrder)
      if (cursors.has(outcome.nextAfterEventId))
        throw new Error('Repository export cursor repeated')
      cursors.add(outcome.nextAfterEventId)
      afterEventId = outcome.nextAfterEventId
    }
  }

  async consolidate(input: unknown): Promise<MemoryConsolidationOutcome> {
    const parsed = MemoryConsolidationRequestSchema.safeParse(input)
    if (!parsed.success) {
      return MemoryConsolidationOutcomeSchema.parse({
        outcome: 'rejected',
        error: operationalError(
          'invalid-request',
          'Invalid consolidation request',
        ),
      })
    }
    const request = parsed.data
    try {
      const events = await this.allEvents(
        request.projectId,
        Number.MAX_SAFE_INTEGER,
      )
      const current = activeObservations(events)
      const grouped = new Map<string, ActiveObservation[]>()
      for (const active of current.values()) {
        const observation = active.observation
        if (observation.tags.includes('consolidation-candidate')) continue
        if (request.taskId && observation.taskId !== request.taskId) continue
        const selector =
          observation.selectors?.[0] ?? observation.evidence[0]?.selector
        const facet = selector
          ? selectorFacet(selector)
          : observation.evidence[0]?.artifact.location
            ? `artifact:${observation.evidence[0].artifact.location.replaceAll('\\', '/').toLowerCase()}`
            : undefined
        if (!facet) continue
        const key = `${facet}\u0000${observation.kind}`
        const values = grouped.get(key) ?? []
        values.push(active)
        grouped.set(key, values)
      }
      const candidates = [...grouped.entries()]
        .filter(([, values]) => values.length >= 2)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, values]) => {
          const sources = values
            .sort((left, right) =>
              left.observation.observationId.localeCompare(
                right.observation.observationId,
              ),
            )
            .slice(0, MAX_GROUP_SOURCES)
          const [facet, observationKind] = key.split('\u0000')
          const taskId = sources[0]!.observation.taskId
          const sourceObservationIds = sources.map(
            ({ observation }) => observation.observationId,
          )
          const canonicalObservationId = derivedId('observation', {
            projectId: request.projectId,
            policyVersion: request.policyVersion,
            taskId,
            facet,
            observationKind,
            sourceObservationIds,
          })
          return {
            taskId,
            facet,
            observationKind,
            sourceObservationIds,
            canonicalObservationId,
            sources,
          }
        })
        .filter((candidate) => !current.has(candidate.canonicalObservationId))
        .slice(0, request.maxGroups)
      if (candidates.length === 0) {
        return MemoryConsolidationOutcomeSchema.parse({
          outcome: 'no-op',
          reason: 'No active observation groups are eligible for consolidation',
        })
      }
      const plannedEvents: MemoryEventDraft[] = []
      for (const candidate of candidates) {
        const observedAt = candidate.sources
          .map(({ observation }) => observation.observedAt)
          .sort()
          .at(-1)!
        const mergedEvidence = candidate.sources
          .flatMap(({ observation }) => observation.evidence)
          .slice(0, 8)
        const mergedSelectors = (() => {
          const seen = new Set<string>()
          const merged: NonNullable<
            ActiveObservation['observation']['selectors']
          > = []
          for (const { observation } of candidate.sources) {
            for (const selector of observation.selectors ?? []) {
              const key = JSON.stringify(selector)
              if (seen.has(key)) continue
              seen.add(key)
              merged.push(selector)
              if (merged.length >= 5) break
            }
            if (merged.length >= 5) break
          }
          return merged.length > 0 ? merged : undefined
        })()
        const canonicalObservation = {
          observationId: candidate.canonicalObservationId,
          taskId: candidate.taskId,
          kind: candidate.observationKind,
          summary: `Candidate summary of ${candidate.sourceObservationIds.length} ${candidate.observationKind} observations for ${(candidate.facet ?? '').slice(0, 128)}`,
          detail: `Derived from observations ${candidate.sourceObservationIds.join(', ')} under policy ${request.policyVersion}. Facet ${candidate.facet}. Sources: ${candidate.sources
            .slice(0, 3)
            .map(({ observation }) => observation.summary.slice(0, 200))
            .join(' | ')}`,
          confidence: Math.min(
            ...candidate.sources.map(
              ({ observation }) => observation.confidence,
            ),
          ),
          evidence: mergedEvidence,
          selectors: mergedSelectors,
          provenance: {
            origin: 'derived' as const,
            recordedBy: 'memory-v2-operator',
            sourceEventIds: candidate.sources.map(
              ({ sourceEventId }) => sourceEventId,
            ),
            sourceSessionId: request.sessionId,
            metadata: {
              policyVersion: request.policyVersion,
              sourceObservationIds: candidate.sourceObservationIds,
            },
          },
          tags: ['consolidation-candidate', request.policyVersion.slice(0, 64)],
          observedAt,
        }
        // Cross-task semantic summaries are source-linked candidates. They
        // never retract source facts, inherit verification, or activate policy.
        const payload = {
          payloadSchemaVersion: 1 as const,
          observation: canonicalObservation,
        }
        plannedEvents.push(
          MemoryEventDraftSchema.parse({
            schemaVersion: 2,
            eventSchemaVersion: 1,
            eventType: 'observation.recorded',
            eventId: derivedId('event', {
              type: 'observation.recorded',
              payload,
            }),
            projectId: request.projectId,
            sessionId: request.sessionId,
            occurredAt: observedAt,
            payload,
          }),
        )
      }
      const visibleCandidates = candidates.map(
        ({ sources: _sources, ...candidate }) => candidate,
      )
      if (request.mode === 'preview') {
        return MemoryConsolidationOutcomeSchema.parse({
          outcome: 'preview',
          candidates: visibleCandidates,
          plannedEvents,
        })
      }
      const append = MemoryAppendOutcomeSchema.parse(
        await this.repository.append(
          MemoryAppendRequestSchema.parse({
            schemaVersion: 2,
            projectId: request.projectId,
            events: plannedEvents,
          }),
        ),
      )
      if (append.outcome !== 'appended') {
        return MemoryConsolidationOutcomeSchema.parse(append)
      }
      return MemoryConsolidationOutcomeSchema.parse({
        outcome: 'applied',
        candidates: visibleCandidates,
        plannedEvents,
        entries: append.entries,
      })
    } catch (error) {
      return MemoryConsolidationOutcomeSchema.parse({
        outcome: 'failed',
        error: failedError(error),
      })
    }
  }

  async correct(input: unknown): Promise<MemoryCorrectionOutcome> {
    return this.correctWithBasis(input)
  }

  private async correctWithBasis(
    input: unknown,
    bound?: {
      events: MemoryEventEnvelope[]
      eventId: MemoryEventId
      expectedTail: MemoryEventId
    },
  ): Promise<MemoryCorrectionOutcome> {
    const parsed = MemoryCorrectionRequestSchema.safeParse(input)
    if (!parsed.success) {
      return MemoryCorrectionOutcomeSchema.parse({
        outcome: 'rejected',
        error: operationalError(
          'invalid-request',
          'Invalid correction request',
        ),
      })
    }
    const request = parsed.data
    try {
      const action = request.action
      const targetObservationIds =
        action.kind === 'forget'
          ? action.observationIds
          : action.kind === 'supersede'
            ? [action.observationId, action.supersededByObservationId]
            : [action.observationId]
      if (
        action.kind === 'supersede' &&
        action.observationId === action.supersededByObservationId
      ) {
        return MemoryCorrectionOutcomeSchema.parse({
          outcome: 'rejected',
          error: operationalError(
            'invalid-request',
            'An observation cannot supersede itself',
          ),
        })
      }
      const tasks = observationTaskIds(
        bound?.events ?? (await this.allEvents(request.projectId)),
      )
      const targetTasks = targetObservationIds.map((observationId) =>
        tasks.get(observationId),
      )
      const targetIsInvalid =
        targetTasks.some((taskId) => taskId === undefined) ||
        targetTasks.some((taskId) => taskId !== request.taskId) ||
        (action.kind === 'correct' &&
          action.correction.taskId !== targetTasks[0])
      if (targetIsInvalid) {
        return MemoryCorrectionOutcomeSchema.parse({
          outcome: 'rejected',
          error: operationalError(
            'invalid-request',
            'Observation target is missing or outside the requested task',
          ),
        })
      }
      if (action.kind === 'supersede') {
        const events = await this.allEvents(request.projectId)
        if (!activeObservations(events).has(action.supersededByObservationId)) {
          return MemoryCorrectionOutcomeSchema.parse({
            outcome: 'rejected',
            error: operationalError(
              'invalid-request',
              'The superseding observation must be active',
            ),
          })
        }
      }
      const event = (() => {
        if (action.kind === 'correct') {
          return {
            eventType: 'claim.corrected' as const,
            payload: {
              payloadSchemaVersion: 1 as const,
              observationId: action.observationId,
              correction: action.correction,
              reason: action.reason,
            },
          }
        }
        if (action.kind === 'forget') {
          return {
            eventType: 'claim.forgotten' as const,
            payload: {
              payloadSchemaVersion: 1 as const,
              ...action,
              kind: undefined,
            },
          }
        }
        if (action.kind === 'supersede') {
          return {
            eventType: 'claim.superseded' as const,
            payload: {
              payloadSchemaVersion: 1 as const,
              observationId: action.observationId,
              supersededByObservationId: action.supersededByObservationId,
              reason: action.reason,
            },
          }
        }
        return {
          eventType: 'claim.pinned' as const,
          payload: {
            payloadSchemaVersion: 1 as const,
            observationId: action.observationId,
            reason: action.reason,
            pinnedBy: action.pinnedBy,
            pinnedAt: request.occurredAt,
          },
        }
      })()
      const payload = Object.fromEntries(
        Object.entries(event.payload).filter(
          ([, value]) => value !== undefined,
        ),
      )
      const draft = MemoryEventDraftSchema.parse({
        schemaVersion: 2,
        eventSchemaVersion: 1,
        eventType: event.eventType,
        eventId:
          bound?.eventId ??
          derivedId('event', { type: event.eventType, payload }),
        projectId: request.projectId,
        sessionId: request.sessionId,
        occurredAt: request.occurredAt,
        payload,
      })
      if (request.mode === 'preview') {
        return MemoryCorrectionOutcomeSchema.parse({
          outcome: 'preview',
          plannedEvents: [draft],
        })
      }
      const append = MemoryAppendOutcomeSchema.parse(
        await this.repository.append(
          MemoryAppendRequestSchema.parse({
            schemaVersion: 2,
            projectId: request.projectId,
            events: [draft],
            ...(bound
              ? { expectedTail: { kind: 'event', eventId: bound.expectedTail } }
              : {}),
          }),
        ),
      )
      if (append.outcome !== 'appended')
        return MemoryCorrectionOutcomeSchema.parse(append)
      if (
        bound &&
        (append.lastEventId !== draft.eventId ||
          append.entries.length !== 1 ||
          append.entries[0]?.eventId !== draft.eventId)
      ) {
        // An inconsistent acknowledgment says nothing about whether a write
        // landed. The reviewed service returns partial with read-only recovery.
        throw new Error('Reviewed correction append acknowledgment mismatch')
      }
      return MemoryCorrectionOutcomeSchema.parse({
        outcome: append.entries[0]!.duplicate ? 'no-op' : 'applied',
        ...(append.entries[0]!.duplicate
          ? { reason: 'The deterministic correction event already exists' }
          : { plannedEvents: [draft], entry: append.entries[0] }),
      })
    } catch (error) {
      return MemoryCorrectionOutcomeSchema.parse({
        outcome: 'failed',
        error: failedError(error),
      })
    }
  }

  async revalidate(input: unknown): Promise<MemoryRevalidationOutcome> {
    const parsed = MemoryRevalidationRequestSchema.safeParse(input)
    if (!parsed.success) {
      return MemoryRevalidationOutcomeSchema.parse({
        outcome: 'rejected',
        error: operationalError(
          'invalid-request',
          'Invalid revalidation request',
        ),
      })
    }
    const request = parsed.data
    const actions = [...request.actions].sort((left, right) =>
      stableJson(left).localeCompare(stableJson(right)),
    )
    try {
      const tasks = observationTaskIds(await this.allEvents(request.projectId))
      const targetTasks = actions.map((action) =>
        tasks.get(action.observationId),
      )
      if (
        targetTasks.some((taskId) => taskId === undefined) ||
        targetTasks.some((taskId) => taskId !== request.taskId)
      ) {
        return MemoryRevalidationOutcomeSchema.parse({
          outcome: 'rejected',
          error: operationalError(
            'invalid-request',
            'Observation target is missing or outside the requested task',
          ),
        })
      }
      if (request.mode === 'preview') {
        return MemoryRevalidationOutcomeSchema.parse({
          outcome: 'preview',
          actions,
        })
      }
      const results = []
      for (const action of actions) {
        const result = MemoryVerifyOutcomeSchema.parse(
          await this.repository.verify(
            MemoryVerifyRequestSchema.parse({
              schemaVersion: 2,
              projectId: request.projectId,
              sessionId: request.sessionId,
              action,
            }),
          ),
        )
        results.push({ action, result })
      }
      return MemoryRevalidationOutcomeSchema.parse({
        outcome: 'applied',
        results,
      })
    } catch (error) {
      return MemoryRevalidationOutcomeSchema.parse({
        outcome: 'failed',
        error: failedError(error),
      })
    }
  }

  async repair(input: unknown): Promise<MemoryProjectionRepairOutcome> {
    const parsed = MemoryProjectionRepairRequestSchema.safeParse(input)
    if (!parsed.success) {
      return MemoryProjectionRepairOutcomeSchema.parse({
        outcome: 'rejected',
        error: operationalError(
          'invalid-request',
          'Invalid projection repair request',
        ),
      })
    }
    const request = parsed.data
    try {
      const beforeEvents = await this.allEvents(request.projectId)
      const before = {
        eventCount: beforeEvents.length,
        checksum: digest(beforeEvents),
      }
      if (request.mode === 'preview') {
        return MemoryProjectionRepairOutcomeSchema.parse({
          outcome: 'preview',
          before,
        })
      }
      const rebuild = MemoryRebuildOutcomeSchema.parse(
        await this.repository.rebuild(
          MemoryRebuildRequestSchema.parse({
            schemaVersion: 2,
            projectId: request.projectId,
            rebuildId: request.rebuildId,
            projectionNames: request.projectionNames,
            ...(request.fromEventId
              ? { fromEventId: request.fromEventId }
              : {}),
          }),
        ),
      )
      if (rebuild.outcome !== 'rebuilt')
        return MemoryProjectionRepairOutcomeSchema.parse(rebuild)
      const afterEvents = await this.allEvents(request.projectId)
      const after = {
        eventCount: afterEvents.length,
        checksum: digest(afterEvents),
      }
      if (
        before.eventCount !== after.eventCount ||
        before.checksum !== after.checksum
      ) {
        return MemoryProjectionRepairOutcomeSchema.parse({
          outcome: 'integrity-mismatch',
          before,
          after,
        })
      }
      return MemoryProjectionRepairOutcomeSchema.parse({
        outcome: 'repaired',
        before,
        after,
        rebuild,
      })
    } catch (error) {
      return MemoryProjectionRepairOutcomeSchema.parse({
        outcome: 'failed',
        error: failedError(error),
      })
    }
  }

  async exportManifest(input: unknown): Promise<MemoryManifestExportOutcome> {
    const parsed = MemoryManifestExportRequestSchema.safeParse(input)
    if (!parsed.success) {
      return MemoryManifestExportOutcomeSchema.parse({
        outcome: 'rejected',
        error: operationalError(
          'invalid-request',
          'Invalid manifest export request',
        ),
      })
    }
    const request = parsed.data
    try {
      const canonical = await this.allEvents(request.projectId)
      const stale = staleObservationReasons(canonical)
      const warnings: string[] = []
      const addWarning = (warning: string) => {
        if (warnings.length < MAX_EXPORT_WARNINGS)
          warnings.push(warning.slice(0, 512))
      }
      const exported: MemoryExportEventV2[] = []
      let excludedEventCount = 0
      let redactedValueCount = 0
      let verificationLifecycleCount = 0
      for (const sourceEvent of canonical) {
        if (isVerificationLifecycleEvent(sourceEvent))
          verificationLifecycleCount++
        const observationId =
          sourceEvent.eventType === 'observation.recorded'
            ? sourceEvent.payload.observation.observationId
            : undefined
        const reasons = observationId
          ? [...(stale.get(observationId) ?? [])].sort()
          : []
        if (reasons.length > 0 && !request.includeStale) {
          excludedEventCount++
          continue
        }
        const sanitized = sanitizeEvent(sourceEvent)
        redactedValueCount += sanitized.redactedValues
        if (!sanitized.event) {
          addWarning(
            `Omitted event ${sourceEvent.eventId}: sanitization could not preserve schema`,
          )
          continue
        }
        exported.push({
          event: sanitized.event,
          lifecycle: reasons.length > 0 ? 'stale' : 'active',
          staleReasons: reasons,
        })
      }
      if (redactedValueCount > 0) {
        addWarning(
          `Redacted ${redactedValueCount} sensitive value(s) from exported events`,
        )
      }
      if (verificationLifecycleCount > 0) {
        addWarning(
          `verification-state-stripped: ${verificationLifecycleCount} lifecycle event(s) will be stripped on import`,
        )
      }
      const health = MemoryHealthSchema.parse(
        await this.repository.health({
          schemaVersion: 2,
          projectId: request.projectId,
        }),
      )
      const sequenceRange = canonical.length
        ? { first: canonical[0]!.sequence, last: canonical.at(-1)!.sequence }
        : null
      const unsigned = MemoryExportManifestV2Schema.parse({
        schemaVersion: 2,
        manifestVersion: 2,
        format: 'memory-v2-json',
        projectId: request.projectId,
        generatedAt: request.generatedAt,
        canonicalEventCount: canonical.length,
        canonicalSequenceRange: sequenceRange,
        events: exported,
        health,
        checksum: SHA256_ZERO,
        labels: { generated: true, authoritative: false },
        stalePolicy: { includeStale: request.includeStale, excludedEventCount },
        warnings,
      })
      const manifest = MemoryExportManifestV2Schema.parse({
        ...unsigned,
        checksum: manifestChecksum(unsigned),
      })
      return MemoryManifestExportOutcomeSchema.parse({
        outcome: 'exported',
        manifest,
        ...(request.rendering === 'json-and-markdown'
          ? { markdown: renderMarkdown(manifest) }
          : {}),
      })
    } catch (error) {
      return MemoryManifestExportOutcomeSchema.parse({
        outcome: 'failed',
        error: failedError(error),
      })
    }
  }

  async importManifest(input: unknown): Promise<MemoryManifestImportOutcome> {
    if (manifestEventsExceedBudget(input)) {
      return MemoryManifestImportOutcomeSchema.parse({
        outcome: 'rejected',
        error: operationalError(
          'invalid-request',
          'Manifest events exceed the import size limit',
        ),
      })
    }
    const parsed = MemoryManifestImportRequestSchema.safeParse(input)
    if (!parsed.success) {
      return MemoryManifestImportOutcomeSchema.parse({
        outcome: 'rejected',
        error: operationalError(
          'invalid-request',
          'Invalid manifest import request',
        ),
      })
    }
    const request = parsed.data
    const manifest = request.manifest
    if (manifest.projectId !== request.projectId) {
      return MemoryManifestImportOutcomeSchema.parse({
        outcome: 'rejected',
        error: operationalError(
          'conflict',
          'Manifest project does not match target project',
        ),
      })
    }
    if (manifestChecksum(manifest) !== manifest.checksum) {
      return MemoryManifestImportOutcomeSchema.parse({
        outcome: 'rejected',
        error: operationalError(
          'invalid-request',
          'Manifest checksum is invalid',
        ),
      })
    }
    try {
      const admittedEvents = manifest.events
        .map(({ event }) => event)
        .filter((event) => !isVerificationLifecycleEvent(event))
      const strippedVerificationEvents =
        manifest.events.length - admittedEvents.length
      const admittedDrafts = admittedEvents.map(
        ({ sequence: _sequence, ...draft }) => draft,
      )
      let target = await this.allEvents(request.projectId)
      let targetDrafts = target.map(
        ({ sequence: _sequence, ...draft }) => draft,
      )
      const isAdmittedPrefix = (drafts: MemoryEventDraft[]): boolean =>
        drafts.length <= admittedDrafts.length &&
        stableJson(drafts) ===
          stableJson(admittedDrafts.slice(0, drafts.length))
      if (!isAdmittedPrefix(targetDrafts)) {
        return MemoryManifestImportOutcomeSchema.parse({
          outcome: 'rejected',
          error: operationalError(
            'conflict',
            'Target logical project is not an imported prefix',
          ),
        })
      }

      const initialTargetLength = targetDrafts.length
      let offset = targetDrafts.length
      let expectedTail =
        target.length === 0
          ? { kind: 'empty' as const }
          : { kind: 'event' as const, eventId: target.at(-1)!.eventId }
      let conflictRecoveries = 0
      while (offset < admittedEvents.length) {
        const events = admittedEvents
          .slice(offset, offset + request.pageSize)
          .map((event) => {
            const { sequence: _sequence, ...draft } = event
            return MemoryEventDraftSchema.parse(draft)
          })
        const append = MemoryAppendOutcomeSchema.parse(
          await this.repository.append(
            MemoryAppendRequestSchema.parse({
              schemaVersion: 2,
              projectId: request.projectId,
              expectedTail,
              events,
            }),
          ),
        )
        if (append.outcome === 'appended') {
          offset += events.length
          expectedTail = { kind: 'event', eventId: append.lastEventId }
          continue
        }
        if (
          append.error.code === 'conflict' &&
          append.error.retryable &&
          conflictRecoveries < 2
        ) {
          conflictRecoveries++
          target = await this.allEvents(request.projectId)
          targetDrafts = target.map(
            ({ sequence: _sequence, ...draft }) => draft,
          )
          if (!isAdmittedPrefix(targetDrafts) || targetDrafts.length < offset) {
            return MemoryManifestImportOutcomeSchema.parse({
              outcome: 'rejected',
              error: operationalError(
                'conflict',
                'Target logical project is not an imported prefix',
              ),
            })
          }
          offset = targetDrafts.length
          expectedTail =
            target.length === 0
              ? { kind: 'empty' }
              : { kind: 'event', eventId: target.at(-1)!.eventId }
          continue
        }
        return MemoryManifestImportOutcomeSchema.parse({
          outcome: append.outcome,
          error: operationalError(
            append.error.code,
            'Manifest import append was not committed; canonical events may be partially imported',
            append.error.retryable,
          ),
        })
      }

      const rebuild = MemoryRebuildOutcomeSchema.parse(
        await this.repository.rebuild(
          MemoryRebuildRequestSchema.parse({
            schemaVersion: 2,
            projectId: request.projectId,
            rebuildId: request.rebuildId,
            projectionNames: request.projectionNames,
          }),
        ),
      )
      if (rebuild.outcome !== 'rebuilt') {
        return MemoryManifestImportOutcomeSchema.parse({
          outcome: rebuild.outcome,
          error: operationalError(
            rebuild.error.code,
            'Manifest events are imported but projection rebuild failed; retry the import',
            true,
          ),
        })
      }
      if (initialTargetLength === admittedDrafts.length) {
        const strippedReason =
          strippedVerificationEvents > 0
            ? `; verification-state-stripped=${strippedVerificationEvents}`
            : ''
        return MemoryManifestImportOutcomeSchema.parse({
          outcome: 'no-op',
          reason: `The admitted manifest is already imported and projections were rebuilt${strippedReason}`,
        })
      }
      return MemoryManifestImportOutcomeSchema.parse({
        outcome: 'imported',
        importedEvents: admittedEvents.length,
        rebuild,
      })
    } catch (error) {
      return MemoryManifestImportOutcomeSchema.parse({
        outcome: 'failed',
        error: failedError(error),
      })
    }
  }

  async compact(input: unknown): Promise<MemoryCompactionOutcome> {
    const parsed = MemoryCompactionRequestSchema.safeParse(input)
    if (!parsed.success) {
      return MemoryCompactionOutcomeSchema.parse({
        outcome: 'rejected',
        error: operationalError(
          'invalid-request',
          'Invalid compaction request',
        ),
      })
    }
    const request = parsed.data
    try {
      const events = await this.allEvents(request.projectId)
      const envelopes: GCRelevantEnvelope[] = events
        .filter((event) => event.eventType !== 'claim.archived')
        .map((event) => ({
          eventType: event.eventType,
          eventId: event.eventId,
          sequence: event.sequence,
          occurredAt: event.occurredAt,
          payload: event.payload,
        }))
      // Deterministic as-of wall clock: the code-point max occurredAt across
      // the GC-relevant envelopes (never Date.now), so eligibility is
      // reproducible from the batch alone.
      const asOfTurnWall = envelopes.reduce(
        (max, envelope) =>
          envelope.occurredAt > max ? envelope.occurredAt : max,
        '1970-01-01T00:00:00.000Z',
      )
      let eventCount = events.length
      let bytes: number | null = null
      try {
        if (typeof this.repository.getStoreStats === 'function') {
          const stats = await this.repository.getStoreStats({
            projectId: request.projectId,
          })
          if (
            typeof stats.eventCount === 'number' &&
            Number.isSafeInteger(stats.eventCount) &&
            stats.eventCount >= 0 &&
            typeof stats.bytes === 'number' &&
            Number.isSafeInteger(stats.bytes) &&
            stats.bytes >= 0
          ) {
            eventCount = stats.eventCount
            bytes = stats.bytes
          }
        }
      } catch {
        // Preview stays available on stats failure; apply fails closed below.
      }
      const warnings = compactionWarnings(eventCount, bytes)
      if (request.mode === 'preview') {
        if (request.maxEvents > COMPACTION_APPLY_MAX_EVENTS) {
          // Preview honors the requested budget, but a single apply is capped
          // lower; warn the operator that the candidate list exceeds one
          // apply batch instead of letting the divergence surface silently.
          warnings.push(
            `Preview maxEvents ${request.maxEvents} exceeds the single-apply cap of ${COMPACTION_APPLY_MAX_EVENTS}; one apply archives at most ${COMPACTION_APPLY_MAX_EVENTS} events (repeat applies archive the rest).`.slice(
              0,
              512,
            ),
          )
        }
        const selection = selectCompactionCandidates({
          envelopes,
          maxEvents: request.maxEvents,
          asOfTurnWall,
        })
        const eventsById = new Map<string, MemoryEventEnvelope>(
          events.map((event) => [event.eventId as string, event]),
        )
        const encoder = new TextEncoder()
        let archiveByteEstimate = 0
        for (const eventId of selection.eventIds) {
          const event = eventsById.get(eventId)
          if (!event) continue
          archiveByteEstimate += encoder.encode(stableJson(event)).length + 1
        }
        return MemoryCompactionOutcomeSchema.parse({
          outcome: 'preview',
          candidateEventIds: selection.eventIds,
          candidateCount: selection.eventIds.length,
          archiveByteEstimate,
          warnings,
        })
      }
      // Apply selection is recomputed group-granular so a batch never splits
      // an observation group across the maxEvents boundary.
      const applyMaxEvents = Math.min(
        request.maxEvents,
        COMPACTION_APPLY_MAX_EVENTS,
      )
      const applySelection = selectCompactionCandidates({
        envelopes,
        maxEvents: applyMaxEvents,
        asOfTurnWall,
      })
      const applyEventIdSet = new Set(applySelection.eventIds)
      const applyCandidates = events
        .filter((event) => applyEventIdSet.has(event.eventId))
        .sort(eventOrder)
      if (applyCandidates.length === 0) {
        return MemoryCompactionOutcomeSchema.parse({
          outcome: 'no-op',
          reason: 'No compaction candidates are eligible for archival',
        })
      }
      if (typeof this.repository.privilegedCompact !== 'function') {
        return MemoryCompactionOutcomeSchema.parse({
          outcome: 'rejected',
          error: operationalError(
            'invalid-request',
            'Privileged compaction is not available for this repository',
          ),
        })
      }
      try {
        if (
          typeof this.repository.selectGCandidates === 'function' ||
          typeof this.repository.inspectForGC === 'function'
        ) {
          const selector =
            this.repository.selectGCandidates ?? this.repository.inspectForGC!
          const repositorySelection = await selector({
            projectId: request.projectId,
            olderThanDays: request.olderThanDays,
            maxEvents: request.maxEvents,
          })
          // Consistency check between the repository's candidate view and the
          // operator's apply batch: a mismatch is reported but stays non-fatal.
          const repositoryEventIds = new Set(repositorySelection.eventIds)
          const operatorEventIds = new Set(
            applyCandidates.map((event) => event.eventId),
          )
          const drift =
            applyCandidates.filter(
              (event) => !repositoryEventIds.has(event.eventId),
            ).length +
            repositorySelection.eventIds.filter(
              (eventId) => !operatorEventIds.has(eventId),
            ).length
          if (drift > 0) {
            warnings.push(
              `GC candidate drift: repository=${repositorySelection.eventIds.length} operator=${applyCandidates.length}`.slice(
                0,
                512,
              ),
            )
          }
        }
      } catch {
        // Inspection is advisory; privilegedCompact remains fail-closed.
      }
      const archiveLines = applyCandidates
        .map((event) => stableJson(event))
        .slice(0, COMPACTION_APPLY_MAX_EVENTS)
      const archiveHash = digest(archiveLines)
      // Full 64-hex (256-bit) digest in the filename: a 32-bit truncation
      // would let two distinct archived batches collide and a later apply
      // overwrite a prior archive — the only recovery artifact for
      // irreversible archival.
      const archivePath = `.openbuff/memory/archive/archive-${archiveHash.slice(7, 71)}.jsonl`
      const archivedEventIds = applyCandidates.map((event) => event.eventId)
      // claim.archived eventId/depends stay reproducible on retry after an
      // interrupted apply: the derived payload/values exclude the wall-clock
      // archivedAt and instead pin the derivable max occurredAt of the batch.
      const archivedAt = applyCandidates.reduce(
        (latest, event) =>
          event.occurredAt > latest ? event.occurredAt : latest,
        '1970-01-01T00:00:00.000Z',
      )
      const payload = {
        payloadSchemaVersion: 1 as const,
        archivedEventIds,
        archivePath,
        archiveHash,
        reason:
          `gc-eligibility ${COMPACTION_ELIGIBILITY_MODEL_VERSION} model=usefulness-v1 branches retracted=${applySelection.branchCounts.retracted} orphan=${applySelection.branchCounts.orphan} lowScore=${applySelection.branchCounts.lowScore}; olderThanDays=${request.olderThanDays}; maxEvents=${applyMaxEvents}; asOf=${asOfTurnWall}`.slice(
            0,
            1000,
          ),
        archivedAt,
      }
      const draft = MemoryEventDraftSchema.parse({
        schemaVersion: 2,
        eventSchemaVersion: 1,
        eventType: 'claim.archived',
        eventId: derivedId('event', { type: 'claim.archived', payload }),
        projectId: request.projectId,
        sessionId: request.sessionId,
        occurredAt: archivedAt,
        payload,
      })
      try {
        const result = await this.repository.privilegedCompact({
          projectId: request.projectId,
          eventIds: archivedEventIds,
          archiveClaimDraft: draft,
          archiveLines,
          archivePath,
          archiveHash,
        })
        const appliedWarnings = compactionWarnings(
          result.afterCount,
          result.afterBytes,
        )
        const mergedWarnings = [...warnings, ...appliedWarnings]
          .filter((warning, index, all) => all.indexOf(warning) === index)
          .slice(0, MAX_COMPACTION_WARNINGS)
        return MemoryCompactionOutcomeSchema.parse({
          outcome: 'applied',
          archivedEventIds: result.archivedEventIds,
          archivePath,
          archiveHash,
          beforeCount: result.beforeCount,
          afterCount: result.afterCount,
          beforeBytes: result.beforeBytes,
          afterBytes: result.afterBytes,
          warnings: mergedWarnings,
        })
      } catch (error) {
        if (error instanceof ExpectedOperationFailure) throw error
        throw new ExpectedOperationFailure(failedError(error))
      }
    } catch (error) {
      return MemoryCompactionOutcomeSchema.parse({
        outcome: 'failed',
        error: failedError(error),
      })
    }
  }

  /**
   * Explicit operator-only historical query (M1). Requires `trustedOperator: true`
   * so normal actor code cannot invoke historical retrieval by accident.
   */
  async history(request: {
    projectId: ProjectId
    sessionId?: string
    query: string
    limit?: number
    trustedOperator: boolean
  }): Promise<
    | {
        outcome: 'ok'
        historicalContext: Array<{
          taskId?: string
          summary: string
          eventIds: string[]
          score: number
          statusLabel: 'historical-retracted'
        }>
      }
    | { outcome: 'rejected' | 'failed'; error: MemoryOperationError }
  > {
    if (request.trustedOperator !== true) {
      return {
        outcome: 'rejected',
        error: operationalError(
          'invalid-request',
          'Historical memory inspection requires an explicit trusted operator context.',
          false,
        ),
      }
    }
    try {
      const queryText = request.query.trim() || 'history'
      const sessionId = request.sessionId ?? 'session:operator-history'
      const parsedReq = MemoryRetrievalRequestSchema.parse({
        schemaVersion: 2,
        queryId: `query:operator-history:${sha256(`${request.projectId}:${queryText}`).slice(0, 24)}`,
        projectId: request.projectId,
        sessionId,
        query: queryText,
        selectors: [],
        artifactKinds: [],
        includeHistorical: true,
        maxResultsPerCategory: Math.min(Math.max(request.limit ?? 25, 1), 100),
      })
      const outcome = MemoryQueryOutcomeSchema.parse(
        await this.repository.query(parsedReq),
      )
      if (outcome.outcome !== 'result') {
        return {
          outcome: outcome.outcome === 'rejected' ? 'rejected' : 'failed',
          error: outcome.error,
        }
      }
      return {
        outcome: 'ok',
        historicalContext: outcome.result.historicalContext.map((item) => ({
          taskId: item.taskId,
          summary: item.summary,
          eventIds: item.eventIds,
          score: item.score,
          statusLabel: 'historical-retracted' as const,
        })),
      }
    } catch (error) {
      return { outcome: 'failed', error: failedError(error) }
    }
  }

  /** Alias for `revalidate` supporting `/memory verify` (L3). */
  async verify(request: unknown) {
    return this.revalidate(request)
  }

  /** Inspect, set, or revoke explicit user/project preferences (L2/L3). */
  async preferences(
    request:
      | {
          action: 'list'
          projectId?: ProjectId
          includeGlobal?: boolean
          includeRevoked?: boolean
        }
      | {
          action: 'set'
          mode: 'preview' | 'apply'
          preference: import('@codebuff/common/types/memory-six-layer').MemoryPreferenceRecord
        }
      | {
          action: 'revoke'
          mode: 'preview' | 'apply'
          preferenceId: string
          scope?: 'project' | 'user-global'
          projectId?: ProjectId
          revokedBy: string
          revokedAt?: string
        },
  ): Promise<
    | {
        outcome: 'ok'
        preferences: import('@codebuff/common/types/memory-six-layer').MemoryPreferenceRecord[]
      }
    | {
        outcome: 'preview' | 'applied'
        preference: import('@codebuff/common/types/memory-six-layer').MemoryPreferenceRecord | null
      }
    | { outcome: 'rejected' | 'failed'; error: MemoryOperationError }
  > {
    try {
      if (request.action === 'list') {
        if (!this.repository.listPreferences) {
          return {
            outcome: 'rejected',
            error: operationalError(
              'unavailable',
              'Preferences are not available for this memory repository.',
              false,
            ),
          }
        }
        const preferences = await this.repository.listPreferences({
          projectId: request.projectId,
          includeGlobal: request.includeGlobal ?? true,
          includeRevoked: request.includeRevoked ?? false,
        })
        return { outcome: 'ok', preferences }
      }
      if (request.action === 'set') {
        const { MemoryPreferenceRecordSchema } = await import(
          '@codebuff/common/types/memory-six-layer'
        )
        const parsed = MemoryPreferenceRecordSchema.safeParse(request.preference)
        if (!parsed.success) {
          return {
            outcome: 'rejected',
            error: operationalError(
              'invalid-request',
              parsed.error.issues[0]?.message ?? 'Invalid preference record.',
              false,
            ),
          }
        }
        if (request.mode === 'preview') {
          return { outcome: 'preview', preference: parsed.data }
        }
        if (!this.repository.upsertPreference) {
          return {
            outcome: 'rejected',
            error: operationalError(
              'unavailable',
              'Preference writes are not available for this memory repository.',
              false,
            ),
          }
        }
        const saved = await this.repository.upsertPreference(parsed.data)
        return { outcome: 'applied', preference: saved }
      }
      if (request.mode === 'preview') {
        return { outcome: 'preview', preference: null }
      }
      if (!this.repository.revokePreference) {
        return {
          outcome: 'rejected',
          error: operationalError(
            'unavailable',
            'Preference revocation is not available for this memory repository.',
            false,
          ),
        }
      }
      const revoked = await this.repository.revokePreference({
        preferenceId: request.preferenceId,
        scope: request.scope,
        projectId: request.projectId,
        revokedBy: request.revokedBy,
        revokedAt: request.revokedAt,
      })
      if (!revoked) {
        return {
          outcome: 'rejected',
          error: operationalError(
            'not-found',
            'The requested preference was not found.',
            false,
          ),
        }
      }
      return { outcome: 'applied', preference: revoked }
    } catch (error) {
      return { outcome: 'failed', error: failedError(error) }
    }
  }

  /** Inspect or revert strategy adaptation policy cells (L2/L3). */
  async strategies(
    request:
      | { action: 'list'; projectId: ProjectId }
      | {
          action: 'revert'
          mode: 'preview' | 'apply'
          projectId: ProjectId
          strategyId: string
          strategyVersion: string
          taskClass: string
          revertMode: 'previous' | 'fixed-default'
          nowIso?: string
        },
  ): Promise<
    | {
        outcome: 'ok'
        cells: import('@codebuff/common/types/memory-six-layer').StrategyPolicyCell[]
      }
    | {
        outcome: 'preview' | 'applied'
        cell: import('@codebuff/common/types/memory-six-layer').StrategyPolicyCell | null
      }
    | { outcome: 'rejected' | 'failed'; error: MemoryOperationError }
  > {
    try {
      if (request.action === 'list') {
        if (!this.repository.listStrategyPolicies) {
          return {
            outcome: 'rejected',
            error: operationalError(
              'unavailable',
              'Strategy policies are not available for this memory repository.',
              false,
            ),
          }
        }
        const cells = await this.repository.listStrategyPolicies({
          projectId: request.projectId,
        })
        return { outcome: 'ok', cells }
      }
      if (!this.repository.listStrategyPolicies) {
        return {
          outcome: 'rejected',
          error: operationalError(
            'unavailable',
            'Strategy policies are not available for this memory repository.',
            false,
          ),
        }
      }
      const existing = (
        await this.repository.listStrategyPolicies({
          projectId: request.projectId,
        })
      ).find(
        (c) =>
          c.strategyId === request.strategyId &&
          c.strategyVersion === request.strategyVersion &&
          c.taskClass === request.taskClass,
      )
      if (!existing) {
        return {
          outcome: 'rejected',
          error: operationalError(
            'not-found',
            'The requested strategy policy cell was not found.',
            false,
          ),
        }
      }
      if (request.mode === 'preview') {
        return { outcome: 'preview', cell: existing }
      }
      if (!this.repository.revertStrategyPolicyCell) {
        return {
          outcome: 'rejected',
          error: operationalError(
            'unavailable',
            'Strategy revert is not available for this memory repository.',
            false,
          ),
        }
      }
      const cell = await this.repository.revertStrategyPolicyCell({
        projectId: request.projectId,
        strategyId: request.strategyId,
        strategyVersion: request.strategyVersion,
        taskClass: request.taskClass,
        mode: request.revertMode,
        nowIso: request.nowIso,
      })
      return { outcome: 'applied', cell }
    } catch (error) {
      return { outcome: 'failed', error: failedError(error) }
    }
  }

  /** Consistent SQLite snapshot backup via VACUUM INTO + quick_check (L3/G1). */
  async backup(request: {
    mode: 'preview' | 'apply'
    destinationPath: string
  }): Promise<
    | { outcome: 'preview'; destinationPath: string }
    | {
        outcome: 'applied'
        receipt: import('./types').MemoryBackupReceipt
      }
    | { outcome: 'rejected' | 'failed'; error: MemoryOperationError }
  > {
    try {
      if (request.mode === 'preview') {
        return { outcome: 'preview', destinationPath: request.destinationPath }
      }
      if (!this.repository.createConsistentBackup) {
        return {
          outcome: 'rejected',
          error: operationalError(
            'unavailable',
            'Consistent SQLite backup is not available for this memory repository.',
            false,
          ),
        }
      }
      const receipt = await this.repository.createConsistentBackup({
        destinationPath: request.destinationPath,
      })
      return { outcome: 'applied', receipt }
    } catch (error) {
      return { outcome: 'failed', error: failedError(error) }
    }
  }

  /** Verify a SQLite backup store before operator restore cutover (L3/G1). */
  async verifyBackup(request: {
    backupPath: string
  }): Promise<
    | {
        outcome: 'ok'
        verification: import('./types').MemoryBackupVerification
      }
    | { outcome: 'rejected' | 'failed'; error: MemoryOperationError }
  > {
    try {
      if (!this.repository.verifyBackupStore) {
        return {
          outcome: 'rejected',
          error: operationalError(
            'unavailable',
            'Backup verification is not available for this memory repository.',
            false,
          ),
        }
      }
      const verification = await this.repository.verifyBackupStore({
        backupPath: request.backupPath,
      })
      return { outcome: 'ok', verification }
    } catch (error) {
      return { outcome: 'failed', error: failedError(error) }
    }
  }
}
