import { createHash } from 'node:crypto'

import {
  normalizeRecordDecisionEvidencePath,
  recordDecisionParams,
  type RecordDecisionDurability,
} from '@codebuff/common/tools/params/tool/record-decision'

import { deriveClaimId } from '@codebuff/common/util/claim-identity'
import { STABLE_CHUNK_ID_RE } from '@codebuff/common/util/contradiction-detector'
import { classifyMemoryArtifactPath } from '@codebuff/common/util/memory-artifact-policy'
import { decodeReadCapabilityToken } from '@codebuff/common/util/content-hash'
import { rawReadBasesMatch } from '@codebuff/common/util/raw-read-basis'
import { redactSecretValues } from '@codebuff/common/util/redact-secrets'
import { deriveDeterministicCandidateFromEpisode } from '@codebuff/common/types/memory-six-layer'

import {
  MemoryAppendOutcomeSchema,
  MemoryAppendRequestSchema,
  MemoryEventIdSchema,
  ObservationIdSchema,
  MemoryExportOutcomeSchema,
  MemoryQueryOutcomeSchema,
  MemoryRetrievalRequestSchema,
  MemoryVerifyRequestSchema,
  MemoryTurnContextV2Schema,
  QueryCategoryCountsSchema,
  QueryDegradationSummarySchema,
  type MemoryAuthorityMode,
  type MemoryEventDraft,
  type MemoryEventId,
  type MemoryJsonValue,
  type MemoryRetrievalResult,
  type MemorySelector,
  type MemorySessionId,
  type TaskId,
} from '@codebuff/common/types/memory-v2'
import type {
  AgentOutput,
  AgentState,
  MemoryAuthorityReasonCode,
  MemoryParityStateV2,
  MemoryRuntimeStateV2,
} from '@codebuff/common/types/session-state'
import {
  fileMutationResultV1Schema,
  getConfirmedAppliedActionsV1,
  readFilesResultV1Schema,
} from '@codebuff/common/tools/results/filesystem'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { ToolResultOutput } from '@codebuff/common/types/messages/content-part'
import type { WorkspaceStateV1 } from '@codebuff/common/types/workspace-state'

import {
  createMemoryEventDraft,
  deriveMemorySessionId,
  deriveObservationId,
  deriveQueryId,
  deriveTaskId,
} from './event-factory'
import { importTaskMemoryV1, type V1MigrationOutcome } from './v1-migration'
import { correlateUsage } from './usage-observer'
import {
  getEffectiveMemoryAuthority,
  type MemoryRepositoryV2,
  type MemoryV2ClientConfig,
} from './types'

const MAX_QUERY_LENGTH = 8_192
const MAX_PATHS = 32
const MAX_ACTIONS = 32
const MAX_CANONICAL_NODES = 512
const MAX_CONFLICT_RETRIES = 2
const MAX_TAIL_EXPORT_PAGES = 10
const MAX_PARITY_COUNT_ENTRIES = 64
const FINISH_TURN_TIMEOUT_MS = 2_000
const MAX_VERIFY_PER_CAPTURE = 5
const MAX_VERIFY_STORED = 10
const VERIFY_DIGEST_RE = /^[a-z0-9][a-z0-9+.-]{0,31}:[A-Fa-f0-9]{16,256}$/
const MAX_CHUNKS = 10
const MAX_LINES = 10_000_000
const CHUNK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/

type QueryTerminal = NonNullable<
  MemoryRuntimeStateV2['pendingTerminal']
>['query']

type TailDerivationResult =
  | { kind: 'empty' }
  | { kind: 'found'; eventId: MemoryEventId }
  | { kind: 'failed' }

type PreparationOperation = {
  generation: number
  signal?: AbortSignal
  runtimeState?: MemoryRuntimeStateV2
  queryTerminal?: QueryTerminal
  ready: boolean
}

const CAPTURE_KINDS: Readonly<Record<string, string>> = {
  read_files: 'read',
  code_search: 'search',
  find_files_matching_content: 'search',
  list_directory: 'list',
  glob: 'list',
  git_status: 'discovery',
  inspect_workspace: 'discovery',
  get_task: 'discovery',
  get_change_review_bundle: 'review',
  run_targeted_validation: 'validation',
  run_file_change_hooks: 'validation',
  inspect_environment: 'discovery',
  get_affected_tests: 'test',
  get_build_targets: 'build',
  inspect_codebase_structure: 'discovery',
  inspect_feature_completeness: 'review',
  evaluate_audit_coverage: 'review',
  query_index: 'search',
  write_file: 'mutation',
  str_replace: 'mutation',
  create_plan: 'plan',
  architect: 'reasoning',
  thinker: 'reasoning',
  think_deeply: 'reasoning',
  edit_transaction: 'mutation',
  replace_range: 'mutation',
  write_audit_findings: 'mutation',
  record_decision: 'decision',
}

const DIMENSION_MAP: Readonly<Record<string, 'tests' | 'validation'>> = {
  run_targeted_validation: 'tests',
  run_file_change_hooks: 'tests',
  get_change_review_bundle: 'validation',
}

function inferCoverageDimension(
  toolName: string,
): 'tests' | 'validation' | undefined {
  return DIMENSION_MAP[toolName]
}

export type ObservationKindHint =
  | 'decision'
  | 'fact'
  | 'discovery'
  | 'outcome'
  | 'constraint'

const DECISION_TOOL_NAMES: ReadonlySet<string> = new Set(['create_plan'])
const REASONING_TOOL_NAMES: ReadonlySet<string> = new Set([
  'architect',
  'thinker',
  'think_deeply',
])
const DECISION_STRUCTURAL_KEYS: ReadonlyArray<string> = [
  'decision',
  'conclusion',
  'recommendation',
  'plan',
  'chosen',
  'selected',
  'approach',
]
const DECISION_RE =
  /\b(decision|decide[sd]?|conclusion|recommendation|chosen|selected|approach|plan)\b/i

const CONSTRAINT_STRUCTURAL_KEYS: ReadonlyArray<string> = [
  'constraint',
  'constraints',
  'adr',
  'requirement',
  'requirements',
  'rule',
]
const CONSTRAINT_RE =
  /\b(constraint|adr|must not|must|required|requirement|prohibit|forbidden)\b/i

function hasNonEmptyField(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) return value.length > 0
  if (value !== null && typeof value === 'object')
    return Object.keys(value).length > 0
  return false
}

function valuesContainDecisionSignal(
  values: Record<string, unknown>[],
): boolean {
  for (const value of values.slice(0, 16)) {
    for (const key of DECISION_STRUCTURAL_KEYS) {
      const candidate = value[key]
      if (candidate === undefined || !hasNonEmptyField(candidate)) continue
      if (typeof candidate === 'string') {
        if (DECISION_RE.test(candidate.slice(0, 2048))) return true
      } else {
        return true
      }
    }
    for (const key of [
      'summary',
      'detail',
      'content',
      'text',
      'reasoning',
    ] as const) {
      const candidate = value[key]
      if (
        typeof candidate === 'string' &&
        DECISION_RE.test(candidate.slice(0, 2048))
      )
        return true
    }
  }
  return false
}

function valuesContainConstraintSignal(
  values: Record<string, unknown>[],
): boolean {
  for (const value of values.slice(0, 16)) {
    for (const key of CONSTRAINT_STRUCTURAL_KEYS) {
      const candidate = value[key]
      if (candidate === undefined || !hasNonEmptyField(candidate)) continue
      if (typeof candidate === 'string') {
        if (CONSTRAINT_RE.test(candidate.slice(0, 2048))) return true
      } else {
        return true
      }
    }
    for (const key of [
      'summary',
      'detail',
      'content',
      'text',
      'reasoning',
    ] as const) {
      const candidate = value[key]
      if (
        typeof candidate === 'string' &&
        CONSTRAINT_RE.test(candidate.slice(0, 2048))
      )
        return true
    }
  }
  return false
}

/**
 * Deterministic observation-kind classifier (no LLM, pure regex/structural).
 * Conservative: defaults to discovery when uncertain. Mutation stays outcome.
 * create_plan outputs record decisions; reasoning tools (architect, thinker,
 * think_deeply) record a constraint when a constraint signal is present, a
 * decision when a decision signal is present, and a fact otherwise; review
 * and validation tools stay discovery.
 */
export function classifyObservationKind(
  toolName: string,
  values: Record<string, unknown>[],
): ObservationKindHint {
  if (CAPTURE_KINDS[toolName] === 'mutation') return 'outcome'
  // Error outputs are filtered upstream by the hasErrorResult guard in captureToolObservation, so this branch only runs for successful record_decision output.
  if (toolName === 'record_decision') {
    const k = values[0]?.kind
    return k === 'fact' || k === 'constraint' ? k : 'decision'
  }
  if (DECISION_TOOL_NAMES.has(toolName)) return 'decision'
  if (REASONING_TOOL_NAMES.has(toolName)) {
    if (valuesContainConstraintSignal(values)) return 'constraint'
    return valuesContainDecisionSignal(values) ? 'decision' : 'fact'
  }
  return 'discovery'
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function canonicalBounded(value: unknown): string {
  let nodes = 0
  const visit = (candidate: unknown, depth: number): unknown => {
    if (++nodes > MAX_CANONICAL_NODES || depth > 6) return '[bounded]'
    if (
      candidate === null ||
      typeof candidate === 'boolean' ||
      (typeof candidate === 'number' && Number.isFinite(candidate))
    ) {
      return candidate
    }
    if (typeof candidate === 'string') return candidate.slice(0, 4_096)
    if (Array.isArray(candidate)) {
      return candidate.slice(0, 64).map((item) => visit(item, depth + 1))
    }
    if (isRecord(candidate)) {
      return Object.fromEntries(
        Object.keys(candidate)
          .sort()
          .slice(0, 64)
          .map((key) => [key.slice(0, 128), visit(candidate[key], depth + 1)]),
      )
    }
    return String(candidate).slice(0, 128)
  }
  return JSON.stringify(visit(value, 0))
}

const digestOutput = (output: ToolResultOutput[]): string =>
  `sha256:${createHash('sha256').update(canonicalBounded(output)).digest('hex')}`

function normalizeProjectPath(candidate: unknown): string | undefined {
  if (typeof candidate !== 'string') return undefined
  const decision = classifyMemoryArtifactPath(candidate)
  return decision.allowed ? decision.normalizedPath : undefined
}

function collectPaths(
  input: unknown,
  values: Record<string, unknown>[],
): string[] {
  const paths = new Set<string>()
  const add = (candidate: unknown) => {
    const normalized = normalizeProjectPath(candidate)
    if (normalized && paths.size < MAX_PATHS) paths.add(normalized)
  }
  const addArray = (candidate: unknown) => {
    if (!Array.isArray(candidate)) return
    for (const item of candidate.slice(0, MAX_PATHS)) {
      if (typeof item === 'string') add(item)
      else if (isRecord(item)) {
        add(item.path)
        add(item.filePath)
        add(item.destinationPath)
        // Chunk-aware: chunk/symbol hit records carry their file path.
        // Only file fallbacks are collected here; chunk selectors are
        // derived separately by collectChunkHints.
        if (Array.isArray(item.chunks)) {
          for (const chunk of item.chunks.slice(0, MAX_CHUNKS)) {
            if (isRecord(chunk)) {
              add(chunk.path)
              add(chunk.filePath)
            }
          }
        }
      }
    }
  }
  if (isRecord(input)) {
    add(input.path)
    add(input.filePath)
    add(input.cwd)
    addArray(input.paths)
    addArray(input.filePaths)
    addArray(input.files)
    addArray(input.evidenceSelectors)
    addArray(input.scope)
    addArray(input.chunks)
    addArray(input.symbols)
    addArray(input.hits)
    addArray(input.results)
    addArray(input.matches)
  }
  for (const value of values.slice(0, 16)) {
    add(value.path)
    add(value.filePath)
    add(value.destinationPath)
    addArray(value.paths)
    addArray(value.files)
    addArray(value.evidenceSelectors)
    addArray(value.results)
    addArray(value.matches)
    addArray(value.entries)
    addArray(value.actions)
    addArray(value.chunks)
    addArray(value.symbols)
    addArray(value.hits)
  }
  return [...paths]
}

type CollectedChunk = {
  selector: Extract<MemorySelector, { kind: 'chunk' }>
  /** Stable chunk identity from query_index hits when present; preserved additively in provenance metadata (never in the strict selector). */
  stableChunkId?: string
  observedDigest?: string
  signature?: string
  linesText?: string
}

function normalizeStableChunkId(candidate: unknown): string | undefined {
  if (typeof candidate !== 'string') return undefined
  const sliced = candidate.slice(0, 128)
  // Bind the writer to the shared stableChunkId contract so what is persisted
  // is exactly what read-side contradiction grouping keys on.
  return STABLE_CHUNK_ID_RE.test(sliced) ? sliced : undefined
}

function boundedLineNumber(candidate: unknown): number | undefined {
  return typeof candidate === 'number' &&
    Number.isInteger(candidate) &&
    candidate >= 1 &&
    candidate <= MAX_LINES
    ? candidate
    : undefined
}

function normalizeChunkHint(candidate: unknown): CollectedChunk | undefined {
  if (!isRecord(candidate)) return undefined
  const rawPath =
    typeof candidate.path === 'string'
      ? candidate.path
      : typeof candidate.filePath === 'string'
        ? candidate.filePath
        : undefined
  const path = normalizeProjectPath(rawPath)
  if (!path) return undefined
  const startLine = boundedLineNumber(candidate.startLine)
  const endLine = boundedLineNumber(candidate.endLine)
  if (startLine === undefined || endLine === undefined || endLine < startLine)
    return undefined
  const rawChunkId = candidate.chunkId
  let chunkId: string | undefined
  if (typeof rawChunkId === 'string' && rawChunkId.length > 0) {
    const sliced = rawChunkId.slice(0, 128)
    if (CHUNK_ID_RE.test(sliced)) chunkId = sliced
    else return undefined
  }
  if (chunkId === undefined) {
    const rawSymbol = candidate.symbol
    if (typeof rawSymbol === 'string' && rawSymbol.trim().length > 0) {
      const sanitized = rawSymbol.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 64)
      const occurrence = boundedLineNumber(candidate.occurrence) ?? startLine
      const synth = `${sanitized}:${occurrence}`.slice(0, 128)
      chunkId = CHUNK_ID_RE.test(synth)
        ? synth
        : `lines-${startLine}-${endLine}`
    } else {
      chunkId = `lines-${startLine}-${endLine}`
    }
  }
  const rawQualified =
    candidate.qualifiedName ??
    candidate.symbol ??
    candidate.name ??
    candidate.title
  let qualifiedName: string
  if (typeof rawQualified === 'string' && rawQualified.trim().length > 0) {
    qualifiedName = rawQualified.slice(0, 512)
  } else {
    qualifiedName = `${path}:${startLine}-${endLine}`.slice(0, 512)
  }
  const selector: CollectedChunk['selector'] = {
    kind: 'chunk',
    path,
    chunkId,
    qualifiedName,
    startLine,
    endLine,
  }
  let observedDigest: string | undefined
  for (const key of ['hash', 'contentDigest', 'observedDigest', 'digest']) {
    const digestCandidate = candidate[key]
    if (
      typeof digestCandidate === 'string' &&
      VERIFY_DIGEST_RE.test(digestCandidate)
    ) {
      observedDigest = digestCandidate
      break
    }
  }
  const rawSignature = candidate.signature
  const signature =
    typeof rawSignature === 'string' && rawSignature.length > 0
      ? rawSignature.slice(0, 256)
      : qualifiedName.slice(0, 256)
  let linesText: string | undefined
  const linesCandidate = candidate.lines
  if (Array.isArray(linesCandidate)) {
    linesText = linesCandidate
      .slice(0, 20)
      .map((line) => String(line).slice(0, 256))
      .join('\n')
      .slice(0, 768)
  } else if (typeof candidate.content === 'string') {
    linesText = candidate.content.slice(0, 768)
  } else if (typeof candidate.text === 'string') {
    linesText = candidate.text.slice(0, 768)
  } else if (typeof candidate.snippet === 'string') {
    linesText = candidate.snippet.slice(0, 768)
  }
  // Additive-only stableChunkId passthrough: read from query_index chunk hits
  // when present and carry it alongside the strict selector. The selector
  // itself stays schema-strict; the stable id is preserved in provenance
  // metadata at capture time (see chunkEvidence below).
  const stableChunkId = normalizeStableChunkId(candidate.stableChunkId)
  return {
    selector,
    ...(stableChunkId ? { stableChunkId } : {}),
    ...(observedDigest ? { observedDigest } : {}),
    signature,
    ...(linesText ? { linesText } : {}),
  }
}

function collectChunkHints(
  input: unknown,
  values: Record<string, unknown>[],
): CollectedChunk[] {
  const collected: CollectedChunk[] = []
  const seen = new Set<string>()
  const push = (candidate: unknown) => {
    if (collected.length >= MAX_CHUNKS) return
    const hint = normalizeChunkHint(candidate)
    if (!hint) return
    const key = `${hint.selector.path}\u0000${hint.selector.chunkId}\u0000${hint.selector.startLine}\u0000${hint.selector.endLine}\u0000${hint.stableChunkId ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    collected.push(hint)
  }
  const pushArray = (candidate: unknown) => {
    if (!Array.isArray(candidate)) return
    for (const item of candidate.slice(0, MAX_CHUNKS)) push(item)
  }
  const pushNested = (candidate: unknown) => {
    if (!isRecord(candidate)) return
    push(candidate)
    pushArray(candidate.chunks)
    // Results/matches/entries may nest chunk hits one level deep.
    for (const key of [
      'results',
      'matches',
      'entries',
      'files',
      'hits',
      'symbols',
    ] as const) {
      const nested = candidate[key]
      if (!Array.isArray(nested)) continue
      for (const item of nested.slice(0, MAX_CHUNKS)) {
        if (!isRecord(item)) continue
        push(item)
        pushArray(item.chunks)
      }
    }
  }
  if (isRecord(input)) {
    pushNested(input)
  }
  for (const value of values.slice(0, 16)) {
    pushNested(value)
    if (collected.length >= MAX_CHUNKS) break
  }
  return collected
}

function hasErrorResult(values: Record<string, unknown>[]): boolean {
  return values.some(
    (value) =>
      typeof value.errorMessage === 'string' ||
      value.type === 'error' ||
      value.outcome === 'rejected' ||
      value.outcome === 'failed',
  )
}

/**
 * Sums bounded non-negative integer counts from an untrusted marker payload.
 * Accepts a single count, a bounded array, or a bounded record of counts;
 * anything else is unreadable and reported as undefined.
 */
function boundedCountSum(candidate: unknown, depth = 0): number | undefined {
  if (typeof candidate === 'number') {
    return Number.isInteger(candidate) && candidate >= 0 ? candidate : undefined
  }
  if (depth >= 2) return undefined
  if (Array.isArray(candidate)) {
    let sum = 0
    for (const item of candidate.slice(0, MAX_PARITY_COUNT_ENTRIES)) {
      const value = boundedCountSum(item, depth + 1)
      if (value === undefined) return undefined
      sum += value
    }
    return sum
  }
  if (isRecord(candidate)) {
    const keys = Object.keys(candidate)
    if (keys.length > MAX_PARITY_COUNT_ENTRIES) return undefined
    let sum = 0
    for (const key of keys) {
      const value = boundedCountSum(candidate[key], depth + 1)
      if (value === undefined) return undefined
      sum += value
    }
    return sum
  }
  return undefined
}

/**
 * Defensively reads the optional migration-marker fields the V1 importer may
 * return on imported/no-op outcomes (added by a sibling change): the
 * repository cursor after the import batch, the bounded source item counts,
 * and the truncated-field count recorded in the marker payload. Values that
 * are absent or fail validation are omitted so callers proceed unchanged.
 */
export function extractV1MigrationExtras(migration: V1MigrationOutcome): {
  lastEventId?: MemoryEventId
  sourceItemCount?: number
  truncatedFields?: number
} {
  if (migration.outcome !== 'imported' && migration.outcome !== 'no-op')
    return {}
  const marker: unknown = migration
  if (!isRecord(marker)) return {}
  const extras: {
    lastEventId?: MemoryEventId
    sourceItemCount?: number
    truncatedFields?: number
  } = {}
  const lastEventId = MemoryEventIdSchema.safeParse(marker.lastEventId)
  if (lastEventId.success) extras.lastEventId = lastEventId.data
  const sourceItemCount = boundedCountSum(marker.sourceItemCounts)
  if (sourceItemCount !== undefined) extras.sourceItemCount = sourceItemCount
  const truncatedFields = marker.truncatedFields
  if (
    typeof truncatedFields === 'number' &&
    Number.isSafeInteger(truncatedFields) &&
    truncatedFields >= 0
  ) {
    extras.truncatedFields = truncatedFields
  }
  return extras
}

/**
 * Parity compares the migration marker's own source item counts against the
 * imported observation coverage — never query-result categories, which are
 * incommensurate with them (migration:parity-compares-incommensurate-counts).
 * When the marker carries no source counts, parity is reported as unavailable
 * and the query categories remain available as telemetry via `counts.v2`.
 */
export function computeMemoryParity(params: {
  memory: NonNullable<AgentState['taskMemory']>
  result: MemoryRetrievalResult
  migration: V1MigrationOutcome
}): MemoryParityStateV2 {
  const { memory, result, migration } = params
  const listCounts = {
    requirements: memory.requirements.length,
    decisions: memory.decisions.length,
    filesInspected: memory.filesInspected.length,
    editsMade: memory.editsMade.length,
    validationResults: memory.validationResults.length,
    reviewReceipts: memory.reviewReceipts.length,
    blockers: memory.blockers.length,
    nextActions: memory.nextActions.length,
    historicalSummary: memory.historicalSummary.trim() ? 1 : 0,
    evidenceFresh: memory.evidence.filter((item) => item.stale !== true).length,
    evidenceStale: memory.evidence.filter((item) => item.stale === true).length,
  }
  const importedCoverage =
    migration.outcome === 'imported' || migration.outcome === 'no-op'
      ? migration.importedObservationIds.length
      : 0
  const v2Counts = {
    matched: result.matchedTasks.length,
    verified: result.verifiedKnowledge.length,
    reusable: result.reusableDiscovery.length,
    reread: result.rereadRequired.length,
    historical: result.historicalContext.length,
    importedCoverage,
  }
  let classification: MemoryParityStateV2['classification'] = 'unavailable'
  let reasonCodes: MemoryParityStateV2['reasonCodes'] = ['import-unavailable']
  const { sourceItemCount } = extractV1MigrationExtras(migration)
  if (sourceItemCount !== undefined) {
    if (sourceItemCount === importedCoverage) {
      classification = 'match'
      reasonCodes = ['coverage-equivalent']
    } else if (sourceItemCount > importedCoverage) {
      classification = 'v1-ahead'
      reasonCodes = ['v1-counts-greater']
    } else {
      classification = 'v2-ahead'
      reasonCodes = ['v2-counts-greater']
    }
  }
  return {
    revision: memory.revision,
    checksum: memory.checksum.slice(0, 256),
    classification,
    reasonCodes,
    counts: { v1: listCounts, v2: v2Counts },
  }
}

function countSummary(
  values: Record<string, unknown>[],
): Record<string, number> {
  const summary: Record<string, number> = {}
  const keys = [
    'results',
    'matches',
    'entries',
    'files',
    'tests',
    'targets',
    'findings',
    'diagnostics',
    'issues',
  ]
  for (const key of keys) {
    let count = 0
    let recognized = false
    for (const value of values) {
      const item = value[key]
      if (Array.isArray(item)) {
        count += Math.min(item.length, 100)
        recognized = true
      } else if (
        typeof item === 'number' &&
        Number.isInteger(item) &&
        item >= 0
      ) {
        count += Math.min(item, 100)
        recognized = true
      }
    }
    if (recognized) summary[key] = Math.min(count, 100)
  }
  return summary
}

export class MemoryV2Coordinator {
  private queue: Promise<void> = Promise.resolve()
  private runtimeState: MemoryRuntimeStateV2 | undefined
  private queryTerminal: QueryTerminal | undefined
  private preparationReady = false
  private preparationGeneration = 0
  private activePreparation: PreparationOperation | undefined
  private lastCapturedVerifies: Array<{
    observationId: string
    selector: MemorySelector
    observedDigest: string
  }> = []

  constructor(
    private readonly config: MemoryV2ClientConfig,
    private readonly logger?: Pick<Logger, 'warn'>,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  private bestEffort(operation: () => Promise<void>): Promise<void> {
    return operation().catch((error) => {
      this.logger?.warn({ error }, 'Memory V2 coordination failed')
    })
  }

  private isCurrent(operation?: PreparationOperation): boolean {
    return (
      operation === undefined ||
      (this.activePreparation === operation &&
        operation.generation === this.preparationGeneration &&
        operation.signal?.aborted !== true)
    )
  }

  private async append(
    events: MemoryEventDraft[],
    runtimeState: MemoryRuntimeStateV2,
    preparation?: PreparationOperation,
    current = () => this.isCurrent(preparation),
  ): Promise<boolean> {
    let committed = false
    const queued = this.queue.then(async () => {
      if (!current()) return
      if (events.length === 0) {
        committed = true
        return
      }
      const repository = this.config.repository
      if (!repository) return
      committed = await this.appendWithConflictRetry(
        repository,
        events,
        runtimeState,
        preparation,
        current,
      )
    })
    this.queue = queued.catch((error) => {
      this.logger?.warn({ error }, 'Memory V2 append failed')
    })
    await this.queue
    return committed && current()
  }

  private appendBounded(
    events: MemoryEventDraft[],
    runtimeState: MemoryRuntimeStateV2,
  ): Promise<boolean> {
    const pending = this.append(events, runtimeState)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), FINISH_TURN_TIMEOUT_MS)
      timer.unref?.()
    })
    return Promise.race([pending, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer)
    })
  }

  private async appendWithConflictRetry(
    repository: MemoryRepositoryV2,
    events: MemoryEventDraft[],
    runtimeState: MemoryRuntimeStateV2,
    preparation?: PreparationOperation,
    current = () => this.isCurrent(preparation),
  ): Promise<boolean> {
    let expectedTail = runtimeState.lastEventId
      ? { kind: 'event' as const, eventId: runtimeState.lastEventId }
      : { kind: 'empty' as const }
    for (let attempt = 0; ; attempt++) {
      if (!current()) return false
      const outcome = MemoryAppendOutcomeSchema.parse(
        await repository.append(
          MemoryAppendRequestSchema.parse({
            schemaVersion: 2,
            projectId: this.config.projectId,
            events,
            expectedTail,
          }),
        ),
      )
      if (!current()) return false
      if (outcome.outcome === 'appended') {
        const acknowledged = new Set(outcome.entries.map((entry) => entry.eventId))
        if (
          outcome.entries.length !== events.length ||
          acknowledged.size !== events.length ||
          !events.every((event) => acknowledged.has(event.eventId))
        ) {
          this.logger?.warn({}, 'Memory V2 append did not acknowledge the exact requested events')
          return false
        }
        runtimeState.lastEventId = outcome.lastEventId
        return true
      }
      this.logger?.warn(
        {
          outcome: outcome.outcome,
          code: outcome.error.code,
          message: outcome.error.message,
          attempt,
        },
        'Memory V2 append was not committed',
      )
      const conflict =
        outcome.error.code === 'conflict' && outcome.error.retryable
      if (!conflict || attempt >= MAX_CONFLICT_RETRIES) return false
      const tail = await this.deriveRepositoryTail(
        repository,
        preparation,
        current,
      )
      if (!current() || tail.kind === 'failed') return false
      expectedTail =
        tail.kind === 'empty'
          ? { kind: 'empty' }
          : { kind: 'event', eventId: tail.eventId }
    }
  }

  private async deriveRepositoryTail(
    repository: MemoryRepositoryV2,
    preparation?: PreparationOperation,
    current = () => this.isCurrent(preparation),
  ): Promise<TailDerivationResult> {
    let afterEventId: MemoryEventId | undefined
    let tail: MemoryEventId | undefined
    const seenCursors = new Set<MemoryEventId>()
    try {
      for (let page = 0; page < MAX_TAIL_EXPORT_PAGES; page++) {
        const rawOutcome: unknown = await repository.export({
          schemaVersion: 2,
          projectId: this.config.projectId,
          ...(afterEventId ? { afterEventId } : {}),
          limit: 1_000,
        })
        if (!current()) return { kind: 'failed' }
        const parsed = MemoryExportOutcomeSchema.safeParse(rawOutcome)
        if (!parsed.success || parsed.data.outcome !== 'page') {
          return { kind: 'failed' }
        }
        const outcome = parsed.data
        if (
          outcome.events.some(
            (event) => event.projectId !== this.config.projectId,
          )
        ) {
          return { kind: 'failed' }
        }
        if (outcome.rawTailEventId) tail = outcome.rawTailEventId
        const next = outcome.nextAfterEventId
        if (!next)
          return tail ? { kind: 'found', eventId: tail } : { kind: 'empty' }
        if (next === afterEventId || seenCursors.has(next)) {
          return { kind: 'failed' }
        }
        seenCursors.add(next)
        afterEventId = next
      }
    } catch (error) {
      this.logger?.warn({ error }, 'Memory V2 tail derivation failed')
    }
    return { kind: 'failed' }
  }

  /**
   * Shared decision S4: degraded V2 handling. Under sqlite-v2-opt-in the
   * authority STAYS active and any injected context is cleared — V1 is never
   * re-activated (existing run-agent-step behavior keeps it suppressed while
   * the authority is opt-in). Only json-v1/shadow-v2 requests fall back to
   * json-v1.
   */
  private applyDegradedState(
    agentState: AgentState,
    reason: MemoryAuthorityReasonCode,
  ): void {
    agentState.memoryV2Context = undefined
    agentState.playbookContext = []
    if (!agentState.memoryAuthority) return
    agentState.memoryAuthority.active =
      agentState.memoryAuthority.requested === 'sqlite-v2-opt-in'
        ? 'sqlite-v2-opt-in'
        : 'json-v1'
    agentState.memoryAuthority.fallbackOccurred = false
    agentState.memoryAuthority.reason = reason
  }

  async prepareTurn(params: {
    agentState: AgentState
    trustedUserInputId: string
    query: string
    workspaceState?: WorkspaceStateV1
    resumeInterruptedTurn?: boolean
    signal?: AbortSignal
  }): Promise<void> {
    const operation: PreparationOperation = {
      generation: ++this.preparationGeneration,
      signal: params.signal,
      ready: false,
    }
    this.activePreparation = operation
    this.runtimeState = undefined
    this.queryTerminal = undefined
    this.preparationReady = false
    const stagedState: AgentState = {
      ...params.agentState,
      memoryV2: params.agentState.memoryV2
        ? structuredClone(params.agentState.memoryV2)
        : undefined,
      memoryAuthority: params.agentState.memoryAuthority
        ? structuredClone(params.agentState.memoryAuthority)
        : undefined,
      memoryV2Context: params.agentState.memoryV2Context
        ? structuredClone(params.agentState.memoryV2Context)
        : undefined,
      playbookContext: params.agentState.playbookContext
        ? structuredClone(params.agentState.playbookContext)
        : [],
    }
    const invalidate = () => {
      if (this.activePreparation !== operation) return
      operation.ready = false
      this.runtimeState = undefined
      this.queryTerminal = undefined
      this.preparationReady = false
      this.queue = Promise.resolve()
    }
    params.signal?.addEventListener('abort', invalidate, { once: true })
    const commit = () => {
      if (!this.isCurrent(operation)) return false
      params.agentState.memoryV2 = stagedState.memoryV2
      params.agentState.memoryV2Context = stagedState.memoryV2Context
      params.agentState.memoryAuthority = stagedState.memoryAuthority
      params.agentState.playbookContext = stagedState.playbookContext
      this.runtimeState = operation.runtimeState
      this.queryTerminal = operation.queryTerminal
      this.preparationReady = operation.ready
      return true
    }

    try {
      const { requested, invalidAuthority } = getEffectiveMemoryAuthority(
        this.config,
      )
      stagedState.memoryV2Context = undefined
      // Playbooks are staged and cleared on the same terms as the injected V2
      // context: a fresh turn starts with no inherited rules until the
      // preparation below reinstalls them for this workspace.
      stagedState.playbookContext = []
      stagedState.memoryAuthority = {
        schemaVersion: 1,
        userInputId: params.trustedUserInputId.slice(0, 128),
        requested,
        active: 'json-v1',
        fallbackOccurred: false,
        reason: invalidAuthority
          ? 'invalid-authority'
          : requested === 'json-v1'
            ? 'json-v1-selected'
            : requested === 'shadow-v2'
              ? 'shadow-v2-selected'
              : undefined,
        v1CompatibilityShadowAvailable: stagedState.taskMemory !== undefined,
        v1Import: stagedState.taskMemory
          ? { status: 'not-required' }
          : { status: 'no-record' },
      }
      if (requested === 'json-v1') {
        stagedState.memoryV2 = undefined
        commit()
        return
      }
      if (!this.config.repository) {
        this.logger?.warn({}, 'Memory V2 repository is unavailable')
        this.applyDegradedState(stagedState, 'backend-unavailable')
        commit()
        return
      }
      try {
        await this.prepareConfiguredTurn(
          { ...params, agentState: stagedState },
          requested,
          operation,
        )
      } catch (error) {
        if (!this.isCurrent(operation)) return
        this.logger?.warn({ error }, 'Memory V2 preparation failed')
        this.applyDegradedState(stagedState, 'query-failed')
      }
      commit()
    } finally {
      params.signal?.removeEventListener('abort', invalidate)
    }
  }

  private async prepareConfiguredTurn(
    params: {
      agentState: AgentState
      trustedUserInputId: string
      query: string
      workspaceState?: WorkspaceStateV1
      resumeInterruptedTurn?: boolean
      signal?: AbortSignal
    },
    authority: Exclude<MemoryAuthorityMode, 'json-v1'>,
    operation: PreparationOperation,
  ): Promise<void> {
    const repository = this.config.repository
    if (!repository) {
      this.applyDegradedState(params.agentState, 'backend-unavailable')
      return
    }
    let persisted = params.agentState.memoryV2
    if (
      persisted?.projectId === this.config.projectId &&
      persisted.turn.status === 'finishing'
    ) {
      // Legacy finishing checkpoints did not persist a replayable decision.
      // They fail closed below rather than fabricating a terminal payload.
      const decision = this.parsePendingTerminal(persisted.pendingTerminal)
      if (!decision) {
        operation.runtimeState = persisted
        this.applyDegradedState(params.agentState, 'lifecycle-append-failed')
        return
      }
      const replayState = structuredClone(persisted)
      operation.runtimeState = replayState
      operation.queryTerminal = decision.query
      const replayed = await this.append(
        this.buildTerminalDrafts(replayState, decision),
        replayState,
        operation,
      )
      if (!this.isCurrent(operation)) return
      if (!replayed) {
        params.agentState.memoryV2 = replayState
        operation.runtimeState = replayState
        operation.queryTerminal = decision.query
        operation.ready = false
        this.applyDegradedState(params.agentState, 'lifecycle-append-failed')
        return
      }
      replayState.turn.status = decision.status
      replayState.activeTask.status = decision.status
      replayState.pendingTerminal = undefined
      params.agentState.memoryV2 = replayState
      persisted = replayState
    }
    const activePersisted =
      persisted?.projectId === this.config.projectId &&
      persisted.turn.status === 'active'
        ? persisted
        : undefined
    const resumedPersisted =
      params.resumeInterruptedTurn === true ? activePersisted : undefined
    const resume = resumedPersisted !== undefined
    const isNewSession = activePersisted === undefined
    const startedAt = activePersisted
      ? activePersisted.sessionStartedAt
      : this.now()
    const sessionId = activePersisted
      ? activePersisted.sessionId
      : deriveMemorySessionId({
          projectId: this.config.projectId,
          userInputId: params.trustedUserInputId,
        })
    const turnStartedAt = resumedPersisted
      ? resumedPersisted.turn.startedAt
      : this.now()
    const taskId = resumedPersisted
      ? resumedPersisted.activeTask.taskId
      : deriveTaskId({
          projectId: this.config.projectId,
          sessionId,
          userInputId: params.trustedUserInputId,
        })
    const queryId = resumedPersisted
      ? resumedPersisted.turn.queryId
      : deriveQueryId({
          projectId: this.config.projectId,
          sessionId,
          userInputId: params.trustedUserInputId,
        })
    const runtimeState: MemoryRuntimeStateV2 = {
      schemaVersion: 2,
      projectId: this.config.projectId,
      sessionId,
      sessionStartedAt: startedAt,
      ...(persisted?.lastEventId ? { lastEventId: persisted.lastEventId } : {}),
      activeTask: { taskId, status: 'active' },
      turn: {
        userInputId: resumedPersisted
          ? resumedPersisted.turn.userInputId
          : params.trustedUserInputId.slice(0, 128),
        queryId,
        startedAt: turnStartedAt,
        status: 'active',
      },
    }
    operation.runtimeState = runtimeState
    params.agentState.memoryV2 = runtimeState

    let migration: V1MigrationOutcome = { outcome: 'no-record' }
    if (params.agentState.taskMemory) {
      migration = await importTaskMemoryV1({
        memory: params.agentState.taskMemory,
        projectId: this.config.projectId,
        sessionId,
        repository,
      })
      if (!this.isCurrent(operation)) return
      if (migration.outcome === 'imported' || migration.outcome === 'no-op') {
        // compatibility:v1-import-invalidates-persisted-tail: the import (or
        // its confirmed no-op) may advance the repository tail past this
        // turn's persisted cursor. Adopt the returned cursor before any
        // lifecycle or capture append chains off the stale one; when the
        // outcome carries no cursor, proceed unchanged.
        const { lastEventId: importedTail } =
          extractV1MigrationExtras(migration)
        if (importedTail) {
          runtimeState.lastEventId = importedTail
          params.agentState.memoryV2 = runtimeState
        }
        params.agentState.memoryAuthority!.v1Import = {
          status: migration.outcome,
          revision: migration.revision,
          checksum: migration.checksum.slice(0, 256),
          identity: migration.identity.slice(0, 256),
          importedObservations: migration.importedObservationIds.length,
          omittedFields: migration.omittedFields,
          warningCodes: migration.warnings,
        }
      } else if (
        migration.outcome === 'rejected' ||
        migration.outcome === 'failed'
      ) {
        const reason: MemoryAuthorityReasonCode =
          migration.reason === 'checksum-mismatch'
            ? 'migration-checksum-mismatch'
            : migration.outcome === 'rejected'
              ? 'migration-rejected'
              : 'migration-failed'
        params.agentState.memoryAuthority!.v1Import = {
          status: 'failed',
          ...(migration.revision !== undefined
            ? { revision: migration.revision }
            : {}),
          ...(migration.checksum
            ? { checksum: migration.checksum.slice(0, 256) }
            : {}),
          reason,
        }
        this.applyDegradedState(params.agentState, reason)
        if (authority === 'sqlite-v2-opt-in') return
      } else if (migration.outcome === 'no-record') {
        params.agentState.memoryAuthority!.v1Import = { status: 'no-record' }
      }
    }

    const drafts: MemoryEventDraft[] = []
    if (isNewSession) {
      drafts.push(
        createMemoryEventDraft({
          projectId: this.config.projectId,
          sessionId,
          userInputId: params.trustedUserInputId,
          occurredAt: startedAt,
          eventType: 'session.started',
          payload: { payloadSchemaVersion: 1, startedAt },
        }),
      )
    }
    if (!resume) {
      drafts.push(
        createMemoryEventDraft({
          projectId: this.config.projectId,
          sessionId,
          userInputId: params.trustedUserInputId,
          occurredAt: turnStartedAt,
          eventType: 'task.created',
          payload: {
            payloadSchemaVersion: 1,
            taskId,
            title: 'SDK agent turn',
            objective: 'Complete the trusted SDK user input.',
            initialStatus: 'created',
          },
        }),
        createMemoryEventDraft({
          projectId: this.config.projectId,
          sessionId,
          userInputId: params.trustedUserInputId,
          sourceIndex: 1,
          occurredAt: turnStartedAt,
          eventType: 'task.transitioned',
          payload: {
            payloadSchemaVersion: 1,
            taskId,
            fromStatus: 'created',
            toStatus: 'active',
            reason: 'SDK turn started',
          },
        }),
        createMemoryEventDraft({
          projectId: this.config.projectId,
          sessionId,
          userInputId: params.trustedUserInputId,
          sourceIndex: 2,
          occurredAt: turnStartedAt,
          eventType: 'query.started',
          payload: {
            payloadSchemaVersion: 1,
            queryId,
            taskId,
            userInputId: params.trustedUserInputId.slice(0, 128),
            mode: authority === 'sqlite-v2-opt-in' ? 'inject' : 'shadow',
            startedAt: turnStartedAt,
          },
        }),
      )
    }
    const lifecycleCommitted = await this.append(
      drafts,
      runtimeState,
      operation,
    )
    if (!this.isCurrent(operation)) return
    if (!lifecycleCommitted) {
      this.applyDegradedState(params.agentState, 'lifecycle-append-failed')
      if (authority === 'sqlite-v2-opt-in') return
    }

    const query =
      params.query.trim().slice(0, MAX_QUERY_LENGTH) || 'SDK agent turn'
    const queryRequest = MemoryRetrievalRequestSchema.parse({
      schemaVersion: 2,
      queryId,
      projectId: this.config.projectId,
      sessionId,
      query,
      // taskId is a retrieval scope, not correlation metadata. A fresh turn
      // has no observations yet; restricting to it hides all prior knowledge.
      // Lifecycle events and MemoryTurnContextV2 retain the active task ID.
      ...(params.workspaceState
        ? {
            workspaceRevision: params.workspaceState.revision,
            workspaceSnapshotId: params.workspaceState.snapshotId,
          }
        : {}),
      selectors: [],
      artifactKinds: [],
      includeHistorical: false,
      maxResultsPerCategory: 100,
    })
    let rawOutcome: unknown
    try {
      rawOutcome = repository.queryActive
        ? await repository.queryActive(queryRequest)
        : await repository.query(queryRequest)
      if (!this.isCurrent(operation)) return
    } catch (error) {
      this.logger?.warn({ error }, 'Memory V2 query threw')
      operation.queryTerminal = {
        outcome: 'failed',
        error: 'Memory repository query threw',
        retryable: true,
      }
      this.applyDegradedState(params.agentState, 'query-threw')
      return
    }
    const parsedOutcome = MemoryQueryOutcomeSchema.safeParse(rawOutcome)
    if (!parsedOutcome.success) {
      this.logger?.warn({}, 'Memory V2 query returned an invalid result')
      operation.queryTerminal = {
        outcome: 'failed',
        error: 'Memory repository query returned an invalid result',
        retryable: true,
      }
      this.applyDegradedState(params.agentState, 'query-invalid-result')
      return
    }
    const outcome = parsedOutcome.data
    if (outcome.outcome === 'result') {
      const result = outcome.result
      // reliability:query-result-project-is-not-correlated: only a fully
      // correlated result (project and query) may drive parity or context
      // installation; anything else is an invalid result and degrades S4.
      if (
        result.projectId !== this.config.projectId ||
        result.queryId !== queryId
      ) {
        this.logger?.warn(
          {},
          'Memory V2 query result failed correlation checks',
        )
        operation.queryTerminal = {
          outcome: 'failed',
          error: 'Memory repository query result failed correlation checks',
          retryable: true,
        }
        this.applyDegradedState(params.agentState, 'query-invalid-result')
        return
      }
      if (params.agentState.taskMemory) {
        params.agentState.memoryAuthority!.parity = computeMemoryParity({
          memory: params.agentState.taskMemory,
          result,
          migration,
        })
      }
      operation.ready = true
      operation.queryTerminal = {
        outcome: 'completed',
        counts: {
          matchedTasks: result.matchedTasks.length,
          verifiedKnowledge: result.verifiedKnowledge.length,
          reusableDiscovery: result.reusableDiscovery.length,
          rereadRequired: result.rereadRequired.length,
          historicalContext: result.historicalContext.length,
        },
        degradation:
          result.degradation.state === 'none'
            ? { state: 'none' }
            : {
                state: 'degraded',
                reasons: result.degradation.reasons.map(
                  ({ code, retryable }) => ({
                    code,
                    retryable,
                  }),
                ),
              },
      }
      // Shared decision S4: a retrieval that degraded because the backend,
      // authority, or resource budget was unavailable must not inject context,
      // but the opt-in authority stays active (V1 is not re-activated).
      const retrievalUnavailable =
        result.degradation.state === 'degraded' &&
        result.degradation.reasons.some(
          (reason) =>
            reason.code === 'backend-unavailable' ||
            reason.code === 'authority-unavailable' ||
            reason.code === 'resource-budget',
        )
      if (retrievalUnavailable) {
        this.applyDegradedState(params.agentState, 'backend-unavailable')
        return
      }
      if (authority === 'sqlite-v2-opt-in') {
        params.agentState.memoryV2Context = MemoryTurnContextV2Schema.parse({
          schemaVersion: 2,
          userInputId: params.trustedUserInputId.slice(0, 128),
          queryId,
          taskId,
          result,
        })
        params.agentState.memoryAuthority!.active = 'sqlite-v2-opt-in'
        params.agentState.memoryAuthority!.fallbackOccurred = false
        params.agentState.memoryAuthority!.reason = undefined
      }
      // Procedural memory (playbook gate): load the workspace's active
      // playbooks so the runtime gate can enforce them. FAIL-OPEN — a load
      // failure installs an empty set and never breaks the turn. One indexed
      // SELECT; ensureSeedPlaybooks is idempotent and provides the baseline
      // CI-before-commit rule on first turn.
      const playbookRepository = this.config.repository
      if (
        playbookRepository?.ensureSeedPlaybooks &&
        playbookRepository.listPlaybooks
      ) {
        try {
          await playbookRepository.ensureSeedPlaybooks(this.config.projectId)
          params.agentState.playbookContext =
            await playbookRepository.listPlaybooks(this.config.projectId)
        } catch (error) {
          this.logger?.warn(
            { error },
            'Playbook load failed; proceeding without rules',
          )
          params.agentState.playbookContext = []
        }
      }
      return
    }
    const rejected = outcome.outcome === 'rejected'
    operation.queryTerminal = {
      outcome: 'failed',
      error: rejected
        ? 'Memory repository query rejected'
        : 'Memory repository query failed',
      retryable: outcome.error.retryable,
    }
    this.applyDegradedState(
      params.agentState,
      rejected ? 'query-rejected' : 'query-failed',
    )
  }

  async recordToolObservation(params: {
    toolName: string
    callId: string
    userInputId: string
    input: unknown
    output: ToolResultOutput[]
    workspaceState?: WorkspaceStateV1
    native: boolean
    mcp?: boolean
    /** Host-correlated completed metadata only; does not authorize execution. */
    completed?: boolean
  }): Promise<RecordDecisionDurability | void> {
    try {
      return await this.captureToolObservation(params)
    } catch (error) {
      try {
        this.logger?.warn({ error }, 'Memory V2 observation capture failed')
      } catch { /* Logging cannot confirm durability. */ }
      if (params.completed && params.toolName === 'record_decision') {
        return { status: 'unconfirmed', reason: 'append_unconfirmed' }
      }
    }
  }

  async verifyCapturedPaths(params: {
    userInputId: string
    workspaceState?: WorkspaceStateV1
  }): Promise<void> {
    void params.userInputId
    try {
      const runtimeState = this.runtimeState
      const preparation = this.activePreparation
      const repository = this.config.repository
      if (!this.preparationReady || !runtimeState || !repository) return
      if (!this.isCurrent(preparation) || this.runtimeState !== runtimeState)
        return
      const entries = this.lastCapturedVerifies.slice(0, MAX_VERIFY_STORED)
      if (entries.length === 0) return
      for (const entry of entries) {
        if (!this.isCurrent(preparation) || this.runtimeState !== runtimeState)
          return
        if (!VERIFY_DIGEST_RE.test(entry.observedDigest)) continue
        try {
          const request = MemoryVerifyRequestSchema.parse({
            schemaVersion: 2,
            projectId: this.config.projectId,
            sessionId: runtimeState.sessionId,
            ...(params.workspaceState
              ? {
                  workspaceRevision: params.workspaceState.revision,
                  workspaceSnapshotId: params.workspaceState.snapshotId,
                }
              : {}),
            action: {
              kind: 'verify',
              observationId: entry.observationId,
              selector: entry.selector,
              observedDigest: entry.observedDigest,
            },
          })
          await repository.verify(request)
        } catch (error) {
          this.logger?.warn({ error }, 'Memory V2 verify failed')
          continue
        }
      }
    } catch (error) {
      this.logger?.warn({ error }, 'Memory V2 verify failed')
    }
  }

  private async captureToolObservation(params: {
    toolName: string
    callId: string
    userInputId: string
    input: unknown
    output: ToolResultOutput[]
    workspaceState?: WorkspaceStateV1
    native: boolean
    mcp?: boolean
    completed?: boolean
  }): Promise<RecordDecisionDurability | void> {
    const runtimeState = this.runtimeState
    const preparation = this.activePreparation
    const completed =
      params.completed === true &&
      params.toolName === 'record_decision' &&
      params.native &&
      !params.mcp
    // Completed local outcomes outlive cancellation, but never their registered
    // preparation generation or active turn. Query/finish guards are unchanged.
    const current = () =>
      this.runtimeState === runtimeState &&
      (completed
        ? runtimeState?.turn.status === 'active' &&
          preparation !== undefined &&
          this.activePreparation === preparation &&
          preparation.generation === this.preparationGeneration
        : this.isCurrent(preparation))
    const inactive = { status: 'unconfirmed', reason: 'inactive_turn' } as const
    const unconfirmed = { status: 'unconfirmed', reason: 'observer_unconfirmed' } as const
    if (completed) {
      if (this.config.capture !== 'safe') return { status: 'disabled' }
      if (!this.config.repository) return { status: 'unavailable' }
      if (!current() || !this.preparationReady) return inactive
      // Bind the observation body to the registered request, not merely to
      // a success payload supplied by a supervised worker. Path citations
      // and prose are still unverified and give no authority over the files.
      const input = recordDecisionParams.inputSchema.safeParse(params.input).data
      const output = recordDecisionParams.outputSchema.safeParse(params.output).data?.[0].value
      if (!input || !output || 'errorMessage' in output) return unconfirmed
      const selectors = [...new Set(input.evidenceSelectors.map(normalizeRecordDecisionEvidencePath))]
      const targets = input.supersedes && [...new Set(input.supersedes.map((id) => id.trim()))]
      if (
        output.text !== input.text ||
        output.kind !== input.kind ||
        output.excerpt !== input.excerpt ||
        JSON.stringify(output.evidenceSelectors) !== JSON.stringify(selectors) ||
        JSON.stringify(output.supersedes) !== JSON.stringify(targets)
      ) return unconfirmed
    }
    if (
      this.config.capture !== 'safe' ||
      !current() ||
      !this.preparationReady ||
      !runtimeState ||
      runtimeState.turn.status !== 'active' ||
      !params.native ||
      params.mcp ||
      !CAPTURE_KINDS[params.toolName] ||
      params.output.length === 0 ||
      params.output.some((part) => part.type !== 'json')
    ) {
      return
    }
    const values: Record<string, unknown>[] = []
    for (const part of params.output) {
      if (part.type !== 'json' || !isRecord(part.value)) return
      values.push(part.value)
    }
    if (hasErrorResult(values)) return

    const captureKind = CAPTURE_KINDS[params.toolName]!
    let actions: MemoryJsonValue[] = []
    if (captureKind === 'mutation') {
      const mutation = values
        .map((value) => fileMutationResultV1Schema.safeParse(value))
        .find((parsed) => parsed.success)
      if (!mutation?.success) return
      actions = getConfirmedAppliedActionsV1(mutation.data)
        .slice(0, MAX_ACTIONS)
        .flatMap((action) => {
          const normalizedPath = normalizeProjectPath(action.path)
          const normalizedDestination = action.destinationPath
            ? normalizeProjectPath(action.destinationPath)
            : undefined
          if (
            !normalizedPath ||
            (action.destinationPath && !normalizedDestination)
          )
            return []
          return [
            {
              action: action.action,
              path: normalizedPath,
              ...(normalizedDestination
                ? { destinationPath: normalizedDestination }
                : {}),
              beforeHash: action.beforeHash,
              afterHash: action.afterHash,
            },
          ]
        })
      if (actions.length === 0) return
    }

    // Only native, schema-valid complete reads or confirmed mutations can
    // establish a file digest. Rendered content and discovery counts cannot.
    const fileDigests = new Map<string, string>()
    for (const action of actions) {
      if (!isRecord(action) || typeof action.afterHash !== 'string') continue
      const path =
        action.action === 'move' ? action.destinationPath : action.path
      if (typeof path === 'string' && VERIFY_DIGEST_RE.test(action.afterHash)) {
        fileDigests.set(path, action.afterHash)
      }
    }
    if (params.toolName === 'read_files') {
      for (const value of values) {
        const result = readFilesResultV1Schema.safeParse(value)
        if (!result.success) continue
        for (const item of result.data.results.slice(0, MAX_PATHS)) {
          if (
            item.selector !== 'file' ||
            item.status !== 'ok' ||
            !item.complete ||
            item.metadataComplete !== true ||
            item.template ||
            item.truncation ||
            !item.editAnchor
          )
            continue
          const decoded = decodeReadCapabilityToken(
            item.editAnchor.readCapability,
          )
          const path = normalizeProjectPath(item.path)
          if (
            !path ||
            typeof decoded === 'string' ||
            decoded.tokenVersion !== 'v4' ||
            decoded.rawBasis?.scope !== 'whole' ||
            decoded.startLine !== 1 ||
            decoded.startLine !== item.editAnchor.startLine ||
            decoded.endLine !== item.editAnchor.endLine ||
            decoded.hash !== item.editAnchor.contentHash ||
            !rawReadBasesMatch(decoded.rawBasis, item.editAnchor.rawBasis)
          )
            continue
          // rawSourceContent is intentionally stripped from the model result;
          // the authenticated whole-byte basis retains the actual file hash.
          fileDigests.set(path, decoded.rawBasis.rawHash)
        }
      }
    }
    const paths = [
      ...new Set([
        ...fileDigests.keys(),
        ...collectPaths(params.input, values),
      ]),
    ].slice(0, MAX_PATHS)
    const chunkHints = collectChunkHints(params.input, values)
    const counts = countSummary(values)
    const hasPositiveCount = Object.values(counts).some((count) => count > 0)
    const hasRecognizedStatus = values.some(
      (value) =>
        typeof value.status === 'string' ||
        typeof value.success === 'boolean' ||
        typeof value.passed === 'boolean' ||
        typeof value.workspaceSnapshotId === 'string' ||
        typeof value.snapshotId === 'string',
    )
    const observationKindHint = classifyObservationKind(params.toolName, values)
    const isDecisionLike =
      observationKindHint === 'decision' ||
      observationKindHint === 'fact' ||
      observationKindHint === 'constraint'
    if (
      captureKind !== 'mutation' &&
      !isDecisionLike &&
      paths.length === 0 &&
      !hasPositiveCount &&
      !hasRecognizedStatus
    ) {
      return
    }
    const observedAt = this.now()
    let observationId: string = deriveObservationId({
      projectId: this.config.projectId,
      sessionId: runtimeState.sessionId,
      userInputId: params.userInputId,
      callId: params.callId,
      sourceIndex: 0,
    })
    // P7 wave X: record_decision echoes a stable success DTO. Derive the
    // claim identity from it and check the claim-dedup projection
    // best-effort so a duplicate decision reinforces the active claim
    // instead of recording a second observation. An absent method, error,
    // or malformed entry falls through to the normal observation.recorded
    // path; the lookup never blocks or throws out of capture.
    const recordDecisionValue =
      params.toolName === 'record_decision' ? values[0] : undefined
    const echoedText = recordDecisionValue?.text
    const recordDecisionText =
      typeof echoedText === 'string' && echoedText.length > 0
        ? echoedText
        : undefined
    const echoedSelectors = recordDecisionValue?.evidenceSelectors
    const recordDecisionEvidenceSelectors: string[] = Array.isArray(
      echoedSelectors,
    )
      ? echoedSelectors
          .filter((entry): entry is string => typeof entry === 'string')
          .slice(0, 32)
      : []
    const echoedSupersedes = recordDecisionValue?.supersedes
    const recordDecisionSupersedes: string[] = Array.isArray(echoedSupersedes)
      ? echoedSupersedes
          .filter((entry): entry is string => typeof entry === 'string')
          .slice(0, 16)
      : []
    let recordDecisionClaimId: string | undefined
    let dedupHit: { claimId: string; observationId: string } | undefined
    if (recordDecisionText !== undefined) {
      const claimId = deriveClaimId({
        kind: observationKindHint,
        text: recordDecisionText,
        evidencePaths: recordDecisionEvidenceSelectors,
      })
      recordDecisionClaimId = claimId
      // Best-effort, never-throw: absent method, error, or malformed entries
      // all fall through to the normal observation.recorded path.
      const dedup = await this.config.repository
        ?.getClaimDedup?.({
          projectId: this.config.projectId,
          claimIds: [claimId],
        })
        .catch(() => undefined)
      if (dedup?.status === 'ok' && Array.isArray(dedup.entries)) {
        const entry = dedup.entries[0]
        if (
          entry?.claimId === claimId &&
          ObservationIdSchema.safeParse(entry.observationId).success
        ) {
          observationId = entry.observationId
          dedupHit = { claimId, observationId: entry.observationId }
        }
      }
    }
    const countsJson = canonicalBounded(counts)
    const outputDigest = digestOutput(params.output)
    const toolNameBounded = params.toolName.slice(0, 128)
    const metadata: Record<string, MemoryJsonValue> = {
      callId: params.callId.slice(0, 128),
      outputDigest,
      captureKind,
      counts,
      ...(recordDecisionClaimId ? { claimId: recordDecisionClaimId } : {}),
      ...(actions.length > 0 ? { actions } : {}),
      ...(params.workspaceState
        ? {
            workspaceRevision: params.workspaceState.revision,
            workspaceSnapshotId: params.workspaceState.snapshotId,
          }
        : {}),
    }
    const fileEvidence = paths.slice(0, 32).map((path) => {
      const decision = classifyMemoryArtifactPath(path)
      const excerpt =
        `${toolNameBounded} ${captureKind} ${path} counts=${countsJson.slice(0, 512)}`.slice(
          0,
          1024,
        )
      const contentDigest = fileDigests.get(path)
      return {
        artifact: {
          artifactId: path,
          location: path,
          classification: {
            kind: decision.kind,
            generated: decision.generated !== 'not-generated',
            sensitivity: 'internal' as const,
            labels: [captureKind],
          },
        },
        selector: { kind: 'file' as const, path },
        provenance: {
          origin: 'tool' as const,
          recordedBy: 'sdk-memory-v2',
          sourceEventIds: [],
          sourceSessionId: runtimeState.sessionId,
          toolName: toolNameBounded,
          metadata: {},
        },
        capturedAt: observedAt,
        ...(contentDigest ? { contentDigest } : {}),
        excerpt,
      }
    })
    const chunkEvidence = chunkHints.slice(0, MAX_CHUNKS).map((hint) => {
      const decision = classifyMemoryArtifactPath(hint.selector.path)
      const excerpt =
        `${toolNameBounded} ${captureKind} ${hint.selector.qualifiedName} ${hint.selector.path}:${hint.selector.startLine}-${hint.selector.endLine}${hint.signature ? ` ${hint.signature}` : ''}${hint.linesText ? ` ${hint.linesText}` : ''}`.slice(
          0,
          1024,
        )
      const contentDigest =
        hint.observedDigest ??
        `sha256:${createHash('sha256').update(`${hint.selector.path}\n${hint.selector.chunkId}\n${hint.selector.startLine}-${hint.selector.endLine}\n${countsJson}`).digest('hex')}`
      return {
        artifact: {
          artifactId: hint.selector.path,
          location: hint.selector.path,
          classification: {
            kind: decision.kind,
            generated: decision.generated !== 'not-generated',
            sensitivity: 'internal' as const,
            labels: [captureKind],
          },
        },
        selector: hint.selector,
        provenance: {
          origin: 'tool' as const,
          recordedBy: 'sdk-memory-v2',
          sourceEventIds: [],
          sourceSessionId: runtimeState.sessionId,
          toolName: toolNameBounded,
          // Additive-only: stableChunkId rides in allowed provenance metadata
          // so the strict MemorySelector chunk schema never gains a field.
          // Old captures without it still verify (metadata is optional).
          metadata: {
            ...(hint.stableChunkId
              ? { stableChunkId: hint.stableChunkId }
              : {}),
          },
        },
        capturedAt: observedAt,
        contentDigest,
        excerpt,
      }
    })
    const evidence = [...fileEvidence, ...chunkEvidence].slice(0, 32)
    const preservedDecisionText =
      recordDecisionText === undefined
        ? undefined
        : redactSecretValues(recordDecisionText).slice(0, 1024)
    const preservedDecisionExcerpt =
      recordDecisionText && typeof recordDecisionValue?.excerpt === 'string'
        ? redactSecretValues(recordDecisionValue.excerpt).slice(0, 1024)
        : undefined
    const event = createMemoryEventDraft({
      projectId: this.config.projectId,
      sessionId: runtimeState.sessionId,
      userInputId: params.userInputId,
      callId: params.callId,
      occurredAt: observedAt,
      eventType: 'observation.recorded',
      payload: {
        payloadSchemaVersion: 1,
        observation: {
          observationId,
          taskId: runtimeState.activeTask.taskId,
          kind: observationKindHint,
          // Explicitly recorded decisions are the reusable fact/rationale,
          // not merely an index entry saying that record_decision was called.
          summary:
            preservedDecisionText ??
            `${toolNameBounded} ${captureKind} ${paths.length} path(s): ${paths.slice(0, 5).join(', ')}`.slice(
              0,
              1024,
            ),
          detail: [
            preservedDecisionText,
            preservedDecisionExcerpt
              ? `Supporting excerpt: ${preservedDecisionExcerpt}`
              : undefined,
            `Captured ${paths.length} path(s), counts ${countsJson.slice(0, 2000)}, digest ${outputDigest.slice(0, 64)}`,
          ]
            .filter(Boolean)
            .join('\n\n'),
          confidence: 0.5,
          evidence,
          selectors: [
            ...paths.map((projectPath) => ({
              kind: 'file' as const,
              path: projectPath,
            })),
            ...chunkHints.slice(0, MAX_CHUNKS).map((hint) => hint.selector),
          ].slice(0, 32),
          provenance: {
            origin: 'tool',
            recordedBy: 'sdk-memory-v2',
            sourceEventIds: [],
            sourceSessionId: runtimeState.sessionId,
            toolName: toolNameBounded,
            metadata,
          },
          tags: ['sdk-capture', captureKind],
          observedAt,
        },
      },
    })
    // P7 wave X: when the claim-dedup projection already holds this claim,
    // reinforce the existing observation instead of recording a duplicate.
    const mainEvent = dedupHit
      ? createMemoryEventDraft({
          projectId: this.config.projectId,
          sessionId: runtimeState.sessionId,
          userInputId: params.userInputId,
          callId: params.callId,
          occurredAt: observedAt,
          eventType: 'claim.reinforced',
          payload: {
            payloadSchemaVersion: 1,
            observationId: dedupHit.observationId,
            claimId: dedupHit.claimId,
            reason: 'Duplicate decision capture reinforced the active claim',
            reinforcedAt: observedAt,
          },
        })
      : event
    if (!current()) return completed ? inactive : undefined
    const captureCommitted = await this.append(
      [mainEvent],
      runtimeState,
      preparation,
      current,
    )
    // Dependent retractions/citations/verification need the confirmed primary
    // record (or reinforcement). A failed/lost-ack capture cannot erase an old
    // useful claim or cite a replacement that has not been confirmed stored.
    if (!captureCommitted) {
      if (completed) return current() ? { status: 'unconfirmed', reason: 'append_unconfirmed' } : inactive
      return
    }
    let supersededObservationIds: string[] | undefined

    // P7 wave X: explicit record_decision supersedes targets emit a
    // best-effort second batch: one claim.superseded draft per validated,
    // deduped, code-point-sorted target (max 16) plus exactly one
    // observation.reused draft citing the captured observation. Mirrors the
    // verify-hook posture: failures are logged and never affect the capture
    // itself.
    if (
      params.toolName === 'record_decision' &&
      recordDecisionSupersedes.length > 0
    ) {
      try {
        // supersedes-unvalidated-targets repair: the echoed targets are only
        // SHAPE-validated strings, so before retracting anything they are
        // validated against the store exactly like the operator correct()
        // supersede branch: the target must exist, belong to the active task,
        // and still be active. Fail-closed: a missing repository, a missing
        // getObservationStatus method, or a failed/errored read yields NO
        // valid targets and the whole second batch (including the
        // observation.reused cited draft) is skipped; the capture itself is
        // unaffected.
        const statusRead = await this.config.repository
          ?.getObservationStatus?.({
            projectId: this.config.projectId,
            observationIds: recordDecisionSupersedes.slice(0, 16),
          })
          .catch(() => undefined)
        const activeTaskId = String(runtimeState.activeTask.taskId)
        const validTargets = new Set(
          statusRead?.status === 'ok'
            ? statusRead.entries
                .filter(
                  (entry) =>
                    entry.observationId !== observationId &&
                    entry.status === 'active' && entry.taskId === activeTaskId,
                )
                .map((entry) => entry.observationId)
            : [],
        )
        const supersededDrafts = [
          ...new Set(
            recordDecisionSupersedes.filter((target) =>
              validTargets.has(target),
            ),
          ),
        ]
          .sort((left, right) => {
            const leftPoints = Array.from(
              left,
              (character) => character.codePointAt(0)!,
            )
            const rightPoints = Array.from(
              right,
              (character) => character.codePointAt(0)!,
            )
            const length = Math.min(leftPoints.length, rightPoints.length)
            for (let index = 0; index < length; index++) {
              const difference = leftPoints[index]! - rightPoints[index]!
              if (difference !== 0) return difference
            }
            return leftPoints.length - rightPoints.length
          })
          .slice(0, 16)
          .map((target, index) =>
            createMemoryEventDraft({
              projectId: this.config.projectId,
              sessionId: runtimeState.sessionId,
              userInputId: params.userInputId,
              callId: params.callId,
              sourceIndex: index + 1,
              occurredAt: observedAt,
              eventType: 'claim.superseded',
              payload: {
                payloadSchemaVersion: 1,
                observationId: target,
                supersededByObservationId: observationId,
                reason: 'Superseded by explicit record_decision resolution',
              },
            }),
          )
        // Fail-closed: with no validated target the whole second batch
        // (including the observation.reused cited draft) is skipped while the
        // capture and the hooks below it stay unaffected.
        if (supersededDrafts.length > 0) {
          const reusedDraft = createMemoryEventDraft({
            projectId: this.config.projectId,
            sessionId: runtimeState.sessionId,
            userInputId: params.userInputId,
            callId: params.callId,
            sourceIndex: supersededDrafts.length + 1,
            occurredAt: observedAt,
            eventType: 'observation.reused',
            payload: {
              payloadSchemaVersion: 1,
              turnId: params.userInputId.slice(0, 128),
              used: [{ observationId, mechanism: 'cited' as const }],
              ignored: [],
            },
          })
          if (current() && await this.append(
            [...supersededDrafts, reusedDraft],
            runtimeState,
            preparation,
            current,
          )) {
            supersededObservationIds = supersededDrafts.flatMap((draft) =>
              draft.eventType === 'claim.superseded' ? [draft.payload.observationId] : [],
            )
          }
        }
      } catch (error) {
        try { this.logger?.warn({ error }, 'Memory V2 supersedes append failed') }
        catch { /* Reporting must not discard the confirmed primary receipt. */ }
      }
    }
    if (completed) {
      return {
        status: 'committed',
        disposition: dedupHit ? 'reinforced' : 'recorded',
        observationId,
        eventId: mainEvent.eventId,
        ...(supersededObservationIds?.length ? { supersededObservationIds } : {}),
      }
    }

    // After the observation append, check if this is an audit coverage result
    // and emit coverage.recorded events for each covered dimension.
    if (params.toolName === 'evaluate_audit_coverage') {
      const coverageEvents = this.extractCoverageEvents({
        values,
        runtimeState,
        userInputId: params.userInputId,
        callId: params.callId,
        observedAt,
        workspaceState: params.workspaceState,
      })
      if (
        coverageEvents.length > 0 &&
        this.isCurrent(preparation) &&
        this.runtimeState === runtimeState
      ) {
        await this.append(coverageEvents, runtimeState, preparation)
      }
    }

    // Phase P4: additive coverage dimension inference for validation tools.
    // Existing evaluate_audit_coverage path above is unchanged. Only the newly
    // mapped tools may emit at most one extra coverage.recorded draft, gated
    // on non-empty paths so conflict-retry count assertions (which use
    // get_build_targets/get_affected_tests) stay deterministic.
    if (params.toolName !== 'evaluate_audit_coverage') {
      const dimension = inferCoverageDimension(params.toolName)
      if (dimension !== undefined && paths.length > 0) {
        const hasSuccessMarker = values.some(
          (value) => value.passed === true || value.success === true,
        )
        const state: 'covered' | 'partial' =
          dimension === 'tests'
            ? hasSuccessMarker
              ? 'covered'
              : 'partial'
            : 'partial'
        const coverageDraft = createMemoryEventDraft({
          projectId: this.config.projectId,
          sessionId: runtimeState.sessionId,
          userInputId: params.userInputId,
          callId: params.callId,
          occurredAt: observedAt,
          eventType: 'coverage.recorded',
          payload: {
            payloadSchemaVersion: 1,
            taskId: runtimeState.activeTask.taskId,
            dimension,
            state,
            selectors: [
              ...paths
                .slice(0, 10)
                .map((path) => ({ kind: 'file' as const, path })),
              ...chunkHints.slice(0, MAX_CHUNKS).map((hint) => hint.selector),
            ].slice(0, 10),
            notes:
              `${params.toolName.slice(0, 128)} ${dimension} ${state}: ${paths.length} path(s): ${paths.slice(0, 5).join(', ')}`.slice(
                0,
                1024,
              ),
            ...(params.workspaceState
              ? {
                  workspaceRevision: params.workspaceState.revision,
                  workspaceSnapshotId: params.workspaceState.snapshotId,
                }
              : {}),
          },
        })
        if (this.isCurrent(preparation) && this.runtimeState === runtimeState) {
          await this.append([coverageDraft], runtimeState, preparation)
        }
      }
    }

    // Phase P2 (+P-C): verification promotion hook (additive, bounded, best-effort).
    // Complete native reads and confirmed mutations use the same actual digest
    // in the evidence and verification. Other discovery remains unverified.
    {
      const fileVerifyEntries: Array<{
        observationId: string
        selector: MemorySelector
        observedDigest: string
      }> = [...fileDigests]
        .slice(0, MAX_VERIFY_PER_CAPTURE)
        .map(([path, observedDigest]) => ({
          observationId,
          selector: { kind: 'file' as const, path },
          observedDigest,
        }))
      const chunkVerifyEntries: Array<{
        observationId: string
        selector: MemorySelector
        observedDigest: string
      }> = chunkHints.slice(0, MAX_VERIFY_PER_CAPTURE).flatMap((hint) => {
        if (!hint.observedDigest || !VERIFY_DIGEST_RE.test(hint.observedDigest))
          return []
        return [
          {
            observationId,
            selector: hint.selector as MemorySelector,
            observedDigest: hint.observedDigest,
          },
        ]
      })
      const verifyEntries = [...fileVerifyEntries, ...chunkVerifyEntries].slice(
        0,
        MAX_VERIFY_PER_CAPTURE,
      )
      if (verifyEntries.length > 0) {
        this.lastCapturedVerifies = [
          ...verifyEntries,
          ...this.lastCapturedVerifies,
        ].slice(0, MAX_VERIFY_STORED)
        const repository = this.config.repository
        if (repository) {
          for (const entry of verifyEntries) {
            if (
              !this.isCurrent(preparation) ||
              this.runtimeState !== runtimeState
            )
              return
            try {
              const request = MemoryVerifyRequestSchema.parse({
                schemaVersion: 2,
                projectId: this.config.projectId,
                sessionId: runtimeState.sessionId,
                ...(params.workspaceState
                  ? {
                      workspaceRevision: params.workspaceState.revision,
                      workspaceSnapshotId: params.workspaceState.snapshotId,
                    }
                  : {}),
                action: {
                  kind: 'verify',
                  observationId: entry.observationId,
                  selector: entry.selector,
                  observedDigest: entry.observedDigest,
                },
              })
              await repository.verify(request)
            } catch (error) {
              this.logger?.warn({ error }, 'Memory V2 verify failed')
              continue
            }
          }
        }
      }
    }
  }

  private extractCoverageEvents(params: {
    values: Record<string, unknown>[]
    runtimeState: { sessionId: MemorySessionId; activeTask: { taskId: TaskId } }
    userInputId: string
    callId: string
    observedAt: string
    workspaceState?: WorkspaceStateV1
  }): MemoryEventDraft[] {
    const drafts: MemoryEventDraft[] = []
    for (const value of params.values) {
      // evaluate_audit_coverage returns { status: 'complete'|'incomplete', ... }
      if (typeof value.status !== 'string') continue
      const features = Array.isArray(value.features) ? value.features : []
      // Only emit coverage for complete evaluations
      if (value.status !== 'complete' && value.status !== 'incomplete') continue
      const state = value.status === 'complete' ? 'covered' : 'partial'
      const draft = createMemoryEventDraft({
        projectId: this.config.projectId,
        sessionId: params.runtimeState.sessionId,
        userInputId: params.userInputId,
        callId: params.callId,
        occurredAt: params.observedAt,
        eventType: 'coverage.recorded',
        payload: {
          payloadSchemaVersion: 1,
          taskId: params.runtimeState.activeTask.taskId,
          dimension: 'validation' as const,
          state: state as 'covered' | 'partial',
          selectors: features
            .filter(
              (f: unknown): f is { feature: string } =>
                typeof f === 'object' &&
                f !== null &&
                typeof (f as Record<string, unknown>).feature === 'string',
            )
            .slice(0, 64)
            .map((f: { feature: string }) => ({
              kind: 'file' as const,
              path: f.feature.slice(0, 512),
            })),
          notes:
            `Audit coverage evaluation: ${value.status}. Features evaluated: ${features.length}.`.slice(
              0,
              4_096,
            ),
          ...(params.workspaceState
            ? {
                workspaceRevision: params.workspaceState.revision,
                workspaceSnapshotId: params.workspaceState.snapshotId,
              }
            : {}),
        },
      })
      drafts.push(draft)
    }
    return drafts.slice(0, 5)
  }

  async finishTurn(params: {
    agentState: AgentState
    output: AgentOutput
    signal?: AbortSignal
  }): Promise<void> {
    return this.bestEffort(() => this.finishPreparedTurn(params))
  }

  private async finishPreparedTurn(params: {
    agentState: AgentState
    output: AgentOutput
    signal?: AbortSignal
  }): Promise<void> {
    const runtimeState = this.runtimeState
    if (
      !runtimeState ||
      (runtimeState.turn.status !== 'active' &&
        runtimeState.turn.status !== 'finishing')
    ) {
      return
    }
    const parked = this.parsePendingTerminal(runtimeState.pendingTerminal)
    const status =
      parked?.status ??
      (params.signal?.aborted === true
        ? 'cancelled'
        : params.output.type === 'error'
          ? 'failed'
          : 'completed')
    const endedAt = parked?.endedAt ?? this.now()
    const query = parked?.query ??
      this.queryTerminal ?? {
        outcome: 'failed' as const,
        error: 'Memory query did not produce a result',
        retryable: true,
      }
    const decision: NonNullable<MemoryRuntimeStateV2['pendingTerminal']> = {
      status,
      endedAt,
      query,
    }
    runtimeState.turn.status = 'finishing'
    runtimeState.pendingTerminal = decision
    params.agentState.memoryV2 = runtimeState

    const usageDrafts = this.buildUsageDrafts(
      params.agentState,
      runtimeState,
      endedAt,
    )
    const committed = await this.appendBounded(
      [...this.buildTerminalDrafts(runtimeState, decision), ...usageDrafts],
      runtimeState,
    )
    // Usage is advisory: on a CAS failure the draft is dropped (never retried
    // or parked), so the snapshot is cleared in both commit outcomes.
    params.agentState.memoryUsageTurn = undefined
    if (!committed) {
      this.logger?.warn(
        {},
        'Memory V2 terminal batch was not committed; terminal status stays parked for replay',
      )
      return
    }
    runtimeState.turn.status = status
    runtimeState.activeTask.status = status
    runtimeState.pendingTerminal = undefined
    params.agentState.memoryV2 = runtimeState
    // The committed terminal decision must not stay half-active while optional
    // maintenance waits or fails. Maintenance grants no lifecycle authority.
    if (status === 'completed' && this.config.repository?.consolidateExact) {
      try {
        await this.config.repository.consolidateExact({
          projectId: this.config.projectId,
          maxGroups: 16,
        })
      } catch (error) {
        this.logger?.warn({ error }, 'Exact knowledge maintenance deferred')
      }
    }
    if (
      (status === 'completed' || status === 'failed') &&
      this.config.repository?.enqueueExtractionOutbox
    ) {
      try {
        const tm = params.agentState.taskMemory
        const terminalDrafts = this.buildTerminalDrafts(runtimeState, decision)
        const terminalEventId =
          runtimeState.lastEventId ??
          terminalDrafts[terminalDrafts.length - 1]?.eventId ??
          `terminal:${runtimeState.activeTask.taskId}:${runtimeState.turn.userInputId}`
        const freshEvidence = (tm?.evidence ?? []).filter(
          (item) => item.stale !== true,
        )
        const candidate = deriveDeterministicCandidateFromEpisode({
          rationale: tm?.decisions[0] ?? 'unknown',
          failedAlternatives: tm?.blockers ?? [],
          rootCauseEvidence: freshEvidence
            .map((item) =>
              item.path ? `${item.path}: ${item.summary}` : item.summary,
            )
            .slice(0, 8),
          resolvingChange: tm?.editsMade[0],
          regressionTest: tm?.validationResults[0],
          invalidationConditions: freshEvidence
            .filter((item) => item.path)
            .map((item) => `path-modified:${item.path}`),
          hostAttestedReceiptIds: [
            ...this.lastCapturedVerifies.map((v) => v.observationId),
            ...freshEvidence
              .filter((item) => Boolean(item.freshnessHash))
              .map((item) => item.id),
          ],
          changedPaths: freshEvidence
            .map((item) => item.path)
            .filter((p): p is string => Boolean(p)),
        })
        await this.config.repository.enqueueExtractionOutbox({
          projectId: this.config.projectId,
          taskId: runtimeState.activeTask.taskId,
          terminalEventId,
          extractorVersion: 'deterministic-v1',
          candidate,
          nowIso: endedAt,
        })
        if (this.config.repository.processExtractionOutbox) {
          await this.config.repository.processExtractionOutbox({
            projectId: this.config.projectId,
            maxJobs: 4,
            nowIso: endedAt,
          })
        }
        if (
          this.config.repository.recordStrategyOutcome &&
          candidate.hostAttestedReceiptIds.length > 0
        ) {
          const strategyId = 'retrieval-first-briefing'
          const strategyVersion = 'v1'
          const taskClass =
            candidate.changedPaths.length > 0 ? 'code-mutation' : 'analysis'
          const priorCells = this.config.repository.listStrategyPolicies
            ? await this.config.repository.listStrategyPolicies({
                projectId: this.config.projectId,
              })
            : []
          const prior = priorCells.find(
            (c) =>
              c.strategyId === strategyId &&
              c.strategyVersion === strategyVersion &&
              c.taskClass === taskClass,
          )
          const matchedTasks = (prior?.matchedTasks ?? 0) + 1
          const verifiedSuccesses =
            (prior?.verifiedSuccesses ?? 0) + (status === 'completed' ? 1 : 0)
          const verifiedFailures =
            (prior?.verifiedFailures ?? 0) + (status === 'failed' ? 1 : 0)
          const total = Math.max(1, verifiedSuccesses + verifiedFailures)
          const phat = verifiedSuccesses / total
          const z = 1.96
          const denom = 1 + (z * z) / total
          const center = phat + (z * z) / (2 * total)
          const spread =
            z *
            Math.sqrt(
              (phat * (1 - phat) + (z * z) / (4 * total)) / total,
            )
          const ciLower95 = Math.max(0, (center - spread) / denom)
          await this.config.repository.recordStrategyOutcome({
            projectId: this.config.projectId,
            strategyId,
            strategyVersion,
            taskClass,
            matchedTasks,
            distinctRepos: Math.max(1, prior?.distinctRepos ?? 1),
            verifiedSuccesses,
            verifiedFailures,
            ciLower95,
            updatedAt: endedAt,
          })
        }
      } catch (error) {
        this.logger?.warn({ error }, 'Post-turn extraction outbox deferred')
      }
    }
  }

  private parsePendingTerminal(
    value: unknown,
  ): NonNullable<MemoryRuntimeStateV2['pendingTerminal']> | undefined {
    if (!isRecord(value)) return undefined
    if (
      value.status !== 'completed' &&
      value.status !== 'failed' &&
      value.status !== 'cancelled'
    )
      return undefined
    if (
      typeof value.endedAt !== 'string' ||
      Number.isNaN(Date.parse(value.endedAt))
    ) {
      return undefined
    }
    if (!isRecord(value.query)) return undefined
    if (value.query.outcome === 'completed') {
      const counts = QueryCategoryCountsSchema.safeParse(value.query.counts)
      const degradation = QueryDegradationSummarySchema.safeParse(
        value.query.degradation,
      )
      if (!counts.success || !degradation.success) return undefined
      return {
        status: value.status,
        endedAt: value.endedAt,
        query: {
          outcome: 'completed',
          counts: counts.data,
          degradation: degradation.data,
        },
      }
    }
    if (
      value.query.outcome !== 'failed' ||
      typeof value.query.error !== 'string' ||
      value.query.error.length < 1 ||
      value.query.error.length > 1_024 ||
      typeof value.query.retryable !== 'boolean'
    )
      return undefined
    return {
      status: value.status,
      endedAt: value.endedAt,
      query: {
        outcome: 'failed',
        error: value.query.error,
        retryable: value.query.retryable,
      },
    }
  }

  /**
   * P4 usage correlation drafts: at most one batched 'observation.reused'
   * event per turn, appended in the terminal batch. Pure set-correlation of
   * the injected memory set against the turn's reuse receipt. Best-effort:
   * any missing/stale input yields no draft and never throws.
   */
  private buildUsageDrafts(
    agentState: AgentState,
    runtimeState: MemoryRuntimeStateV2,
    endedAt: string,
  ): MemoryEventDraft[] {
    try {
      const receipt = agentState.memoryUsageTurn
      const context = agentState.memoryV2Context
      if (!receipt || receipt.turnId !== runtimeState.turn.userInputId)
        return []
      if (
        !context ||
        context.userInputId !== runtimeState.turn.userInputId.slice(0, 128) ||
        context.result.projectId !== this.config.projectId ||
        context.result.queryId !== context.queryId ||
        (context.queryId !== runtimeState.turn.queryId &&
          !agentState.memoryV2EmittedQueryIds?.includes(context.queryId))
      )
        return []
      const signals = correlateUsage({
        context,
        receipt,
        emittedObservationIds: agentState.memoryV2EmittedObservationIds,
      })
      if (signals.length === 0) return []
      const used = signals
        .filter((signal) => signal.kind === 'used')
        .slice(0, 64)
        .map((signal) => ({
          observationId: signal.observationId,
          mechanism: 'gate-skip' as const,
        }))
      const ignored = signals
        .filter((signal) => signal.kind === 'ignored')
        .slice(0, 64)
        .map((signal) => ({
          observationId: signal.observationId,
          mechanism: 'reread-despite' as const,
        }))
      if (used.length === 0 && ignored.length === 0) return []
      return [
        createMemoryEventDraft({
          projectId: this.config.projectId,
          sessionId: runtimeState.sessionId,
          userInputId: runtimeState.turn.userInputId,
          sourceIndex: 3,
          occurredAt: endedAt,
          eventType: 'observation.reused',
          payload: {
            payloadSchemaVersion: 1,
            turnId: receipt.turnId,
            taskId: runtimeState.activeTask.taskId,
            used,
            ignored,
          },
        }),
      ]
    } catch (error) {
      this.logger?.warn({ error }, 'Memory V2 usage correlation failed')
      return []
    }
  }

  private buildTerminalDrafts(
    runtimeState: MemoryRuntimeStateV2,
    decision: NonNullable<MemoryRuntimeStateV2['pendingTerminal']>,
  ): MemoryEventDraft[] {
    const { status, endedAt, query } = decision
    const common = {
      projectId: this.config.projectId,
      sessionId: runtimeState.sessionId,
      userInputId: runtimeState.turn.userInputId,
      occurredAt: endedAt,
    }
    const queryEvent =
      query.outcome === 'completed'
        ? createMemoryEventDraft({
            ...common,
            sourceIndex: 0,
            eventType: 'query.completed',
            payload: {
              payloadSchemaVersion: 1,
              queryId: runtimeState.turn.queryId,
              taskId: runtimeState.activeTask.taskId,
              completedAt: endedAt,
              counts: query.counts,
              degradation: query.degradation,
            },
          })
        : createMemoryEventDraft({
            ...common,
            sourceIndex: 0,
            eventType: 'query.failed',
            payload: {
              payloadSchemaVersion: 1,
              queryId: runtimeState.turn.queryId,
              taskId: runtimeState.activeTask.taskId,
              failedAt: endedAt,
              error: query.error,
              retryable: query.retryable,
            },
          })
    return [
      queryEvent,
      createMemoryEventDraft({
        ...common,
        // Index 1 identifies created -> active at turn startup. A terminal
        // transition needs its own identity so the append-only store can
        // accept both events and replay this decision idempotently.
        sourceIndex: 2,
        eventType: 'task.transitioned',
        payload: {
          payloadSchemaVersion: 1,
          taskId: runtimeState.activeTask.taskId,
          fromStatus: 'active',
          toStatus: status,
          reason: `SDK turn ${status}`,
        },
      }),
      createMemoryEventDraft({
        ...common,
        sourceIndex: 2,
        eventType: 'session.ended',
        payload: { payloadSchemaVersion: 1, status, endedAt },
      }),
    ]
  }
}
