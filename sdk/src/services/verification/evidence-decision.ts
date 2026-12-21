import type {
  AuthorityVerifier,
  ClaimDecisionInput,
  EvidenceGraph,
  EvidenceId,
  EvidenceKind,
  EvidenceRecordOf,
  ExecutionStatus,
} from '@codebuff/common/types/evidence-graph'
import { CLAIM_POLICY_VERSION } from '@codebuff/common/types/evidence-graph'
import {
  reduceEvidenceDecision,
  type DeclinedDecision,
  type EvidenceDecision,
} from '@codebuff/common/util/evidence-reducer'
import {
  readEvidenceTrail,
  type EvidenceTrail,
} from '@codebuff/common/util/evidence-trace'

export type EvidenceProjection = Readonly<
  {
    kind: 'evidence-decision'
    schemaVersion: 1
    policyVersion: typeof CLAIM_POLICY_VERSION
    claimId?: EvidenceId<'claim'>
    eligibility: EvidenceRecordOf<'decision'>['data']['eligibility']
    executionStatus?: ExecutionStatus
    propertyVerdict: EvidenceRecordOf<'decision'>['data']['propertyVerdict']
    evidenceKind?: EvidenceKind
    reasons: readonly string[]
  } & (
    | Readonly<{
        decision: undefined
        trail?: undefined
      }>
    | Readonly<{
        decision: EvidenceRecordOf<'decision'>
        graph: EvidenceGraph
        trail: EvidenceTrail
      }>
  )
>

export type EvidenceDecisionRequest = Omit<ClaimDecisionInput, 'authority'>
export type EvidenceDecisionService = Readonly<{
  evaluate(input: EvidenceDecisionRequest): EvidenceDecision | DeclinedDecision
  project(input: EvidenceDecisionRequest): EvidenceProjection
  json(input: EvidenceDecisionRequest): string
}>

/** Shared typed DTO for SDK, JSON, Base2 and TUI projections of one canonical decision. */
export function projectEvidenceDecision(
  decision: EvidenceDecision | DeclinedDecision,
): EvidenceProjection {
  const node = decision.node
  if (!node) {
    return Object.freeze({
      kind: 'evidence-decision' as const,
      schemaVersion: 1 as const,
      policyVersion: decision.policyVersion,
      decision: undefined,
      eligibility: 'ineligible' as const,
      propertyVerdict: 'inconclusive' as const,
      reasons: Object.freeze(decision.reasons.map((entry) => entry.code)),
    })
  }
  return Object.freeze({
    kind: 'evidence-decision' as const,
    schemaVersion: 1 as const,
    policyVersion: decision.policyVersion,
    decision: node,
    graph: decision.graph,
    claimId: node.data.claimId,
    eligibility: node.data.eligibility,
    executionStatus: node.data.executionStatus,
    propertyVerdict: node.data.propertyVerdict,
    evidenceKind: node.data.evidenceKind,
    reasons: node.data.reasons,
    trail: readEvidenceTrail(decision.graph, node.data.claimId)!,
  })
}

export function createEvidenceDecisionService(
  options: Readonly<{
    /** A host-provided verifier. No default verifier or ambient provider key is accepted. */
    authority?: AuthorityVerifier
    clock?: () => number
    observeCurrentBasisIds?: () => readonly EvidenceId<'basis'>[]
  }>,
): EvidenceDecisionService {
  const evaluate = (input: EvidenceDecisionRequest) =>
    reduceEvidenceDecision({
      ...input,
      // Neither a recorded timestamp nor an ID listed in the imported graph
      // is a live observation. Only services composed by the host can supply them.
      evaluatedAtMs: (options.clock ?? Date.now)(),
      currentBasisIds: options.observeCurrentBasisIds?.() ?? [],
      authority: options.authority,
    })
  const project = (input: EvidenceDecisionRequest) =>
    projectEvidenceDecision(evaluate(input))
  const json = (input: EvidenceDecisionRequest) => {
    const projection = project(input)
    return JSON.stringify({
      kind: projection.kind,
      schemaVersion: projection.schemaVersion,
      policyVersion: projection.policyVersion,
      decision: projection.decision,
      graph: 'graph' in projection ? projection.graph : undefined,
      trail: projection.trail,
      reasons: projection.reasons,
    })
  }
  return Object.freeze({ evaluate, project, json })
}
