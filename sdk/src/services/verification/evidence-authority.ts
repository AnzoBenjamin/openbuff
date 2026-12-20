import { createHmac, timingSafeEqual } from 'node:crypto'

import {
  type AuthorityVerifier,
  type EvidenceGraph,
  type EvidenceId,
  type EvidencePurpose,
  type LiveReceiptData,
} from '@codebuff/common/types/evidence-graph'
import {
  canonicalEvidenceJson,
  evidenceHeadDigest,
  evidenceId,
  evidenceReceiptSignatureMaterial,
  makeEvidenceGraph,
  makeEvidenceRecord,
  parseEvidenceGraph,
} from '@codebuff/common/util/evidence-graph'

/** Host-owned key material is injected explicitly; it never enters a graph or model input. */
export function createEvidenceAuthority(
  options: Readonly<{
    issuer: string
    secret: Uint8Array
    clock?: () => number
  }>,
) {
  if (options.secret.byteLength !== 32)
    throw new Error('Evidence authority requires a 32-byte host key.')
  const secret = Uint8Array.from(options.secret)
  const clock = options.clock ?? Date.now

  const issue = (
    input: Readonly<{
      graph: EvidenceGraph
      claimId: EvidenceId<'claim'>
      purpose: EvidencePurpose | 'invalidate'
      expiresAtMs: number
      issuedAtMs?: number
    }>,
  ): EvidenceGraph => {
    const parsed = parseEvidenceGraph(input.graph)
    if (!parsed.ok)
      throw new Error('Cannot issue authority for an invalid evidence graph.')
    const graph = parsed.graph
    const claim = graph.records.find(
      (record) => record.kind === 'claim' && record.id === input.claimId,
    )
    if (!claim || claim.kind !== 'claim')
      throw new Error('Cannot issue authority for an unknown claim.')
    if (claim.data.issuer !== options.issuer)
      throw new Error('Receipt issuer does not match the claim authority.')
    if (input.purpose === 'invalidate' && !claim.data.revocation) {
      throw new Error(
        'An invalidation receipt must name an immutable claim revocation variant.',
      )
    }
    const purpose =
      input.purpose === 'invalidate'
        ? 'invalidate'
        : claim.data.purposes.find((entry) => entry === input.purpose)
    if (!purpose)
      throw new Error(
        'Issuance purpose is outside the claim permission boundary.',
      )
    const issuedAtMs = input.issuedAtMs ?? clock()
    if (
      !Number.isSafeInteger(issuedAtMs) ||
      !Number.isSafeInteger(input.expiresAtMs) ||
      input.expiresAtMs <= issuedAtMs
    ) {
      throw new Error(
        'A live evidence receipt requires a finite validity window.',
      )
    }
    const body = {
      claimId: input.claimId,
      evidenceHeadDigest: evidenceHeadDigest(graph),
      issuer: options.issuer,
      purpose: input.purpose,
      issuedAtMs,
      expiresAtMs: input.expiresAtMs,
      signature: { algorithm: 'hmac-sha256' as const, keyId: options.issuer },
    }
    const receiptBody: LiveReceiptData = {
      ...body,
      signature: {
        ...body.signature,
        value: createHmac('sha256', secret)
          .update(canonicalEvidenceJson(body))
          .digest('hex'),
      },
    }
    const receipt = makeEvidenceRecord({
      kind: 'live-receipt',
      data: receiptBody,
      causalParents: [input.claimId],
    })
    const records = graph.records.map((record) => {
      if (record.kind === 'claim' && record.id === input.claimId) {
        return {
          ...record,
          data: {
            ...record.data,
            receiptId: receipt.id,
            ...(input.purpose === 'invalidate'
              ? {
                  revocation: {
                    ...record.data.revocation!,
                    receiptId: receipt.id,
                  },
                }
              : {}),
          },
        }
      }
      if (record.kind === 'witness' && record.data.claimId === input.claimId) {
        return { ...record, data: { ...record.data, receiptId: receipt.id } }
      }
      return record
    })
    const links = [...graph.links]
    for (const record of records) {
      if (record.kind === 'witness' && record.data.claimId === input.claimId) {
        links.push({
          relation: 'validated-by',
          from: record.id,
          to: receipt.id,
        })
      }
    }
    if (input.purpose === 'invalidate') {
      links.push({
        relation: 'invalidated-by',
        from: input.claimId,
        to: receipt.id,
      })
    }
    const issued = makeEvidenceGraph({ records: [...records, receipt], links })
    if (!issued.ok)
      throw new Error(
        `Could not seal the issued evidence receipt: ${JSON.stringify(issued.issues)}`,
      )
    return issued.graph
  }

  const verify: AuthorityVerifier = (receipt, material) => {
    if (
      receipt.issuer !== options.issuer ||
      receipt.signature.keyId !== options.issuer ||
      receipt.signature.algorithm !== 'hmac-sha256' ||
      material !== evidenceReceiptSignatureMaterial(receipt)
    )
      return false
    const actual = Buffer.from(receipt.signature.value, 'hex')
    const expected = createHmac('sha256', secret).update(material).digest()
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    )
  }

  return Object.freeze({ issue, verify })
}
