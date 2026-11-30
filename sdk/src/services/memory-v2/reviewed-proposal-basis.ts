import { createHash } from 'node:crypto'

import {
  MemoryEventIdSchema,
  MemorySessionIdSchema,
  ObservationIdSchema,
  ProjectIdSchema,
  type MemoryCorrectionAction,
  type MemoryEventEnvelope,
  type MemoryEventId,
  type ProjectId,
} from '@codebuff/common/types/memory-v2'
import { z } from 'zod/v4'

const EXACT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}(?![\s\S])/
export const ExactProjectId = ProjectIdSchema.refine((id) => EXACT_ID.test(id))
export const SESSION = MemorySessionIdSchema.parse('memory-reviewed-operator')
export const Target = z.strictObject({
  kind: z.literal('canonical-observation'),
  projectId: ExactProjectId,
  observationId: ObservationIdSchema.refine((id) => EXACT_ID.test(id)),
  sourceEventId: MemoryEventIdSchema.refine((id) => EXACT_ID.test(id)),
})
export const Change = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('retire') }),
  z.strictObject({
    action: z.literal('revise'),
    replacement: z
      .string()
      .min(1)
      .max(1024)
      .refine(
        (text) => /\S/u.test(text) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text),
      ),
  }),
])
export type Target = z.infer<typeof Target>
export type Candidate = z.infer<typeof Change> & { target: Target }
type SourceEvent = Extract<
  MemoryEventEnvelope,
  { eventType: 'observation.recorded' }
>

export const refuse = (
  reason:
    | 'invalid-request'
    | 'foreign-project'
    | 'target-not-found'
    | 'target-inactive'
    | 'unknown-proposal'
    | 'selection-required'
    | 'stale'
    | 'already-approved'
    | 'approval-required'
    | 'replayed'
    | 'receipt-not-found'
    | 'denied'
    | 'ambiguous-match'
    | 'match-not-found'
    | 'invalid-attestation'
    | 'no-change',
) => ({ outcome: 'refused' as const, reason })
export const unavailable = (
  reason:
    | 'unsupported-action'
    | 'unsupported-target'
    | 'canonical-read'
    | 'receipt-mismatch'
    | 'preview-limit'
    | 'repository-read'
    | 'repository-writer'
    | 'receipt-unconfirmed'
    | 'reviewer-unavailable'
    | 'review-publication-unconfirmed',
) => ({ outcome: 'unavailable' as const, reason })

export function partial(
  proposalId: string,
  reason:
    | 'commit-unconfirmed'
    | 'receipt-unconfirmed'
    | 'acknowledgment-mismatch'
    | 'review-unconfirmed',
) {
  return {
    outcome: 'partial' as const,
    proposalId,
    reason,
    recovery: 'verify' as const,
  }
}

export function hash(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : item,
  )
  return createHash('sha256').update(canonical).digest('hex')
}

function revisionOf(event: MemoryEventEnvelope) {
  return {
    eventId: event.eventId,
    sequence: event.sequence,
    digest: `sha256:${hash(event)}`,
  }
}

export function receiptEventId(proposalId: string): MemoryEventId {
  return MemoryEventIdSchema.parse(
    `event:reviewed:${proposalId.slice('memory-proposal:'.length)}`,
  )
}

export function bindTarget(
  target: Target,
  events: readonly MemoryEventEnvelope[],
) {
  const { observationId, sourceEventId } = target
  const source = events.find(
    (event): event is SourceEvent =>
      event.eventType === 'observation.recorded' &&
      event.eventId === sourceEventId &&
      event.payload.observation.observationId === observationId,
  )
  if (!source) return refuse('target-not-found')

  const { observation } = source.payload
  // Retained canonical capture is target evidence, not proof of claim truth
  // or of the authenticity of reviewer prose or imported citations.
  if (
    !['decision', 'fact', 'constraint'].includes(observation.kind) ||
    observation.provenance?.origin !== 'tool' ||
    observation.provenance.recordedBy !== 'sdk-memory-v2' ||
    observation.provenance.toolName !== 'record_decision' ||
    observation.provenance.sourceSessionId !== source.sessionId ||
    observation.evidence.length === 0
  )
    return unavailable('unsupported-target')

  const inactive = events.some((event) => {
    switch (event.eventType) {
      case 'observation.recorded':
        return (
          event !== source &&
          event.payload.observation.observationId === observationId
        )
      case 'claim.corrected':
        return (
          event.payload.observationId === observationId ||
          event.payload.correction.observationId === observationId
        )
      case 'claim.consolidated':
        return (
          event.payload.sourceObservationIds.includes(observationId) ||
          event.payload.canonicalObservation.observationId === observationId
        )
      case 'claim.superseded':
      case 'claim.pinned':
        return event.payload.observationId === observationId
      case 'claim.forgotten':
        return event.payload.observationIds.includes(observationId)
      case 'claim.archived':
        return event.payload.archivedEventIds.includes(sourceEventId)
      default:
        return false
    }
  })
  if (inactive) return refuse('target-inactive')

  // The tail ID is the atomic append precondition, not an evidence digest.
  // Hash the whole retained prefix, including interior evidence updates.
  const inventory = createHash('sha256').update('reviewed-memory-inventory:v2:')
  for (const event of events) inventory.update(hash(event))
  const tail = events.at(-1)!
  return {
    outcome: 'bound' as const,
    source,
    basis: {
      source: revisionOf(source),
      revision: {
        eventId: tail.eventId,
        sequence: tail.sequence,
        digest: `sha256:${inventory.digest('hex')}`,
      },
    },
  }
}

export function bind(
  candidate: Candidate,
  events: readonly MemoryEventEnvelope[],
) {
  const binding = bindTarget(candidate.target, events)
  if (binding.outcome !== 'bound') return binding
  const proposalId = `memory-proposal:${hash({ version: 2, candidate, basis: binding.basis })}`
  return { ...binding, proposalId, candidate }
}

export type Binding = Extract<ReturnType<typeof bind>, { outcome: 'bound' }>

export function changeAction(
  binding: Binding,
  occurredAt: string,
): MemoryCorrectionAction {
  const { candidate, source, proposalId } = binding
  const original = source.payload.observation
  if (candidate.action === 'retire') {
    return {
      kind: 'forget',
      observationIds: [original.observationId],
      reason: 'user-request',
      requestedBy: SESSION,
      evidenceDisposition: 'retain-artifacts',
    }
  }
  return {
    kind: 'correct',
    observationId: original.observationId,
    reason: 'Reviewed memory proposal correction',
    correction: {
      observationId: ObservationIdSchema.parse(
        `observation:reviewed:${hash(proposalId)}`,
      ),
      taskId: original.taskId,
      kind: original.kind,
      summary: candidate.replacement,
      detail: candidate.replacement,
      confidence: 0,
      evidence: [],
      selectors: [],
      tags: ['reviewed-operator-correction'],
      observedAt: occurredAt,
      provenance: {
        origin: 'user',
        recordedBy: SESSION,
        sourceEventIds: [source.eventId],
        metadata: {},
      },
    },
  }
}

/** Exact retained history only; this grants neither approval nor evidence verification. */
export function findReviewedReceipt(
  projectId: ProjectId,
  proposalId: string,
  events: readonly MemoryEventEnvelope[],
) {
  const eventId = receiptEventId(proposalId)
  const index = events.findIndex((event) => event.eventId === eventId)
  if (index < 0) return refuse('receipt-not-found')
  const receipt = events[index]!
  if (
    receipt.projectId !== projectId ||
    receipt.sessionId !== SESSION ||
    (receipt.eventType !== 'claim.corrected' &&
      receipt.eventType !== 'claim.forgotten')
  )
    return unavailable('receipt-mismatch')
  const prefix = events.slice(0, index)
  const observationId =
    receipt.eventType === 'claim.corrected'
      ? receipt.payload.observationId
      : receipt.payload.observationIds[0]
  const source = prefix.find(
    (event): event is SourceEvent =>
      event.eventType === 'observation.recorded' &&
      event.payload.observation.observationId === observationId,
  )
  if (!source) return unavailable('receipt-mismatch')
  const target = Target.safeParse({
    kind: 'canonical-observation',
    projectId,
    observationId: source.payload.observation.observationId,
    sourceEventId: source.eventId,
  })
  const change = Change.safeParse(
    receipt.eventType === 'claim.corrected'
      ? { action: 'revise', replacement: receipt.payload.correction.summary }
      : { action: 'retire' },
  )
  if (!target.success || !change.success) return unavailable('receipt-mismatch')
  const binding = bind({ ...change.data, target: target.data }, prefix)
  if (binding.outcome !== 'bound' || binding.proposalId !== proposalId)
    return unavailable('receipt-mismatch')
  const { kind: _kind, ...action } = changeAction(binding, receipt.occurredAt)
  if (hash({ payloadSchemaVersion: 1, ...action }) !== hash(receipt.payload))
    return unavailable('receipt-mismatch')
  return {
    outcome: 'verified' as const,
    proposalId,
    receipt: { ...revisionOf(receipt), occurredAt: receipt.occurredAt },
  }
}
