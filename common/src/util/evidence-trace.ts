import type {
  EvidenceGraph,
  EvidenceId,
} from '@codebuff/common/types/evidence-graph'

export type EvidenceTrail = Readonly<{
  claimId: EvidenceId<'claim'>
  recordIds: readonly EvidenceId[]
  records: readonly EvidenceGraph['records'][number][]
  links: readonly EvidenceGraph['links'][number][]
}>

/**
 * Follow immutable causal parents and typed witness/authority references back
 * from a claim. Only this graph's records are returned; artifact bytes and raw
 * tool output remain behind the SDK host's authorized evidence reader.
 */
export function readEvidenceTrail(
  graph: EvidenceGraph,
  claimId: EvidenceId<'claim'>,
): EvidenceTrail | undefined {
  const root = graph.records.find(
    (record) => record.kind === 'claim' && record.id === claimId,
  )
  if (!root) return undefined
  const included = new Set<EvidenceId>()
  const pending: EvidenceId[] = [claimId]
  for (let index = 0; index < pending.length; index++) {
    const recordId = pending[index]!
    if (included.has(recordId)) continue
    const record = graph.records.find((entry) => entry.id === recordId)
    if (!record) continue
    included.add(recordId)
    for (const parent of record.causalParents) pending.push(parent)
    if (record.kind === 'witness' && record.data.receiptId)
      pending.push(record.data.receiptId)
    if (record.kind === 'claim') {
      if (record.data.receiptId) pending.push(record.data.receiptId)
      if (record.data.revocation?.receiptId)
        pending.push(record.data.revocation.receiptId)
      if (record.data.resolutionComparisonId)
        pending.push(record.data.resolutionComparisonId)
      for (const obligation of record.data.obligations) {
        if (obligation.dischargedBy) pending.push(obligation.dischargedBy)
      }
      for (const witness of graph.records) {
        if (witness.kind === 'witness' && witness.data.claimId === record.id)
          pending.push(witness.id)
      }
    }
  }
  const records = graph.records.filter((record) => included.has(record.id))
  const links = graph.links.filter(
    (link) => included.has(link.from) && included.has(link.to),
  )
  return Object.freeze({
    claimId,
    recordIds: Object.freeze(records.map((record) => record.id)),
    records: Object.freeze(records),
    links: Object.freeze(links),
  })
}
