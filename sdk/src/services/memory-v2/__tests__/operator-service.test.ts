import { describe, expect, test } from 'bun:test'

import {
  MemoryAppendRequestSchema,
  MemoryEventIdSchema,
  MemoryEventDraftSchema,
  MemoryEventEnvelopeSchema,
  MemoryExportManifestV2Schema,
  MemoryHealthSchema,
  ProjectIdSchema,
  type MemoryAppendOutcome,
  type MemoryAppendRequest,
  type MemoryEventEnvelope,
  type MemoryRebuildOutcome,
  type MemoryVerifyOutcome,
} from '@codebuff/common/types/memory-v2'

import { MemoryV2OperatorService } from '../operator-service'
import type {
  MemoryRepositoryV2,
  PrivilegedCompactionInput,
  PrivilegedCompactionResult,
} from '../types'

const projectId = ProjectIdSchema.parse('project:operator')
const timestamp = '2026-09-10T19:41:53.753Z'
const sessionId = 'session:operator'

const observationEvent = (
  sequence: number,
  observationId: string,
  summary: string,
  path = 'src/a.ts',
  taskId = 'task:operator',
): MemoryEventEnvelope =>
  MemoryEventEnvelopeSchema.parse({
    schemaVersion: 2,
    eventSchemaVersion: 1,
    eventType: 'observation.recorded',
    eventId: `event:observation-${sequence}`,
    projectId,
    sessionId,
    sequence,
    occurredAt: timestamp,
    payload: {
      payloadSchemaVersion: 1,
      observation: {
        observationId,
        taskId,
        kind: 'fact',
        summary,
        detail: `Detail for ${summary}`,
        confidence: 0.8,
        evidence: [
          {
            artifact: {
              artifactId: `artifact:${sequence}`,
              location: path,
              classification: {
                kind: 'source',
                generated: false,
                sensitivity: 'internal',
                labels: [],
              },
            },
            selector: { kind: 'file', path },
            provenance: {
              origin: 'tool',
              recordedBy: 'test',
              sourceEventIds: [],
              metadata: { secret: 'do-not-export', safe: 'yes' },
            },
            capturedAt: timestamp,
            excerpt: 'raw source body',
          },
        ],
        selectors: [{ kind: 'file', path }],
        tags: ['test'],
        observedAt: timestamp,
      },
    },
  })

const forgottenEvent = (
  sequence: number,
  observationIds: string[],
): MemoryEventEnvelope =>
  MemoryEventEnvelopeSchema.parse({
    schemaVersion: 2,
    eventSchemaVersion: 1,
    eventType: 'claim.forgotten',
    eventId: `event:forgotten-${sequence}`,
    projectId,
    sessionId,
    sequence,
    occurredAt: timestamp,
    payload: {
      payloadSchemaVersion: 1,
      observationIds,
      reason: 'user-request',
      requestedBy: 'test',
      evidenceDisposition: 'retain-artifacts',
    },
  })

const supersededEvent = (
  sequence: number,
  observationId: string,
  supersededByObservationId: string,
): MemoryEventEnvelope =>
  MemoryEventEnvelopeSchema.parse({
    schemaVersion: 2,
    eventSchemaVersion: 1,
    eventType: 'claim.superseded',
    eventId: `event:superseded-${sequence}`,
    projectId,
    sessionId,
    sequence,
    occurredAt: timestamp,
    payload: {
      payloadSchemaVersion: 1,
      observationId,
      supersededByObservationId,
      reason: 'Superseded by test setup',
    },
  })

class RepositoryStub implements MemoryRepositoryV2 {
  events: MemoryEventEnvelope[]
  appendRequests: MemoryAppendRequest[] = []
  verifyResults: MemoryVerifyOutcome[] = []
  verifyCalls = 0
  rebuildCalls = 0
  mutateDuringRebuild = false
  appendFailureCall: number | undefined
  appendConflictMutations = new Map<number, MemoryEventEnvelope[]>()
  exportFailureCall: number | undefined
  repeatExportCursor = false
  healthFailure = false
  rebuildResults: Array<MemoryRebuildOutcome | Error> = []
  exportCalls = 0
  healthCalls = 0
  storeStatsOverride?: { eventCount: number; bytes: number }
  selectGCRequests: Array<{
    projectId: typeof projectId
    olderThanDays: number
    maxEvents: number
  }> = []
  privilegedCompactRequests: Array<{
    eventIds: string[]
    archivePath: string
    archiveHash: string
  }> = []

  getStoreStats?: (request: {
    projectId: typeof projectId
  }) => Promise<{ eventCount: number; bytes: number }> = async (_request) => {
    if (this.storeStatsOverride) return this.storeStatsOverride
    const bytes = new TextEncoder().encode(JSON.stringify(this.events)).length
    return { eventCount: this.events.length, bytes }
  }

  selectGCandidates?: (request: {
    projectId: typeof projectId
    olderThanDays: number
    maxEvents: number
  }) => Promise<{ eventIds: PrivilegedCompactionInput['eventIds'] }> = async (
    request,
  ) => {
    this.selectGCRequests.push(request)
    return { eventIds: [] as unknown as PrivilegedCompactionInput['eventIds'] }
  }

  privilegedCompact?: (
    input: PrivilegedCompactionInput,
  ) => Promise<PrivilegedCompactionResult> = async (input) => {
    this.privilegedCompactRequests.push({
      eventIds: input.eventIds.map(String),
      archivePath: input.archivePath,
      archiveHash: input.archiveHash,
    })
    const beforeCount = this.events.length
    const beforeBytes = new TextEncoder().encode(
      JSON.stringify(this.events),
    ).length
    const ids = new Set(input.eventIds.map(String))
    this.events = this.events.filter((event) => !ids.has(String(event.eventId)))
    const sequence = this.events.length + 1
    this.events.push(
      MemoryEventEnvelopeSchema.parse({
        ...(input.archiveClaimDraft as unknown as Record<string, unknown>),
        sequence,
      }),
    )
    const afterCount = this.events.length
    const afterBytes = new TextEncoder().encode(
      JSON.stringify(this.events),
    ).length
    return {
      archivedEventIds: input.eventIds,
      beforeCount,
      afterCount,
      beforeBytes,
      afterBytes,
    }
  }

  constructor(events: MemoryEventEnvelope[] = []) {
    this.events = [...events]
  }

  async append(
    request: Parameters<MemoryRepositoryV2['append']>[0],
  ): Promise<MemoryAppendOutcome> {
    const parsed = MemoryAppendRequestSchema.parse(request)
    this.appendRequests.push(parsed)
    if (this.appendRequests.length === this.appendFailureCall) {
      return {
        outcome: 'failed' as const,
        error: {
          code: 'unavailable' as const,
          message: 'sensitive append error',
          retryable: true,
        },
      }
    }
    const conflictMutation = this.appendConflictMutations.get(
      this.appendRequests.length,
    )
    if (conflictMutation) {
      this.events.push(...conflictMutation)
      return {
        outcome: 'failed' as const,
        error: {
          code: 'conflict' as const,
          message: 'sensitive conflict',
          retryable: true,
        },
      }
    }
    const expectedTail =
      parsed.expectedTail ??
      (parsed.expectedLastEventId === undefined
        ? { kind: 'any' as const }
        : { kind: 'event' as const, eventId: parsed.expectedLastEventId })
    const actualLastEventId = this.events.at(-1)?.eventId
    const tailMatches =
      expectedTail.kind === 'any' ||
      (expectedTail.kind === 'empty' && actualLastEventId === undefined) ||
      (expectedTail.kind === 'event' &&
        expectedTail.eventId === actualLastEventId)
    if (!tailMatches) {
      return {
        outcome: 'failed' as const,
        error: {
          code: 'conflict' as const,
          message: 'cursor mismatch',
          retryable: true,
        },
      }
    }
    const entries = parsed.events.map((draft) => {
      const existing = this.events.find(
        (event) => event.eventId === draft.eventId,
      )
      if (existing) {
        const { sequence: _sequence, ...existingDraft } = existing
        if (JSON.stringify(existingDraft) !== JSON.stringify(draft)) {
          throw new Error('deterministic event content conflict')
        }
        return {
          eventId: draft.eventId,
          sequence: existing.sequence,
          duplicate: true,
        }
      }
      const sequence = this.events.length + 1
      this.events.push(MemoryEventEnvelopeSchema.parse({ ...draft, sequence }))
      return { eventId: draft.eventId, sequence, duplicate: false }
    })
    return {
      outcome: 'appended' as const,
      entries,
      lastEventId: entries.at(-1)!.eventId,
    }
  }

  async query(): Promise<never> {
    throw new Error('not used')
  }

  async verify() {
    this.verifyCalls++
    return (
      this.verifyResults.shift() ?? {
        outcome: 'failed' as const,
        error: {
          code: 'unavailable' as const,
          message: 'verification failed',
          retryable: true,
        },
      }
    )
  }

  async rebuild(request: Parameters<MemoryRepositoryV2['rebuild']>[0]) {
    this.rebuildCalls++
    const configured = this.rebuildResults.shift()
    if (configured instanceof Error) throw configured
    if (configured) return configured
    if (this.mutateDuringRebuild) {
      this.events.push(
        observationEvent(
          this.events.length + 1,
          'observation:intruder',
          'Changed',
        ),
      )
    }
    return {
      outcome: 'rebuilt' as const,
      rebuildId: request.rebuildId,
      processedEvents: this.events.length,
    }
  }

  async health() {
    this.healthCalls++
    if (this.healthFailure) throw new Error('sensitive health failure')
    return MemoryHealthSchema.parse({
      schemaVersion: 2,
      status: 'healthy',
      checkedAt: timestamp,
      authority: { kind: 'authoritative', writable: true, source: 'test' },
      backend: {
        backendId: 'test',
        kind: 'in-memory',
        persistence: 'ephemeral',
        capabilities: [
          'append',
          'query',
          'verify',
          'rebuild',
          'health',
          'export',
        ],
      },
      issues: [],
    })
  }

  async export(request: Parameters<MemoryRepositoryV2['export']>[0]) {
    this.exportCalls++
    if (this.exportCalls === this.exportFailureCall) {
      return {
        outcome: 'failed' as const,
        error: {
          code: 'unavailable' as const,
          message: 'sensitive export error',
          retryable: true,
        },
      }
    }
    const start = request.afterEventId
      ? this.events.findIndex(
          (event) => event.eventId === request.afterEventId,
        ) + 1
      : 0
    const events = this.events.slice(start, start + request.limit)
    const hasMore = start + events.length < this.events.length
    return {
      outcome: 'page' as const,
      events,
      ...(events.length ? { rawTailEventId: events.at(-1)!.eventId } : {}),
      nextAfterEventId: this.repeatExportCursor
        ? (request.afterEventId ?? events.at(-1)?.eventId ?? null)
        : hasMore
          ? events.at(-1)!.eventId
          : null,
    }
  }
}

function reviewedSource() {
  const event = observationEvent(1, 'observation:reviewed', 'Original')
  if (event.eventType !== 'observation.recorded') throw new Error('fixture')
  event.payload.observation.provenance = {
    origin: 'tool',
    recordedBy: 'sdk-memory-v2',
    toolName: 'record_decision',
    sourceSessionId: event.sessionId,
    sourceEventIds: [],
    metadata: {},
  }
  return event
}

const reviewedTarget = {
  kind: 'canonical-observation',
  projectId,
  observationId: 'observation:reviewed',
  sourceEventId: 'event:observation-1',
}
const reviewedChange = { action: 'retire' }

type ReviewedOperator = ReturnType<MemoryV2OperatorService['reviewedProposals']>

async function selectReviewed(operator: ReviewedOperator) {
  const selected = await operator.select(reviewedTarget)
  if (selected.outcome !== 'selected' || 'workspace' in selected)
    throw new Error(JSON.stringify(selected))
  return selected
}

async function approveReviewed(
  operator: ReviewedOperator,
  change: unknown = reviewedChange,
) {
  const { selectionId } = await selectReviewed(operator)
  const staged = await operator.stage(selectionId, change)
  if (staged.outcome !== 'staged') throw new Error(JSON.stringify(staged))
  const { proposalId } = staged
  const preview = await operator.preview(proposalId)
  if (preview.outcome !== 'preview') throw new Error(JSON.stringify(preview))
  const approval = await operator.approve(proposalId, preview.previewId)
  if (approval.outcome !== 'approved') throw new Error(JSON.stringify(approval))
  return { proposalId, preview, approvalId: approval.approvalId }
}

describe('reviewed memory proposals', () => {
  test('another host must independently preview and approve; a durable canonical receipt survives restart', async () => {
    const source = reviewedSource()
    const repository = new RepositoryStub([source])
    const originalHost = new MemoryV2OperatorService(
      repository,
    ).reviewedProposals(projectId)
    const restarted = new MemoryV2OperatorService(repository).reviewedProposals(
      projectId,
    )
    const { selectionId } = await selectReviewed(originalHost)
    const { proposalId, approvalId, preview } =
      await approveReviewed(originalHost)
    expect(preview.proposal.basis).toMatchObject({
      source: {
        eventId: source.eventId,
        sequence: 1,
        digest: expect.stringMatching(/^sha256:/),
      },
      revision: {
        eventId: source.eventId,
        sequence: 1,
        digest: expect.stringMatching(/^sha256:/),
      },
    })
    expect(await restarted.stage(selectionId, reviewedChange)).toEqual({
      outcome: 'refused',
      reason: 'selection-required',
    })
    expect(await restarted.apply(proposalId, approvalId)).toEqual({
      outcome: 'refused',
      reason: 'approval-required',
    })
    const restartedSelection = await selectReviewed(restarted)
    expect(
      await restarted.stage(restartedSelection.selectionId, reviewedChange),
    ).toEqual({
      outcome: 'staged',
      proposalId,
    })
    expect(
      await restarted.approve(proposalId, preview.previewId),
    ).toMatchObject({ outcome: 'refused' })
    expect(repository.appendRequests).toHaveLength(0)

    const independent = await approveReviewed(restarted)
    expect(independent.proposalId).toBe(proposalId)
    expect(independent.approvalId).not.toBe(approvalId)
    expect(await restarted.apply(proposalId, approvalId)).toEqual({
      outcome: 'refused',
      reason: 'approval-required',
    })
    expect(repository.appendRequests).toHaveLength(0)
    const [applied, duplicate] = await Promise.all([
      restarted.apply(proposalId, independent.approvalId),
      restarted.apply(proposalId, independent.approvalId),
    ])
    expect(applied).toMatchObject({ outcome: 'applied' })
    expect(duplicate).toMatchObject({ outcome: 'refused', reason: 'replayed' })
    expect(repository.appendRequests).toHaveLength(1)
    expect(repository.appendRequests[0]!.expectedTail).toEqual({
      kind: 'event',
      eventId: source.eventId,
    })
    expect(repository.events[0]).toEqual(source)
    expect(repository.events[1]).toMatchObject({
      eventType: 'claim.forgotten',
      payload: { evidenceDisposition: 'retain-artifacts' },
    })

    const rehydrated = new MemoryV2OperatorService(
      repository,
    ).reviewedProposals(projectId)
    expect(await rehydrated.verify(proposalId)).toMatchObject({
      outcome: 'verified',
      receipt: { eventId: repository.events[1]!.eventId },
    })
    expect(
      await rehydrated.apply(proposalId, independent.approvalId),
    ).toMatchObject({ outcome: 'refused', reason: 'replayed' })
    expect(await originalHost.apply(proposalId, approvalId)).toEqual({
      outcome: 'refused',
      reason: 'replayed',
    })
    expect(repository.appendRequests).toHaveLength(1)
  })

  test('only a separate operator selection can stage an exact change, not manager output, free text, or reviewer evidence', async () => {
    const source = reviewedSource()
    const repository = new RepositoryStub([source])
    const host = new MemoryV2OperatorService(repository)
    const op = host.reviewedProposals(projectId)
    for (const [target, reason] of [
      ['reviewed', 'invalid-request'],
      [{ ...reviewedTarget, observationId: 'reviewed' }, 'target-not-found'],
      [{ ...reviewedTarget, projectId: 'foreign' }, 'foreign-project'],
      [
        { ...reviewedTarget, sourceEventId: 'event:invented' },
        'target-not-found',
      ],
      [
        {
          ...reviewedTarget,
          evidence: [{ receiptRef: 'reviewer says verified' }],
        },
        'invalid-request',
      ],
    ] as const) {
      expect(await op.select(target)).toEqual({ outcome: 'refused', reason })
    }
    const { selectionId } = await selectReviewed(op)
    const advisory = { ...reviewedChange, target: reviewedTarget }
    expect(await op.stage(advisory)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    })
    expect(await op.stage(selectionId, advisory)).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    })
    expect(
      await op.stage(selectionId, { ...reviewedChange, origin: 'operator' }),
    ).toEqual({
      outcome: 'refused',
      reason: 'invalid-request',
    })
    expect(
      await op.stage(`selection:${'f'.repeat(48)}`, reviewedChange),
    ).toEqual({
      outcome: 'refused',
      reason: 'selection-required',
    })
    const foreign = host.reviewedProposals(
      ProjectIdSchema.parse('project:foreign'),
    )
    expect(await foreign.stage(selectionId, reviewedChange)).toEqual({
      outcome: 'refused',
      reason: 'selection-required',
    })
    const reads = repository.exportCalls
    for (const kind of ['repository-file', 'derived-map']) {
      expect(
        await op.select({ kind, projectId, path: 'knowledge.md' }),
      ).toEqual({
        outcome: 'unavailable',
        reason: 'unsupported-target',
      })
    }
    expect(await op.stage(selectionId, { action: 'rebuild-derived' })).toEqual({
      outcome: 'unavailable',
      reason: 'unsupported-action',
    })
    expect(repository.exportCalls).toBe(reads)
    expect(repository.appendRequests).toHaveLength(0)
    expect(repository.rebuildCalls).toBe(0)
    expect(repository.events).toEqual([source])
  })

  test('interior canonical evidence changes invalidate selection, preview and approval even when source and tail match', async () => {
    const source = reviewedSource()
    const attached = MemoryEventEnvelopeSchema.parse({
      ...source,
      eventType: 'evidence.attached',
      eventId: 'event:additional-evidence',
      sequence: 2,
      payload: {
        payloadSchemaVersion: 1,
        observationId: source.payload.observation.observationId,
        evidence: source.payload.observation.evidence,
      },
    })
    if (attached.eventType !== 'evidence.attached') throw new Error('fixture')
    const tail = observationEvent(3, 'observation:unrelated', 'Tail')
    const repository = new RepositoryStub([source, attached, tail])
    const op = new MemoryV2OperatorService(repository).reviewedProposals(
      projectId,
    )
    const selected = await selectReviewed(op)
    attached.payload.evidence[0]!.excerpt = 'Changed during selection'
    expect(await op.stage(selected.selectionId, reviewedChange)).toEqual({
      outcome: 'refused',
      reason: 'stale',
    })
    const next = await selectReviewed(op)
    expect(next.basis.source).toEqual(selected.basis.source)
    expect(next.basis.revision.eventId).toBe(selected.basis.revision.eventId)
    expect(next.basis.revision.digest).not.toBe(selected.basis.revision.digest)
    const staleStage = await op.stage(next.selectionId, reviewedChange)
    if (staleStage.outcome !== 'staged')
      throw new Error(JSON.stringify(staleStage))
    const preview = await op.preview(staleStage.proposalId)
    if (preview.outcome !== 'preview') throw new Error(JSON.stringify(preview))
    attached.payload.evidence[0]!.excerpt = 'Changed after preview'
    expect(await op.approve(staleStage.proposalId, preview.previewId)).toEqual({
      outcome: 'refused',
      reason: 'stale',
    })
    const { proposalId, approvalId } = await approveReviewed(op)
    expect(proposalId).not.toBe(staleStage.proposalId)
    attached.payload.evidence[0]!.excerpt = 'Changed after approval'
    expect(await op.apply(proposalId, approvalId)).toEqual({
      outcome: 'refused',
      reason: 'stale',
    })
    expect(repository.appendRequests).toHaveLength(0)
    expect(repository.events).toEqual([source, attached, tail])
  })

  test('preview cannot reset an approved proposal and concurrent approvals issue only one token', async () => {
    const source = reviewedSource()
    const repository = new RepositoryStub([source])
    const op = new MemoryV2OperatorService(repository).reviewedProposals(
      projectId,
    )
    const { selectionId } = await selectReviewed(op)
    const staged = await op.stage(selectionId, reviewedChange)
    if (staged.outcome !== 'staged') throw new Error(JSON.stringify(staged))
    const { proposalId } = staged
    const preview = await op.preview(proposalId)
    if (preview.outcome !== 'preview') throw new Error(JSON.stringify(preview))
    const foreign = new MemoryV2OperatorService(repository).reviewedProposals(
      ProjectIdSchema.parse('project:foreign'),
    )
    const noApproval = `approval:${'f'.repeat(48)}`
    expect(await op.apply(proposalId, noApproval)).toEqual({
      outcome: 'refused',
      reason: 'approval-required',
    })
    const results = await Promise.all([
      op.approve(proposalId, preview.previewId),
      op.approve(proposalId, preview.previewId),
    ])
    const approvals = results.filter((result) => result.outcome === 'approved')
    expect(approvals).toHaveLength(1)
    expect(await op.preview(proposalId)).toEqual({
      outcome: 'refused',
      reason: 'already-approved',
    })
    expect(await foreign.apply(proposalId, approvals[0]!.approvalId)).toEqual({
      outcome: 'refused',
      reason: 'approval-required',
    })
    const other = await op.stage(selectionId, {
      action: 'revise',
      replacement: 'Not approved',
    })
    if (other.outcome !== 'staged') throw new Error(JSON.stringify(other))
    expect(other.proposalId).not.toBe(proposalId)
    expect(await op.apply(other.proposalId, approvals[0]!.approvalId)).toEqual({
      outcome: 'refused',
      reason: 'approval-required',
    })
    expect(repository.appendRequests).toHaveLength(0)
    expect(repository.events).toEqual([source])
  })

  test('refuses a stale approval before dispatch and a concurrent tail conflict atomically', async () => {
    const source = reviewedSource()
    const repository = new RepositoryStub([source])
    const op = new MemoryV2OperatorService(repository).reviewedProposals(
      projectId,
    )
    const first = await approveReviewed(op)
    // Same event identity and revision ID do not excuse changed evidence.
    source.payload.observation.evidence[0]!.excerpt =
      'Changed canonical evidence'
    expect(await op.apply(first.proposalId, first.approvalId)).toEqual({
      outcome: 'refused',
      reason: 'stale',
    })
    expect(repository.appendRequests).toHaveLength(0)
    const changedEvidence = await approveReviewed(op)
    expect(changedEvidence.proposalId).not.toEqual(first.proposalId)
    repository.events.push(observationEvent(2, 'other:2', 'Changed'))
    expect(
      await op.apply(changedEvidence.proposalId, changedEvidence.approvalId),
    ).toEqual({
      outcome: 'refused',
      reason: 'stale',
    })
    expect(repository.appendRequests).toHaveLength(0)
    const second = await approveReviewed(op)
    expect(second.proposalId).not.toEqual(first.proposalId)
    repository.appendConflictMutations.set(1, [
      observationEvent(3, 'other:3', 'Racing'),
    ])
    expect(await op.apply(second.proposalId, second.approvalId)).toEqual({
      outcome: 'refused',
      reason: 'stale',
    })
    expect(repository.events.map((event) => event.eventType)).toEqual(
      Array(3).fill('observation.recorded'),
    )
    expect(await op.apply(second.proposalId, second.approvalId)).toMatchObject({
      outcome: 'refused',
      reason: 'replayed',
    })
  })

  test('a correction never reuses verification; lost append acknowledgment recovers by read-only verify', async () => {
    class LostAck extends RepositoryStub {
      override async append(request: MemoryAppendRequest): Promise<never> {
        await super.append(request)
        throw new Error('lost acknowledgment')
      }
    }
    const repository = new LostAck([reviewedSource()])
    const op = new MemoryV2OperatorService(repository).reviewedProposals(
      projectId,
    )
    const approved = await approveReviewed(op, {
      action: 'revise',
      replacement: 'Exact replacement',
    })
    expect(
      await op.apply(approved.proposalId, approved.approvalId),
    ).toMatchObject({ outcome: 'partial', recovery: 'verify' })
    expect(repository.events[1]).toMatchObject({
      eventType: 'claim.corrected',
      payload: {
        correction: {
          summary: 'Exact replacement',
          evidence: [],
          selectors: [],
        },
      },
    })
    const reopened = new MemoryV2OperatorService(repository).reviewedProposals(
      projectId,
    )
    expect(await reopened.verify(approved.proposalId)).toMatchObject({
      outcome: 'verified',
    })
    expect(repository.appendRequests).toHaveLength(1)
    const receipt = repository.events[1]!
    if (receipt.eventType !== 'claim.corrected') throw new Error('fixture')
    receipt.payload.correction.detail = 'Different from what was approved'
    expect(await reopened.verify(approved.proposalId)).toMatchObject({
      outcome: 'unavailable',
      reason: 'receipt-mismatch',
    })
  })

  test.each(['wrong-sequence', 'conflict-after-commit', 'no-commit'] as const)(
    'a %s append response cannot report applied or no effect; recovery only reads',
    async (fault) => {
      class UncertainAppend extends RepositoryStub {
        override async append(
          request: MemoryAppendRequest,
        ): Promise<MemoryAppendOutcome> {
          if (fault === 'no-commit') {
            this.appendRequests.push(request)
            const { eventId } = request.events[0]!
            return {
              outcome: 'appended',
              entries: [{ eventId, sequence: 2, duplicate: false }],
              lastEventId: eventId,
            }
          }
          const result = await super.append(request)
          if (result.outcome !== 'appended') throw new Error('fixture append')
          if (fault === 'conflict-after-commit') {
            return {
              outcome: 'failed',
              error: {
                code: 'conflict',
                message: 'inconsistent ACK',
                retryable: true,
              },
            }
          }
          return {
            ...result,
            entries: [{ ...result.entries[0]!, sequence: 42 }],
          }
        }
      }
      const repository = new UncertainAppend([reviewedSource()])
      const op = new MemoryV2OperatorService(repository).reviewedProposals(
        projectId,
      )
      const { proposalId, approvalId } = await approveReviewed(op)
      expect(await op.apply(proposalId, approvalId)).toMatchObject({
        outcome: 'partial',
        recovery: 'verify',
        proposalId,
      })
      expect(await op.apply(proposalId, approvalId)).toEqual({
        outcome: 'refused',
        reason: 'replayed',
      })
      const restarted = new MemoryV2OperatorService(
        repository,
      ).reviewedProposals(projectId)
      const recovered = await restarted.verify(proposalId)
      expect(recovered.outcome).toBe(
        fault === 'no-commit' ? 'refused' : 'verified',
      )
      expect(repository.appendRequests).toHaveLength(1)
      expect(repository.events).toHaveLength(fault === 'no-commit' ? 1 : 2)
    },
  )
})

const consolidationRequest = {
  schemaVersion: 2 as const,
  projectId,
  sessionId,
  taskId: 'task:operator',
  policyVersion: 'policy:1',
  mode: 'preview' as const,
  occurredAt: timestamp,
  maxGroups: 5,
}

describe('MemoryV2OperatorService', () => {
  test('previews deterministic consolidation without writes and exact apply retry is idempotent', async () => {
    const repository = new RepositoryStub([
      observationEvent(1, 'observation:1', 'One'),
      observationEvent(2, 'observation:2', 'Two'),
    ])
    const service = new MemoryV2OperatorService(repository)
    const first = await service.consolidate(consolidationRequest)
    const second = await service.consolidate(consolidationRequest)
    expect(first).toEqual(second)
    expect(first.outcome).toBe('preview')
    expect(repository.appendRequests).toHaveLength(0)

    const applied = await service.consolidate({
      ...consolidationRequest,
      mode: 'apply',
    })
    expect(applied.outcome).toBe('applied')
    expect(
      repository.events.filter(
        (event) => event.eventType === 'claim.consolidated',
      ),
    ).toHaveLength(0)
    expect(
      repository.events.filter(
        (event) =>
          event.eventType === 'observation.recorded' &&
          event.payload.observation.tags.includes('consolidation-candidate'),
      ),
    ).toHaveLength(1)
    expect(
      repository.events.filter(
        (event) => event.eventType === 'claim.superseded',
      ),
    ).toHaveLength(0)
    expect(
      await service.consolidate({ ...consolidationRequest, mode: 'apply' }),
    ).toMatchObject({
      outcome: 'no-op',
    })
  })

  test('cross-task semantic candidates retain source facts and never inherit verification or policy authority', async () => {
    const first = observationEvent(
      1,
      'observation:cross-task-one',
      'Routing starts at the request boundary',
      'src/a.ts',
      'task:one',
    )
    const second = observationEvent(
      2,
      'observation:cross-task-two',
      'Routing delegates to the repository service',
      'src/a.ts',
      'task:two',
    )
    const verification = MemoryEventEnvelopeSchema.parse({
      schemaVersion: 2,
      eventSchemaVersion: 1,
      eventType: 'evidence.verified',
      eventId: 'event:cross-task-verification',
      projectId,
      sessionId,
      sequence: 3,
      occurredAt: timestamp,
      payload: {
        payloadSchemaVersion: 1,
        observationId: 'observation:cross-task-one',
        selector: { kind: 'file', path: 'src/a.ts' },
        observedDigest: `sha256:${'a'.repeat(64)}`,
        verifiedAt: timestamp,
        verifier: 'test-exact-read',
      },
    })
    if (verification.eventType !== 'evidence.verified')
      throw new Error('Invalid verification fixture')
    const sources = [first, second, verification]
    const repository = new RepositoryStub(structuredClone(sources))
    const service = new MemoryV2OperatorService(repository)
    const { taskId: _taskId, ...crossTaskRequest } = consolidationRequest
    const applied = await service.consolidate({
      ...crossTaskRequest,
      mode: 'apply',
    })
    expect(applied.outcome).toBe('applied')
    if (applied.outcome !== 'applied')
      throw new Error('Cross-task candidate was not recorded')
    expect(applied.candidates[0]?.sourceObservationIds.map(String)).toEqual([
      'observation:cross-task-one',
      'observation:cross-task-two',
    ])
    expect(applied.plannedEvents).toHaveLength(1)
    const candidate = applied.plannedEvents[0]!
    expect(candidate.eventType).toBe('observation.recorded')
    if (candidate.eventType !== 'observation.recorded')
      throw new Error('Semantic consolidation retracted a source')
    expect(candidate.payload.observation.tags).toContain(
      'consolidation-candidate',
    )
    expect(candidate.payload.observation.provenance).toMatchObject({
      origin: 'derived',
      sourceEventIds: [first.eventId, second.eventId],
      metadata: {
        sourceObservationIds: [
          'observation:cross-task-one',
          'observation:cross-task-two',
        ],
      },
    })
    expect(candidate.payload.observation.summary).toContain('Candidate summary')
    expect(repository.events.slice(0, 3)).toEqual(sources)
    expect(
      repository.events.filter(
        (event) => event.eventType === 'evidence.verified',
      ),
    ).toEqual([verification])
    expect(
      repository.events.filter((event) =>
        [
          'claim.consolidated',
          'claim.superseded',
          'claim.forgotten',
          'playbook.activated',
        ].includes(event.eventType),
      ),
    ).toEqual([])
    expect(
      await service.consolidate({ ...crossTaskRequest, mode: 'apply' }),
    ).toMatchObject({ outcome: 'no-op' })
    expect(repository.appendRequests).toHaveLength(1)
  })

  test('bounded consolidation progresses past groups with an existing candidate', async () => {
    const repository = new RepositoryStub([
      observationEvent(1, 'observation:group-a-one', 'First a', 'src/a.ts'),
      observationEvent(2, 'observation:group-a-two', 'Second a', 'src/a.ts'),
      observationEvent(3, 'observation:group-b-one', 'First b', 'src/b.ts'),
      observationEvent(4, 'observation:group-b-two', 'Second b', 'src/b.ts'),
    ])
    const service = new MemoryV2OperatorService(repository)
    const first = await service.consolidate({
      ...consolidationRequest,
      mode: 'apply',
      maxGroups: 1,
    })
    const second = await service.consolidate({
      ...consolidationRequest,
      mode: 'apply',
      maxGroups: 1,
    })
    expect(first.outcome).toBe('applied')
    expect(second.outcome).toBe('applied')
    if (first.outcome === 'applied' && second.outcome === 'applied')
      expect(first.candidates[0]?.facet).not.toBe(second.candidates[0]?.facet)
    expect(
      await service.consolidate({
        ...consolidationRequest,
        mode: 'apply',
        maxGroups: 1,
      }),
    ).toMatchObject({ outcome: 'no-op' })
    expect(repository.appendRequests).toHaveLength(2)
  })

  test('export scans beyond the former 10-page ceiling return every page until cursor exhaustion', async () => {
    const pages = 12
    const repository = new (class extends RepositoryStub {
      exportCalls = 0

      constructor() {
        super([
          observationEvent(1, 'observation:1', 'One'),
          observationEvent(2, 'observation:2', 'Two'),
        ])
      }

      async export(request: Parameters<MemoryRepositoryV2['export']>[0]) {
        this.exportCalls++
        if (this.exportCalls > pages) {
          // Defensive exhaustion page; the scan must stop before reaching it.
          return {
            outcome: 'page' as const,
            events: [],
            nextAfterEventId: null,
          }
        }
        return {
          outcome: 'page' as const,
          events: [
            observationEvent(
              this.exportCalls,
              `observation:page-${this.exportCalls}`,
              `Page ${this.exportCalls}`,
            ),
          ],
          nextAfterEventId:
            this.exportCalls < pages
              ? MemoryEventIdSchema.parse(`event:cursor-${this.exportCalls}`)
              : null,
        }
      }
    })()
    const service = new MemoryV2OperatorService(repository)
    const outcome = await service.exportManifest({
      schemaVersion: 2,
      projectId,
      generatedAt: timestamp,
      includeStale: false,
    })
    expect(outcome.outcome).toBe('exported')
    if (outcome.outcome === 'exported') {
      // The 11+-page store is fully collected instead of truncated: the
      // scan's canonical view and the manifest both carry every paged event.
      expect(outcome.manifest.canonicalEventCount).toBe(pages)
      expect(outcome.manifest.events).toHaveLength(pages)
    }
    // Exactly `pages` polls: the scan terminates on cursor exhaustion.
    expect(repository.exportCalls).toBe(pages)
  })

  test.each(['correct', 'forget', 'pin'] as const)(
    '%s preview is no-write and apply appends one explicit event',
    async (kind) => {
      const repository = new RepositoryStub([
        observationEvent(1, 'observation:1', 'Original'),
      ])
      const service = new MemoryV2OperatorService(repository)
      const action = (() => {
        if (kind === 'correct') {
          const payload = observationEvent(
            1,
            'observation:correction',
            'Corrected',
          ).payload
          if (!('observation' in payload)) throw new Error('invalid fixture')
          return {
            kind,
            observationId: 'observation:1',
            correction: payload.observation,
            reason: 'Correct the claim',
          }
        }
        if (kind === 'forget') {
          return {
            kind,
            observationIds: ['observation:1'],
            reason: 'user-request' as const,
            requestedBy: 'test',
            evidenceDisposition: 'remove-references' as const,
          }
        }
        return {
          kind,
          observationId: 'observation:1',
          reason: 'Important',
          pinnedBy: 'test',
        }
      })()
      const request = {
        schemaVersion: 2,
        projectId,
        sessionId,
        taskId: 'task:operator',
        occurredAt: timestamp,
        action,
      }
      expect(
        await service.correct({ ...request, mode: 'preview' }),
      ).toMatchObject({ outcome: 'preview' })
      expect(repository.events).toHaveLength(1)
      expect(
        await service.correct({ ...request, mode: 'apply' }),
      ).toMatchObject({ outcome: 'applied' })
      expect(repository.events).toHaveLength(2)
      expect(repository.events[1]!.eventType).toBe(
        `claim.${kind === 'correct' ? 'corrected' : kind === 'forget' ? 'forgotten' : 'pinned'}`,
      )
    },
  )

  test('correction actions reject missing and cross-task targets while same-task correction succeeds', async () => {
    const target = observationEvent(1, 'observation:1', 'Original')
    const correctionPayload = observationEvent(
      2,
      'observation:correction',
      'Corrected',
    ).payload
    if (!('observation' in correctionPayload))
      throw new Error('invalid fixture')
    const action = {
      kind: 'correct' as const,
      observationId: 'observation:1',
      correction: correctionPayload.observation,
      reason: 'Correct the claim',
    }
    const base = {
      schemaVersion: 2,
      projectId,
      sessionId,
      taskId: 'task:operator',
      occurredAt: timestamp,
      mode: 'apply' as const,
    }
    const missingRepository = new RepositoryStub()
    expect(
      await new MemoryV2OperatorService(missingRepository).correct({
        ...base,
        action,
      }),
    ).toMatchObject({
      outcome: 'rejected',
      error: { code: 'invalid-request', retryable: false },
    })
    expect(missingRepository.appendRequests).toHaveLength(0)

    const crossTaskRepository = new RepositoryStub([target])
    expect(
      await new MemoryV2OperatorService(crossTaskRepository).correct({
        ...base,
        taskId: 'task:other',
        action,
      }),
    ).toMatchObject({ outcome: 'rejected', error: { code: 'invalid-request' } })
    expect(crossTaskRepository.appendRequests).toHaveLength(0)

    const crossTaskCorrectionPayload = observationEvent(
      2,
      'observation:cross-task-correction',
      'Wrong task',
      'src/a.ts',
      'task:other',
    ).payload
    if (!('observation' in crossTaskCorrectionPayload))
      throw new Error('invalid fixture')
    expect(
      await new MemoryV2OperatorService(new RepositoryStub([target])).correct({
        ...base,
        action: {
          ...action,
          correction: crossTaskCorrectionPayload.observation,
        },
      }),
    ).toMatchObject({ outcome: 'rejected', error: { code: 'invalid-request' } })

    const sameTaskRepository = new RepositoryStub([target])
    expect(
      await new MemoryV2OperatorService(sameTaskRepository).correct({
        ...base,
        taskId: 'task:operator',
        action,
      }),
    ).toMatchObject({ outcome: 'applied' })
  })

  test.each(['forget', 'pin'] as const)(
    '%s rejects missing and cross-task targets',
    async (kind) => {
      const action =
        kind === 'forget'
          ? {
              kind,
              observationIds: ['observation:1'],
              reason: 'user-request' as const,
              requestedBy: 'test',
              evidenceDisposition: 'remove-references' as const,
            }
          : {
              kind,
              observationId: 'observation:1',
              reason: 'Important',
              pinnedBy: 'test',
            }
      const request = {
        schemaVersion: 2,
        projectId,
        sessionId,
        taskId: 'task:operator',
        occurredAt: timestamp,
        mode: 'apply' as const,
        action,
      }
      const missingRepository = new RepositoryStub()
      expect(
        await new MemoryV2OperatorService(missingRepository).correct(request),
      ).toMatchObject({
        outcome: 'rejected',
        error: { code: 'invalid-request' },
      })
      const crossTaskRepository = new RepositoryStub([
        observationEvent(1, 'observation:1', 'Other', 'src/a.ts', 'task:other'),
      ])
      expect(
        await new MemoryV2OperatorService(crossTaskRepository).correct(request),
      ).toMatchObject({
        outcome: 'rejected',
        error: { code: 'invalid-request' },
      })
      expect(crossTaskRepository.appendRequests).toHaveLength(0)
    },
  )

  test('supersede preview is no-write and apply appends one claim.superseded event with the exact payload', async () => {
    const repository = new RepositoryStub([
      observationEvent(1, 'observation:target', 'Target'),
      observationEvent(2, 'observation:winner', 'Winner'),
    ])
    const service = new MemoryV2OperatorService(repository)
    const request = {
      schemaVersion: 2,
      projectId,
      sessionId,
      taskId: 'task:operator',
      occurredAt: timestamp,
      action: {
        kind: 'supersede' as const,
        observationId: 'observation:target',
        supersededByObservationId: 'observation:winner',
        reason: 'The winner contradicts the target',
      },
    }
    const preview = await service.correct({ ...request, mode: 'preview' })
    if (preview.outcome !== 'preview') throw new Error('expected preview')
    expect(preview.plannedEvents).toHaveLength(1)
    expect(preview.plannedEvents[0]).toMatchObject({
      eventType: 'claim.superseded',
      payload: {
        payloadSchemaVersion: 1,
        observationId: 'observation:target',
        supersededByObservationId: 'observation:winner',
        reason: 'The winner contradicts the target',
      },
    })
    expect(repository.appendRequests).toHaveLength(0)
    expect(repository.events).toHaveLength(2)

    const applied = await service.correct({ ...request, mode: 'apply' })
    expect(applied.outcome).toBe('applied')
    expect(repository.events).toHaveLength(3)
    expect(repository.events[2]!.eventType).toBe('claim.superseded')

    expect(await service.correct({ ...request, mode: 'apply' })).toMatchObject({
      outcome: 'no-op',
    })
    expect(repository.events).toHaveLength(3)
  })

  test('supersede rejects an already-superseded winner without writing', async () => {
    const repository = new RepositoryStub([
      observationEvent(1, 'observation:target', 'Target'),
      observationEvent(2, 'observation:winner', 'Winner'),
      supersededEvent(3, 'observation:winner', 'observation:newer'),
    ])
    const service = new MemoryV2OperatorService(repository)
    expect(
      await service.correct({
        schemaVersion: 2,
        projectId,
        sessionId,
        taskId: 'task:operator',
        occurredAt: timestamp,
        mode: 'apply',
        action: {
          kind: 'supersede' as const,
          observationId: 'observation:target',
          supersededByObservationId: 'observation:winner',
          reason: 'The winner contradicts the target',
        },
      }),
    ).toMatchObject({ outcome: 'rejected', error: { code: 'invalid-request' } })
    expect(repository.appendRequests).toHaveLength(0)
  })

  test.each([
    {
      name: 'cross-task',
      events: [
        observationEvent(1, 'observation:target', 'Target'),
        observationEvent(
          2,
          'observation:winner',
          'Winner',
          'src/a.ts',
          'task:other',
        ),
      ],
      action: {
        kind: 'supersede' as const,
        observationId: 'observation:target',
        supersededByObservationId: 'observation:winner',
        reason: 'The winner contradicts the target',
      },
    },
    {
      name: 'target-missing',
      events: [observationEvent(1, 'observation:winner', 'Winner')],
      action: {
        kind: 'supersede' as const,
        observationId: 'observation:target',
        supersededByObservationId: 'observation:winner',
        reason: 'The winner contradicts the target',
      },
    },
    {
      name: 'self-supersede',
      events: [observationEvent(1, 'observation:same', 'Same')],
      action: {
        kind: 'supersede' as const,
        observationId: 'observation:same',
        supersededByObservationId: 'observation:same',
        reason: 'Cannot supersede itself',
      },
    },
  ] as const)(
    'supersede rejects $name without writing',
    async ({ events, action }) => {
      const repository = new RepositoryStub([...events])
      expect(
        await new MemoryV2OperatorService(repository).correct({
          schemaVersion: 2,
          projectId,
          sessionId,
          taskId: 'task:operator',
          occurredAt: timestamp,
          mode: 'apply',
          action,
        }),
      ).toMatchObject({
        outcome: 'rejected',
        error: { code: 'invalid-request' },
      })
      expect(repository.appendRequests).toHaveLength(0)
    },
  )

  test('revalidation preview is no-write and apply preserves failed verification results', async () => {
    const repository = new RepositoryStub([
      observationEvent(1, 'observation:1', 'Original'),
    ])
    const service = new MemoryV2OperatorService(repository)
    const action = {
      kind: 'invalidate' as const,
      observationId: 'observation:1',
      selector: { kind: 'file' as const, path: 'src/a.ts' },
      reason: 'changed' as const,
      detail: 'Changed on disk',
    }
    expect(
      await service.revalidate({
        schemaVersion: 2,
        projectId,
        sessionId,
        taskId: 'task:operator',
        mode: 'preview',
        actions: [action],
      }),
    ).toMatchObject({ outcome: 'preview' })
    expect(repository.verifyCalls).toBe(0)
    const applied = await service.revalidate({
      schemaVersion: 2,
      projectId,
      sessionId,
      taskId: 'task:operator',
      mode: 'apply',
      actions: [action],
    })
    expect(applied).toMatchObject({
      outcome: 'applied',
      results: [{ result: { outcome: 'failed' } }],
    })
    expect(repository.verifyCalls).toBe(1)
  })

  test('revalidation rejects missing and cross-task targets before verify', async () => {
    const action = {
      kind: 'invalidate' as const,
      observationId: 'observation:1',
      selector: { kind: 'file' as const, path: 'src/a.ts' },
      reason: 'changed' as const,
      detail: 'Changed on disk',
    }
    const request = {
      schemaVersion: 2,
      projectId,
      sessionId,
      taskId: 'task:operator',
      mode: 'apply' as const,
      actions: [action],
    }
    const missingRepository = new RepositoryStub()
    expect(
      await new MemoryV2OperatorService(missingRepository).revalidate(request),
    ).toMatchObject({
      outcome: 'rejected',
      error: { code: 'invalid-request' },
    })
    expect(missingRepository.verifyCalls).toBe(0)

    const crossTaskRepository = new RepositoryStub([
      observationEvent(1, 'observation:1', 'Other', 'src/a.ts', 'task:other'),
    ])
    expect(
      await new MemoryV2OperatorService(crossTaskRepository).revalidate(
        request,
      ),
    ).toMatchObject({
      outcome: 'rejected',
      error: { code: 'invalid-request' },
    })
    expect(crossTaskRepository.verifyCalls).toBe(0)
  })

  test('repair verifies canonical count and hash and reports mutation mismatch', async () => {
    const repository = new RepositoryStub([
      observationEvent(1, 'observation:1', 'One'),
    ])
    const service = new MemoryV2OperatorService(repository)
    const request = {
      schemaVersion: 2,
      projectId,
      sessionId,
      mode: 'apply',
      rebuildId: 'rebuild:1',
      projectionNames: ['observations'],
    }
    expect(await service.repair(request)).toMatchObject({ outcome: 'repaired' })
    repository.mutateDuringRebuild = true
    expect(
      await service.repair({ ...request, rebuildId: 'rebuild:2' }),
    ).toMatchObject({ outcome: 'integrity-mismatch' })
  })

  test('exports deterministic sanitized manifests and labels optionally included stale sources', async () => {
    const source = observationEvent(1, 'observation:1', 'One')
    const forgotten = MemoryEventEnvelopeSchema.parse({
      schemaVersion: 2,
      eventSchemaVersion: 1,
      eventType: 'claim.forgotten',
      eventId: 'event:forgotten',
      projectId,
      sessionId,
      sequence: 2,
      occurredAt: timestamp,
      payload: {
        payloadSchemaVersion: 1,
        observationIds: ['observation:1'],
        reason: 'user-request',
        requestedBy: 'test',
        evidenceDisposition: 'remove-references',
      },
    })
    const repository = new RepositoryStub([source, forgotten])
    const service = new MemoryV2OperatorService(repository)
    const request = {
      schemaVersion: 2,
      projectId,
      generatedAt: timestamp,
      includeStale: false,
      rendering: 'json',
    }
    const first = await service.exportManifest(request)
    expect(first).toEqual(await service.exportManifest(request))
    expect(first.outcome).toBe('exported')
    if (first.outcome !== 'exported') return
    expect(
      first.manifest.events.map(({ event }) => String(event.eventId)),
    ).toEqual(['event:forgotten'])
    expect(JSON.stringify(first.manifest)).not.toContain('do-not-export')
    expect(JSON.stringify(first.manifest)).not.toContain('raw source body')

    const included = await service.exportManifest({
      ...request,
      includeStale: true,
    })
    expect(included).toMatchObject({
      outcome: 'exported',
      manifest: {
        events: [
          { lifecycle: 'stale', staleReasons: ['forgotten'] },
          { lifecycle: 'active' },
        ],
      },
    })
  })

  test('redacts free-text tokens, private keys, and assignments with a bounded warning', async () => {
    const source = observationEvent(
      1,
      'observation:secrets',
      'Use ghp_abcdefghijklmnopqrstuvwxyz and github_pat_abcdefghijklmnopqrstuvwxyz',
    )
    if (source.eventType !== 'observation.recorded')
      throw new Error('invalid fixture')
    source.payload.observation.provenance = {
      origin: 'tool',
      recordedBy: 'test',
      sourceEventIds: [],
      metadata: {
        apiKey: 'metadata-api-key',
        client_secret: 'metadata-client-secret',
        privateKey: 'metadata-private-key',
        accessToken: 'metadata-access-token',
        refresh_token: 'metadata-refresh-token',
        password: 'metadata-password',
      },
    }
    source.payload.observation.detail = [
      'Authorization: Bearer abc.def.ghi',
      'AWS AKIAABCDEFGHIJKLMNOP',
      'PASSWORD=hunter2 API_TOKEN="token-value"',
      'apiKey=free-api clientSecret:free-client privateKey=free-private',
      'accessToken=free-access refreshToken=free-refresh password=free-password',
      '-----BEGIN PRIVATE KEY-----',
      'private-key-body',
      '-----END PRIVATE KEY-----',
    ].join('\n')
    const outcome = await new MemoryV2OperatorService(
      new RepositoryStub([source]),
    ).exportManifest({
      schemaVersion: 2,
      projectId,
      generatedAt: timestamp,
      includeStale: true,
      rendering: 'json',
    })
    expect(outcome.outcome).toBe('exported')
    if (outcome.outcome !== 'exported') return
    const encoded = JSON.stringify(outcome.manifest)
    expect(encoded).not.toContain('ghp_')
    expect(encoded).not.toContain('github_pat_')
    expect(encoded).not.toContain('abc.def.ghi')
    expect(encoded).not.toContain('AKIAABCDEFGHIJKLMNOP')
    expect(encoded).not.toContain('hunter2')
    expect(encoded).not.toContain('token-value')
    expect(encoded).not.toContain('private-key-body')
    expect(encoded).not.toContain('metadata-api-key')
    expect(encoded).not.toContain('metadata-client-secret')
    expect(encoded).not.toContain('metadata-private-key')
    expect(encoded).not.toContain('metadata-access-token')
    expect(encoded).not.toContain('metadata-refresh-token')
    expect(encoded).not.toContain('metadata-password')
    expect(encoded).not.toContain('free-api')
    expect(encoded).not.toContain('free-client')
    expect(encoded).not.toContain('free-private')
    expect(encoded).not.toContain('free-access')
    expect(encoded).not.toContain('free-refresh')
    expect(encoded).not.toContain('free-password')
    expect(encoded).toContain('[REDACTED]')
    expect(outcome.manifest.warnings.join('\n')).toMatch(
      /Redacted \d+ sensitive value/,
    )
    expect(outcome.manifest.warnings.length).toBeLessThanOrEqual(100)
  })

  test('round-trips into an empty target, exact retry rebuilds then no-ops, conflict and checksum tampering reject', async () => {
    const source = new RepositoryStub([
      observationEvent(1, 'observation:1', 'One'),
    ])
    const exported = await new MemoryV2OperatorService(source).exportManifest({
      schemaVersion: 2,
      projectId,
      generatedAt: timestamp,
      includeStale: true,
      rendering: 'json',
    })
    if (exported.outcome !== 'exported') throw new Error('export failed')
    const target = new RepositoryStub()
    const service = new MemoryV2OperatorService(target)
    const request = {
      schemaVersion: 2,
      projectId,
      manifest: exported.manifest,
      rebuildId: 'rebuild:import',
      projectionNames: ['all'],
      pageSize: 1,
    }
    expect(await service.importManifest(request)).toMatchObject({
      outcome: 'imported',
      importedEvents: 1,
    })
    expect(target.rebuildCalls).toBe(1)
    expect(await service.importManifest(request)).toMatchObject({
      outcome: 'no-op',
    })
    expect(target.rebuildCalls).toBe(2)

    const conflict = new RepositoryStub([
      observationEvent(1, 'observation:other', 'Other'),
    ])
    expect(
      await new MemoryV2OperatorService(conflict).importManifest(request),
    ).toMatchObject({ outcome: 'rejected' })
    const invalid = MemoryExportManifestV2Schema.parse({
      ...exported.manifest,
      checksum: `sha256:${'f'.repeat(64)}`,
    })
    expect(
      await new MemoryV2OperatorService(new RepositoryStub()).importManifest({
        ...request,
        manifest: invalid,
      }),
    ).toMatchObject({ outcome: 'rejected' })
  })

  test('rejects an oversized manifest events value before schema work or repository writes', async () => {
    const repository = new RepositoryStub()
    const outcome = await new MemoryV2OperatorService(
      repository,
    ).importManifest({
      schemaVersion: 2,
      projectId,
      manifest: { events: [{ detail: 'x'.repeat(32 * 1024 * 1024) }] },
      rebuildId: 'rebuild:oversized',
      projectionNames: ['all'],
      pageSize: 1,
    })
    expect(outcome).toMatchObject({
      outcome: 'rejected',
      error: {
        code: 'invalid-request',
        message: 'Manifest events exceed the import size limit',
        retryable: false,
      },
    })
    expect(repository.exportCalls).toBe(0)
    expect(repository.appendRequests).toHaveLength(0)
    expect(repository.rebuildCalls).toBe(0)
  })

  test('strips imported verification lifecycle events after checksum validation', async () => {
    const observation = observationEvent(1, 'observation:1', 'One')
    const invalidated = MemoryEventEnvelopeSchema.parse({
      schemaVersion: 2,
      eventSchemaVersion: 1,
      eventType: 'evidence.invalidated',
      eventId: 'event:invalidated',
      projectId,
      sessionId,
      sequence: 2,
      occurredAt: timestamp,
      payload: {
        payloadSchemaVersion: 1,
        observationId: 'observation:1',
        selector: { kind: 'file', path: 'src/a.ts' },
        reason: 'changed',
        detail: 'Changed on disk',
        invalidatedAt: timestamp,
      },
    })
    const exported = await new MemoryV2OperatorService(
      new RepositoryStub([observation, invalidated]),
    ).exportManifest({
      schemaVersion: 2,
      projectId,
      generatedAt: timestamp,
      includeStale: true,
      rendering: 'json',
    })
    if (exported.outcome !== 'exported')
      throw new Error('fixture export failed')
    expect(exported.manifest.warnings.join('\n')).toContain(
      'verification-state-stripped: 1',
    )

    const target = new RepositoryStub()
    const service = new MemoryV2OperatorService(target)
    const request = {
      schemaVersion: 2,
      projectId,
      manifest: exported.manifest,
      rebuildId: 'rebuild:strip-verification',
      projectionNames: ['all'],
      pageSize: 1,
    }
    expect(await service.importManifest(request)).toMatchObject({
      outcome: 'imported',
      importedEvents: 1,
    })
    expect(target.events.map((event) => event.eventType)).toEqual([
      'observation.recorded',
    ])
    expect(await service.importManifest(request)).toMatchObject({
      outcome: 'no-op',
      reason: expect.stringContaining('verification-state-stripped=1'),
    })
  })

  test('guards each import page with the advancing canonical tail cursor', async () => {
    const sourceEvents = [
      observationEvent(1, 'observation:1', 'One'),
      observationEvent(2, 'observation:2', 'Two'),
      observationEvent(3, 'observation:3', 'Three'),
    ]
    const exported = await new MemoryV2OperatorService(
      new RepositoryStub(sourceEvents),
    ).exportManifest({
      schemaVersion: 2,
      projectId,
      generatedAt: timestamp,
      includeStale: true,
      rendering: 'json',
    })
    if (exported.outcome !== 'exported')
      throw new Error('fixture export failed')
    const target = new RepositoryStub()
    const request = {
      schemaVersion: 2,
      projectId,
      manifest: exported.manifest,
      rebuildId: 'rebuild:cursor',
      projectionNames: ['all'],
      pageSize: 1,
    }
    expect(
      await new MemoryV2OperatorService(target).importManifest(request),
    ).toMatchObject({
      outcome: 'imported',
    })
    expect(
      target.appendRequests.map(({ expectedTail }) => expectedTail),
    ).toEqual([
      { kind: 'empty' },
      { kind: 'event', eventId: sourceEvents[0]!.eventId },
      { kind: 'event', eventId: sourceEvents[1]!.eventId },
    ])
  })

  test('retryable append conflict reloads an exact prefix and resumes', async () => {
    const sourceEvents = [
      observationEvent(1, 'observation:1', 'One'),
      observationEvent(2, 'observation:2', 'Two'),
      observationEvent(3, 'observation:3', 'Three'),
    ]
    const exported = await new MemoryV2OperatorService(
      new RepositoryStub(sourceEvents),
    ).exportManifest({
      schemaVersion: 2,
      projectId,
      generatedAt: timestamp,
      includeStale: true,
      rendering: 'json',
    })
    if (exported.outcome !== 'exported')
      throw new Error('fixture export failed')
    const target = new RepositoryStub()
    target.appendConflictMutations.set(2, [exported.manifest.events[1]!.event])
    const outcome = await new MemoryV2OperatorService(target).importManifest({
      schemaVersion: 2,
      projectId,
      manifest: exported.manifest,
      rebuildId: 'rebuild:conflict-prefix',
      projectionNames: ['all'],
      pageSize: 1,
    })
    expect(outcome).toMatchObject({ outcome: 'imported' })
    expect(target.events.map(({ eventId }) => eventId)).toEqual(
      sourceEvents.map(({ eventId }) => eventId),
    )
    expect(
      target.appendRequests.map(({ expectedTail }) => expectedTail),
    ).toEqual([
      { kind: 'empty' },
      { kind: 'event', eventId: sourceEvents[0]!.eventId },
      { kind: 'event', eventId: sourceEvents[1]!.eventId },
    ])
    expect(target.rebuildCalls).toBe(1)
  })

  test('retryable append conflict rejects a non-prefix target without rebuilding', async () => {
    const sourceEvents = [
      observationEvent(1, 'observation:1', 'One'),
      observationEvent(2, 'observation:2', 'Two'),
    ]
    const exported = await new MemoryV2OperatorService(
      new RepositoryStub(sourceEvents),
    ).exportManifest({
      schemaVersion: 2,
      projectId,
      generatedAt: timestamp,
      includeStale: true,
      rendering: 'json',
    })
    if (exported.outcome !== 'exported')
      throw new Error('fixture export failed')
    const target = new RepositoryStub()
    const intruder = observationEvent(2, 'observation:intruder', 'Intruder')
    if (intruder.eventType !== 'observation.recorded')
      throw new Error('invalid fixture')
    delete intruder.payload.observation.evidence[0]!.excerpt
    intruder.payload.observation.evidence[0]!.provenance.metadata = {
      safe: 'yes',
    }
    target.appendConflictMutations.set(2, [intruder])
    const outcome = await new MemoryV2OperatorService(target).importManifest({
      schemaVersion: 2,
      projectId,
      manifest: exported.manifest,
      rebuildId: 'rebuild:conflict-non-prefix',
      projectionNames: ['all'],
      pageSize: 1,
    })
    expect(outcome).toMatchObject({
      outcome: 'rejected',
      error: { code: 'conflict', retryable: false },
    })
    expect(target.rebuildCalls).toBe(0)
  })

  test.each(['returned', 'thrown'] as const)(
    'retries rebuild after a complete import when rebuild previously %s failure',
    async (kind) => {
      const source = new RepositoryStub([
        observationEvent(1, 'observation:1', 'One'),
        observationEvent(2, 'observation:2', 'Two'),
      ])
      const exported = await new MemoryV2OperatorService(source).exportManifest(
        {
          schemaVersion: 2,
          projectId,
          generatedAt: timestamp,
          includeStale: true,
          rendering: 'json',
        },
      )
      if (exported.outcome !== 'exported')
        throw new Error('fixture export failed')
      const target = new RepositoryStub()
      target.rebuildResults.push(
        kind === 'thrown'
          ? new Error('sensitive rebuild failure')
          : {
              outcome: 'failed',
              error: {
                code: 'unavailable',
                message: 'rebuild unavailable',
                retryable: true,
              },
            },
      )
      const service = new MemoryV2OperatorService(target)
      const request = {
        schemaVersion: 2,
        projectId,
        manifest: exported.manifest,
        rebuildId: 'rebuild:recovery',
        projectionNames: ['all'],
        pageSize: 1,
      }
      const failed = await service.importManifest(request)
      expect(failed).toMatchObject({ outcome: 'failed' })
      expect(JSON.stringify(failed)).not.toContain('sensitive')
      expect(JSON.stringify(failed)).not.toContain('rebuild unavailable')
      expect(target.events).toHaveLength(2)
      expect(target.rebuildCalls).toBe(1)

      expect(await service.importManifest(request)).toMatchObject({
        outcome: 'no-op',
      })
      expect(target.rebuildCalls).toBe(2)
      expect(target.events).toHaveLength(2)
      expect(new Set(target.events.map((event) => event.eventId)).size).toBe(2)
    },
  )

  test('recovers a page-N import failure without rebuilding early or duplicating events', async () => {
    const source = new RepositoryStub([
      observationEvent(1, 'observation:1', 'One'),
      observationEvent(2, 'observation:2', 'Two'),
      observationEvent(3, 'observation:3', 'Three'),
    ])
    const exported = await new MemoryV2OperatorService(source).exportManifest({
      schemaVersion: 2,
      projectId,
      generatedAt: timestamp,
      includeStale: true,
      rendering: 'json',
    })
    if (exported.outcome !== 'exported')
      throw new Error('fixture export failed')
    const target = new RepositoryStub()
    target.appendFailureCall = 2
    const service = new MemoryV2OperatorService(target)
    const request = {
      schemaVersion: 2,
      projectId,
      manifest: exported.manifest,
      rebuildId: 'rebuild:paged',
      projectionNames: ['all'],
      pageSize: 1,
    }
    expect(await service.importManifest(request)).toMatchObject({
      outcome: 'failed',
    })
    expect(target.events).toHaveLength(1)
    expect(target.rebuildCalls).toBe(0)

    target.appendFailureCall = undefined
    expect(await service.importManifest(request)).toMatchObject({
      outcome: 'imported',
      importedEvents: 3,
    })
    expect(target.events.map((event) => event.eventId)).toEqual(
      exported.manifest.events.map(({ event }) => event.eventId),
    )
    expect(target.rebuildCalls).toBe(1)
  })

  test.each(['page-failure', 'repeated-cursor', 'health-failure'] as const)(
    'returns a bounded retryable export failure for %s',
    async (failure) => {
      const repository = new RepositoryStub([
        observationEvent(1, 'observation:1', 'One'),
      ])
      if (failure === 'page-failure') repository.exportFailureCall = 1
      if (failure === 'repeated-cursor') repository.repeatExportCursor = true
      if (failure === 'health-failure') repository.healthFailure = true
      const outcome = await new MemoryV2OperatorService(
        repository,
      ).exportManifest({
        schemaVersion: 2,
        projectId,
        generatedAt: timestamp,
        includeStale: true,
        rendering: 'json',
      })
      expect(outcome).toMatchObject({
        outcome: 'failed',
        error:
          failure === 'page-failure'
            ? {
                code: 'unavailable',
                message: 'Memory repository export failed',
                retryable: true,
              }
            : {
                code: 'internal',
                message: 'Memory operator failed',
                retryable: true,
              },
      })
      expect(JSON.stringify(outcome)).not.toContain('sensitive')
    },
  )

  test('compact preview is no-write, excludes archived events, and caps at maxEvents', async () => {
    const archivedDraft = MemoryEventDraftSchema.parse({
      schemaVersion: 2,
      eventSchemaVersion: 1,
      eventType: 'claim.archived',
      eventId: 'event:archived-1',
      projectId,
      sessionId,
      occurredAt: timestamp,
      payload: {
        payloadSchemaVersion: 1,
        archivedEventIds: ['event:observation-1'],
        archivePath: '.openbuff/memory/archive/test.jsonl',
        archiveHash: `sha256:${'a'.repeat(64)}`,
        reason: 'test archival',
        archivedAt: timestamp,
      },
    })
    const repository = new RepositoryStub([
      observationEvent(1, 'observation:1', 'One'),
      observationEvent(2, 'observation:2', 'Two'),
      forgottenEvent(3, ['observation:1', 'observation:2']),
      MemoryEventEnvelopeSchema.parse({ ...archivedDraft, sequence: 4 }),
    ])
    const service = new MemoryV2OperatorService(repository)
    const preview = await service.compact({
      schemaVersion: 2,
      projectId,
      sessionId,
      mode: 'preview',
      olderThanDays: 1,
      maxEvents: 1000,
    })
    expect(preview.outcome).toBe('preview')
    if (preview.outcome !== 'preview') return
    // Both retracted observation groups archive whole; the shared
    // claim.forgotten event follows because every observation it references
    // was archived. Fresh unretracted observations are no longer eligible and
    // claim.archived is never a candidate.
    expect(preview.candidateEventIds.map(String)).toEqual([
      'event:observation-1',
      'event:observation-2',
      'event:forgotten-3',
    ])
    expect(preview.candidateCount).toBe(3)
    expect(preview.archiveByteEstimate).toBeGreaterThan(0)
    expect(Array.isArray(preview.warnings)).toBe(true)
    expect(repository.events).toHaveLength(4)
    expect(repository.appendRequests).toHaveLength(0)
    expect(repository.privilegedCompactRequests).toHaveLength(0)

    const capped = await service.compact({
      schemaVersion: 2,
      projectId,
      sessionId,
      mode: 'preview',
      olderThanDays: 1,
      maxEvents: 1,
    })
    expect(capped.outcome).toBe('preview')
    if (capped.outcome !== 'preview') return
    // Group granularity: maxEvents=1 archives the single-event retracted
    // group for observation:1; adding the second group or the shared forgotten
    // event would exceed the budget, so the selection stops there.
    expect(capped.candidateCount).toBe(1)
    expect(capped.candidateEventIds.map(String)).toEqual([
      'event:observation-1',
    ])
  })

  test('compact preview warns when maxEvents exceeds the single-apply cap', async () => {
    const repository = new RepositoryStub([
      observationEvent(1, 'observation:1', 'One'),
    ])
    const service = new MemoryV2OperatorService(repository)
    const withinCap = await service.compact({
      schemaVersion: 2,
      projectId,
      sessionId,
      mode: 'preview',
      olderThanDays: 1,
      maxEvents: 100,
    })
    if (withinCap.outcome !== 'preview') throw new Error('expected preview')
    expect(withinCap.warnings.join('\n')).not.toContain('single-apply cap')

    const overCap = await service.compact({
      schemaVersion: 2,
      projectId,
      sessionId,
      mode: 'preview',
      olderThanDays: 1,
      maxEvents: 1000,
    })
    if (overCap.outcome !== 'preview') throw new Error('expected preview')
    expect(overCap.warnings.join('\n')).toContain(
      'exceeds the single-apply cap of 100',
    )
    expect(overCap.warnings.join('\n')).toContain(
      'one apply archives at most 100 events',
    )
    expect(repository.appendRequests).toHaveLength(0)
    expect(repository.privilegedCompactRequests).toHaveLength(0)
  })

  test('compact apply archives to a full-64-hex digest path and retries deterministically', async () => {
    const build = () =>
      new RepositoryStub([
        observationEvent(1, 'observation:1', 'One'),
        observationEvent(2, 'observation:2', 'Two'),
        forgottenEvent(3, ['observation:1', 'observation:2']),
      ])
    const first = await new MemoryV2OperatorService(build()).compact({
      schemaVersion: 2,
      projectId,
      sessionId,
      mode: 'apply',
      olderThanDays: 1,
      maxEvents: 1000,
    })
    expect(first.outcome).toBe('applied')
    if (first.outcome !== 'applied') return
    expect(first.archiveHash.slice(7)).toHaveLength(64)
    expect(first.archivePath).toBe(
      `.openbuff/memory/archive/archive-${first.archiveHash.slice(7)}.jsonl`,
    )
    expect(first.archivePath.split('/').at(-1)!).toMatch(
      /^archive-[a-f0-9]{64}\.jsonl$/,
    )
    const second = await new MemoryV2OperatorService(build()).compact({
      schemaVersion: 2,
      projectId,
      sessionId,
      mode: 'apply',
      olderThanDays: 1,
      maxEvents: 1000,
    })
    expect(second.outcome).toBe('applied')
    if (second.outcome !== 'applied') return
    expect(second.archiveHash).toBe(first.archiveHash)
    expect(second.archivePath).toBe(first.archivePath)
  })

  test('compact apply echoes in-memory counts and bytes with threshold warnings', async () => {
    const repository = new RepositoryStub([
      observationEvent(1, 'observation:1', 'One'),
      observationEvent(2, 'observation:2', 'Two'),
      forgottenEvent(3, ['observation:1', 'observation:2']),
    ])
    repository.storeStatsOverride = { eventCount: 25000, bytes: 150000000 }
    const applied = await new MemoryV2OperatorService(repository).compact({
      schemaVersion: 2,
      projectId,
      sessionId,
      mode: 'apply',
      olderThanDays: 1,
      maxEvents: 1000,
    })
    expect(applied.outcome).toBe('applied')
    if (applied.outcome !== 'applied') return
    expect(applied.archivedEventIds.map(String)).toEqual([
      'event:observation-1',
      'event:observation-2',
      'event:forgotten-3',
    ])
    expect(applied.beforeCount).toBe(3)
    expect(applied.afterCount).toBe(1)
    expect(applied.beforeBytes).toBeGreaterThanOrEqual(0)
    expect(applied.afterBytes).toBeGreaterThanOrEqual(0)
    expect(applied.warnings.join('\n')).toContain('128MB')
    expect(applied.warnings.join('\n')).toContain('20000')
    expect(
      repository.events.filter((event) => event.eventType === 'claim.archived'),
    ).toHaveLength(1)
  })

  test('compact apply without privilegedCompact rejects as invalid-request', async () => {
    // The batch must contain an eligible group (a retracted observation) so
    // apply reaches the privilegedCompact availability check, not the no-op.
    const repository = new RepositoryStub([
      observationEvent(1, 'observation:1', 'One'),
      forgottenEvent(2, ['observation:1']),
    ])
    delete (repository as unknown as Record<string, unknown>).privilegedCompact
    const outcome = await new MemoryV2OperatorService(repository).compact({
      schemaVersion: 2,
      projectId,
      sessionId,
      mode: 'apply',
      olderThanDays: 1,
      maxEvents: 1000,
    })
    expect(outcome).toMatchObject({
      outcome: 'rejected',
      error: { code: 'invalid-request' },
    })
  })

  test('compact invalid request rejects', async () => {
    const repository = new RepositoryStub()
    expect(
      await new MemoryV2OperatorService(repository).compact({
        schemaVersion: 2,
      }),
    ).toMatchObject({
      outcome: 'rejected',
      error: { code: 'invalid-request' },
    })
  })
})
