import path from 'node:path'
import z from 'zod/v4'

import { toolParams } from '@codebuff/common/tools/list'
import { auditArtifactCustodySchema } from '@codebuff/common/tools/params/tool/audit-intelligence'
import { auditIdentifierSchema } from '@codebuff/common/tools/params/tool/write-audit-findings'
import {
  getConfirmedAppliedActionsV1,
  isFileMutationResultV1,
} from '@codebuff/common/tools/results/filesystem'
import { getExactContentHash } from '@codebuff/common/util/content-hash'
import {
  createHostReadPolicy,
  deriveProjectOnlyReadPolicy,
} from '@codebuff/common/util/project-path-containment'

import {
  bindHostFileSystem,
  hasGuardedProjectReads,
} from '../services/host-filesystem'
import { changeFile, UNREPORTABLE_ECHO } from './change-file'
import {
  getDefaultFilesystemAuthority,
  hashFileContent,
} from './filesystem-authority'
import { openGuardedProjectTarget } from './guarded-project-read'

import type { CodebuffToolOutput } from '@codebuff/common/tools/list'
import type { FileMutationResultV1 } from '@codebuff/common/tools/results/filesystem'
import type { AuditFindingsInput } from '@codebuff/common/tools/params/tool/write-audit-findings'
import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { FileFilter } from './read-files'
import type { FilesystemAuthorityPolicy } from './filesystem-authority'

export function auditFindingsArtifactPath(params: {
  sessionSlug: string
  shardId: string
}): string {
  return `.agents/sessions/${params.sessionSlug}/findings/${params.shardId}.md`
}

/**
 * Collapses newlines in model-supplied text so a single value cannot forge an
 * extra Markdown heading (e.g. a second `## Coverage receipt` block) in the
 * artifact other agents parse. CommonMark treats a bare CR as a line ending
 * too, so lone CRs are collapsed alongside LF and CRLF.
 */
function singleLine(value: string): string {
  return value.replace(/\r\n?|\n/g, ' ').replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
}

/**
 * Best-effort echo of an artifact-path identifier from raw parameters that
 * never parsed. Validated with the canonical `auditIdentifierSchema` so a
 * rejected value can neither widen the reported path (`../escape`, `..`) nor
 * amplify the error message (a megabyte of dashes), and the bounds cannot
 * drift from the tool's input schema; anything else is reported as the shared
 * `UNREPORTABLE_ECHO` placeholder replace_range's path echo also uses.
 */
function rawArtifactIdentifier(parameters: unknown, key: string): string {
  const value =
    typeof parameters === 'object' && parameters !== null
      ? (parameters as Record<string, unknown>)[key]
      : undefined
  const parsed = auditIdentifierSchema.safeParse(value)
  return parsed.success ? parsed.data : UNREPORTABLE_ECHO
}

// This visible header is for people and collision diagnostics only. Recovery
// never grants custody from a Markdown snapshot line alone.
function snapshotAttestationLine(snapshotId: string): string {
  return `- Snapshot: ${singleLine(snapshotId)}`
}

function diagnosticSnapshotId(persisted: string): string | undefined {
  const prefix = '- Snapshot: '
  for (const line of persisted.split('\n')) {
    if (line.startsWith(prefix)) {
      return line.slice(prefix.length).trim() || undefined
    }
  }
  return undefined
}

const retainedPrefix = '<!-- openbuff-audit-findings-v1 '
const retainedSuffix = ' -->\n'
// Allows the worst-case UTF-8 expansion of the bounded writer input, plus
// its encoded record and Markdown. Always bound descriptor I/O independently.
const maxArtifactBytes = 14 * 1024 * 1024
const artifactReadChunkBytes = 65_536

type ArtifactAccess = {
  cwd: string
  fs: CodebuffFileSystem
  signal?: AbortSignal
  fileFilter?: FileFilter
  filesystemPolicy?: FilesystemAuthorityPolicy
}

async function readPersistedArtifact(
  params: ArtifactAccess,
  artifactPath: string,
  guardedOnly: boolean,
): Promise<Buffer | null> {
  const { cwd, fs, signal, fileFilter, filesystemPolicy } = params
  signal?.throwIfAborted()
  try {
    const root = path.resolve(cwd)
    const authorized = await getDefaultFilesystemAuthority(
      cwd,
      fs,
      fileFilter,
      filesystemPolicy,
    ).authorizePath(artifactPath, 'read')
    const absolute = path.join(root, artifactPath)
    if (
      !authorized.allowed ||
      authorized.path.scope !== 'project' ||
      authorized.path.operationPath !== absolute
    )
      return null
    signal?.throwIfAborted()
    if (guardedOnly || fs.hostProcessView || hasGuardedProjectReads(fs)) {
      // Derive a narrower view of the registered Node adapter, never a raw
      // filesystem fallback for injected, filtered or decorated views.
      const policy = deriveProjectOnlyReadPolicy(
        fs.hostReadPolicy ?? createHostReadPolicy(root, [], (value) => value),
      )
      const guarded = bindHostFileSystem(fs, policy)
      if (!hasGuardedProjectReads(guarded)) return null
      const target = await openGuardedProjectTarget(policy, absolute)
      try {
        if (target.path !== absolute) return null
        const size = (await target.handle.stat()).size
        if (size > maxArtifactBytes) return null
        const bytes = Buffer.allocUnsafe(size + 1)
        let offset = 0
        while (offset <= size) {
          signal?.throwIfAborted()
          const { bytesRead } = await target.handle.read(
            bytes,
            offset,
            Math.min(artifactReadChunkBytes, bytes.length - offset),
            offset,
          )
          if (!bytesRead) break
          offset += bytesRead
        }
        return offset === size ? bytes.subarray(0, size) : null
      } finally {
        await target.close()
      }
    }
    // Existing collision path for an injected filesystem: use only its
    // declared view. Never use it for durable native recovery.
    const stat = await fs.stat(absolute)
    if (!stat.isFile() || stat.size > maxArtifactBytes) return null
    signal?.throwIfAborted()
    const raw = await fs.readFile(absolute)
    const bytes = Buffer.from(raw)
    return bytes.length <= maxArtifactBytes ? bytes : null
  } catch {
    signal?.throwIfAborted()
    return null
  }
}

export function renderAuditFindingsMarkdown(
  input: AuditFindingsInput,
  cwd?: string,
): string {
  const subsystemIds = input.coverage.subsystemIds.map(singleLine)
  const featureIds = input.coverage.featureIds.map(singleLine)
  const files = input.coverage.files.map(singleLine)
  const lines = [
    `# Audit findings: ${singleLine(input.shardId)}`,
    '',
    `- Subsystems: ${subsystemIds.join(', ') || '(none)'}`,
    `- Features: ${featureIds.join(', ') || '(none)'}`,
    `- Files covered: ${files.length}`,
    // Persisted snapshot binding: an already-exists collision may only claim
    // durable coverage for the snapshot the artifact on disk actually names.
    ...(input.snapshotId ? [snapshotAttestationLine(input.snapshotId)] : []),
    '',
  ]
  if (input.noIssuesFound) {
    // `coverage.domains` is optional, so the claim is derived from what the
    // caller actually attested to instead of hardcoding a domain count.
    const domainCount = input.coverage.domains?.length
    lines.push(
      domainCount
        ? `No issues found across all ${domainCount} declared domains.`
        : 'No issues found across the declared domains.',
      '',
    )
  }
  for (const finding of input.findings) {
    const location = `${singleLine(finding.path)}${finding.line ? `:${finding.line}` : ''}`
    lines.push(
      `## [${finding.severity}] ${finding.domain} — ${location} — ${singleLine(finding.title)}`,
      `- **Risk:** ${singleLine(finding.risk)}`,
      `- **Fix:** ${singleLine(finding.fix)}`,
      `- **Evidence:** ${singleLine(finding.evidence)}`,
      '',
    )
  }
  lines.push('## Coverage receipt', '')
  lines.push('### Subsystems', ...subsystemIds.map((id) => `- ${id}`), '')
  lines.push('### Features', ...featureIds.map((id) => `- ${id}`), '')
  lines.push('### Files', ...files.map((file) => `- ${file}`), '')
  if (input.coverage.domains) {
    // Parity with `structuralReceipt.domains`: agents that parse the Markdown
    // artifact rather than the JSON receipt must be able to see the declared
    // domains too. Omitted when the caller declared none, so the block never
    // implies a coverage claim that was not attested to.
    lines.push(
      '### Domains',
      ...input.coverage.domains.map((domain) => `- ${domain}`),
      '',
    )
  }
  if (cwd && input.snapshotId && input.coverage.domains) {
    // Store the typed input in a versioned trailer so recovery can validate
    // and re-render the complete artifact instead of trusting Markdown claims.
    const record = Buffer.from(
      JSON.stringify({
        workspace: getExactContentHash(path.resolve(cwd)),
        input,
      }),
    ).toString('base64url')
    lines.push(`${retainedPrefix}${record}${retainedSuffix}`)
  }
  return lines.join('\n')
}

/**
 * Selects a `file_mutation_result` payload from tool output parts with the
 * canonical `isFileMutationResultV1` predicate rather than by position: a
 * mutating tool may emit further json parts, and first-json matching would
 * report a generic failure (and hide the mutation from the host) for an
 * artifact that was actually written. run.ts runs the same selection over its
 * dispatch result, so both share this one implementation and cannot diverge.
 */
export function findFileMutationResult(
  parts: readonly { type: string; value?: unknown }[],
): FileMutationResultV1 | undefined {
  for (const part of parts) {
    if (part.type === 'json' && isFileMutationResultV1(part.value)) {
      return part.value
    }
  }
  return undefined
}

/**
 * The compact receipt a persisted artifact yields. Shared by the successful
 * write and by an idempotent already-persisted collision, so a retried shard
 * hands the parent the SAME snapshot-bound `structuralReceipt`
 * evaluate_audit_coverage accepts instead of a rejection it can never compose.
 */
function auditFindingsReceipt(params: {
  input: AuditFindingsInput
  artifactPath: string
  content: string
}) {
  const { input, artifactPath, content } = params
  const contentHash = getExactContentHash(content)
  const severityCounts = {
    CRITICAL: 0,
    HIGH: 0,
    MEDIUM: 0,
    LOW: 0,
  }
  for (const finding of input.findings) severityCounts[finding.severity]++
  return {
    artifactPath,
    artifacts: [artifactPath],
    findingCount: input.findings.length,
    severityCounts,
    coverage: {
      subsystemCount: input.coverage.subsystemIds.length,
      featureCount: input.coverage.featureIds.length,
      fileCount: input.coverage.files.length,
    },
    ...(input.snapshotId && input.coverage.domains
      ? {
          structuralReceipt: {
            schema_version: 1 as const,
            snapshot_id: input.snapshotId,
            shard_id: input.shardId,
            subsystem_ids: input.coverage.subsystemIds,
            files: input.coverage.files,
            domains: input.coverage.domains,
            artifact: {
              session_slug: input.sessionSlug,
              content_hash: contentHash,
            },
          },
        }
      : {}),
    contentHash,
  }
}

const recoveryReferenceSchema = z
  .object({
    schema_version: z.literal(1),
    snapshot_id: auditIdentifierSchema,
    shard_id: auditIdentifierSchema,
    artifact: auditArtifactCustodySchema,
  })
  .strict()

export type AuditFindingsRecoveryReference = z.input<
  typeof recoveryReferenceSchema
>
export type AuditFindingsRecoveryResult =
  | { status: 'recovered'; receipt: ReturnType<typeof auditFindingsReceipt> }
  | {
      status:
        'cancelled' | 'invalid_reference' | 'invalid_artifact' | 'unavailable'
    }

/** Recover custody for the specified historical snapshot; never create or
 * repair an artifact. The coverage evaluator separately attests freshness. */
export async function recoverAuditFindings(
  params: ArtifactAccess & { reference: AuditFindingsRecoveryReference },
): Promise<AuditFindingsRecoveryResult> {
  if (params.signal?.aborted) return { status: 'cancelled' }
  const parsed = recoveryReferenceSchema.safeParse(params.reference)
  if (!parsed.success) return { status: 'invalid_reference' }
  const { snapshot_id, shard_id, artifact } = parsed.data
  const artifactPath = auditFindingsArtifactPath({
    sessionSlug: artifact.session_slug,
    shardId: shard_id,
  })
  try {
    const bytes = await readPersistedArtifact(params, artifactPath, true)
    params.signal?.throwIfAborted()
    if (!bytes) return { status: 'unavailable' }
    if (hashFileContent(bytes) !== artifact.content_hash)
      return { status: 'invalid_artifact' }
    const content = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes)
    const offset = content.lastIndexOf(`\n${retainedPrefix}`)
    if (offset < 0 || !content.endsWith(retainedSuffix))
      return { status: 'invalid_artifact' }
    const encoded = content.slice(
      offset + 1 + retainedPrefix.length,
      -retainedSuffix.length,
    )
    const record = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    )
    if (record?.workspace !== getExactContentHash(path.resolve(params.cwd)))
      return { status: 'invalid_artifact' }
    const input = toolParams.write_audit_findings.inputSchema.safeParse(
      record?.input,
    )
    if (
      !input.success ||
      input.data.snapshotId !== snapshot_id ||
      input.data.shardId !== shard_id ||
      input.data.sessionSlug !== artifact.session_slug ||
      !input.data.coverage.domains ||
      !bytes.equals(
        Buffer.from(renderAuditFindingsMarkdown(input.data, params.cwd)),
      )
    )
      return { status: 'invalid_artifact' }
    return {
      status: 'recovered',
      receipt: auditFindingsReceipt({
        input: input.data,
        artifactPath,
        content,
      }),
    }
  } catch {
    return { status: params.signal?.aborted ? 'cancelled' : 'invalid_artifact' }
  }
}

export type WriteAuditFindingsResult = {
  output: CodebuffToolOutput<'write_audit_findings'>
  /**
   * The artifact write's underlying `file_mutation_result`. The declared
   * output is a compact receipt, so hosts that key off the mutation payload
   * (run.ts advances workspace state/journal and notifies the change observers
   * from it) would otherwise never see the artifact write. It is returned for
   * every well-formed mutation result, applied or NOT, so a receiving host must
   * gate on the outcome (e.g. `getConfirmedAppliedActionsV1`) instead of
   * treating its presence as proof that the write succeeded.
   */
  mutation?: FileMutationResultV1
}

export async function writeAuditFindings(params: {
  parameters: unknown
  cwd: string
  fs: CodebuffFileSystem
  signal?: AbortSignal
  fileFilter?: FileFilter
  filesystemPolicy?: FilesystemAuthorityPolicy
  callId?: string
  logger?: Logger
}): Promise<WriteAuditFindingsResult> {
  const parsed = toolParams.write_audit_findings.inputSchema.safeParse(
    params.parameters,
  )
  if (!parsed.success) {
    // Mirror replace_range: return this tool's declared error shape instead of
    // throwing. A throw is caught by run.ts's generic handler, which emits an
    // `{ errorMessage }`-only value that does not satisfy the
    // write_audit_findings output union, so the agent loses the artifactPath
    // identifying which call failed.
    return {
      output: [
        {
          type: 'json',
          value: {
            artifactPath: auditFindingsArtifactPath({
              sessionSlug: rawArtifactIdentifier(
                params.parameters,
                'sessionSlug',
              ),
              shardId: rawArtifactIdentifier(params.parameters, 'shardId'),
            }),
            errorMessage: 'Missing or invalid write_audit_findings parameters.',
          },
        },
      ],
    }
  }
  const input = parsed.data
  const artifactPath = auditFindingsArtifactPath(input)
  const content = renderAuditFindingsMarkdown(input, params.cwd)
  if (Buffer.byteLength(content) > maxArtifactBytes)
    return {
      output: [
        {
          type: 'json',
          value: {
            artifactPath,
            errorMessage: 'Audit artifact exceeds the recovery size bound.',
          },
        },
      ],
    }
  // `changeFile` only throws on a rejected change shape or an outside-project
  // path, neither of which is reachable for this derived path (the slugs are
  // validated and cannot contain a separator or a dot segment), so every
  // failure arrives as a `not_applied` result handled below.
  const mutationOutput = await changeFile({
    parameters: {
      type: 'file',
      path: artifactPath,
      content,
      expectedHash: null,
    },
    cwd: params.cwd,
    fs: params.fs,
    signal: params.signal,
    fileFilter: params.fileFilter,
    filesystemPolicy: params.filesystemPolicy,
    callId: params.callId,
    logger: params.logger,
  })
  const mutation = findFileMutationResult(mutationOutput)
  const confirmed =
    mutation?.outcome === 'applied' &&
    getConfirmedAppliedActionsV1(mutation).some(
      (action) =>
        action.action === 'create' &&
        action.path === artifactPath &&
        action.beforeHash === null &&
        action.afterHash === getExactContentHash(content),
    )
  if (!confirmed) {
    const reported = mutation
      ? mutation.errors.map((error) => error.message).join('; ')
      : ''
    const errorMessage =
      reported || 'Audit findings artifact was not confirmed as written.'
    // The artifact is created exclusively (`expectedHash: null`) so one shard
    // can never clobber another's findings. A collision therefore means an
    // artifact for this shard id is already persisted at the derived path — but
    // only BYTE-IDENTICAL content proves that artifact holds THIS call's
    // findings, which is the one case that may be reported as already done.
    const alreadyExists =
      mutation?.outcome === 'not_applied' &&
      mutation.errors.some((error) => error.code === 'already_exists')
    // The equality check is byte-exact, not a possibly lossy text decode.
    const persisted =
      alreadyExists && !params.signal?.aborted
        ? await readPersistedArtifact(params, artifactPath, false).catch(
            () => null,
          )
        : null
    const persistedIsThisCall =
      !params.signal?.aborted &&
      persisted?.equals(Buffer.from(content)) === true
    const persistedSnapshotId = diagnosticSnapshotId(
      persisted?.toString('utf8') ?? '',
    )
    if (persistedIsThisCall && input.snapshotId && input.coverage.domains) {
      // Replay evidence about the persisted artifact, not a successful second
      // mutation. The exact snapshot/shard bytes were independently verified.
      return {
        output: [
          {
            type: 'json',
            value: auditFindingsReceipt({ input, artifactPath, content }),
          },
        ],
        ...(mutation ? { mutation } : {}),
      }
    }
    if (alreadyExists) {
      // Legacy/unbound retries still use the original collision diagnostics;
      // a different artifact never receives a composable structural receipt.
      const recovery = persistedIsThisCall
        ? ` Shard id "${input.shardId}": this shard's findings are already persisted at ${artifactPath} and the artifact on disk is byte-identical to this call, so treat this as already written and do not write a duplicate. Use a distinct shard id only when intentionally writing an additional, different artifact.`
        : ` Shard id "${input.shardId}": an artifact already exists at ${artifactPath}, but its contents are not this call's findings${
            input.snapshotId && persistedSnapshotId !== input.snapshotId
              ? " and it does not attest to this call's snapshotId"
              : ''
          }, so it cannot stand in for them and nothing from this call is persisted. Persist these findings under a distinct shard id to obtain a composable coverage receipt.`
      return {
        output: [
          {
            type: 'json',
            value: {
              artifactPath,
              errorMessage: `${errorMessage}${recovery}`,
              alreadyPersisted: {
                schema_version: 1 as const,
                shardId: input.shardId,
                artifactPath,
              },
            },
          },
        ],
        ...(mutation ? { mutation } : {}),
      }
    }
    // Any other rejection carries no durable-persistence marker at all:
    // widening the gate to every failure would let a write that never landed
    // claim coverage.
    return {
      output: [
        {
          type: 'json',
          value: { artifactPath, errorMessage },
        },
      ],
      ...(mutation ? { mutation } : {}),
    }
  }
  return {
    output: [
      {
        type: 'json',
        value: auditFindingsReceipt({ input, artifactPath, content }),
      },
    ],
    mutation,
  }
}
