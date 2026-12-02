import {
  createHash,
  createPublicKey,
  verify as verifySignature,
  type KeyObject,
} from 'node:crypto'

import { z } from 'zod/v4'

import { hash, refuse, unavailable } from './reviewed-proposal-basis'
import { FILE, type Snapshot } from './reviewed-workspace-basis'
import type {
  RetainedMemoryCommit,
  ReviewedWorkspaceRecords,
} from './reviewed-workspace-records'

const DOMAIN = 'openbuff-memory-postimage-review-v1'
const digest = z.string().regex(/^sha256:[a-f0-9]{64}(?![\s\S])/)
const signature = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{86}(?![\s\S])/)
  .refine(
    (value) => Buffer.from(value, 'base64url').toString('base64url') === value,
  )
const attestation = z.strictObject({
  version: z.literal(1),
  fingerprint: digest,
  signer: digest,
  signature,
})

export type CurrentPostimage = {
  outcome: 'current'
  root: string
  live: Snapshot
  commit: RetainedMemoryCommit
}
type Check = (
  proposalId: string,
) => Promise<
  CurrentPostimage | ReturnType<typeof refuse> | ReturnType<typeof unavailable>
>
type Subject = {
  key: KeyObject
  signer: string
  fingerprint: string
  prefix: string
}
type ReviewStatus =
  | {
      status: 'pending'
      reason: 'reviewer-unavailable' | 'not-attested' | 'attestation-invalid'
    }
  | { status: 'independently-verified'; signer: string; fingerprint: string }

function receipt(current: CurrentPostimage) {
  const { intent, receipt } = current.commit
  return {
    path: FILE,
    beforeDigest: intent.before.digest,
    afterDigest: intent.after.digest,
    byteLength: intent.after.byteLength,
    workspace: intent.workspace,
    brokerReceiptId: receipt.receiptId,
  }
}

function signedBytes(subject: Subject, current: CurrentPostimage) {
  return Buffer.from(subject.prefix + current.live.document.rawText, 'utf8')
}

/** An offline acceptance by the separately enrolled reviewer key, not an
 * inference/tool result. No review request, verify, or accept dispatches a
 * provider or upgrades a semantic, validation, index, or Base2 gate. */
export class ReviewedPostimageAttestations {
  constructor(
    private readonly records: ReviewedWorkspaceRecords,
    private readonly check: Check,
  ) {}

  private async subject(
    current: CurrentPostimage,
  ): Promise<Subject | undefined> {
    try {
      // The key is selected by the protected host, never by the proposal or
      // submitted receipt. It must be controlled by a separate reviewer.
      const raw = (await this.records.readReviewerKey(current.root))?.replace(
        /\r?\n$/,
        '',
      )
      if (!raw || !/^[a-zA-Z0-9_-]{59}(?![\s\S])/.test(raw)) return undefined
      const der = Buffer.from(raw, 'base64url')
      if (der.toString('base64url') !== raw) return undefined
      const key = createPublicKey({ key: der, type: 'spki', format: 'der' })
      if (
        key.asymmetricKeyType !== 'ed25519' ||
        !key.export({ type: 'spki', format: 'der' }).equals(der)
      )
        return undefined
      const signer = `sha256:${createHash('sha256').update(der).digest('hex')}`
      const { intent, receipt } = current.commit
      const fingerprint = `sha256:${hash([DOMAIN, 'accept', signer, intent, receipt.receiptId, receipt.brokerRevision, current.live.basis.revision.digest])}`
      return { key, signer, fingerprint, prefix: `${DOMAIN}\n${fingerprint}\n` }
    } catch {
      return undefined
    }
  }

  async request(proposalId: string) {
    const current = await this.check(proposalId)
    if (current.outcome !== 'current') return current
    const subject = await this.subject(current)
    if (!subject) return unavailable('reviewer-unavailable')
    const { signer, fingerprint, prefix } = subject
    return {
      outcome: 'review-request' as const,
      proposalId,
      receipt: receipt(current),
      signer,
      fingerprint,
      signingPrefix: prefix,
    }
  }

  private async existing(
    current: CurrentPostimage,
    subject: Subject | undefined,
  ): Promise<ReviewStatus> {
    if (!subject) return { status: 'pending', reason: 'reviewer-unavailable' }
    try {
      const raw = await this.records.readReview(
        current.root,
        current.commit.intent.proposalId,
      )
      if (raw === undefined)
        return { status: 'pending', reason: 'not-attested' }
      const saved = attestation.parse(raw)
      if (
        saved.fingerprint === subject.fingerprint &&
        saved.signer === subject.signer &&
        verifySignature(
          null,
          signedBytes(subject, current),
          subject.key,
          Buffer.from(saved.signature, 'base64url'),
        )
      ) {
        return {
          status: 'independently-verified',
          signer: subject.signer,
          fingerprint: subject.fingerprint,
        }
      }
    } catch {
      /* Malformed or missing custody never grants credit. */
    }
    return { status: 'pending', reason: 'attestation-invalid' }
  }

  async verify(proposalId: string) {
    const current = await this.check(proposalId)
    if (current.outcome !== 'current') return current
    const subject = await this.subject(current)
    const review = await this.existing(current, subject)
    if (review.status === 'independently-verified') {
      const fresh = await this.check(proposalId)
      if (fresh.outcome !== 'current') return fresh
      const latest = await this.subject(fresh)
      if (latest?.fingerprint !== review.fingerprint) return refuse('stale')
    }
    return {
      outcome: 'verified' as const,
      proposalId,
      receipt: receipt(current),
      review,
    }
  }

  async accept(proposalId: string, input: unknown) {
    const parsed = signature.safeParse(input)
    if (!parsed.success) return refuse('invalid-request')
    const current = await this.check(proposalId)
    if (current.outcome !== 'current') return current
    const subject = await this.subject(current)
    if (!subject) return unavailable('reviewer-unavailable')
    if (
      !verifySignature(
        null,
        signedBytes(subject, current),
        subject.key,
        Buffer.from(parsed.data, 'base64url'),
      )
    )
      return refuse('invalid-attestation')
    const fresh = await this.check(proposalId)
    if (fresh.outcome !== 'current') return fresh
    if ((await this.subject(fresh))?.fingerprint !== subject.fingerprint)
      return refuse('stale')
    try {
      if (
        !(await this.records.retainReview(current.root, proposalId, {
          version: 1,
          fingerprint: subject.fingerprint,
          signer: subject.signer,
          signature: parsed.data,
        }))
      )
        return refuse('replayed')
    } catch {
      return unavailable('review-publication-unconfirmed')
    }
    const observed = await this.verify(proposalId)
    if (observed.outcome !== 'verified') return observed
    if (observed.review.status !== 'independently-verified')
      return unavailable('review-publication-unconfirmed')
    return { ...observed, outcome: 'reviewed' as const }
  }
}
