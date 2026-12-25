import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  validateVerificationResult,
  type VerificationFreshness,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

export const VERIFICATION_STORE_SCHEMA_VERSION = 2 as const
export const DEFAULT_MAX_EVIDENCE_BYTES = 16 * 1024 * 1024
export const DEFAULT_MAX_ARTIFACT_BYTES = 32 * 1024 * 1024
export const DEFAULT_EVIDENCE_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_TRACE_WINDOW_BYTES = 64 * 1024

export type VerificationAccessScope = Readonly<{
  worktreeScope: string
  sessionId: string
  actor?: string
  purpose?: 'inspect' | 'verify' | 'compare' | 'export'
}>

export type VerificationArtifactMeta = Readonly<{
  artifactId: string
  resultId: string
  kind: 'log' | 'diagnostics' | 'trace' | 'diff' | 'report'
  sha256: string
  byteLength: number
  redacted: boolean
  state: 'available' | 'tombstoned' | 'missing'
  tombstoneReason?: string
  createdAtMs: number
  expiresAtMs?: number
  pinned: boolean
}>

export type StoredVerificationEvent = Readonly<{
  seq: number
  eventId: string
  runId: string
  resultId?: string
  kind: string
  timestampMs: number
  payload: Readonly<Record<string, unknown>>
}>

export type StoredVerificationRecord = Readonly<{
  schemaVersion: typeof TOOLCHAIN_VERIFICATION_SCHEMA_VERSION
  storeSchemaVersion: typeof VERIFICATION_STORE_SCHEMA_VERSION
  worktreeScope: string
  sessionId: string
  actor: string
  imported: boolean
  pinned: boolean
  inputClosureHash?: string
  policyHash?: string
  environmentSelectorHash?: string
  result: VerificationResult
  storedAt: string
  storedAtMs: number
  expiresAtMs?: number
  missingArtifacts: readonly string[]
}>

export type EvidenceExportPreview = Readonly<{
  resultId: string
  adapterId: string
  outcome: VerificationResult['outcome']
  effectiveFreshness: VerificationFreshness
  claimKind: VerificationResult['claimKind']
  imported: boolean
  redacted: true
  artifactDigests: readonly Readonly<{
    artifactId: string
    kind: string
    sha256: string
    byteLength: number
    state: VerificationArtifactMeta['state']
  }>[]
  summary: string
}>

export type EvidenceLineageEdge = Readonly<{
  edgeId: string
  parentId: string
  childId: string
  relation: string
  createdAtMs: number
  expiresAtMs?: number
  pinned: boolean
}>

export type EvidenceAncestryHop = Readonly<{
  entityId: string
  viaChildId: string
  relation: string
  depth: number
}>

export type EvidenceStoreMaintenanceReport = Readonly<{
  expiredResults: number
  expiredLineageEdges: number
  tombstonedArtifacts: number
  removedOrphanFiles: number
  repairedRows: number
}>

export type VerificationEvidenceStoreOptions = Readonly<{
  storageDir: string
  maxTotalBytes?: number
  maxArtifactBytes?: number
  defaultTtlMs?: number
  clock?: () => number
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

const REDACT_KEY_PATTERN =
  /(?:api[_-]?key|secret|token|password|passwd|credential|authorization|cookie|private[_-]?key|session[_-]?key|bearer)/i

const REDACT_VALUE_PATTERNS: readonly RegExp[] = [
  /(?:sk|pk|rk|ak)-[a-zA-Z0-9_-]{12,}/g,
  /gh[pousr]_[a-zA-Z0-9]{20,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /Bearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
  /AKIA[0-9A-Z]{16}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
]

const sha256 = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex')

/** Redact secrets from free-form text or structured objects before persistence or export. */
export function redactEvidenceText(text: string): string {
  let out = text
  for (const pattern of REDACT_VALUE_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]')
  }
  return out
}

export function redactEvidencePayload(
  value: unknown,
  depth = 0,
): unknown {
  if (depth > 12) return '[TRUNCATED]'
  if (typeof value === 'string') return redactEvidenceText(value)
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item) => redactEvidencePayload(item, depth + 1))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (REDACT_KEY_PATTERN.test(k)) {
      out[k] = '[REDACTED]'
    } else {
      out[k] = redactEvidencePayload(v, depth + 1)
    }
  }
  return out
}

function openSqlite(dbPath: string): SqliteDb {
  // Lazy require so importing @openbuff/sdk in Node does not fail when bun:sqlite is absent.
  // @ts-ignore -- Node-only consumers lack bun:sqlite declarations.
  const { Database } = require('bun:sqlite') as {
    Database: new (file: string, options?: { create?: boolean }) => SqliteDb
  }
  return new Database(dbPath, { create: true })
}

function ensurePrivateDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return fs.realpathSync(dir)
}

function safeArtifactFilename(artifactId: string): string {
  const safe = artifactId.replace(/[^a-zA-Z0-9._-]/g, '_')
  if (!safe || safe === '.' || safe === '..') {
    throw new Error('Invalid artifact identifier.')
  }
  return `${safe}.bin`
}

function readVerifiedFile(
  filePath: string,
  expectedSha256: string,
  expectedBytes: number,
): Buffer | undefined {
  try {
    const stat = fs.lstatSync(filePath)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size !== expectedBytes) {
      return undefined
    }
    const bytes = fs.readFileSync(filePath)
    if (bytes.length !== expectedBytes || sha256(bytes) !== expectedSha256) {
      return undefined
    }
    return bytes
  } catch {
    return undefined
  }
}

/**
 * TV-04 private, versioned SQLite evidence store with content-addressed artifacts,
 * ordered event log, bounded retention/TTL, pins, tombstones, redaction, and crash recovery.
 */
export function createSqliteVerificationEvidenceStore(
  options: VerificationEvidenceStoreOptions,
) {
  const clock = options.clock ?? Date.now
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_EVIDENCE_BYTES
  const maxArtifactBytes = options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_EVIDENCE_TTL_MS

  if (
    !Number.isSafeInteger(maxTotalBytes) ||
    maxTotalBytes <= 0 ||
    !Number.isSafeInteger(maxArtifactBytes) ||
    maxArtifactBytes <= 0 ||
    !Number.isSafeInteger(defaultTtlMs) ||
    defaultTtlMs <= 0
  ) {
    throw new Error('Verification evidence store limits must be positive safe integers.')
  }

  const rootDir = ensurePrivateDir(options.storageDir)
  const blobsDir = ensurePrivateDir(path.join(rootDir, 'blobs'))
  const dbPath = path.join(rootDir, 'evidence-store.sqlite')
  const db = openSqlite(dbPath)

  try {
    db.run('PRAGMA busy_timeout = 5000;')
    db.run('PRAGMA journal_mode = WAL;')
    db.run('PRAGMA synchronous = FULL;')
    db.run('PRAGMA foreign_keys = ON;')
    migrateSchema(db)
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

  const currentArtifactBytes = (): number => {
    const row = db
      .query(
        `SELECT COALESCE(SUM(byte_length), 0) AS total FROM verification_artifacts WHERE state = 'available'`,
      )
      .get() as { total: number } | undefined
    return Number(row?.total ?? 0)
  }

  const artifactBlobPath = (artifactId: string) =>
    path.join(blobsDir, safeArtifactFilename(artifactId))

  const save = (input: {
    scope: VerificationAccessScope
    result: VerificationResult
    imported?: boolean
    pinned?: boolean
    ttlMs?: number
    inputClosureHash?: string
    policyHash?: string
    environmentSelectorHash?: string
    artifacts?: readonly Readonly<{
      artifactId?: string
      kind: VerificationArtifactMeta['kind']
      content: Buffer | string
      redacted?: boolean
    }>[]
  }):
    | { ok: true; record: StoredVerificationRecord; artifacts: readonly VerificationArtifactMeta[] }
    | { ok: false; reason: string } => {
    if (!input.scope.worktreeScope || !input.scope.sessionId) {
      return { ok: false, reason: 'Worktree scope and sessionId are required.' }
    }
    const valid = validateVerificationResult(input.result)
    if (!valid.ok) {
      return { ok: false, reason: valid.reason }
    }

    const nowMs = clock()
    const pinned = Boolean(input.pinned)
    const ttlMs = input.ttlMs ?? defaultTtlMs
    const expiresAtMs = pinned ? undefined : nowMs + ttlMs
    const imported = Boolean(input.imported)
    const normalizedResult: VerificationResult = imported
      ? Object.freeze({ ...input.result, claimKind: 'observation' })
      : input.result

    // Prepare artifact blobs atomically before committing DB rows.
    const stagedFiles: { tmpPath: string; finalPath: string; meta: VerificationArtifactMeta }[] = []
    let incomingBytes = 0
    for (const item of input.artifacts ?? []) {
      const rawBuf = Buffer.isBuffer(item.content)
        ? item.content
        : Buffer.from(item.content, 'utf8')
      const contentBuf =
        item.redacted === false
          ? rawBuf
          : Buffer.from(redactEvidenceText(rawBuf.toString('utf8')), 'utf8')
      if (contentBuf.length > maxArtifactBytes) {
        cleanupStaged(stagedFiles)
        return {
          ok: false,
          reason: `Artifact exceeds maxArtifactBytes (${contentBuf.length} > ${maxArtifactBytes}).`,
        }
      }
      incomingBytes += contentBuf.length
      if (currentArtifactBytes() + incomingBytes > maxTotalBytes) {
        cleanupStaged(stagedFiles)
        return {
          ok: false,
          reason: `Evidence store byte budget exceeded (${maxTotalBytes} bytes).`,
        }
      }
      const artifactId = item.artifactId ?? `art-${randomUUID()}`
      const digest = sha256(contentBuf)
      const finalPath = artifactBlobPath(artifactId)
      const tmpPath = `${finalPath}.${process.pid}.${randomUUID()}.tmp`
      fs.writeFileSync(tmpPath, contentBuf, { mode: 0o600 })
      const verified = readVerifiedFile(tmpPath, digest, contentBuf.length)
      if (!verified) {
        cleanupStaged(stagedFiles)
        return { ok: false, reason: 'Artifact digest verification failed before commit.' }
      }
      stagedFiles.push({
        tmpPath,
        finalPath,
        meta: Object.freeze({
          artifactId,
          resultId: normalizedResult.resultId,
          kind: item.kind,
          sha256: digest,
          byteLength: contentBuf.length,
          redacted: item.redacted !== false,
          state: 'available',
          createdAtMs: nowMs,
          ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
          pinned,
        }),
      })
    }

    const storedAt = new Date(nowMs).toISOString()
    const actor = input.scope.actor ?? 'host'
    const resultJson = JSON.stringify(normalizedResult)

    try {
      for (const staged of stagedFiles) {
        fs.renameSync(staged.tmpPath, staged.finalPath)
      }
      transact(() => {
        db.run(
          `INSERT OR REPLACE INTO verification_results (
            result_id, schema_version, worktree_scope, session_id, actor,
            imported, pinned, adapter_id, plan_id, input_manifest_hash,
            input_closure_hash, policy_hash, environment_selector_hash,
            toolchain_version, outcome, freshness, claim_kind,
            result_json, stored_at, stored_at_ms, expires_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          normalizedResult.resultId,
          TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
          input.scope.worktreeScope,
          input.scope.sessionId,
          actor,
          imported ? 1 : 0,
          pinned ? 1 : 0,
          normalizedResult.adapterId,
          normalizedResult.planId,
          normalizedResult.inputManifestHash,
          input.inputClosureHash ?? null,
          input.policyHash ?? null,
          input.environmentSelectorHash ?? null,
          normalizedResult.toolchainVersion,
          normalizedResult.outcome,
          normalizedResult.freshness,
          normalizedResult.claimKind,
          resultJson,
          storedAt,
          nowMs,
          expiresAtMs ?? null,
        )

        for (const staged of stagedFiles) {
          db.run(
            `INSERT OR REPLACE INTO verification_artifacts (
              artifact_id, result_id, worktree_scope, session_id, kind,
              sha256, byte_length, redacted, state, tombstone_reason,
              created_at_ms, expires_at_ms, pinned
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'available', NULL, ?, ?, ?)`,
            staged.meta.artifactId,
            staged.meta.resultId,
            input.scope.worktreeScope,
            input.scope.sessionId,
            staged.meta.kind,
            staged.meta.sha256,
            staged.meta.byteLength,
            staged.meta.redacted ? 1 : 0,
            staged.meta.createdAtMs,
            staged.meta.expiresAtMs ?? null,
            pinned ? 1 : 0,
          )
        }
      })
    } catch (error) {
      cleanupStaged(stagedFiles)
      return {
        ok: false,
        reason: error instanceof Error ? error.message : 'Failed to commit evidence record.',
      }
    }

    const record: StoredVerificationRecord = Object.freeze({
      schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
      storeSchemaVersion: VERIFICATION_STORE_SCHEMA_VERSION,
      worktreeScope: input.scope.worktreeScope,
      sessionId: input.scope.sessionId,
      actor,
      imported,
      pinned,
      ...(input.inputClosureHash ? { inputClosureHash: input.inputClosureHash } : {}),
      ...(input.policyHash ? { policyHash: input.policyHash } : {}),
      ...(input.environmentSelectorHash
        ? { environmentSelectorHash: input.environmentSelectorHash }
        : {}),
      result: normalizedResult,
      storedAt,
      storedAtMs: nowMs,
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      missingArtifacts: Object.freeze([]),
    })

    return {
      ok: true,
      record,
      artifacts: Object.freeze(stagedFiles.map((s) => s.meta)),
    }
  }

  const readAuthorized = (input: {
    resultId: string
    scope: VerificationAccessScope
    currentManifestHash?: string
    currentToolchainVersion?: string
    currentInputClosureHash?: string
    currentPolicyHash?: string
  }):
    | {
        ok: true
        record: StoredVerificationRecord
        effectiveFreshness: VerificationFreshness
        artifacts: readonly VerificationArtifactMeta[]
        downgradedForMissingArtifact: boolean
      }
    | {
        ok: false
        code: 'NOT_FOUND' | 'UNAUTHORIZED_SCOPE' | 'CORRUPT_RECORD' | 'EXPIRED'
        reason: string
      } => {
    const row = db
      .query(`SELECT * FROM verification_results WHERE result_id = ?`)
      .get(input.resultId) as Record<string, unknown> | undefined

    if (!row) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        reason: `Evidence record "${input.resultId}" not found.`,
      }
    }

    if (
      row.worktree_scope !== input.scope.worktreeScope ||
      row.session_id !== input.scope.sessionId
    ) {
      return {
        ok: false,
        code: 'UNAUTHORIZED_SCOPE',
        reason: 'Evidence result ID alone does not grant cross-worktree or cross-session access.',
      }
    }

    const nowMs = clock()
    const pinned = Number(row.pinned) === 1
    const expiresAtMs =
      row.expires_at_ms !== null && row.expires_at_ms !== undefined
        ? Number(row.expires_at_ms)
        : undefined
    if (!pinned && expiresAtMs !== undefined && nowMs > expiresAtMs) {
      return {
        ok: false,
        code: 'EXPIRED',
        reason: `Evidence record "${input.resultId}" has expired.`,
      }
    }

    let parsedResult: VerificationResult
    try {
      parsedResult = JSON.parse(String(row.result_json)) as VerificationResult
    } catch {
      return {
        ok: false,
        code: 'CORRUPT_RECORD',
        reason: 'Stored evidence JSON is unreadable.',
      }
    }

    if (!validateVerificationResult(parsedResult).ok) {
      return {
        ok: false,
        code: 'CORRUPT_RECORD',
        reason: 'Stored evidence record failed schema validation.',
      }
    }

    const artifactRows = db
      .query(
        `SELECT * FROM verification_artifacts WHERE result_id = ? ORDER BY created_at_ms ASC, artifact_id ASC`,
      )
      .all(input.resultId) as Record<string, unknown>[]

    const missingArtifacts: string[] = []
    const artifacts: VerificationArtifactMeta[] = artifactRows.map((a) => {
      const artifactId = String(a.artifact_id)
      const sha = String(a.sha256)
      const byteLength = Number(a.byte_length)
      let state = String(a.state) as VerificationArtifactMeta['state']
      if (state === 'available') {
        const verified = readVerifiedFile(artifactBlobPath(artifactId), sha, byteLength)
        if (!verified) {
          state = 'missing'
          missingArtifacts.push(artifactId)
        }
      } else {
        missingArtifacts.push(artifactId)
      }
      return Object.freeze({
        artifactId,
        resultId: String(a.result_id),
        kind: String(a.kind) as VerificationArtifactMeta['kind'],
        sha256: sha,
        byteLength,
        redacted: Number(a.redacted) === 1,
        state,
        ...(a.tombstone_reason ? { tombstoneReason: String(a.tombstone_reason) } : {}),
        createdAtMs: Number(a.created_at_ms),
        ...(a.expires_at_ms !== null && a.expires_at_ms !== undefined
          ? { expiresAtMs: Number(a.expires_at_ms) }
          : {}),
        pinned: Number(a.pinned) === 1,
      })
    })

    // Missing or tombstoned artifacts downgrade dependent passing claims.
    const downgradedForMissingArtifact = missingArtifacts.length > 0
    const effectiveResult: VerificationResult = downgradedForMissingArtifact
      ? Object.freeze({
          ...parsedResult,
          claimKind: 'observation',
          ...(parsedResult.outcome === 'pass' ? { outcome: 'inconclusive' as const } : {}),
          notice: parsedResult.notice
            ? `${parsedResult.notice} (Downgraded: missing/tombstoned artifact(s): ${missingArtifacts.join(', ')})`
            : `Downgraded: missing/tombstoned artifact(s): ${missingArtifacts.join(', ')}`,
        })
      : parsedResult

    const staleByManifest =
      input.currentManifestHash !== undefined &&
      parsedResult.inputManifestHash !== input.currentManifestHash
    const staleByToolchain =
      input.currentToolchainVersion !== undefined &&
      parsedResult.toolchainVersion !== input.currentToolchainVersion
    const staleByClosure =
      input.currentInputClosureHash !== undefined &&
      row.input_closure_hash !== input.currentInputClosureHash
    const staleByPolicy =
      input.currentPolicyHash !== undefined &&
      row.policy_hash !== input.currentPolicyHash

    const effectiveFreshness: VerificationFreshness =
      staleByManifest || staleByToolchain || staleByClosure || staleByPolicy
        ? 'stale'
        : parsedResult.freshness

    const record: StoredVerificationRecord = Object.freeze({
      schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
      storeSchemaVersion: VERIFICATION_STORE_SCHEMA_VERSION,
      worktreeScope: String(row.worktree_scope),
      sessionId: String(row.session_id),
      actor: String(row.actor),
      imported: Number(row.imported) === 1,
      pinned,
      ...(row.input_closure_hash ? { inputClosureHash: String(row.input_closure_hash) } : {}),
      ...(row.policy_hash ? { policyHash: String(row.policy_hash) } : {}),
      ...(row.environment_selector_hash
        ? { environmentSelectorHash: String(row.environment_selector_hash) }
        : {}),
      result: effectiveResult,
      storedAt: String(row.stored_at),
      storedAtMs: Number(row.stored_at_ms),
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      missingArtifacts: Object.freeze(missingArtifacts),
    })

    return {
      ok: true,
      record,
      effectiveFreshness,
      artifacts: Object.freeze(artifacts),
      downgradedForMissingArtifact,
    }
  }

  /**
   * Reuse a cached result only when the exact checked input closure, policy, and toolchain
   * match and freshness is not bypassed.
   */
  const lookupReusableResult = (input: {
    scope: VerificationAccessScope
    adapterId: string
    inputClosureHash: string
    policyHash: string
    toolchainVersion: string
    requireFresh?: boolean
  }): StoredVerificationRecord | undefined => {
    if (input.requireFresh) return undefined
    const row = db
      .query(
        `SELECT result_id FROM verification_results
         WHERE worktree_scope = ? AND session_id = ? AND adapter_id = ?
           AND input_closure_hash = ? AND policy_hash = ? AND toolchain_version = ?
           AND imported = 0
         ORDER BY stored_at_ms DESC LIMIT 1`,
      )
      .get(
        input.scope.worktreeScope,
        input.scope.sessionId,
        input.adapterId,
        input.inputClosureHash,
        input.policyHash,
        input.toolchainVersion,
      ) as { result_id: string } | undefined
    if (!row) return undefined
    const loaded = readAuthorized({
      resultId: row.result_id,
      scope: input.scope,
      currentInputClosureHash: input.inputClosureHash,
      currentPolicyHash: input.policyHash,
      currentToolchainVersion: input.toolchainVersion,
    })
    if (!loaded.ok || loaded.effectiveFreshness !== 'fresh' || loaded.downgradedForMissingArtifact) {
      return undefined
    }
    return loaded.record
  }

  /** Authorized bounded window read of a stored artifact payload. */
  const readArtifactWindow = (input: {
    artifactId: string
    scope: VerificationAccessScope
    offsetBytes?: number
    maxBytes?: number
  }):
    | {
        ok: true
        meta: VerificationArtifactMeta
        chunk: string
        offsetBytes: number
        returnedBytes: number
        totalBytes: number
        truncated: boolean
      }
    | {
        ok: false
        code: 'NOT_FOUND' | 'UNAUTHORIZED_SCOPE' | 'TOMBSTONED' | 'MISSING_BLOB' | 'INVALID_WINDOW'
        reason: string
      } => {
    const offsetBytes = input.offsetBytes ?? 0
    const maxBytes = input.maxBytes ?? DEFAULT_TRACE_WINDOW_BYTES
    if (
      !Number.isSafeInteger(offsetBytes) ||
      offsetBytes < 0 ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes <= 0 ||
      maxBytes > maxArtifactBytes
    ) {
      return { ok: false, code: 'INVALID_WINDOW', reason: 'Artifact window bounds are invalid.' }
    }

    const row = db
      .query(`SELECT * FROM verification_artifacts WHERE artifact_id = ?`)
      .get(input.artifactId) as Record<string, unknown> | undefined
    if (!row) {
      return { ok: false, code: 'NOT_FOUND', reason: `Artifact "${input.artifactId}" not found.` }
    }
    if (
      row.worktree_scope !== input.scope.worktreeScope ||
      row.session_id !== input.scope.sessionId
    ) {
      return {
        ok: false,
        code: 'UNAUTHORIZED_SCOPE',
        reason: 'Artifact ID alone does not grant cross-worktree or cross-session access.',
      }
    }
    if (row.state === 'tombstoned') {
      return {
        ok: false,
        code: 'TOMBSTONED',
        reason: `Artifact "${input.artifactId}" was tombstoned: ${String(row.tombstone_reason ?? 'retention')}.`,
      }
    }

    const expectedSha = String(row.sha256)
    const totalBytes = Number(row.byte_length)
    const bytes = readVerifiedFile(artifactBlobPath(input.artifactId), expectedSha, totalBytes)
    if (!bytes) {
      return {
        ok: false,
        code: 'MISSING_BLOB',
        reason: `Artifact blob for "${input.artifactId}" is missing or failed integrity verification.`,
      }
    }

    const slice = bytes.subarray(offsetBytes, offsetBytes + maxBytes)
    const meta: VerificationArtifactMeta = Object.freeze({
      artifactId: String(row.artifact_id),
      resultId: String(row.result_id),
      kind: String(row.kind) as VerificationArtifactMeta['kind'],
      sha256: expectedSha,
      byteLength: totalBytes,
      redacted: Number(row.redacted) === 1,
      state: 'available',
      createdAtMs: Number(row.created_at_ms),
      ...(row.expires_at_ms !== null && row.expires_at_ms !== undefined
        ? { expiresAtMs: Number(row.expires_at_ms) }
        : {}),
      pinned: Number(row.pinned) === 1,
    })

    return {
      ok: true,
      meta,
      chunk: slice.toString('utf8'),
      offsetBytes,
      returnedBytes: slice.length,
      totalBytes,
      truncated: offsetBytes + slice.length < totalBytes,
    }
  }

  /** Replace an artifact blob with an explicit tombstone while retaining the historical record. */
  const tombstoneArtifact = (input: {
    artifactId: string
    scope: VerificationAccessScope
    reason: string
  }): { ok: true } | { ok: false; reason: string } => {
    const row = db
      .query(`SELECT worktree_scope, session_id, pinned FROM verification_artifacts WHERE artifact_id = ?`)
      .get(input.artifactId) as Record<string, unknown> | undefined
    if (!row) return { ok: false, reason: `Artifact "${input.artifactId}" not found.` }
    if (
      row.worktree_scope !== input.scope.worktreeScope ||
      row.session_id !== input.scope.sessionId
    ) {
      return { ok: false, reason: 'Unauthorized scope for artifact tombstoning.' }
    }
    transact(() => {
      db.run(
        `UPDATE verification_artifacts SET state = 'tombstoned', tombstone_reason = ?, pinned = 0 WHERE artifact_id = ?`,
        input.reason,
        input.artifactId,
      )
    })
    try {
      fs.rmSync(artifactBlobPath(input.artifactId), { force: true })
    } catch {
      /* file may already be gone */
    }
    return { ok: true }
  }

  const setPinned = (input: {
    resultId: string
    scope: VerificationAccessScope
    pinned: boolean
  }): { ok: true } | { ok: false; reason: string } => {
    const row = db
      .query(`SELECT worktree_scope, session_id FROM verification_results WHERE result_id = ?`)
      .get(input.resultId) as Record<string, unknown> | undefined
    if (!row) return { ok: false, reason: `Evidence record "${input.resultId}" not found.` }
    if (
      row.worktree_scope !== input.scope.worktreeScope ||
      row.session_id !== input.scope.sessionId
    ) {
      return { ok: false, reason: 'Unauthorized scope for pinning evidence.' }
    }
    const expiresAtMs = input.pinned ? null : clock() + defaultTtlMs
    transact(() => {
      db.run(
        `UPDATE verification_results SET pinned = ?, expires_at_ms = ? WHERE result_id = ?`,
        input.pinned ? 1 : 0,
        expiresAtMs,
        input.resultId,
      )
      db.run(
        `UPDATE verification_artifacts SET pinned = ?, expires_at_ms = ? WHERE result_id = ?`,
        input.pinned ? 1 : 0,
        expiresAtMs,
        input.resultId,
      )
    })
    return { ok: true }
  }

  const deleteResult = (input: {
    resultId: string
    scope: VerificationAccessScope
  }): { ok: true } | { ok: false; reason: string } => {
    const row = db
      .query(`SELECT worktree_scope, session_id FROM verification_results WHERE result_id = ?`)
      .get(input.resultId) as Record<string, unknown> | undefined
    if (!row) return { ok: false, reason: `Evidence record "${input.resultId}" not found.` }
    if (
      row.worktree_scope !== input.scope.worktreeScope ||
      row.session_id !== input.scope.sessionId
    ) {
      return { ok: false, reason: 'Unauthorized scope for deleting evidence.' }
    }
    const artifactRows = db
      .query(`SELECT artifact_id FROM verification_artifacts WHERE result_id = ?`)
      .all(input.resultId) as { artifact_id: string }[]
    transact(() => {
      db.run(`DELETE FROM verification_artifacts WHERE result_id = ?`, input.resultId)
      db.run(`DELETE FROM verification_results WHERE result_id = ?`, input.resultId)
    })
    for (const a of artifactRows) {
      try {
        fs.rmSync(artifactBlobPath(a.artifact_id), { force: true })
      } catch {
        /* best-effort blob removal */
      }
    }
    return { ok: true }
  }

  /** Ordered event writer & reader for bounded verification timelines. */
  const appendEvent = (input: {
    scope: VerificationAccessScope
    runId: string
    resultId?: string
    kind: string
    payload: Readonly<Record<string, unknown>>
  }): StoredVerificationEvent => {
    const nowMs = clock()
    const eventId = `evt-${randomUUID()}`
    const redactedPayload = redactEvidencePayload(input.payload) as Readonly<
      Record<string, unknown>
    >
    const payloadJson = JSON.stringify(redactedPayload)
    const seq = transact(() => {
      const row = db
        .query(`SELECT COALESCE(MAX(seq), 0) AS max_seq FROM verification_events WHERE run_id = ?`)
        .get(input.runId) as { max_seq: number } | undefined
      const nextSeq = Number(row?.max_seq ?? 0) + 1
      db.run(
        `INSERT INTO verification_events (
          event_id, run_id, seq, worktree_scope, session_id, result_id,
          kind, timestamp_ms, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        eventId,
        input.runId,
        nextSeq,
        input.scope.worktreeScope,
        input.scope.sessionId,
        input.resultId ?? null,
        input.kind,
        nowMs,
        payloadJson,
      )
      return nextSeq
    })
    return Object.freeze({
      seq,
      eventId,
      runId: input.runId,
      ...(input.resultId ? { resultId: input.resultId } : {}),
      kind: input.kind,
      timestampMs: nowMs,
      payload: Object.freeze(redactedPayload),
    })
  }

  const readEvents = (input: {
    scope: VerificationAccessScope
    runId: string
    afterSeq?: number
    limit?: number
  }): Readonly<{
    events: readonly StoredVerificationEvent[]
    hasMore: boolean
    lastSeq: number
  }> => {
    const afterSeq = Math.max(0, input.afterSeq ?? 0)
    const limit = Math.min(Math.max(1, input.limit ?? 100), 1000)
    const rows = db
      .query(
        `SELECT seq, event_id, run_id, result_id, kind, timestamp_ms, payload_json
         FROM verification_events
         WHERE run_id = ? AND worktree_scope = ? AND session_id = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(
        input.runId,
        input.scope.worktreeScope,
        input.scope.sessionId,
        afterSeq,
        limit + 1,
      ) as Record<string, unknown>[]

    const hasMore = rows.length > limit
    const slice = hasMore ? rows.slice(0, limit) : rows
    const events: StoredVerificationEvent[] = slice.map((r) =>
      Object.freeze({
        seq: Number(r.seq),
        eventId: String(r.event_id),
        runId: String(r.run_id),
        ...(r.result_id ? { resultId: String(r.result_id) } : {}),
        kind: String(r.kind),
        timestampMs: Number(r.timestamp_ms),
        payload: Object.freeze(JSON.parse(String(r.payload_json)) as Record<string, unknown>),
      }),
    )
    const lastSeq = events.length > 0 ? events[events.length - 1]!.seq : afterSeq
    return Object.freeze({ events: Object.freeze(events), hasMore, lastSeq })
  }

  /** Build a redacted export preview without leaking raw artifact payloads or credentials. */
  const previewExport = (input: {
    resultId: string
    scope: VerificationAccessScope
    currentManifestHash?: string
    currentToolchainVersion?: string
  }): { ok: true; preview: EvidenceExportPreview } | { ok: false; reason: string } => {
    const read = readAuthorized(input)
    if (!read.ok) return { ok: false, reason: read.reason }
    const { record, effectiveFreshness, artifacts } = read
    return {
      ok: true,
      preview: Object.freeze({
        resultId: record.result.resultId,
        adapterId: record.result.adapterId,
        outcome: record.result.outcome,
        effectiveFreshness,
        claimKind: record.result.claimKind,
        imported: record.imported,
        redacted: true,
        artifactDigests: Object.freeze(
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
        summary: redactEvidenceText(
          `${record.result.adapterId}: ${record.result.outcome} (${effectiveFreshness}, ${record.result.claimKind})${record.result.notice ? ` — ${record.result.notice}` : ''}`,
        ),
      }),
    }
  }

  /** Record a directed, acyclic lineage edge (parent -> child) within a worktree/session scope. */
  const recordLineageEdge = (input: {
    scope: VerificationAccessScope
    parentId: string
    childId: string
    relation: string
    pinned?: boolean
    ttlMs?: number
  }): { ok: true; edge: EvidenceLineageEdge } | { ok: false; reason: string } => {
    if (!input.scope.worktreeScope || !input.scope.sessionId) {
      return { ok: false, reason: 'Worktree scope and sessionId are required for lineage edges.' }
    }
    if (!input.parentId || !input.childId || !input.relation) {
      return { ok: false, reason: 'parentId, childId, and relation are required.' }
    }
    if (input.parentId === input.childId) {
      return { ok: false, reason: 'Self-referential lineage edge is rejected.' }
    }

    const nowMs = clock()
    // Cycle check: reject if childId is already an ancestor of parentId.
    const existingAncestors = queryAncestry({
      entityId: input.parentId,
      scope: input.scope,
      maxDepth: 128,
    })
    if (existingAncestors.some((hop) => hop.entityId === input.childId)) {
      return {
        ok: false,
        reason: `Lineage edge "${input.parentId}" -> "${input.childId}" would create a cycle.`,
      }
    }

    const pinned = Boolean(input.pinned)
    const ttlMs = input.ttlMs ?? defaultTtlMs
    const expiresAtMs = pinned ? undefined : nowMs + ttlMs
    const edgeId = `lin-${sha256(`${input.scope.worktreeScope}\0${input.scope.sessionId}\0${input.parentId}\0${input.childId}\0${input.relation}`).slice(0, 32)}`

    transact(() => {
      db.run(
        `INSERT OR REPLACE INTO verification_lineage (
          edge_id, parent_id, child_id, relation, worktree_scope, session_id,
          created_at_ms, expires_at_ms, pinned
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        edgeId,
        input.parentId,
        input.childId,
        input.relation,
        input.scope.worktreeScope,
        input.scope.sessionId,
        nowMs,
        expiresAtMs ?? null,
        pinned ? 1 : 0,
      )
    })

    return {
      ok: true,
      edge: Object.freeze({
        edgeId,
        parentId: input.parentId,
        childId: input.childId,
        relation: input.relation,
        createdAtMs: nowMs,
        ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
        pinned,
      }),
    }
  }

  /**
   * Recursive SQLite CTE ancestry traversal returning all non-expired ancestors
   * of `entityId` in deterministic (depth ASC, entityId ASC) order.
   */
  const queryAncestry = (input: {
    entityId: string
    scope: VerificationAccessScope
    maxDepth?: number
  }): readonly EvidenceAncestryHop[] => {
    const maxDepth = Math.min(Math.max(1, input.maxDepth ?? 64), 256)
    const nowMs = clock()
    const rows = db
      .query(
        `WITH RECURSIVE ancestry(entity_id, via_child_id, relation, depth) AS (
          SELECT parent_id, child_id, relation, 1
          FROM verification_lineage
          WHERE child_id = ?
            AND worktree_scope = ?
            AND session_id = ?
            AND (pinned = 1 OR expires_at_ms IS NULL OR expires_at_ms > ?)
          UNION ALL
          SELECT l.parent_id, l.child_id, l.relation, a.depth + 1
          FROM verification_lineage l
          JOIN ancestry a ON l.child_id = a.entity_id
          WHERE a.depth < ?
            AND l.worktree_scope = ?
            AND l.session_id = ?
            AND (l.pinned = 1 OR l.expires_at_ms IS NULL OR l.expires_at_ms > ?)
        )
        SELECT entity_id, via_child_id, relation, MIN(depth) AS depth
        FROM ancestry
        GROUP BY entity_id, via_child_id, relation
        ORDER BY depth ASC, entity_id ASC, via_child_id ASC`,
      )
      .all(
        input.entityId,
        input.scope.worktreeScope,
        input.scope.sessionId,
        nowMs,
        maxDepth,
        input.scope.worktreeScope,
        input.scope.sessionId,
        nowMs,
      ) as Record<string, unknown>[]

    return Object.freeze(
      rows.map((r) =>
        Object.freeze({
          entityId: String(r.entity_id),
          viaChildId: String(r.via_child_id),
          relation: String(r.relation),
          depth: Number(r.depth),
        }),
      ),
    )
  }

  /** List bounded, scope-authorized summary records without reading raw artifacts. */
  const listRecords = (input: {
    scope: VerificationAccessScope
    limit?: number
  }): readonly StoredVerificationRecord[] => {
    const limit = Math.min(Math.max(1, input.limit ?? 50), 200)
    const nowMs = clock()
    const rows = db
      .query(
        `SELECT result_id FROM verification_results
         WHERE worktree_scope = ? AND session_id = ?
           AND (pinned = 1 OR expires_at_ms IS NULL OR expires_at_ms > ?)
         ORDER BY stored_at_ms DESC, result_id ASC
         LIMIT ?`,
      )
      .all(input.scope.worktreeScope, input.scope.sessionId, nowMs, limit) as {
      result_id: string
    }[]
    const records: StoredVerificationRecord[] = []
    for (const row of rows) {
      const read = readAuthorized({ resultId: row.result_id, scope: input.scope })
      if (read.ok) records.push(read.record)
    }
    return Object.freeze(records)
  }

  /**
   * Sweep expired non-pinned records/artifacts, tombstone expired blobs, and clean orphan files
   * left behind by interrupted writes or crashes.
   */
  const runMaintenance = (): EvidenceStoreMaintenanceReport => {
    const nowMs = clock()
    let expiredResults = 0
    let expiredLineageEdges = 0
    let tombstonedArtifacts = 0
    let removedOrphanFiles = 0
    let repairedRows = 0

    // 1. Tombstone expired non-pinned artifacts and remove their blobs.
    const expiredArtifactRows = db
      .query(
        `SELECT artifact_id FROM verification_artifacts
         WHERE state = 'available' AND pinned = 0 AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?`,
      )
      .all(nowMs) as { artifact_id: string }[]

    transact(() => {
      for (const a of expiredArtifactRows) {
        db.run(
          `UPDATE verification_artifacts SET state = 'tombstoned', tombstone_reason = 'ttl-expired' WHERE artifact_id = ?`,
          a.artifact_id,
        )
        tombstonedArtifacts++
      }

      // 2. Delete expired non-pinned results and lineage edges.
      const deleted = db.run(
        `DELETE FROM verification_results
         WHERE pinned = 0 AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?`,
        nowMs,
      )
      expiredResults = deleted.changes

      const deletedLineage = db.run(
        `DELETE FROM verification_lineage
         WHERE pinned = 0 AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?`,
        nowMs,
      )
      expiredLineageEdges = deletedLineage.changes

      // 3. Repair any artifact rows whose parent result was removed.
      const repaired = db.run(
        `DELETE FROM verification_artifacts
         WHERE result_id NOT IN (SELECT result_id FROM verification_results)`,
      )
      repairedRows = repaired.changes
    })

    for (const a of expiredArtifactRows) {
      try {
        fs.rmSync(artifactBlobPath(a.artifact_id), { force: true })
      } catch {
        /* ignore */
      }
    }

    // 4. Clean orphan blob files and leftover .tmp files in blobsDir.
    const knownFilenames = new Set(
      (
        db
          .query(`SELECT artifact_id FROM verification_artifacts WHERE state = 'available'`)
          .all() as { artifact_id: string }[]
      ).map((r) => safeArtifactFilename(r.artifact_id)),
    )
    for (const entry of fs.readdirSync(blobsDir)) {
      if (!knownFilenames.has(entry)) {
        try {
          fs.rmSync(path.join(blobsDir, entry), { force: true })
          removedOrphanFiles++
        } catch {
          /* ignore */
        }
      }
    }

    return Object.freeze({
      expiredResults,
      expiredLineageEdges,
      tombstonedArtifacts,
      removedOrphanFiles,
      repairedRows,
    })
  }

  const close = () => {
    db.close()
  }

  return Object.freeze({
    save,
    readAuthorized,
    listRecords,
    lookupReusableResult,
    readArtifactWindow,
    tombstoneArtifact,
    setPinned,
    deleteResult,
    recordLineageEdge,
    queryAncestry,
    appendEvent,
    readEvents,
    previewExport,
    runMaintenance,
    close,
  })
}

function cleanupStaged(staged: readonly { tmpPath: string }[]) {
  for (const item of staged) {
    try {
      fs.rmSync(item.tmpPath, { force: true })
    } catch {
      /* ignore */
    }
  }
}

function migrateSchema(db: SqliteDb) {
  db.run(`
    CREATE TABLE IF NOT EXISTS verification_store_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS verification_results (
      result_id TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL,
      worktree_scope TEXT NOT NULL,
      session_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      imported INTEGER NOT NULL CHECK(imported IN (0, 1)),
      pinned INTEGER NOT NULL CHECK(pinned IN (0, 1)),
      adapter_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      input_manifest_hash TEXT NOT NULL,
      input_closure_hash TEXT,
      policy_hash TEXT,
      environment_selector_hash TEXT,
      toolchain_version TEXT NOT NULL,
      outcome TEXT NOT NULL,
      freshness TEXT NOT NULL,
      claim_kind TEXT NOT NULL,
      result_json TEXT NOT NULL,
      stored_at TEXT NOT NULL,
      stored_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_verification_results_reuse
      ON verification_results (worktree_scope, session_id, adapter_id, input_closure_hash, policy_hash, toolchain_version);

    CREATE TABLE IF NOT EXISTS verification_artifacts (
      artifact_id TEXT PRIMARY KEY,
      result_id TEXT NOT NULL,
      worktree_scope TEXT NOT NULL,
      session_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      byte_length INTEGER NOT NULL,
      redacted INTEGER NOT NULL CHECK(redacted IN (0, 1)),
      state TEXT NOT NULL CHECK(state IN ('available', 'tombstoned', 'missing')),
      tombstone_reason TEXT,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER,
      pinned INTEGER NOT NULL CHECK(pinned IN (0, 1))
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_verification_artifacts_result
      ON verification_artifacts (result_id);

    CREATE TABLE IF NOT EXISTS verification_events (
      event_id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      worktree_scope TEXT NOT NULL,
      session_id TEXT NOT NULL,
      result_id TEXT,
      kind TEXT NOT NULL,
      timestamp_ms INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      UNIQUE(run_id, seq)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_verification_events_run
      ON verification_events (run_id, worktree_scope, session_id, seq);

    CREATE TABLE IF NOT EXISTS verification_lineage (
      edge_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL,
      child_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      worktree_scope TEXT NOT NULL,
      session_id TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER,
      pinned INTEGER NOT NULL CHECK(pinned IN (0, 1))
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_verification_lineage_child
      ON verification_lineage (child_id, worktree_scope, session_id);
  `)

  const existing = db
    .query(`SELECT value FROM verification_store_meta WHERE key = 'schema_version'`)
    .get() as { value: string } | undefined
  if (!existing) {
    db.run(
      `INSERT INTO verification_store_meta (key, value) VALUES ('schema_version', ?)`,
      String(VERIFICATION_STORE_SCHEMA_VERSION),
    )
  } else if (Number(existing.value) > VERIFICATION_STORE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported verification store schema version ${existing.value} (supported <= ${VERIFICATION_STORE_SCHEMA_VERSION}).`,
    )
  } else if (Number(existing.value) < VERIFICATION_STORE_SCHEMA_VERSION) {
    db.run(
      `UPDATE verification_store_meta SET value = ? WHERE key = 'schema_version'`,
      String(VERIFICATION_STORE_SCHEMA_VERSION),
    )
  }
}
