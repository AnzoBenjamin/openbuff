import type { ClaimDecisionInput } from '@codebuff/common/types/evidence-graph'
import { createEvidenceDecisionService } from '@openbuff/sdk'

/**
 * Base2's read-only view of a canonical claim decision. It does not replace
 * existing validation receipts, approval epochs, child ownership or the gate.
 * An admissible claim is context for the host, not permission to apply a patch.
 */
export function projectBase2EvidenceDecision(input: ClaimDecisionInput, clock?: () => number) {
  const { authority, currentBasisIds, ...request } = input
  const projection = createEvidenceDecisionService({
    authority,
    clock,
    observeCurrentBasisIds: () => currentBasisIds ?? [],
  }).project(request)
  return Object.freeze({
    kind: 'base2-evidence-decision' as const,
    phase:
      projection.decision?.data.purpose === 'inspect' ||
      projection.eligibility === 'observed'
        ? ('inspection' as const)
        : projection.eligibility === 'admissible'
          ? ('admissible' as const)
          : ('blocked' as const),
    policyVersion: projection.policyVersion,
    eligibility: projection.eligibility,
    executionStatus: projection.executionStatus,
    propertyVerdict: projection.propertyVerdict,
    evidenceKind: projection.evidenceKind,
    decision: projection.decision,
    reasons: projection.reasons,
    trail: projection.trail,
  })
}
