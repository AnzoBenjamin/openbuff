import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import type { RepositoryIntelligenceSource } from '@codebuff/common/types/contracts/repository-intelligence'
import type { InvestigationTerminalEvent } from '@codebuff/common/types/verification-investigation'
import {
  VERIFICATION_LEARNING_SCHEMA_VERSION,
  type VerificationEpisodeCategory,
  type VerificationLearningEpisode,
  type VerificationOutboxEntry,
  type VerificationPlanningPacket,
  type VerificationRelationEdge,
  type VerificationRelationKind,
  type VerificationRelationScope,
} from '@codebuff/common/types/verification-learning'

import { redactEvidenceText } from './sqlite-evidence-store'

export const VERIFICATION_LEARNING_STORE_VERSION = 1 as const
export const DEFAULT_EPISODE_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const DEFAULT_PACKET_LIMIT = 12

export type IntelligenceLearningBridgeOptions = Readonly<{
  /** Private host directory OUTSIDE indexed project inputs so writes never dirty the source index. */
  storageDir: string
  intelligenceSource?: RepositoryIntelligenceSource
  learningEnabled?: boolean
  defaultTtlMs?: number
  clock?: () => number
}>

export type EnqueueTerminalOutcomeInput = Readonly<{
  worktreeScope: string
  terminalEvent: InvestigationTerminalEvent
  extractorVersion: string
  category: VerificationEpisodeCategory
  strategySummary: string
  inferredExplanationUnverified?: boolean
  failedAlternatives?: readonly string[]
  rootCauseCodes?: readonly string[]
  conditions?: readonly string[]
  dependencyHashes: Readonly<Record<string, string>>
  liveReceiptId?: string
  uncertainty?: number
  pinned?: boolean
  ttlMs?: number
}>

export type PrepareVerificationPlanningInput = Readonly<{
  actor: string
  worktreeScope: string
  generationId?: string
  policyHash?: string
  query: string
  focusPaths: readonly string[]
  category?: VerificationEpisodeCategory
  rootCauseCodes?: readonly string[]
  /** Current live SHA-256 hashes of relevant files/dependencies for staleness & selector checks. */
  observedDependencyHashes?: Readonly<Record<string, string>>
  learningEnabled?: boolean
  maxPacketItems?: number
  deadlineMs?: number
  signal?: AbortSignal
}>

type SqliteStatement = {
  all(...args: unknown[]): unknown[]
  get(...args: unknown[]): unknown
  run(...args: unknown[]): { changes: number }
}

type SqliteDb = {
  run(...args: [string, ...unknown[]]): { changes: number }
  query(sql: string): SqliteStatement
  close(): void
}

const sha256 = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex')

function openSqlite(dbPath: string): SqliteDb {
  // Lazy require so Node consumers without bun:sqlite can still import @openbuff/sdk.
  // @ts-ignore -- Node-only TypeScript consumers lack bun:sqlite declarations.
  const { Database } = require('bun:sqlite') as {
    Database: new (file: string, options?: { create?: boolean }) => SqliteDb
  }
  return new Database(dbPath, { create: true })
}

function migrateLearningSchema(db: SqliteDb) {
  db.run(`
    CREATE TABLE IF NOT EXISTS learning_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS verification_relations (
      edge_id TEXT PRIMARY KEY,
      worktree_scope TEXT NOT NULL,
      relation_scope TEXT NOT NULL CHECK(relation_scope IN ('scratch', 'live')),
      source_kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      target_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      generation_id TEXT NOT NULL,
      dependency_hashes_json TEXT NOT NULL,
      policy_hash TEXT NOT NULL,
      revoked INTEGER NOT NULL CHECK(revoked IN (0, 1)),
      invalidated_reason TEXT,
      recorded_at_ms INTEGER NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_verif_rel_target
      ON verification_relations (worktree_scope, target_id, relation_scope, revoked);

    CREATE TABLE IF NOT EXISTS verification_outbox (
      outbox_key TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      terminal_event_id TEXT NOT NULL,
      extractor_version TEXT NOT NULL,
      worktree_scope TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending', 'delivered', 'failed')),
      delivery_attempts INTEGER NOT NULL,
      last_error TEXT,
      created_at_ms INTEGER NOT NULL,
      delivered_at_ms INTEGER
    ) STRICT;

    CREATE TABLE IF NOT EXISTS verification_episodes (
      episode_id TEXT PRIMARY KEY,
      outbox_key TEXT UNIQUE NOT NULL,
      worktree_scope TEXT NOT NULL,
      task_id TEXT NOT NULL,
      terminal_event_id TEXT NOT NULL,
      extractor_version TEXT NOT NULL,
      category TEXT NOT NULL,
      status TEXT NOT NULL,
      promoted INTEGER NOT NULL CHECK(promoted IN (0, 1)),
      strategy_summary TEXT NOT NULL,
      inferred_unverified INTEGER NOT NULL CHECK(inferred_unverified IN (0, 1)),
      failed_alternatives_json TEXT NOT NULL,
      root_cause_codes_json TEXT NOT NULL,
      conditions_json TEXT NOT NULL,
      dependency_hashes_json TEXT NOT NULL,
      live_receipt_id TEXT,
      review_approved INTEGER,
      uncertainty REAL NOT NULL,
      cost_usd REAL NOT NULL,
      pinned INTEGER NOT NULL CHECK(pinned IN (0, 1)),
      forgotten INTEGER NOT NULL CHECK(forgotten IN (0, 1)),
      revoked INTEGER NOT NULL CHECK(revoked IN (0, 1)),
      superseded_by TEXT,
      contradicts_json TEXT NOT NULL,
      recorded_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_verif_ep_scope_cat
      ON verification_episodes (worktree_scope, category, forgotten, revoked);
  `)

  const existing = db
    .query(`SELECT value FROM learning_meta WHERE key = 'schema_version'`)
    .get() as { value: string } | undefined
  if (!existing) {
    db.run(
      `INSERT INTO learning_meta (key, value) VALUES ('schema_version', ?)`,
      String(VERIFICATION_LEARNING_STORE_VERSION),
    )
  } else if (Number(existing.value) > VERIFICATION_LEARNING_STORE_VERSION) {
    throw new Error(
      `Unsupported learning store schema version ${existing.value} (supported <= ${VERIFICATION_LEARNING_STORE_VERSION}).`,
    )
  }
}

function rowToRelation(row: Record<string, unknown>): VerificationRelationEdge {
  return Object.freeze({
    edgeId: String(row.edge_id),
    worktreeScope: String(row.worktree_scope),
    relationScope: String(row.relation_scope) as VerificationRelationScope,
    sourceKind: String(row.source_kind) as VerificationRelationEdge['sourceKind'],
    sourceId: String(row.source_id),
    targetKind: String(row.target_kind) as VerificationRelationEdge['targetKind'],
    targetId: String(row.target_id),
    relation: String(row.relation) as VerificationRelationKind,
    generationId: String(row.generation_id),
    dependencyHashes: Object.freeze(
      JSON.parse(String(row.dependency_hashes_json)) as Record<string, string>,
    ),
    policyHash: String(row.policy_hash),
    revoked: Number(row.revoked) === 1,
    ...(row.invalidated_reason ? { invalidatedReason: String(row.invalidated_reason) } : {}),
    recordedAtMs: Number(row.recorded_at_ms),
  })
}

function rowToEpisode(row: Record<string, unknown>): VerificationLearningEpisode {
  return Object.freeze({
    schemaVersion: VERIFICATION_LEARNING_SCHEMA_VERSION,
    episodeId: String(row.episode_id),
    worktreeScope: String(row.worktree_scope),
    taskId: String(row.task_id),
    terminalEventId: String(row.terminal_event_id),
    extractorVersion: String(row.extractor_version),
    category: String(row.category) as VerificationEpisodeCategory,
    status: String(row.status) as InvestigationTerminalEvent['status'],
    promoted: Number(row.promoted) === 1,
    strategySummary: String(row.strategy_summary),
    inferredExplanationUnverified: Number(row.inferred_unverified) === 1,
    failedAlternatives: Object.freeze(JSON.parse(String(row.failed_alternatives_json)) as string[]),
    rootCauseCodes: Object.freeze(JSON.parse(String(row.root_cause_codes_json)) as string[]),
    conditions: Object.freeze(JSON.parse(String(row.conditions_json)) as string[]),
    dependencyHashes: Object.freeze(
      JSON.parse(String(row.dependency_hashes_json)) as Record<string, string>,
    ),
    ...(row.live_receipt_id ? { liveReceiptId: String(row.live_receipt_id) } : {}),
    ...(row.review_approved !== null && row.review_approved !== undefined
      ? { reviewApproved: Number(row.review_approved) === 1 }
      : {}),
    uncertainty: Number(row.uncertainty),
    costUsd: Number(row.cost_usd),
    pinned: Number(row.pinned) === 1,
    forgotten: Number(row.forgotten) === 1,
    revoked: Number(row.revoked) === 1,
    ...(row.superseded_by ? { supersededByEpisodeId: String(row.superseded_by) } : {}),
    contradictsEpisodeIds: Object.freeze(JSON.parse(String(row.contradicts_json)) as string[]),
    recordedAtMs: Number(row.recorded_at_ms),
    ...(row.expires_at_ms !== null && row.expires_at_ms !== undefined
      ? { expiresAtMs: Number(row.expires_at_ms) }
      : {}),
  })
}

function dependencyHashesDrifted(
  recorded: Readonly<Record<string, string>>,
  observed?: Readonly<Record<string, string>>,
): string[] {
  if (!observed) return []
  const drifted: string[] = []
  for (const [dep, expectedHash] of Object.entries(recorded)) {
    if (dep in observed && observed[dep] !== expectedHash) {
      drifted.push(dep)
    }
  }
  return drifted
}

/**
 * TV-23 bidirectional bridge between verification, repository intelligence, and scoped learning.
 * Persists host-attested relations and transactional outbox episodes outside indexed inputs
 * so recording progress or learning never dirties the source index or triggers refresh loops.
 */
export function createVerificationIntelligenceBridge(
  options: IntelligenceLearningBridgeOptions,
) {
  const clock = options.clock ?? Date.now
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_EPISODE_TTL_MS
  const learningEnabledDefault = options.learningEnabled ?? true

  fs.mkdirSync(options.storageDir, { recursive: true, mode: 0o700 })
  const dbPath = path.join(fs.realpathSync(options.storageDir), 'verification-learning.sqlite')
  const db = openSqlite(dbPath)

  try {
    db.run('PRAGMA busy_timeout = 5000;')
    db.run('PRAGMA journal_mode = WAL;')
    db.run('PRAGMA synchronous = FULL;')
    migrateLearningSchema(db)
  } catch (error) {
    db.close()
    throw error
  }

  const transact = <T>(fn: () => T): T => {
    db.run('BEGIN IMMEDIATE;')
    try {
      const value = fn()
      db.run('COMMIT;')
      return value
    } catch (error) {
      try {
        db.run('ROLLBACK;')
      } catch {
        /* preserve original error */
      }
      throw error
    }
  }

  /** Publish a host-attested relation edge, keeping scratch facts strictly separate from live facts. */
  const publishRelation = (input: {
    worktreeScope: string
    relationScope: VerificationRelationScope
    sourceKind: VerificationRelationEdge['sourceKind']
    sourceId: string
    targetKind: VerificationRelationEdge['targetKind']
    targetId: string
    relation: VerificationRelationKind
    generationId: string
    dependencyHashes: Readonly<Record<string, string>>
    policyHash: string
  }): VerificationRelationEdge => {
    const nowMs = clock()
    const edgeId = `vrel-${sha256(
      JSON.stringify([
        input.worktreeScope,
        input.relationScope,
        input.sourceKind,
        input.sourceId,
        input.targetKind,
        input.targetId,
        input.relation,
        input.generationId, input.policyHash, Object.entries(input.dependencyHashes).sort(),
      ]),
    ).slice(0, 32)}`

    transact(() => {
      db.run(
        `INSERT OR REPLACE INTO verification_relations (
          edge_id, worktree_scope, relation_scope, source_kind, source_id,
          target_kind, target_id, relation, generation_id, dependency_hashes_json,
          policy_hash, revoked, invalidated_reason, recorded_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)`,
        edgeId,
        input.worktreeScope,
        input.relationScope,
        input.sourceKind,
        input.sourceId,
        input.targetKind,
        input.targetId,
        input.relation,
        input.generationId,
        JSON.stringify(input.dependencyHashes),
        input.policyHash,
        nowMs,
      )
    })

    return Object.freeze({
      edgeId,
      worktreeScope: input.worktreeScope,
      relationScope: input.relationScope,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      targetKind: input.targetKind,
      targetId: input.targetId,
      relation: input.relation,
      generationId: input.generationId,
      dependencyHashes: Object.freeze({ ...input.dependencyHashes }),
      policyHash: input.policyHash,
      revoked: false,
      recordedAtMs: nowMs,
    })
  }

  /** Reverse query from a failed consumer/target to the live producing source/contract edges. */
  const findProducersForTarget = (input: {
    worktreeScope: string
    targetId: string
    relationScope?: VerificationRelationScope
    generationId?: string
    policyHash?: string
    observedDependencyHashes?: Readonly<Record<string, string>>
  }): readonly VerificationRelationEdge[] => {
    const scope = input.relationScope ?? 'live'
    const rows = db
      .query(
        `SELECT * FROM verification_relations
         WHERE worktree_scope = ? AND target_id = ? AND relation_scope = ? AND revoked = 0
         ORDER BY recorded_at_ms DESC, edge_id ASC`,
      )
      .all(input.worktreeScope, input.targetId, scope) as Record<string, unknown>[]

    const active: VerificationRelationEdge[] = []
    for (const row of rows) {
      const edge = rowToRelation(row)
      if (input.generationId !== undefined && edge.generationId !== input.generationId) continue
      if (input.policyHash !== undefined && edge.policyHash !== input.policyHash) continue
      if (input.observedDependencyHashes && Object.keys(edge.dependencyHashes).some(key =>
        !Object.hasOwn(input.observedDependencyHashes!, key))) continue
      // Recheck lagging cursors on read against observed dependency hashes.
      const drifted = dependencyHashesDrifted(edge.dependencyHashes, input.observedDependencyHashes)
      if (drifted.length === 0) {
        active.push(edge)
      }
    }
    return Object.freeze(active)
  }

  /**
   * Selectively invalidate only edges and episodes whose recorded dependency hashes
   * disagree with `changedDependencies`. Unrelated lessons and edges stay intact.
   */
  const invalidateByDependencyChanges = (input: {
    worktreeScope: string
    changedDependencies: Readonly<Record<string, string>>
    reason?: string
  }): Readonly<{ invalidatedRelations: number; invalidatedEpisodes: number }> => {
    const reason = input.reason ?? 'dependency-hash-changed'
    let invalidatedRelations = 0
    let invalidatedEpisodes = 0

    const relRows = db
      .query(`SELECT edge_id, dependency_hashes_json FROM verification_relations WHERE worktree_scope = ? AND revoked = 0`)
      .all(input.worktreeScope) as { edge_id: string; dependency_hashes_json: string }[]

    const epRows = db
      .query(`SELECT episode_id, dependency_hashes_json FROM verification_episodes WHERE worktree_scope = ? AND revoked = 0 AND forgotten = 0`)
      .all(input.worktreeScope) as { episode_id: string; dependency_hashes_json: string }[]

    transact(() => {
      for (const r of relRows) {
        const deps = JSON.parse(r.dependency_hashes_json) as Record<string, string>
        if (dependencyHashesDrifted(deps, input.changedDependencies).length > 0) {
          db.run(
            `UPDATE verification_relations SET revoked = 1, invalidated_reason = ? WHERE edge_id = ?`,
            reason,
            r.edge_id,
          )
          invalidatedRelations++
        }
      }

      for (const e of epRows) {
        const deps = JSON.parse(e.dependency_hashes_json) as Record<string, string>
        if (dependencyHashesDrifted(deps, input.changedDependencies).length > 0) {
          db.run(
            `UPDATE verification_episodes SET revoked = 1, promoted = 0 WHERE episode_id = ?`,
            e.episode_id,
          )
          invalidatedEpisodes++
        }
      }
    })

    return Object.freeze({ invalidatedRelations, invalidatedEpisodes })
  }

  /** Revoke all episodes bound to a revoked live receipt ID. */
  const revokeReceipt = (input: {
    worktreeScope: string
    liveReceiptId: string
  }): number => {
    return transact(() => {
      const res = db.run(
        `UPDATE verification_episodes SET revoked = 1, promoted = 0
         WHERE worktree_scope = ? AND live_receipt_id = ?`,
        input.worktreeScope,
        input.liveReceiptId,
      )
      return res.changes
    })
  }

  /**
   * Enqueue a redacted episode into the durable transactional outbox keyed by
   * (taskId, terminalEventId, extractorVersion). Retries are idempotent.
   */
  const enqueueTerminalOutcome = (
    input: EnqueueTerminalOutcomeInput,
  ): Readonly<{ enqueued: boolean; outboxKey: string; duplicate: boolean }> => {
    const outboxKey = `obx-${sha256(
      JSON.stringify([
        input.worktreeScope,
        input.terminalEvent.taskId,
        input.terminalEvent.eventId,
        input.extractorVersion,
      ]),
    ).slice(0, 32)}`

    const existing = db
      .query(`SELECT outbox_key FROM verification_outbox WHERE outbox_key = ?`)
      .get(outboxKey) as { outbox_key: string } | undefined

    if (existing) {
      return Object.freeze({ enqueued: false, outboxKey, duplicate: true })
    }

    const nowMs = clock()
    const payload = {
      worktreeScope: input.worktreeScope,
      taskId: input.terminalEvent.taskId,
      terminalEventId: input.terminalEvent.eventId,
      extractorVersion: input.extractorVersion,
      category: input.category,
      status: input.terminalEvent.status,
      liveValidationPassed: input.terminalEvent.liveValidationPassed,
      independentReviewApproved: input.terminalEvent.independentReviewApproved,
      costUsd: input.terminalEvent.budgetUsage.costUsd,
      strategySummary: redactEvidenceText(input.strategySummary),
      inferredExplanationUnverified: Boolean(input.inferredExplanationUnverified),
      failedAlternatives: (input.failedAlternatives ?? []).map((s) => redactEvidenceText(s)),
      rootCauseCodes: [...(input.rootCauseCodes ?? [])],
      conditions: (input.conditions ?? []).map((s) => redactEvidenceText(s)),
      dependencyHashes: { ...input.dependencyHashes },
      liveReceiptId: input.liveReceiptId,
      uncertainty: input.uncertainty ?? 0.25,
      pinned: Boolean(input.pinned),
      ttlMs: input.ttlMs ?? defaultTtlMs,
    }

    transact(() => {
      db.run(
        `INSERT INTO verification_outbox (
          outbox_key, task_id, terminal_event_id, extractor_version,
          worktree_scope, payload_json, status, delivery_attempts,
          last_error, created_at_ms, delivered_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, NULL, ?, NULL)`,
        outboxKey,
        input.terminalEvent.taskId,
        input.terminalEvent.eventId,
        input.extractorVersion,
        input.worktreeScope,
        JSON.stringify(payload),
        nowMs,
      )
    })

    return Object.freeze({ enqueued: true, outboxKey, duplicate: false })
  }

  /**
   * Deliver pending/failed outbox items into scoped learning episodes.
   * Single-delivery guaranteed via UNIQUE(outbox_key); extraction failures stay isolated
   * and never roll back the completed task.
   */
  const deliverOutbox = (input?: {
    worktreeScope?: string
    /** Optional hook for testing interrupted extraction/delivery without rolling back task state. */
    onBeforeDeliver?: (outboxKey: string) => void
  }): Readonly<{ delivered: number; failed: number; skippedDuplicates: number }> => {
    const rows = (
      input?.worktreeScope
        ? db
            .query(
              `SELECT * FROM verification_outbox
               WHERE worktree_scope = ? AND status IN ('pending', 'failed')
               ORDER BY created_at_ms ASC`,
            )
            .all(input.worktreeScope)
        : db
            .query(
              `SELECT * FROM verification_outbox
               WHERE status IN ('pending', 'failed')
               ORDER BY created_at_ms ASC`,
            )
            .all()
    ) as Record<string, unknown>[]

    let delivered = 0
    let failed = 0
    let skippedDuplicates = 0

    for (const row of rows) {
      const outboxKey = String(row.outbox_key)
      try {
        input?.onBeforeDeliver?.(outboxKey)
        const existingEp = db
          .query(`SELECT episode_id FROM verification_episodes WHERE outbox_key = ?`)
          .get(outboxKey) as { episode_id: string } | undefined

        const nowMs = clock()
        if (existingEp) {
          transact(() => {
            db.run(
              `UPDATE verification_outbox SET status = 'delivered', delivered_at_ms = ? WHERE outbox_key = ?`,
              nowMs,
              outboxKey,
            )
          })
          skippedDuplicates++
          continue
        }

        const p = JSON.parse(String(row.payload_json)) as {
          worktreeScope: string
          taskId: string
          terminalEventId: string
          extractorVersion: string
          category: VerificationEpisodeCategory
          status: InvestigationTerminalEvent['status']
          liveValidationPassed?: boolean
          independentReviewApproved?: boolean
          costUsd: number
          strategySummary: string
          inferredExplanationUnverified: boolean
          failedAlternatives: string[]
          rootCauseCodes: string[]
          conditions: string[]
          dependencyHashes: Record<string, string>
          liveReceiptId?: string
          uncertainty: number
          pinned: boolean
          ttlMs: number
        }

        // Only promote strategies backed by a succeeded terminal outcome + live validation + independent review.
        const promoted =
          p.status === 'succeeded' &&
          p.liveValidationPassed === true &&
          p.independentReviewApproved === true && !!p.liveReceiptId?.trim() &&
          !p.inferredExplanationUnverified

        // Detect contradictions against active episodes in the same scope & category.
        const peerRows = db
          .query(
            `SELECT episode_id, strategy_summary, root_cause_codes_json
             FROM verification_episodes
             WHERE worktree_scope = ? AND category = ? AND promoted = 1 AND forgotten = 0 AND revoked = 0 AND superseded_by IS NULL`,
          )
          .all(p.worktreeScope, p.category) as {
          episode_id: string
          strategy_summary: string
          root_cause_codes_json: string
        }[]

        const contradicts: string[] = []
        const myCodes = new Set(p.rootCauseCodes)
        for (const peer of peerRows) {
          const peerCodes = JSON.parse(peer.root_cause_codes_json) as string[]
          const overlaps =
            myCodes.size === 0 ||
            peerCodes.length === 0 ||
            peerCodes.some((c) => myCodes.has(c))
          if (overlaps && peer.strategy_summary !== p.strategySummary) {
            contradicts.push(peer.episode_id)
          }
        }

        const episodeId = `ep-${randomUUID()}`
        const expiresAtMs = p.pinned ? null : nowMs + p.ttlMs

        transact(() => {
          db.run(
            `INSERT INTO verification_episodes (
              episode_id, outbox_key, worktree_scope, task_id, terminal_event_id,
              extractor_version, category, status, promoted, strategy_summary,
              inferred_unverified, failed_alternatives_json, root_cause_codes_json,
              conditions_json, dependency_hashes_json, live_receipt_id,
              review_approved, uncertainty, cost_usd, pinned, forgotten, revoked,
              superseded_by, contradicts_json, recorded_at_ms, expires_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?, ?)`,
            episodeId,
            outboxKey,
            p.worktreeScope,
            p.taskId,
            p.terminalEventId,
            p.extractorVersion,
            p.category,
            p.status,
            promoted ? 1 : 0,
            p.strategySummary,
            p.inferredExplanationUnverified ? 1 : 0,
            JSON.stringify(p.failedAlternatives),
            JSON.stringify(p.rootCauseCodes),
            JSON.stringify(p.conditions),
            JSON.stringify(p.dependencyHashes),
            p.liveReceiptId ?? null,
            p.independentReviewApproved === undefined ? null : p.independentReviewApproved ? 1 : 0,
            p.uncertainty,
            p.costUsd,
            p.pinned ? 1 : 0,
            JSON.stringify(contradicts),
            nowMs,
            expiresAtMs,
          )

          db.run(
            `UPDATE verification_outbox
             SET status = 'delivered', delivery_attempts = delivery_attempts + 1,
                 last_error = NULL, delivered_at_ms = ?
             WHERE outbox_key = ?`,
            nowMs,
            outboxKey,
          )
        })
        delivered++
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Outbox delivery failed.'
        transact(() => {
          db.run(
            `UPDATE verification_outbox
             SET status = 'failed', delivery_attempts = delivery_attempts + 1, last_error = ?
             WHERE outbox_key = ?`,
            message,
            outboxKey,
          )
        })
        failed++
      }
    }

    return Object.freeze({ delivered, failed, skippedDuplicates })
  }

  /** Forget an episode so it is excluded from active recall while retaining audit trail. */
  const forgetEpisode = (input: {
    worktreeScope: string
    episodeId: string
  }): boolean => {
    return transact(() => {
      const res = db.run(
        `UPDATE verification_episodes SET forgotten = 1, promoted = 0
         WHERE worktree_scope = ? AND episode_id = ?`,
        input.worktreeScope,
        input.episodeId,
      )
      return res.changes > 0
    })
  }

  /** Supersede an episode with a corrected strategy summary. */
  const correctEpisode = (input: {
    worktreeScope: string
    episodeId: string
    correctedStrategy: string
  }): { ok: true; newEpisodeId: string } | { ok: false; reason: string } => {
    const row = db
      .query(`SELECT * FROM verification_episodes WHERE worktree_scope = ? AND episode_id = ?`)
      .get(input.worktreeScope, input.episodeId) as Record<string, unknown> | undefined
    if (!row) return { ok: false, reason: `Episode "${input.episodeId}" not found in scope.` }

    const newEpisodeId = `ep-${randomUUID()}`
    const nowMs = clock()
    const cleanStrategy = redactEvidenceText(input.correctedStrategy)

    transact(() => {
      db.run(
        `INSERT INTO verification_episodes (
          episode_id, outbox_key, worktree_scope, task_id, terminal_event_id,
          extractor_version, category, status, promoted, strategy_summary,
          inferred_unverified, failed_alternatives_json, root_cause_codes_json,
          conditions_json, dependency_hashes_json, live_receipt_id,
          review_approved, uncertainty, cost_usd, pinned, forgotten, revoked,
          superseded_by, contradicts_json, recorded_at_ms, expires_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, '[]', ?, ?)`,
        newEpisodeId,
        `corr-${newEpisodeId}`,
        row.worktree_scope,
        row.task_id,
        row.terminal_event_id,
        row.extractor_version,
        row.category,
        row.status,
        row.promoted,
        cleanStrategy,
        0,
        row.failed_alternatives_json,
        row.root_cause_codes_json,
        row.conditions_json,
        row.dependency_hashes_json,
        row.live_receipt_id,
        row.review_approved,
        row.uncertainty,
        row.cost_usd,
        row.pinned,
        nowMs,
        row.expires_at_ms,
      )
      db.run(
        `UPDATE verification_episodes SET superseded_by = ?, promoted = 0 WHERE episode_id = ?`,
        newEpisodeId,
        input.episodeId,
      )
    })

    return { ok: true, newEpisodeId }
  }

  const listEpisodes = (input: {
    worktreeScope: string
    includeHistorical?: boolean
  }): readonly VerificationLearningEpisode[] => {
    const rows = (
      input.includeHistorical
        ? db
            .query(
              `SELECT * FROM verification_episodes WHERE worktree_scope = ? ORDER BY recorded_at_ms DESC`,
            )
            .all(input.worktreeScope)
        : db
            .query(
              `SELECT * FROM verification_episodes
               WHERE worktree_scope = ? AND forgotten = 0 AND revoked = 0 AND superseded_by IS NULL
               ORDER BY recorded_at_ms DESC`,
            )
            .all(input.worktreeScope)
    ) as Record<string, unknown>[]
    return Object.freeze(rows.map(rowToEpisode))
  }

  const listOutbox = (worktreeScope: string): readonly VerificationOutboxEntry[] => {
    const rows = db
      .query(`SELECT * FROM verification_outbox WHERE worktree_scope = ? ORDER BY created_at_ms ASC`)
      .all(worktreeScope) as Record<string, unknown>[]
    return Object.freeze(
      rows.map((r) =>
        Object.freeze({
          outboxKey: String(r.outbox_key),
          taskId: String(r.task_id),
          terminalEventId: String(r.terminal_event_id),
          extractorVersion: String(r.extractor_version),
          worktreeScope: String(r.worktree_scope),
          status: String(r.status) as VerificationOutboxEntry['status'],
          deliveryAttempts: Number(r.delivery_attempts),
          ...(r.last_error ? { lastError: String(r.last_error) } : {}),
          createdAtMs: Number(r.created_at_ms),
          ...(r.delivered_at_ms !== null && r.delivered_at_ms !== undefined
            ? { deliveredAtMs: Number(r.delivered_at_ms) }
            : {}),
        }),
      ),
    )
  }

  /**
   * Build one bounded, role-specific planning packet before investigation.
   * Uses the authoritative repository intelligence source when available, or enters explicit
   * degraded mode (never inferring completeness). Verifies selectors against current bytes,
   * recalls only active non-drifted non-conflicting promoted strategies, and abstains cleanly
   * when learning is disabled, sparse, stale, revoked, or poisoned with contradictions.
   */
  const preparePlanningPacket = async (
    input: PrepareVerificationPlanningInput,
  ): Promise<VerificationPlanningPacket> => {
    const maxItems = Math.min(Math.max(1, input.maxPacketItems ?? DEFAULT_PACKET_LIMIT), 64)
    const learningEnabled = input.learningEnabled ?? learningEnabledDefault
    const verifiedSelectors: string[] = []
    const staleSelectorsNeedingReread: string[] = []
    const impactedTests = new Set<string>()
    const knownConsumers = new Set<string>()
    let mode: 'indexed' | 'degraded' = 'degraded'
    // Bounded discovery does not certify an exhaustive impact domain.
    const coverageComplete = false
    let generationId = input.generationId
    let truncationCount = 0
    const observed = input.observedDependencyHashes ?? {}
    const matches = (deps: Readonly<Record<string, string>>) => Object.entries(deps).every(([key, hash]) =>
      !!hash && Object.hasOwn(observed, key) && observed[key] === hash)

    if (options.intelligenceSource) {
      try {
        const discovery = await options.intelligenceSource.query({
          query: input.query,
          focusPaths: input.focusPaths,
          agentType: input.actor,
          limit: maxItems,
          deadlineMs: input.deadlineMs,
          signal: input.signal,
        })
        if (discovery.freshness === 'current' && discovery.snapshotId &&
            (!generationId || generationId === discovery.snapshotId) && options.intelligenceSource.locality !== 'virtual') {
          generationId = discovery.snapshotId
          mode = 'indexed'
          truncationCount += Math.max(0, discovery.candidates.length - maxItems)
          for (const cand of discovery.candidates.slice(0, maxItems)) {
            if (!cand.indexedHash || !Object.hasOwn(observed, cand.path) || !observed[cand.path] ||
                cand.indexedHash.replace(/^sha256:/, '') !== observed[cand.path]!.replace(/^sha256:/, '')) {
              staleSelectorsNeedingReread.push(cand.path)
              continue
            }
            verifiedSelectors.push(cand.path)
            for (const rel of (cand.relatedFiles ?? []).slice(0, maxItems)) {
              if (rel.includes('test') || rel.includes('spec')) impactedTests.add(rel)
              else knownConsumers.add(rel)
            }
          }
        }
      } catch { mode = 'degraded' }
    }
    for (const p of input.focusPaths) if (!verifiedSelectors.includes(p)) staleSelectorsNeedingReread.push(p)

    // Add live host-attested consumer relations for the focus paths.
    for (const focus of input.focusPaths) {
      const relRows = db
        .query(
          `SELECT * FROM verification_relations
           WHERE worktree_scope = ? AND source_id = ? AND relation_scope = 'live' AND revoked = 0`,
        )
        .all(input.worktreeScope, focus) as Record<string, unknown>[]
      for (const r of relRows) {
        const edge = rowToRelation(r)
        if (generationId && edge.generationId === generationId && (!input.policyHash || edge.policyHash === input.policyHash) && matches(edge.dependencyHashes)) {
          if (edge.targetKind === 'consumer') knownConsumers.add(edge.targetId)
          if (edge.targetKind === 'case') impactedTests.add(edge.targetId)
        }
      }
    }

    const abstentionReasons: string[] = []
    let abstainedFromMemory = false
    let recalledStrategies: VerificationPlanningPacket['recalledStrategies'] = []

    if (!learningEnabled) {
      abstainedFromMemory = true
      abstentionReasons.push('Learning/memory retrieval is disabled; using fixed defaults.')
    } else {
      const nowMs = clock()
      const candidates = listEpisodes({ worktreeScope: input.worktreeScope }).filter((ep) => {
        if (!ep.promoted || !ep.liveReceiptId || ep.inferredExplanationUnverified) return false
        if (input.policyHash && !ep.conditions.includes(input.policyHash)) return false
        if (!ep.pinned && ep.expiresAtMs !== undefined && nowMs > ep.expiresAtMs) return false
        if (input.category && ep.category !== input.category) return false
        if (
          input.rootCauseCodes &&
          input.rootCauseCodes.length > 0 &&
          ep.rootCauseCodes.length > 0 &&
          !ep.rootCauseCodes.some((c) => input.rootCauseCodes!.includes(c))
        ) {
          return false
        }
        return true
      })

      const freshCandidates: VerificationLearningEpisode[] = []
      let staleCount = 0
      for (const ep of candidates) {
        if (!matches(ep.dependencyHashes)) {
          staleCount++
        } else {
          freshCandidates.push(ep)
        }
      }

      if (staleCount > 0 && freshCandidates.length === 0) {
        abstainedFromMemory = true
        abstentionReasons.push('All matching recalled episodes were invalidated by dependency drift.')
      }

      // Check for conflicting/poisoned strategies among surviving fresh episodes.
      const distinctStrategies = new Set(freshCandidates.map((e) => e.strategySummary))
      const hasContradiction =
        freshCandidates.some(e => e.contradictsEpisodeIds.some(id => freshCandidates.some(peer => peer.episodeId === id))) ||
        distinctStrategies.size > 1

      if (freshCandidates.length === 0) {
        abstainedFromMemory = true
        if (abstentionReasons.length === 0) {
          abstentionReasons.push('No fresh promoted episodes match this scope; using fixed defaults.')
        }
      } else if (hasContradiction) {
        abstainedFromMemory = true
        abstentionReasons.push(
          'Conflicting recalled strategies detected; abstaining and falling back to fixed defaults.',
        )
      } else {
        const sliced = freshCandidates.slice(0, maxItems)
        if (freshCandidates.length > maxItems) {
          truncationCount += freshCandidates.length - maxItems
        }
        recalledStrategies = Object.freeze(
          sliced.map((ep) =>
            Object.freeze({
              episodeId: ep.episodeId,
              category: ep.category,
              strategySummary: ep.strategySummary,
              confidence: Math.max(0, Math.min(1, 1 - ep.uncertainty)),
              promoted: ep.promoted,
              conditions: ep.conditions,
            }),
          ),
        )
      }
    }

    return Object.freeze({
      schemaVersion: VERIFICATION_LEARNING_SCHEMA_VERSION,
      actor: input.actor,
      worktreeScope: input.worktreeScope,
      generationId: generationId ?? 'unavailable',
      mode,
      coverageComplete,
      verifiedSelectors: Object.freeze([...new Set(verifiedSelectors)].slice(0, maxItems)),
      staleSelectorsNeedingReread: Object.freeze([...new Set(staleSelectorsNeedingReread)].slice(0, maxItems)),
      impactedTests: Object.freeze([...impactedTests].slice(0, maxItems)),
      knownConsumers: Object.freeze([...knownConsumers].slice(0, maxItems)),
      recalledStrategies,
      abstainedFromMemory,
      abstentionReasons: Object.freeze(abstentionReasons),
      advisoryOnly: true,
      truncationCount,
    })
  }

  const close = () => {
    db.close()
  }

  return Object.freeze({
    publishRelation,
    findProducersForTarget,
    invalidateByDependencyChanges,
    revokeReceipt,
    enqueueTerminalOutcome,
    deliverOutbox,
    forgetEpisode,
    correctEpisode,
    listEpisodes,
    listOutbox,
    preparePlanningPacket,
    close,
  })
}
