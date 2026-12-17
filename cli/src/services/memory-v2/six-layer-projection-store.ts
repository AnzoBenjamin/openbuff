import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { classifyMemoryArtifactPath } from '@codebuff/common/util/memory-artifact-policy'
import { MemoryObservationSchema } from '@codebuff/common/types/memory-v2'
import {
  CanonicalMemoryLayerSchema,
  deriveDeterministicCandidateFromEpisode,
  evaluateStrategyPolicyCell,
  ExtractionOutboxJobSchema,
  isRetractedMemoryState,
  MemoryPreferenceRecordSchema,
  MemoryLifecycleStateSchema,
  normalizeMemoryLayer,
  revertStrategyPolicy,
  sanitizeUntrustedMemoryText,
  SixLayerMemoryRecordSchema,
  StrategyPolicyCellSchema,
  type CanonicalMemoryLayer,
  type ExtractedExperienceCandidate,
  type ExtractionOutboxJob,
  type MemoryLifecycleState,
  type MemoryPreferenceRecord,
  type SixLayerMemoryRecord,
  type StrategyPolicyCell,
} from '@codebuff/common/types/memory-six-layer'
import type {
  MemoryBackupReceipt,
  MemoryBackupVerification,
  MemoryDiskBreakdown,
  MemorySixLayerStatusSummary,
} from '../../../../sdk/src/services/memory-v2/types'

export const SIX_LAYER_V8_TABLES = [
  'memory_six_layer_projections',
  'memory_extraction_outbox',
  'memory_preferences',
  'memory_strategy_outcomes',
] as const

export const SIX_LAYER_V8_DDL = `
  CREATE TABLE IF NOT EXISTS memory_six_layer_durable_records (
    record_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    lifecycle_override INTEGER NOT NULL DEFAULT 0 CHECK (lifecycle_override IN (0, 1)),
    record_json TEXT NOT NULL CHECK (json_valid(record_json))
  );
  CREATE TABLE IF NOT EXISTS memory_six_layer_projections (
    record_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    worktree_id TEXT,
    canonical_layer TEXT NOT NULL,
    owner TEXT NOT NULL,
    subject TEXT,
    predicate TEXT,
    lifecycle TEXT NOT NULL,
    verification_state TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
    privacy_class TEXT NOT NULL DEFAULT 'project-bound',
    visibility_revision INTEGER NOT NULL,
    source_sequence INTEGER NOT NULL DEFAULT 0,
    record_json TEXT NOT NULL CHECK (json_valid(record_json)),
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS memory_six_layer_project_layer_lifecycle
    ON memory_six_layer_projections(project_id, canonical_layer, lifecycle);
  CREATE INDEX IF NOT EXISTS memory_six_layer_project_visibility
    ON memory_six_layer_projections(project_id, visibility_revision);

  CREATE TABLE IF NOT EXISTS memory_extraction_outbox (
    job_id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    terminal_event_id TEXT NOT NULL,
    extractor_version TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed', 'quarantined', 'cancelled')),
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    job_json TEXT NOT NULL CHECK (json_valid(job_json)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS memory_extraction_outbox_project_status
    ON memory_extraction_outbox(project_id, status);

  CREATE TABLE IF NOT EXISTS memory_preferences (
    preference_id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('project', 'user-global')),
    project_id TEXT,
    pref_key TEXT NOT NULL,
    revoked_at TEXT,
    pref_json TEXT NOT NULL CHECK (json_valid(pref_json)),
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS memory_preferences_scope_key
    ON memory_preferences(scope, COALESCE(project_id, ''), pref_key);

  CREATE TABLE IF NOT EXISTS memory_strategy_outcomes (
    cell_key TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    strategy_id TEXT NOT NULL,
    strategy_version TEXT NOT NULL,
    task_class TEXT NOT NULL,
    cell_json TEXT NOT NULL CHECK (json_valid(cell_json)),
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS memory_strategy_outcomes_project
    ON memory_strategy_outcomes(project_id, task_class);
`

export function validateSixLayerV8Columns(
  database: Database,
  assertColumns: (
    db: Database,
    table: string,
    required: readonly string[],
  ) => void,
): void {
  if (
    database
      .query(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_six_layer_durable_records'",
      )
      .get()
  ) {
    assertColumns(database, 'memory_six_layer_durable_records', [
      'record_id',
      'project_id',
      'lifecycle_override',
      'record_json',
    ])
  }
  assertColumns(database, 'memory_six_layer_projections', [
    'record_id',
    'project_id',
    'canonical_layer',
    'owner',
    'lifecycle',
    'verification_state',
    'pinned',
    'privacy_class',
    'visibility_revision',
    'source_sequence',
    'record_json',
    'updated_at',
  ])
  assertColumns(database, 'memory_extraction_outbox', [
    'job_id',
    'idempotency_key',
    'project_id',
    'task_id',
    'terminal_event_id',
    'extractor_version',
    'status',
    'attempts',
    'max_attempts',
    'job_json',
    'created_at',
    'updated_at',
  ])
  assertColumns(database, 'memory_preferences', [
    'preference_id',
    'scope',
    'project_id',
    'pref_key',
    'revoked_at',
    'pref_json',
    'updated_at',
  ])
  assertColumns(database, 'memory_strategy_outcomes', [
    'cell_key',
    'project_id',
    'strategy_id',
    'strategy_version',
    'task_class',
    'cell_json',
    'updated_at',
  ])
}

const VISIBILITY_REVISION_KEY = 'six_layer_visibility_revision'
const SIX_LAYER_BACKFILL_KEY = 'six_layer_backfill_cursor'

export function readSixLayerVisibilityRevision(database: Database): number {
  const row = database
    .query('SELECT value FROM memory_projection_metadata WHERE key = ?1')
    .get(VISIBILITY_REVISION_KEY) as { value: string } | null
  const parsed = row ? Number(row.value) : 0
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

export function nextSixLayerVisibilityRevision(database: Database): number {
  const next = readSixLayerVisibilityRevision(database) + 1
  if (!Number.isSafeInteger(next))
    throw new Error('Memory visibility revision exhausted.')
  database
    .query(
      `INSERT INTO memory_projection_metadata(key, value) VALUES (?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(VISIBILITY_REVISION_KEY, String(next))
  return next
}

export function clearSixLayerProjection(database: Database): void {
  // Keep the revision monotonic across rebuilds. Explicit forgotten tombstones
  // survive projection rebuilds; completed extraction jobs, project preferences,
  // and strategy policy cells are durable inputs independent of the canonical log.
  database.exec(
    "DELETE FROM memory_six_layer_projections WHERE lifecycle <> 'forgotten'",
  )
  nextSixLayerVisibilityRevision(database)
  for (const row of database
    .query(
      'SELECT record_json FROM memory_six_layer_durable_records ORDER BY record_id',
    )
    .all() as Array<{ record_json: string }>) {
    const record = SixLayerMemoryRecordSchema.parse(JSON.parse(row.record_json))
    writeSixLayerRow(
      database,
      {
        ...record,
        visibilityRevision: nextSixLayerVisibilityRevision(database),
      },
      0,
      record.createdAt,
    )
  }
  for (const row of database
    .query(
      "SELECT job_json FROM memory_extraction_outbox WHERE status = 'completed' ORDER BY job_id",
    )
    .iterate() as Iterable<{ job_json: string }>) {
    const job = ExtractionOutboxJobSchema.parse(JSON.parse(row.job_json))
    projectEpisode(database, job, job.updatedAt)
  }
  for (const row of database
    .query(
      "SELECT pref_json FROM memory_preferences WHERE scope = 'project' AND project_id IS NOT NULL ORDER BY preference_id",
    )
    .iterate() as Iterable<{ pref_json: string }>) {
    const parsed = MemoryPreferenceRecordSchema.parse(JSON.parse(row.pref_json))
    if (!parsed.projectId) continue
    writeSixLayerRow(
      database,
      SixLayerMemoryRecordSchema.parse({
        schemaVersion: 1,
        recordId: `pref:${parsed.preferenceId}`,
        layer: 'user',
        canonicalLayer: 'user',
        owner: 'user',
        projectId: parsed.projectId,
        subject: parsed.key,
        predicate: 'preference',
        scopePaths: parsed.repoPaths,
        dependencyFingerprints: [],
        evidenceIds: parsed.sourceEvidenceIds,
        applicableRoles: [],
        applicablePhases: [],
        summary: `${parsed.key}: ${parsed.value}`,
        detail: parsed.value,
        lifecycle: parsed.revokedAt ? 'forgotten' : 'supported',
        verificationState: parsed.revokedAt ? 'forgotten' : 'verified',
        pinned: true,
        privacyClass: 'project-bound',
        visibilityRevision: nextSixLayerVisibilityRevision(database),
        conflictIds: [],
        createdAt: parsed.createdAt,
      }),
      0,
      parsed.updatedAt,
    )
  }
  for (const row of database
    .query(
      'SELECT cell_key, project_id, cell_json FROM memory_strategy_outcomes ORDER BY cell_key',
    )
    .iterate() as Iterable<{
    cell_key: string
    project_id: string
    cell_json: string
  }>) {
    const evaluated = StrategyPolicyCellSchema.parse(JSON.parse(row.cell_json))
    writeSixLayerRow(
      database,
      SixLayerMemoryRecordSchema.parse({
        schemaVersion: 1,
        recordId: `strategy:${row.cell_key}`,
        layer: 'metacognitive',
        canonicalLayer: 'metacognitive',
        owner: 'host-receipt',
        projectId: row.project_id,
        subject: evaluated.strategyId,
        predicate: evaluated.taskClass,
        scopePaths: [],
        dependencyFingerprints: [],
        evidenceIds: [],
        applicableRoles: [],
        applicablePhases: [],
        summary: `Strategy ${evaluated.strategyId}@${evaluated.strategyVersion} for ${evaluated.taskClass}: rank adj ${evaluated.rankAdjustment}`,
        detail: JSON.stringify(evaluated),
        lifecycle: evaluated.revoked
          ? 'forgotten'
          : evaluated.demoted
            ? 'stale'
            : 'supported',
        verificationState: evaluated.revoked
          ? 'forgotten'
          : evaluated.eligibleForOfflinePromotion
            ? 'verified'
            : 'unverified',
        pinned: false,
        privacyClass: 'project-bound',
        visibilityRevision: nextSixLayerVisibilityRevision(database),
        conflictIds: [],
        createdAt: evaluated.updatedAt,
      }),
      0,
      evaluated.updatedAt,
    )
  }
  database
    .query(
      `INSERT INTO memory_projection_metadata(key, value) VALUES (?1, '0')
       ON CONFLICT(key) DO UPDATE SET value = '0'`,
    )
    .run(SIX_LAYER_BACKFILL_KEY)
}

export function readSixLayerBackfillCursor(database: Database): number {
  const row = database
    .query('SELECT value FROM memory_projection_metadata WHERE key = ?1')
    .get(SIX_LAYER_BACKFILL_KEY) as { value: string } | null
  const parsed = row ? Number(row.value) : 0
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

export function setSixLayerBackfillCursor(
  database: Database,
  sequence: number,
): void {
  database
    .query(
      `INSERT INTO memory_projection_metadata(key, value) VALUES (?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(SIX_LAYER_BACKFILL_KEY, String(sequence))
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function mapObservationKindToLayer(kind: unknown): CanonicalMemoryLayer {
  switch (kind) {
    case 'decision':
    case 'constraint':
    case 'fact':
      return 'semantic'
    case 'procedure':
      return 'procedural'
    case 'preference':
      return 'user'
    default:
      return 'episodic'
  }
}

export function foldEventIntoSixLayerProjection(
  database: Database,
  event: {
    eventId: string
    eventType: string
    occurredAt: string
    payload: unknown
    metadata: unknown
    taskId: string | null
  },
  sequence: number,
): void {
  const meta = asObj(event.metadata)
  const boundRow = database
    .query(
      "SELECT value FROM memory_projection_metadata WHERE key = 'project_id'",
    )
    .get() as { value: string } | null
  const projectId =
    (typeof meta.projectId === 'string' && meta.projectId) ||
    boundRow?.value ||
    'project-local'
  const payload = asObj(event.payload)
  // Public transitions retain their richer lifecycle intent in the canonical
  // payload; the ordinary knowledge reducer consumes its retraction/evidence.
  const transition = asObj(payload.sixLayerTransition)
  const target = transition.toLifecycle
  const transitionIds =
    typeof payload.observationId === 'string'
      ? [payload.observationId]
      : Array.isArray(payload.observationIds)
        ? payload.observationIds.filter(
            (id): id is string => typeof id === 'string',
          )
        : []
  if (
    transitionIds.length &&
    MemoryLifecycleStateSchema.safeParse(target).success
  ) {
    for (const recordId of transitionIds)
      updateSixLayerLifecycleInDb(database, {
        projectId,
        recordId,
        toLifecycle: MemoryLifecycleStateSchema.parse(target),
        supersededById:
          typeof transition.supersededById === 'string'
            ? transition.supersededById
            : undefined,
        observedDigest:
          typeof payload.observedDigest === 'string'
            ? payload.observedDigest
            : undefined,
        occurredAt: event.occurredAt,
        sequence,
      })
    return
  }

  if (event.eventType === 'task.created') {
    const taskId = typeof payload.taskId === 'string' ? payload.taskId : null
    if (!taskId) return
    const title =
      typeof payload.title === 'string' && payload.title.trim()
        ? payload.title.trim()
        : taskId
    const objective =
      typeof payload.objective === 'string' ? payload.objective : ''
    writeSixLayerRow(
      database,
      {
        schemaVersion: 1,
        recordId: `working:${taskId}`,
        layer: 'working',
        canonicalLayer: 'working',
        owner: 'host-receipt',
        projectId,
        subject: taskId,
        predicate: 'task-objective',
        scopePaths: [],
        dependencyFingerprints: [],
        evidenceIds: [event.eventId],
        applicableRoles: [],
        applicablePhases: [],
        summary: sanitizeUntrustedMemoryText(title, 512).text,
        detail: sanitizeUntrustedMemoryText(objective, 4096).text,
        lifecycle: 'supported',
        verificationState: 'verified',
        pinned: false,
        privacyClass: 'project-bound',
        visibilityRevision: nextSixLayerVisibilityRevision(database),
        conflictIds: [],
        createdAt: event.occurredAt,
      },
      sequence,
      event.occurredAt,
    )
    return
  }

  if (event.eventType === 'task.transitioned') {
    const taskId = typeof payload.taskId === 'string' ? payload.taskId : null
    const toStatus =
      typeof payload.toStatus === 'string' ? payload.toStatus : ''
    if (!taskId) return
    if (
      toStatus === 'completed' ||
      toStatus === 'cancelled' ||
      toStatus === 'failed'
    ) {
      updateSixLayerLifecycleInDb(database, {
        projectId,
        recordId: `working:${taskId}`,
        toLifecycle: toStatus === 'completed' ? 'retired' : 'stale',
        occurredAt: event.occurredAt,
        sequence,
      })
    }
    return
  }

  if (event.eventType === 'observation.recorded') {
    const obs = asObj(payload.observation)
    const obsId =
      typeof obs.observationId === 'string' ? obs.observationId : null
    if (!obsId) return
    const summary =
      typeof obs.summary === 'string' && obs.summary.trim()
        ? obs.summary
        : obsId
    const detail = typeof obs.detail === 'string' ? obs.detail : ''
    const canonicalLayer = mapObservationKindToLayer(obs.kind)
    const prov = asObj(obs.provenance)
    const origin = typeof prov.origin === 'string' ? prov.origin : ''
    const owner =
      origin === 'user'
        ? 'user'
        : origin === 'migration'
          ? 'imported'
          : origin === 'tool' || origin === 'repository'
            ? 'host-receipt'
            : 'model-proposal'
    const evidenceArr = Array.isArray(obs.evidence) ? obs.evidence : []
    const scopePaths: string[] = []
    const fingerprints: string[] = []
    for (const item of evidenceArr) {
      const ev = asObj(item)
      const sel = asObj(ev.selector)
      if (typeof sel.path === 'string') scopePaths.push(sel.path)
      if (typeof ev.contentDigest === 'string')
        fingerprints.push(ev.contentDigest)
    }
    const isVerified = owner === 'host-receipt' && fingerprints.length > 0
    writeSixLayerRow(
      database,
      {
        schemaVersion: 1,
        recordId: obsId,
        layer: canonicalLayer,
        canonicalLayer,
        owner,
        projectId,
        scopePaths: [...new Set(scopePaths)].slice(0, 128),
        dependencyFingerprints: [...new Set(fingerprints)].slice(0, 128),
        evidenceIds: [event.eventId],
        applicableRoles: [],
        applicablePhases: [],
        summary: sanitizeUntrustedMemoryText(summary, 4096).text,
        detail: sanitizeUntrustedMemoryText(detail, 32768).text,
        lifecycle: isVerified ? 'supported' : 'candidate',
        verificationState: isVerified ? 'verified' : 'unverified',
        pinned: false,
        privacyClass: 'project-bound',
        visibilityRevision: nextSixLayerVisibilityRevision(database),
        conflictIds: [],
        createdAt: event.occurredAt,
      },
      sequence,
      event.occurredAt,
    )
    return
  }

  if (event.eventType === 'evidence.verified') {
    const obsId =
      typeof payload.observationId === 'string' ? payload.observationId : null
    if (obsId) {
      updateSixLayerLifecycleInDb(database, {
        projectId,
        recordId: obsId,
        toLifecycle: 'supported',
        verificationState: 'verified',
        observedDigest:
          typeof payload.observedDigest === 'string'
            ? payload.observedDigest
            : undefined,
        occurredAt: event.occurredAt,
        sequence,
      })
    }
    return
  }

  if (event.eventType === 'evidence.invalidated') {
    const obsId =
      typeof payload.observationId === 'string' ? payload.observationId : null
    if (obsId) {
      updateSixLayerLifecycleInDb(database, {
        projectId,
        recordId: obsId,
        toLifecycle: 'stale',
        verificationState: 'stale',
        occurredAt: event.occurredAt,
        sequence,
      })
    }
    return
  }

  if (event.eventType === 'claim.pinned') {
    const obsId =
      typeof payload.observationId === 'string' ? payload.observationId : null
    if (!obsId) return
    const existing = readSixLayerRowById(database, obsId)
    if (!existing) return
    writeSixLayerRow(
      database,
      {
        ...existing,
        pinned: true,
        visibilityRevision: nextSixLayerVisibilityRevision(database),
      },
      sequence,
      event.occurredAt,
    )
    return
  }

  if (event.eventType === 'claim.forgotten') {
    const ids = Array.isArray(payload.observationIds)
      ? payload.observationIds.filter(
          (id): id is string => typeof id === 'string',
        )
      : []
    for (const obsId of ids) {
      updateSixLayerLifecycleInDb(database, {
        projectId,
        recordId: obsId,
        toLifecycle: 'forgotten',
        verificationState: 'forgotten',
        occurredAt: event.occurredAt,
        sequence,
      })
    }
    return
  }

  if (event.eventType === 'claim.superseded') {
    const obsId =
      typeof payload.observationId === 'string' ? payload.observationId : null
    const byId =
      typeof payload.supersededByObservationId === 'string'
        ? payload.supersededByObservationId
        : undefined
    if (obsId) {
      updateSixLayerLifecycleInDb(database, {
        projectId,
        recordId: obsId,
        toLifecycle: 'superseded',
        verificationState: 'superseded',
        supersededById: byId,
        occurredAt: event.occurredAt,
        sequence,
      })
    }
    return
  }

  if (event.eventType === 'claim.corrected') {
    const obsId =
      typeof payload.observationId === 'string' ? payload.observationId : null
    if (obsId) {
      updateSixLayerLifecycleInDb(database, {
        projectId,
        recordId: obsId,
        toLifecycle: 'corrected',
        verificationState: 'corrected',
        occurredAt: event.occurredAt,
        sequence,
      })
    }
    const corr = asObj(payload.correction)
    const corrId =
      typeof corr.observationId === 'string' ? corr.observationId : null
    if (corrId) {
      const summary =
        typeof corr.summary === 'string' && corr.summary.trim()
          ? corr.summary
          : corrId
      const detail = typeof corr.detail === 'string' ? corr.detail : ''
      writeSixLayerRow(
        database,
        {
          schemaVersion: 1,
          recordId: corrId,
          layer: 'semantic',
          canonicalLayer: 'semantic',
          owner: 'user',
          projectId,
          scopePaths: [],
          dependencyFingerprints: [],
          evidenceIds: [event.eventId],
          applicableRoles: [],
          applicablePhases: [],
          summary: sanitizeUntrustedMemoryText(summary, 4096).text,
          detail: sanitizeUntrustedMemoryText(detail, 32768).text,
          lifecycle: 'supported',
          verificationState: 'verified',
          pinned: false,
          privacyClass: 'project-bound',
          visibilityRevision: nextSixLayerVisibilityRevision(database),
          supersedesId: obsId ?? undefined,
          conflictIds: [],
          createdAt: event.occurredAt,
        },
        sequence,
        event.occurredAt,
      )
    }
  }
}

function readSixLayerRowById(
  database: Database,
  recordId: string,
): SixLayerMemoryRecord | null {
  const row = database
    .query(
      'SELECT record_json FROM memory_six_layer_projections WHERE record_id = ?1',
    )
    .get(recordId) as { record_json: string } | null
  if (!row) return null
  return SixLayerMemoryRecordSchema.parse(JSON.parse(row.record_json))
}

function writeSixLayerRow(
  database: Database,
  record: SixLayerMemoryRecord,
  sourceSequence: number,
  updatedAt: string,
): SixLayerMemoryRecord {
  const durable = database
    .query(
      'SELECT record_json FROM memory_six_layer_durable_records WHERE record_id = ?1 AND lifecycle_override = 1',
    )
    .get(record.recordId) as { record_json: string } | null
  if (durable) {
    const override = SixLayerMemoryRecordSchema.parse(
      JSON.parse(durable.record_json),
    )
    record = {
      ...record,
      lifecycle: override.lifecycle,
      verificationState: override.verificationState,
      dependencyFingerprints: override.dependencyFingerprints,
      supersedesId: override.supersedesId,
    }
  }
  const existing = readSixLayerRowById(database, record.recordId)
  const canonicalLayer =
    record.canonicalLayer ?? normalizeMemoryLayer(record.layer)
  const lifecycle: MemoryLifecycleState =
    record.lifecycle ??
    (record.verificationState === 'verified' ||
    record.verificationState === 'supported'
      ? 'supported'
      : record.verificationState === 'forgotten'
        ? 'forgotten'
        : record.verificationState === 'superseded'
          ? 'superseded'
          : record.verificationState === 'stale'
            ? 'stale'
            : record.verificationState === 'conflicted'
              ? 'disputed'
              : 'candidate')
  if (
    existing &&
    (existing.lifecycle === 'forgotten' ||
      existing.verificationState === 'forgotten') &&
    lifecycle !== 'forgotten'
  ) {
    return existing
  }
  const sanitized = SixLayerMemoryRecordSchema.parse({
    ...record,
    canonicalLayer,
    lifecycle,
    summary: sanitizeUntrustedMemoryText(record.summary, 4096).text,
    detail: sanitizeUntrustedMemoryText(record.detail, 32768).text,
  })
  database
    .query(
      `INSERT INTO memory_six_layer_projections (
         record_id, project_id, worktree_id, canonical_layer, owner, subject,
         predicate, lifecycle, verification_state, pinned, privacy_class,
         visibility_revision, source_sequence, record_json, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
       ON CONFLICT(record_id) DO UPDATE SET
         project_id = excluded.project_id,
         worktree_id = excluded.worktree_id,
         canonical_layer = excluded.canonical_layer,
         owner = excluded.owner,
         subject = excluded.subject,
         predicate = excluded.predicate,
         lifecycle = excluded.lifecycle,
         verification_state = excluded.verification_state,
         pinned = excluded.pinned,
         privacy_class = excluded.privacy_class,
         visibility_revision = excluded.visibility_revision,
         source_sequence = MAX(memory_six_layer_projections.source_sequence, excluded.source_sequence),
         record_json = excluded.record_json,
         updated_at = excluded.updated_at
       WHERE memory_six_layer_projections.lifecycle <> 'forgotten'
          OR excluded.lifecycle = 'forgotten'`,
    )
    .run(
      sanitized.recordId,
      sanitized.projectId,
      sanitized.worktreeId ?? null,
      canonicalLayer,
      sanitized.owner,
      sanitized.subject ?? null,
      sanitized.predicate ?? null,
      lifecycle,
      sanitized.verificationState,
      sanitized.pinned ? 1 : 0,
      sanitized.privacyClass,
      sanitized.visibilityRevision,
      sourceSequence,
      JSON.stringify(sanitized),
      updatedAt,
    )
  return sanitized
}

function updateSixLayerLifecycleInDb(
  database: Database,
  params: {
    projectId: string
    recordId: string
    toLifecycle: MemoryLifecycleState
    verificationState?: SixLayerMemoryRecord['verificationState']
    supersededById?: string
    observedDigest?: string
    occurredAt: string
    sequence: number
  },
): SixLayerMemoryRecord | null {
  const existing = readSixLayerRowById(database, params.recordId)
  if (!existing || existing.projectId !== params.projectId) return null
  // Retractions survive later verification/invalidation events. Only an
  // explicit forget may strengthen a prior retraction.
  if (isRetractedMemoryState(existing.verificationState, existing.lifecycle) &&
      params.toLifecycle !== 'forgotten') return existing
  const nextVerification: SixLayerMemoryRecord['verificationState'] =
    params.verificationState ??
    (params.toLifecycle === 'supported'
      ? 'verified'
      : params.toLifecycle === 'forgotten'
        ? 'forgotten'
        : params.toLifecycle === 'superseded'
          ? 'superseded'
          : params.toLifecycle === 'stale'
            ? 'stale'
            : params.toLifecycle === 'disputed'
              ? 'conflicted'
              : params.toLifecycle)
  // The event log retains every observation. Bound the derived history and
  // keep the most recently observed digest even when a prior digest recurs.
  const fingerprints = params.observedDigest
    ? [
        ...existing.dependencyFingerprints.filter(
          (fp) => fp !== params.observedDigest,
        ),
        params.observedDigest,
      ].slice(-128)
    : existing.dependencyFingerprints
  return writeSixLayerRow(
    database,
    {
      ...existing,
      lifecycle: params.toLifecycle,
      verificationState: nextVerification,
      dependencyFingerprints: fingerprints,
      ...(params.supersededById ? { supersedesId: params.supersededById } : {}),
      visibilityRevision: nextSixLayerVisibilityRevision(database),
    },
    params.sequence,
    params.occurredAt,
  )
}

export function upsertSixLayerRecordInDb(
  database: Database,
  input: Omit<SixLayerMemoryRecord, 'visibilityRevision'> & {
    visibilityRevision?: number
  },
): SixLayerMemoryRecord {
  return database
    .transaction(() => {
      const visibilityRevision =
        input.visibilityRevision ?? nextSixLayerVisibilityRevision(database)
      const parsed = SixLayerMemoryRecordSchema.parse({
        ...input,
        visibilityRevision,
      })
      const canonical = database
        .query('SELECT 1 FROM memory_knowledge WHERE observation_id = ?1')
        .get(parsed.recordId)
      if (canonical)
        throw new Error(
          'Observation records must change through canonical memory events.',
        )
      persistDurableSixLayerRecord(database, parsed, false)
      return writeSixLayerRow(database, parsed, 0, parsed.createdAt)
    })
    .immediate()
}

export function querySixLayerRecordsInDb(
  database: Database,
  request: {
    projectId: string
    worktreeId?: string
    layers?: readonly CanonicalMemoryLayer[]
    subject?: string
    excludeStale?: boolean
    includeRetracted?: boolean
    limit?: number
  },
): {
  visibilityRevision: number
  records: SixLayerMemoryRecord[]
} {
  const limit = Math.max(1, Math.min(request.limit ?? 128, 1000))
  const layerList = request.layers?.length
    ? request.layers.map((l) => CanonicalMemoryLayerSchema.parse(l))
    : undefined
  const whereClauses = ['project_id = ?']
  const args: Array<string | number> = [request.projectId]
  if (request.worktreeId !== undefined) {
    whereClauses.push('(worktree_id IS NULL OR worktree_id = ?)')
    args.push(request.worktreeId)
  }
  if (request.subject !== undefined) {
    whereClauses.push('subject = ?')
    args.push(request.subject)
  }
  if (layerList) {
    whereClauses.push(
      `canonical_layer IN (${layerList.map(() => '?').join(',')})`,
    )
    args.push(...layerList)
  }
  if (request.excludeStale) {
    whereClauses.push("lifecycle <> 'stale'")
    whereClauses.push("verification_state <> 'stale'")
    // Raw tool observations (including reads) belong to the knowledge query.
    // Only supported episodes are eligible for the separate recall window.
    if (!request.includeRetracted) {
      whereClauses.push(`(r.canonical_layer <> 'episodic' OR (
        r.lifecycle = 'supported' AND r.verification_state = 'verified'
        AND (r.source_sequence = 0 OR r.predicate = 'task-outcome-episode')
      ))`)
    }
  }
  if (!request.includeRetracted) {
    whereClauses.push(
      "lifecycle NOT IN ('corrected', 'superseded', 'expired', 'retired', 'forgotten')",
    )
    whereClauses.push(
      "verification_state NOT IN ('corrected', 'superseded', 'expired', 'retired', 'forgotten')",
    )
    // A completed job outlives its source projections. Recheck every linked
    // observation before LIMIT, including after rebuild or compaction. Legacy
    // jobs with only receipt-shaped strings cannot support a verified episode.
    whereClauses.push(`(r.record_id NOT GLOB 'episode:outbox:*' OR r.lifecycle = 'candidate' OR (
      json_array_length(r.record_json, '$.evidenceIds') > 0
      AND json_array_length(r.record_json, '$.evidenceIds') = json_array_length(r.record_json, '$.scopePaths')
      AND json_array_length(r.record_json, '$.evidenceIds') = json_array_length(r.record_json, '$.dependencyFingerprints')
      AND NOT EXISTS (
        SELECT 1 FROM json_each(r.record_json, '$.evidenceIds') AS ref
        WHERE NOT EXISTS (
          SELECT 1 FROM memory_events e
          JOIN memory_knowledge k ON k.observation_id = json_extract(e.payload_json, '$.observation.observationId')
          JOIN memory_six_layer_projections s ON s.record_id = k.observation_id
          WHERE e.event_id = ref.value AND e.event_type = 'observation.recorded'
            AND k.source_event_id = e.event_id AND k.task_id = r.subject
            AND k.project_id = r.project_id AND k.lifecycle = 'active'
            AND s.project_id = r.project_id AND s.lifecycle = 'supported'
            AND s.verification_state = 'verified'
        )
      )
    ))`)
  }
  args.push(limit)
  const rows = database
    .query(
      `SELECT record_json FROM memory_six_layer_projections AS r
        WHERE ${whereClauses.join(' AND ')}
        ORDER BY pinned DESC, visibility_revision DESC, record_id ASC
        LIMIT ?`,
    )
    .all(...args) as Array<{ record_json: string }>
  const records = rows
    .map((r) => SixLayerMemoryRecordSchema.parse(JSON.parse(r.record_json)))
    .filter((rec) =>
      request.includeRetracted
        ? true
        : !isRetractedMemoryState(rec.verificationState, rec.lifecycle),
    )
  return {
    visibilityRevision: readSixLayerVisibilityRevision(database),
    records,
  }
}

function persistDurableSixLayerRecord(
  database: Database,
  record: SixLayerMemoryRecord,
  override: boolean,
): void {
  database
    .query(
      `INSERT INTO memory_six_layer_durable_records(record_id, project_id, lifecycle_override, record_json)
    VALUES (?1, ?2, ?3, ?4) ON CONFLICT(record_id) DO UPDATE SET
      lifecycle_override = excluded.lifecycle_override, record_json = excluded.record_json
      WHERE memory_six_layer_durable_records.project_id = excluded.project_id`,
    )
    .run(
      record.recordId,
      record.projectId,
      override ? 1 : 0,
      JSON.stringify(record),
    )
}

export function transitionSixLayerLifecycleInDb(
  database: Database,
  request: {
    projectId: string
    recordId: string
    toLifecycle: MemoryLifecycleState
    reason: string
    supersededById?: string
    observedDigest?: string
    occurredAt?: string
  },
): SixLayerMemoryRecord | null {
  return database
    .transaction(() => {
      const current = readSixLayerRowById(database, request.recordId)
      if (!current || current.projectId !== request.projectId) return null
      if (
        current.lifecycle === request.toLifecycle ||
        (isRetractedMemoryState(current.verificationState, current.lifecycle) &&
          request.toLifecycle !== 'forgotten')
      )
        return current
      // Remove the prior override inside this transaction so the new one can
      // be admitted, then store the resulting state as a durable rebuild input.
      database
        .query(
          'DELETE FROM memory_six_layer_durable_records WHERE record_id = ?1 AND lifecycle_override = 1',
        )
        .run(request.recordId)
      const updated = updateSixLayerLifecycleInDb(database, {
        projectId: request.projectId,
        recordId: request.recordId,
        toLifecycle: request.toLifecycle,
        supersededById: request.supersededById,
        observedDigest: request.observedDigest,
        occurredAt: request.occurredAt ?? new Date().toISOString(),
        sequence: 0,
      })
      if (updated) persistDurableSixLayerRecord(database, updated, true)
      return updated
    })
    .immediate()
}

const TERMINAL_EXTRACTOR = 'deterministic-v2'
const MAX_EPISODE_PATHS = 8

/** Only canonical task appends create jobs for the receipt-backed worker. */
export function enqueueTerminalExtractionInDb(
  database: Database,
  request: {
    projectId: string
    taskId: string
    terminalEventId: string
    nowIso: string
  },
): void {
  insertExtractionJob(database, {
    ...request,
    extractorVersion: TERMINAL_EXTRACTOR,
    candidate: deriveDeterministicCandidateFromEpisode({}),
  })
}

export function enqueueExtractionOutboxInDb(
  database: Database,
  request: {
    projectId: string
    taskId: string
    terminalEventId: string
    extractorVersion?: string
    candidate: ExtractedExperienceCandidate
    nowIso?: string
  },
): ExtractionOutboxJob {
  if (request.extractorVersion === TERMINAL_EXTRACTOR) {
    throw new Error(
      'Receipt-backed extraction requires a canonical terminal append.',
    )
  }
  return insertExtractionJob(database, request)
}

function insertExtractionJob(
  database: Database,
  request: Parameters<typeof enqueueExtractionOutboxInDb>[1],
): ExtractionOutboxJob {
  const extractorVersion = request.extractorVersion ?? 'deterministic-v1'
  const identity = [
    request.projectId,
    request.taskId,
    request.terminalEventId,
    extractorVersion,
  ]
  const legacyKey = identity.join(':')
  // Preserve old job IDs. The new format is unambiguous even for colon-bearing IDs.
  const idempotencyKey = extractorVersion === TERMINAL_EXTRACTOR || legacyKey.length > 512
    ? `v2:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`
    : legacyKey
  const now = request.nowIso ?? new Date().toISOString()

  return database
    .transaction(() => {
      const existing = database
        .query(
          'SELECT job_json FROM memory_extraction_outbox WHERE idempotency_key = ?1',
        )
        .get(idempotencyKey) as { job_json: string } | null
      if (existing) {
        return ExtractionOutboxJobSchema.parse(JSON.parse(existing.job_json))
      }
      const jobId = `outbox:${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 24)}`
      const job = ExtractionOutboxJobSchema.parse({
        schemaVersion: 1,
        jobId,
        idempotencyKey,
        projectId: request.projectId,
        taskId: request.taskId,
        terminalEventId: request.terminalEventId,
        extractorVersion,
        status: 'pending',
        attempts: 0,
        maxAttempts: 3,
        candidate: request.candidate,
        derivedRecordIds: [],
        createdAt: now,
        updatedAt: now,
      })
      database
        .query(
          `INSERT INTO memory_extraction_outbox (
             job_id, idempotency_key, project_id, task_id, terminal_event_id,
             extractor_version, status, attempts, max_attempts, job_json,
             created_at, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
        )
        .run(
          job.jobId,
          job.idempotencyKey,
          job.projectId,
          job.taskId,
          job.terminalEventId,
          job.extractorVersion,
          job.status,
          job.attempts,
          job.maxAttempts,
          JSON.stringify(job),
          job.createdAt,
          job.updatedAt,
        )
      return job
    })
    .immediate()
}

type MutationEvidence = NonNullable<ExtractionOutboxJob['mutationEvidence']>

/** Resolve only the committed postimages in this task before its terminal event.
 * Reads, free text, and the terminal status carry no mutation or success credit. */
function extractTerminalJob(
  database: Database,
  job: ExtractionOutboxJob,
): ExtractionOutboxJob {
  const rows = database
    .query(
      `
    SELECT e.event_id, e.payload_json, k.lifecycle
      FROM memory_events t
      JOIN memory_knowledge k ON k.project_id = ?1 AND k.task_id = t.task_id
      JOIN memory_events e ON e.sequence = k.source_sequence AND e.event_id = k.source_event_id
     WHERE t.event_id = ?2 AND t.task_id = ?3 AND t.event_type = 'task.transitioned'
       AND json_extract(t.metadata_json, '$.projectId') = ?1
       AND e.event_type = 'observation.recorded' AND e.sequence < t.sequence
       AND e.session_id = t.session_id AND k.kind = 'outcome'
     ORDER BY e.sequence DESC LIMIT 32
  `,
    )
    .all(job.projectId, job.terminalEventId, job.taskId) as Array<{
    event_id: string
    payload_json: string
    lifecycle: string
  }>
  const seen = new Set<string>()
  const mutationEvidence: MutationEvidence = []
  for (const row of rows) {
    const obs = MemoryObservationSchema.parse(
      JSON.parse(row.payload_json).observation,
    )
    const source = obs.provenance
    if (source?.origin !== 'tool' || source.recordedBy !== 'sdk-memory-v2' ||
        source.metadata.captureKind !== 'mutation' || !Array.isArray(source.metadata.actions)) continue
    const receiptId = source.metadata.mutationReceiptId
    for (const item of [...source.metadata.actions].reverse()) {
      const action = asObj(item)
      if (action.action === 'move' && typeof action.path === 'string') seen.add(action.path)
      const path = action.action === 'move' ? action.destinationPath : action.path
      if (typeof path !== 'string' || seen.has(path)) continue
      // A later delete, retraction or uncertain edit also masks older writes.
      seen.add(path)
      const digest = action.afterHash
      if (
        row.lifecycle !== 'active' ||
        typeof receiptId !== 'string' ||
        !['create', 'update', 'move'].includes(String(action.action)) ||
        (action.action === 'update' && action.beforeHash === digest) ||
        typeof digest !== 'string' ||
        !/^sha256:[a-f0-9]{64}$/.test(digest) ||
        !classifyMemoryArtifactPath(path).allowed ||
        sanitizeUntrustedMemoryText(path, 1024).text !== path ||
        !obs.evidence.some(
          (item) =>
            item.selector.kind === 'file' &&
            item.selector.path === path &&
            item.contentDigest === digest,
        )
      )
        continue
      mutationEvidence.push({ path, digest, eventId: row.event_id, receiptId })
      if (mutationEvidence.length === MAX_EPISODE_PATHS) break
    }
    if (mutationEvidence.length === MAX_EPISODE_PATHS) break
  }
  return {
    ...job,
    mutationEvidence,
    candidate: deriveDeterministicCandidateFromEpisode({
      changedPaths: mutationEvidence.map((item) => item.path),
      hostAttestedReceiptIds: mutationEvidence.map((item) => item.receiptId),
    }),
  }
}

function projectEpisode(
  database: Database,
  job: ExtractionOutboxJob,
  now: string,
): string[] {
  const terminal = job.extractorVersion === TERMINAL_EXTRACTOR
  const evidence = terminal ? (job.mutationEvidence ?? []) : []
  if (terminal && !evidence.length) return []
  const supported = evidence.length > 0
  const cand = job.candidate
  const paths = evidence.map((item) => item.path)
  const episodicRecordId = `episode:${job.jobId}`
  const createdAt = terminal ? job.createdAt : now
  const expiresAt = new Date(
    Date.parse(createdAt) + 30 * 24 * 3600 * 1000,
  ).toISOString()
  // A mutation receipt establishes the paths and resulting bytes only. Never
  // promote a legacy candidate's rationale, claimed resolution or test result.
  writeSixLayerRow(
    database,
    SixLayerMemoryRecordSchema.parse({
      schemaVersion: 1,
      recordId: episodicRecordId,
      layer: 'episodic',
      canonicalLayer: 'episodic',
      owner: supported ? 'host-receipt' : 'model-proposal',
      projectId: job.projectId,
      subject: job.taskId,
      predicate: 'task-outcome-episode',
      scopePaths: supported ? paths : cand.changedPaths,
      dependencyFingerprints: evidence.map((item) => item.digest),
      evidenceIds: evidence.map((item) => item.eventId),
      summary: supported
        ? sanitizeUntrustedMemoryText(
            `Recorded file changes: ${paths.join(', ')}`,
            4096,
          ).text
        : cand.resolvingChange || `Unverified proposal for ${job.taskId}`,
      detail: supported
        ? 'Native file mutation confirmed. Task acceptance and validation are unknown.'
        : sanitizeUntrustedMemoryText(JSON.stringify(cand), 32768).text,
      lifecycle: supported ? 'supported' : 'candidate',
      verificationState: supported ? 'verified' : 'unverified',
      visibilityRevision: nextSixLayerVisibilityRevision(database),
      expiresAt,
      createdAt,
    }),
    0,
    now,
  )
  return [episodicRecordId]
}

export function processExtractionOutboxInDb(
  database: Database,
  request: {
    projectId: string
    maxJobs?: number
    nowIso?: string
  },
): {
  processed: number
  completed: number
  quarantined: number
  failed: number
} {
  const maxJobs = Math.max(1, Math.min(request.maxJobs ?? 16, 64))
  const now = request.nowIso ?? new Date().toISOString()
  return database
    .transaction(() => {
      const rows = database
        .query(
          `SELECT job_json FROM memory_extraction_outbox
            WHERE project_id = ?1 AND status IN ('pending', 'failed')
            ORDER BY created_at ASC, job_id ASC
            LIMIT ?2`,
        )
        .all(request.projectId, maxJobs) as Array<{ job_json: string }>
      let processed = 0
      let completed = 0
      let quarantined = 0
      let failed = 0

      for (const row of rows) {
        processed += 1
        const job = ExtractionOutboxJobSchema.parse(JSON.parse(row.job_json))
        const attempts = job.attempts + 1
        // A failed completion must also roll back this job's projection and
        // visibility revision, while retaining the other jobs in the batch.
        database.exec('SAVEPOINT extract_episode')
        try {
          if (job.extractorVersion.startsWith('unsupported:')) {
            throw new Error(
              `Unsupported extractor version: ${job.extractorVersion}`,
            )
          }
          const extracted = job.extractorVersion === TERMINAL_EXTRACTOR
            ? extractTerminalJob(database, job)
            : job
          const derivedRecordIds = projectEpisode(database, extracted, now)
          const updatedJob = ExtractionOutboxJobSchema.parse({
            ...extracted,
            status: 'completed',
            attempts,
            derivedRecordIds,
            updatedAt: now,
          })
          database
            .query(
              `UPDATE memory_extraction_outbox
                  SET status = ?1, attempts = ?2, job_json = ?3, updated_at = ?4
                WHERE job_id = ?5`,
            )
            .run(
              updatedJob.status,
              updatedJob.attempts,
              JSON.stringify(updatedJob),
              updatedJob.updatedAt,
              updatedJob.jobId,
            )
          database.exec('RELEASE extract_episode')
          completed += 1
        } catch (err) {
          database.exec('ROLLBACK TO extract_episode; RELEASE extract_episode')
          const isPoison = attempts >= job.maxAttempts
          const status = isPoison ? 'quarantined' : 'failed'
          if (isPoison) quarantined += 1
          else failed += 1
          const updatedJob = ExtractionOutboxJobSchema.parse({
            ...job,
            status,
            attempts,
            lastError: String(err).slice(0, 1024),
            updatedAt: now,
          })
          database
            .query(
              `UPDATE memory_extraction_outbox
                  SET status = ?1, attempts = ?2, job_json = ?3, updated_at = ?4
                WHERE job_id = ?5`,
            )
            .run(
              updatedJob.status,
              updatedJob.attempts,
              JSON.stringify(updatedJob),
              updatedJob.updatedAt,
              updatedJob.jobId,
            )
        }
      }
      return { processed, completed, quarantined, failed }
    })
    .immediate()
}

export function listExtractionOutboxInDb(
  database: Database,
  request: {
    projectId: string
    status?: ExtractionOutboxJob['status']
    limit?: number
  },
): ExtractionOutboxJob[] {
  const limit = Math.max(1, Math.min(request.limit ?? 50, 200))
  const rows = request.status
    ? (database
        .query(
          `SELECT job_json FROM memory_extraction_outbox
            WHERE project_id = ?1 AND status = ?2
            ORDER BY created_at DESC, job_id ASC
            LIMIT ?3`,
        )
        .all(request.projectId, request.status, limit) as Array<{
        job_json: string
      }>)
    : (database
        .query(
          `SELECT job_json FROM memory_extraction_outbox
            WHERE project_id = ?1
            ORDER BY created_at DESC, job_id ASC
            LIMIT ?2`,
        )
        .all(request.projectId, limit) as Array<{ job_json: string }>)
  return rows.map((r) =>
    ExtractionOutboxJobSchema.parse(JSON.parse(r.job_json)),
  )
}

/**
 * Private user-global preference store isolated from project SQLite files so
 * cross-project preferences never export project evidence or repository paths.
 */
export class UserGlobalPreferenceStore {
  constructor(private readonly filePath: string) {}

  private snapshot(): {
    revision: number
    records: MemoryPreferenceRecord[]
    token: string
  } {
    let text: string
    try {
      if (!lstatSync(this.filePath).isFile())
        throw new Error('Global preferences require a regular private file.')
      text = readFileSync(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (existsSync(`${this.filePath}.lock`))
        throw new Error('Global preference creation is in progress.')
      return { revision: 0, records: [], token: 'absent' }
    }
    const raw: unknown = JSON.parse(text)
    // Read legacy arrays, but never interpret malformed state as empty recall.
    const envelope = asObj(raw)
    const records = Array.isArray(raw) ? raw : envelope.records
    const revision = Array.isArray(raw) ? 0 : envelope.revision
    if (
      !Array.isArray(records) ||
      !Number.isSafeInteger(revision) ||
      Number(revision) < 0 ||
      (!Array.isArray(raw) && envelope.schemaVersion !== 1)
    ) {
      throw new Error('Invalid global preference store.')
    }
    const parsed = records.map((item) =>
      MemoryPreferenceRecordSchema.parse(item),
    )
    if (
      parsed.some((item) => item.scope !== 'user-global') ||
      new Set(parsed.map((item) => item.key)).size !== parsed.length ||
      new Set(parsed.map((item) => item.preferenceId)).size !== parsed.length
    ) {
      throw new Error('Invalid global preference scope or identity.')
    }
    return {
      revision: Number(revision),
      records: parsed,
      token: createHash('sha256').update(text).digest('hex'),
    }
  }

  visibilityToken(): string {
    return this.snapshot().token
  }

  list(includeRevoked = false): MemoryPreferenceRecord[] {
    return this.snapshot().records.filter(
      (pref) => includeRevoked || !pref.revokedAt,
    )
  }

  upsert(preference: MemoryPreferenceRecord): MemoryPreferenceRecord {
    const validated = MemoryPreferenceRecordSchema.parse(preference)
    if (validated.scope !== 'user-global') {
      throw new Error(
        'UserGlobalPreferenceStore accepts only scope="user-global" preferences.',
      )
    }
    const sanitized = MemoryPreferenceRecordSchema.parse({
      ...validated,
      value: sanitizeUntrustedMemoryText(validated.value, 4096).text,
    })
    return this.mutate((all) => {
      const next = all.filter(
        (p) =>
          p.preferenceId !== sanitized.preferenceId && p.key !== sanitized.key,
      )
      next.push(sanitized)
      return { records: next, result: sanitized }
    })
  }

  revoke(
    preferenceId: string,
    revokedBy: string,
    revokedAt = new Date().toISOString(),
  ): MemoryPreferenceRecord | null {
    return this.mutate((all) => {
      const idx = all.findIndex((p) => p.preferenceId === preferenceId)
      if (idx < 0) return { records: all, result: null }
      if (all[idx]!.revokedAt) return { records: all, result: all[idx]! }
      const updated = MemoryPreferenceRecordSchema.parse({
        ...all[idx]!,
        revokedAt,
        revokedBy,
        updatedAt: revokedAt,
      })
      all[idx] = updated
      return { records: all, result: updated }
    })
  }

  private mutate<T>(
    change: (all: MemoryPreferenceRecord[]) => {
      records: MemoryPreferenceRecord[]
      result: T
    },
  ): T {
    const parent = dirname(this.filePath)
    mkdirSync(parent, { recursive: true, mode: 0o700 })
    const lock = `${this.filePath}.lock`
    // Serialize the read/modify/rename across projects and processes. A stale
    // lock is uncertainty, never permission to overwrite another writer.
    const deadline = Date.now() + 2000
    let descriptor: number
    while (true) {
      try {
        descriptor = openSync(lock, 'wx', 0o600)
        break
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== 'EEXIST' ||
          Date.now() >= deadline
        )
          throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
      }
    }
    try {
      // The lock was created by us; an absent initial snapshot is safe here.
      const snapshot = existsSync(this.filePath)
        ? this.snapshot()
        : { revision: 0, records: [] as MemoryPreferenceRecord[] }
      const before = JSON.stringify(snapshot.records)
      const { records, result } = change(snapshot.records)
      if (JSON.stringify(records) !== before || !existsSync(this.filePath)) {
        const revision = snapshot.revision + 1
        if (!Number.isSafeInteger(revision))
          throw new Error('Global preference revision exhausted.')
        this.writeAtomically({ schemaVersion: 1, revision, records })
      }
      return result
    } finally {
      closeSync(descriptor)
      unlinkSync(lock)
    }
  }

  private writeAtomically(snapshot: {
    schemaVersion: 1
    revision: number
    records: MemoryPreferenceRecord[]
  }): void {
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`
    const descriptor = openSync(tmp, 'wx', 0o600)
    try {
      writeFileSync(descriptor, `${JSON.stringify(snapshot, null, 2)}\n`)
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    try {
      renameSync(tmp, this.filePath)
      if (process.platform !== 'win32') {
        const directory = openSync(dirname(this.filePath), 'r')
        try {
          fsyncSync(directory)
        } finally {
          closeSync(directory)
        }
      }
    } finally {
      if (existsSync(tmp)) unlinkSync(tmp)
    }
  }
}

/** Compose private global changes into each project's existing dispatch basis.
 * Only an opaque snapshot digest enters project SQLite, never preference text. */
export function synchronizeGlobalPreferenceVisibility(
  database: Database,
  store?: UserGlobalPreferenceStore,
): void {
  if (!store) return
  const token = store.visibilityToken()
  database
    .transaction(() => {
      const key = 'user_global_preference_visibility_basis'
      const prior = database
        .query('SELECT value FROM memory_projection_metadata WHERE key = ?1')
        .get(key) as { value: string } | null
      if (prior?.value === token || (!prior && token === 'absent')) return
      nextSixLayerVisibilityRevision(database)
      database
        .query(
          `INSERT INTO memory_projection_metadata(key, value) VALUES (?1, ?2)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(key, token)
    })
    .immediate()
}

export function upsertPreferenceInDb(
  database: Database,
  preference: MemoryPreferenceRecord,
  globalStore?: UserGlobalPreferenceStore,
): MemoryPreferenceRecord {
  const parsed = MemoryPreferenceRecordSchema.parse({
    ...preference,
    value: sanitizeUntrustedMemoryText(preference.value, 4096).text,
  })
  if (parsed.scope === 'user-global') {
    if (globalStore) return globalStore.upsert(parsed)
  }
  return database
    .transaction(() => {
      database
        .query(
          `INSERT INTO memory_preferences (
             preference_id, scope, project_id, pref_key, revoked_at, pref_json, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT(scope, COALESCE(project_id, ''), pref_key) DO UPDATE SET
             preference_id = excluded.preference_id,
             revoked_at = excluded.revoked_at,
             pref_json = excluded.pref_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          parsed.preferenceId,
          parsed.scope,
          parsed.projectId ?? null,
          parsed.key,
          parsed.revokedAt ?? null,
          JSON.stringify(parsed),
          parsed.updatedAt,
        )
      if (parsed.scope === 'project' && parsed.projectId) {
        writeSixLayerRow(
          database,
          SixLayerMemoryRecordSchema.parse({
            schemaVersion: 1,
            recordId: `pref:${parsed.preferenceId}`,
            layer: 'user',
            canonicalLayer: 'user',
            owner: 'user',
            projectId: parsed.projectId,
            subject: parsed.key,
            predicate: 'preference',
            scopePaths: parsed.repoPaths,
            dependencyFingerprints: [],
            evidenceIds: parsed.sourceEvidenceIds,
            applicableRoles: [],
            applicablePhases: [],
            summary: `${parsed.key}: ${parsed.value}`,
            detail: parsed.value,
            lifecycle: parsed.revokedAt ? 'forgotten' : 'supported',
            verificationState: parsed.revokedAt ? 'forgotten' : 'verified',
            pinned: true,
            privacyClass: 'project-bound',
            visibilityRevision: nextSixLayerVisibilityRevision(database),
            conflictIds: [],
            createdAt: parsed.createdAt,
          }),
          0,
          parsed.updatedAt,
        )
      }
      if (parsed.scope === 'user-global')
        nextSixLayerVisibilityRevision(database)
      return parsed
    })
    .immediate()
}

export function revokePreferenceInDb(
  database: Database,
  request: {
    preferenceId: string
    scope?: 'project' | 'user-global'
    projectId?: string
    revokedBy: string
    revokedAt?: string
  },
  globalStore?: UserGlobalPreferenceStore,
): MemoryPreferenceRecord | null {
  const revokedAt = request.revokedAt ?? new Date().toISOString()
  if (request.scope === 'user-global' && globalStore) {
    return globalStore.revoke(
      request.preferenceId,
      request.revokedBy,
      revokedAt,
    )
  }
  return database
    .transaction(() => {
      const row = database
        .query(
          'SELECT pref_json FROM memory_preferences WHERE preference_id = ?1',
        )
        .get(request.preferenceId) as { pref_json: string } | null
      if (!row) {
        if (globalStore) {
          return globalStore.revoke(
            request.preferenceId,
            request.revokedBy,
            revokedAt,
          )
        }
        return null
      }
      const current = MemoryPreferenceRecordSchema.parse(
        JSON.parse(row.pref_json),
      )
      const updated = MemoryPreferenceRecordSchema.parse({
        ...current,
        revokedAt,
        revokedBy: request.revokedBy,
        updatedAt: revokedAt,
      })
      database
        .query(
          `UPDATE memory_preferences
              SET revoked_at = ?1, pref_json = ?2, updated_at = ?3
            WHERE preference_id = ?4`,
        )
        .run(
          revokedAt,
          JSON.stringify(updated),
          revokedAt,
          updated.preferenceId,
        )
      if (updated.projectId) {
        updateSixLayerLifecycleInDb(database, {
          projectId: updated.projectId,
          recordId: `pref:${updated.preferenceId}`,
          toLifecycle: 'forgotten',
          verificationState: 'forgotten',
          occurredAt: revokedAt,
          sequence: 0,
        })
      } else {
        nextSixLayerVisibilityRevision(database)
      }
      return updated
    })
    .immediate()
}

export function listPreferencesInDb(
  database: Database,
  request: {
    projectId?: string
    includeGlobal?: boolean
    includeRevoked?: boolean
  },
  globalStore?: UserGlobalPreferenceStore,
): MemoryPreferenceRecord[] {
  const rows = request.projectId
    ? (database
        .query(
          `SELECT pref_json FROM memory_preferences
            WHERE (project_id = ?1 OR scope = 'user-global')
            ORDER BY pref_key ASC`,
        )
        .all(request.projectId) as Array<{ pref_json: string }>)
    : (database
        .query('SELECT pref_json FROM memory_preferences ORDER BY pref_key ASC')
        .all() as Array<{ pref_json: string }>)
  const local = rows
    .map((r) => MemoryPreferenceRecordSchema.parse(JSON.parse(r.pref_json)))
    .filter((p) =>
      request.includeGlobal === false ? p.scope === 'project' : true,
    )
    .filter((p) => (request.includeRevoked ? true : !p.revokedAt))
  const global =
    request.includeGlobal !== false && globalStore
      ? globalStore.list(request.includeRevoked === true)
      : []
  const byId = new Map<string, MemoryPreferenceRecord>()
  for (const item of [...local, ...global]) byId.set(item.preferenceId, item)
  return [...byId.values()].sort((a, b) => a.key.localeCompare(b.key))
}

export function recordStrategyOutcomeInDb(
  database: Database,
  request: {
    projectId: string
    strategyId: string
    strategyVersion: string
    taskClass: string
    matchedTasks: number
    distinctRepos: number
    verifiedSuccesses: number
    verifiedFailures: number
    additionalRegressions?: number
    repeatedErrors?: number
    ciLower95: number
    driftDetected?: boolean
    revoked?: boolean
    updatedAt?: string
  },
): StrategyPolicyCell {
  const cellKey = `${request.projectId}:${request.strategyId}:${request.strategyVersion}:${request.taskClass}`
  return database
    .transaction(() => {
      const priorRow = database
        .query(
          'SELECT cell_json FROM memory_strategy_outcomes WHERE cell_key = ?1',
        )
        .get(cellKey) as { cell_json: string } | null
      const prior = priorRow
        ? StrategyPolicyCellSchema.parse(JSON.parse(priorRow.cell_json))
        : null
      const evaluated = evaluateStrategyPolicyCell({
        ...request,
        previousRankAdjustment: prior?.rankAdjustment ?? 0,
      })
      database
        .query(
          `INSERT INTO memory_strategy_outcomes (
             cell_key, project_id, strategy_id, strategy_version, task_class,
             cell_json, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT(cell_key) DO UPDATE SET
             cell_json = excluded.cell_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          cellKey,
          request.projectId,
          evaluated.strategyId,
          evaluated.strategyVersion,
          evaluated.taskClass,
          JSON.stringify(evaluated),
          evaluated.updatedAt,
        )
      writeSixLayerRow(
        database,
        SixLayerMemoryRecordSchema.parse({
          schemaVersion: 1,
          recordId: `strategy:${cellKey}`,
          layer: 'metacognitive',
          canonicalLayer: 'metacognitive',
          owner: 'host-receipt',
          projectId: request.projectId,
          subject: evaluated.strategyId,
          predicate: evaluated.taskClass,
          scopePaths: [],
          dependencyFingerprints: [],
          evidenceIds: [],
          applicableRoles: [],
          applicablePhases: [],
          summary: `Strategy ${evaluated.strategyId}@${evaluated.strategyVersion} for ${evaluated.taskClass}: rank adj ${evaluated.rankAdjustment}`,
          detail: JSON.stringify(evaluated),
          lifecycle: evaluated.revoked
            ? 'forgotten'
            : evaluated.demoted
              ? 'stale'
              : 'supported',
          verificationState: evaluated.revoked
            ? 'forgotten'
            : evaluated.eligibleForOfflinePromotion
              ? 'verified'
              : 'unverified',
          pinned: false,
          privacyClass: 'project-bound',
          visibilityRevision: nextSixLayerVisibilityRevision(database),
          conflictIds: [],
          createdAt: evaluated.updatedAt,
        }),
        0,
        evaluated.updatedAt,
      )
      return evaluated
    })
    .immediate()
}

export function listStrategyPoliciesInDb(
  database: Database,
  projectId: string,
): StrategyPolicyCell[] {
  const rows = database
    .query(
      `SELECT cell_json FROM memory_strategy_outcomes
        WHERE project_id = ?1
        ORDER BY task_class ASC, strategy_id ASC`,
    )
    .all(projectId) as Array<{ cell_json: string }>
  return rows.map((r) =>
    StrategyPolicyCellSchema.parse(JSON.parse(r.cell_json)),
  )
}

export function revertStrategyPolicyInDb(
  database: Database,
  request: {
    projectId: string
    strategyId: string
    strategyVersion: string
    taskClass: string
    mode: 'previous' | 'fixed-default'
    nowIso?: string
  },
): StrategyPolicyCell | null {
  const cellKey = `${request.projectId}:${request.strategyId}:${request.strategyVersion}:${request.taskClass}`
  return database
    .transaction(() => {
      const row = database
        .query(
          'SELECT cell_json FROM memory_strategy_outcomes WHERE cell_key = ?1',
        )
        .get(cellKey) as { cell_json: string } | null
      if (!row) return null
      const current = StrategyPolicyCellSchema.parse(JSON.parse(row.cell_json))
      const reverted = revertStrategyPolicy(
        current,
        request.mode,
        request.nowIso,
      )
      database
        .query(
          `UPDATE memory_strategy_outcomes
              SET cell_json = ?1, updated_at = ?2
            WHERE cell_key = ?3`,
        )
        .run(JSON.stringify(reverted), reverted.updatedAt, cellKey)
      return reverted
    })
    .immediate()
}

export function computeDiskBreakdown(
  database: Database,
  databasePath: string,
): MemoryDiskBreakdown {
  const pageCount =
    (
      database.query('PRAGMA page_count').get() as { page_count: number } | null
    )?.page_count ?? 0
  const pageSize =
    (database.query('PRAGMA page_size').get() as { page_size: number } | null)
      ?.page_size ?? 4096
  const freelistCount =
    (
      database.query('PRAGMA freelist_count').get() as {
        freelist_count: number
      } | null
    )?.freelist_count ?? 0
  const freePageBytes = freelistCount * pageSize
  const logicalLiveBytes = Math.max(0, pageCount * pageSize - freePageBytes)

  let allocatedFileBytes = pageCount * pageSize
  let walBytes = 0
  let backupBytes = 0
  if (databasePath !== ':memory:') {
    try {
      if (existsSync(databasePath)) allocatedFileBytes = statSync(databasePath).size
    } catch {
      /* keep pragma fallback */
    }
    try {
      if (existsSync(`${databasePath}-wal`))
        walBytes = statSync(`${databasePath}-wal`).size
    } catch {
      walBytes = 0
    }
    try {
      const backupDir = join(dirname(databasePath), 'backups')
      if (existsSync(backupDir)) {
        for (const name of readdirSync(backupDir)) {
          const full = join(backupDir, name)
          const st = lstatSync(full)
          if (st.isFile()) backupBytes += st.size
        }
      }
    } catch {
      backupBytes = 0
    }
  }

  let archiveBytes = 0
  try {
    const bodyBytes =
      (
        database
          .query(
            'SELECT COALESCE(SUM(LENGTH(CAST(body AS BLOB))), 0) AS bytes FROM context_archive_bodies',
          )
          .get() as { bytes: number } | null
      )?.bytes ?? 0
    const origBytes =
      (
        database
          .query(
            'SELECT COALESCE(SUM(utf8_bytes), 0) AS bytes FROM context_archive_original_bodies',
          )
          .get() as { bytes: number } | null
      )?.bytes ?? 0
    archiveBytes = Number(bodyBytes) + Number(origBytes)
  } catch {
    archiveBytes = 0
  }

  let ftsBytes = 0
  try {
    for (const shadow of [
      'memory_knowledge_fts_data',
      'context_archive_fts_data',
    ]) {
      const present = database
        .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1")
        .get(shadow)
      if (present) {
        const b =
          (
            database
              .query(
                `SELECT COALESCE(SUM(LENGTH(block)), 0) AS bytes FROM ${shadow}`,
              )
              .get() as { bytes: number } | null
          )?.bytes ?? 0
        ftsBytes += Number(b)
      }
    }
  } catch {
    ftsBytes = 0
  }

  return {
    logicalLiveBytes,
    allocatedFileBytes,
    walBytes,
    freePageBytes,
    ftsBytes,
    archiveBytes,
    backupBytes,
  }
}

export function getSixLayerStatusSummaryInDb(
  database: Database,
  databasePath: string,
  projectId: string,
  schemaVersion: number,
): MemorySixLayerStatusSummary {
  const activeLayerCounts: Record<CanonicalMemoryLayer, number> = {
    working: 0,
    episodic: 0,
    semantic: 0,
    procedural: 0,
    user: 0,
    metacognitive: 0,
  }
  const layerRows = database
    .query(
      `SELECT canonical_layer, lifecycle, verification_state, COUNT(*) AS cnt
         FROM memory_six_layer_projections
        WHERE project_id = ?1
        GROUP BY canonical_layer, lifecycle, verification_state`,
    )
    .all(projectId) as Array<{
    canonical_layer: string
    lifecycle: string
    verification_state: string
    cnt: number
  }>
  let retractedCount = 0
  for (const row of layerRows) {
    if (isRetractedMemoryState(row.verification_state, row.lifecycle)) {
      retractedCount += Number(row.cnt)
    } else if (row.canonical_layer in activeLayerCounts) {
      activeLayerCounts[row.canonical_layer as CanonicalMemoryLayer] += Number(
        row.cnt,
      )
    }
  }

  // Count active procedural playbooks alongside projected procedural records.
  try {
    const playbookCount =
      (
        database
          .query(
            `SELECT COUNT(*) AS cnt FROM memory_playbooks
              WHERE workspace_id = ?1 AND status IN ('active', 'verified')`,
          )
          .get(projectId) as { cnt: number } | null
      )?.cnt ?? 0
    activeLayerCounts.procedural += Number(playbookCount)
  } catch {
    /* ignore if absent */
  }

  const outboxCounts: Record<ExtractionOutboxJob['status'], number> = {
    pending: 0,
    completed: 0,
    failed: 0,
    quarantined: 0,
    cancelled: 0,
  }
  const outboxRows = database
    .query(
      `SELECT status, COUNT(*) AS cnt FROM memory_extraction_outbox
        WHERE project_id = ?1 GROUP BY status`,
    )
    .all(projectId) as Array<{ status: string; cnt: number }>
  for (const row of outboxRows) {
    if (row.status in outboxCounts) {
      outboxCounts[row.status as ExtractionOutboxJob['status']] = Number(
        row.cnt,
      )
    }
  }

  const recallFailures =
    (
      database
        .query(
          `SELECT COUNT(*) AS cnt FROM memory_events
            WHERE json_extract(metadata_json, '$.projectId') = ?1
              AND event_type = 'query.failed'`,
        )
        .get(projectId) as { cnt: number } | null
    )?.cnt ?? 0

  // Older usage events have no emission metadata. A citation or reread alone
  // cannot establish that a complete record reached the request.
  const delivered = database.query(
    `SELECT COUNT(*) AS cnt FROM (
       SELECT e.session_id, e.task_id, json_extract(e.payload_json, '$.turnId'), ids.value
         FROM memory_events e, json_each(e.payload_json, '$.deliveredObservationIds') ids
        WHERE e.event_type = 'observation.reused'
          AND json_extract(e.metadata_json, '$.projectId') = ?1
        GROUP BY 1, 2, 3, 4
     )`,
  ).get(projectId) as { cnt: number }

  // Feedback, verification and extraction are independent observations.
  // No canonical task-oracle event is available to count yet.
  const verifiedOutcomes = 0
  const opportunities = database.query(
    `SELECT COUNT(*) AS cnt FROM playbook_shadow_observations
      WHERE workspace_id = ?1 AND outcome = 'eligible'`,
  ).get(projectId) as { cnt: number }

  const activePreferencesCount =
    (
      database
        .query(
          `SELECT COUNT(*) AS cnt FROM memory_preferences
            WHERE (project_id = ?1 OR scope = 'user-global') AND revoked_at IS NULL`,
        )
        .get(projectId) as { cnt: number } | null
    )?.cnt ?? 0

  const strategyPolicyCount =
    (
      database
        .query(
          'SELECT COUNT(*) AS cnt FROM memory_strategy_outcomes WHERE project_id = ?1',
        )
        .get(projectId) as { cnt: number } | null
    )?.cnt ?? 0

  const cursorRow = database
    .query("SELECT value FROM memory_projection_metadata WHERE key = 'cursor'")
    .get() as { value: string } | null
  const lastProjectionSequence = cursorRow ? Number(cursorRow.value) : 0

  return {
    schemaVersion,
    visibilityRevision: readSixLayerVisibilityRevision(database),
    lastProjectionSequence,
    activeLayerCounts,
    retractedCount,
    recallFailures: Number(recallFailures),
    deliveredRecords: Number(delivered.cnt),
    opportunities: Number(opportunities.cnt),
    verifiedOutcomes: Number(verifiedOutcomes),
    outboxCounts,
    activePreferencesCount: Number(activePreferencesCount),
    strategyPolicyCount: Number(strategyPolicyCount),
    diskBreakdown: computeDiskBreakdown(database, databasePath),
  }
}

/**
 * Creates a consistent SQLite snapshot backup (including committed WAL state)
 * via SQLite's `VACUUM INTO` into a fresh contained file, then verifies
 * integrity and computes SHA-256.
 */
export function createConsistentSQLiteBackup(
  database: Database,
  destinationPath: string,
  schemaVersion: number,
): MemoryBackupReceipt {
  const resolved = resolve(destinationPath)
  const parent = dirname(resolved)
  if (existsSync(parent)) {
    const existingParentStat = lstatSync(parent)
    if (existingParentStat.isSymbolicLink() || !existingParentStat.isDirectory()) {
      throw new Error('Refusing symlinked or non-directory backup parent.')
    }
  }
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const parentStat = lstatSync(parent)
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error('Refusing symlinked or non-directory backup parent.')
  }
  for (const candidate of [
    resolved,
    `${resolved}-wal`,
    `${resolved}-shm`,
    `${resolved}-journal`,
  ]) {
    let found = false
    try {
      lstatSync(candidate)
      found = true
    } catch {
      found = false
    }
    if (found) {
      throw new Error('Backup destination already exists.')
    }
  }
  const escaped = resolved.replaceAll("'", "''")
  database.exec(`VACUUM INTO '${escaped}'`)
  const writtenStat = lstatSync(resolved)
  if (writtenStat.isSymbolicLink() || !writtenStat.isFile() || writtenStat.nlink !== 1) {
    throw new Error('Backup destination failed regular-file verification.')
  }
  chmodSync(resolved, 0o600)

  const checkDb = new Database(resolved, { readonly: true, strict: true })
  let canonicalEventCount = 0
  let lastSequence = 0
  try {
    const qc = checkDb.query('PRAGMA quick_check(1)').get() as {
      quick_check?: string
    } | null
    if (qc?.quick_check !== 'ok') {
      throw new Error('Backup failed SQLite quick_check.')
    }
    const stats = checkDb
      .query(
        'SELECT COUNT(*) AS cnt, COALESCE(MAX(sequence), 0) AS max_seq FROM memory_events',
      )
      .get() as { cnt: number; max_seq: number }
    canonicalEventCount = Number(stats.cnt)
    lastSequence = Number(stats.max_seq)
  } finally {
    checkDb.close()
  }

  const bytesBuf = readFileSync(resolved)
  const checksumSha256 = createHash('sha256').update(bytesBuf).digest('hex')
  return {
    backupPath: resolved,
    schemaVersion,
    canonicalEventCount,
    lastSequence,
    bytes: bytesBuf.byteLength,
    checksumSha256,
    createdAt: new Date().toISOString(),
  }
}

export function verifySQLiteBackupStore(
  backupPath: string,
  maxSupportedSchemaVersion: number,
  validateSchema: (db: Database, version: number) => void,
): MemoryBackupVerification {
  const resolved = resolve(backupPath)
  if (!existsSync(resolved)) {
    return {
      valid: false,
      schemaVersion: null,
      canonicalEventCount: 0,
      lastSequence: 0,
      integrityOk: false,
      issues: ['backup-missing'],
    }
  }
  const st = lstatSync(resolved)
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      valid: false,
      schemaVersion: null,
      canonicalEventCount: 0,
      lastSequence: 0,
      integrityOk: false,
      issues: ['backup-not-regular-file'],
    }
  }
  let db: Database | undefined
  try {
    db = new Database(resolved, { readonly: true, strict: true })
    const version =
      (
        db.query('PRAGMA user_version').get() as {
          user_version: number
        } | null
      )?.user_version ?? null
    const issues: string[] = []
    if (version === null || version < 1 || version > maxSupportedSchemaVersion) {
      issues.push(`unsupported-schema-version:${String(version)}`)
    } else validateSchema(db, version)
    const qc =
      (
        db.query('PRAGMA integrity_check(1)').get() as {
          integrity_check?: string
        } | null
      )?.integrity_check === 'ok'
    if (!qc) issues.push('integrity-check-failed')
    const stats = db
      .query(
        'SELECT COUNT(*) AS cnt, COALESCE(MAX(sequence), 0) AS max_seq FROM memory_events',
      )
      .get() as { cnt: number; max_seq: number }
    return {
      valid: issues.length === 0 && qc,
      schemaVersion: version,
      canonicalEventCount: Number(stats.cnt),
      lastSequence: Number(stats.max_seq),
      integrityOk: qc,
      issues,
    }
  } catch (err) {
    return {
      valid: false,
      schemaVersion: null,
      canonicalEventCount: 0,
      lastSequence: 0,
      integrityOk: false,
      issues: [`unreadable:${String(err).slice(0, 200)}`],
    }
  } finally {
    db?.close()
  }
}
