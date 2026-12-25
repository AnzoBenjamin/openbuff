import { createHash, randomBytes, randomUUID } from 'node:crypto'

import {
  makeEvidenceGraph,
  makeEvidenceRecord,
} from '@codebuff/common/util/evidence-graph'
import { reduceEvidenceDecision } from '@codebuff/common/util/evidence-reducer'
import {
  validateVerificationResult,
  type VerificationPlan,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

import { createEvidenceAuthority } from './evidence-authority'
import type { QualifiedExecutionOutcome } from './qualified-types'

/** Operator-reviewed compiler recipe; never assembled from project text or an adapter result. */
export type CandidateCompilerRecipe = Readonly<{
  projectRoot: string
  adapterId: string
  adapterVersion: string
  toolchainVersion: string
  check: string
  target: string
  executable: string
  executableSha256: string
  args: readonly string[]
  inputs: readonly string[]
  /** Host-selected checksums of every verifier config, dependency lock, and protected expectation. */
  protectedInputs: Readonly<Record<string, string>>
  /** Host-selected Cargo child runtime generation; does not claim sealed child execution. */
  supportingToolchain?: Readonly<{ rustc: string; rustcSha256: string; supportingFilesDigest: string }>
}>

export type CandidateClaimDecision = Readonly<{
  claimId: string
  decisionId: string
  eligibility: 'admissible'
  propertyVerdict: 'pass'
  checkedInputDigest: string
  executableDigest: string
}>

const issuer = 'candidate-compiler-host'
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const isSha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const same = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index])

export function candidateCompilerConfigurationDigest(recipe: CandidateCompilerRecipe): string {
  const entries = Object.entries(recipe.protectedInputs).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
  return sha(recipe.supportingToolchain
    ? { protectedInputs: entries, supportingToolchain: recipe.supportingToolchain, arguments: recipe.args }
    : entries)
}

export function admitsCandidateCompilerRecipe(input: {
  recipe: CandidateCompilerRecipe
  plan: VerificationPlan
  declaredInputs: readonly string[]
  executable?: string
  args?: readonly string[]
}): boolean {
  const { recipe, plan } = input
  return plan.operation === 'rank-candidates' && plan.effectClass === 'isolated-local' &&
    recipe.projectRoot === plan.projectRoot && recipe.adapterId === plan.adapterId &&
    recipe.adapterVersion === plan.adapterVersion && isSha(recipe.executableSha256) &&
    same(plan.targets, [recipe.target]) && same(plan.selectedChecks, [recipe.check]) &&
    same([...input.declaredInputs].sort(), [...recipe.inputs].sort()) &&
    recipe.inputs.length > 0 && new Set(recipe.inputs).size === recipe.inputs.length &&
    Object.keys(recipe.protectedInputs).length > 0 &&
    Object.entries(recipe.protectedInputs).every(([file, digest]) => recipe.inputs.includes(file) && isSha(digest)) &&
    (input.executable === undefined || input.executable === recipe.executable) &&
    (input.args === undefined || same(input.args, recipe.args))
}

/** Production credit for one scoped compiler recipe, never arbitrary effect or proof claims. */
export function createCandidateClaimReducer() {
  const authority = createEvidenceAuthority({ issuer, secret: randomBytes(32) })
  return (input: {
    recipe: CandidateCompilerRecipe
    plan: VerificationPlan
    baselineDigest: string
    expectedInputDigest: string
    files: readonly { selector: string; sha256: string; byteLength: number }[]
    worktreeScope: string
    sessionId: string
    result: VerificationResult
    execution: QualifiedExecutionOutcome
    executableIdentityConfirmed: boolean
  }): CandidateClaimDecision | undefined => {
    const { recipe, plan, execution, result } = input
    if (!input.executableIdentityConfirmed || execution.status !== 'completed' ||
      !execution.eligibleForPropertyAnalysis || !execution.cleanupConfirmed || !execution.cleanup.observationsComplete ||
      execution.profile !== 'native-sandbox' || execution.backend !== 'native-exec' || execution.exitCode !== 0 ||
      execution.truncated || !execution.output.stdout.complete || !execution.output.stderr.complete ||
      execution.output.stdout.truncated || execution.output.stderr.truncated ||
      !isSha(execution.output.stdout.sha256) || !isSha(execution.output.stderr.sha256) ||
      execution.identity.argumentDigest !== sha(recipe.args) || execution.identity.executable !== recipe.executable ||
      execution.identity.executableSha256 !== recipe.executableSha256 ||
      execution.identity.postRunExecutableSha256 !== recipe.executableSha256 ||
      execution.identity.inputDigest !== input.expectedInputDigest ||
      execution.identity.postRunInputDigest !== input.expectedInputDigest ||
      !isSha(execution.identity.environmentDigest) || !isSha(input.expectedInputDigest) || !isSha(input.baselineDigest) ||
      !validateVerificationResult(result).ok || result.planId !== plan.planId ||
      result.projectRoot !== recipe.projectRoot || result.scope !== recipe.target ||
      result.adapterId !== recipe.adapterId || result.adapterVersion !== recipe.adapterVersion ||
      result.toolchainVersion !== recipe.toolchainVersion || result.inputManifestHash !== input.baselineDigest ||
      result.outcome !== 'pass' || result.freshness !== 'fresh' ||
      result.claimKind !== 'check' || result.payload.kind !== 'diagnostics') return undefined

    if (recipe.supportingToolchain) {
      const runtime = recipe.supportingToolchain
      const observed = execution.identity.cargo
      if (!isSha(runtime.rustcSha256) || !isSha(runtime.supportingFilesDigest) ||
          observed?.rustc !== runtime.rustc || observed.rustcSha256 !== runtime.rustcSha256 ||
          observed.postRunRustcSha256 !== runtime.rustcSha256 ||
          observed.supportingFilesDigest !== runtime.supportingFilesDigest ||
          observed.postRunSupportingFilesDigest !== runtime.supportingFilesDigest) return undefined
    }
    const protect = new Set(Object.keys(recipe.protectedInputs))
    const files = [...input.files].sort((a, b) => a.selector < b.selector ? -1 : a.selector > b.selector ? 1 : 0)
    if (!same(files.map((file) => file.selector), [...recipe.inputs].sort()) ||
      files.some((file) => protect.has(file.selector) && recipe.protectedInputs[file.selector] !== file.sha256)) return undefined
    const evidenceDigest = sha({ exitCode: execution.exitCode, stdout: execution.output.stdout.sha256, stderr: execution.output.stderr.sha256 })
    const manifestDigest = input.expectedInputDigest
    const invocationDigest = sha({ run: randomUUID(), identity: execution.identity, evidenceDigest, check: recipe.check })
    const subject = makeEvidenceRecord({ kind: 'subject', data: {
      projectRoot: recipe.projectRoot,
      workspace: `candidate-${sha([input.worktreeScope, input.sessionId])}`,
      target: recipe.target,
    }, causalParents: [] })
    const basis = makeEvidenceRecord({ kind: 'basis', data: {
      subjectId: subject.id,
      sourceDigest: manifestDigest,
      dependencyDigest: sha([input.baselineDigest, manifestDigest, execution.identity.cacheDigest ?? null]),
      configurationDigest: candidateCompilerConfigurationDigest(recipe),
      environmentDigest: execution.identity.environmentDigest,
      toolDigests: { [recipe.adapterId]: recipe.executableSha256,
        ...(recipe.supportingToolchain ? { rustc: recipe.supportingToolchain.rustcSha256,
          'rustc-supporting-files': recipe.supportingToolchain.supportingFilesDigest } : {}) },
      inputManifest: {
        manifestDigest,
        entries: files.map((file) => ({ ...file, kind: protect.has(file.selector) ? 'config' as const : 'source' as const })),
      },
    }, causalParents: [subject.id] })
    const graphPlan = makeEvidenceRecord({ kind: 'plan', data: {
      basisId: basis.id,
      operation: 'rank-candidates',
      selectedChecks: [recipe.check],
      budgets: { wallClockMs: plan.budgets.wallClockMs, outputBytes: plan.budgets.maxOutputBytes, maxConcurrency: 1 },
    }, causalParents: [basis.id] })
    const node = makeEvidenceRecord({ kind: 'node', data: {
      planId: graphPlan.id,
      nodeKey: 'pinned-compiler',
      adapterId: recipe.adapterId,
      adapterVersion: recipe.adapterVersion,
      toolDigest: recipe.executableSha256,
    }, causalParents: [graphPlan.id] })
    const attempt = makeEvidenceRecord({ kind: 'attempt', data: {
      nodeId: node.id,
      role: 'independent-check',
      invocationDigest,
      observedBasisId: basis.id,
      status: 'completed',
    }, causalParents: [node.id] })
    const artifact = makeEvidenceRecord({ kind: 'artifact', data: {
      role: 'report',
      sha256: evidenceDigest,
      byteLength: execution.output.stdout.seenBytes + execution.output.stderr.seenBytes,
      producerAttemptId: attempt.id,
      imported: false,
    }, causalParents: [attempt.id] })
    const property = makeEvidenceRecord({ kind: 'property', data: {
      subjectId: subject.id,
      basisId: basis.id,
      predicate: recipe.supportingToolchain
        ? `Selected Cargo library and test targets typecheck with complete compiler output and the host-observed runtime generation; no test execution or sealed-child claim`
        : `Pinned compiler check '${recipe.check}' succeeds with complete diagnostics on the declared snapshot`,
      quantifier: 'forall-in-scope',
      scope: { root: recipe.projectRoot, unit: 'package', selectors: [recipe.target] },
    }, causalParents: [subject.id, basis.id] })
    const claim = makeEvidenceRecord({ kind: 'claim', data: {
      propertyId: property.id,
      required: true,
      expectedVerdict: 'pass',
      expectedCoverage: { unit: 'package', required: [recipe.target], excluded: [] },
      requiredKind: 'compiler',
      issuer,
      purposes: ['verify'],
      obligations: [],
    }, causalParents: [property.id] })
    const witness = makeEvidenceRecord({ kind: 'witness', data: {
      claimId: claim.id,
      evidenceKind: 'compiler',
      verdict: 'pass',
      execution: {
        status: 'completed',
        origin: 'native-host',
        expectedBasisId: basis.id,
        observedBasisId: basis.id,
        environmentDigest: execution.identity.environmentDigest,
        replay: { recipe: 'sandbox', recipeDigest: invocationDigest },
      },
      coverage: { unit: 'package', required: [recipe.target], observed: [recipe.target], excluded: [], complete: true, interrupted: false, outputTruncated: false },
      attemptIds: [attempt.id],
      artifactIds: [artifact.id],
    }, causalParents: [claim.id, attempt.id, artifact.id] })
    const graph = makeEvidenceGraph({ records: [subject, basis, graphPlan, node, attempt, artifact, property, claim, witness], links: [
      { relation: 'generated-from', from: attempt.id, to: artifact.id },
      { relation: 'evaluated-on', from: claim.id, to: witness.id },
      { relation: 'supports', from: witness.id, to: claim.id },
    ] })
    if (!graph.ok) return undefined
    const now = Date.now()
    const signed = authority.issue({ graph: graph.graph, claimId: claim.id, purpose: 'verify', issuedAtMs: now, expiresAtMs: now + 30_000 })
    const decision = reduceEvidenceDecision({ graph: signed, claimId: claim.id, purpose: 'verify', evaluatedAtMs: Date.now(), authority: authority.verify })
    if (decision.node?.data.eligibility !== 'admissible' || decision.node.data.propertyVerdict !== 'pass') return undefined
    return Object.freeze({ claimId: claim.id, decisionId: decision.node.id, eligibility: 'admissible', propertyVerdict: 'pass', checkedInputDigest: manifestDigest, executableDigest: recipe.executableSha256 })
  }
}
