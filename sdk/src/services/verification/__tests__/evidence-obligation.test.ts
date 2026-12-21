import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import type { EvidenceId } from '@codebuff/common/types/evidence-graph'
import {
  makeEvidenceGraph,
  makeEvidenceRecord,
} from '@codebuff/common/util/evidence-graph'
import { createEvidenceAuthority } from '../evidence-authority'
import { createEvidenceDecisionService } from '../evidence-decision'
import {
  assemblePrimitiveFixture,
  createEvidenceFixture,
} from './fixtures/evidence-graph'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

function fixture(withDischargerReceipt: boolean) {
  const subjectFixture = createEvidenceFixture('runtime', {
    namespace: 'primary',
  })
  const source = assemblePrimitiveFixture(subjectFixture, { sign: false })
  const auxiliary = createEvidenceFixture('discharged-vcs', {
    namespace: 'auxiliary',
  })
  const obligation = 'prove-core'
  const parent = subjectFixture
  if (!auxiliary.witnessData.formal) throw new Error('Expected a proof witness')
  const property = makeEvidenceRecord({
    kind: 'property',
    data: {
      ...parent.property.data,
      predicate: obligation,
      scope: {
        root: parent.property.data.scope.root,
        unit: 'proof-obligation',
        selectors: [obligation],
      },
    },
    parents: [parent.subject.id, parent.basis.id],
  })
  const discharge = makeEvidenceRecord({
    kind: 'claim',
    data: {
      propertyId: property.id,
      required: true,
      expectedVerdict: 'pass',
      expectedCoverage: {
        unit: 'proof-obligation',
        required: [obligation],
        excluded: [],
      },
      requiredKind: 'discharged-vcs',
      issuer: 'host',
      purposes: ['verify'],
      obligations: [],
    },
    parents: [property.id],
  })
  const claim = makeEvidenceRecord({
    kind: 'claim',
    data: {
      ...parent.claim.data,
      obligations: [{ id: obligation, dischargedBy: discharge.id }],
    },
    parents: [parent.property.id, discharge.id],
  })
  const artifact = makeEvidenceRecord({
    kind: 'artifact',
    data: {
      role: 'proof',
      byteLength: 9,
      sha256: hash('bounded-proof'),
      producerAttemptId: parent.attempt.id,
      imported: false,
    },
    parents: [parent.attempt.id],
  })
  const dischargeWitness = makeEvidenceRecord({
    kind: 'witness',
    data: {
      ...auxiliary.witnessData,
      claimId: discharge.id,
      execution: {
        ...auxiliary.witnessData.execution,
        expectedBasisId: parent.basis.id,
        observedBasisId: parent.basis.id,
        environmentDigest: parent.basis.data.environmentDigest,
      },
      coverage: {
        ...auxiliary.witnessData.coverage,
        unit: 'proof-obligation',
        required: [obligation],
        observed: [obligation],
        complete: true,
        excluded: [],
      },
      attemptIds: [parent.attempt.id],
      artifactIds: [artifact.id],
    },
    parents: [discharge.id, parent.attempt.id, artifact.id],
  })
  const witness = makeEvidenceRecord({
    kind: 'witness',
    data: { ...parent.witnessData, claimId: claim.id },
    parents: [claim.id, parent.attempt.id, parent.artifact.id],
  })
  const kept = source.graph.records.filter(
    (record) => record.kind !== 'claim' && record.kind !== 'witness',
  )
  const keptIds = new Set<EvidenceId>(kept.map((record) => record.id))
  const links = source.graph.links.filter(
    (link) => keptIds.has(link.from) && keptIds.has(link.to),
  )
  links.push(
    { relation: 'generated-from', from: parent.attempt.id, to: artifact.id },
    { relation: 'evaluated-on', from: discharge.id, to: dischargeWitness.id },
    { relation: 'supports', from: dischargeWitness.id, to: discharge.id },
    { relation: 'evaluated-on', from: claim.id, to: witness.id },
    { relation: 'supports', from: witness.id, to: claim.id },
  )
  const unsigned = makeEvidenceGraph({
    records: [
      ...kept,
      property,
      discharge,
      artifact,
      dischargeWitness,
      claim,
      witness,
    ],
    links,
  })
  if (!unsigned.ok) throw new Error(JSON.stringify(unsigned.issues))
  const authority = createEvidenceAuthority({ issuer: 'host', secret: new Uint8Array(32).fill(9) })
  const withDischarge = withDischargerReceipt
    ? authority.issue({
        graph: unsigned.graph,
        claimId: discharge.id,
        purpose: 'verify',
        issuedAtMs: 50,
        expiresAtMs: 350,
      })
    : unsigned.graph
  const graph = authority.issue({
    graph: withDischarge,
    claimId: claim.id,
    purpose: 'verify',
    issuedAtMs: 50,
    expiresAtMs: 350,
  })
  return { graph, claimId: claim.id, authority }
}

describe('TV-21 obligation discharges', () => {
  test('allows a signed proof obligation discharge and links its source', () => {
    const state = fixture(true)
    const projection = createEvidenceDecisionService({
      authority: state.authority.verify,
      clock: () => 100,
      observeCurrentBasisIds: () => state.graph.records.filter((record) => record.kind === 'basis').map((record) => record.id),
    }).project({
      graph: state.graph,
      claimId: state.claimId,
      purpose: 'verify',
      evaluatedAtMs: 100,
    })
    expect(projection.eligibility).toBe('admissible')
    if (!projection.trail) throw new Error('Expected a complete evidence trail')
    const trail = projection.trail
    expect(trail.records.filter((record) => record.kind === 'claim')).toHaveLength(2)
  })

  test('does not count a matching but unsigned proof discharge', () => {
    const state = fixture(false)
    const projection = createEvidenceDecisionService({
      authority: state.authority.verify,
    }).project({
      graph: state.graph,
      claimId: state.claimId,
      purpose: 'verify',
      evaluatedAtMs: 100,
    })
    expect(projection.eligibility).toBe('ineligible')
    expect(projection.reasons).toContain('unresolved-obligation')
  })
})
