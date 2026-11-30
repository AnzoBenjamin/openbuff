import { randomBytes } from 'node:crypto'

import type {
  MemoryCorrectionOutcome,
  MemoryCorrectionRequest,
  MemoryEventEnvelope,
  MemoryEventId,
  ProjectId,
} from '@codebuff/common/types/memory-v2'

import {
  bind,
  bindTarget,
  changeAction,
  Change,
  findReviewedReceipt,
  partial,
  receiptEventId,
  refuse,
  SESSION,
  Target,
  unavailable,
  type Binding,
  type Candidate as CanonicalCandidate,
} from './reviewed-proposal-basis'
import {
  createReviewedMemoryWorkspace,
  type ReviewedMemoryWorkspaceOptions,
} from './reviewed-workspace'
import {
  WORKSPACE_PROPOSAL_PREFIX,
  WorkspaceChange,
  WorkspaceTarget,
  type WorkspaceCandidate,
} from './reviewed-workspace-basis'

type SelectedTarget = Target | WorkspaceTarget
type Candidate = CanonicalCandidate | WorkspaceCandidate

const SELECTION_ID = /^selection:[a-f0-9]{48}(?![\s\S])/
const PROPOSAL_ID = /^memory-proposal:(?:workspace:)?[a-f0-9]{64}(?![\s\S])/
const PREVIEW_ID = /^preview:[a-f0-9]{48}(?![\s\S])/
const APPROVAL_ID = /^approval:[a-f0-9]{48}(?![\s\S])/
const MAX_PENDING = 100
const REVIEW_TTL_MS = 10 * 60 * 1_000

const token = (prefix: string) => `${prefix}:${randomBytes(24).toString('hex')}`
const matches = (pattern: RegExp, id: unknown): id is string =>
  typeof id === 'string' && pattern.test(id)

function field(input: unknown, key: string): unknown {
  return input && typeof input === 'object' && Object.hasOwn(input, key)
    ? (input as Record<string, unknown>)[key]
    : undefined
}

type Selection = {
  target: SelectedTarget
  basisDigest: string
  expiresAt: number
}
type Pending = {
  candidate: Candidate
  expiresAt: number
} & (
  | { phase: 'staged' | 'consumed' }
  | { phase: 'previewed'; previewId: string }
  | { phase: 'approved'; approvalId: string }
)

function expire<T extends { expiresAt: number }>(
  entries: Map<string, T>,
  now: number,
) {
  for (const [id, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(id)
  }
}

/** Host-only; invoke on direct operator input, never agent output. Selections
 * and approvals are process-local. Canonical and workspace receipts can be
 * reread after restart when their exact retained proof is still available.
 * Neither a reviewer claim nor a receipt grants approval. */
export class ReviewedMemoryProposalService {
  private readonly selections = new Map<string, Selection>()
  private readonly pending = new Map<string, Pending>()
  private readonly workspace: ReturnType<typeof createReviewedMemoryWorkspace>

  constructor(
    private readonly projectId: ProjectId,
    private readonly readInventory: () => Promise<MemoryEventEnvelope[]>,
    private readonly correct: (
      input: MemoryCorrectionRequest,
      bound: {
        events: MemoryEventEnvelope[]
        eventId: MemoryEventId
        expectedTail: MemoryEventId
      },
    ) => Promise<MemoryCorrectionOutcome>,
    workspace?: ReviewedMemoryWorkspaceOptions,
  ) {
    this.workspace =
      workspace?.projectId === projectId
        ? createReviewedMemoryWorkspace(workspace)
        : undefined
  }

  private async bindCurrent(candidate: Candidate, selectedRevision?: string) {
    if ('change' in candidate) {
      return (
        this.workspace?.bind(candidate, selectedRevision) ??
        unavailable('unsupported-target')
      )
    }
    const current = bind(candidate, await this.readInventory())
    return current.outcome === 'bound'
      ? { ...current, kind: 'canonical' as const }
      : current
  }

  private async readTarget(target: SelectedTarget) {
    if (target.kind !== 'canonical-observation')
      return this.workspace?.select(target) ?? unavailable('unsupported-target')
    const current = bindTarget(target, await this.readInventory())
    return current.outcome === 'bound'
      ? { ...current, kind: 'canonical' as const, target }
      : current
  }

  async select(input: unknown) {
    const target =
      Target.safeParse(input).data ?? WorkspaceTarget.safeParse(input).data
    if (!target) {
      const kind = field(input, 'kind')
      return kind === 'repository-file' || kind === 'derived-map'
        ? unavailable('unsupported-target')
        : refuse('invalid-request')
    }
    if (target.projectId !== this.projectId) return refuse('foreign-project')
    try {
      const current = await this.readTarget(target)
      if (current.outcome !== 'bound') return current
      const now = performance.now()
      expire(this.selections, now)
      if (this.selections.size >= MAX_PENDING)
        return unavailable('preview-limit')
      const selectionId = token('selection')
      this.selections.set(selectionId, {
        target,
        basisDigest: current.basis.revision.digest,
        expiresAt: now + REVIEW_TTL_MS,
      })
      const base = { outcome: 'selected' as const, selectionId }
      return current.kind === 'workspace'
        ? {
            ...base,
            workspace: true as const,
            target: structuredClone(current.target),
            basis: current.basis,
          }
        : {
            ...base,
            target: structuredClone(current.target),
            basis: current.basis,
          }
    } catch {
      return unavailable('canonical-read')
    }
  }

  async stage(selectionId: unknown, input?: unknown) {
    if (!matches(SELECTION_ID, selectionId)) return refuse('invalid-request')
    const selection = this.selections.get(selectionId)
    if (!selection) return refuse('selection-required')
    const { target } = selection
    const canonical = target.kind === 'canonical-observation'
    const action = field(input, 'action')
    let candidate: Candidate
    if (canonical) {
      const change = Change.safeParse(input)
      if (!change.success)
        return typeof action === 'string' &&
          action !== 'retire' &&
          action !== 'revise'
          ? unavailable('unsupported-action')
          : refuse('invalid-request')
      candidate = { ...change.data, target }
    } else {
      const change = WorkspaceChange.safeParse(input)
      if (!change.success)
        return typeof action === 'string' &&
          action !== 'replace' &&
          action !== 'rebuild-derived'
          ? unavailable('unsupported-action')
          : refuse('invalid-request')
      candidate = { change: change.data, target }
    }
    try {
      if (selection.expiresAt <= performance.now()) return refuse('stale')
      const current = await this.bindCurrent(candidate, selection.basisDigest)
      const now = performance.now()
      if (selection.expiresAt <= now) return refuse('stale')
      if (current.outcome !== 'bound')
        return canonical ? refuse('stale') : current
      if (current.basis.revision.digest !== selection.basisDigest)
        return refuse('stale')
      const { proposalId } = current
      expire(this.pending, now)
      const existing = this.pending.get(proposalId)
      if (existing?.phase === 'consumed') return refuse('replayed')
      if (existing?.phase === 'approved') return refuse('already-approved')
      if (!existing) {
        if (this.pending.size >= MAX_PENDING)
          return unavailable('preview-limit')
        this.pending.set(proposalId, {
          candidate,
          phase: 'staged',
          expiresAt: selection.expiresAt,
        })
      }
      return { outcome: 'staged' as const, proposalId }
    } catch {
      return unavailable('canonical-read')
    }
  }

  async preview(proposalId: string) {
    if (!matches(PROPOSAL_ID, proposalId)) return refuse('invalid-request')
    const entry = this.pending.get(proposalId)
    if (!entry) return refuse('unknown-proposal')
    if (entry.phase === 'consumed') return refuse('replayed')
    if (entry.expiresAt <= performance.now()) return refuse('stale')
    try {
      const current = await this.bindCurrent(entry.candidate)
      if (
        current.outcome !== 'bound' ||
        current.proposalId !== proposalId ||
        entry.expiresAt <= performance.now() ||
        this.pending.get(proposalId) !== entry
      )
        return refuse('stale')
      if (entry.phase === 'approved') return refuse('already-approved')
      const previewId =
        entry.phase === 'previewed' ? entry.previewId : token('preview')
      if (entry.phase === 'staged')
        this.pending.set(proposalId, {
          ...entry,
          phase: 'previewed',
          previewId,
        })
      if (current.kind === 'workspace') {
        return {
          outcome: 'preview' as const,
          previewId,
          proposal: structuredClone({
            proposalId,
            ...current.candidate,
            basis: current.basis,
            delta: current.delta,
            after: current.after,
          }),
        }
      }
      return {
        outcome: 'preview' as const,
        previewId,
        proposal: structuredClone({
          proposalId,
          ...current.candidate,
          basis: current.basis,
          taskId: current.source.payload.observation.taskId,
          originalSummary: current.source.payload.observation.summary,
        }),
      }
    } catch {
      return unavailable('canonical-read')
    }
  }

  async approve(proposalId: string, previewId: string) {
    if (!matches(PROPOSAL_ID, proposalId) || !matches(PREVIEW_ID, previewId))
      return refuse('invalid-request')
    const entry = this.pending.get(proposalId)
    if (!entry || entry.phase !== 'previewed' || entry.previewId !== previewId)
      return refuse('approval-required')
    try {
      const current = await this.bindCurrent(entry.candidate)
      if (
        current.outcome !== 'bound' ||
        current.proposalId !== proposalId ||
        entry.expiresAt <= performance.now()
      )
        return refuse('stale')
      // Only one caller that read the same preview may mint a token.
      if (this.pending.get(proposalId) !== entry)
        return refuse('approval-required')
      const approvalId = token('approval')
      this.pending.set(proposalId, {
        candidate: current.candidate,
        expiresAt: entry.expiresAt,
        phase: 'approved',
        approvalId,
      })
      return { outcome: 'approved' as const, proposalId, approvalId }
    } catch {
      return unavailable('canonical-read')
    }
  }

  async apply(proposalId: string, approvalId: string) {
    if (!matches(PROPOSAL_ID, proposalId) || !matches(APPROVAL_ID, approvalId))
      return refuse('invalid-request')
    const entry = this.pending.get(proposalId)
    if (entry?.phase === 'consumed') return refuse('replayed')
    if (
      !entry ||
      entry.phase !== 'approved' ||
      entry.approvalId !== approvalId
    ) {
      if (proposalId.startsWith(WORKSPACE_PROPOSAL_PREFIX))
        return refuse('approval-required')
      const receipt = await this.verify(proposalId)
      return refuse(
        receipt.outcome === 'verified' ? 'replayed' : 'approval-required',
      )
    }
    // Consume before awaiting: even a stale or uncertain attempt cannot replay.
    this.pending.set(proposalId, {
      candidate: entry.candidate,
      expiresAt: entry.expiresAt,
      phase: 'consumed',
    })
    try {
      if ('change' in entry.candidate) {
        if (!this.workspace) return unavailable('unsupported-target')
        const active = () => entry.expiresAt > performance.now()
        if (!active()) return refuse('stale')
        const current = await this.workspace.bind(entry.candidate)
        if (
          current.outcome !== 'bound' ||
          current.proposalId !== proposalId ||
          !active()
        ) {
          return current.outcome === 'refused' && current.reason === 'denied'
            ? current
            : refuse('stale')
        }
        return this.workspace.apply(current, active)
      }
      const events = await this.readInventory()
      const eventId = receiptEventId(proposalId)
      if (events.some((event) => event.eventId === eventId)) {
        const historical = findReviewedReceipt(
          this.projectId,
          proposalId,
          events,
        )
        return historical.outcome === 'verified'
          ? refuse('replayed')
          : unavailable('receipt-mismatch')
      }
      const current = bind(entry.candidate, events)
      if (
        current.outcome !== 'bound' ||
        current.proposalId !== proposalId ||
        entry.expiresAt <= performance.now()
      )
        return refuse('stale')
      return this.commit(current, events, eventId)
    } catch {
      return unavailable('canonical-read')
    }
  }

  private async commit(
    current: Binding,
    events: MemoryEventEnvelope[],
    eventId: MemoryEventId,
  ) {
    const { proposalId } = current
    try {
      const occurredAt = new Date().toISOString()
      const result = await this.correct(
        {
          schemaVersion: 2,
          projectId: this.projectId,
          sessionId: SESSION,
          taskId: current.source.payload.observation.taskId,
          mode: 'apply',
          occurredAt,
          action: changeAction(current, occurredAt),
        },
        { events, expectedTail: current.basis.revision.eventId, eventId },
      )
      if (result.outcome === 'failed' || result.outcome === 'rejected') {
        if (result.error.code === 'conflict') {
          const readback = await this.verify(proposalId)
          if (
            readback.outcome === 'refused' &&
            readback.reason === 'receipt-not-found'
          )
            return refuse('stale') // The atomic expectedTail write was refused.
        }
        return partial(proposalId, 'commit-unconfirmed')
      }
      const verified = await this.verifyCanonical(proposalId)
      if (verified.outcome !== 'verified')
        return partial(proposalId, 'receipt-unconfirmed')
      if (result.outcome === 'no-op') return refuse('replayed')
      if (
        result.outcome !== 'applied' ||
        result.entry.eventId !== verified.receipt.eventId ||
        result.entry.sequence !== verified.receipt.sequence ||
        verified.receipt.occurredAt !== occurredAt
      )
        return partial(proposalId, 'acknowledgment-mismatch')
      return { ...verified, outcome: 'applied' as const }
    } catch {
      return partial(proposalId, 'commit-unconfirmed')
    }
  }

  async verify(proposalId: string) {
    if (!matches(PROPOSAL_ID, proposalId)) return refuse('invalid-request')
    if (proposalId.startsWith(WORKSPACE_PROPOSAL_PREFIX)) {
      if (!this.workspace) return unavailable('unsupported-target')
      return this.workspace.verify(proposalId)
    }
    return this.verifyCanonical(proposalId)
  }

  /** Offline operator review. No plan, managed run, tool, or provider participates. */
  async review(proposalId: string) {
    if (!matches(PROPOSAL_ID, proposalId)) return refuse('invalid-request')
    if (!proposalId.startsWith(WORKSPACE_PROPOSAL_PREFIX) || !this.workspace)
      return unavailable('unsupported-target')
    return this.workspace.postimageReviews.request(proposalId)
  }

  async attest(proposalId: string, signature: unknown) {
    if (!matches(PROPOSAL_ID, proposalId)) return refuse('invalid-request')
    if (!proposalId.startsWith(WORKSPACE_PROPOSAL_PREFIX) || !this.workspace)
      return unavailable('unsupported-target')
    return this.workspace.postimageReviews.accept(proposalId, signature)
  }

  private async verifyCanonical(proposalId: string) {
    try {
      return findReviewedReceipt(
        this.projectId,
        proposalId,
        await this.readInventory(),
      )
    } catch {
      return unavailable('canonical-read')
    }
  }
}
