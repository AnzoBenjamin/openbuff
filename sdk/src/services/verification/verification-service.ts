import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  validateVerificationPlan,
  type VerificationPlan,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'
import type { AuthorityVerifier } from '@codebuff/common/types/evidence-graph'

import { captureAuthorizedVerificationAdvisory } from './verification-advisory'
import type { VerificationAdvisoryReference } from './verification-advisory'
import type {
  QualifiedNativeExecutionHost,
  QualifiedWasmSelection,
} from './qualified-types'

import { type createVerificationAdapterRegistry } from './adapter-registry'
import { createCompositeToolRunner } from './composite-tool-runner'
import { createVerificationArtifactStore } from './artifact-store'
import {
  executeCompositeVerificationPlan,
  type CompositeAdapter,
  type CompositeAdapterContext,
  type CompositeRunOutcome,
} from './composite-executor'
import { createEvidenceDecisionService } from './evidence-decision'
import {
  discoverVerificationTarget,
  type VerificationInventoryFile,
} from './target-discovery'
import {
  admitsCandidateCompilerRecipe,
  candidateCompilerConfigurationDigest,
  createCandidateClaimReducer,
  type CandidateClaimDecision,
  type CandidateCompilerRecipe,
} from './candidate-claim'
import {
  captureCandidatePublicationWorkspace,
  createCandidatePublication,
  type CandidatePublication,
  type CandidatePublicationHost,
} from './candidate-publication'
import {
  materializeCandidate,
  type CandidateApplyApproval,
  type CandidateApplyResult,
  type CandidatePatchFile,
  type InputManifest,
  type MaterializedCandidate,
} from './candidate-staging'
import {
  createVerificationEvidenceStore,
  rankVerificationCandidates,
  type CandidateEvaluation,
  type RankedCandidatesResult,
} from './evidence-and-ranking'
import {
  executeQualifiedVerification,
  type IsolationProfileKind,
} from './qualified-executor'
import {
  assertQualifiedAllocation,
  captureQualifiedSourceGuard,
  digestQualifiedInputFiles,
  prepareQualifiedInput,
  type QualifiedSourceGuard,
} from './qualified-inputs'

const INPUT_LIMITS = Object.freeze({ maxFiles: 4096, maxBytesPerFile: 8 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024 })
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')

/** Do not read arbitrary checkout paths through the legacy staging helper. */
function captureCandidateInput(projectRoot: string, declaredInputs: readonly string[], scratchRoot: string, guardSource: boolean): {
  manifest: InputManifest
  sourceGuard?: QualifiedSourceGuard
} {
  const pinned = prepareQualifiedInput({ sourceRoot: projectRoot, includeFiles: declaredInputs, scratchParent: scratchRoot, limits: INPUT_LIMITS })
  try {
    const files = declaredInputs.map((relativePath) => {
      const bytes = fs.readFileSync(path.join(pinned.inputRoot, relativePath))
      // The reference tree is read-only; the private candidate copy is mutable
      // until it is independently re-sealed by the qualified executor.
      return { relativePath, mode: 0o600, sha256: digest(bytes), bytes }
    })
    assertQualifiedAllocation(pinned)
    if (digestQualifiedInputFiles(files.map((file) => ({ path: file.relativePath, bytes: file.bytes }))) !== pinned.ownershipDigest) {
      throw new Error('Candidate baseline snapshot differs from the admitted bytes.')
    }
    let sourceGuard: QualifiedSourceGuard | undefined
    if (guardSource) {
      try { sourceGuard = captureQualifiedSourceGuard(pinned) }
      catch { /* A snapshot can be verified even when it cannot back live publication. */ }
    }
    return { manifest: { projectRoot, manifestHash: pinned.ownershipDigest, files }, sourceGuard }
  } finally {
    pinned.cleanupPrivateRoot()
  }
}

export type WorkspaceVerificationProjection = Readonly<{
  resultId: string
  adapterId: string
  outcome: VerificationResult['outcome']
  freshness: VerificationResult['freshness']
  errorCount: number
  warningCount: number
  needsAttention: boolean
  summary: string
}>

export type VerificationServiceOptions = Readonly<{
  registry: ReturnType<typeof createVerificationAdapterRegistry>
  evidenceDir: string
  scratchRoot: string
  supportedProfiles: readonly IsolationProfileKind[]
  /** An actual host-registered execution profile, never a profile-name flag. */
  qualifiedHost?: QualifiedNativeExecutionHost
  /** Explicit host-owned opt-in for a named, pinned compiler recipe. */
  candidateCompilerRecipe?: CandidateCompilerRecipe
  /** Host-resolved reader scope. Model and CLI input never supplies this tuple. */
  resolveAdvisoryScope?: (resultId: string) => {
    worktreeScope: string
    sessionId: string
    currentManifestHash: string
    currentToolchainVersion: string
    projectRoot: string
  } | undefined
  evidenceAuthority?: AuthorityVerifier
  evidenceClock?: () => number
  observeCurrentEvidenceBases?: NonNullable<Parameters<typeof createEvidenceDecisionService>[0]['observeCurrentBasisIds']>
  inventory?: readonly VerificationInventoryFile[]
  compositeAdapters?: Readonly<Record<string, CompositeAdapter>>
  /** Default off. This trusted host must prove the disk closure and ask the operator separately. */
  candidatePublication?: CandidatePublicationHost
}>

/**
 * TV-05 Unified Verification Service.
 * Single host-owned entrypoint backing `verify_project`, `read_verification_result`,
 * `openbuff verify --json`, and `/verify` comparison views across TV-01 through TV-04.
 */
export function createToolchainVerificationService(
  options: VerificationServiceOptions,
) {
  const evidenceDecisions = createEvidenceDecisionService({
    authority: options.evidenceAuthority,
    clock: options.evidenceClock,
    observeCurrentBasisIds: options.observeCurrentEvidenceBases,
  })
  const evidenceStore = createVerificationEvidenceStore(options.evidenceDir)
  fs.mkdirSync(options.scratchRoot, { recursive: true, mode: 0o700 })
  const scratchRoot = fs.realpathSync(options.scratchRoot)
  const candidateRecipe = options.candidateCompilerRecipe && Object.freeze({
    ...options.candidateCompilerRecipe,
    args: Object.freeze([...options.candidateCompilerRecipe.args]),
    inputs: Object.freeze([...options.candidateCompilerRecipe.inputs]),
    protectedInputs: Object.freeze({ ...options.candidateCompilerRecipe.protectedInputs }),
  })
  const publicationHost = options.candidatePublication && Object.freeze({
    writer: options.candidatePublication.writer,
    observeWorktree: options.candidatePublication.observeWorktree.bind(options.candidatePublication),
    requestApproval: options.candidatePublication.requestApproval.bind(options.candidatePublication),
    requestGroupApproval: options.candidatePublication.requestGroupApproval?.bind(options.candidatePublication),
    signal: options.candidatePublication.signal,
  })
  const reduceCandidateClaim = createCandidateClaimReducer()

  const verifyCandidates = async (input: {
    plan: VerificationPlan
    worktreeScope: string
    sessionId: string
    declaredInputs: readonly string[]
    protectedPaths?: readonly string[]
    executable?: string
    args?: readonly string[]
    wasm?: QualifiedWasmSelection
    requiredProfile: IsolationProfileKind
    candidates: readonly {
      candidateId: string
      patches: readonly CandidatePatchFile[]
    }[]
  }): Promise<
    | {
        ok: true
        manifestHash: string
        ranking: RankedCandidatesResult
        claimDecisions: Readonly<Record<string, CandidateClaimDecision>>
        /** Verification ranks a scratch candidate. It grants no live-write authority. */
        applyWinner: (approval: CandidateApplyApproval) => CandidateApplyResult
        /** Separate host-only approval and publication for the exact ranked winner, when supported. */
        publication?: CandidatePublication
      }
    | { ok: false; reason: string }
  > => {
    const candidates: typeof input.candidates = input.candidates
    const planValid = validateVerificationPlan(input.plan)
    if (!planValid.ok) return { ok: false, reason: planValid.reason }
    if (!Array.isArray(input.declaredInputs) || input.declaredInputs.length > INPUT_LIMITS.maxFiles ||
      !Array.isArray(candidates) || !candidates.length ||
      candidates.length > Math.min(input.plan.budgets.maxCandidates ?? 64, input.plan.budgets.maxProcesses ?? 64, 64)) {
      return { ok: false, reason: 'The candidate or declared-input budget is invalid.' }
    }
    let patchBytes = 0
    for (const candidate of candidates) {
      if (!Array.isArray(candidate.patches) || candidate.patches.length > input.declaredInputs.length) {
        return { ok: false, reason: 'The patch list exceeds the declared input closure.' }
      }
      for (const patch of candidate.patches) {
        const bytes = typeof patch.content === 'string' ? Buffer.byteLength(patch.content) : patch.content.length
        patchBytes += bytes
        if (bytes > INPUT_LIMITS.maxBytesPerFile || patchBytes > INPUT_LIMITS.maxTotalBytes) {
          return { ok: false, reason: 'The candidate patches exceed the byte budget.' }
        }
      }
    }
    const frozen = {
      ...input,
      plan: structuredClone(input.plan),
      declaredInputs: [...input.declaredInputs],
      protectedPaths: [...(input.protectedPaths ?? [])],
      args: input.args && [...input.args],
      candidates: input.candidates.map(({ candidateId, patches }) => ({
        candidateId,
        patches: patches.map(({ relativePath, content }) => ({
          relativePath,
          content: typeof content === 'string' ? content : Buffer.from(content),
        })),
      })),
    }
    const { plan, declaredInputs, worktreeScope, sessionId } = frozen
    if (!options.qualifiedHost) return { ok: false, reason: 'Candidate verification requires a registered native host.' }
    if (!candidateRecipe || frozen.requiredProfile !== 'native-sandbox' || frozen.wasm ||
      !admitsCandidateCompilerRecipe({ recipe: candidateRecipe, plan, declaredInputs, executable: frozen.executable, args: frozen.args })) {
      return { ok: false, reason: 'No host-reviewed compiler recipe matches this exact candidate verification plan.' }
    }
    const adapter = options.registry.get(plan.adapterId)
    if (!adapter || adapter.version !== plan.adapterVersion || adapter.effectClass !== plan.effectClass ||
      !adapter.supportedOperations.includes(plan.operation) || !adapter.ownsTarget(candidateRecipe.target)) {
      return { ok: false, reason: 'No registered adapter owns this compiler recipe and target.' }
    }
    // A check may not run free-form per-call arguments or admit paths outside
    // the declared input closure. Protected tests/config are host-owned.
    const protectedPaths = [...new Set([...Object.keys(candidateRecipe.protectedInputs), ...frozen.protectedPaths])]
    const allowedPaths = new Set(declaredInputs)
    const candidateIds = new Set(frozen.candidates.map(({ candidateId }) => candidateId))
    if (candidateIds.size !== frozen.candidates.length ||
      frozen.candidates.some(({ candidateId, patches }) => !candidateId ||
        new Set(patches.map(({ relativePath }) => relativePath)).size !== patches.length ||
        patches.some(({ relativePath }) => !allowedPaths.has(relativePath)))) {
      return { ok: false, reason: 'Candidates must be unique, bounded, and modify only declared inputs.' }
    }
    const startedAt = performance.now()
    const workspace = publicationHost && captureCandidatePublicationWorkspace(publicationHost)
    const publicationWorkspace = workspace?.worktreeScope === worktreeScope && workspace.sessionId === sessionId ? workspace : undefined
    let manifest: InputManifest
    let sourceGuard: QualifiedSourceGuard | undefined
    try {
      ({ manifest, sourceGuard } = captureCandidateInput(plan.projectRoot, declaredInputs, scratchRoot, Boolean(publicationWorkspace)))
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : 'Candidate input capture failed.' }
    }
    const manifestFiles = new Map(manifest.files.map((file) => [file.relativePath, file.sha256]))
    if (Object.entries(candidateRecipe.protectedInputs).some(([file, digest]) => manifestFiles.get(file) !== digest)) {
      return { ok: false, reason: 'Protected compiler configuration or expectations changed since host admission.' }
    }
    if (plan.toolchainIdentity && (
      plan.toolchainIdentity.inputManifestHash !== manifest.manifestHash ||
      plan.toolchainIdentity.executableDigest !== candidateRecipe.executableSha256 ||
      plan.toolchainIdentity.configurationDigest !== candidateCompilerConfigurationDigest(candidateRecipe) ||
      plan.toolchainIdentity.arguments.length !== candidateRecipe.args.length ||
      plan.toolchainIdentity.arguments.some((arg, index) => arg !== candidateRecipe.args[index]) ||
      plan.toolchainIdentity.policyProfile !== 'native-sandbox'
    )) return { ok: false, reason: 'Candidate request toolchain identity disagrees with the admitted recipe or baseline.' }

    const evaluations: CandidateEvaluation[] = []
    const publicationPatches = new Map<string, MaterializedCandidate['patches']>()
    const claimDecisions: Record<string, CandidateClaimDecision> = Object.create(null)
    const rejected: { candidateId: string; reason: string }[] = []
    const stagingRoot = fs.mkdtempSync(path.join(scratchRoot, 'candidates-'))
    const executionRoot = fs.mkdtempSync(path.join(scratchRoot, 'execution-'))
    let uncertainCleanup = false
    try {
      for (const cand of frozen.candidates) {
        const remaining = Math.floor(plan.budgets.wallClockMs - (performance.now() - startedAt))
        if (remaining < 1) {
          rejected.push({ candidateId: cand.candidateId, reason: 'Verification wall-clock budget exhausted.' })
          continue
        }
        const scratchDir = fs.mkdtempSync(path.join(stagingRoot, 'candidate-'))
        const staged = materializeCandidate({
          candidateId: cand.candidateId,
          manifest,
          scratchDir,
          patches: cand.patches,
          protectedPaths,
        })
        if (!staged.ok) {
          rejected.push({ candidateId: cand.candidateId, reason: staged.reason })
          continue
        }
        const patches = new Map(staged.candidate.patches.map((patch) => [patch.relativePath, patch]))
        const expectedFiles = manifest.files.map((file) => ({
          path: file.relativePath,
          bytes: patches.get(file.relativePath)?.bytes ?? file.bytes,
          sha256: patches.get(file.relativePath)?.postimageSha256 ?? file.sha256,
        }))
        const expectedInputDigest = digestQualifiedInputFiles(expectedFiles)
        const execRes = await executeQualifiedVerification({
          cwd: scratchDir,
          inputRoot: scratchDir,
          scratchDir: executionRoot,
          includeFiles: declaredInputs,
          host: options.qualifiedHost,
          effectClass: plan.effectClass,
          requiredProfile: 'native-sandbox',
          supportedProfiles: options.supportedProfiles,
          executable: candidateRecipe.executable,
          args: candidateRecipe.args,
          toolchainIdentity: { executableDigest: candidateRecipe.executableSha256 },
          timeoutMs: remaining,
          maxOutputBytes: plan.budgets.maxOutputBytes,
        })
        if (!execRes.cleanupConfirmed) uncertainCleanup = true
        if (execRes.status === 'refused') return { ok: false, reason: execRes.reason }
        if (execRes.status !== 'completed' || !execRes.eligibleForPropertyAnalysis) {
          rejected.push({ candidateId: cand.candidateId, reason: execRes.notice ?? `Execution ${execRes.status} is not eligible for property analysis.` })
          if (uncertainCleanup) return { ok: false, reason: 'Qualified process cleanup could not be confirmed.' }
          continue
        }
        const decoded = adapter.decodeOutput({
          planId: plan.planId,
          projectRoot: plan.projectRoot,
          scope: candidateRecipe.target,
          inputManifestHash: manifest.manifestHash,
          stdout: execRes.stdout,
          stderr: execRes.stderr,
          exitCode: execRes.exitCode ?? 1,
        })
        const decision = reduceCandidateClaim({
          recipe: candidateRecipe,
          plan,
          baselineDigest: manifest.manifestHash,
          expectedInputDigest,
          files: expectedFiles.map((file) => ({ selector: file.path, sha256: file.sha256, byteLength: file.bytes.length })),
          worktreeScope,
          sessionId,
          result: decoded,
          execution: execRes,
          executableIdentityConfirmed: execRes.enforcedCapabilities.includes('sealed-executable'),
        })
        // Never publish a decoder-claimed pass or authority as a substitute
        // for the canonical decision. Retain non-passing results as observations.
        const result: VerificationResult = {
          ...decoded,
          resultId: `candidate-${randomUUID()}`,
          planId: plan.planId,
          adapterId: plan.adapterId,
          adapterVersion: plan.adapterVersion,
          projectRoot: plan.projectRoot,
          scope: candidateRecipe.target,
          inputManifestHash: manifest.manifestHash,
          evidenceRefs: [],
          ...(!decision && {
            claimKind: 'observation',
            ...(decoded.outcome === 'pass' && { outcome: 'inconclusive' }),
          }),
        }
        const stored = evidenceStore.save({ worktreeScope, sessionId, result })
        if (!decision || !stored.ok) {
          rejected.push({ candidateId: cand.candidateId, reason: !stored.ok ? stored.reason : 'No canonical passing compiler claim on the exact candidate basis.' })
          continue
        }
        claimDecisions[result.resultId] = decision
        if (sourceGuard && staged.candidate.patches.length > 0) {
          publicationPatches.set(result.resultId, staged.candidate.patches)
        }
        evaluations.push({
          candidateId: cand.candidateId,
          result,
          changedBytes: staged.candidate.patches.reduce((sum, patch) => sum + patch.bytes.length, 0),
        })
      }
    } finally {
      // If cleanup is unknown, no further scratch or output assumptions are safe.
      if (!uncertainCleanup) {
        fs.rmSync(executionRoot, { recursive: true, force: true })
        fs.rmSync(stagingRoot, { recursive: true, force: true })
      }
    }
    const ranking = rankVerificationCandidates(evaluations, {
      expectedManifestHash: manifest.manifestHash,
      requiredConfirmations: plan.budgets.repeatConfirmations,
    })
    const winner = ranking.winner
    const patches = winner && publicationPatches.get(winner.resultId)
    const publication = winner && patches && publicationHost && publicationWorkspace && sourceGuard
      ? createCandidatePublication({ host: publicationHost, projectRoot: manifest.projectRoot, workspace: publicationWorkspace,
          baseline: sourceGuard, recipe: candidateRecipe, candidateId: winner.candidateId, resultId: winner.resultId, patches })
      : undefined
    return {
      ok: true,
      manifestHash: manifest.manifestHash,
      ...(publication && { publication }),
      ranking: Object.freeze({ ...ranking, rejected: Object.freeze([...rejected, ...ranking.rejected]) }),
      claimDecisions: Object.freeze(claimDecisions),
      applyWinner: () => ({
        ok: false,
        code: 'APPROVAL_MISMATCH',
        reason: 'A scratch compiler claim is not live write authority. Use a separately authorized guarded publication and validate the actual result.',
      }),
    }
  }

  const discoverTarget = (
    input: Omit<Parameters<typeof discoverVerificationTarget>[0], 'inventory'>,
  ) => {
    return discoverVerificationTarget({
      ...input,
      inventory: options.inventory ?? [],
    })
  }

  const verifyComposite = async (input: {
    steps: Parameters<typeof executeCompositeVerificationPlan>[0]['steps']
    wallClockMs?: number
    maxOutputBytes?: number
    maxConcurrentChecks?: number
    maxProcesses?: number
    maxFanout?: number
    signal?: AbortSignal
    runTool?: CompositeAdapterContext['runTool']
  }): Promise<CompositeRunOutcome> => {
    if (!options.compositeAdapters)
      throw new Error(
        'No reviewed composite adapters are registered by this SDK host.',
      )
    fs.mkdirSync(options.scratchRoot, { recursive: true })
    const qualifiedScratch =
      !options.qualifiedHost || input.runTool
        ? undefined
        : fs.mkdtempSync(path.join(scratchRoot, 'composite-host-'))
    const qualifiedRunner =
      qualifiedScratch && options.qualifiedHost
        ? createCompositeToolRunner(options.qualifiedHost.context, {
            qualifiedHost: options.qualifiedHost,
            scratchDir: qualifiedScratch,
            supportedProfiles: options.supportedProfiles.flatMap((profile) =>
              profile === 'native-sandbox' || profile === 'wasm-sandbox'
                ? [profile]
                : [],
            ),
          })
        : undefined
    try {
      return await executeCompositeVerificationPlan({
        steps: input.steps,
        adapters: options.compositeAdapters,
        artifactStore: createVerificationArtifactStore(options.scratchRoot),
        budgets: {
          wallClockMs: input.wallClockMs ?? 120_000,
          maxOutputBytes: input.maxOutputBytes ?? 64 * 1024,
          ...(input.maxConcurrentChecks
            ? { maxConcurrentChecks: input.maxConcurrentChecks }
            : {}),
          ...(input.maxProcesses ? { maxProcesses: input.maxProcesses } : {}),
          ...(input.maxFanout ? { maxFanout: input.maxFanout } : {}),
        },
        signal: input.signal,
        runTool: input.runTool ?? qualifiedRunner,
      })
    } finally {
      if (qualifiedScratch) {
        fs.rmSync(qualifiedScratch, { recursive: true, force: true })
      }
    }
  }

  const readVerificationResult = (input: {
    resultId: string
    worktreeScope: string
    sessionId: string
    currentManifestHash?: string
    currentToolchainVersion?: string
  }) => evidenceStore.readAuthorized(input)

  const captureRunAdvisory = (resultId: string): VerificationAdvisoryReference | undefined => {
    const scope = options.resolveAdvisoryScope?.(resultId)
    if (!scope || typeof scope.worktreeScope !== 'string' || !scope.worktreeScope ||
        typeof scope.sessionId !== 'string' || !scope.sessionId ||
        !/^[a-f0-9]{64}$/.test(scope.currentManifestHash ?? '') ||
        typeof scope.currentToolchainVersion !== 'string' || !scope.currentToolchainVersion || scope.currentToolchainVersion.length > 512 ||
        typeof scope.projectRoot !== 'string' || !path.isAbsolute(scope.projectRoot)) return undefined
    const read = evidenceStore.readAuthorized({ resultId, ...scope })
    return read.ok && read.effectiveFreshness === 'fresh' && read.record.result.freshness === 'fresh' &&
      read.record.result.projectRoot === scope.projectRoot
      ? captureAuthorizedVerificationAdvisory(read.record)
      : undefined
  }

  return {
    verifyCandidates,
    captureRunAdvisory,
    readVerificationResult,
    discoverTarget,
    verifyComposite,
    evaluateClaims: evidenceDecisions.evaluate,
    projectClaims: evidenceDecisions.project,
    evidenceJson: evidenceDecisions.json,
  }
}

/**
 * Project a VerificationResult into a compact summary for Fresh Workspaces
 * Problems, Changes, and Workboard surfaces.
 */
export function projectVerificationToWorkspaceSummary(
  result: VerificationResult,
): WorkspaceVerificationProjection {
  let errorCount = 0
  let warningCount = 0
  if (result.payload.kind === 'diagnostics') {
    for (const item of result.payload.items) {
      if (item.severity === 'error') errorCount++
      else if (item.severity === 'warning') warningCount++
    }
  } else if (result.payload.kind === 'executed-cases') {
    errorCount = result.payload.failedCases
  } else if (result.payload.kind === 'compatibility') {
    errorCount = result.payload.breakingChanges.length
  }

  const needsAttention =
    result.outcome !== 'pass' || result.freshness !== 'fresh' || errorCount > 0
  return Object.freeze({
    resultId: result.resultId,
    adapterId: result.adapterId,
    outcome: result.outcome,
    freshness: result.freshness,
    errorCount,
    warningCount,
    needsAttention,
    summary: `${result.adapterId}: ${result.outcome} (${result.freshness}, ${errorCount} errors, ${warningCount} warnings)`,
  })
}
