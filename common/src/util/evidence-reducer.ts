import {
  CLAIM_POLICY_VERSION,
  type ClaimDecisionInput,
  type AuthorityVerifier,
  type EvidenceGraph,
  type EvidenceGraphIssue,
  type EvidenceId,
  type EvidenceKind,
  type EvidencePurpose,
  type EvidenceRecord,
  type EvidenceRecordOf,
  type ExecutionStatus,
} from '@codebuff/common/types/evidence-graph'
import { readEvidenceTrail } from '@codebuff/common/util/evidence-trace'
import {
  canonicalEvidenceJson,
  evaluateEvidenceAuthority,
  evidenceId,
  makeEvidenceGraph,
  makeEvidenceRecord,
  parseEvidenceGraph,
  sameTextSet,
} from '@codebuff/common/util/evidence-graph'

export type DecisionReason = Readonly<{ code: string; detail: string }>
export type EvidenceDecision = Readonly<{
  policyVersion: typeof CLAIM_POLICY_VERSION
  node: EvidenceRecordOf<'decision'>
  graph: EvidenceGraph
}>
export type DeclinedDecision = Readonly<{
  policyVersion: typeof CLAIM_POLICY_VERSION
  node: undefined
  eligibility: 'ineligible'
  propertyVerdict: 'inconclusive'
  reasons: readonly DecisionReason[]
  issues?: readonly EvidenceGraphIssue[]
}>
export type { ClaimDecisionInput } from '@codebuff/common/types/evidence-graph'

const runtimeKinds = new Set<EvidenceKind>([
  'runtime',
  'example',
  'property-generation',
  'fuzzing',
])
const proofKinds = new Set<EvidenceKind>(['kernel-proof', 'discharged-vcs'])
const statusPriority: readonly ExecutionStatus[] = [
  'completed',
  'completed-with-findings',
  'failed',
  'partial',
  'cancelled',
  'unavailable',
  'skipped',
]
function recordOf<K extends EvidenceRecord['kind']>(
  graph: EvidenceGraph,
  kind: K,
  id: string,
) {
  const record = graph.records.find((entry) => entry.id === id)
  return record?.kind === kind ? (record as EvidenceRecordOf<K>) : undefined
}
function getWitnesses(graph: EvidenceGraph, claimId: string) {
  return graph.records.filter(
    (entry): entry is EvidenceRecordOf<'witness'> =>
      entry.kind === 'witness' && entry.data.claimId === claimId,
  )
}
function worstStatus(
  witnesses: readonly EvidenceRecordOf<'witness'>[],
): ExecutionStatus {
  let result: ExecutionStatus = witnesses[0]?.data.execution.status ?? 'skipped'
  for (const witness of witnesses) {
    result =
      statusPriority.indexOf(witness.data.execution.status) >
      statusPriority.indexOf(result)
        ? witness.data.execution.status
        : result
  }
  return result
}
/** The only eligibility reducer. It never performs I/O or grants execution/apply authority. */
export function reduceEvidenceDecision(
  input: ClaimDecisionInput,
): EvidenceDecision | DeclinedDecision {
  return evaluateDecision(input, 0)
}

function evaluateDecision(
  input: ClaimDecisionInput,
  depth: number,
): EvidenceDecision | DeclinedDecision {
  const parsed = parseEvidenceGraph(input.graph)
  if (!parsed.ok) {
    return Object.freeze({
      policyVersion: CLAIM_POLICY_VERSION,
      node: undefined,
      eligibility: 'ineligible' as const,
      propertyVerdict: 'inconclusive' as const,
      reasons: Object.freeze(
        parsed.issues.map((issue) => ({
          code: issue.code,
          detail: issue.detail,
        })),
      ),
      issues: parsed.issues,
    })
  }
  const graph = parsed.graph
  const claim = recordOf(graph, 'claim', input.claimId)
  if (!claim) {
    return Object.freeze({
      policyVersion: CLAIM_POLICY_VERSION,
      node: undefined,
      eligibility: 'ineligible' as const,
      propertyVerdict: 'inconclusive' as const,
      reasons: Object.freeze([
        {
          code: 'unknown-claim',
          detail: 'The claim does not belong to this graph.',
        },
      ]),
    })
  }
  const property = recordOf(graph, 'property', claim.data.propertyId)!
  const witnesses = getWitnesses(graph, claim.id)
  const reasons = new Set<string>()
  const trustedSupporting = new Set<string>()
  const trustedContradicting = new Set<string>()
  const kind = claim.data.requiredKind
  const inspection = input.purpose === 'inspect'
  const observationOnly =
    kind === 'observation' || kind === 'preview' || kind === 'reconstruction'
  const isRequired = !inspection
  const add = (reason: string) => reasons.add(reason)

  if (!claim.data.purposes.includes(input.purpose)) add('wrong-purpose')
  if (isRequired && input.currentBasisIds && !input.currentBasisIds.includes(property.data.basisId)) add('stale-basis')
  if (isRequired && !claim.data.required) add('optional-evidence')
  if (isRequired && observationOnly) add('inspection-only-kind')
  if (
    isRequired &&
    (!property.data.scope.selectors.length ||
      !claim.data.expectedCoverage.required.length)
  )
    add('empty-scope')
  if (claim.data.revocation) add('revoked')
  if (witnesses.length === 0) add('missing-witness')
  if (!Number.isSafeInteger(input.evaluatedAtMs) || input.evaluatedAtMs < 0)
    add('invalid-evaluation-time')
  if (isRequired && !claim.data.receiptId) add('missing-authority')
  if (isRequired && property.data.quantifier === 'narrative')
    add('quantifier-mismatch')
  if (
    runtimeKinds.has(kind) &&
    witnesses.some(
      (witness) => witness.data.execution.replay.seed === undefined,
    )
  ) {
    if (kind === 'fuzzing' || kind === 'property-generation')
      add('missing-seed')
  }
  if (proofKinds.has(kind) && property.data.quantifier !== 'forall-in-scope')
    add('wrong-proof-quantifier')
  if (kind === 'bounded-search' && property.data.quantifier !== 'bounded')
    add('wrong-search-quantifier')
  if (kind === 'measurement' && property.data.quantifier !== 'estimate')
    add('wrong-measurement-quantifier')
  if (observationOnly && property.data.quantifier !== 'narrative')
    add('wrong-observation-quantifier')

  for (const obligation of claim.data.obligations) {
    if (!obligation.dischargedBy) {
      add('unresolved-obligation')
      continue
    }
    const discharge = recordOf(graph, 'claim', obligation.dischargedBy)
    const dischargeProperty =
      discharge && recordOf(graph, 'property', discharge.data.propertyId)
    const validDischarge =
      discharge &&
      discharge.id !== claim.id &&
      discharge.data.required &&
      proofKinds.has(discharge.data.requiredKind) &&
      discharge.data.purposes.includes('verify') &&
      discharge.data.expectedVerdict === 'pass' &&
      dischargeProperty &&
      dischargeProperty.data.basisId === property.data.basisId &&
      dischargeProperty.data.subjectId === property.data.subjectId &&
      dischargeProperty.data.scope.root === property.data.scope.root &&
      dischargeProperty.data.scope.unit === 'proof-obligation' &&
      (dischargeProperty.data.predicate === obligation.id ||
        dischargeProperty.data.scope.selectors.includes(obligation.id)) &&
      discharge.data.receiptId &&
      input.authority &&
      evaluateEvidenceAuthority(
        graph,
        discharge.data.receiptId,
        input.authority,
        input.evaluatedAtMs,
        'verify',
        { claimId: discharge.id, issuer: discharge.data.issuer },
      ) &&
      depth < 16 &&
      evaluateDecision({ ...input, graph, claimId: discharge.id, purpose: 'verify' }, depth + 1).node?.data.eligibility === 'admissible' &&
      getWitnesses(graph, discharge.id).some(
        (witness) =>
          witness.data.formal?.dischargedObligations.includes(obligation.id) &&
          witness.data.execution.origin === 'native-host' &&
          witness.data.coverage.complete &&
          (witness.data.execution.status === 'completed' ||
            witness.data.execution.status === 'completed-with-findings') &&
          witness.data.verdict === 'pass' &&
          witness.data.receiptId === discharge.data.receiptId,
      )
    if (!validDischarge) {
      add('unresolved-obligation')
    }
  }

  // For generative checks a supplied seed is mandatory, not optional organic prose.
  if (
    (kind === 'fuzzing' || kind === 'property-generation') &&
    witnesses.some(
      (witness) => witness.data.execution.replay.seed === undefined,
    )
  ) {
    add('missing-seed')
  }

  for (const witness of witnesses) {
    let accepted = true
    const reject = (reason: string) => {
      accepted = false
      add(reason)
    }
    if (witness.data.evidenceKind !== kind) reject('wrong-kind')
    if (
      witness.data.verdict !== claim.data.expectedVerdict &&
      witness.data.verdict !== 'unknown'
    ) {
      // Keep the contradictory result visible instead of hiding it under a runtime exit code.
      if (inspection && accepted) {
        trustedContradicting.add(witness.id)
        continue
      }
      if (accepted) {
        trustedContradicting.add(witness.id)
        accepted = false
      }
    }
    const rawStatus = witness.data.execution.status
    if (isRequired && witness.data.execution.origin !== 'native-host')
      reject('foreign-observation')
    if (
      isRequired &&
      rawStatus !== 'completed' &&
      rawStatus !== 'completed-with-findings'
    )
      reject('incomplete-execution')
    if (
      isRequired &&
      witness.data.evidenceKind === 'observation' &&
      witness.data.observation?.perspective === 'reconstructed'
    ) {
      reject('reconstruction-not-verification')
    }
    if (
      isRequired &&
      (witness.data.coverage.interrupted ||
        witness.data.coverage.outputTruncated)
    ) {
      reject('incomplete-decoder')
    }
    if (isRequired && !witness.data.receiptId) {
      reject('missing-authority')
    } else if (witness.data.receiptId) {
      if (
        !input.authority ||
        !evaluateEvidenceAuthority(
          graph,
          witness.data.receiptId,
          input.authority,
          input.evaluatedAtMs,
          claim.data.revocation ? 'invalidate' : input.purpose,
          { claimId: claim.id, issuer: claim.data.issuer },
        )
      ) {
        reject('invalid-authority')
      }
    }
    const attemptIds = witness.data.attemptIds
    if (isRequired && !attemptIds.length) reject('missing-attempt')
    if (isRequired && witness.data.artifactIds.length === 0)
      reject('missing-artifact')
    for (const id of attemptIds) {
      const attempt = recordOf(graph, 'attempt', id)
      if (attempt && attempt.data.status !== 'completed')
        reject('unsuccessful-attempt')
    }
    if (property.data.scope.unit !== witness.data.coverage.unit)
      reject('foreign-scope')
    if (
      !sameTextSet(
        witness.data.coverage.required,
        claim.data.expectedCoverage.required,
      )
    ) {
      reject('incomplete-scope')
    }
    const allowedExclusions = new Set(
      claim.data.expectedCoverage.excluded.map((entry) => entry.id),
    )
    if (
      witness.data.coverage.excluded.some(
        (entry) => !allowedExclusions.has(entry.id),
      )
    ) {
      reject('unexpected-exclusion')
    }
    if (isRequired && !witness.data.coverage.complete)
      reject('incomplete-coverage')
    if (proofKinds.has(kind) && !witness.data.formal)
      reject('missing-proof-detail')
    if (kind === 'bounded-search' && !witness.data.search)
      reject('missing-search-detail')
    if (kind === 'compatibility' && !witness.data.compatibility)
      reject('missing-compatibility-detail')
    if (kind === 'measurement' && !witness.data.measurement)
      reject('missing-measurement-detail')
    if (observationOnly && !witness.data.observation)
      reject('missing-observation-detail')
    if (proofKinds.has(kind) && witness.data.formal) {
      if (witness.data.formal.requiredObligations.length === 0)
        reject('empty-proof-obligation')
      if (
        witness.data.formal.requiredObligations.some(
          (id) => !witness.data.formal!.dischargedObligations.includes(id),
        )
      ) {
        reject('unresolved-obligation')
      }
    }
    if (runtimeKinds.has(kind) && witness.data.runtime) {
      const cases = witness.data.runtime.cases
      if (cases.executed.length === 0) reject('zero-cases')
      if (
        witness.data.verdict === 'pass' &&
        claim.data.expectedVerdict === 'pass' &&
        cases.failing.length > 0
      ) {
        reject('failure-observed')
      }
      if (kind === 'fuzzing' || kind === 'property-generation') {
        if (witness.data.execution.replay.seed === undefined)
          reject('missing-seed')
      }
      for (const attemptId of witness.data.attemptIds) {
        const attempt = recordOf(graph, 'attempt', attemptId)
        if (
          attempt &&
          witness.data.execution.replay.recipeDigest !==
            attempt.data.invocationDigest
        ) {
          reject('replay-mismatch')
        }
      }
    }
    if (
      claim.data.expectedVerdict === 'fail' &&
      witness.data.verdict === 'fail' &&
      witness.data.artifactIds.length > 0 &&
      !witness.data.artifactIds.some((id) => {
        const artifact = recordOf(graph, 'artifact', id)
        return (
          artifact &&
          (artifact.data.role === 'diagnostic' ||
            artifact.data.role === 'counterexample')
        )
      })
    ) {
      reject('missing-counterexample')
    }
    if (witness.data.search) {
      if ((witness.data.verdict === 'pass' && witness.data.search.hasWitness) ||
        (witness.data.verdict === 'fail' && !witness.data.search.hasWitness)) {
        reject('search-verdict-mismatch')
      }
      if (
        witness.data.search.traversal === 'sampled' ||
        witness.data.search.traversal === 'partial'
      )
        reject('partial-search')
      if (
        witness.data.search.exploredStates !== witness.data.search.bounds.states
      )
        reject('incomplete-search')
      if (
        witness.data.search.hasWitness &&
        !witness.data.search.counterexampleArtifactId
      )
        reject('missing-counterexample')
      if (witness.data.search.hasWitness) {
        const example =
          witness.data.search.counterexampleArtifactId &&
          recordOf(
            graph,
            'artifact',
            witness.data.search.counterexampleArtifactId,
          )
        if (example && example.data.role !== 'counterexample')
          reject('invalid-counterexample')
      }
    }
    if (witness.data.compatibility) {
      if (witness.data.compatibility.corpus.length === 0)
        reject('empty-comparison-corpus')
      if (
        !witness.data.attemptIds.some((attemptId) =>
          graph.links.some(
            (link) =>
              link.relation === 'actually-consumed' &&
              link.from === attemptId &&
              link.to === witness.data.compatibility!.artifactId,
          ),
        )
      )
        reject('unconsumed-artifact')
    }
    if (witness.data.measurement) {
      const comparison = recordOf(
        graph,
        'comparison',
        witness.data.measurement.comparisonId,
      )
      if (
        !comparison ||
        !comparison.data.scopeCompatible ||
        !comparison.data.outputEquivalent ||
        !witness.data.measurement.outputEquivalent
      ) {
        reject('output-equivalence-unproven')
      }
    }
    if (accepted) {
      if (witness.data.verdict === claim.data.expectedVerdict)
        trustedSupporting.add(witness.id)
      else {
        trustedContradicting.add(witness.id)
      }
    }
  }

  if (isRequired && !trustedSupporting.size) add('no-authoritative-support')
  let resolvedContradiction = false
  if (trustedContradicting.size) {
    const comparison =
      claim.data.resolutionComparisonId &&
      recordOf(graph, 'comparison', claim.data.resolutionComparisonId)
    resolvedContradiction = Boolean(
      comparison &&
      comparison.data.claimId === claim.id &&
      comparison.data.scopeCompatible &&
      comparison.data.outcome === 'selected' &&
      graph.links.some(
        (link) =>
          link.relation === 'selected-over' &&
          link.from === claim.id &&
          link.to === comparison.id,
      ),
    )
    if (!resolvedContradiction) add('unresolved-contradiction')
  }
  if (input.purpose === 'compare') {
    const comparison =
      claim.data.resolutionComparisonId &&
      recordOf(graph, 'comparison', claim.data.resolutionComparisonId)
    if (!comparison) {
      add('empty-comparison-set')
    } else {
      if (!comparison.data.scopeCompatible) add('incompatible-comparison')
      if (comparison.data.outcome !== 'selected') add('unresolved-comparison')
      if (
        !graph.links.some(
          (link) =>
            link.relation === 'selected-over' &&
            link.from === claim.id &&
            link.to === comparison.id,
        )
      ) {
        add('missing-selection')
      }
      if (
        comparison.data.scopeCompatible &&
        comparison.data.outcome === 'selected'
      ) {
        const peer =
          depth < 2
            ? evaluateDecision(
                {
                  ...input,
                  claimId: comparison.data.otherClaimId,
                  purpose: 'verify',
                },
                depth + 1,
              )
            : undefined
        if (peer?.node?.data.eligibility !== 'admissible')
          add('unverified-comparison-peer')
      }
    }
  }

  if (resolvedContradiction && claim.data.resolutionComparisonId) {
    const comparison = recordOf(
      graph,
      'comparison',
      claim.data.resolutionComparisonId,
    )!
    const peer =
      depth < 2
        ? evaluateDecision(
            {
              ...input,
              claimId: comparison.data.otherClaimId,
              purpose: 'verify',
            },
            depth + 1,
          )
        : undefined
    if (peer?.node?.data.eligibility !== 'admissible') {
      resolvedContradiction = false
      add('unverified-comparison-peer')
    }
  }

  // Claims with inspected observations are reportable only as observations.
  const observationAdmitted = inspection && trustedSupporting.size > 0
  const requiredAdmitted =
    isRequired &&
    trustedSupporting.size > 0 &&
    (!trustedContradicting.size || resolvedContradiction)
  const eligibility = reasons.size
    ? 'ineligible'
    : observationAdmitted
      ? 'observed'
      : requiredAdmitted
        ? 'admissible'
        : 'inconclusive'
  const actualPropertyVerdict = inspection
    ? 'inconclusive'
    : trustedSupporting.size && !trustedContradicting.size
      ? witnesses.find((witness) => trustedSupporting.has(witness.id))!.data
          .verdict
      : 'inconclusive'
  const scopedWitnesses = witnesses.filter(
    (witness) =>
      trustedSupporting.has(witness.id) || trustedContradicting.has(witness.id),
  )
  const receiptIds = [
    ...new Set<EvidenceId<'live-receipt'>>([
      ...[claim.data.receiptId, claim.data.revocation?.receiptId].filter(
        (id): id is EvidenceId<'live-receipt'> => id !== undefined,
      ),
      ...scopedWitnesses.flatMap((witness) =>
        witness.data.receiptId ? [witness.data.receiptId] : [],
      ),
    ]),
  ].sort()
  const trail = [...readEvidenceTrail(graph, claim.id)!.recordIds]
  const body = {
    claimId: claim.id,
    purpose: input.purpose,
    eligibility:
      eligibility as EvidenceRecordOf<'decision'>['data']['eligibility'],
    propertyVerdict:
      actualPropertyVerdict as EvidenceRecordOf<'decision'>['data']['propertyVerdict'],
    executionStatus: worstStatus(scopedWitnesses),
    evidenceKind: kind,
    policyVersion: CLAIM_POLICY_VERSION,
    evaluatedAtMs: input.evaluatedAtMs,
    reasons: [...reasons].sort(),
    witnessIds: scopedWitnesses.map((witness) => witness.id).sort(),
    receiptIds,
    evidenceTrail: trail,
  }
  const decision = makeEvidenceRecord({
    kind: 'decision',
    data: body,
    causalParents: [
      ...new Set([
        claim.id,
        ...scopedWitnesses.map((witness) => witness.id),
        ...receiptIds,
      ]),
    ],
  })
  const replay = graph.records.find(
    (record): record is EvidenceRecordOf<'decision'> =>
      record.kind === 'decision' &&
      record.id === decision.id &&
      canonicalEvidenceJson(record.data) ===
        canonicalEvidenceJson(decision.data),
  )
  if (replay)
    return Object.freeze({
      policyVersion: CLAIM_POLICY_VERSION,
      node: replay,
      graph,
    })
  const appended = makeEvidenceGraph({
    records: [...graph.records, decision],
    links: graph.links,
  })
  if (!appended.ok)
    throw new Error('Internal decision record failed graph validation.')
  return Object.freeze({
    policyVersion: CLAIM_POLICY_VERSION,
    node: appended.graph.records.at(-1) as EvidenceRecordOf<'decision'>,
    graph: appended.graph,
  })
}

export function serializeEvidenceDecision(
  decision: EvidenceDecision | DeclinedDecision,
): string {
  return JSON.stringify({
    schemaVersion: 1,
    policyVersion: decision.policyVersion,
    kind: 'evidence-decision',
    node: decision.node,
  })
}
