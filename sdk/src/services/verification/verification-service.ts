import fs from 'node:fs'
import path from 'node:path'

import {
  validateVerificationPlan,
  type VerificationPlan,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'
import type { AuthorityVerifier } from '@codebuff/common/types/evidence-graph'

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
  applyVerifiedCandidate,
  captureInputManifest,
  materializeCandidate,
  type CandidateApplyApproval,
  type CandidatePatchFile,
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
import { executeQualifiedWasmVerification } from './qualified-wasm'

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
  evidenceAuthority?: AuthorityVerifier
  inventory?: readonly VerificationInventoryFile[]
  compositeAdapters?: Readonly<Record<string, CompositeAdapter>>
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
  })
  const evidenceStore = createVerificationEvidenceStore(options.evidenceDir)
  fs.mkdirSync(options.scratchRoot, { recursive: true, mode: 0o700 })
  const scratchRoot = fs.realpathSync(options.scratchRoot)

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
        applyWinner: (
          approval: CandidateApplyApproval,
        ) => ReturnType<typeof applyVerifiedCandidate>
      }
    | { ok: false; reason: string }
  > => {
    const planValid = validateVerificationPlan(input.plan)
    if (!planValid.ok) return { ok: false, reason: planValid.reason }

    const adapter = options.registry.get(input.plan.adapterId)
    if (!adapter) {
      return {
        ok: false,
        reason: `Verification adapter "${input.plan.adapterId}" is not registered.`,
      }
    }

    const captured = captureInputManifest(
      input.plan.projectRoot,
      input.declaredInputs,
    )
    if (!captured.ok) return { ok: false, reason: captured.reason }

    const startedAt = performance.now()
    const evaluations: CandidateEvaluation[] = []
    const stagingRoot = fs.mkdtempSync(path.join(scratchRoot, 'candidates-'))
    const executionRoot = fs.mkdtempSync(path.join(scratchRoot, 'execution-'))
    const materializedById = new Map<
      string,
      ReturnType<typeof materializeCandidate>
    >()

    for (const cand of input.candidates) {
      const scratchDir = fs.mkdtempSync(path.join(stagingRoot, 'candidate-'))
      const staged = materializeCandidate({
        candidateId: cand.candidateId,
        manifest: captured.manifest,
        scratchDir,
        patches: cand.patches,
        protectedPaths: input.protectedPaths,
      })
      materializedById.set(cand.candidateId, staged)
      if (!staged.ok) {
        continue
      }

      const commonExecution = {
        cwd: scratchDir,
        inputRoot: scratchDir,
        scratchDir: executionRoot,
        includeFiles: input.declaredInputs,
        host: options.qualifiedHost,
        effectClass: input.plan.effectClass,
        supportedProfiles: options.supportedProfiles,
        timeoutMs: Math.max(
          1,
          input.plan.budgets.wallClockMs -
            Math.floor(performance.now() - startedAt),
        ),
        maxOutputBytes: input.plan.budgets.maxOutputBytes,
      } as const
      let execRes
      if (input.requiredProfile === 'wasm-sandbox') {
        if (!input.wasm)
          return {
            ok: false,
            reason:
              'Qualified Wasm requires a selected module, its hash, and finite fuel/memory limits.',
          }
        execRes = await executeQualifiedWasmVerification({
          ...commonExecution,
          requiredProfile: 'wasm-sandbox',
          host: options.qualifiedHost!,
          wasm: input.wasm,
        })
      } else {
        if (!input.executable || !input.args)
          return {
            ok: false,
            reason:
              'Native verification requires an explicitly selected executable and literal arguments.',
          }
        execRes = await executeQualifiedVerification({
          ...commonExecution,
          requiredProfile: input.requiredProfile,
          executable: input.executable,
          args: input.args,
        })
      }

      if (execRes.status === 'refused') {
        return { ok: false, reason: execRes.reason }
      }
      if (
        execRes.status !== 'completed' ||
        !execRes.eligibleForPropertyAnalysis
      ) {
        return {
          ok: false,
          reason:
            execRes.notice ??
            `Execution ${execRes.status} is not eligible for property analysis`,
        }
      }

      const decoded = adapter.decodeOutput({
        planId: input.plan.planId,
        projectRoot: input.plan.projectRoot,
        scope: input.plan.targets.join(','),
        inputManifestHash: captured.manifest.manifestHash,
        stdout: execRes.stdout,
        stderr: execRes.stderr,
        exitCode: execRes.exitCode ?? 1,
      })

      evidenceStore.save({
        worktreeScope: input.worktreeScope,
        sessionId: input.sessionId,
        result: decoded,
      })

      const changedBytes = staged.candidate.patches.reduce(
        (sum, p) => sum + p.bytes.length,
        0,
      )
      evaluations.push({
        candidateId: cand.candidateId,
        result: decoded,
        changedBytes,
      })
    }

    const ranking = rankVerificationCandidates(evaluations, {
      expectedManifestHash: captured.manifest.manifestHash,
      requiredConfirmations: input.plan.budgets.repeatConfirmations,
    })

    return {
      ok: true,
      manifestHash: captured.manifest.manifestHash,
      ranking,
      applyWinner: (approval) => {
        const staged = materializedById.get(approval.candidateId)
        if (!staged || !staged.ok) {
          return {
            ok: false,
            code: 'APPROVAL_MISMATCH',
            reason: `Candidate "${approval.candidateId}" is not staged for apply.`,
          }
        }
        return applyVerifiedCandidate({
          manifest: captured.manifest,
          candidate: staged.candidate,
          approval,
        })
      },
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

  return {
    verifyCandidates,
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
