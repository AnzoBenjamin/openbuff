import { expect, test } from 'bun:test'
import React from 'react'
import { createEvidenceDecisionService } from '@openbuff/sdk'
import { projectBase2EvidenceDecision } from '../../../../../agents/base2/evidence-projection'
import { createEvidenceDecisionFixture } from '../../../../../sdk/src/services/verification/__tests__/fixtures/evidence-graph'
import { initializeThemeStore } from '../../../hooks/use-theme'
import { StructuredResult } from '../structured-result'

initializeThemeStore()

const bases = (state: ReturnType<typeof createEvidenceDecisionFixture>) =>
  state.graph.records.filter((record) => record.kind === 'basis').map((record) => record.id)

function projection() {
  const state = createEvidenceDecisionFixture('runtime')
  return {
    output: createEvidenceDecisionService({
      authority: state.authority!.verify,
      clock: () => 100,
      observeCurrentBasisIds: () => bases(state),
    }).project({
      graph: state.graph,
      claimId: state.claimId,
      purpose: 'verify',
      evaluatedAtMs: 100,
      currentBasisIds: bases(state),
    }),
    basisIds: bases(state),
  }
}

test('Base2 preserves the common eligibility and causal evidence records', () => {
  const state = createEvidenceDecisionFixture('runtime')
  const result = projectBase2EvidenceDecision({
    graph: state.graph,
    claimId: state.claimId,
    purpose: 'verify',
    evaluatedAtMs: 100,
    currentBasisIds: bases(state),
    authority: state.authority!.verify,
  }, () => 100)
  expect(result.phase).toBe('admissible')
  expect(result.eligibility).toBe('admissible')
  expect(result.executionStatus).toBe('completed')
  expect(result.propertyVerdict).toBe('pass')
  if (!result.trail) throw new Error('Expected a causal evidence trail')
  expect(result.trail.records.some((record) => record.kind === 'basis')).toBe(
    true,
  )
})

test.skipIf(Boolean(process.env.CODEBUFF_GITHUB_ACTIONS))('the actual CLI TUI renders the same verified decision on host-provided authority', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const { output, basisIds } = projection()
  const context = await testRender(
    <StructuredResult
      value={output}
      evidenceHost={{ clock: () => 100, observeCurrentBasisIds: () => basisIds }}
      authority={
        (
          await import('../../../../../sdk/src/services/verification/evidence-authority')
        ).createEvidenceAuthority({
          issuer: 'host',
          secret: new Uint8Array(32).fill(9),
        }).verify
      }
    />,
    { width: 120, height: 16 },
  )
  await context.flush()
  const frame = context.captureCharFrame()
  await context.dispose()
  expect(frame).toContain('admissible')
  expect(frame).toContain('execution: completed')
  expect(frame).toContain('property: pass')
  expect(frame).toContain('linked evidence record(s)')
})

test.skipIf(Boolean(process.env.CODEBUFF_GITHUB_ACTIONS))('the CLI cannot display unsigned verified evidence as admissible', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const { output, basisIds } = projection()
  const context = await testRender(<StructuredResult value={output} evidenceHost={{ clock: () => 100, observeCurrentBasisIds: () => basisIds }} />, {
    width: 120,
    height: 16,
  })
  await context.flush()
  const frame = context.captureCharFrame()
  await context.dispose()
  expect(frame).toContain('ineligible')
  expect(frame).toContain('invalid-authority')
  expect(frame).not.toContain('admissible')
})
