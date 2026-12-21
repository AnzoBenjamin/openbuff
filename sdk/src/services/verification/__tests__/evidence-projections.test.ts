import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createVerificationAdapterRegistry } from '../adapter-registry'
import { createEvidenceAuthority } from '../evidence-authority'
import { createEvidenceDecisionService } from '../evidence-decision'
import { createToolchainVerificationService } from '../verification-service'
import { evidenceReceiptSignatureMaterial } from '@codebuff/common/util/evidence-graph'
import { createEvidenceDecisionFixture } from './fixtures/evidence-graph'

const currentBases = (state: ReturnType<typeof createEvidenceDecisionFixture>) =>
  state.graph.records.filter((record) => record.kind === 'basis').map((record) => record.id)

const request = (state: ReturnType<typeof createEvidenceDecisionFixture>) => ({
  graph: state.graph,
  claimId: state.claimId,
  purpose: 'verify' as const,
  evaluatedAtMs: 100,
})

describe('TV-21 SDK decision service and projections', () => {
  test('issues/json serializes the same canonical decision and a complete causal trail', () => {
    const state = createEvidenceDecisionFixture('measurement')
    const service = createEvidenceDecisionService({
      authority: state.authority!.verify,
      clock: () => 100,
      observeCurrentBasisIds: () => currentBases(state),
    })
    const projection = service.project({
      ...request(state),
      purpose: 'compare',
    })
    const second = service.project({ ...request(state), purpose: 'compare' })
    expect(projection.decision).toEqual(second.decision)
    expect(projection.eligibility).toBe('admissible')
    const trail = projection.trail
    if (!trail)
      throw new Error('An admissible decision requires linked evidence')
    expect(trail.recordIds).toContain(state.claimId)
    const present = new Set(trail.recordIds)
    for (const kind of [
      'subject',
      'basis',
      'plan',
      'node',
      'attempt',
      'artifact',
      'property',
      'claim',
      'witness',
      'comparison',
      'live-receipt',
    ]) {
      expect(trail.records.some((record) => record.kind === kind)).toBe(true)
    }
    for (const link of trail.links) {
      expect(present.has(link.from)).toBe(true)
      expect(present.has(link.to)).toBe(true)
    }
    const parsed = JSON.parse(
      service.json({ ...request(state), purpose: 'compare' }),
    )
    expect(parsed.decision).toEqual(projection.decision)
    expect(
      parsed.trail.records.map((record: { id: string }) => record.id),
    ).toEqual(trail.recordIds)
  })

  test('an empty or unsupported comparison peer cannot be promoted', () => {
    const state = createEvidenceDecisionFixture('measurement', {
      peerCancelled: true,
    })
    const result = createEvidenceDecisionService({
      authority: state.authority!.verify,
      clock: () => 100,
      observeCurrentBasisIds: () => currentBases(state),
    }).evaluate({
      graph: state.graph,
      claimId: state.claimId,
      purpose: 'compare',
      evaluatedAtMs: 100,
    })
    expect(result.node?.data.eligibility).toBe('ineligible')
    expect(result.node?.data.reasons).toContain('unverified-comparison-peer')
  })

  test('the existing toolchain service delegates decisions to the host authority', () => {
    const root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'tv21-verification-service-'),
    )
    try {
      const state = createEvidenceDecisionFixture('runtime')
      const service = createToolchainVerificationService({
        registry: createVerificationAdapterRegistry(),
        evidenceDir: root,
        scratchRoot: root,
        supportedProfiles: [],
        inventory: [],
        evidenceAuthority: state.authority!.verify,
        evidenceClock: () => 100,
        observeCurrentEvidenceBases: () => currentBases(state),
      })
      const rendered = service.projectClaims(request(state))
      expect(rendered.eligibility).toBe('admissible')
      expect(rendered.decision?.data.executionStatus).toBe('completed')
      const withoutAuthority = createToolchainVerificationService({
        registry: createVerificationAdapterRegistry(),
        evidenceDir: root,
        scratchRoot: root,
        supportedProfiles: [],
        inventory: [],
      }).evaluateClaims(request(state))
      expect(withoutAuthority.node?.data.eligibility).toBe('ineligible')
      expect(withoutAuthority.node?.data.reasons).toContain('invalid-authority')
    } finally {
      fs.rmSync(root, { force: true, recursive: true })
    }
  })

  test('does not treat an imported time or basis as current', () => {
    const state = createEvidenceDecisionFixture('runtime')
    let now = 100
    const service = createEvidenceDecisionService({
      authority: state.authority!.verify,
      clock: () => now,
      observeCurrentBasisIds: () => currentBases(state),
    })
    expect(service.project(request(state)).eligibility).toBe('admissible')
    now = 1_000_000
    expect(service.project(request(state)).reasons).toContain('invalid-authority')
    const fromGraph = createEvidenceDecisionService({ authority: state.authority!.verify, clock: () => 100 })
    expect(fromGraph.project({ ...request(state), currentBasisIds: currentBases(state) }).reasons).toContain('stale-basis')
  })

  test('issue and verify are bound and never recover a wrong or expired receipt', () => {
    const state = createEvidenceDecisionFixture('runtime')
    const receipt = state.graph.records.find(
      (record) => record.kind === 'live-receipt',
    )!
    expect(
      state.authority!.verify(
        receipt.data,
        evidenceReceiptSignatureMaterial(receipt.data),
      ),
    ).toBe(true)
    const foreign = createEvidenceAuthority({
      issuer: 'guest',
      secret: new Uint8Array(32).fill(2),
    })
    expect(
      foreign.verify(
        receipt.data,
        evidenceReceiptSignatureMaterial(receipt.data),
      ),
    ).toBe(false)
  })
})
