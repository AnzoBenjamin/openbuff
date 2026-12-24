import fs from 'node:fs'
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

  return reply(
    `Unknown /verify subcommand "${sub}". Try \`/verify help\`, \`/verify discover <path>\`, or \`/verify inspect <result-id>\`.`,
  )
}
