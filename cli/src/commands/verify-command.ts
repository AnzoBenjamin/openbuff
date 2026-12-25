import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  VERIFICATION_TARGET_LIST,
  type VerificationTargetOperation,
} from '@codebuff/common/util/verification-targets'
import type {
  LocalVerificationDiscovery,
  VerificationAccessScope,
} from '@openbuff/sdk'

import { getCurrentChatId, getProjectRoot } from '../project-files'
import type { ContentBlock } from '../types/chat'

/**
 * Stable documented CLI exit codes for `openbuff verify` (TV-05b):
 * - 0: satisfied (fresh passing result or selected discovery owner)
 * - 1: failed (verification executed and reported a property failure)
 * - 2: unavailable / incomplete (missing tool/record, stale, inconclusive, or downgraded)
 * - 3: refused / ambiguous (scope/policy refusal or ambiguous ownership)
 * - 4: invalid request (invalid flags, path, or malformed input)
 * - 130: cancelled
 */
export const VERIFY_CLI_EXIT_CODES = Object.freeze({
  satisfied: 0,
  failed: 1,
  incomplete: 2,
  unavailable: 2,
  refused: 3,
  ambiguous: 3,
  invalid: 4,
  cancelled: 130,
} as const)

export type VerifyInspectStatus =
  | 'satisfied'
  | 'failed'
  | 'incomplete'
  | 'unavailable'
  | 'refused'
  | 'cancelled'
  | 'invalid'

export type VerifyInspectArgs = Readonly<{
  resultId: string
  evidenceDir: string
  worktreeScope: string
  sessionId: string
  currentManifestHash?: string
  currentToolchainVersion?: string
  json: boolean
}>

export type VerifyCheckArgs = Readonly<{
  profile: 'ts-public-api' | 'hdl-vcd' | 'polyglot-order' | 'polyglot-abi'
  projectRoot?: string
  baselinePath?: string
  candidatePath?: string
  packageName?: string
  evidenceDir?: string
  worktreeScope?: string
  sessionId?: string
  json: boolean
}>

export type VerifyCompareArgs = Readonly<{
  baselineResultId: string
  candidateResultId: string
  evidenceDir: string
  worktreeScope: string
  sessionId: string
  json: boolean
}>

export type VerifyInvestigateArgs = Readonly<{
  specPath: string
  evidenceDir?: string
  worktreeScope?: string
  sessionId?: string
  json: boolean
}>

export type VerifyOperationReport = Readonly<{
  schemaVersion: 1
  operation: 'check' | 'compare' | 'investigate'
  status: VerifyInspectStatus
  exitCode: number
  profile?: string
  resultId?: string
  outcome?: string
  summary: string
  details?: Readonly<Record<string, unknown>>
  nextActions: readonly string[]
  executed: boolean
  advisoryOnly: true
}>

export type VerifyInspectReport = Readonly<{
  schemaVersion: 1
  operation: 'inspect'
  status: VerifyInspectStatus
  exitCode: number
  resultId: string
  adapterId?: string
  outcome?: string
  effectiveFreshness?: string
  claimKind?: string
  imported?: boolean
  downgradedForMissingArtifact?: boolean
  immutableBasis?: Readonly<{
    inputManifestHash: string
    inputClosureHash?: string
    policyHash?: string
    toolchainVersion: string
  }>
  coverage?: Readonly<{
    parserComplete: boolean
    missingArtifacts: readonly string[]
  }>
  redactedEvidenceLinks: readonly Readonly<{
    artifactId: string
    kind: string
    sha256: string
    byteLength: number
    state: string
  }>[]
  nextActions: readonly string[]
  reason?: string
  /** Opening a verification result never executes tools or modifies files. */
  executed: false
  advisoryOnly: true
}>

const VALID_OPERATIONS: ReadonlySet<string> = new Set(
  VERIFICATION_TARGET_LIST.flatMap((t) => t.operations),
)

const sanitizeDisplay = (value: string) =>
  JSON.stringify(value.replace(/\p{Cf}/gu, '\uFFFD'))

/**
 * Pure read-only inspection of one recorded TV-04 SQLite verification result.
 * Never executes project tools, never mutates the workspace, and never grants apply authority.
 */
export async function inspectVerificationResult(
  args: Omit<VerifyInspectArgs, 'json'>,
  deps: {
    openStore?: typeof import('@openbuff/sdk').createSqliteVerificationEvidenceStore
  } = {},
): Promise<VerifyInspectReport> {
  if (
    !args.resultId.trim() ||
    !args.evidenceDir.trim() ||
    !args.worktreeScope.trim() ||
    !args.sessionId.trim() ||
    args.evidenceDir.includes('\0')
  ) {
    return Object.freeze({
      schemaVersion: 1,
      operation: 'inspect',
      status: 'invalid',
      exitCode: VERIFY_CLI_EXIT_CODES.invalid,
      resultId: args.resultId,
      redactedEvidenceLinks: Object.freeze([]),
      nextActions: Object.freeze(['Provide valid resultId, evidenceDir, worktreeScope, and sessionId.']),
      reason: 'Missing or invalid verification inspection parameters.',
      executed: false,
      advisoryOnly: true,
    })
  }

  const dbFile = path.join(args.evidenceDir, 'evidence-store.sqlite')
  if (!fs.existsSync(dbFile)) {
    return Object.freeze({
      schemaVersion: 1,
      operation: 'inspect',
      status: 'unavailable',
      exitCode: VERIFY_CLI_EXIT_CODES.unavailable,
      resultId: args.resultId,
      redactedEvidenceLinks: Object.freeze([]),
      nextActions: Object.freeze(['Run a verification check first to populate the evidence store.']),
      reason: 'No verification evidence store exists at the requested directory.',
      executed: false,
      advisoryOnly: true,
    })
  }

  const openStore =
    deps.openStore ?? (await import('@openbuff/sdk')).createSqliteVerificationEvidenceStore
  const store = openStore({ storageDir: args.evidenceDir })
  try {
    const scope: VerificationAccessScope = {
      worktreeScope: args.worktreeScope,
      sessionId: args.sessionId,
      purpose: 'inspect',
    }
    const read = store.readAuthorized({
      resultId: args.resultId,
      scope,
      ...(args.currentManifestHash ? { currentManifestHash: args.currentManifestHash } : {}),
      ...(args.currentToolchainVersion
        ? { currentToolchainVersion: args.currentToolchainVersion }
        : {}),
    })

    if (!read.ok) {
      const status: VerifyInspectStatus =
        read.code === 'UNAUTHORIZED_SCOPE' ? 'refused' : 'unavailable'
      return Object.freeze({
        schemaVersion: 1,
        operation: 'inspect',
        status,
        exitCode: VERIFY_CLI_EXIT_CODES[status],
        resultId: args.resultId,
        redactedEvidenceLinks: Object.freeze([]),
        nextActions: Object.freeze(
          status === 'refused'
            ? ['Verify active worktreeScope and sessionId; result IDs are scoped and non-transferable.']
            : ['Re-run verification to record fresh evidence.'],
        ),
        reason: read.reason,
        executed: false,
        advisoryOnly: true,
      })
    }

    const { record, effectiveFreshness, artifacts, downgradedForMissingArtifact } = read
    const outcome = record.result.outcome

    let status: VerifyInspectStatus
    if (outcome === 'cancelled') {
      status = 'cancelled'
    } else if (outcome === 'refused') {
      status = 'refused'
    } else if (outcome === 'fail') {
      status = 'failed'
    } else if (
      downgradedForMissingArtifact ||
      effectiveFreshness !== 'fresh' ||
      outcome !== 'pass' ||
      !record.result.parserComplete
    ) {
      status = 'incomplete'
    } else {
      status = 'satisfied'
    }

    const nextActions: string[] = []
    if (status === 'satisfied') {
      nextActions.push(
        'Advisory result only. Applying any candidate patch requires separate host approval and fresh live validation.',
      )
    } else if (effectiveFreshness === 'stale') {
      nextActions.push('Basis or toolchain changed; re-run verification against the current snapshot.')
    } else if (downgradedForMissingArtifact) {
      nextActions.push('Referenced artifact is missing or tombstoned; re-run verification for full credit.')
    } else if (status === 'failed') {
      nextActions.push('Inspect diagnostics or artifacts and propose a scoped repair candidate.')
    }

    return Object.freeze({
      schemaVersion: 1,
      operation: 'inspect',
      status,
      exitCode: VERIFY_CLI_EXIT_CODES[status],
      resultId: record.result.resultId,
      adapterId: record.result.adapterId,
      outcome,
      effectiveFreshness,
      claimKind: record.result.claimKind,
      imported: record.imported,
      downgradedForMissingArtifact,
      immutableBasis: Object.freeze({
        inputManifestHash: record.result.inputManifestHash,
        ...(record.inputClosureHash ? { inputClosureHash: record.inputClosureHash } : {}),
        ...(record.policyHash ? { policyHash: record.policyHash } : {}),
        toolchainVersion: record.result.toolchainVersion,
      }),
      coverage: Object.freeze({
        parserComplete: record.result.parserComplete,
        missingArtifacts: record.missingArtifacts,
      }),
      redactedEvidenceLinks: Object.freeze(
        artifacts.map((a) =>
          Object.freeze({
            artifactId: a.artifactId,
            kind: a.kind,
            sha256: a.sha256,
            byteLength: a.byteLength,
            state: a.state,
          }),
        ),
      ),
      nextActions: Object.freeze(nextActions),
      ...(record.result.notice ? { reason: record.result.notice } : {}),
      executed: false,
      advisoryOnly: true,
    })
  } finally {
    store.close()
  }
}

export function formatVerifyInspectHuman(report: VerifyInspectReport): string {
  const lines = [
    `Verification inspection: ${report.status} (exit ${report.exitCode})`,
    `Result: ${sanitizeDisplay(report.resultId)}`,
    ...(report.adapterId ? [`Adapter: ${report.adapterId}`] : []),
    ...(report.outcome
      ? [`Outcome: ${report.outcome} (${report.effectiveFreshness ?? 'unknown'}, ${report.claimKind ?? 'observation'})`]
      : []),
    ...(report.immutableBasis
      ? [`Basis: manifest=${report.immutableBasis.inputManifestHash.slice(0, 12)}… toolchain=${report.immutableBasis.toolchainVersion}`]
      : []),
    ...(report.redactedEvidenceLinks.length > 0
      ? [
          `Evidence links (${report.redactedEvidenceLinks.length}):`,
          ...report.redactedEvidenceLinks.map(
            (l) => `  - ${l.artifactId} [${l.kind}] ${l.state} (${l.byteLength} B, sha256:${l.sha256.slice(0, 12)}…)`,
          ),
        ]
      : []),
    ...(report.reason ? [`Detail: ${report.reason}`] : []),
    ...report.nextActions.map((a) => `Next: ${a}`),
    'Read-only inspection. No tools executed and no files modified.',
  ]
  return lines.join('\n')
}

export async function runVerifyInspectCommand(
  args: VerifyInspectArgs,
  deps: {
    write?: (value: string) => void
    openStore?: typeof import('@openbuff/sdk').createSqliteVerificationEvidenceStore
  } = {},
): Promise<number> {
  const report = await inspectVerificationResult(args, { openStore: deps.openStore })
  const output = args.json ? JSON.stringify(report) : formatVerifyInspectHuman(report)
  ;(deps.write ?? ((text) => process.stdout.write(text)))(`${output}\n`)
  return report.exitCode
}

export function formatVerifyOperationHuman(report: VerifyOperationReport): string {
  const lines = [
    `Verification ${report.operation}: ${report.status} (exit ${report.exitCode})`,
    ...(report.profile ? [`Profile: ${report.profile}`] : []),
    ...(report.resultId ? [`Result: ${sanitizeDisplay(report.resultId)}`] : []),
    ...(report.outcome ? [`Outcome: ${report.outcome}`] : []),
    `Summary: ${report.summary}`,
    ...report.nextActions.map((a) => `Next: ${a}`),
    report.executed
      ? 'Advisory check only. No live files were modified and no apply authority was granted.'
      : 'Read-only operation. No project tools executed and no files modified.',
  ]
  return lines.join('\n')
}

function outcomeToCliStatus(outcome: string): VerifyInspectStatus {
  switch (outcome) {
    case 'pass':
      return 'satisfied'
    case 'fail':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    case 'refused':
      return 'refused'
    case 'unavailable':
      return 'unavailable'
    default:
      return 'incomplete'
  }
}

/**
 * TV-05b model-free `openbuff verify check` command over registered pilot runners.
 * Always advisory; never modifies the checkout or grants apply authority.
 */
export async function executeVerifyCheck(
  args: Omit<VerifyCheckArgs, 'json'>,
): Promise<VerifyOperationReport> {
  const projectRoot = path.resolve(args.projectRoot ?? process.cwd())
  const sdk = await import('@openbuff/sdk')

  const persistIfConfigured = (
    result: import('@codebuff/common/types/toolchain-verification').VerificationResult,
  ) => {
    if (!args.evidenceDir) return
    const store = sdk.createSqliteVerificationEvidenceStore({
      storageDir: path.resolve(projectRoot, args.evidenceDir),
    })
    const hostPlatform = `${os.platform()}-${os.arch()}`
    const policyHash = createHash('sha256')
      .update(
        JSON.stringify({
          adapterId: result.adapterId,
          adapterVersion: result.adapterVersion,
          scope: result.scope,
          toolchainVersion: result.toolchainVersion,
          hostPlatform,
        }),
      )
      .digest('hex')
    try {
      store.save({
        scope: {
          worktreeScope: args.worktreeScope ?? projectRoot,
          sessionId: args.sessionId ?? 'cli-verify',
          purpose: 'verify',
        },
        policyHash,
        inputClosureHash: hostPlatform,
        result,
      })
    } finally {
      store.close()
    }
  }

  if (args.profile === 'ts-public-api') {
    if (!args.baselinePath || !args.candidatePath) {
      return Object.freeze({
        schemaVersion: 1,
        operation: 'check',
        status: 'invalid',
        exitCode: VERIFY_CLI_EXIT_CODES.invalid,
        profile: args.profile,
        summary: 'ts-public-api check requires --baseline <path> and --candidate <path>.',
        nextActions: Object.freeze(['Pass both --baseline and --candidate TypeScript entry or .d.ts paths.']),
        executed: false,
        advisoryOnly: true,
      })
    }
    const out = sdk.runTsPublicApiPilot({
      planId: 'cli-verify-check-ts-api',
      projectRoot,
      packageName: args.packageName ?? 'target-package',
      baselineEntryPath: args.baselinePath,
      candidateEntryPath: args.candidatePath,
      consumers: [],
    })
    persistIfConfigured(out.result)
    const status = outcomeToCliStatus(out.result.outcome)
    return Object.freeze({
      schemaVersion: 1,
      operation: 'check',
      status,
      exitCode: VERIFY_CLI_EXIT_CODES[status],
      profile: args.profile,
      resultId: out.result.resultId,
      outcome: out.result.outcome,
      summary: out.result.notice ?? `TypeScript public API check ${out.result.outcome}.`,
      details: Object.freeze({
        recommendedSemver: out.recommendedSemver,
        baselineExportCount: out.baselineExports.length,
        candidateExportCount: out.candidateExports.length,
        pinnedCompilerVersion: out.pinnedCompilerVersion,
      }),
      nextActions: Object.freeze([
        status === 'satisfied'
          ? 'Advisory check satisfied; live publication still requires separate approval.'
          : 'Inspect breaking API symbols before publishing.',
      ]),
      executed: true,
      advisoryOnly: true,
    })
  }

  if (args.profile === 'hdl-vcd') {
    if (!args.baselinePath || !args.candidatePath) {
      return Object.freeze({
        schemaVersion: 1,
        operation: 'check',
        status: 'invalid',
        exitCode: VERIFY_CLI_EXIT_CODES.invalid,
        profile: args.profile,
        summary: 'hdl-vcd check requires --baseline <vcd-path> and --candidate <vcd-path>.',
        nextActions: Object.freeze(['Provide baseline and candidate VCD file paths.']),
        executed: false,
        advisoryOnly: true,
      })
    }
    const baseAbs = path.resolve(projectRoot, args.baselinePath)
    const candAbs = path.resolve(projectRoot, args.candidatePath)
    if (!fs.existsSync(baseAbs) || !fs.existsSync(candAbs)) {
      return Object.freeze({
        schemaVersion: 1,
        operation: 'check',
        status: 'unavailable',
        exitCode: VERIFY_CLI_EXIT_CODES.unavailable,
        profile: args.profile,
        summary: 'Baseline or candidate VCD file does not exist.',
        nextActions: Object.freeze(['Verify both VCD paths exist before re-running.']),
        executed: false,
        advisoryOnly: true,
      })
    }
    const baselineVcd = fs.readFileSync(baseAbs, 'utf8')
    const candidateVcd = fs.readFileSync(candAbs, 'utf8')
    const parsedBase = sdk.parseVcdWaveform(baselineVcd)
    const signals = Object.values(parsedBase.signals)
    const out = sdk.runHdlVcdPilot({
      planId: 'cli-verify-check-hdl-vcd',
      projectRoot,
      scope: args.candidatePath,
      baselineVcd,
      candidateVcd,
      policy: { selectedSignals: signals },
    })
    persistIfConfigured(out.result)
    const status = outcomeToCliStatus(out.result.outcome)
    return Object.freeze({
      schemaVersion: 1,
      operation: 'check',
      status,
      exitCode: VERIFY_CLI_EXIT_CODES[status],
      profile: args.profile,
      resultId: out.result.resultId,
      outcome: out.result.outcome,
      summary: out.result.notice ?? `HDL VCD comparison ${out.result.outcome}.`,
      details: Object.freeze({ divergence: out.divergence }),
      nextActions: Object.freeze(['Read-only VCD observation; opening recordings executes zero code.']),
      executed: false,
      advisoryOnly: true,
    })
  }

  if (args.profile === 'polyglot-order') {
    const report = await sdk.runOrderContractPilot({
      fixtureRoot: projectRoot,
      requireBackwardCompatibility: true,
    })
    persistIfConfigured(report.result)
    const status = outcomeToCliStatus(report.result.outcome)
    return Object.freeze({
      schemaVersion: 1,
      operation: 'check',
      status,
      exitCode: VERIFY_CLI_EXIT_CODES[status],
      profile: args.profile,
      resultId: report.result.resultId,
      outcome: report.result.outcome,
      summary: report.result.notice ?? `Polyglot order-contract check ${report.result.outcome}.`,
      details: Object.freeze({
        discoveryComplete: report.discoveryComplete,
        tsClientTypechecked: report.tsClientTypechecked,
        matrixCells: report.matrix.length,
      }),
      nextActions: Object.freeze(['Review contract matrix cells and boundary digests.']),
      executed: true,
      advisoryOnly: true,
    })
  }

  if (args.profile === 'polyglot-abi') {
    const report = sdk.runCPythonAbiPilot({
      fixtureRoot: projectRoot,
      producerVersion: 2,
      consumerExpectedVersion: 2,
    })
    persistIfConfigured(report.result)
    const status = outcomeToCliStatus(report.result.outcome)
    return Object.freeze({
      schemaVersion: 1,
      operation: 'check',
      status,
      exitCode: VERIFY_CLI_EXIT_CODES[status],
      profile: args.profile,
      resultId: report.result.resultId,
      outcome: report.result.outcome,
      summary: report.result.notice ?? `Polyglot C/Python ABI check ${report.result.outcome}.`,
      details: Object.freeze({
        digestMatched: report.digestMatched,
        producedBinarySha256: report.producedBinarySha256,
      }),
      nextActions: Object.freeze(['Verify loaded binary SHA-256 matches producer artifact.']),
      executed: true,
      advisoryOnly: true,
    })
  }

  return Object.freeze({
    schemaVersion: 1,
    operation: 'check',
    status: 'invalid',
    exitCode: VERIFY_CLI_EXIT_CODES.invalid,
    summary: `Unsupported check profile "${String(args.profile)}".`,
    nextActions: Object.freeze(['Use one of: ts-public-api, hdl-vcd, polyglot-order, polyglot-abi.']),
    executed: false,
    advisoryOnly: true,
  })
}

export async function runVerifyCheckCommand(
  args: VerifyCheckArgs,
  deps: { write?: (value: string) => void } = {},
): Promise<number> {
  const report = await executeVerifyCheck(args)
  const output = args.json ? JSON.stringify(report) : formatVerifyOperationHuman(report)
  ;(deps.write ?? ((text) => process.stdout.write(text)))(`${output}\n`)
  return report.exitCode
}

/**
 * TV-05b read-only `openbuff verify compare` over two recorded SQLite evidence results.
 * Never executes tools; compares persisted baseline vs candidate results under scope check.
 */
export async function executeVerifyCompare(
  args: Omit<VerifyCompareArgs, 'json'>,
  deps: {
    openStore?: typeof import('@openbuff/sdk').createSqliteVerificationEvidenceStore
  } = {},
): Promise<VerifyOperationReport> {
  if (
    !args.baselineResultId.trim() ||
    !args.candidateResultId.trim() ||
    !args.evidenceDir.trim() ||
    !args.worktreeScope.trim() ||
    !args.sessionId.trim()
  ) {
    return Object.freeze({
      schemaVersion: 1,
      operation: 'compare',
      status: 'invalid',
      exitCode: VERIFY_CLI_EXIT_CODES.invalid,
      summary: 'Missing required comparison parameters.',
      nextActions: Object.freeze(['Provide baselineResultId, candidateResultId, evidenceDir, worktreeScope, and sessionId.']),
      executed: false,
      advisoryOnly: true,
    })
  }

  const dbFile = path.join(args.evidenceDir, 'evidence-store.sqlite')
  if (!fs.existsSync(dbFile)) {
    return Object.freeze({
      schemaVersion: 1,
      operation: 'compare',
      status: 'unavailable',
      exitCode: VERIFY_CLI_EXIT_CODES.unavailable,
      summary: 'No verification evidence store exists at the requested directory.',
      nextActions: Object.freeze(['Run verification checks first to persist baseline and candidate results.']),
      executed: false,
      advisoryOnly: true,
    })
  }

  const sdk = await import('@openbuff/sdk')
  const openStore = deps.openStore ?? sdk.createSqliteVerificationEvidenceStore
  const store = openStore({ storageDir: args.evidenceDir })
  try {
    const scope: VerificationAccessScope = {
      worktreeScope: args.worktreeScope,
      sessionId: args.sessionId,
      purpose: 'compare',
    }
    const baseRead = store.readAuthorized({ resultId: args.baselineResultId, scope })
    const candRead = store.readAuthorized({ resultId: args.candidateResultId, scope })

    if (!baseRead.ok || !candRead.ok) {
      const refused =
        (!baseRead.ok && baseRead.code === 'UNAUTHORIZED_SCOPE') ||
        (!candRead.ok && candRead.code === 'UNAUTHORIZED_SCOPE')
      const status: VerifyInspectStatus = refused ? 'refused' : 'unavailable'
      return Object.freeze({
        schemaVersion: 1,
        operation: 'compare',
        status,
        exitCode: VERIFY_CLI_EXIT_CODES[status],
        summary: refused
          ? 'Scope authorization refused for baseline or candidate result.'
          : 'Baseline or candidate result was not found in the evidence store.',
        nextActions: Object.freeze(['Verify worktreeScope, sessionId, and recorded result IDs.']),
        executed: false,
        advisoryOnly: true,
      })
    }

    const baseRes = baseRead.record.result
    const candRes = candRead.record.result
    const comparison = sdk.compareTwoRevisionResults({
      baseline: baseRes,
      candidate: candRes,
      baselineIdentity: {
        revisionId: args.baselineResultId,
        manifestHash: baseRes.inputManifestHash,
        configurationDigest: baseRead.record.policyHash,
        environmentDigest: baseRes.toolchainVersion,
        platformId: baseRead.record.inputClosureHash,
      },
      candidateIdentity: {
        revisionId: args.candidateResultId,
        manifestHash: candRes.inputManifestHash,
        configurationDigest: candRead.record.policyHash,
        environmentDigest: candRes.toolchainVersion,
        platformId: candRead.record.inputClosureHash,
      },
    })

    let verdict: string
    let status: VerifyInspectStatus
    if (!comparison.comparable) {
      verdict = 'incomparable'
      status = 'incomplete'
    } else if (baseRes.outcome === 'fail' && candRes.outcome === 'pass') {
      verdict = 'improved'
      status = 'satisfied'
    } else if (baseRes.outcome === 'pass' && candRes.outcome === 'pass') {
      verdict = 'unchanged-pass'
      status = 'satisfied'
    } else if (baseRes.outcome === 'pass' && candRes.outcome === 'fail') {
      verdict = 'regressed'
      status = 'failed'
    } else {
      verdict = 'unchanged-fail'
      status = 'failed'
    }

    const summary = comparison.comparable
      ? `Comparison verdict: ${verdict} (baseline=${baseRes.outcome}, candidate=${candRes.outcome}).`
      : (comparison.reason ?? 'Revisions are not comparable.')

    return Object.freeze({
      schemaVersion: 1,
      operation: 'compare',
      status,
      exitCode: VERIFY_CLI_EXIT_CODES[status],
      resultId: `${args.baselineResultId}..${args.candidateResultId}`,
      outcome: verdict,
      summary,
      details: Object.freeze({
        verdict,
        baselineOutcome: baseRes.outcome,
        candidateOutcome: candRes.outcome,
        comparable: comparison.comparable,
        ...(comparison.compatibilityDelta
          ? { compatibilityDelta: comparison.compatibilityDelta }
          : {}),
        ...(comparison.caseDelta ? { caseDelta: comparison.caseDelta } : {}),
      }),
      nextActions: Object.freeze([
        status === 'satisfied'
          ? 'Candidate comparison satisfied; live application still requires separate approval.'
          : 'Review comparison deltas or re-run under identical toolchain/config basis.',
      ]),
      executed: false,
      advisoryOnly: true,
    })
  } finally {
    store.close()
  }
}

export async function runVerifyCompareCommand(
  args: VerifyCompareArgs,
  deps: {
    write?: (value: string) => void
    openStore?: typeof import('@openbuff/sdk').createSqliteVerificationEvidenceStore
  } = {},
): Promise<number> {
  const report = await executeVerifyCompare(args, { openStore: deps.openStore })
  const output = args.json ? JSON.stringify(report) : formatVerifyOperationHuman(report)
  ;(deps.write ?? ((text) => process.stdout.write(text)))(`${output}\n`)
  return report.exitCode
}

/**
 * TV-05b model-free `openbuff verify investigate` over a deterministic JSON spec.
 * Replays a fixed proposal stream via TV-22 `runBoundedInvestigation` without invoking an LLM
 * and never mutates the live checkout.
 */
export async function executeVerifyInvestigate(
  args: Omit<VerifyInvestigateArgs, 'json'>,
): Promise<VerifyOperationReport> {
  if (!args.specPath.trim() || args.specPath.includes('\0')) {
    return Object.freeze({
      schemaVersion: 1,
      operation: 'investigate',
      status: 'invalid',
      exitCode: VERIFY_CLI_EXIT_CODES.invalid,
      summary: 'Invalid investigation spec path.',
      nextActions: Object.freeze(['Provide a path to a deterministic investigation JSON spec.']),
      executed: false,
      advisoryOnly: true,
    })
  }
  const absSpec = path.resolve(args.specPath)
  if (!fs.existsSync(absSpec)) {
    return Object.freeze({
      schemaVersion: 1,
      operation: 'investigate',
      status: 'unavailable',
      exitCode: VERIFY_CLI_EXIT_CODES.unavailable,
      summary: `Investigation spec not found: ${absSpec}`,
      nextActions: Object.freeze(['Create a deterministic JSON spec with basis, failureSignature, budget, and proposals.']),
      executed: false,
      advisoryOnly: true,
    })
  }

  let parsed: {
    taskId?: string
    basisId?: string
    failureSignature?: string
    requiredChecks?: string[]
    maxCandidates?: number
    maxRounds?: number
    candidates?: Array<{
      candidateId: string
      hypothesis: string
      postimageKey: string
      diffBytes?: number
      outcome: 'pass' | 'fail' | 'inconclusive'
      diagnosticCode?: string
    }>
  }
  try {
    parsed = JSON.parse(fs.readFileSync(absSpec, 'utf8'))
  } catch {
    return Object.freeze({
      schemaVersion: 1,
      operation: 'investigate',
      status: 'invalid',
      exitCode: VERIFY_CLI_EXIT_CODES.invalid,
      summary: 'Investigation spec is not valid JSON.',
      nextActions: Object.freeze(['Fix JSON syntax in the investigation spec.']),
      executed: false,
      advisoryOnly: true,
    })
  }

  if (
    !parsed.taskId ||
    !parsed.basisId ||
    !parsed.failureSignature ||
    !Array.isArray(parsed.candidates) ||
    parsed.candidates.length === 0
  ) {
    return Object.freeze({
      schemaVersion: 1,
      operation: 'investigate',
      status: 'invalid',
      exitCode: VERIFY_CLI_EXIT_CODES.invalid,
      summary: 'Investigation spec requires taskId, basisId, failureSignature, and non-empty candidates[].',
      nextActions: Object.freeze(['Populate required fields in the deterministic investigation spec.']),
      executed: false,
      advisoryOnly: true,
    })
  }

  const sdk = await import('@openbuff/sdk')
  const { TOOLCHAIN_VERIFICATION_SCHEMA_VERSION } = await import(
    '@codebuff/common/types/toolchain-verification'
  )
  const { PATCH_PROPOSAL_SCHEMA_VERSION } = await import(
    '@codebuff/common/types/patch-proposal'
  )
  const specRoot = path.dirname(absSpec)
  const preimageHash = createHash('sha256').update('baseline', 'utf8').digest('hex')
  const queue = [...parsed.candidates]
  const out = await sdk.runBoundedInvestigation({
    basis: {
      taskId: parsed.taskId,
      projectRoot: specRoot,
      basisId: parsed.basisId,
      manifestHash: parsed.basisId,
      baselineFailureSignature: parsed.failureSignature,
      requiredChecks: parsed.requiredChecks ?? ['default-check'],
      protectedOraclePaths: [],
      authorizedPaths: ['src/target.ts'],
      objective: {
        primary: 'pass-required-checks',
        tieBreakers: ['smallest-diff'],
      },
      assumptions: ['model-free-cli-replay'],
    },
    budgets: {
      maxRounds: parsed.maxRounds ?? 3,
      maxCandidates: parsed.maxCandidates ?? queue.length,
      maxDelegations: parsed.maxRounds ?? 3,
      maxTokens: 0,
      maxCostUsd: 0,
      wallClockMs: 30_000,
      maxProcesses: queue.length + 2,
      maxStorageBytes: 1024 * 1024,
      repeatConfirmations: 1,
    },
    reproduceBaseline: async (basis) => ({
      schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
      resultId: 'baseline-0',
      planId: basis.taskId,
      adapterId: 'scripted-replay',
      adapterVersion: '1.0.0',
      toolchainVersion: 'scripted-1.0',
      projectRoot: basis.projectRoot,
      scope: 'src/target.ts',
      inputManifestHash: basis.manifestHash,
      outcome: 'fail',
      freshness: 'fresh',
      claimKind: 'check',
      parserComplete: true,
      payload: {
        kind: 'diagnostics',
        items: [
          {
            file: 'src/target.ts',
            line: 1,
            severity: 'error',
            code: parsed.failureSignature!,
            message: `Baseline failure ${parsed.failureSignature!}`,
          },
        ],
        truncated: false,
      },
      evidenceRefs: [],
    }),
    proposeRound: async (ctx) => {
      const next = queue.shift()
      if (!next) return []
      const replacement = `// ${next.candidateId}:${next.postimageKey}\n`
      const postHash = createHash('sha256').update(replacement, 'utf8').digest('hex')
      return [
        {
          hypothesisId: `hyp-${ctx.round}-${next.candidateId}`,
          strategySource: 'scripted',
          rationale: next.hypothesis,
          predictedObservation: 'Resolves failure signature',
          diagnosticIds: ['diag-1'],
          proposal: {
            schemaVersion: PATCH_PROPOSAL_SCHEMA_VERSION,
            proposalId: next.candidateId,
            basisId: ctx.basis.basisId,
            hypothesis: next.hypothesis,
            diagnosticIds: ['diag-1'],
            authorizedPaths: ['src/target.ts'],
            edits: [
              {
                path: 'src/target.ts',
                preimageSha256: preimageHash,
                expectedPostimageSha256: postHash,
                replacement,
              },
            ],
            tradeOffs: ['Deterministic replay candidate'],
          },
        },
      ]
    },
    runCheapCheck: async ({ proposal, attempt }) => {
      const spec = parsed.candidates!.find((c) => c.candidateId === proposal.proposalId)!
      return {
        result: {
          schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
          resultId: `cand-${attempt}-${proposal.proposalId}`,
          planId: parsed.taskId!,
          adapterId: 'scripted-replay',
          adapterVersion: '1.0.0',
          toolchainVersion: 'scripted-1.0',
          projectRoot: specRoot,
          scope: 'src/target.ts',
          inputManifestHash: parsed.basisId!,
          outcome: spec.outcome,
          freshness: 'fresh',
          claimKind: 'check',
          parserComplete: spec.outcome !== 'inconclusive',
          payload: {
            kind: 'diagnostics',
            items:
              spec.outcome === 'fail'
                ? [
                    {
                      file: 'src/target.ts',
                      line: 1,
                      severity: 'error',
                      code: spec.diagnosticCode ?? 'ERR',
                      message: `Candidate failure ${spec.diagnosticCode ?? 'ERR'}`,
                    },
                  ]
                : [],
            truncated: false,
          },
          evidenceRefs: [],
        },
      }
    },
  })

  const status: VerifyInspectStatus =
    out.stopReason === 'success'
      ? 'satisfied'
      : out.stopReason === 'cancelled'
        ? 'cancelled'
        : out.stopReason === 'missing-authority'
          ? 'refused'
          : out.stopReason === 'budget-exhausted' || out.stopReason === 'no-new-information'
            ? 'failed'
            : 'incomplete'

  const winnerId = out.selection.winnerAttemptId
    ? out.attempts.find((a) => a.attemptId === out.selection.winnerAttemptId)?.hypothesisId ??
      out.selection.winnerAttemptId
    : null

  return Object.freeze({
    schemaVersion: 1,
    operation: 'investigate',
    status,
    exitCode: VERIFY_CLI_EXIT_CODES[status],
    resultId: out.investigationId,
    outcome: out.stopReason,
    summary: `Bounded investigation stopped with "${out.stopReason}" after ${out.usage.rounds} round(s), ${out.attempts.length} attempt(s).`,
    details: Object.freeze({
      stopReason: out.stopReason,
      winnerCandidateId: winnerId,
      roundsExecuted: out.usage.rounds,
      evaluatedCount: out.attempts.length,
    }),
    nextActions: Object.freeze([
      winnerId
        ? `Candidate ${winnerId} ranked first (advisory). Separate approval and fresh live check required before apply.`
        : 'Review rejected candidates and refine hypothesis or oracle.',
    ]),
    executed: true,
    advisoryOnly: true,
  })
}

export async function runVerifyInvestigateCommand(
  args: VerifyInvestigateArgs,
  deps: { write?: (value: string) => void } = {},
): Promise<number> {
  const report = await executeVerifyInvestigate(args)
  const output = args.json ? JSON.stringify(report) : formatVerifyOperationHuman(report)
  ;(deps.write ?? ((text) => process.stdout.write(text)))(`${output}\n`)
  return report.exitCode
}

/**
 * Standalone TUI `/verify` slash command handler (TV-05b).
 * Uses the exact same model-free SDK discovery and read-only evidence inspection service.
 * Opening a result launches nothing and never grants apply authority.
 */
export async function handleVerifyCommandBlocks(
  rawArgs: string,
  deps: {
    discover?: typeof import('@openbuff/sdk').discoverLocalVerificationTarget
    openStore?: typeof import('@openbuff/sdk').createSqliteVerificationEvidenceStore
    projectRoot?: string
    sessionId?: string
  } = {},
): Promise<{ blocks: ContentBlock[]; content: string }> {
  const reply = (content: string): { blocks: ContentBlock[]; content: string } => ({
    blocks: [{ type: 'text', content }],
    content,
  })
  const trimmed = rawArgs.trim()
  const tokens = trimmed ? trimmed.split(/\s+/) : []
  const sub = tokens[0]?.toLowerCase()

  if (!sub || sub === 'help') {
    return reply(
      [
        '**Verification (`/verify`) — Model-Free Read-Only View**',
        '',
        '- `/verify discover <relative-path> [--operation <op>]` — Inspect registered target ownership and prerequisites without running tools.',
        '- `/verify inspect <result-id> [--evidence-dir <dir>]` — Inspect a recorded verification result and redacted evidence digests (launches nothing).',
        '- `/verify compare <baseline-id> <candidate-id> [--evidence-dir <dir>]` — Compare two recorded verification results without running tools.',
        '- `/verify check <profile> [--baseline <path> --candidate <path>]` — Run an advisory model-free check (`ts-public-api`, `hdl-vcd`, `polyglot-order`, `polyglot-abi`).',
        '- `/verify investigate <spec-path>` — Replay a deterministic model-free investigation spec.',
        '',
        'CLI exit codes (`openbuff verify ... --json`): `0` satisfied · `1` failed · `2` unavailable/incomplete · `3` refused/ambiguous · `4` invalid · `130` cancelled.',
        'Checks are advisory by default; applying a candidate always requires separate host approval and fresh live validation.',
      ].join('\n'),
    )
  }

  const projectRoot = deps.projectRoot ?? getProjectRoot()
  const sessionId = deps.sessionId ?? getCurrentChatId() ?? 'default'

  if (sub === 'discover') {
    const targetPath = tokens[1]
    if (!targetPath || targetPath.startsWith('-')) {
      return reply('Usage: `/verify discover <relative-path> [--operation <operation>]`')
    }
    let operation: VerificationTargetOperation = 'diagnostics'
    const opIdx = tokens.indexOf('--operation')
    if (opIdx !== -1) {
      const candidate = tokens[opIdx + 1]
      if (!candidate || !VALID_OPERATIONS.has(candidate)) {
        return reply(
          `Unsupported operation "${candidate ?? ''}". Valid operations: ${[...VALID_OPERATIONS].sort().join(', ')}.`,
        )
      }
      operation = candidate as VerificationTargetOperation
    }

    const discover =
      deps.discover ?? (await import('@openbuff/sdk')).discoverLocalVerificationTarget
    const result: LocalVerificationDiscovery = await discover({
      targetPath,
      operation,
      projectRoot,
    })

    const report = result.ok ? result.report : undefined
    const status = !result.ok
      ? result.status
      : report?.status === 'selected'
        ? 'selected'
        : report?.status === 'ambiguous-owner'
          ? 'ambiguous'
          : report?.status === 'invalid-input'
            ? 'invalid'
            : 'unavailable'

    const lines = [
      `**Verification discovery:** \`${status}\``,
      `- Target: ${sanitizeDisplay(targetPath)} (\`${operation}\`)`,
      ...(report?.descriptor?.id ? [`- Descriptor: \`${report.descriptor.id}\``] : []),
      ...(report?.root !== undefined ? [`- Owner: ${sanitizeDisplay(report.root || '.')}`] : []),
      ...(report?.lockfiles?.length ? [`- Lockfiles: ${report.lockfiles.join(', ')}`] : []),
      ...(result.ok && report?.unsupportedReason ? [`- Note: ${report.unsupportedReason}`] : []),
      ...(!result.ok ? [`- Reason: ${result.reason}`] : []),
      '- Coverage: `discovery-only` (`executed: false` — no project tools or commands ran).',
    ]
    return reply(lines.join('\n'))
  }

  if (sub === 'inspect') {
    const resultId = tokens[1]
    if (!resultId || resultId.startsWith('-')) {
      return reply('Usage: `/verify inspect <result-id> [--evidence-dir <dir>]`')
    }
    const dirIdx = tokens.indexOf('--evidence-dir')
    const evidenceDir =
      dirIdx !== -1 && tokens[dirIdx + 1]
        ? path.resolve(projectRoot, tokens[dirIdx + 1]!)
        : path.join(projectRoot, '.openbuff', 'verification')

    const report = await inspectVerificationResult(
      {
        resultId,
        evidenceDir,
        worktreeScope: projectRoot,
        sessionId,
      },
      { openStore: deps.openStore },
    )
    return reply(formatVerifyInspectHuman(report))
  }

  if (sub === 'compare') {
    const baselineResultId = tokens[1]
    const candidateResultId = tokens[2]
    if (
      !baselineResultId ||
      !candidateResultId ||
      baselineResultId.startsWith('-') ||
      candidateResultId.startsWith('-')
    ) {
      return reply(
        'Usage: `/verify compare <baseline-result-id> <candidate-result-id> [--evidence-dir <dir>]`',
      )
    }
    const dirIdx = tokens.indexOf('--evidence-dir')
    const evidenceDir =
      dirIdx !== -1 && tokens[dirIdx + 1]
        ? path.resolve(projectRoot, tokens[dirIdx + 1]!)
        : path.join(projectRoot, '.openbuff', 'verification')
    const report = await executeVerifyCompare(
      {
        baselineResultId,
        candidateResultId,
        evidenceDir,
        worktreeScope: projectRoot,
        sessionId,
      },
      { openStore: deps.openStore },
    )
    return reply(formatVerifyOperationHuman(report))
  }

  if (sub === 'check') {
    const profile = tokens[1] as VerifyCheckArgs['profile'] | undefined
    if (
      !profile ||
      !['ts-public-api', 'hdl-vcd', 'polyglot-order', 'polyglot-abi'].includes(profile)
    ) {
      return reply(
        'Usage: `/verify check <ts-public-api|hdl-vcd|polyglot-order|polyglot-abi> [--baseline <path> --candidate <path>]`',
      )
    }
    const baseIdx = tokens.indexOf('--baseline')
    const candIdx = tokens.indexOf('--candidate')
    const pkgIdx = tokens.indexOf('--package-name')
    const report = await executeVerifyCheck({
      profile,
      projectRoot,
      baselinePath: baseIdx !== -1 ? tokens[baseIdx + 1] : undefined,
      candidatePath: candIdx !== -1 ? tokens[candIdx + 1] : undefined,
      packageName: pkgIdx !== -1 ? tokens[pkgIdx + 1] : undefined,
    })
    return reply(formatVerifyOperationHuman(report))
  }

  if (sub === 'investigate') {
    const specPath = tokens[1]
    if (!specPath || specPath.startsWith('-')) {
      return reply('Usage: `/verify investigate <spec-path>`')
    }
    const report = await executeVerifyInvestigate({
      specPath: path.resolve(projectRoot, specPath),
    })
    return reply(formatVerifyOperationHuman(report))
  }

  return reply(
    `Unknown /verify subcommand "${sub}". Try \`/verify help\`, \`/verify discover\`, \`/verify inspect\`, \`/verify compare\`, \`/verify check\`, or \`/verify investigate\`.`,
  )
}
