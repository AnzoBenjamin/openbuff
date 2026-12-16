/**
 * `/memory` — inspect, audit, and prune persisted cross-session task memory for
 * the current project root. Read-only by default; `prune` drops stale evidence.
 */
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import {
  auditTaskMemoryV1Migration,
  collectWorkspaceMoves,
  getHarnessStateDir,
  inspectPersistedTaskMemoryV1,
  loadPersistedTaskMemory,
  pruneStaleTaskMemoryEvidence,
  reconcileTaskMemoryEvidence,
  MemoryEventEnvelopeSchema,
  MemoryExportManifestV2Schema,
  MemorySessionIdSchema,
  V1MigrationPayloadSchema,
  QueryIdSchema,
  WorkspaceJournalService,
} from '@openbuff/sdk'

import { BunSQLiteMemoryRepository } from '../services/memory-v2/bun-sqlite-memory-repository'
import { runReviewedMemoryCommand } from './reviewed-memory-command'
import { getProjectRoot } from '../project-files'
import { formatBoundedEvidence } from '../utils/bounded-evidence'
import {
  ContainedFileIoError,
  createContainedProjectDirectory,
  readContainedProjectFile,
} from '../services/memory-v2/contained-file-io'
import {
  computePlaybookLifecycleRevision,
  evaluatePlaybookLifecycle,
  type PlaybookLifecycleAction,
} from '../services/memory-v2/playbook-lifecycle'
import {
  parsePlaybookProposal,
  PlaybookProposalError,
  renderPlaybookProposalLines,
  type PlaybookProposal,
} from '../services/memory-v2/playbook-proposal'
import {
  getProjectMemoryV2Provider,

} from '../services/memory-v2/provider'
import { formatAge, pluralizeEntries } from '../utils/format-helpers'

import type {
  TaskMemoryPruneOutcome,
  TaskMemoryV1Inspection,
  V1MigrationAuditOutcome,
  WorkspaceMoveRecord,
} from '@openbuff/sdk'
import {
  computeTriggerSignature,
  type MemoryPlaybook,
} from '@codebuff/common/types/memory-playbook'
import {
  selectCompactionCandidates,
  type GCRelevantEnvelope,
} from '@codebuff/common/util/compaction-eligibility'

export type MemoryCommandDeps = {
  getRootDir: () => string
  loadPersistedTaskMemory: typeof loadPersistedTaskMemory
  inspectPersistedTaskMemoryV1?: typeof inspectPersistedTaskMemoryV1
  reconcileTaskMemoryEvidence: typeof reconcileTaskMemoryEvidence
  pruneStaleTaskMemoryEvidence: typeof pruneStaleTaskMemoryEvidence
  auditTaskMemoryV1Migration: typeof auditTaskMemoryV1Migration
  /**
   * Journal-recorded file moves for this project. Both subcommands reconcile
   * evidence, and reconciliation without moves reports a renamed file's
   * evidence as stale — which `prune` then DELETES.
   */
  getWorkspaceMoves: (rootDir: string) => Promise<WorkspaceMoveRecord[]>
  getMemoryV2?: typeof getProjectMemoryV2Provider
}

/**
 * The same move set run hydration feeds `reconcileTaskMemoryEvidence`, read
 * from the workspace journal so `/memory` applies hydration's documented
 * move-rebinding contract instead of a weaker one. `collectWorkspaceMoves`
 * swallows read failures for a missing journal and bounds the result, but a
 * failure to *create* the journal (IO error, unavailable store) must surface
 * as a command failure rather than a prune run against an unknown move set
 * — otherwise evidence bound to a renamed file reconciles stale and is
 * permanently deleted. Missing journal (no record yet) still yields empty
 * moves via the successful create + empty-read path; only IO/create failures
 * throw.
 */
async function loadWorkspaceMoves(
  rootDir: string,
): Promise<WorkspaceMoveRecord[]> {
  const journal = await WorkspaceJournalService.create({
    rootDir: getHarnessStateDir(),
    cwd: rootDir,
  })
  return collectWorkspaceMoves(journal)
}

const defaultDeps: MemoryCommandDeps = {
  getRootDir: getProjectRoot,
  loadPersistedTaskMemory,
  inspectPersistedTaskMemoryV1,
  reconcileTaskMemoryEvidence,
  pruneStaleTaskMemoryEvidence,
  auditTaskMemoryV1Migration,
  getWorkspaceMoves: loadWorkspaceMoves,
  getMemoryV2: getProjectMemoryV2Provider,
}

export const STALE_PATHS_SHOWN = 5
export const GOAL_PREVIEW_CHARS = 120

/**
 * User-facing cause for each prune failure the store reports. A failed prune
 * must never be phrased as an absent record or as "nothing to prune": the
 * record still holds its stale entries and the user needs to know why.
 */
export const PRUNE_FAILURE_CAUSES: Record<
  Extract<TaskMemoryPruneOutcome, { status: 'failed' }>['reason'],
  string
> = {
  'invalid-record': 'the pruned record failed schema validation',
  'concurrent-write':
    'the record changed while pruning (a run saved task memory); re-run /memory prune',
  'write-failed':
    'the record could not be written (check file permissions and whether the filesystem supports atomic renames)',
}

// ---------------------------------------------------------------------------
// Shared helpers — journal logic is centralized here so string and block
// paths do not duplicate WorkspaceJournalService.create → collectWorkspaceMoves.
// ---------------------------------------------------------------------------

async function getStatusContext(deps: MemoryCommandDeps) {
  const rootDir = deps.getRootDir()
  const memory = await deps.loadPersistedTaskMemory({ rootDir })
  if (!memory) return null
  const reconciled = await deps.reconcileTaskMemoryEvidence({
    memory,
    rootDir,
    // Same move contract as hydration: a renamed file's evidence is
    // rebound to its destination rather than reported stale (and then
    // offered up for pruning).
    workspaceMoves: await deps.getWorkspaceMoves(rootDir),
  })
  const live = reconciled.evidence.filter((item) => !item.stale).length
  const stale = reconciled.evidence.length - live
  const stalePaths = reconciled.evidence
    .filter((item) => item.stale && item.path)
    .map((item) => item.path as string)
    .slice(0, STALE_PATHS_SHOWN)
  const rawGoal = typeof memory.goal === 'string' ? memory.goal : null
  const hasGoal = !!rawGoal && rawGoal.length > 0
  const goal = hasGoal ? rawGoal : null
  const isGoalTruncated = hasGoal ? rawGoal!.length > GOAL_PREVIEW_CHARS : false
  const goalPreview = hasGoal
    ? rawGoal!.slice(0, GOAL_PREVIEW_CHARS)
    : '(none recorded)'
  return {
    memory,
    reconciled,
    live,
    stale,
    stalePaths,
    totalStaleCount: stale,
    goal,
    goalPreview,
    isGoalTruncated,
  }
}

async function getPruneOutcome(deps: MemoryCommandDeps) {
  const rootDir = deps.getRootDir()
  return deps.pruneStaleTaskMemoryEvidence({
    rootDir,
    // Prune DELETES what reconciles stale, so the known moves must be
    // supplied here too or a rename permanently loses valid evidence.
    workspaceMoves: await deps.getWorkspaceMoves(rootDir),
  })
}

function memoryBlockToString(
  block: import('../types/chat').MemoryContentBlock,
): string {
  switch (block.state) {
    case 'report':
      return block.lines.join('\n')
    case 'empty':
      return [
        'No persisted task memory for this project yet.',
        'It is written after your first successful run completes.',
        ...(block.v2Lines ?? []),
      ].join('\n')
    case 'status': {
      const lines = [
        `Task memory: revision ${block.revision}, updated ${formatAge(Math.max(0, Date.now() - block.updatedAt))} ago.`,
        `Goal: ${block.goalPreview}`,
        `Decisions: ${block.counts.decisions} · Requirements: ${block.counts.requirements} · Edits: ${block.counts.editsMade}`,
        `Validations: ${block.counts.validationResults} · Blockers: ${block.counts.blockers} · Next actions: ${block.counts.nextActions}`,
        `Evidence: ${block.evidence.fresh} fresh, ${block.evidence.stale} stale (of ${block.evidence.total}).`,
        ...(block.v2Lines ?? []),
      ]
      if (block.stalePaths.length > 0) {
        lines.push('Stale evidence paths:')
        for (const p of block.stalePaths) lines.push(`- ${p}`)
      }
      if (block.evidence.stale > 0) {
        lines.push('Run /memory prune to drop stale evidence entries.')
      }
      return lines.join('\n')
    }
    case 'pruned':
      return `Pruned ${block.removed} stale evidence ${pluralizeEntries(block.removed)}; ${block.remaining} remain.`
    case 'nothing-to-prune':
      return `Nothing to prune: all ${block.remaining} evidence entries are fresh.`
    case 'no-record':
      return 'No persisted task memory to prune for this project.'
    case 'failed':
      return [
        `Memory prune failed: ${block.cause}.`,
        `The record is unchanged: ${block.removed} stale evidence ${pluralizeEntries(block.removed)} still present (${block.remaining} fresh).`,
      ].join('\n')
    case 'error':
      return block.message
    default: {
      const unknownState = (block as { state?: string }).state ?? 'unknown'
      return `Memory status: unknown state "${unknownState}"`
    }
  }
}

const MEMORY_USAGE =
  'Usage: /memory [status|authority|diagnose|audit-migration|query <text>|history [query]|inspect [eventId]|consolidate [--apply] [--task <id>]|repair [--apply]|revalidate <observationId> <path> [--apply]|verify <observationId> <path> [--apply]|correct <observationId> <replacement-summary> [--apply]|forget <observationId...> [--apply]|pin <observationId> [--apply]|preferences [set <key> <value> [--global]|revoke <preferenceId> [--global]] [--apply]|strategies [revert <strategyId> <version> <taskClass> [--fixed]] [--apply]|backup [--apply]|restore <project-relative-backup-path> [--apply]|export [--format json|markdown] [--include-stale]|import <project-relative-json-path> [--apply]|compact-memory [--apply --confirm]|playbooks [--review-revision <revision> --apply]|playbooks propose <project-relative-json-path> [--apply]|operator|prune]'
const RELEASE_N_AUTHORITY_WARNING =
  'Release N: json-v1 and shadow-v2 remain supported but are deprecated; sqlite-v2-opt-in is the default and replacement.'
const CLI_SESSION_ID = 'memory-cli'
const EXPORT_MAX_BYTES = 8 * 1024 * 1024

function report(
  title: string,
  lines: string[],
  tone: import('../types/chat').MemoryReportTone = 'secondary',
  insertCommands?: Array<{ label: string; command: string }>,
): import('../types/chat').MemoryContentBlock {
  return {
    type: 'memory',
    state: 'report',
    title,
    tone,
    lines: [
      ...lines.slice(0, 2000),
      ...(lines.length > 2000
        ? [
            `Showing 2000 of ${lines.length} report lines; ${lines.length - 2000} lines were not captured. Use a narrower query or /memory inspect <eventId> for retained event details.`,
          ]
        : []),
    ],
    ...(insertCommands?.length ? { insertCommands } : {}),
  }
}

function commandError(
  message: string,
): import('../types/chat').MemoryContentBlock {
  return report('Memory V2', [message.slice(0, 1_024)], 'error')
}

function safeOperationMessage(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0)
    return 'The operation could not be completed.'
  const allowed = [
    'Canonical inventory is temporarily unavailable.',
    'Canonical inventory failed validation.',
    'Memory V2 storage is unavailable; continuing with V1 memory.',
    'Memory V2 storage is unavailable; V1 remains disabled under opt-in authority.',
    'Memory V2 was reset while opening; continuing with V1 memory.',
    'Memory V2 was reset while opening; V1 remains disabled under opt-in authority.',
    'V1 JSON memory is authoritative; SQLite was not opened.',
    'Invalid memory authority; using V1 memory only.',
  ]
  return allowed.includes(value)
    ? value
    : 'The operation could not be completed safely.'
}

function operationLines(
  outcome: {
    outcome: string
    error?: { message?: unknown; retryable?: unknown; code?: unknown }
  },
  extra: string[] = [],
): string[] {
  return [
    `Outcome: ${outcome.outcome}.`,
    ...extra,
    ...(outcome.error
      ? [
          `Error: ${safeOperationMessage(outcome.error.message)}`,
          `Retryable: ${outcome.error.retryable === true ? 'yes' : 'no'}.`,
        ]
      : []),
    ...(isFailureOutcome(outcome)
      ? [memoryRecoveryGuidance(outcome.error?.code, outcome.outcome)]
      : []),
  ]
}

export function memoryRecoveryGuidance(
  code: unknown,
  outcome?: string,
): string {
  if (outcome === 'busy' || code === 'conflict')
    return 'Recovery: wait for the current memory operation to finish, then preview again.'
  if (outcome === 'integrity-mismatch')
    return 'Recovery: preserve the canonical source and run /memory diagnose before attempting repair.'
  if (code === 'invalid-request' || code === 'invalid-path')
    return 'Recovery: correct the command arguments and use a contained project-relative path; preview again.'
  if (code === 'not-authoritative')
    return 'Recovery: inspect /memory authority and select the intended memory authority before retrying.'
  if (code === 'not-found')
    return 'Recovery: use /memory inspect to find a current retained event or observation ID.'
  if (code === 'unavailable')
    return 'Recovery: run /memory diagnose and check local storage access; retry after the source becomes available.'
  return 'Recovery: run /memory diagnose for safe local status and retry only when the cause is resolved.'
}

function isFailureOutcome(outcome: { outcome: string }): boolean {
  return ['failed', 'rejected', 'busy', 'integrity-mismatch'].includes(
    outcome.outcome,
  )
}

function deterministicId(prefix: string, value: string): string {
  return `${prefix}:${createHash('sha256').update(value).digest('hex').slice(0, 24)}`
}

const AUDIT_INCOMPLETE_REASONS: Record<
  Extract<
    V1MigrationAuditOutcome,
    { outcome: 'incomplete' | 'mismatch' }
  >['reason'],
  string
> = {
  'reservation-only': 'Only the migration reservation was found.',
  'legacy-marker-unverifiable':
    'The legacy migration marker cannot verify this source record.',
  'missing-imported-task': 'The imported task body is missing.',
  'missing-imported-observations':
    'One or more imported observations are missing.',
  'imported-body-mismatch':
    'The imported body or provenance does not match the source marker.',
  'revision-conflict':
    'Conflicting migration evidence exists for this source revision.',
  'checksum-conflict':
    'Conflicting migration evidence exists for this source checksum.',
}

const AUDIT_FAILURE_REASONS: Record<
  Extract<
    V1MigrationAuditOutcome,
    { outcome: 'rejected' | 'failed' }
  >['reason'],
  string
> = {
  'checksum-mismatch': 'The V1 source record failed checksum validation.',
  'invalid-record': 'The V1 source record failed schema validation.',
  'repository-rejected': 'The audit read was rejected safely.',
  'repository-failed': 'The audit read could not be completed safely.',
  'invalid-export':
    'The audit could not validate the exported migration evidence.',
  'wrong-project':
    'The exported migration evidence belongs to another project.',
  'pagination-invalid':
    'The exported migration evidence did not form a valid bounded sequence.',
  'page-limit-exceeded':
    'The migration evidence exceeded the bounded audit scan.',
}

function renderMigrationAudit(
  outcome: V1MigrationAuditOutcome,
): import('../types/chat').MemoryContentBlock {
  if (outcome.outcome === 'no-record') {
    return report(
      'Memory V1 migration audit',
      [
        'Outcome: no-record.',
        'No currently loaded V1 task-memory record is available to audit.',
        'No writes were performed.',
      ],
      'secondary',
    )
  }
  if (outcome.outcome === 'exact') {
    const truncatedFields = outcome.truncatedFields ?? 0
    const warningCount = outcome.warnings.length
    const lossless =
      outcome.omittedFields === 0 && truncatedFields === 0 && warningCount === 0
    return report(
      'Memory V1 migration audit',
      [
        'Outcome: exact.',
        `Source revision: ${outcome.revision}.`,
        `Source checksum: ${outcome.checksum}.`,
        'Marker verification and full deterministic source-derived task/observation body equality: exact.',
        `Imported observations: ${outcome.importedObservationIds.length}.`,
        `Omitted fields: ${outcome.omittedFields}.`,
        `Truncated fields: ${truncatedFields}.`,
        `Warnings: ${warningCount}${warningCount ? ` (${outcome.warnings.slice(0, 100).join(', ')})` : ' (none)'}.`,
        `Lossless migration evidence: ${lossless ? 'yes' : 'no'}.`,
        'No writes were performed.',
      ],
      lossless ? 'success' : 'warning',
    )
  }
  if (outcome.outcome === 'not-migrated') {
    return report(
      'Memory V1 migration audit',
      [
        'Outcome: not-migrated.',
        `Source revision: ${outcome.revision}.`,
        `Source checksum: ${outcome.checksum}.`,
        'No matching migration marker was found in the bounded V2 audit.',
        'No writes were performed.',
      ],
      'warning',
    )
  }
  if (outcome.outcome === 'incomplete' || outcome.outcome === 'mismatch') {
    return report(
      'Memory V1 migration audit',
      [
        `Outcome: ${outcome.outcome}.`,
        `Source revision: ${outcome.revision}.`,
        `Source checksum: ${outcome.checksum}.`,
        AUDIT_INCOMPLETE_REASONS[outcome.reason],
        'No writes were performed.',
      ],
      outcome.outcome === 'mismatch' ? 'error' : 'warning',
    )
  }
  if (outcome.outcome === 'rejected' || outcome.outcome === 'failed') {
    return report(
      'Memory V1 migration audit',
      [
        `Outcome: ${outcome.outcome}.`,
        AUDIT_FAILURE_REASONS[outcome.reason],
        ...(outcome.revision === undefined
          ? []
          : [`Source revision: ${outcome.revision}.`]),
        ...(outcome.checksum === undefined
          ? []
          : [`Source checksum: ${outcome.checksum}.`]),
        'No writes were performed.',
      ],
      outcome.outcome === 'failed' ? 'error' : 'warning',
    )
  }
  return report(
    'Memory V1 migration audit',
    ['The audit returned an unsupported outcome.', 'No writes were performed.'],
    'error',
  )
}

const V1_INSPECTION_INVALID_REASONS: Record<
  Extract<TaskMemoryV1Inspection, { status: 'invalid' }>['reason'],
  string
> = {
  'malformed-json': 'The persisted V1 record is malformed JSON.',
  'schema-invalid': 'The persisted V1 record failed schema validation.',
  'checksum-mismatch': 'The persisted V1 record failed checksum validation.',
}

function renderV1InspectionBlock(
  inspection: Exclude<TaskMemoryV1Inspection, { status: 'valid' }>,
): import('../types/chat').MemoryContentBlock {
  if (inspection.status === 'absent') {
    return report(
      'Memory V1 migration audit',
      [
        'Outcome: absent.',
        'Independent read-only inspection verified that no persisted V1 record exists.',
        'Memory V2 was not opened. No writes were performed.',
      ],
      'secondary',
    )
  }
  if (inspection.status === 'invalid') {
    return report(
      'Memory V1 migration audit',
      [
        'Outcome: invalid.',
        V1_INSPECTION_INVALID_REASONS[inspection.reason],
        'Audit blocked; Memory V2 was not opened. No writes were performed.',
      ],
      'warning',
    )
  }
  return report(
    'Memory V1 migration audit',
    [
      'Outcome: unreadable.',
      'The persisted V1 record could not be read safely.',
      'Audit blocked; Memory V2 was not opened. No writes were performed.',
    ],
    'error',
  )
}

async function getV2(deps: MemoryCommandDeps) {
  return deps.getMemoryV2
    ? deps.getMemoryV2(deps.getRootDir())
    : {
        status: 'unavailable' as const,
        requestedAuthority: 'shadow-v2',
        effectiveAuthority: 'json-v1' as const,
        degradation: 'Memory V2 is unavailable; continuing with V1 memory.',
        retryable: false,
      }
}

function parseArgs(rawArgs: string): {
  command: string
  args: string[]
  apply: boolean
  confirm: boolean
} {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean)
  const command = (tokens.shift() ?? 'status').toLowerCase()
  const apply = tokens.includes('--apply')
  const confirm = tokens.includes('--confirm')
  return {
    command,
    args: tokens.filter(
      (token) => token !== '--apply' && token !== '--confirm',
    ),
    apply,
    confirm,
  }
}

async function runV2Command(
  rawArgs: string,
  deps: MemoryCommandDeps,
): Promise<import('../types/chat').MemoryContentBlock> {
  const parsed = parseArgs(rawArgs)
  if (
    ![
      'authority',
      'diagnose',
      'audit-migration',
      'query',
      'history',
      'inspect',
      'consolidate',
      'repair',
      'revalidate',
      'verify',
      'correct',
      'forget',
      'pin',
      'layers',
      'retention',
      'preferences',
      'strategies',
      'backup',
      'restore',
      'export',
      'import',
      'compact-memory',
      'playbooks',
    ].includes(parsed.command)
  )
    return commandError(MEMORY_USAGE)
  let inspectedMemory:
    | Extract<TaskMemoryV1Inspection, { status: 'valid' }>
    | undefined
  if (parsed.command === 'audit-migration') {
    const inspect =
      deps.inspectPersistedTaskMemoryV1 ?? inspectPersistedTaskMemoryV1
    const inspected = await inspect({ rootDir: deps.getRootDir() })
    if (inspected.status !== 'valid') return renderV1InspectionBlock(inspected)
    inspectedMemory = inspected
  }
  const v2 = await getV2(deps)
  try {
    if (parsed.command === 'authority') {
      return report('Memory authority', [
        'Valid values: json-v1, shadow-v2, sqlite-v2-opt-in.',
        RELEASE_N_AUTHORITY_WARNING,
        `Requested: ${v2.requestedAuthority}; effective: ${v2.effectiveAuthority}.`,
        'Switch via OPENBUFF_MEMORY_AUTHORITY or the SDK authority option, then reset/restart the client.',
      ])
    }
    if (v2.status === 'unavailable')
      return report(
        'Memory V2 unavailable',
        [
          `Requested authority: ${v2.requestedAuthority}; active authority: ${v2.effectiveAuthority}.`,
          RELEASE_N_AUTHORITY_WARNING,
          safeOperationMessage(v2.degradation),
        ],
        'warning',
      )
    const scope = {
      schemaVersion: 2 as const,
      projectId: v2.projectId,
      sessionId: MemorySessionIdSchema.parse(CLI_SESSION_ID),
    }
    const now = new Date().toISOString()

    if (parsed.command === 'audit-migration') {
      return renderMigrationAudit(
        await deps.auditTaskMemoryV1Migration({
          memory: inspectedMemory!.memory,
          projectId: v2.projectId,
          repository: v2.repository,
        }),
      )
    }

    if (parsed.command === 'diagnose') {
      const [health, kernel, capabilities, inventory] = await Promise.all([
        v2.repository.health({ schemaVersion: 2, projectId: v2.projectId }),
        v2.repository.kernelHealth(),
        v2.repository.getCapabilities(),
        canonicalInventory(v2, 1_000),
      ])
      const events = inventory.events
      const storeLines = inventory.error
        ? []
        : await storeObservabilityLines(v2, events)
      return report(
        'Memory V2 diagnosis',
        [
          `Requested authority: ${v2.requestedAuthority}; active authority: ${v2.effectiveAuthority}.`,
          RELEASE_N_AUTHORITY_WARNING,
          'V1 compatibility shadow: available when task-memory.json is hydrated and remains normally persisted.',
          `Health: ${health.status}; repository authority: ${health.authority.kind}.`,
          `Backend: ${health.backend.backendId}; capabilities: ${health.backend.capabilities.join(', ')}.`,
          `Kernel: ${kernel.status}; schema: ${kernel.schemaVersion ?? 'unknown'}; projection cursor: ${kernel.projectionCursor ?? 'unknown'}.`,
          `Integrity: ${health.issues.length ? health.issues.map(safeOperationMessage).join('; ') : 'ok'}.`,
          `Events inspected: ${inventory.error ? 'unavailable' : events.length}.`,
          !inventory.error
            ? (() => {
                const marker = [...events]
                  .reverse()
                  .find((event) => event.eventType === 'migration.v1.imported')
                const payload = marker
                  ? V1MigrationPayloadSchema.safeParse(marker.payload)
                  : undefined
                return payload?.success
                  ? `Last V1 import: revision ${payload.data.sourceRevision ?? 'unknown'}; checksum ${payload.data.sourceChecksum?.slice(0, 24) ?? 'unknown'}; identity ${payload.data.legacyRecordKey.slice(0, 64)}.`
                  : 'Last V1 import: unavailable.'
              })()
            : 'Last V1 import: unavailable.',
          'Last parity: unavailable in this command session.',
          capabilities.status === 'ok'
            ? `Kernel capabilities: ${capabilities.capabilities
                .filter(({ available }) => available)
                .map(({ name }) => name)
                .join(', ')}.`
            : 'Kernel capabilities unavailable.',
          ...storeLines,
          health.status === 'healthy'
            ? 'Recovery guidance: none required.'
            : 'Recovery guidance: run /memory repair for a non-destructive projection preview.',
        ],
        health.status === 'healthy' ? 'success' : 'warning',
      )
    }

    if (parsed.command === 'query') {
      const text = parsed.args.join(' ').trim()
      if (!text) return commandError(MEMORY_USAGE)
      const outcome = await v2.repository.query({
        ...scope,
        queryId: QueryIdSchema.parse(deterministicId('query', text)),
        query: text,
        selectors: [],
        artifactKinds: [],
        includeHistorical: false,
        maxResultsPerCategory: 10,
      })
      if (outcome.outcome !== 'result')
        return commandError(
          `Memory query failed: ${safeOperationMessage(outcome.error.message)} Retryable: ${outcome.error.retryable ? 'yes' : 'no'}. ${memoryRecoveryGuidance(outcome.error.code, outcome.outcome)}`,
        )
      const result = outcome.result
      const lines = [
        `Tasks: ${result.matchedTasks.length}; verified: ${result.verifiedKnowledge.length}; discoveries: ${result.reusableDiscovery.length}; reread: ${result.rereadRequired.length}; historical: ${result.historicalContext.length}.`,
        ...result.matchedTasks.map(
          (item) =>
            `Task ${item.taskId} [${item.score.toFixed(2)}]: ${item.title}.`,
        ),
        ...result.verifiedKnowledge.map(
          (item) =>
            `Verified ${item.observation.observationId} [${item.score.toFixed(2)}]: ${item.observation.summary}. Reasons: ${item.reasons.map(({ code }) => code).join(', ')}.`,
        ),
        ...result.reusableDiscovery.map(
          (item) =>
            `Discovery ${item.observation.observationId} [${item.score.toFixed(2)}]: ${item.observation.summary}.`,
        ),
        ...result.rereadRequired.map(
          (item) =>
            `Reread ${item.observationId}: ${'path' in item.selector ? item.selector.path : item.selector.uri} (${item.reason}).`,
        ),
        `Degradation: ${result.degradation.state === 'none' ? 'none' : result.degradation.reasons.map(({ detail }) => detail).join('; ')}.`,
      ]
      return report(
        'Memory V2 query',
        lines,
        result.rereadRequired.length || result.degradation.state !== 'none'
          ? 'warning'
          : 'success',
      )
    }

    if (parsed.command === 'inspect') {
      const paging = parsed.args[0] === '--page'
      const page = paging ? Number(parsed.args[1]) : 1
      if (
        (paging &&
          (parsed.args.length !== 2 ||
            !/^\d+$/.test(parsed.args[1] ?? '') ||
            !Number.isSafeInteger(page) ||
            page < 1 ||
            page > 100)) ||
        (!paging && parsed.args.length > 1)
      )
        return commandError(
          'Usage: /memory inspect [eventId | --page <1..100>]. Each page contains 100 canonical events.',
        )
      const eventId = paging ? undefined : parsed.args[0]
      const inventory = await canonicalInventory(v2, 10_000)
      if (inventory.error)
        return commandError(
          `Memory inspect failed: ${safeOperationMessage(inventory.error.message)}`,
        )
      const selected = eventId
        ? inventory.events.filter((event) => event.eventId === eventId)
        : inventory.events.slice((page - 1) * 100, page * 100)
      if (eventId && selected.length === 0)
        return commandError(
          'The requested canonical event was not found in the bounded inventory.',
        )
      return report('Memory V2 canonical events', [
        `Project ID: ${v2.projectId}`,
        `Captured inventory: ${inventory.events.length} canonical events${inventory.complete === false ? '; bounded scan — additional source events are not included' : ''}. Showing ${selected.length}${eventId ? ` for ${eventId}` : ` on page ${page} (100 per page)`}.`,
        ...selected.map(
          (event) =>
            `#${event.sequence} ${event.eventId} · ${event.eventType} · ${event.occurredAt}`,
        ),
        ...(eventId
          ? [
              formatBoundedEvidence(selected[0], 32000).replace(
                'use recorded --json export for retained event fields',
                'use /memory export for retained event fields',
              ),
            ]
          : [
              `Inspect event details: /memory inspect <eventId>`,
              `Read another range: /memory inspect --page <1..${Math.max(1, Math.ceil(inventory.events.length / 100))}>`,
            ]),
      ])
    }

    if (parsed.command === 'consolidate') {
      const taskIndex = parsed.args.indexOf('--task')
      const taskId = taskIndex >= 0 ? parsed.args[taskIndex + 1] : undefined
      if (taskIndex >= 0 && !taskId) return commandError(MEMORY_USAGE)
      const outcome = await v2.operator.consolidate({
        ...scope,
        ...(taskId ? { taskId } : {}),
        policyVersion: 'cli-v1',
        mode: parsed.apply ? 'apply' : 'preview',
        occurredAt: now,
        maxGroups: 5,
      })
      const lines = operationLines(outcome, [
        'Canonical events are append-only; consolidation does not delete source events.',
      ])
      const command = `/memory consolidate${taskId ? ` --task ${taskId}` : ''} --apply`
      return report(
        'Memory V2 consolidation',
        lines,
        isFailureOutcome(outcome) ? 'error' : 'secondary',
        parsed.apply ? undefined : [{ label: 'Insert apply command', command }],
      )
    }

    if (parsed.command === 'repair') {
      if (parsed.args.includes('--reset-corrupt'))
        return commandError(
          'Destructive reset-corrupt is not supported in this release.',
        )
      const outcome = await v2.operator.repair({
        ...scope,
        mode: parsed.apply ? 'apply' : 'preview',
        rebuildId: deterministicId('repair', String(v2.projectId)),
        projectionNames: [
          'tasks',
          'sessions',
          'artifacts',
          'claims',
          'evidence',
          'discoveries',
        ],
      })
      return report(
        'Memory V2 projection repair',
        operationLines(outcome, [
          'Canonical events are never deleted or reset.',
        ]),
        isFailureOutcome(outcome) ? 'error' : 'secondary',
        parsed.apply
          ? undefined
          : [
              {
                label: 'Insert apply command',
                command: '/memory repair --apply',
              },
            ],
      )
    }

    if (parsed.command === 'revalidate' || parsed.command === 'verify') {
      if (parsed.args.length !== 2) return commandError(MEMORY_USAGE)
      const observationId = parsed.args[0]!
      const requestedPath = parsed.args[1]!
      const pathParts = requestedPath.split('/')
      if (
        !requestedPath ||
        requestedPath.startsWith('/') ||
        requestedPath.includes('\\') ||
        pathParts.some((part) => !part || part === '.' || part === '..')
      ) {
        return commandError(
          'Revalidation requires a contained project-relative path.',
        )
      }
      const taskId = await lookupObservationTaskId(v2, [observationId])
      if (!taskId)
        return commandError('The observation task could not be resolved.')
      const action = parsed.apply
        ? {
            kind: 'verify' as const,
            observationId,
            selector: { kind: 'file' as const, path: requestedPath },
            observedDigest: readContainedProjectFile(
              deps.getRootDir(),
              requestedPath,
              EXPORT_MAX_BYTES,
            ).digest,
          }
        : {
            kind: 'verify' as const,
            observationId,
            selector: { kind: 'file' as const, path: requestedPath },
          }
      const outcome = await v2.operator.revalidate({
        ...scope,
        taskId,
        mode: parsed.apply ? 'apply' : 'preview',
        actions: [action],
      })
      return report(
        parsed.command === 'verify'
          ? 'Memory V2 verification'
          : 'Memory V2 revalidation',
        operationLines(outcome, [
          parsed.apply
            ? 'Live file verification completed.'
            : 'Selector validated; live file verification is pending apply.',
        ]),
        isFailureOutcome(outcome) ? 'error' : 'secondary',
        parsed.apply
          ? undefined
          : [
              {
                label: 'Insert apply command',
                command: `/memory ${parsed.command} ${parsed.args[0]} ${parsed.args[1]} --apply`,
              },
            ],
      )
    }

    if (parsed.command === 'history') {
      const queryText = parsed.args.join(' ').trim() || 'history'
      const outcome = await v2.operator.history({
        projectId: v2.projectId,
        query: queryText,
        sessionId: scope.sessionId,
        trustedOperator: true,
        limit: 25,
      })
      if (outcome.outcome !== 'ok') {
        return commandError(
          `Memory history failed: ${safeOperationMessage(outcome.error.message)}`,
        )
      }
      return report(
        'Memory V2 historical inspection',
        [
          `Historical/retracted entries: ${outcome.historicalContext.length} (trusted operator view; excluded from active actor prompts).`,
          ...outcome.historicalContext.map(
            (item) =>
              `[${item.statusLabel}] ${item.taskId ?? 'task:unknown'} (${item.score.toFixed(2)}): ${item.summary}`,
          ),
          ...(outcome.historicalContext.length === 0
            ? ['No retracted or historical records matched the query.']
            : []),
        ],
        'secondary',
      )
    }

    if (parsed.command === 'layers') {
      if (typeof v2.repository.getSixLayerStatusSummary !== 'function') {
        return commandError('Six-layer status summary is unavailable on this memory repository.')
      }
      const summary = await v2.repository.getSixLayerStatusSummary({
        projectId: v2.projectId,
      })
      const lc = summary.activeLayerCounts
      return report(
        'Memory six-layer counts',
        [
          `working: ${lc.working}`,
          `episodic: ${lc.episodic}`,
          `semantic: ${lc.semantic}`,
          `procedural: ${lc.procedural}`,
          `user: ${lc.user}`,
          `metacognitive: ${lc.metacognitive}`,
          `retracted: ${summary.retractedCount}`,
          `visibilityRevision: ${summary.visibilityRevision}`,
          `lastProjectionSequence: ${summary.lastProjectionSequence}`,
          `outbox: pending=${summary.outboxCounts.pending}, completed=${summary.outboxCounts.completed}, quarantined=${summary.outboxCounts.quarantined}`,
        ],
        'secondary',
      )
    }
    if (parsed.command === 'retention') {
      if (typeof v2.repository.getSixLayerStatusSummary !== 'function') {
        return commandError('Retention breakdown is unavailable on this memory repository.')
      }
      const summary = await v2.repository.getSixLayerStatusSummary({
        projectId: v2.projectId,
      })
      const db = summary.diskBreakdown
      return report(
        'Memory retention and storage breakdown',
        [
          `logical live bytes: ${db.logicalLiveBytes}`,
          `allocated file bytes: ${db.allocatedFileBytes}`,
          `WAL bytes: ${db.walBytes}`,
          `free page bytes: ${db.freePageBytes}`,
          `FTS bytes: ${db.ftsBytes}`,
          `archive bytes: ${db.archiveBytes}`,
          `backup bytes: ${db.backupBytes}`,
          'semantics: logical forget hides active recall immediately while canonical audit history, archives, and backups follow separate retention policies.',
        ],
        'secondary',
      )
    }
    if (parsed.command === 'preferences') {
      return runPreferencesCommand(v2, parsed.args, parsed.apply, now)
    }

    if (parsed.command === 'strategies') {
      return runStrategiesCommand(v2, parsed.args, parsed.apply, now)
    }

    if (parsed.command === 'backup') {
      return runBackupCommand(v2, parsed.args, parsed.apply, deps.getRootDir())
    }

    if (parsed.command === 'restore') {
      return runRestoreCommand(v2, parsed.args, parsed.apply, deps.getRootDir())
    }

    if (['correct', 'forget', 'pin'].includes(parsed.command)) {
      const observationId = parsed.args[0]
      if (!observationId) return commandError(MEMORY_USAGE)
      let action: unknown
      if (parsed.command === 'forget') {
        action = {
          kind: 'forget',
          observationIds: parsed.args,
          reason: 'user-request',
          requestedBy: 'cli-user',
          evidenceDisposition: 'remove-references',
        }
      } else if (parsed.command === 'pin') {
        if (parsed.args.length !== 1) return commandError(MEMORY_USAGE)
        action = {
          kind: 'pin',
          observationId,
          reason: 'Pinned by user from the CLI',
          pinnedBy: 'cli-user',
        }
      } else {
        const replacement = parsed.args.slice(1).join(' ').trim()
        if (!replacement) return commandError(MEMORY_USAGE)
        const inventory = await canonicalInventory(v2, 10_000)
        if (inventory.error)
          return commandError(
            `Correction lookup failed: ${safeOperationMessage(inventory.error.message)}`,
          )
        const source = inventory.events.find(
          (event) =>
            event.eventType === 'observation.recorded' &&
            event.payload.observation.observationId === observationId,
        )
        if (!source || source.eventType !== 'observation.recorded')
          return commandError(
            'The source observation could not be found; correction was not created.',
          )
        const original = source.payload.observation
        action = {
          kind: 'correct',
          observationId,
          reason: 'User correction from the CLI',
          correction: {
            ...original,
            observationId: deterministicId(
              'observation',
              `${observationId}:${replacement}`,
            ),
            summary: replacement.slice(0, 1_024),
            detail: replacement.slice(0, 16_384),
            evidence: original.evidence.map(
              ({ excerpt: _excerpt, ...evidence }) => evidence,
            ),
            observedAt: now,
          },
        }
      }
      const targetObservationIds =
        parsed.command === 'forget' ? parsed.args : [observationId]
      const taskId =
        parsed.command === 'correct' &&
        typeof action === 'object' &&
        action !== null &&
        'correction' in action
          ? (action as { correction: { taskId: string } }).correction.taskId
          : await lookupObservationTaskId(v2, targetObservationIds)
      if (!taskId)
        return commandError('The observation task could not be resolved.')
      const outcome = await v2.operator.correct({
        ...scope,
        taskId,
        mode: parsed.apply ? 'apply' : 'preview',
        occurredAt: now,
        action,
      })
      const applyCommand = `/memory ${parsed.command} ${parsed.args.join(' ')} --apply`
      return report(
        `Memory V2 ${parsed.command}`,
        operationLines(outcome, [
          'Preview is the default; apply appends canonical lifecycle events.',
        ]),
        isFailureOutcome(outcome) ? 'error' : 'secondary',
        parsed.apply
          ? undefined
          : [{ label: 'Insert apply command', command: applyCommand }],
      )
    }

    if (parsed.command === 'playbooks') {
      // Sub-dispatch: parseArgs strips --apply, so args[0] is the sub-verb and
      // args[1] the proposal path. Bare `playbooks` keeps the existing
      // lifecycle report (backwards compatible); `--review-revision <rev>` binds
      // operator apply to a specific preview revision.
      if (parsed.args[0] === 'propose')
        return runPlaybooksPropose(
          v2,
          parsed.args[1] ?? '',
          parsed.apply,
          deps.getRootDir(),
        )
      if (parsed.args[0] === 'flag-fp')
        return runPlaybooksFlagFalsePositive(
          v2,
          parsed.args[1] ?? '',
          parsed.apply,
        )
      let expectedRevision: string | undefined
      if (parsed.args.length > 0) {
        if (
          parsed.args.length === 2 &&
          parsed.args[0] === '--review-revision' &&
          parsed.args[1]
        ) {
          expectedRevision = parsed.args[1]
        } else {
          return commandError(MEMORY_USAGE)
        }
      }
      return runPlaybooks(v2, parsed.apply, expectedRevision)
    }
    if (parsed.command === 'compact-memory')
      return runCompact(
        v2,
        parsed.args,
        parsed.apply,
        parsed.confirm,
        deps.getRootDir(),
      )
    if (parsed.command === 'export')
      return runExport(v2, parsed.args, deps.getRootDir())
    if (parsed.command === 'import')
      return runImport(v2, parsed.args, parsed.apply, deps.getRootDir())
    return commandError(MEMORY_USAGE)
  } finally {
    if (v2.status === 'available') await v2.release?.()
  }
}

async function lookupObservationTaskId(
  v2: Extract<Awaited<ReturnType<typeof getV2>>, { status: 'available' }>,
  observationIds: string[],
): Promise<string | undefined> {
  const inventory = await canonicalInventory(v2, 10_000)
  if (inventory.error) return undefined
  const wanted = new Set(observationIds)
  const taskIds = new Set<string>()
  for (const event of inventory.events) {
    if (
      event.eventType === 'observation.recorded' &&
      wanted.has(event.payload.observation.observationId)
    ) {
      taskIds.add(event.payload.observation.taskId)
      wanted.delete(event.payload.observation.observationId)
    } else if (
      event.eventType === 'claim.consolidated' &&
      wanted.has(event.payload.canonicalObservation.observationId)
    ) {
      taskIds.add(event.payload.canonicalObservation.taskId)
      wanted.delete(event.payload.canonicalObservation.observationId)
    } else if (
      event.eventType === 'claim.corrected' &&
      wanted.has(event.payload.correction.observationId)
    ) {
      taskIds.add(event.payload.correction.taskId)
      wanted.delete(event.payload.correction.observationId)
    }
  }
  return wanted.size === 0 && taskIds.size === 1 ? [...taskIds][0] : undefined
}

const COMPACT_STORE_BYTES_THRESHOLD = 134_217_728
const COMPACT_EVENT_COUNT_THRESHOLD = 20_000

function parseCompactOptions(
  args: string[],
): { olderThanDays: number; maxEvents: number; previewToken?: string } | null {
  let olderThanDays = 30
  let maxEvents = 1_000
  let previewToken: string | undefined
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!
    if (token === '--older-than-days' || token === '--older-than') {
      const value = Number(args[index + 1])
      if (!Number.isInteger(value) || value < 1 || value > 365) return null
      olderThanDays = value
      index++
    } else if (token === '--max-events') {
      const value = Number(args[index + 1])
      if (!Number.isInteger(value) || value < 1 || value > 10_000) return null
      maxEvents = value
      index++
    } else if (token === '--preview-token') {
      const value = args[index + 1]
      if (!value || !/^[0-9a-f]{24}$/.test(value)) return null
      previewToken = value
      index++
    } else {
      return null
    }
  }
  return { olderThanDays, maxEvents, ...(previewToken ? { previewToken } : {}) }
}

async function compactionPreviewVersion(
  v2: Extract<Awaited<ReturnType<typeof getV2>>, { status: 'available' }>,
  root: string,
  options: { olderThanDays: number; maxEvents: number },
  preview: {
    candidateEventIds: string[]
    candidateCount: number
    archiveByteEstimate: number
  },
): Promise<string> {
  let stats: unknown = null
  if (typeof v2.repository.getStoreStats === 'function') {
    const source = await v2.repository.getStoreStats({
      projectId: v2.projectId,
    })
    stats = { eventCount: source.eventCount, bytes: source.bytes }
  }
  return createHash('sha256')
    .update(
      stableManifestJson([
        root,
        v2.projectId,
        options.olderThanDays,
        options.maxEvents,
        preview.candidateEventIds,
        preview.candidateCount,
        preview.archiveByteEstimate,
        stats,
      ]),
    )
    .digest('hex')
    .slice(0, 24)
}

async function storeObservabilityLines(
  v2: Extract<Awaited<ReturnType<typeof getV2>>, { status: 'available' }>,
  events: import('@openbuff/sdk').MemoryEventEnvelope[],
): Promise<string[]> {
  let stats: { eventCount: number; bytes: number } | null = null
  try {
    if (typeof v2.repository.getStoreStats === 'function') {
      const observed = await v2.repository.getStoreStats({
        projectId: v2.projectId,
      })
      if (
        typeof observed.eventCount === 'number' &&
        Number.isSafeInteger(observed.eventCount) &&
        observed.eventCount >= 0 &&
        typeof observed.bytes === 'number' &&
        Number.isSafeInteger(observed.bytes) &&
        observed.bytes >= 0
      ) {
        stats = observed
      }
    }
  } catch {
    stats = null
  }
  const count = stats?.eventCount ?? events.length
  const bytesText = stats ? `${stats.bytes} bytes` : 'bytes unavailable'
  const archived = events.filter(
    (event) => event.eventType === 'claim.archived',
  )
  const latest = archived.at(-1)
  const lastCompaction =
    latest && latest.eventType === 'claim.archived'
      ? `Last compaction: ${latest.payload.archivedEventIds.length} events; ${latest.payload.archivePath}; ${latest.payload.archiveHash}.`
      : 'Last compaction: unavailable.'
  const lines = [`Store: ${count} events; ${bytesText}.`, lastCompaction]
  if (stats && stats.bytes >= COMPACT_STORE_BYTES_THRESHOLD) {
    lines.push(
      `Bloat: store size ${stats.bytes} bytes exceeds 128MB (134217728 bytes).`,
    )
  }
  if (count >= COMPACT_EVENT_COUNT_THRESHOLD) {
    lines.push(`Bloat: event count ${count} exceeds 20k events.`)
  }
  if (typeof v2.repository.getSixLayerStatusSummary === 'function') {
    try {
      const summary = await v2.repository.getSixLayerStatusSummary({
        projectId: v2.projectId,
      })
      const lc = summary.activeLayerCounts
      const db = summary.diskBreakdown
      lines.push(
        `Six-layer active counts: working ${lc.working}, episodic ${lc.episodic}, semantic ${lc.semantic}, procedural ${lc.procedural}, user ${lc.user}, metacognitive ${lc.metacognitive} (retracted ${summary.retractedCount}, visibility rev ${summary.visibilityRevision}, projection seq ${summary.lastProjectionSequence}).`,
        `Recall & adaptation: recall failures ${summary.recallFailures}; delivered ${summary.deliveredRecords}; opportunities ${summary.opportunities}; verified outcomes ${summary.verifiedOutcomes}; outbox pending ${summary.outboxCounts.pending}, completed ${summary.outboxCounts.completed}, quarantined ${summary.outboxCounts.quarantined}; preferences ${summary.activePreferencesCount}; strategies ${summary.strategyPolicyCount}.`,
        `Disk breakdown: logical live ${db.logicalLiveBytes} bytes; allocated file ${db.allocatedFileBytes} bytes; WAL ${db.walBytes} bytes; free pages ${db.freePageBytes} bytes; FTS ${db.ftsBytes} bytes; archive ${db.archiveBytes} bytes; backups ${db.backupBytes} bytes.`,
        'Retention semantics: logical forget hides active recall immediately while canonical audit history, archives, and backups follow separate retention policies.',
      )
    } catch {
      // Optional diagnostics must never fail status/diagnose reporting.
    }
  }
  return lines
}

async function runPreferencesCommand(
  v2: Extract<Awaited<ReturnType<typeof getV2>>, { status: 'available' }>,
  args: string[],
  apply: boolean,
  now: string,
): Promise<import('../types/chat').MemoryContentBlock> {
  const isGlobal = args.includes('--global')
  const cleanArgs = args.filter((arg) => arg !== '--global')
  const sub = cleanArgs[0]
  if (!sub) {
    const outcome = await v2.operator.preferences({
      action: 'list',
      projectId: v2.projectId,
      includeGlobal: true,
      includeRevoked: false,
    })
    if (outcome.outcome !== 'ok') {
      return commandError('Memory preferences are not available for this store.')
    }
    return report(
      'Memory preferences',
      [
        `Active preferences: ${outcome.preferences.length} (project + user-global).`,
        ...outcome.preferences.map(
          (pref) =>
            `- [${pref.scope}/${pref.author}] ${pref.preferenceId}: ${pref.key} = ${pref.value}`,
        ),
        ...(outcome.preferences.length === 0
          ? ['No active preferences recorded.']
          : []),
      ],
      'secondary',
    )
  }
  if (sub === 'set') {
    const key = cleanArgs[1]
    const value = cleanArgs.slice(2).join(' ').trim()
    if (!key || !value) return commandError(MEMORY_USAGE)
    const scope = isGlobal ? ('user-global' as const) : ('project' as const)
    const preferenceId = deterministicId(
      'pref',
      `${scope}:${isGlobal ? 'global' : v2.projectId}:${key}`,
    )
    const outcome = await v2.operator.preferences({
      action: 'set',
      mode: apply ? 'apply' : 'preview',
      preference: {
        schemaVersion: 1,
        preferenceId,
        scope,
        ...(isGlobal ? {} : { projectId: v2.projectId }),
        author: 'operator',
        key,
        value,
        repoPaths: [],
        sourceEvidenceIds: [],
        createdAt: now,
        updatedAt: now,
      },
    })
    if (outcome.outcome === 'rejected' || outcome.outcome === 'failed') {
      return commandError('Preference validation failed.')
    }
    const cmd = `/memory preferences set ${key} ${value}${isGlobal ? ' --global' : ''} --apply`
    return report(
      'Memory preferences',
      [
        `Outcome: ${outcome.outcome}.`,
        `Preference ${preferenceId} (${scope}): ${key} = ${value}.`,
        ...(isGlobal
          ? ['Privacy: user-global record stores zero repository/path payload.']
          : []),
        ...(apply ? [] : ['Preview only; no writes were performed.']),
      ],
      apply ? 'success' : 'secondary',
      apply ? undefined : [{ label: 'Insert apply command', command: cmd }],
    )
  }
  if (sub === 'revoke') {
    const preferenceId = cleanArgs[1]
    if (!preferenceId || cleanArgs.length !== 2) return commandError(MEMORY_USAGE)
    const scope = isGlobal ? ('user-global' as const) : ('project' as const)
    const outcome = await v2.operator.preferences({
      action: 'revoke',
      mode: apply ? 'apply' : 'preview',
      preferenceId,
      scope,
      ...(isGlobal ? {} : { projectId: v2.projectId }),
      revokedBy: 'cli-operator',
      revokedAt: now,
    })
    if (outcome.outcome === 'rejected' || outcome.outcome === 'failed') {
      return commandError(
        outcome.error.code === 'not-found'
          ? 'The requested preference was not found.'
          : 'Preference revocation failed.',
      )
    }
    const cmd = `/memory preferences revoke ${preferenceId}${isGlobal ? ' --global' : ''} --apply`
    return report(
      'Memory preferences',
      [
        `Outcome: ${outcome.outcome}.`,
        `Target preference: ${preferenceId} (${scope}).`,
        ...(apply
          ? ['Revoked preference will no longer enter future prompts.']
          : ['Preview only; no writes were performed.']),
      ],
      apply ? 'success' : 'secondary',
      apply ? undefined : [{ label: 'Insert apply command', command: cmd }],
    )
  }
  return commandError(MEMORY_USAGE)
}

async function runStrategiesCommand(
  v2: Extract<Awaited<ReturnType<typeof getV2>>, { status: 'available' }>,
  args: string[],
  apply: boolean,
  now: string,
): Promise<import('../types/chat').MemoryContentBlock> {
  const fixed = args.includes('--fixed')
  const cleanArgs = args.filter((arg) => arg !== '--fixed')
  if (cleanArgs.length === 0) {
    const outcome = await v2.operator.strategies({
      action: 'list',
      projectId: v2.projectId,
    })
    if (outcome.outcome !== 'ok') {
      return commandError('Strategy policies are not available for this store.')
    }
    return report(
      'Memory strategy policies',
      [
        `Strategy policy cells: ${outcome.cells.length} (bounded +-10% adaptation cap).`,
        ...outcome.cells.map(
          (cell) =>
            `- ${cell.strategyId}@${cell.strategyVersion} [${cell.taskClass}]: rankDelta=${cell.rankAdjustment.toFixed(4)} (prev ${cell.previousRankAdjustment.toFixed(4)}), tasks=${cell.matchedTasks}, repos=${cell.distinctRepos}, ci95=${cell.ciLower95.toFixed(3)}, offlineEligible=${cell.eligibleForOfflinePromotion ? 'yes' : 'no'}${cell.demoted ? `, demoted (${cell.demotionReason ?? 'harm'})` : ''}${cell.revoked ? ', revoked' : ''}`,
        ),
        ...(outcome.cells.length === 0
          ? ['No adaptive strategy policy cells recorded.']
          : []),
      ],
      'secondary',
    )
  }
  if (cleanArgs[0] === 'revert' && cleanArgs.length === 4) {
    const [, strategyId, strategyVersion, taskClass] = cleanArgs as [
      string,
      string,
      string,
      string,
    ]
    const revertMode = fixed ? ('fixed-default' as const) : ('previous' as const)
    const outcome = await v2.operator.strategies({
      action: 'revert',
      mode: apply ? 'apply' : 'preview',
      projectId: v2.projectId,
      strategyId,
      strategyVersion,
      taskClass,
      revertMode,
      nowIso: now,
    })
    if (outcome.outcome !== 'preview' && outcome.outcome !== 'applied') {
      return commandError(
        'error' in outcome && outcome.error.code === 'not-found'
          ? 'The requested strategy policy cell was not found.'
          : 'Strategy policy revert failed.',
      )
    }
    const cmd = `/memory strategies revert ${strategyId} ${strategyVersion} ${taskClass}${fixed ? ' --fixed' : ''} --apply`
    return report(
      'Memory strategy policies',
      [
        `Outcome: ${outcome.outcome}.`,
        `Cell: ${strategyId}@${strategyVersion} [${taskClass}] -> ${revertMode}.`,
        ...(outcome.cell
          ? [
              `Rank adjustment: ${outcome.cell.rankAdjustment.toFixed(4)}${outcome.cell.revoked ? ' (revoked to fixed defaults)' : ''}.`,
            ]
          : []),
        ...(apply ? [] : ['Preview only; no writes were performed.']),
      ],
      apply ? 'success' : 'secondary',
      apply ? undefined : [{ label: 'Insert apply command', command: cmd }],
    )
  }
  return commandError(MEMORY_USAGE)
}

async function runBackupCommand(
  v2: Extract<Awaited<ReturnType<typeof getV2>>, { status: 'available' }>,
  args: string[],
  apply: boolean,
  root: string,
): Promise<import('../types/chat').MemoryContentBlock> {
  if (args.length > 0) return commandError(MEMORY_USAGE)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const relDir = '.openbuff/memory/backups'
  const fileName = `memory-v2-${stamp}.sqlite`
  const relPath = `${relDir}/${fileName}`
  if (!apply) {
    return report(
      'Memory V2 backup',
      [
        'Outcome: preview.',
        `Target backup path: ${relPath}.`,
        'Backup uses consistent SQLite VACUUM INTO + PRAGMA quick_check + SHA-256 verification.',
        'Preview only; no writes were performed.',
      ],
      'secondary',
      [{ label: 'Insert apply command', command: '/memory backup --apply' }],
    )
  }
  const directory = createContainedProjectDirectory(root, relDir)
  directory.close()
  const destinationPath = path.resolve(root, relPath)
  const outcome = await v2.operator.backup({
    mode: 'apply',
    destinationPath,
  })
  if (outcome.outcome !== 'applied') {
    return commandError('Memory backup failed: consistent snapshot could not be created.')
  }
  return report(
    'Memory V2 backup',
    [
      'Outcome: applied.',
      `Backup file: ${relPath} (${outcome.receipt.bytes} bytes).`,
      `Schema: v${outcome.receipt.schemaVersion}; canonical events: ${outcome.receipt.canonicalEventCount}; last sequence: ${outcome.receipt.lastSequence}.`,
      `SHA-256: ${outcome.receipt.checksumSha256}.`,
    ],
    'success',
  )
}

async function runRestoreCommand(
  v2: Extract<Awaited<ReturnType<typeof getV2>>, { status: 'available' }>,
  args: string[],
  apply: boolean,
  root: string,
): Promise<import('../types/chat').MemoryContentBlock> {
  if (args.length !== 1) return commandError(MEMORY_USAGE)
  const requestedPath = args[0]!
  const pathParts = requestedPath.split('/')
  if (
    !requestedPath ||
    requestedPath.startsWith('/') ||
    requestedPath.includes('\\') ||
    pathParts.some((part) => !part || part === '.' || part === '..')
  ) {
    return commandError(
      'Restore requires a contained project-relative backup path.',
    )
  }
  const resolvedRoot = fs.realpathSync(root)
  const candidatePath = path.resolve(resolvedRoot, requestedPath)
  if (!candidatePath.startsWith(`${resolvedRoot}${path.sep}`)) {
    return commandError(
      'Restore requires a contained project-relative backup path.',
    )
  }
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(candidatePath)
  } catch {
    return commandError('Restore backup file does not exist.')
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return commandError(
      'Restore backup file must be a regular non-symlink file inside the project.',
    )
  }
  let resolvedCandidate: string
  try {
    resolvedCandidate = fs.realpathSync(candidatePath)
  } catch {
    return commandError(
      'Restore requires a contained project-relative backup path.',
    )
  }
  if (!resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`)) {
    return commandError(
      'Restore requires a contained project-relative backup path.',
    )
  }
  if (!(v2.repository instanceof BunSQLiteMemoryRepository)) return commandError('Restore requires the project SQLite repository.')
  const preRestoreRel = `.openbuff/memory/backups/pre-restore-${randomUUID()}.sqlite`
  let verification
  try {
    if (apply) createContainedProjectDirectory(resolvedRoot, '.openbuff/memory/backups').close()
    verification = v2.repository.restoreBackup({
      projectId: v2.projectId,
      backupPath: candidatePath,
      safetyPath: apply ? path.resolve(resolvedRoot, preRestoreRel) : undefined,
    })
  } catch {
    return commandError('Restore failed. Check the project identity, backup integrity and schema, and close other memory clients before retrying.')
  }
  if (!verification.valid) return commandError(`Restore verification failed: ${verification.issues.join('; ')}.`)
  if (!apply) {
    return report(
      'Memory V2 restore',
      [
        'Outcome: preview.',
        `Verified backup: ${requestedPath}.`,
        `Schema: v${verification.schemaVersion}; canonical events: ${verification.canonicalEventCount}; last sequence: ${verification.lastSequence}; integrity: ok.`,
        'Preview only. The live store was unchanged.',
      ],
      'secondary',
      [
        {
          label: 'Insert apply command',
          command: `/memory restore ${requestedPath} --apply`,
        },
      ],
    )
  }
  return report(
    'Memory V2 restore',
    [
      'Outcome: applied.',
      `Restored from: ${requestedPath} (schema v${verification.schemaVersion}, ${verification.canonicalEventCount} canonical events).`,
      `Pre-restore safety backup: ${preRestoreRel}.`,
    ],
    'success',
  )
}

async function runCompact(
  v2: Extract<Awaited<ReturnType<typeof getV2>>, { status: 'available' }>,
  args: string[],
  apply: boolean,
  confirm: boolean,
  root: string,
): Promise<import('../types/chat').MemoryContentBlock> {
  const options = parseCompactOptions(args)
  if (!options) return commandError(MEMORY_USAGE)
  if (apply && !confirm) return commandError(MEMORY_USAGE)
  const scope = {
    schemaVersion: 2 as const,
    projectId: v2.projectId,
    sessionId: MemorySessionIdSchema.parse(CLI_SESSION_ID),
  }
  if (!apply) {
    const outcome = await v2.operator.compact({
      ...scope,
      mode: 'preview',
      olderThanDays: options.olderThanDays,
      maxEvents: options.maxEvents,
    })
    if (outcome.outcome === 'preview') {
      const previewToken = await compactionPreviewVersion(
        v2,
        root,
        options,
        outcome,
      )
      return report(
        'Memory V2 compaction',
        [
          'Outcome: preview.',
          `Candidates: ${outcome.candidateCount}.`,
          `Archive estimate: ${outcome.archiveByteEstimate} bytes.`,
          `Preview version: ${previewToken}; project ${v2.projectId}; age ${options.olderThanDays} days; maximum ${options.maxEvents} candidate events.`,
          `One apply archives at most ${Math.min(options.maxEvents, 100)} events under the SDK batch cap; remaining candidates require another preview.`,
          `Warnings: ${outcome.warnings.length ? outcome.warnings.join('; ') : 'none'}.`,
          'Preview only; no writes were performed.',
        ],
        'secondary',
        [
          {
            label: 'Insert apply command',
            command: `/memory compact-memory --older-than-days ${options.olderThanDays} --max-events ${options.maxEvents} --preview-token ${previewToken} --apply --confirm`,
          },
        ],
      )
    }
    return report(
      'Memory V2 compaction',
      operationLines(outcome),
      isFailureOutcome(outcome) ? 'error' : 'secondary',
    )
  }
  const preview = await v2.operator.compact({
    ...scope,
    mode: 'preview',
    olderThanDays: options.olderThanDays,
    maxEvents: options.maxEvents,
  })
  if (preview.outcome !== 'preview') {
    return report(
      'Memory V2 compaction',
      operationLines(preview),
      isFailureOutcome(preview) ? 'error' : 'secondary',
    )
  }
  if (
    options.previewToken &&
    (await compactionPreviewVersion(v2, root, options, preview)) !==
      options.previewToken
  )
    return commandError(
      'Memory compaction preview expired: the project, source version or selected candidates changed. Run the same compaction preview again before applying. No archive was written.',
    )
  if (preview.candidateCount === 0 || preview.candidateEventIds.length === 0) {
    return report(
      'Memory V2 compaction',
      [
        'Outcome: no-op.',
        'No compaction candidates are eligible for archival.',
      ],
      'secondary',
    )
  }
  const inventory = await canonicalInventory(v2, 10_000)
  if (inventory.error) {
    return commandError(
      'Memory compaction failed: local output could not be created safely.',
    )
  }
  // Group-granular apply batch: recompute the selection from the canonical
  // inventory envelopes (claim.archived excluded) with the bounded apply
  // maxEvents, so an observation group is never split across the boundary.
  const inventoryEnvelopes: GCRelevantEnvelope[] = inventory.events
    .filter((event) => event.eventType !== 'claim.archived')
    .map((event) => ({
      eventType: event.eventType,
      eventId: event.eventId,
      sequence: event.sequence,
      occurredAt: event.occurredAt,
      payload: event.payload,
    }))
  const inventoryAsOf = inventoryEnvelopes.reduce(
    (max, envelope) => (envelope.occurredAt > max ? envelope.occurredAt : max),
    '1970-01-01T00:00:00.000Z',
  )
  const applySelection = selectCompactionCandidates({
    envelopes: inventoryEnvelopes,
    maxEvents: Math.min(options.maxEvents, 100),
    asOfTurnWall: inventoryAsOf,
  })
  const applyIds = applySelection.eventIds
  const byId = new Map<string, import('@openbuff/sdk').MemoryEventEnvelope>(
    inventory.events.map((event) => [event.eventId as string, event]),
  )
  const selected = applyIds
    .map((id) => byId.get(id))
    .filter(
      (event): event is import('@openbuff/sdk').MemoryEventEnvelope =>
        event !== undefined,
    )
  if (selected.length !== applyIds.length) {
    return commandError(
      'Memory compaction failed: local output could not be created safely.',
    )
  }
  const archiveLines = selected.map((event) => stableManifestJson(event))
  const archiveHash = `sha256:${createHash('sha256').update(stableManifestJson(archiveLines)).digest('hex')}`
  // The pre-apply local recovery mirror must use the same full 64-hex digest
  // filename as the SDK's canonical claim.archived path; a truncated name
  // would make the post-apply suffix check fail and leave the mirror as a
  // file the canonical claim never references.
  const fileName = `archive-${archiveHash.slice(7, 71)}.jsonl`
  const content = archiveLines.length > 0 ? `${archiveLines.join('\n')}\n` : ''
  if (Buffer.byteLength(content) > EXPORT_MAX_BYTES) {
    return commandError(
      'Memory compaction failed: local output could not be created safely.',
    )
  }
  const directory = createContainedProjectDirectory(
    root,
    '.openbuff/memory/archive',
  )
  try {
    try {
      directory.writeExclusive(fileName, content)
    } catch (error) {
      if (!(error instanceof ContainedFileIoError) || error.code !== 'exists')
        throw error
      const existing = readContainedProjectFile(
        root,
        `.openbuff/memory/archive/${fileName}`,
        EXPORT_MAX_BYTES,
      ).text
      if (existing !== content) throw error
    }
  } catch {
    directory.close()
    return commandError(
      'Memory compaction failed: local output could not be created safely.',
    )
  }
  directory.close()
  const outcome = await v2.operator.compact({
    ...scope,
    mode: 'apply',
    olderThanDays: options.olderThanDays,
    maxEvents: options.maxEvents,
  })
  if (outcome.outcome !== 'applied') {
    return report(
      'Memory V2 compaction',
      operationLines(outcome),
      isFailureOutcome(outcome) ? 'error' : 'secondary',
    )
  }
  if (
    outcome.archiveHash !== archiveHash ||
    !outcome.archivePath.endsWith(fileName)
  ) {
    // Legacy naming (pre-64-hex): older CLI versions wrote the pre-apply
    // mirror with an 8-hex truncated digest. Those files remain on disk as
    // recoverable artifacts but never match the canonical claim.archived
    // suffix, so surface them instead of leaving them invisible.
    const legacyMirrorNote = (() => {
      try {
        const archiveDir = '.openbuff/memory/archive'
        const entries = fs
          .readdirSync(path.join(root, archiveDir))
          .filter(
            (name) =>
              /^archive-[0-9a-f]{8}\.jsonl$/.test(name) && name !== fileName,
          )
        return entries.length > 0
          ? `Note: legacy 8-hex archive mirror file(s) ${entries.join(', ')} exist in ${archiveDir}; they predate the full-digest naming scheme and are not the canonical claim's archive file (${fileName} is authoritative).`
          : undefined
      } catch {
        return undefined
      }
    })()
    return report(
      'Memory V2 compaction',
      [
        'Outcome: applied.',
        `Archived: ${outcome.archivedEventIds.length} events.`,
        `Archive: ${outcome.archivePath} (${outcome.archiveHash}).`,
        `Counts: ${outcome.beforeCount} -> ${outcome.afterCount}; bytes: ${outcome.beforeBytes} -> ${outcome.afterBytes}.`,
        `Mismatch: expected archive file .openbuff/memory/archive/${fileName} (${archiveHash}) but canonical claim reports ${outcome.archivePath} (${outcome.archiveHash}); the local archive file may not match the canonical claim.`,
        ...(legacyMirrorNote ? [legacyMirrorNote] : []),
        `Warnings: ${outcome.warnings.length ? outcome.warnings.join('; ') : 'none'}.`,
      ],
      'warning',
    )
  }
  return report(
    'Memory V2 compaction',
    [
      'Outcome: applied.',
      `Archived: ${outcome.archivedEventIds.length} events.`,
      `Archive: ${outcome.archivePath} (${outcome.archiveHash}).`,
      `Counts: ${outcome.beforeCount} -> ${outcome.afterCount}; bytes: ${outcome.beforeBytes} -> ${outcome.afterBytes}.`,
      `Archive file: .openbuff/memory/archive/${fileName}.`,
      `Warnings: ${outcome.warnings.length ? outcome.warnings.join('; ') : 'none'}.`,
    ],
    'success',
  )
}

async function runExport(
  v2: Extract<Awaited<ReturnType<typeof getV2>>, { status: 'available' }>,
  args: string[],
  root: string,
): Promise<import('../types/chat').MemoryContentBlock> {
  const formatIndex = args.indexOf('--format')
  const format = formatIndex >= 0 ? args[formatIndex + 1] : 'json'
  if (format !== 'json' && format !== 'markdown')
    return commandError('Export format must be json or markdown.')
  const outcome = await v2.operator.exportManifest({
    schemaVersion: 2,
    projectId: v2.projectId,
    generatedAt: new Date().toISOString(),
    includeStale: args.includes('--include-stale'),
    rendering: format === 'markdown' ? 'json-and-markdown' : 'json',
  })
  if (outcome.outcome !== 'exported')
    return commandError(
      `Memory export failed: ${safeOperationMessage(outcome.error.message)} Retryable: ${outcome.error.retryable ? 'yes' : 'no'}.`,
    )
  const stem = `memory-v2-${outcome.manifest.checksum.slice(7, 23)}`
  const jsonName = `${stem}.json`
  const json = `${JSON.stringify(outcome.manifest, null, 2)}\n`
  if (Buffer.byteLength(json) > EXPORT_MAX_BYTES)
    return commandError('Memory export exceeds the bounded file size.')
  const directory = createContainedProjectDirectory(
    root,
    '.openbuff/memory/exports',
  )
  let jsonCreated = false
  try {
    try {
      directory.writeExclusive(jsonName, json)
      jsonCreated = true
    } catch (error) {
      if (!(error instanceof ContainedFileIoError) || error.code !== 'exists')
        throw error
      const existing = readContainedProjectFile(
        root,
        `.openbuff/memory/exports/${jsonName}`,
        EXPORT_MAX_BYTES,
      ).text
      if (existing !== json) throw error
    }
    const paths = [`.openbuff/memory/exports/${jsonName}`]
    if (format === 'markdown') {
      if (
        !outcome.markdown ||
        Buffer.byteLength(outcome.markdown) > EXPORT_MAX_BYTES
      )
        throw new ContainedFileIoError('too-large')
      const markdownName = `${stem}.md`
      try {
        directory.writeExclusive(markdownName, outcome.markdown)
      } catch (error) {
        if (!(error instanceof ContainedFileIoError) || error.code !== 'exists')
          throw error
        const existingMarkdown = readContainedProjectFile(
          root,
          `.openbuff/memory/exports/${markdownName}`,
          EXPORT_MAX_BYTES,
        ).text
        if (existingMarkdown !== outcome.markdown) throw error
      }
      paths.push(`.openbuff/memory/exports/${markdownName}`)
    }
    return report(
      'Memory V2 export',
      [
        `Created: ${paths.join(', ')}.`,
        `Checksum: ${outcome.manifest.checksum}.`,
        `Canonical events: ${outcome.manifest.canonicalEventCount}; exported: ${outcome.manifest.events.length}.`,
        `Warnings: ${outcome.manifest.warnings.length ? outcome.manifest.warnings.slice(0, 20).map(safeOperationMessage).join('; ') : 'none'}.`,
      ],
      'success',
    )
  } catch {
    if (jsonCreated) directory.remove(jsonName)
    return commandError(
      'Memory export failed: local output could not be created safely.',
    )
  } finally {
    directory.close()
  }
}

function stableManifestJson(value: unknown): string {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    typeof value === 'string'
  )
    return JSON.stringify(value)
  if (Array.isArray(value))
    return `[${value.map(stableManifestJson).join(',')}]`
  if (typeof value === 'object')
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableManifestJson((value as Record<string, unknown>)[key])}`,
      )
      .join(',')}}`
  return JSON.stringify(null)
}

async function runImport(
  v2: Extract<Awaited<ReturnType<typeof getV2>>, { status: 'available' }>,
  args: string[],
  apply: boolean,
  root: string,
): Promise<import('../types/chat').MemoryContentBlock> {
  if (args.length !== 1) return commandError(MEMORY_USAGE)
  if (!args[0]!.toLowerCase().endsWith('.json'))
    return commandError(
      'Memory import rejected: Import requires a project-relative JSON path.',
    )
  try {
    const manifest = MemoryExportManifestV2Schema.parse(
      JSON.parse(
        readContainedProjectFile(root, args[0]!, EXPORT_MAX_BYTES).text,
      ),
    )
    if (manifest.projectId !== v2.projectId)
      return commandError(
        'Memory import rejected: Manifest project does not match the current project.',
      )
    const { checksum: _checksum, ...checksumManifest } = manifest
    const checksum = `sha256:${createHash('sha256').update(stableManifestJson(checksumManifest)).digest('hex')}`
    if (checksum !== manifest.checksum)
      return commandError(
        'Memory import rejected: Manifest checksum is invalid.',
      )
    if (!apply)
      return report(
        'Memory V2 import preview',
        [
          `Validated ${args[0]}.`,
          `Events: ${manifest.events.length}; checksum: ${manifest.checksum}.`,
          'No writes were performed.',
        ],
        'secondary',
        [
          {
            label: 'Insert apply command',
            command: `/memory import ${args[0]} --apply`,
          },
        ],
      )
    const outcome = await v2.operator.importManifest({
      schemaVersion: 2,
      projectId: v2.projectId,
      manifest,
      rebuildId: deterministicId('import', manifest.checksum),
      projectionNames: [
        'tasks',
        'sessions',
        'artifacts',
        'claims',
        'evidence',
        'discoveries',
      ],
      pageSize: 100,
    })
    return report(
      'Memory V2 import',
      operationLines(outcome, [`Source: ${args[0]}.`]),
      outcome.outcome === 'imported' || outcome.outcome === 'no-op'
        ? 'success'
        : 'error',
    )
  } catch (error) {
    const message =
      error instanceof ContainedFileIoError && error.code === 'invalid-path'
        ? 'Import requires a project-relative JSON path.'
        : error instanceof ContainedFileIoError &&
            ['missing', 'not-regular', 'too-large'].includes(error.code)
          ? 'Import file is missing, not regular, or too large.'
          : 'The input could not be validated safely.'
    return commandError(`Memory import rejected: ${message}`)
  }
}

/** Bounded playbook rows rendered by the /memory playbooks report. */
const PLAYBOOKS_SHOWN = 30
/**
 * Bounded proposed transitions rendered by the same report. `report()` caps
 * output at 100 lines, so an unbounded transition list would silently drop
 * tail entries from the preview while `--apply` still performed them; the
 * enumeration and the apply batch share this bound so what was shown is what
 * apply performs — a hidden transition is strictly worse than a counted one.
 */
const PLAYBOOK_TRANSITIONS_SHOWN = 60

function describePlaybookLifecycleAction(
  action: PlaybookLifecycleAction,
): string {
  switch (action.kind) {
    case 'promote':
      return `Promote ${action.title} → active/warn (${action.reason})`
    case 'verify':
      return `Verify ${action.title} → verified (${action.reason})`
    default:
      return `Retire ${action.title} → retired/${
        action.kind === 'retire-noise' ? 'noise' : 'dud'
      } (${action.reason})`
  }
}

/**
 * `/memory playbooks` — the Phase-4 operator report over the procedural
 * memory surface: every playbook row for this workspace regardless of
 * status/expiry, plus the pure lifecycle evaluator's proposed transitions.
 * Dry-run by default; `--apply` performs the proposed transitions through the
 * repository's optional operator members. Enforcement is never flipped to
 * 'block' here: promote flips inject-only → warn only, and verified → block
 * stays an operator decision (see the design doc's warn→block verdict).
 */
async function runPlaybooks(
  v2: Extract<Awaited<ReturnType<typeof getV2>>, { status: 'available' }>,
  apply: boolean,
  expectedRevision?: string,
): Promise<import('../types/chat').MemoryContentBlock> {
  if (typeof v2.repository.listAllPlaybooks !== 'function')
    return commandError(
      'Memory playbooks are not available for this memory repository.',
    )
  const rows = await v2.repository.listAllPlaybooks(v2.projectId)
  const shadowSummaries =
    typeof v2.repository.getPlaybookShadowSummaries === 'function'
      ? await v2.repository.getPlaybookShadowSummaries(v2.projectId)
      : undefined
  const currentRevision = computePlaybookLifecycleRevision(rows, shadowSummaries)
  if (apply && !expectedRevision) return commandError('Run /memory playbooks first and apply with --review-revision <revision>.')
  if (apply && expectedRevision !== currentRevision) {
    return commandError(
      `Stale playbook review revision (${expectedRevision} !== ${currentRevision}); re-run /memory playbooks to inspect current counters before applying.`,
    )
  }
  const nowMs = Date.now()
  const actions = evaluatePlaybookLifecycle(rows, { nowMs, shadowSummaries })
  // The evaluator's output is deterministically playbookId code-point
  // sorted, so the bounded prefix below is the same batch in preview and
  // apply: the operator consents against exactly what --apply performs, and
  // a hidden transition is strictly worse than a counted one.
  const shownActions = actions.slice(0, PLAYBOOK_TRANSITIONS_SHOWN)
  const hiddenActionCount = actions.length - shownActions.length
  const lines = [
    `Playbooks: ${rows.length} total. (review revision: ${currentRevision})`,
    ...rows.slice(0, PLAYBOOKS_SHOWN).map((row) => {
      const shadow = shadowSummaries?.get(row.playbookId)
      const shadowSuffix =
        shadow && shadow.playbookUpdatedAt === row.updatedAt
          ? `, shadow eligible ${shadow.eligibleFires} (satisfied ${shadow.prerequisitesSatisfiedCount}, missed ${shadow.wouldWarnCount}, shadow FP ${shadow.falsePositives})`
          : ''
      const lastAt =
        shadow?.lastObservedAt !== undefined &&
        row.counters.lastFiredAt !== undefined
          ? Math.max(row.counters.lastFiredAt, shadow.lastObservedAt)
          : (row.counters.lastFiredAt ?? shadow?.lastObservedAt ?? row.createdAt)
      return `- [${row.status}/${row.enforcement}] ${row.title} — fired ${row.counters.fired}, blocked ${row.counters.blocked}, complied ${row.counters.compliedAfterBlock}, FP ${row.counters.falsePositives}, bypassed ${row.counters.bypassed}${shadowSuffix}, last fired ${formatAge(
        Math.max(0, nowMs - lastAt),
      )} ago`
    }),
    ...(rows.length > PLAYBOOKS_SHOWN
      ? [`Showing the first ${PLAYBOOKS_SHOWN} of ${rows.length} playbooks.`]
      : []),
    ...(actions.length === 0
      ? ['No lifecycle transitions proposed.']
      : [
          'Proposed lifecycle transitions:',
          ...shownActions.map(
            (action) => `- ${describePlaybookLifecycleAction(action)}`,
          ),
          ...(hiddenActionCount > 0
            ? [
                `Showing the first ${PLAYBOOK_TRANSITIONS_SHOWN} of ${actions.length} proposed transitions; --apply performs the shown batch.`,
              ]
            : []),
        ]),
  ]
  if (!apply)
    return report(
      'Memory playbooks',
      lines,
      'secondary',
      actions.length > 0
        ? [
            {
              label: 'Insert apply command',
              command: `/memory playbooks --review-revision ${currentRevision} --apply`,
            },
          ]
        : undefined,
    )
  if (
    typeof v2.repository.setPlaybookStatus !== 'function' ||
    typeof v2.repository.upsertPlaybookByTriggerSignature !== 'function'
  )
    return commandError(
      'Memory playbook lifecycle changes are not available for this memory repository.',
    )
  if (actions.length === 0)
    return report(
      'Memory playbooks',
      [
        'Outcome: no-op.',
        'No lifecycle transitions are proposed for this workspace.',
      ],
      'secondary',
    )
  // Actions derive from these same rows, so every action's row is present.
  // Promote refreshes the row through the signature upsert, so the row's
  // CURRENT title/instruction/trigger/scope/provenance/expiry are passed
  // verbatim — the upsert refreshes exactly those fields, and copying them
  // byte-for-byte avoids clobbering operator edits while flipping enforcement
  // to 'warn'.
  const rowsById = new Map(rows.map((row) => [row.playbookId, row] as const))
  for (const action of shownActions) {
    if (action.kind === 'promote') {
      const row = rowsById.get(action.playbookId)!
      await v2.repository.upsertPlaybookByTriggerSignature({
        workspaceId: v2.projectId,
        title: row.title,
        instruction: row.instruction,
        trigger: row.trigger,
        scope: row.scope,
        status: 'active',
        enforcement: 'warn',
        provenance: row.provenance,
        // The row's CURRENT expiry is part of those current contents: the
        // repository's UPDATE binds expires_at unconditionally from this
        // field, so omitting it would silently clear an operator-set expiry.
        ...(row.expiresAt !== undefined ? { expiresAt: row.expiresAt } : {}),
      })
    } else {
      await v2.repository.setPlaybookStatus(action.playbookId, action.to)
    }
  }
  return report(
    'Memory playbooks',
    [
      'Outcome: applied.',
      ...shownActions.map(
        (action) => `Applied: ${describePlaybookLifecycleAction(action)}.`,
      ),
      // Never a silent partial apply: the unperformed remainder is counted
      // explicitly so the operator knows the shown batch was a batch.
      ...(hiddenActionCount > 0
        ? [
            `${hiddenActionCount} more proposed transitions remain; re-run /memory playbooks to review the next batch.`,
          ]
        : []),
    ],
    'success',
  )
}

async function runPlaybooksFlagFalsePositive(
  v2: Extract<Awaited<ReturnType<typeof getV2>>, { status: 'available' }>,
  playbookId: string,
  apply: boolean,
): Promise<import('../types/chat').MemoryContentBlock> {
  if (!playbookId) return commandError(MEMORY_USAGE)
  if (typeof v2.repository.listAllPlaybooks !== 'function') {
    return commandError(
      'Memory playbooks are not available for this memory repository.',
    )
  }
  const rows = await v2.repository.listAllPlaybooks(v2.projectId)
  const target = rows.find((r) => r.playbookId === playbookId)
  if (!target) {
    return commandError(`Playbook not found: ${playbookId}.`)
  }
  if (!apply) {
    return report(
      'Memory playbook false-positive feedback',
      [
        'Outcome: preview.',
        `Target rule: "${target.title}" (${target.playbookId}, ${target.status}/${target.enforcement}).`,
        'Would record operator false-positive feedback to block promotion or count toward noise retirement.',
        'Preview only; no writes were performed.',
      ],
      'secondary',
      [
        {
          label: 'Insert apply command',
          command: `/memory playbooks flag-fp ${playbookId} --apply`,
        },
      ],
    )
  }
  if (
    target.enforcement === 'inject-only' &&
    typeof v2.repository.recordPlaybookShadowObservation === 'function'
  ) {
    await v2.repository.recordPlaybookShadowObservation({
      playbookId: target.playbookId,
      triggerSignature: target.triggerSignature,
      playbookUpdatedAt: target.updatedAt,
      actorAgentType: 'operator',
      actionKey: `operator-fp:${Date.now()}:${randomUUID().slice(0, 8)}`,
      applicable: true,
      prerequisitesSatisfied: false,
      wouldWarn: true,
      missingCount: 1,
      outcome: 'falsePositive',
      observedAt: Date.now(),
    })
  } else if (typeof v2.repository.recordPlaybookGateOutcome === 'function') {
    await v2.repository.recordPlaybookGateOutcome(
      target.playbookId,
      'falsePositive',
    )
  } else {
    return commandError(
      'False-positive feedback is not supported by this memory repository.',
    )
  }
  return report(
    'Memory playbook false-positive feedback',
    [
      'Outcome: applied.',
      `Recorded false-positive feedback for "${target.title}" (${target.playbookId}).`,
    ],
    'success',
  )
}

/**
 * The concrete delta `--apply` performs against an existing same-signature
 * row, one phrase per changing dimension: the inject-only demotion, the
 * status change, and the expiry disposition. The preview renders these as
 * delta lines and the apply report repeats the same lines, so the operator
 * consents against the existing row's delta — never against the proposal's
 * desired state alone. An unchanged dimension yields no phrase, so the
 * delta enumerates exactly what changes.
 */
function playbookProposalDeltaPhrases(
  existing: MemoryPlaybook,
  proposal: PlaybookProposal,
): Array<{ label: string; phrase: string }> {
  const phrases: Array<{ label: string; phrase: string }> = []
  // Shadow-channel semantics are unchanged: the verb still writes
  // inject-only, so re-proposing a lifecycle-promoted rule DEMOTES it — the
  // demotion is surfaced here, never refused or silently performed.
  if (existing.enforcement !== 'inject-only')
    phrases.push({
      label: 'Enforcement',
      phrase: `${existing.enforcement} → inject-only (shadow channel)`,
    })
  if (existing.status !== 'active')
    phrases.push({ label: 'Status', phrase: `${existing.status} → active` })
  const proposed = proposal.expiresAt
  const current = existing.expiresAt
  // Never a silent clear: every expiry disposition is stated —
  // preserved-from-existing, newly-set, or changed.
  if (proposed === undefined && current !== undefined)
    phrases.push({
      label: 'Expiry',
      phrase: `${current} preserved from the existing rule`,
    })
  else if (proposed !== undefined && current === undefined)
    phrases.push({ label: 'Expiry', phrase: `newly set to ${proposed}` })
  else if (
    proposed !== undefined &&
    current !== undefined &&
    proposed !== current
  )
    phrases.push({ label: 'Expiry', phrase: `${current} → ${proposed}` })
  return phrases
}

/**
 * `/memory playbooks propose <project-relative-json-path> [--apply]` — the
 * Phase-4 candidate authoring path: an operator authors a candidate rule
 * from a contained, bounded JSON proposal file. Dry-run by default
 * (validate and preview the exact rule, no writes); `--apply` writes it
 * through the repository's trigger-signature upsert, which refreshes an
 * existing same-signature row in place rather than inserting a duplicate.
 *
 * Because that refresh is a write against an existing rule, the verb
 * consults the existing row first and surfaces its concrete delta — the
 * inject-only demotion (a lifecycle-promoted 'warn' rule rides back down
 * to the shadow channel), the status change, and the expiry disposition —
 * in both the preview and the apply report, and forwards the existing
 * row's expiry when the proposal omits one: the repository's UPDATE binds
 * expires_at unconditionally from the upsert's `playbook.expiresAt ??
 * null`, so omitting the field would silently clear an operator-set expiry
 * — the exact defect class the promote path was repaired for. The operator
 * consents against the delta, never against the proposal's desired state
 * alone.
 *
 * Candidates always ride the inject-only shadow channel — status 'active',
 * enforcement 'inject-only' — per the design doc's §Candidate pipeline: a
 * status 'candidate' row is invisible to both gate and band and could
 * never accumulate counters, while an active/inject-only row is rendered by
 * the band and shadow-fired by the gate — so authoring can never enforce,
 * and promotion to 'warn' stays the lifecycle evaluator's decision. The
 * proposal is strict-parsed with the store's own field limits, so anything
 * that previews cleanly also passes the store's write-time
 * MemoryPlaybookSchema validation.
 */
async function runPlaybooksPropose(
  v2: Extract<Awaited<ReturnType<typeof getV2>>, { status: 'available' }>,
  proposalPath: string,
  apply: boolean,
  root: string,
): Promise<import('../types/chat').MemoryContentBlock> {
  if (!proposalPath || !proposalPath.toLowerCase().endsWith('.json'))
    return commandError(MEMORY_USAGE)
  let text: string
  try {
    text = readContainedProjectFile(root, proposalPath, EXPORT_MAX_BYTES).text
  } catch (error) {
    // Sanitized contained-read failure (runImport's convention): the user
    // sees the fixed cause, never the file contents or an absolute path.
    const message =
      error instanceof ContainedFileIoError && error.code === 'invalid-path'
        ? 'Proposal requires a project-relative JSON path.'
        : error instanceof ContainedFileIoError &&
            ['missing', 'not-regular', 'too-large'].includes(error.code)
          ? 'Proposal file is missing, not regular, or too large.'
          : 'The proposal could not be validated safely.'
    return commandError(`Memory playbook proposal rejected: ${message}`)
  }
  let proposal: PlaybookProposal
  try {
    proposal = parsePlaybookProposal(JSON.parse(text))
  } catch (error) {
    // A malformed body and a schema-invalid one both fail here with clean,
    // bounded messages — never zod's raw multi-line dump, never file text.
    return commandError(
      error instanceof PlaybookProposalError
        ? error.message
        : 'The proposal could not be validated safely.',
    )
  }
  // Fail closed before anything is shown or written: the existing-row read
  // is load-bearing for the preservation/delta contract — without it this
  // verb could not see the same-signature row it is about to refresh, would
  // silently clear its operator-set expiry, and would demote a promoted
  // rule with no delta surfaced. A repository without the read must refuse
  // authoring cleanly, mirroring the writer-absent check below.
  if (typeof v2.repository.listAllPlaybooks !== 'function')
    return commandError(
      'Memory playbooks are not available for this memory repository.',
    )
  const rows = await v2.repository.listAllPlaybooks(v2.projectId)
  const { title, instruction, trigger, scope } = proposal
  const triggerSignature = computeTriggerSignature(trigger, scope)
  const existing = rows.find((row) => row.triggerSignature === triggerSignature)
  // Expiry preservation (the promote-repair precedent): an explicitly
  // proposed expiry is honored as intent, and a proposal without one
  // forwards the existing row's operator-set expiry instead of dropping
  // the field — never a silent clear.
  const effectiveExpiresAt = proposal.expiresAt ?? existing?.expiresAt
  const deltaPhrases = existing
    ? playbookProposalDeltaPhrases(existing, proposal)
    : []
  const deltaLines = deltaPhrases.map(
    ({ label, phrase }) => `${label}: ${phrase}.`,
  )
  const deltaSummary = deltaPhrases.length
    ? deltaPhrases.map(({ phrase }) => phrase).join('; ')
    : 'no enforcement, status, or expiry change; row contents are refreshed from the proposal'
  // The preview renders the EFFECTIVE state — the row a write would
  // produce — so the Expires-at line shows the preserved expiry when the
  // proposal omits one.
  const effectiveProposal: PlaybookProposal = {
    ...proposal,
    ...(effectiveExpiresAt !== undefined
      ? { expiresAt: effectiveExpiresAt }
      : {}),
  }
  if (!apply)
    return report(
      'Memory playbook proposal',
      [
        ...renderPlaybookProposalLines(effectiveProposal),
        ...(existing
          ? [
              `Existing rule found: "${existing.title}" (${existing.status}/${existing.enforcement}${existing.expiresAt !== undefined ? `, expires at ${existing.expiresAt}` : ''}).`,
              ...deltaLines,
              `Would update the existing rule (signature ${triggerSignature}): ${deltaSummary}.`,
            ]
          : [
              `Would create: active/inject-only shadow candidate (signature ${triggerSignature}).`,
            ]),
        'Preview only; no writes were performed.',
      ],
      'secondary',
      [
        {
          label: 'Insert apply command',
          command: `/memory playbooks propose ${proposalPath} --apply`,
        },
      ],
    )
  // Fail closed before the only write: a repository without the signature
  // writer must refuse authoring cleanly, never throw mid-write.
  if (typeof v2.repository.upsertPlaybookByTriggerSignature !== 'function')
    return commandError(
      'Memory playbook authoring is not available for this memory repository.',
    )
  await v2.repository.upsertPlaybookByTriggerSignature({
    workspaceId: v2.projectId,
    title,
    instruction,
    trigger,
    scope,
    status: 'active',
    enforcement: 'inject-only',
    // Conditional spread (the promote-repair precedent): the repository's
    // UPDATE binds expires_at from this field unconditionally, so the field
    // is present only when one side actually carries an expiry — never a
    // silent clear.
    ...(effectiveExpiresAt !== undefined
      ? { expiresAt: effectiveExpiresAt }
      : {}),
    provenance: {
      origin: 'user',
      recordedBy: 'memory-cli',
      sourceEventIds: [],
      metadata: {},
    },
  })
  if (!existing)
    return report(
      'Memory playbook proposal',
      [
        'Outcome: applied.',
        `Created candidate: ${title} (active/inject-only — shadow channel).`,
      ],
      'success',
    )
  return report(
    'Memory playbook proposal',
    [
      'Outcome: applied.',
      `Updated existing rule "${existing.title}" (signature ${triggerSignature}).`,
      ...deltaLines,
      'Id, createdAt, and counters are preserved; row contents are refreshed from the proposal.',
    ],
    'success',
  )
}

async function canonicalInventory(
  v2: Extract<Awaited<ReturnType<typeof getV2>>, { status: 'available' }>,
  maximum: number,
): Promise<{
  events: import('@openbuff/sdk').MemoryEventEnvelope[]
  complete?: boolean
  error?: { message: string }
}> {
  const events: import('@openbuff/sdk').MemoryEventEnvelope[] = []
  const cursors = new Set<string>()
  let afterEventId: import('@openbuff/sdk').MemoryEventId | undefined
  const pageBound = Math.min(100, Math.ceil(maximum / 1_000) + 1)
  for (
    let pageIndex = 0;
    pageIndex < pageBound && events.length < maximum;
    pageIndex++
  ) {
    const page = await v2.repository.export({
      schemaVersion: 2,
      projectId: v2.projectId,
      ...(afterEventId ? { afterEventId } : {}),
      limit: Math.min(1_000, maximum - events.length),
    })
    if (page.outcome !== 'page')
      return {
        events: [],
        error: { message: 'Canonical inventory is temporarily unavailable.' },
      }
    const parsedEvents: import('@openbuff/sdk').MemoryEventEnvelope[] = []
    for (const candidate of page.events) {
      const parsed = MemoryEventEnvelopeSchema.safeParse(candidate)
      // Tolerant reader: an unparseable row (e.g. a future additive event
      // type the repo already drops) is skipped rather than aborting the
      // page. A wrong-project row remains a hard integrity failure.
      if (!parsed.success) continue
      if (parsed.data.projectId !== v2.projectId)
        return {
          events: [],
          error: { message: 'Canonical inventory failed validation.' },
        }
      parsedEvents.push(parsed.data)
    }
    // A page that is entirely dropped rows is legitimately empty while the
    // cursor advances, so only a non-advancing cursor is a hard failure. The
    // cursor is authoritative from the repo and is never tied to the last
    // parsed event id (the last raw row may have been dropped).
    if (page.nextAfterEventId) {
      if (
        page.nextAfterEventId === afterEventId ||
        cursors.has(page.nextAfterEventId)
      )
        return {
          events: [],
          error: { message: 'Canonical inventory pagination did not advance.' },
        }
      cursors.add(page.nextAfterEventId)
    }
    events.push(...parsedEvents)
    if (!page.nextAfterEventId) return { events, complete: true }
    afterEventId = page.nextAfterEventId
  }
  return events.length >= maximum
    ? { events, complete: false }
    : {
        events: [],
        error: { message: 'Canonical inventory exceeded its page bound.' },
      }
}

export async function handleMemoryCommandBlocks(
  rawArgs: string,
  deps: MemoryCommandDeps = defaultDeps,
): Promise<import('../types/chat').MemoryContentBlock> {
  try {
    const parsed = parseArgs(rawArgs)
    if (parsed.command === 'prune') return await runPruneBlock(deps)
    if (parsed.command === 'status') return await runStatusBlock(deps)
    if (parsed.command === 'operator')
      return await runReviewedMemoryCommand(rawArgs, () => getV2(deps))
    return await runV2Command(rawArgs, deps)
  } catch {
    return commandError(
      'The memory operation could not be completed safely. Please retry.',
    )
  }
}

export async function buildMemoryContentBlock(
  rawArgs: string,
  deps: MemoryCommandDeps = defaultDeps,
): Promise<import('../types/chat').MemoryContentBlock> {
  return handleMemoryCommandBlocks(rawArgs, deps)
}

async function runStatusBlock(
  deps: MemoryCommandDeps,
): Promise<import('../types/chat').MemoryContentBlock> {
  try {
    const context = await getStatusContext(deps)
    let v2Lines: string[] | undefined
    let memoryV2Status:
      | 'healthy'
      | 'degraded'
      | 'unavailable'
      | 'unknown'
      | undefined
    if (deps.getMemoryV2) {
      const v2 = await getV2(deps)
      try {
        if (v2.status === 'available') {
          const [health, kernel, inventory] = await Promise.all([
            v2.repository.health({ schemaVersion: 2, projectId: v2.projectId }),
            v2.repository.kernelHealth(),
            canonicalInventory(v2, 1_000),
          ])
          memoryV2Status =
            health.status === 'healthy' ||
            health.status === 'degraded' ||
            health.status === 'unavailable'
              ? health.status
              : 'unknown'
          const migration = !inventory.error
            ? [...inventory.events]
                .reverse()
                .find((event) => event.eventType === 'migration.v1.imported')
            : undefined
          const migrationPayload = migration
            ? V1MigrationPayloadSchema.safeParse(migration.payload)
            : undefined
          const storeLines = inventory.error
            ? []
            : await storeObservabilityLines(v2, inventory.events)
          v2Lines = [
            `Memory authority: requested ${v2.requestedAuthority}; active ${v2.effectiveAuthority}.`,
            RELEASE_N_AUTHORITY_WARNING,
            `V1 compatibility shadow: ${context ? 'available' : 'not yet available'}.`,
            `Memory V2: ${health.status}; repository authority ${health.authority.kind}; backend ${health.backend.backendId}.`,
            migrationPayload?.success
              ? `Last V1 import: revision ${migrationPayload.data.sourceRevision ?? 'unknown'}; checksum ${migrationPayload.data.sourceChecksum?.slice(0, 24) ?? 'unknown'}; identity ${migrationPayload.data.legacyRecordKey.slice(0, 64)}.`
              : 'Last V1 import: unavailable.',
            'Last parity: unavailable in this command session.',
            `Schema ${kernel.schemaVersion ?? 'unknown'}; capabilities ${health.backend.capabilities.join(', ')}; events ${inventory.error ? 'unavailable' : inventory.events.length}; projection ${kernel.projectionCursor ?? 'unknown'}.`,
            ...storeLines,
            `Degradation: ${health.issues.length ? health.issues.map(safeOperationMessage).join('; ') : 'none'}.`,
          ]
        } else {
          memoryV2Status = 'unavailable'
          v2Lines = [
            `Memory authority: requested ${v2.requestedAuthority}; active ${v2.effectiveAuthority}.`,
            RELEASE_N_AUTHORITY_WARNING,
            `V1 compatibility shadow: ${context ? 'available' : 'not yet available'}.`,
            `Memory V2: ${safeOperationMessage(v2.degradation)}`,
          ]
        }
      } finally {
        if (v2.status === 'available') await v2.release?.()
      }
    }
    if (!context)
      return {
        type: 'memory',
        state: 'empty',
        ...(v2Lines ? { v2Lines } : {}),
        ...(memoryV2Status ? { memoryV2Status } : {}),
      }
    return {
      type: 'memory',
      state: 'status',
      revision: context.memory.revision,
      updatedAt: context.memory.updatedAt,
      goal: context.goal,
      goalPreview: context.goalPreview,
      isGoalTruncated: context.isGoalTruncated,
      counts: {
        decisions: context.memory.decisions.length,
        requirements: context.memory.requirements.length,
        editsMade: context.memory.editsMade.length,
        validationResults: context.memory.validationResults.length,
        blockers: context.memory.blockers.length,
        nextActions: context.memory.nextActions.length,
      },
      evidence: {
        fresh: context.live,
        stale: context.stale,
        total: context.reconciled.evidence.length,
      },
      stalePaths: context.stalePaths,
      totalStaleCount: context.totalStaleCount,
      ...(v2Lines ? { v2Lines } : {}),
      ...(memoryV2Status ? { memoryV2Status } : {}),
    }
  } catch {
    return {
      type: 'memory',
      state: 'error',
      message: 'Memory status failed safely. Please retry.',
    }
  }
}

async function runPruneBlock(
  deps: MemoryCommandDeps,
): Promise<import('../types/chat').MemoryContentBlock> {
  try {
    const outcome = await getPruneOutcome(deps)
    if (outcome.status === 'no-record') {
      return { type: 'memory', state: 'no-record' }
    }
    if (outcome.status === 'failed') {
      return {
        type: 'memory',
        state: 'failed',
        reason: outcome.reason,
        cause: PRUNE_FAILURE_CAUSES[outcome.reason],
        removed: outcome.removed,
        remaining: outcome.remaining,
      }
    }
    if (outcome.removed === 0) {
      return {
        type: 'memory',
        state: 'nothing-to-prune',
        remaining: outcome.remaining,
      }
    }
    return {
      type: 'memory',
      state: 'pruned',
      removed: outcome.removed,
      remaining: outcome.remaining,
    }
  } catch {
    return {
      type: 'memory',
      state: 'error',
      message: 'Memory prune failed safely. Please retry.',
    }
  }
}

export async function handleMemoryCommand(
  rawArgs: string,
  deps: MemoryCommandDeps = defaultDeps,
): Promise<string> {
  // Preserve string API for tests by delegating to the block API and
  // converting back to the legacy plain-text format — no duplicated journal logic.
  const block = await handleMemoryCommandBlocks(rawArgs, deps)
  return memoryBlockToString(block)
}

export { formatAge, pluralizeEntries }
