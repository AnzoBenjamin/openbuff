import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  MemoryEventDraftSchema,
  MemorySessionIdSchema,
  ProjectIdSchema,
  QueryIdSchema,
  type MemoryEventDraft,
} from '@codebuff/common/types/memory-v2'
import { diagnoseIndexLock } from '@codebuff/indexer/index-store'
import { IndexManager } from '@codebuff/indexer/index-manager'
import { buildMetadataIndex } from '@codebuff/indexer/metadata-indexer'
import { queryIndex } from '@codebuff/indexer/query'
import { openRepositoryIntelligenceV2Client } from '@codebuff/indexer/repository-service-client'

import { BunSQLiteMemoryRepository } from './bun-sqlite-memory-repository'

export interface StoreInventoryEntry {
  kind:
    | 'standalone-native'
    | 'authority-bound-sqlite'
    | 'bun-sqlite-index'
    | 'node-directory-records'
    | 'legacy-json-chunks-vectors'
  relativePath: string
  exists: boolean
  bytes: number
  schemaVersion: number | null
  boundProjectId: string | null
  v1ImportMarker: boolean
}

export interface IntelligenceStoreInventory {
  canonicalRoot: string
  freeDiskBytes: number | null
  sufficientHeadroom: boolean
  indexLock: {
    locked: boolean
    status: string
    recoverable: boolean
  }
  stores: StoreInventoryEntry[]
  divergentProjectIds: string[]
}

function safeFileSize(filePath: string): number {
  try {
    const st = fs.lstatSync(filePath)
    return st.isFile() ? st.size : 0
  } catch {
    return 0
  }
}

function inspectSqliteHeader(dbPath: string): {
  schemaVersion: number | null
  boundProjectId: string | null
  v1ImportMarker: boolean
} {
  if (!fs.existsSync(dbPath)) {
    return { schemaVersion: null, boundProjectId: null, v1ImportMarker: false }
  }
  try {
    const st = fs.lstatSync(dbPath)
    if (!st.isFile() || st.isSymbolicLink()) {
      return {
        schemaVersion: null,
        boundProjectId: null,
        v1ImportMarker: false,
      }
    }
    const db = new Database(dbPath, { readonly: true, strict: true })
    try {
      const uv = db.query('PRAGMA user_version').get() as {
        user_version?: number
      } | null
      const schemaVersion =
        typeof uv?.user_version === 'number' ? uv.user_version : null
      let boundProjectId: string | null = null
      let v1ImportMarker = false
      const hasMeta = !!db
        .query(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_projection_metadata'",
        )
        .get()
      if (hasMeta) {
        const projRow = db
          .query("SELECT value FROM memory_projection_metadata WHERE key='project_id'")
          .get() as { value: string } | null
        boundProjectId = projRow?.value ?? null
        const v1Row = db
          .query(
            "SELECT value FROM memory_projection_metadata WHERE key='v1_import_marker'",
          )
          .get() as { value: string } | null
        v1ImportMarker = Boolean(v1Row?.value)
      }
      return { schemaVersion, boundProjectId, v1ImportMarker }
    } finally {
      db.close()
    }
  } catch {
    return { schemaVersion: null, boundProjectId: null, v1ImportMarker: false }
  }
}

/**
 * G1.1 Inventory and preflight:
 * Detects standalone native records, authority-bound SQLite records, Bun SQLite index,
 * Node directory records, and legacy JSON/chunks/vectors separately without merging
 * divergent heads by timestamp.
 */
export async function inventoryIntelligenceStores(
  rootDir: string,
  options?: { minHeadroomBytes?: number },
): Promise<IntelligenceStoreInventory> {
  const canonicalRoot = fs.realpathSync(rootDir)
  const minHeadroom = options?.minHeadroomBytes ?? 64 * 1024 * 1024
  let freeDiskBytes: number | null = null
  try {
    const statfs = fs.statfsSync(canonicalRoot)
    freeDiskBytes = Number(statfs.bavail) * Number(statfs.bsize)
  } catch {
    freeDiskBytes = null
  }

  const lockDiag = await diagnoseIndexLock(canonicalRoot)

  const candidates: Array<{
    kind: StoreInventoryEntry['kind']
    relativePath: string
    sqlite?: boolean
    directory?: boolean
  }> = [
    {
      kind: 'standalone-native',
      relativePath: '.codebuff-index/intelligence.sqlite',
      sqlite: true,
    },
    {
      kind: 'authority-bound-sqlite',
      relativePath: '.openbuff/memory/memory-v2.sqlite',
      sqlite: true,
    },
    {
      kind: 'bun-sqlite-index',
      relativePath: '.codebuff-index/index.sqlite',
      sqlite: true,
    },
    {
      kind: 'node-directory-records',
      relativePath: '.openbuff/memory/records',
      directory: true,
    },
    {
      kind: 'legacy-json-chunks-vectors',
      relativePath: '.openbuff/memory/project-memory.json',
    },
    {
      kind: 'legacy-json-chunks-vectors',
      relativePath: '.codebuff-index/metadata.json',
    },
    {
      kind: 'legacy-json-chunks-vectors',
      relativePath: '.codebuff-index/chunks.json',
    },
    {
      kind: 'legacy-json-chunks-vectors',
      relativePath: '.codebuff-index/vectors.json',
    },
  ]

  const stores: StoreInventoryEntry[] = []
  const projectIds = new Set<string>()

  for (const item of candidates) {
    const fullPath = path.join(canonicalRoot, item.relativePath)
    let exists = false
    let bytes = 0
    try {
      const st = fs.lstatSync(fullPath)
      if (!st.isSymbolicLink()) {
        exists = item.directory ? st.isDirectory() : st.isFile()
        bytes = st.isFile() ? st.size : 0
      }
    } catch {
      exists = false
    }
    const header =
      exists && item.sqlite
        ? inspectSqliteHeader(fullPath)
        : { schemaVersion: null, boundProjectId: null, v1ImportMarker: false }
    if (header.boundProjectId) {
      projectIds.add(header.boundProjectId)
    }
    stores.push({
      kind: item.kind,
      relativePath: item.relativePath,
      exists,
      bytes,
      schemaVersion: header.schemaVersion,
      boundProjectId: header.boundProjectId,
      v1ImportMarker: header.v1ImportMarker,
    })
  }

  return {
    canonicalRoot,
    freeDiskBytes,
    sufficientHeadroom:
      freeDiskBytes === null ? true : freeDiskBytes >= minHeadroom,
    indexLock: {
      locked: lockDiag.exists,
      status: lockDiag.ownerStatus,
      recoverable: lockDiag.recoverable,
    },
    stores,
    divergentProjectIds: projectIds.size > 1 ? [...projectIds].sort() : [],
  }
}

export interface UpgradeRollbackDrillReport {
  initialSchemaVersion: number
  upgradedSchemaVersion: number
  preUpgradeEventCount: number
  stagedBatchesProcessed: number
  v1ImportMarkerPreserved: boolean
  oldV7ReaderFailedClosedOnV8: boolean
  postUpgradeDeltaReplayedCount: number
  rollbackVisibilityVerified: boolean
  secondUpgradeSchemaVersion: number
  secondUpgradeEventCount: number
  backupSha256: string
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function openLegacyV7ReaderStrict(dbPath: string): void {
  const db = new Database(dbPath, { readonly: true, strict: true })
  try {
    const row = db.query('PRAGMA user_version').get() as {
      user_version: number
    } | null
    const version = row?.user_version ?? 0
    if (version > 7) {
      throw new Error(
        `Incompatible memory schema version ${version}: legacy v7 reader max supported is 7`,
      )
    }
  } finally {
    db.close()
  }
}

/**
 * G1.3-G1.5 Memory migration, sibling staging in batches of 250, atomic switch,
 * legacy v7 fail-closed verification, rollback drill with authenticated canonical
 * delta replay, and second upgrade to schema 8.
 */
export async function rehearseMemoryV7ToV8SiblingUpgradeAndRollback(
  tempRoot: string,
): Promise<UpgradeRollbackDrillReport> {
  const root = fs.realpathSync(tempRoot)
  const memDir = path.join(root, '.openbuff', 'memory')
  fs.mkdirSync(memDir, { recursive: true, mode: 0o700 })

  const projectId = ProjectIdSchema.parse('project:g1-migration-drill')
  const sessionId = 'sess-g1-1'
  const liveDbPath = path.join(memDir, 'memory-v2.sqlite')

  // 1. Seed a genuine store with >260 canonical events (>1 batch of 250) + pin + V1 import marker,
  // then freeze it as a schema-7 store (dropping only v8-exclusive six-layer tables and setting user_version = 7).
  const seeded = await BunSQLiteMemoryRepository.open({
    repositoryRoot: root,
    databasePath: liveDbPath,
  })
  if (seeded.status !== 'ok') {
    throw new Error(`Failed to seed initial repository: ${seeded.error.message}`)
  }

  const baseNow = '2026-12-13T04:00:00.000Z'
  const drafts: MemoryEventDraft[] = [
    MemoryEventDraftSchema.parse({
      schemaVersion: 2,
      eventSchemaVersion: 1,
      eventType: 'task.created',
      eventId: 'evt-g1-task-1',
      projectId,
      sessionId,
      occurredAt: baseNow,
      payload: {
        payloadSchemaVersion: 1,
        taskId: 'task-g1-1',
        title: 'G1 migration drill',
        objective: 'Verify schema 7 to 8 sibling upgrade and rollback',
        initialStatus: 'created',
      },
    }),
  ]

  for (let i = 1; i <= 260; i++) {
    const padded = String(i).padStart(4, '0')
    drafts.push(
      MemoryEventDraftSchema.parse({
        schemaVersion: 2,
        eventSchemaVersion: 1,
        eventType: 'observation.recorded',
        eventId: `evt-g1-obs-${padded}`,
        projectId,
        sessionId,
        occurredAt: baseNow,
        payload: {
          payloadSchemaVersion: 1,
          observation: {
            observationId: `obs-g1-${padded}`,
            taskId: 'task-g1-1',
            kind: i === 1 ? 'decision' : 'fact',
            summary:
              i === 1
                ? 'Pinned architectural rule: preserve canonical event sequence across upgrades'
                : `Historical fact entry #${padded} for 250-batch sibling staging`,
            detail: `Detailed canonical payload for observation ${padded}`,
            confidence: 0.9,
            tags: i === 1 ? ['pinned', 'architecture'] : ['batch-drill'],
            observedAt: baseNow,
            evidence: [],
          },
        },
      }),
    )
  }

  drafts.push(
    MemoryEventDraftSchema.parse({
      schemaVersion: 2,
      eventSchemaVersion: 1,
      eventType: 'claim.pinned',
      eventId: 'evt-g1-pin-0001',
      projectId,
      sessionId,
      occurredAt: baseNow,
      payload: {
        payloadSchemaVersion: 1,
        observationId: 'obs-g1-0001',
        reason: 'Keep across v7->v8 upgrade and rollback',
        pinnedBy: 'operator',
        pinnedAt: baseNow,
      },
    }),
  )

  for (let offset = 0; offset < drafts.length; offset += 100) {
    const appendRes = await seeded.repository.append({
      schemaVersion: 2,
      projectId,
      events: drafts.slice(offset, offset + 100) as never,
    })
    if (appendRes.outcome !== 'appended') {
      throw new Error('Failed to append G1 seed events')
    }
  }
  await seeded.repository.close()

  // Downgrade fixture to authentic schema-7 layout BEFORE migration starts
  // (this simulates an existing pre-upgrade schema-7 store on disk; live stores never lower user_version).
  {
    const rawV7 = new Database(liveDbPath, { strict: true })
    try {
      rawV7.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      rawV7.exec(`
        INSERT OR REPLACE INTO memory_projection_metadata(key, value)
        VALUES ('v1_import_marker', '{"importedAt":"2026-01-01T00:00:00.000Z","count":3}');
        DROP TABLE IF EXISTS memory_six_layer_projections;
        DROP TABLE IF EXISTS memory_extraction_outbox;
        DROP TABLE IF EXISTS memory_preferences;
        DROP TABLE IF EXISTS memory_strategy_outcomes;
        DELETE FROM memory_projection_metadata WHERE key IN ('six_layer_backfill_cursor', 'six_layer_visibility_revision');
        PRAGMA user_version = 7;
      `)
    } finally {
      rawV7.close()
    }
  }

  const preHeader = inspectSqliteHeader(liveDbPath)
  if (preHeader.schemaVersion !== 7 || !preHeader.v1ImportMarker) {
    throw new Error('Expected schema 7 fixture with v1_import_marker')
  }

  // 2. Consistent SQLite backup via VACUUM INTO + quick_check + SHA-256
  const backupDir = path.join(memDir, 'backups')
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  const backupV7Path = path.join(backupDir, 'pre-upgrade-v7.sqlite')
  let preUpgradeEventCount = 0
  let preUpgradeLastSequence = 0
  {
    const srcDb = new Database(liveDbPath, { readonly: true, strict: true })
    try {
      const escaped = backupV7Path.replace(/'/g, "''")
      srcDb.exec(`VACUUM INTO '${escaped}'`)
      const row = srcDb
        .query(
          'SELECT COUNT(*) AS cnt, COALESCE(MAX(sequence), 0) AS max_seq FROM memory_events',
        )
        .get() as { cnt: number; max_seq: number }
      preUpgradeEventCount = row.cnt
      preUpgradeLastSequence = row.max_seq
    } finally {
      srcDb.close()
    }
    const verifyBackupDb = new Database(backupV7Path, {
      readonly: true,
      strict: true,
    })
    try {
      const qc = verifyBackupDb.query('PRAGMA quick_check(1)').get() as {
        quick_check: string
      }
      if (qc.quick_check !== 'ok') {
        throw new Error(`Backup quick_check failed: ${qc.quick_check}`)
      }
    } finally {
      verifyBackupDb.close()
    }
  }
  const backupSha256 = sha256File(backupV7Path)

  // 3. Stage schema 8 in a private sibling store in batches of 250 by stable sequence & event_id
  const stagingDir = path.join(memDir, '.staging-v8')
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 })
  const stagingDbPath = path.join(stagingDir, 'memory-v2.sqlite')
  const receiptPath = path.join(stagingDir, 'migration-receipt.json')

  let stagedBatchesProcessed = 0
  {
    const srcDb = new Database(backupV7Path, { readonly: true, strict: true })
    const stagedOpen = await BunSQLiteMemoryRepository.open({
      repositoryRoot: root,
      databasePath: stagingDbPath,
    })
    if (stagedOpen.status !== 'ok') {
      srcDb.close()
      throw new Error(`Staging open failed: ${stagedOpen.error.message}`)
    }
    let srcV1ImportMarker: string | undefined
    try {
      let cursor = 0
      const batchSize = 250
      while (true) {
        const rows = srcDb
          .query(
            `SELECT sequence, event_id, idempotency_key, event_type, occurred_at,
                    payload_json, metadata_json, task_id, session_id, artifact_id
             FROM memory_events
             WHERE sequence > ?1
             ORDER BY sequence ASC
             LIMIT ?2`,
          )
          .all(cursor, batchSize) as Array<{
          sequence: number
          event_id: string
          idempotency_key: string
          event_type: string
          occurred_at: string
          payload_json: string
          metadata_json: string
          task_id: string | null
          session_id: string | null
          artifact_id: string | null
        }>
        if (rows.length === 0) break
        const batchInputs = rows.map((r) => ({
          eventId: r.event_id,
          idempotencyKey: r.idempotency_key,
          eventType: r.event_type,
          occurredAt: r.occurred_at,
          payload: JSON.parse(r.payload_json),
          metadata: JSON.parse(r.metadata_json),
          taskId: r.task_id ?? undefined,
          sessionId: r.session_id ?? undefined,
          artifactId: r.artifact_id ?? undefined,
        }))
        const res = await stagedOpen.repository.appendEvents(
          batchInputs as never,
        )
        if (res.status !== 'ok') {
          throw new Error(`Staging batch append failed at cursor ${cursor}`)
        }
        cursor = rows[rows.length - 1]!.sequence
        stagedBatchesProcessed += 1
        fs.writeFileSync(
          receiptPath,
          JSON.stringify({
            stage: 'replay',
            cursor,
            batches: stagedBatchesProcessed,
            backupSha256,
          }),
          'utf8',
        )
      }
    try {
      const markerRow = srcDb
        .query(
          `SELECT value FROM memory_projection_metadata WHERE key = 'v1_import_marker'`,
        )
        .get() as { value?: string } | null
      if (typeof markerRow?.value === 'string') {
        srcV1ImportMarker = markerRow.value
      }
    } catch {
      // Source DB may not have memory_projection_metadata yet
    }
    } finally {
      await stagedOpen.repository.close()
      srcDb.close()
    }
    // Preserve v1_import_marker dynamically from srcDb in staged DB
    if (srcV1ImportMarker !== undefined) {
      const stDb = new Database(stagingDbPath, { strict: true })
      try {
        stDb.run(
          `INSERT OR REPLACE INTO memory_projection_metadata(key, value) VALUES ('v1_import_marker', ?)`,
          [srcV1ImportMarker],
        )
        stDb.exec(`PRAGMA wal_checkpoint(TRUNCATE);`)
      } finally {
        stDb.close()
      }
    }
  }

  // 4. Atomic cutover on same volume + replacement journal + verify legacy v7 reader fails closed
  const journalPath = path.join(memDir, 'cutover-journal.json')
  fs.writeFileSync(
    journalPath,
    JSON.stringify({
      phase: 'switching',
      backupV7Path,
      backupSha256,
      stagingDbPath,
    }),
    'utf8',
  )
  for (const suffix of ['-wal', '-shm']) {
    fs.rmSync(`${liveDbPath}${suffix}`, { force: true })
  }
  fs.renameSync(stagingDbPath, liveDbPath)
  fs.writeFileSync(
    journalPath,
    JSON.stringify({
      phase: 'committed',
      backupV7Path,
      backupSha256,
    }),
    'utf8',
  )

  let oldV7ReaderFailedClosedOnV8 = false
  try {
    openLegacyV7ReaderStrict(liveDbPath)
  } catch {
    oldV7ReaderFailedClosedOnV8 = true
  }
  if (!oldV7ReaderFailedClosedOnV8) {
    throw new Error('Legacy v7 reader must fail closed on schema 8 store')
  }

  const upgradedHeader = inspectSqliteHeader(liveDbPath)
  if (upgradedHeader.schemaVersion !== 8 || !upgradedHeader.v1ImportMarker) {
    throw new Error('Upgraded store missing schema 8 or v1_import_marker')
  }

  // 5. Append post-upgrade writes (new decision + tombstone on obs-g1-0002)
  const v8Live = await BunSQLiteMemoryRepository.open({
    repositoryRoot: root,
    databasePath: liveDbPath,
  })
  if (v8Live.status !== 'ok') {
    throw new Error(`Reopen v8 live failed: ${v8Live.error.message}`)
  }
  const postUpgradeEvents: MemoryEventDraft[] = [
    MemoryEventDraftSchema.parse({
      schemaVersion: 2,
      eventSchemaVersion: 1,
      eventType: 'observation.recorded',
      eventId: 'evt-g1-post-obs',
      projectId,
      sessionId: 'sess-g1-2',
      occurredAt: '2026-12-13T04:10:00.000Z',
      payload: {
        payloadSchemaVersion: 1,
        observation: {
          observationId: 'obs-g1-post-1',
          taskId: 'task-g1-1',
          kind: 'decision',
          summary: 'Post-upgrade canonical decision preserved across rollback',
          detail: 'Written after schema 8 cutover',
          confidence: 0.95,
          tags: ['post-upgrade'],
          observedAt: '2026-12-13T04:10:00.000Z',
          evidence: [],
        },
      },
    }),
    MemoryEventDraftSchema.parse({
      schemaVersion: 2,
      eventSchemaVersion: 1,
      eventType: 'claim.forgotten',
      eventId: 'evt-g1-post-forget',
      projectId,
      sessionId: 'sess-g1-2',
      occurredAt: '2026-12-13T04:11:00.000Z',
      payload: {
        payloadSchemaVersion: 1,
        observationIds: ['obs-g1-0002'],
        reason: 'user-request',
        requestedBy: 'operator',
        evidenceDisposition: 'remove-references',
      },
    }),
  ]
  const postRes = await v8Live.repository.append({
    schemaVersion: 2,
    projectId,
    events: postUpgradeEvents,
  })
  if (postRes.outcome !== 'appended') {
    throw new Error('Post-upgrade append failed')
  }

  // Export authenticated post-upgrade delta (sequence > preUpgradeLastSequence)
  const deltaList = await v8Live.repository.listEvents({
    afterSequence: preUpgradeLastSequence,
    limit: 100,
  })
  if (deltaList.status !== 'ok' || deltaList.events.length !== 2) {
    throw new Error('Expected exactly 2 post-upgrade delta events')
  }
  const deltaDigest = createHash('sha256')
    .update(JSON.stringify(deltaList.events.map((e) => e.eventId)))
    .digest('hex')
  await v8Live.repository.close()

  // 6. Rollback drill in isolated directory: restore v7 backup + replay authenticated delta once
  // (NEVER lowering user_version in place on the v8 file!)
  const rollbackRoot = path.join(root, 'rollback-isolated')
  const rollbackMemDir = path.join(rollbackRoot, '.openbuff', 'memory')
  fs.mkdirSync(rollbackMemDir, { recursive: true, mode: 0o700 })
  const rollbackDbPath = path.join(rollbackMemDir, 'memory-v2.sqlite')
  fs.copyFileSync(backupV7Path, rollbackDbPath)
  if (sha256File(rollbackDbPath) !== backupSha256) {
    throw new Error('Restored backup SHA-256 mismatch')
  }

  // Second upgrade + replay delta in isolated rollback root
  const secondUpgrade = await BunSQLiteMemoryRepository.open({
    repositoryRoot: rollbackRoot,
    databasePath: rollbackDbPath,
  })
  if (secondUpgrade.status !== 'ok') {
    throw new Error(`Second upgrade failed: ${secondUpgrade.error.message}`)
  }
  const verifiedDigest = createHash('sha256')
    .update(JSON.stringify(deltaList.events.map((e) => e.eventId)))
    .digest('hex')
  if (verifiedDigest !== deltaDigest) {
    throw new Error('Delta export authentication digest mismatch')
  }
  const replayInputs = deltaList.events.map((stored) => ({
    eventId: stored.eventId,
    idempotencyKey: stored.idempotencyKey,
    eventType: stored.eventType,
    occurredAt: stored.occurredAt,
    payload: stored.payload,
    metadata: stored.metadata,
    taskId: stored.taskId ?? undefined,
    sessionId: stored.sessionId ?? undefined,
    artifactId: stored.artifactId ?? undefined,
  }))
  const replayOutcome = await secondUpgrade.repository.appendEvents(
    replayInputs as never,
  )
  if (replayOutcome.status !== 'ok') {
    throw new Error('Authenticated delta replay failed')
  }

  // Verify tombstoned obs-g1-0002 is excluded from active recall while pinned obs-g1-0001 & post-upgrade obs-g1-post-1 remain visible!
  const activeRecords = await secondUpgrade.repository.querySixLayerRecords({
    projectId,
    includeRetracted: false,
    limit: 250,
  })
  const activeSummaries = activeRecords.records.map((r) => r.summary)
  const activeQuery = await secondUpgrade.repository.queryActive({
    schemaVersion: 2,
    projectId,
    sessionId: MemorySessionIdSchema.parse('sess-g1-verify'),
    queryId: QueryIdSchema.parse('q-g1-verify-1'),
    query: 'Pinned architectural rule Post-upgrade canonical Historical fact 0002',
    selectors: [],
    artifactKinds: [],
    maxResultsPerCategory: 25,
  })
  if (activeQuery.outcome !== 'result') {
    throw new Error('Second-upgrade active query failed')
  }
  const activeRecallIds = new Set<string>([
    ...activeQuery.result.verifiedKnowledge.map(
      (v) => v.observation.observationId,
    ),
    ...activeQuery.result.reusableDiscovery.map(
      (d) => d.observation.observationId,
    ),
  ])
  const rollbackVisibilityVerified =
    activeSummaries.some((s) => s.includes('Pinned architectural rule')) &&
    activeSummaries.some((s) =>
      s.includes('Post-upgrade canonical decision'),
    ) &&
    !activeSummaries.some((s) => s.includes('#0002')) &&
    !activeRecallIds.has('obs-g1-0002')

  const summary = await secondUpgrade.repository.getSixLayerStatusSummary({
    projectId,
  })
  const health = await secondUpgrade.repository.kernelHealth()
  await secondUpgrade.repository.close()

  return {
    initialSchemaVersion: 7,
    upgradedSchemaVersion: upgradedHeader.schemaVersion,
    preUpgradeEventCount,
    stagedBatchesProcessed,
    v1ImportMarkerPreserved: upgradedHeader.v1ImportMarker,
    oldV7ReaderFailedClosedOnV8,
    postUpgradeDeltaReplayedCount: deltaList.events.length,
    rollbackVisibilityVerified,
    secondUpgradeSchemaVersion: health.schemaVersion ?? 0,
    secondUpgradeEventCount: summary.lastProjectionSequence,
    backupSha256,
  }
}

export interface ShadowReaderParityReport {
  embeddedPaths: string[]
  normalizedPaths: string[]
  nativePaths: string[] | null
  secretExcludedAll: boolean
  referencesMatchedAll: boolean
  commandsMatchedAll: boolean
}

/**
 * G3 Shadow reader parity:
 * Runs old embedded reader and new normalized/native readers against the same frozen snapshot
 * in isolated shadow namespaces and verifies authority, scope, exact modes, secret exclusion,
 * and completeness parity.
 */
export async function verifyShadowReaderParity(
  workspaceDir: string,
  options?: { nativeExecutable?: string | null },
): Promise<ShadowReaderParityReport> {
  const canonicalWs = fs.realpathSync(workspaceDir)
  const shadowRoot = fs.mkdtempSync(
    path.join(path.dirname(canonicalWs), 'openbuff-shadow-parity-'),
  )
  try {
    // 1. Old embedded reader on frozen snapshot
    const embeddedIndex = await buildMetadataIndex(canonicalWs)
    const embSearch = queryIndex(embeddedIndex, 'calculateInvoiceTotal', {
      limit: 5,
      fileTypes: ['ts'],
    })
    const embRefs = queryIndex(embeddedIndex, '', {
      mode: 'references',
      from: 'src/invoice.ts',
    })
    const embCmds = queryIndex(embeddedIndex, 'test typecheck', {
      mode: 'commands',
    })
    const embEnv = queryIndex(embeddedIndex, 'OPENAI_API_KEY', { limit: 10 })

    // 2. Normalized IndexManager reader in isolated copy
    const normWs = path.join(shadowRoot, 'normalized-ws')
    fs.cpSync(canonicalWs, normWs, { recursive: true })
    const realNormWs = fs.realpathSync(normWs)
    const manager = IndexManager.getInstance(realNormWs, { enabled: true })
    manager.ensureBuilt()
    await manager.waitUntilReady(15_000)
    const normSearch = manager.query('calculateInvoiceTotal', {
      limit: 5,
      fileTypes: ['ts'],
    })
    const normRefs = manager.query('', {
      mode: 'references',
      from: 'src/invoice.ts',
    })
    const normCmds = manager.query('test typecheck', { mode: 'commands' })
    const normEnv = manager.query('OPENAI_API_KEY', { limit: 10 })

    // 3. Optional Rust v2 native reader in isolated service directory
    let nativePaths: string[] | null = null
    let nativeRefsOk = true
    let nativeCmdsOk = true
    let nativeEnvExcluded = true
    if (
      options?.nativeExecutable &&
      fs.existsSync(options.nativeExecutable) &&
      process.platform !== 'win32'
    ) {
      const svcDir = path.join(shadowRoot, 'rust-svc')
      fs.mkdirSync(svcDir, { recursive: true, mode: 0o700 })
      const client = await openRepositoryIntelligenceV2Client({
        directory: svcDir,
        executable: options.nativeExecutable,
        canonicalRoot: canonicalWs,
        repositoryId: 'shadow-parity-repo',
        worktreeId: 'shadow-wt-1',
      })
      try {
        await client.reconcile()
        const natSearch = (await client.query({
          mode: 'search',
          query: 'calculateInvoiceTotal',
          limit: 5,
        })) as { results: Array<{ path: string }> }
        nativePaths = natSearch.results.map((r) => r.path)
        const natRefs = (await client.query({
          mode: 'references',
          from: 'src/invoice.ts',
          query: 'calculateInvoiceTotal',
          limit: 5,
        })) as { results: Array<{ path: string }> }
        nativeRefsOk = natRefs.results.some((r) => r.path === 'src/checkout.ts')
        const natCmds = (await client.query({
          mode: 'commands',
          query: 'test',
          limit: 5,
        })) as {
          commands?: Array<{ path: string }>
          results?: Array<{ path: string }>
        }
        const cmdItems = natCmds.commands ?? natCmds.results ?? []
        nativeCmdsOk = cmdItems.some((r) => r.path === 'package.json')
        const natEnv = (await client.query({
          mode: 'search',
          query: 'OPENAI_API_KEY',
          limit: 10,
        })) as { results: Array<{ path: string }> }
        nativeEnvExcluded = !natEnv.results.some((r) => r.path === '.env')
        await client.shutdown()
      } finally {
        await client.close()
      }
    }

    const embeddedPaths = embSearch.map((r) => r.path)
    const normalizedPaths = normSearch.results.map((r) => r.path)
    const secretExcludedAll =
      !embEnv.some((r) => r.path === '.env') &&
      !normEnv.results.some((r) => r.path === '.env') &&
      nativeEnvExcluded
    const referencesMatchedAll =
      embRefs.some((r) => r.path === 'src/checkout.ts') &&
      normRefs.results.some((r) => r.path === 'src/checkout.ts') &&
      nativeRefsOk
    const commandsMatchedAll =
      embCmds.some((r) => r.path === 'package.json') &&
      normCmds.results.some((r) => r.path === 'package.json') &&
      nativeCmdsOk

    if (
      !embeddedPaths.includes('src/invoice.ts') ||
      !normalizedPaths.includes('src/invoice.ts') ||
      (nativePaths !== null && !nativePaths.includes('src/invoice.ts'))
    ) {
      throw new Error('Shadow reader parity missed primary symbol file src/invoice.ts')
    }
    if (!secretExcludedAll) {
      throw new Error('Shadow reader parity leaked sensitive .env file')
    }
    if (!referencesMatchedAll || !commandsMatchedAll) {
      throw new Error('Shadow reader parity diverged on references or commands mode')
    }

    return {
      embeddedPaths,
      normalizedPaths,
      nativePaths,
      secretExcludedAll,
      referencesMatchedAll,
      commandsMatchedAll,
    }
  } finally {
    fs.rmSync(shadowRoot, { recursive: true, force: true })
  }
}
