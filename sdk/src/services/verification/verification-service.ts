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
import { assertPreparedCargoClosure, assertPreparedCargoSources, decodePreparedCargoExecution, preparedCargoContext } from './cargo-recipe'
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
  createSqliteVerificationEvidenceStore,
  type VerificationAccessScope,
  type VerificationEvidenceStoreOptions,
} from './sqlite-evidence-store'
import {
  compareTwoRevisionResults,
  runTwoRevisionComparison,
} from './two-revision-runner'
import {
  runVerificationSchedule,
} from './verification-scheduler'
import {
  finalizeInvestigationOutcome,
  loadInvestigationSnapshot,
  runBoundedInvestigation,
} from './investigation-engine'
import {
  createVerificationIntelligenceBridge,
  type IntelligenceLearningBridgeOptions,
} from './intelligence-learning-bridge'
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
export function captureCandidateInput(projectRoot: string, declaredInputs: readonly string[], scratchRoot: string, guardSource: boolean): {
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
  /**
   * Default off. Explicit host opt-in to permit guarded TV-03 publication for a
   * prepared compile-only Cargo recipe; callers must still perform fresh live
   * validation and independent review after publication.
   */
  allowCargoCompilerPublication?: boolean
  /** Optional TV-04 SQLite evidence store settings (bounded retention, TTL, artifacts, events). */
  sqliteEvidenceStore?: Omit<VerificationEvidenceStoreOptions, 'storageDir'>
  /** Optional TV-23 intelligence and learning bridge settings (kept outside indexed inputs). */
  intelligenceBridge?: Omit<IntelligenceLearningBridgeOptions, 'storageDir'>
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
  let sqliteStore: ReturnType<typeof createSqliteVerificationEvidenceStore> | undefined
  const getSqliteStore = () => {
    if (!sqliteStore) {
      sqliteStore = createSqliteVerificationEvidenceStore({
        storageDir: options.evidenceDir,
        ...options.sqliteEvidenceStore,
      })
    }
    return sqliteStore
  }
  let intelligenceBridge:
    | ReturnType<typeof createVerificationIntelligenceBridge>
    | undefined
  const getIntelligenceBridge = () => {
    if (!intelligenceBridge) {
      intelligenceBridge = createVerificationIntelligenceBridge({
        storageDir: options.evidenceDir,
        ...options.intelligenceBridge,
      })
    }
    return intelligenceBridge
  }
  fs.mkdirSync(options.scratchRoot, { recursive: true, mode: 0o700 })
  const scratchRoot = fs.realpathSync(options.scratchRoot)
  const qualifiedHost = options.qualifiedHost
  const supportedProfiles = Object.freeze([...options.supportedProfiles])
  const originalCandidateRecipe = options.candidateCompilerRecipe
  const cargoContext = originalCandidateRecipe && preparedCargoContext(originalCandidateRecipe)
  const candidateRecipe = options.candidateCompilerRecipe && Object.freeze({
    ...options.candidateCompilerRecipe,
    args: Object.freeze([...options.candidateCompilerRecipe.args]),
    inputs: Object.freeze([...options.candidateCompilerRecipe.inputs]),
    protectedInputs: Object.freeze({ ...options.candidateCompilerRecipe.protectedInputs }),
    ...(options.candidateCompilerRecipe.supportingToolchain && {
      supportingToolchain: Object.freeze({ ...options.candidateCompilerRecipe.supportingToolchain }),
    }),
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
    signal?: AbortSignal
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
        /** Stored observations from this invocation only; failures confer no gate credit. */
        observations: Readonly<Record<string, VerificationResult>>
        /** Verification ranks a scratch candidate. It grants no live-write authority. */
        applyWinner: (approval: CandidateApplyApproval) => CandidateApplyResult
        /** Separate host-only approval and publication for the exact ranked winner, when supported. */
        publication?: CandidatePublication
      }
    | { ok: false; reason: string; refused?: boolean }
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
    if (!qualifiedHost) return { ok: false, reason: 'Candidate verification requires a registered native host.' }
    if (!candidateRecipe || frozen.requiredProfile !== 'native-sandbox' || frozen.wasm ||
      !admitsCandidateCompilerRecipe({ recipe: candidateRecipe, plan, declaredInputs, executable: frozen.executable, args: frozen.args })) {
      return { ok: false, reason: 'No host-reviewed compiler recipe matches this exact candidate verification plan.' }
    }
    if (candidateRecipe.adapterId === 'rust-cargo-compiler' && (!cargoContext || cargoContext.host !== qualifiedHost)) {
      return { ok: false, reason: 'Cargo compiler verification requires the original prepared recipe and registered host.' }
    }
    if (cargoContext && publicationHost && !options.allowCargoCompilerPublication) {
      return { ok: false, reason: 'Cargo compiler preparation does not authorize live publication.' }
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
      if (cargoContext && originalCandidateRecipe) {
        assertPreparedCargoClosure(originalCandidateRecipe, scratchRoot)
      }
      ;({ manifest, sourceGuard } = captureCandidateInput(plan.projectRoot, declaredInputs, scratchRoot, Boolean(publicationWorkspace)))
      if (cargoContext && manifest.manifestHash !== cargoContext.baselineDigest) {
        return { ok: false, reason: 'Cargo baseline changed while capturing the candidate inputs.' }
      }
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
    const observations: Record<string, VerificationResult> = Object.create(null)
    const claimDecisions: Record<string, CandidateClaimDecision> = Object.create(null)
    const rejected: { candidateId: string; reason: string }[] = []
    const stagingRoot = fs.mkdtempSync(path.join(scratchRoot, 'candidates-'))
    const executionRoot = fs.mkdtempSync(path.join(scratchRoot, 'execution-'))
    let uncertainCleanup = false
    try {
      for (const cand of frozen.candidates) {
        if (frozen.signal?.aborted) return { ok: false, reason: 'Candidate verification cancelled.' }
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
        if (cargoContext && originalCandidateRecipe) {
          try { assertPreparedCargoSources(originalCandidateRecipe, expectedFiles) }
          catch (error) {
            rejected.push({ candidateId: cand.candidateId, reason: error instanceof Error ? error.message : 'Unsupported Cargo source profile.' })
            continue
          }
        }
        const expectedInputDigest = digestQualifiedInputFiles(expectedFiles)
        const execRes = await executeQualifiedVerification({
          cwd: scratchDir,
          inputRoot: scratchDir,
          scratchDir: executionRoot,
          includeFiles: declaredInputs,
          host: qualifiedHost,
          effectClass: plan.effectClass,
          requiredProfile: 'native-sandbox',
          supportedProfiles,
          executable: candidateRecipe.executable,
          args: candidateRecipe.args,
          toolchainIdentity: { executableDigest: candidateRecipe.executableSha256 },
          ...(cargoContext ? { cargoResources: cargoContext.resources } : {}),
          signal: frozen.signal,
          timeoutMs: remaining,
          maxOutputBytes: plan.budgets.maxOutputBytes,
        })
        if (!execRes.cleanupConfirmed) uncertainCleanup = true
        if (execRes.status === 'refused') return { ok: false, refused: true, reason: execRes.reason }
        if (execRes.status !== 'completed' || !execRes.eligibleForPropertyAnalysis) {
          rejected.push({ candidateId: cand.candidateId, reason: execRes.notice ?? `Execution ${execRes.status} is not eligible for property analysis.` })
          if (uncertainCleanup) return { ok: false, reason: 'Qualified process cleanup could not be confirmed.' }
          continue
        }
        const decodingInput = {
          planId: plan.planId,
          projectRoot: plan.projectRoot,
          scope: candidateRecipe.target,
          inputManifestHash: manifest.manifestHash,
          stdout: execRes.stdout,
          stderr: execRes.stderr,
          exitCode: execRes.exitCode ?? 1,
        }
        const observation = cargoContext && originalCandidateRecipe
          ? decodePreparedCargoExecution(originalCandidateRecipe, decodingInput, execRes)
          : adapter.decodeOutput(decodingInput)
        // Freshness comes from the actual eligible immutable-input execution,
        // never from the pure Cargo JSON decoder or a supplied result DTO.
        const decoded = cargoContext ? { ...observation, freshness: 'fresh' as const } : observation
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
        if (stored.ok) observations[cand.candidateId] = result
        if (!decision || !stored.ok) {
          rejected.push({ candidateId: cand.candidateId, reason: !stored.ok ? stored.reason
            : `No canonical passing compiler claim on the exact candidate basis.${cargoContext && decoded.notice ? ` ${decoded.notice.slice(0, 1024)}` : ''}` })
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
      observations: Object.freeze(observations),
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
  }) => {
    const sqliteRead = getSqliteStore().readAuthorized({
      resultId: input.resultId,
      scope: {
        worktreeScope: input.worktreeScope,
        sessionId: input.sessionId,
        purpose: 'inspect',
      },
      currentManifestHash: input.currentManifestHash,
      currentToolchainVersion: input.currentToolchainVersion,
    })
    if (sqliteRead.ok || sqliteRead.code === 'UNAUTHORIZED_SCOPE') {
      return sqliteRead
    }
    return evidenceStore.readAuthorized(input)
  }

  /**
   * TV-05b unified programmatic `verify_project` entrypoint.
   * Accepts a registered adapter/recipe + host-scoped basis and executes the
   * caller-provided registered runner, deduplicating fresh basis-matching results
   * in the SQLite evidence store so readers never trigger duplicate checks unless
   * `forceFresh: true` (e.g. mandatory post-apply live validation).
   */
  const verifyProject = async (input: {
    adapterId: string
    basisHash: string
    toolchainVersion: string
    scope: VerificationAccessScope
    existingResultId?: string
    forceFresh?: boolean
    run: () => Promise<VerificationResult> | VerificationResult
  }): Promise<
    Readonly<{
      result: VerificationResult
      reusedFromStore: boolean
      advisoryOnly: true
    }>
  > => {
    if (!input.forceFresh && input.existingResultId) {
      const existing = getSqliteStore().readAuthorized({
        resultId: input.existingResultId,
        scope: input.scope,
        currentManifestHash: input.basisHash,
        currentToolchainVersion: input.toolchainVersion,
      })
      if (
        existing.ok &&
        existing.effectiveFreshness === 'fresh' &&
        !existing.downgradedForMissingArtifact &&
        existing.record.result.adapterId === input.adapterId
      ) {
        return Object.freeze({
          result: existing.record.result,
          reusedFromStore: true,
          advisoryOnly: true,
        })
      }
    }

    const freshResult = await input.run()
    getSqliteStore().save({
      scope: input.scope,
      result: freshResult,
    })
    return Object.freeze({
      result: freshResult,
      reusedFromStore: false,
      advisoryOnly: true,
    })
  }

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

  const readArtifactWindow = (input: {
    artifactId: string
    scope: VerificationAccessScope
    offsetBytes?: number
    maxBytes?: number
  }) => getSqliteStore().readArtifactWindow(input)

  const readVerificationEvents = (input: {
    scope: VerificationAccessScope
    runId: string
    afterSeq?: number
    limit?: number
  }) => getSqliteStore().readEvents(input)

  const previewEvidenceExport = (input: {
    resultId: string
    scope: VerificationAccessScope
    currentManifestHash?: string
    currentToolchainVersion?: string
  }) => getSqliteStore().previewExport(input)

  const runEvidenceMaintenance = () => getSqliteStore().runMaintenance()

  const close = () => {
    if (sqliteStore) {
      sqliteStore.close()
      sqliteStore = undefined
    }
    if (intelligenceBridge) {
      intelligenceBridge.close()
      intelligenceBridge = undefined
    }
  }

  return {
    verifyProject,
    verifyCandidates,
    captureRunAdvisory,
    readVerificationResult,
    discoverTarget,
    verifyComposite,
    evaluateClaims: evidenceDecisions.evaluate,
    projectClaims: evidenceDecisions.project,
    evidenceJson: evidenceDecisions.json,
    compareTwoRevisions: runTwoRevisionComparison,
    compareTwoRevisionResults,
    runVerificationSchedule,
    runBoundedInvestigation,
    finalizeInvestigationOutcome,
    loadInvestigationSnapshot,
    readArtifactWindow,
    readVerificationEvents,
    previewEvidenceExport,
    runEvidenceMaintenance,
    getSqliteEvidenceStore: getSqliteStore,
    getIntelligenceBridge,
    close,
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
