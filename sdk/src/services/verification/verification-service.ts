import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  validateVerificationPlan,
  type VerificationPlan,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'
import type { AuthorityVerifier } from '@codebuff/common/types/evidence-graph'

import { type createVerificationAdapterRegistry } from './adapter-registry'
import { createVerificationArtifactStore } from './artifact-store'
import { executeCompositeVerificationPlan, type CompositeAdapter, type CompositeAdapterContext, type CompositeRunOutcome } from './composite-executor'
import { createEvidenceDecisionService } from './evidence-decision'
import { discoverVerificationTarget, type VerificationInventoryFile } from './target-discovery'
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
  evidenceAuthority?: AuthorityVerifier
  evidenceClock?: () => number
  observeCurrentEvidenceBases?: NonNullable<Parameters<typeof createEvidenceDecisionService>[0]['observeCurrentBasisIds']>
  inventory?: readonly VerificationInventoryFile[]
  compositeAdapters?: Readonly<Record<string, CompositeAdapter>>
}>

/**
 * TV-05 Unified Verification Service.
 * Single host-owned entrypoint backing `verify_project`, `read_verification_result`,
 * `openbuff verify --json`, and `/verify` comparison views across TV-01 through TV-04.
 */
export function createToolchainVerificationService(options: VerificationServiceOptions) {
  const evidenceDecisions = createEvidenceDecisionService({
    authority: options.evidenceAuthority,
    clock: options.evidenceClock,
    observeCurrentBasisIds: options.observeCurrentEvidenceBases,
  })
  const evidenceStore = createVerificationEvidenceStore(options.evidenceDir)

  const verifyCandidates = async (input: {
    plan: VerificationPlan
    worktreeScope: string
    sessionId: string
    declaredInputs: readonly string[]
    protectedPaths?: readonly string[]
    executable: string
    args: readonly string[]
    requiredProfile: IsolationProfileKind
    candidates: readonly { candidateId: string; patches: readonly CandidatePatchFile[] }[]
  }): Promise<
    | {
        ok: true
        manifestHash: string
        ranking: RankedCandidatesResult
        applyWinner: (approval: CandidateApplyApproval) => ReturnType<typeof applyVerifiedCandidate>
      }
    | { ok: false; reason: string }
  > => {
    const planValid = validateVerificationPlan(input.plan)
    if (!planValid.ok) return { ok: false, reason: planValid.reason }

    const adapter = options.registry.get(input.plan.adapterId)
    if (!adapter) {
      return { ok: false, reason: `Verification adapter "${input.plan.adapterId}" is not registered.` }
    }

    const captured = captureInputManifest(input.plan.projectRoot, input.declaredInputs)
    if (!captured.ok) return { ok: false, reason: captured.reason }

    const evaluations: CandidateEvaluation[] = []
    const materializedById = new Map<string, ReturnType<typeof materializeCandidate>>()

    for (const cand of input.candidates) {
      const scratchDir = path.join(options.scratchRoot, `${input.plan.planId}-${cand.candidateId}-${randomUUID()}`)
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

      const execRes = await executeQualifiedVerification({
        executable: input.executable,
        args: input.args,
        cwd: scratchDir,
        scratchDir,
        effectClass: input.plan.effectClass,
        requiredProfile: input.requiredProfile,
        supportedProfiles: options.supportedProfiles,
        timeoutMs: input.plan.budgets.wallClockMs,
        maxOutputBytes: input.plan.budgets.maxOutputBytes,
      })

      if (execRes.status === 'refused') {
        return { ok: false, reason: execRes.reason }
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

      const changedBytes = staged.candidate.patches.reduce((sum, p) => sum + p.bytes.length, 0)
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

  const discoverTarget = (input: Omit<Parameters<typeof discoverVerificationTarget>[0], 'inventory'>) => {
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
    runTool: CompositeAdapterContext['runTool']
  }): Promise<CompositeRunOutcome> => {
    if (!options.compositeAdapters) throw new Error('No reviewed composite adapters are registered by this SDK host.')
    fs.mkdirSync(options.scratchRoot, { recursive: true })
    return executeCompositeVerificationPlan({
      steps: input.steps,
      adapters: options.compositeAdapters,
      artifactStore: createVerificationArtifactStore(options.scratchRoot),
      budgets: {
        wallClockMs: input.wallClockMs ?? 120_000,
        maxOutputBytes: input.maxOutputBytes ?? 64 * 1024,
        ...(input.maxConcurrentChecks ? { maxConcurrentChecks: input.maxConcurrentChecks } : {}),
        ...(input.maxProcesses ? { maxProcesses: input.maxProcesses } : {}),
        ...(input.maxFanout ? { maxFanout: input.maxFanout } : {}),
      },
      signal: input.signal,
      runTool: input.runTool,
    })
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

  const needsAttention = result.outcome !== 'pass' || result.freshness !== 'fresh' || errorCount > 0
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
