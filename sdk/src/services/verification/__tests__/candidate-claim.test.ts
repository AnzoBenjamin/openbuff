import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import type { VerificationPlan, VerificationResult } from '@codebuff/common/types/toolchain-verification'

import {
  admitsCandidateCompilerRecipe,
  candidateCompilerConfigurationDigest,
  createCandidateClaimReducer,
  type CandidateCompilerRecipe,
} from '../candidate-claim'
import type { QualifiedExecutionOutcome } from '../qualified-types'

const sha = (value: string) => createHash('sha256').update(value).digest('hex')
const recipe: CandidateCompilerRecipe = {
  projectRoot: '/example', adapterId: 'example-compiler', adapterVersion: '1', toolchainVersion: 'v1',
  target: 'example', check: 'strict-check', executable: '/reviewed/bin/checker',
  executableSha256: sha('compiler'), args: ['--strict'], inputs: ['checker.toml', 'src/main.txt'],
  protectedInputs: { 'checker.toml': sha('expected config') },
}
const plan: VerificationPlan = {
  schemaVersion: 1, planId: 'example-plan', operation: 'rank-candidates',
  adapterId: recipe.adapterId, adapterVersion: recipe.adapterVersion, projectRoot: recipe.projectRoot,
  targets: [recipe.target], selectedChecks: [recipe.check], effectClass: 'isolated-local',
  budgets: { wallClockMs: 1000, maxOutputBytes: 4096 },
}
const baselineDigest = sha('baseline')
const expectedInputDigest = sha('candidate')
const result: VerificationResult = {
  schemaVersion: 1, resultId: 'adapter-result', planId: plan.planId,
  adapterId: recipe.adapterId, adapterVersion: recipe.adapterVersion, toolchainVersion: recipe.toolchainVersion,
  projectRoot: recipe.projectRoot, scope: recipe.target, inputManifestHash: baselineDigest,
  outcome: 'pass', freshness: 'fresh', claimKind: 'check', parserComplete: true,
  payload: { kind: 'diagnostics', truncated: false, items: [] }, evidenceRefs: [],
}
const stream = { text: '', retainedBytes: 0, seenBytes: 0, complete: true, truncated: false, sha256: sha('') }
const execution: Exclude<QualifiedExecutionOutcome, { status: 'refused' }> = {
  status: 'completed', exitCode: 0, stdout: '', stderr: '', truncated: false, cleanupConfirmed: true,
  durationMs: 40, output: { stdout: stream, stderr: stream }, profile: 'native-sandbox', backend: 'native-exec',
  enforcedCapabilities: [], cleanup: { privateScratch: true, observationsComplete: true },
  identity: {
    executable: recipe.executable, executableSha256: recipe.executableSha256,
    argumentDigest: sha(JSON.stringify(recipe.args)), environmentDigest: sha('environment'),
    inputDigest: expectedInputDigest, postRunInputDigest: expectedInputDigest,
    postRunExecutableSha256: recipe.executableSha256,
  },
  eligibleForPropertyAnalysis: true,
}
const input = {
  recipe, plan, result, execution, baselineDigest, expectedInputDigest, executableIdentityConfirmed: true,
  worktreeScope: 'project-worktree', sessionId: 'session-1',
  files: [
    { selector: 'checker.toml', sha256: recipe.protectedInputs['checker.toml'], byteLength: 15 },
    { selector: 'src/main.txt', sha256: sha('candidate bytes'), byteLength: 15 },
  ],
}

describe('canonical candidate compiler credit', () => {
  test('admits only the exact host-reviewed recipe, target and closure', () => {
    const valid = { recipe, plan, declaredInputs: recipe.inputs }
    expect(admitsCandidateCompilerRecipe(valid)).toBe(true)
    expect(admitsCandidateCompilerRecipe({ ...valid, args: [] })).toBe(false)
    expect(admitsCandidateCompilerRecipe({ ...valid, declaredInputs: ['src/main.txt'] })).toBe(false)
    expect(admitsCandidateCompilerRecipe({ ...valid, plan: { ...plan, targets: ['other'] } })).toBe(false)
  })

  test('uses the common reducer and exposes only a compact scratch claim', () => {
    const decide = createCandidateClaimReducer()
    const first = decide(input)
    expect(first).toMatchObject({ eligibility: 'admissible', propertyVerdict: 'pass', checkedInputDigest: expectedInputDigest })
    expect(first?.decisionId).toMatch(/^decision:/)
    expect(decide(input)?.decisionId).not.toBe(first?.decisionId)
  })

  test('Cargo compiler credit binds the selected child-runtime generation and both post-run observations', () => {
    const decide = createCandidateClaimReducer()
    const runtime = { rustc: '/reviewed/bin/rustc', rustcSha256: sha('rustc'), supportingFilesDigest: sha('sysroot+runtime') }
    const cargo = { ...runtime, postRunRustcSha256: runtime.rustcSha256, postRunSupportingFilesDigest: runtime.supportingFilesDigest }
    expect(candidateCompilerConfigurationDigest({ ...recipe, supportingToolchain: runtime, args: ['--features', 'one'] }))
      .not.toBe(candidateCompilerConfigurationDigest({ ...recipe, supportingToolchain: runtime, args: ['--features', 'two'] }))
    const selected = { ...input, recipe: { ...recipe, supportingToolchain: runtime },
      execution: { ...execution, identity: { ...execution.identity, cargo } } }
    expect(decide(selected)?.propertyVerdict).toBe('pass')
    expect(decide({ ...selected, execution })).toBeUndefined()
    for (const changed of [
      { rustc: '/unselected/rustc' }, { rustcSha256: sha('other compiler') },
      { postRunRustcSha256: undefined }, { postRunSupportingFilesDigest: undefined },
      { supportingFilesDigest: sha('other sysroot') }, { postRunSupportingFilesDigest: sha('other sysroot') },
    ]) {
      expect(decide({ ...selected, execution: { ...execution,
        identity: { ...execution.identity, cargo: { ...cargo, ...changed } } } })).toBeUndefined()
    }
  })

  test('a decoded pass is not credit without matching execution and protected inputs', () => {
    const decide = createCandidateClaimReducer()
    expect(decide({ ...input, executableIdentityConfirmed: false })).toBeUndefined()
    expect(decide({ ...input, execution: { ...execution, exitCode: 1 } })).toBeUndefined()
    expect(decide({ ...input, execution: { ...execution, cleanupConfirmed: false } })).toBeUndefined()
    expect(decide({ ...input, execution: { ...execution, identity: { ...execution.identity, inputDigest: sha('different') } } })).toBeUndefined()
    expect(decide({ ...input, result: { ...result, scope: 'other' } })).toBeUndefined()
    expect(decide({ ...input, files: input.files.slice(1) })).toBeUndefined()
  })
})
