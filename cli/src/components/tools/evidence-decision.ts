import type {
  ClaimDecisionInput,
  EvidenceId,
  EvidencePurpose,
} from '@codebuff/common/types/evidence-graph'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

/** Accept only the public decision wire shape; its graph is still revalidated below. */
export function readEvidenceDecisionInput(
  value: unknown,
): Omit<ClaimDecisionInput, 'authority'> | undefined {
  if (!isRecord(value) || value.kind !== 'evidence-decision') return undefined
  const node = value.decision ?? value.node
  if (!isRecord(node) || !isRecord(node.data) || !isRecord(value.graph))
    return undefined
  const { claimId, purpose, evaluatedAtMs } = node.data
  if (
    typeof claimId !== 'string' ||
    !/^claim:[a-f0-9]{64}$/.test(claimId) ||
    !['inspect', 'verify', 'compare'].includes(String(purpose)) ||
    typeof evaluatedAtMs !== 'number' ||
    !Number.isSafeInteger(evaluatedAtMs) ||
    evaluatedAtMs < 0
  ) {
    return undefined
  }
  return {
    graph: value.graph,
    claimId: claimId as EvidenceId<'claim'>,
    purpose: purpose as EvidencePurpose,
    evaluatedAtMs,
  }
}
