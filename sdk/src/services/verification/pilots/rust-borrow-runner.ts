import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { getChildProcessEnv } from '../../../env'
import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'
import type {
  FrozenInvestigationBasis,
  HypothesisProposal,
  InvestigationBudgets,
  InvestigationSnapshot,
} from '@codebuff/common/types/verification-investigation'

import {
  captureInputManifest,
  materializeCandidate,
  type CandidatePatchFile,
  type InputManifest,
} from '../candidate-staging'
import { runBoundedInvestigation } from '../investigation-engine'
import { createRustBorrowRepairAdapter } from './rust-borrow-pilot'

export type RustCargoRunOptions = Readonly<{
  crateDir: string
  cargoExecutable?: string
  targetDir: string
  features?: readonly string[]
  noDefaultFeatures?: boolean
  timeoutMs?: number
  offline?: boolean
}>

export type RustPilotInvestigationInput = Readonly<{
  taskId: string
  projectRoot: string
  declaredInputs: readonly string[]
  authorizedPaths: readonly string[]
  protectedPaths: readonly string[]
  scratchRoot: string
  requiredTests: number
  cargoExecutable?: string
  features?: readonly string[]
  noDefaultFeatures?: boolean
  budgets?: Partial<InvestigationBudgets>
  /** Proposal stream (1-3 distinct candidates across up to 2 rounds). */
  proposeRound: (
    round: number,
    basis: FrozenInvestigationBasis,
    newErrorCodes: readonly string[],
  ) => Promise<readonly HypothesisProposal[]>
  stateFilePath?: string
  signal?: AbortSignal
}>

function runCargoCommand(
  mode: 'check' | 'test',
  opts: RustCargoRunOptions,
): { ok: true; stdout: string; stderr: string; exitCode: number; version: string } | { ok: false; reason: string } {
  const cargoBin = opts.cargoExecutable ?? 'cargo'
  let version: string
  try {
    version = execFileSync(cargoBin, ['--version'], {
      encoding: 'utf8',
      timeout: 5_000,
    }).trim()
  } catch {
    return { ok: false, reason: `Cargo executable "${cargoBin}" is unavailable.` }
  }

  const args =
    mode === 'check'
      ? ['check', '--message-format=json', '--target-dir', opts.targetDir]
      : ['test', '--message-format=json', '--target-dir', opts.targetDir]

  if (opts.offline !== false) args.push('--offline')
  if (opts.noDefaultFeatures) args.push('--no-default-features')
  if (opts.features && opts.features.length > 0) {
    args.push('--features', opts.features.join(','))
  }

  try {
    const childEnv = getChildProcessEnv()
    const rustupHome =
      childEnv.RUSTUP_HOME ??
      (childEnv.HOME ? path.join(childEnv.HOME, '.rustup') : undefined)
    const stdout = execFileSync(cargoBin, args, {
      cwd: opts.crateDir,
      encoding: 'utf8',
      timeout: opts.timeoutMs ?? 60_000,
      env: {
        PATH: childEnv.PATH ?? '/usr/bin:/bin',
        HOME: opts.targetDir,
        CARGO_HOME: path.join(opts.targetDir, 'cargo-home'),
        ...(rustupHome ? { RUSTUP_HOME: rustupHome } : {}),
        CARGO_TERM_COLOR: 'never',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, stdout, stderr: '', exitCode: 0, version }
  } catch (error) {
    const err = error as {
      status?: number | null
      stdout?: string | Buffer
      stderr?: string | Buffer
      code?: string
    }
    if (err.code === 'ENOENT') {
      return { ok: false, reason: `Cargo executable "${cargoBin}" is unavailable.` }
    }
    const stdout = typeof err.stdout === 'string' ? err.stdout : err.stdout?.toString('utf8') ?? ''
    const stderr = typeof err.stderr === 'string' ? err.stderr : err.stderr?.toString('utf8') ?? ''
    return {
      ok: true,
      stdout,
      stderr,
      exitCode: typeof err.status === 'number' ? err.status : 1,
      version,
    }
  }
}

function unavailableResult(
  planId: string,
  projectRoot: string,
  manifestHash: string,
  reason: string,
): VerificationResult {
  return Object.freeze({
    schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
    resultId: `rust-unavail-${Date.now()}`,
    planId,
    adapterId: 'rust-borrow-pilot',
    adapterVersion: '1.0.0',
    toolchainVersion: 'unavailable',
    projectRoot,
    scope: 'Cargo.toml',
    inputManifestHash: manifestHash,
    outcome: 'unavailable',
    freshness: 'fresh',
    claimKind: 'observation',
    parserComplete: false,
    payload: Object.freeze({ kind: 'diagnostics' as const, items: Object.freeze([]), truncated: false }),
    evidenceRefs: Object.freeze([]),
    notice: reason,
  })
}

function evaluateRustTree(input: {
  mode: 'check' | 'test'
  treeDir: string
  targetDir: string
  projectRoot: string
  manifestHash: string
  planId: string
  requiredTests: number
  cargoExecutable?: string
  features?: readonly string[]
  noDefaultFeatures?: boolean
}): VerificationResult {
  const exec = runCargoCommand(input.mode, {
    crateDir: input.treeDir,
    targetDir: input.targetDir,
    cargoExecutable: input.cargoExecutable,
    features: input.features,
    noDefaultFeatures: input.noDefaultFeatures,
    offline: true,
  })
  if (!exec.ok) {
    return unavailableResult(input.planId, input.projectRoot, input.manifestHash, exec.reason)
  }
  const adapter = createRustBorrowRepairAdapter({
    requiredTests: input.mode === 'test' ? input.requiredTests : 0,
    toolchainVersion: exec.version,
  })
  const decoded = adapter.decodeOutput({
    planId: input.planId,
    projectRoot: input.projectRoot,
    scope: 'Cargo.toml',
    inputManifestHash: input.manifestHash,
    stdout: exec.stdout,
    stderr: exec.stderr,
    exitCode: exec.exitCode,
  })
  return decoded
}

/**
 * TV-06 end-to-end Rust borrow-repair pilot wired into TV-22 bounded investigation.
 * Stages each candidate into its own private scratch copy from the immutable InputManifest,
 * runs `cargo check --message-format=json --offline` first (cheap) and JSON Cargo tests
 * on survivors (expensive), enforcing observed test counts and keeping the live checkout untouched.
 * Trusted local fixture only: private directories are not process confinement. Cargo/build scripts
 * execute on the host; this runner supplies neither qualified-execution authority nor live credit.
 */
export async function runRustBorrowRepairPilot(
  input: RustPilotInvestigationInput,
): Promise<
  | { ok: true; snapshot: InvestigationSnapshot; manifest: InputManifest }
  | { ok: false; reason: string }
> {
  if (!Number.isSafeInteger(input.requiredTests) || input.requiredTests < 1 || input.requiredTests > 10_000) {
    return { ok: false, reason: 'requiredTests must be an integer between 1 and 10000.' }
  }
  const captured = captureInputManifest(input.projectRoot, input.declaredInputs)
  if (!captured.ok) return { ok: false, reason: captured.reason }
  const manifest = captured.manifest

  fs.mkdirSync(input.scratchRoot, { recursive: true, mode: 0o700 })
  const runRoot = fs.mkdtempSync(path.join(input.scratchRoot, 'tv06-rust-'))
  // Output directories are siblings of pinned trees, never shared across revisions.
  const createTargetDir = () => fs.mkdtempSync(path.join(runRoot, 'build-'))

  const basis: FrozenInvestigationBasis = {
    taskId: input.taskId,
    projectRoot: manifest.projectRoot,
    basisId: manifest.manifestHash,
    manifestHash: manifest.manifestHash,
    requiredChecks: ['cargo-check', 'cargo-test'],
    protectedOraclePaths: input.protectedPaths,
    authorizedPaths: input.authorizedPaths,
    objective: {
      primary: 'pass-required-checks',
      tieBreakers: ['smallest-diff'],
      surfaceTies: false,
    },
    assumptions: [
      'Single Cargo package offline check + test',
      'Trusted local fixture only; no process confinement or qualified/live execution credit.',
      'Delegation limitation: shared engine charges proposal rounds, not actual editor delegations.',
      `Features: ${(input.features ?? []).join(',') || 'default'}`,
    ],
  }

  const budgets: InvestigationBudgets = {
    maxRounds: Math.min(2, input.budgets?.maxRounds ?? 2),
    maxCandidates: Math.min(3, input.budgets?.maxCandidates ?? 3),
    // Engine currently charges proposal rounds, not actual editor delegations. Keep the
    // existing ceiling; this is NOT enforcement of a two-editor-delegation budget.
    maxDelegations: Math.min(2, input.budgets?.maxDelegations ?? 2),
    maxProcesses: input.budgets?.maxProcesses ?? 16,
    wallClockMs: input.budgets?.wallClockMs ?? 120_000,
    repeatConfirmations: input.budgets?.repeatConfirmations ?? 1,
  }

  const candidateDirs = new Map<string, { treeDir: string; targetDir: string }>()

  const ensureCandidateDir = (proposalId: string, patches: readonly CandidatePatchFile[]) => {
    const existing = candidateDirs.get(proposalId)
    if (existing) return existing
    const dir = fs.mkdtempSync(path.join(runRoot, 'cand-'))
    const staged = materializeCandidate({
      candidateId: proposalId,
      manifest,
      scratchDir: dir,
      patches,
      protectedPaths: input.protectedPaths,
    })
    if (!staged.ok) {
      throw new Error(staged.reason)
    }
    const dirs = { treeDir: dir, targetDir: createTargetDir() }
    candidateDirs.set(proposalId, dirs)
    return dirs
  }

  try {
    const snapshot = await runBoundedInvestigation({
      basis,
      budgets,
      stateFilePath: input.stateFilePath,
      signal: input.signal,
      reproduceBaseline: async () => {
        const baseDir = fs.mkdtempSync(path.join(runRoot, 'baseline-'))
        const staged = materializeCandidate({
          candidateId: 'baseline',
          manifest,
          scratchDir: baseDir,
          patches: [],
        })
        if (!staged.ok) {
          return unavailableResult('tv06-base', manifest.projectRoot, manifest.manifestHash, staged.reason)
        }
        return evaluateRustTree({
          mode: 'check',
          treeDir: baseDir,
          targetDir: createTargetDir(),
          projectRoot: manifest.projectRoot,
          manifestHash: manifest.manifestHash,
          planId: 'tv06-baseline',
          requiredTests: input.requiredTests,
          cargoExecutable: input.cargoExecutable,
          features: input.features,
          noDefaultFeatures: input.noDefaultFeatures,
        })
      },
      proposeRound: async (ctx) => {
        const codes = ctx.newDiagnosticsFromLastRound
          .map((d) => d.code)
          .filter((c): c is string => Boolean(c))
        return input.proposeRound(ctx.round, ctx.basis, codes)
      },
      runCheapCheck: async ({ proposal }) => {
        const dir = ensureCandidateDir(
          proposal.proposalId,
          proposal.edits.map((e) => ({ relativePath: e.path, content: e.replacement })),
        )
        const result = evaluateRustTree({
          mode: 'check',
          treeDir: dir.treeDir,
          targetDir: dir.targetDir,
          projectRoot: manifest.projectRoot,
          manifestHash: manifest.manifestHash,
          planId: `tv06-check-${proposal.proposalId}`,
          requiredTests: 0,
          cargoExecutable: input.cargoExecutable,
          features: input.features,
          noDefaultFeatures: input.noDefaultFeatures,
        })
        return { result }
      },
      runExpensiveCheck: async ({ proposal }) => {
        const dir = ensureCandidateDir(
          proposal.proposalId,
          proposal.edits.map((e) => ({ relativePath: e.path, content: e.replacement })),
        )
        const result = evaluateRustTree({
          mode: 'test',
          treeDir: dir.treeDir,
          targetDir: dir.targetDir,
          projectRoot: manifest.projectRoot,
          manifestHash: manifest.manifestHash,
          planId: `tv06-test-${proposal.proposalId}`,
          requiredTests: input.requiredTests,
          cargoExecutable: input.cargoExecutable,
          features: input.features,
          noDefaultFeatures: input.noDefaultFeatures,
        })
        return { result }
      },
    })

    return { ok: true, snapshot, manifest }
  } finally {
    fs.rmSync(runRoot, { recursive: true, force: true })
  }
}
