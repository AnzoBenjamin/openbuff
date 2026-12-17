//! Atomic generation publication, reader pin registry, crash/corruption
//! recovery, and pin-aware garbage collection (`N2`).

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::Path;

pub const PUBLICATION_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS worktree_heads (
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (repository_id, worktree_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS generations (
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  parent_generation INTEGER NOT NULL,
  epoch INTEGER NOT NULL,
  journal_cursor INTEGER NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  valid INTEGER NOT NULL DEFAULT 1,
  published_at_ms INTEGER NOT NULL,
  PRIMARY KEY (repository_id, worktree_id, generation)
);

CREATE TABLE IF NOT EXISTS worktree_query_rebuilds (
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  restored_generation INTEGER NOT NULL,
  invalidated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (repository_id, worktree_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS committed_operations (
  operation_id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  result_json TEXT NOT NULL,
  committed_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS committed_operations_generation
  ON committed_operations(repository_id, worktree_id, generation);

CREATE TABLE IF NOT EXISTS staged_objects (
  object_sha256 TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  byte_len INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS generation_objects (
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  object_sha256 TEXT NOT NULL,
  PRIMARY KEY (repository_id, worktree_id, generation, object_sha256)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS repair_holds (
  hold_id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS corrupt_quarantine (
  quarantine_id TEXT PRIMARY KEY,
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  reason TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  quarantined_at_ms INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS corrupt_quarantine_generation
  ON corrupt_quarantine(repository_id, worktree_id, generation);
";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct VectorCoverageSummary {
    pub enabled: bool,
    pub model_fingerprint: Option<String>,
    pub indexed_chunks: usize,
    pub total_eligible_chunks: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileCoverage {
    pub max_files: usize,
    pub skipped_files: usize,
    pub skipped_prefixes: Vec<String>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GenerationManifest {
    pub schema: u32,
    pub repository_id: String,
    pub worktree_id: String,
    pub generation: i64,
    pub parent_generation: i64,
    pub epoch: i64,
    pub source_digest: String,
    pub retrieval_digest: String,
    pub policy_hash: String,
    pub producer_hashes: BTreeMap<String, String>,
    pub journal_cursor: u64,
    pub unresolved_gaps: Vec<String>,
    pub segment_checksums: BTreeMap<String, String>,
    pub vector_coverage: VectorCoverageSummary,
    // Preserve the checksums of generations written before file budgets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage: Option<FileCoverage>,
    pub published_at_ms: i64,
}

impl GenerationManifest {
    pub fn compute_sha256(&self) -> Result<String, String> {
        let canonical = serde_json::to_vec(self).map_err(|e| e.to_string())?;
        let mut h = Sha256::new();
        h.update(&canonical);
        Ok(hex_lower(&h.finalize()))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PublicationOutcome {
    pub committed: bool,
    pub idempotent_replay: bool,
    pub generation: i64,
    pub epoch: i64,
    pub journal_cursor: u64,
    pub manifest_sha256: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReaderPin {
    pub handle_id: String,
    pub client_id: String,
    pub repository_id: String,
    pub worktree_id: String,
    pub generation: i64,
    pub expires_at_ms: i64,
}

#[derive(Debug, Default)]
pub struct ReaderPinRegistry {
    pins: BTreeMap<String, ReaderPin>,
    next_id: u64,
}

impl ReaderPinRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn pin(
        &mut self,
        client_id: &str,
        repository_id: &str,
        worktree_id: &str,
        generation: i64,
        now_ms: i64,
        ttl_ms: i64,
    ) -> ReaderPin {
        self.next_id += 1;
        let handle_id = format!("genpin-{}-{}", self.next_id, generation);
        let pin = ReaderPin {
            handle_id: handle_id.clone(),
            client_id: client_id.to_string(),
            repository_id: repository_id.to_string(),
            worktree_id: worktree_id.to_string(),
            generation,
            expires_at_ms: now_ms.saturating_add(ttl_ms.max(1_000)),
        };
        self.pins.insert(handle_id, pin.clone());
        pin
    }

    pub fn get_live(&self, handle_id: &str, now_ms: i64) -> Option<&ReaderPin> {
        self.pins
            .get(handle_id)
            .filter(|p| p.expires_at_ms > now_ms)
    }

    pub fn release(&mut self, handle_id: &str) -> bool {
        self.pins.remove(handle_id).is_some()
    }

    pub fn expire_idle(&mut self, now_ms: i64) -> usize {
        let before = self.pins.len();
        self.pins.retain(|_, p| p.expires_at_ms > now_ms);
        before - self.pins.len()
    }

    pub fn active_pinned_generations(&self, now_ms: i64) -> BTreeSet<(String, String, i64)> {
        self.pins
            .values()
            .filter(|p| p.expires_at_ms > now_ms)
            .map(|p| (p.repository_id.clone(), p.worktree_id.clone(), p.generation))
            .collect()
    }
}

pub fn ensure_publication_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(PUBLICATION_SCHEMA)
        .map_err(|e| e.to_string())
}

/// Writes an immutable content-addressed artifact to `objects_dir` and calls
/// `sync_all()` on both the file and its containing directory.
pub fn write_synced_artifact(
    conn: &Connection,
    objects_dir: &Path,
    kind: &str,
    bytes: &[u8],
    now_ms: i64,
) -> Result<String, String> {
    std::fs::create_dir_all(objects_dir).map_err(|e| e.to_string())?;
    let mut h = Sha256::new();
    h.update(bytes);
    let sha = hex_lower(&h.finalize());
    let final_path = objects_dir.join(&sha);
    if !final_path.exists() {
        let tmp_path = objects_dir.join(format!(".{sha}.tmp-{}-{}", std::process::id(), now_ms));
        {
            let mut f = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&tmp_path)
                .map_err(|e| e.to_string())?;
            f.write_all(bytes).map_err(|e| e.to_string())?;
            f.sync_all().map_err(|e| e.to_string())?;
        }
        std::fs::rename(&tmp_path, &final_path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            e.to_string()
        })?;
        #[cfg(unix)]
        {
            if let Ok(dir_file) = File::open(objects_dir) {
                let _ = dir_file.sync_all();
            }
        }
    }
    conn.execute(
        "INSERT OR IGNORE INTO staged_objects (object_sha256, kind, byte_len, created_at_ms)
         VALUES (?1, ?2, ?3, ?4)",
        params![sha, kind, bytes.len() as i64, now_ms],
    )
    .map_err(|e| e.to_string())?;
    Ok(sha)
}

#[allow(clippy::too_many_arguments)]
pub fn publish_generation(
    conn: &mut Connection,
    operation_id: &str,
    expected_generation: i64,
    expected_epoch: i64,
    manifest: GenerationManifest,
    referenced_objects: &[String],
    cleared_gaps: &[String],
    now_ms: i64,
) -> Result<PublicationOutcome, String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;

    let result = publish_in_transaction(
        &tx,
        operation_id,
        expected_generation,
        expected_epoch,
        manifest,
        referenced_objects,
        cleared_gaps,
        now_ms,
    )?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(result)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn publish_in_transaction(
    tx: &rusqlite::Transaction<'_>,
    operation_id: &str,
    expected_generation: i64,
    expected_epoch: i64,
    mut manifest: GenerationManifest,
    referenced_objects: &[String],
    cleared_gaps: &[String],
    now_ms: i64,
) -> Result<PublicationOutcome, String> {
    let payload = serde_json::to_vec(&(
        expected_generation,
        expected_epoch,
        &manifest,
        referenced_objects,
        cleared_gaps,
    ))
    .map_err(|e| e.to_string())?;
    let request_hash = hex_lower(&Sha256::digest(payload));
    if let Some(existing_json) = tx
        .query_row(
            "SELECT result_json FROM committed_operations WHERE operation_id=?1",
            params![operation_id],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
    {
        let saved: serde_json::Value =
            serde_json::from_str(&existing_json).map_err(|e| e.to_string())?;
        if saved["requestHash"].as_str() != Some(&request_hash) {
            return Err("operationId reused with different publication request".into());
        }
        let mut prev: PublicationOutcome =
            serde_json::from_str(&existing_json).map_err(|e| e.to_string())?;
        prev.idempotent_replay = true;
        return Ok(prev);
    }

    let current: Option<(i64, i64)> = tx
        .query_row(
            "SELECT generation, epoch FROM worktree_heads
             WHERE repository_id=?1 AND worktree_id=?2",
            params![manifest.repository_id, manifest.worktree_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let (curr_gen, curr_epoch) = current.unwrap_or((0, expected_epoch));
    if curr_gen != expected_generation || curr_epoch != expected_epoch {
        return Ok(PublicationOutcome {
            committed: false,
            idempotent_replay: false,
            generation: curr_gen,
            epoch: curr_epoch,
            journal_cursor: manifest.journal_cursor,
            manifest_sha256: String::new(),
            reason: format!(
                "CAS head conflict: expected gen={} epoch={}, found gen={} epoch={}",
                expected_generation, expected_epoch, curr_gen, curr_epoch
            ),
        });
    }

    // Account for durable pending_retries: cap cursor below any unresolved retry path!
    let min_retry_seq: Option<i64> = tx
        .query_row(
            "SELECT MIN(min_seq) FROM pending_retries
             WHERE repository_id=?1 AND worktree_id=?2",
            params![manifest.repository_id, manifest.worktree_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .flatten();
    if let Some(min_seq) = min_retry_seq {
        let cap = (min_seq.saturating_sub(1)).max(0) as u64;
        if manifest.journal_cursor > cap {
            manifest.journal_cursor = cap;
        }
    }

    // Recovery can rewind the head while retaining quarantined generations and
    // their receipts. CAS still compares with that head, but an identity must
    // never be reused anywhere in the retained publication history.
    let historical_max: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(generation), 0) FROM (
               SELECT MAX(generation) AS generation FROM generations WHERE repository_id=?1 AND worktree_id=?2
               UNION ALL
               SELECT MAX(generation) FROM corrupt_quarantine WHERE repository_id=?1 AND worktree_id=?2
               UNION ALL
               SELECT MAX(generation) FROM committed_operations WHERE repository_id=?1 AND worktree_id=?2
             )",
            params![manifest.repository_id, manifest.worktree_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let next_gen = historical_max
        .max(curr_gen)
        .checked_add(1)
        .ok_or("Generation identity exhausted")?;
    manifest.parent_generation = curr_gen;
    manifest.generation = next_gen;
    manifest.epoch = expected_epoch;
    manifest.published_at_ms = now_ms;
    let manifest_sha256 = manifest.compute_sha256()?;
    let manifest_json = serde_json::to_string(&manifest).map_err(|e| e.to_string())?;

    tx.execute(
        "INSERT INTO generations (
           repository_id, worktree_id, generation, parent_generation, epoch,
           journal_cursor, manifest_sha256, manifest_json, valid, published_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9)",
        params![
            manifest.repository_id,
            manifest.worktree_id,
            next_gen,
            curr_gen,
            expected_epoch,
            manifest.journal_cursor as i64,
            manifest_sha256,
            manifest_json,
            now_ms
        ],
    )
    .map_err(|e| e.to_string())?;

    for obj in referenced_objects {
        tx.execute(
            "INSERT OR IGNORE INTO generation_objects (repository_id, worktree_id, generation, object_sha256)
             VALUES (?1, ?2, ?3, ?4)",
            params![manifest.repository_id, manifest.worktree_id, next_gen, obj],
        )
        .map_err(|e| e.to_string())?;
    }

    tx.execute(
        "INSERT INTO worktree_heads (repository_id, worktree_id, generation, epoch, manifest_sha256, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(repository_id, worktree_id) DO UPDATE SET
           generation=excluded.generation,
           epoch=excluded.epoch,
           manifest_sha256=excluded.manifest_sha256,
           updated_at_ms=excluded.updated_at_ms",
        params![
            manifest.repository_id,
            manifest.worktree_id,
            next_gen,
            expected_epoch,
            manifest_sha256,
            now_ms
        ],
    )
    .map_err(|e| e.to_string())?;

    // Advance journal checkpoint without discarding newer journal events (seq > cursor)!
    tx.execute(
        "INSERT INTO journal_state (repository_id, worktree_id, next_seq, committed_cursor, dropped_events)
         VALUES (?1, ?2, ?3, ?3, 0)
         ON CONFLICT(repository_id, worktree_id) DO UPDATE SET
           committed_cursor = MAX(journal_state.committed_cursor, excluded.committed_cursor),
           next_seq = MAX(journal_state.next_seq, excluded.next_seq)",
        params![
            manifest.repository_id,
            manifest.worktree_id,
            manifest.journal_cursor as i64
        ],
    )
    .map_err(|e| e.to_string())?;

    tx.execute(
        "DELETE FROM journal_events
         WHERE repository_id=?1 AND worktree_id=?2 AND seq <= ?3",
        params![
            manifest.repository_id,
            manifest.worktree_id,
            manifest.journal_cursor as i64
        ],
    )
    .map_err(|e| e.to_string())?;

    for gap in cleared_gaps {
        tx.execute(
            "DELETE FROM journal_gaps WHERE repository_id=?1 AND worktree_id=?2 AND scope_path=?3 AND recorded_seq<=?4",
            params![manifest.repository_id, manifest.worktree_id, gap, manifest.journal_cursor as i64],
        )
        .map_err(|e| e.to_string())?;
    }

    // Only a source reconciliation covering the root may make invalidated
    // projections visible again. Vector/precise-only publications cannot do so.
    if cleared_gaps.iter().any(|scope| scope == ".") && min_retry_seq.is_none() {
        tx.execute(
            "DELETE FROM worktree_query_rebuilds WHERE repository_id=?1 AND worktree_id=?2",
            params![manifest.repository_id, manifest.worktree_id],
        )
        .map_err(|e| e.to_string())?;
    }

    let outcome = PublicationOutcome {
        committed: true,
        idempotent_replay: false,
        generation: next_gen,
        epoch: expected_epoch,
        journal_cursor: manifest.journal_cursor,
        manifest_sha256,
        reason: "Published complete generation atomically.".into(),
    };
    let mut receipt = serde_json::to_value(&outcome).map_err(|e| e.to_string())?;
    receipt["requestHash"] = request_hash.into();
    let outcome_json = receipt.to_string();
    tx.execute(
        "INSERT INTO committed_operations (operation_id, repository_id, worktree_id, generation, result_json, committed_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            operation_id,
            manifest.repository_id,
            manifest.worktree_id,
            next_gen,
            outcome_json,
            now_ms
        ],
    )
    .map_err(|e| e.to_string())?;

    Ok(outcome)
}

/// A recovered manifest remains the CAS publication head, but the mutable query
/// projections cannot be attributed to it until a full reconciliation commits.
pub fn query_state_needs_rebuild(
    conn: &Connection,
    repository_id: &str,
    worktree_id: &str,
) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM worktree_query_rebuilds WHERE repository_id=?1 AND worktree_id=?2)",
        params![repository_id, worktree_id],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

pub fn read_head_manifest(
    conn: &Connection,
    repository_id: &str,
    worktree_id: &str,
) -> Result<Option<GenerationManifest>, String> {
    if query_state_needs_rebuild(conn, repository_id, worktree_id)? {
        return Ok(None);
    }
    read_publication_head_manifest(conn, repository_id, worktree_id)
}

/// Source reconciliation alone uses this head to preserve CAS and ancestry
/// while rebuilding query projections hidden by `read_head_manifest`.
pub fn read_publication_head_manifest(
    conn: &Connection,
    repository_id: &str,
    worktree_id: &str,
) -> Result<Option<GenerationManifest>, String> {
    let row: Option<String> = conn
        .query_row(
            "SELECT g.manifest_json
             FROM worktree_heads h
             JOIN generations g
               ON g.repository_id = h.repository_id
              AND g.worktree_id = h.worktree_id
              AND g.generation = h.generation
             WHERE h.repository_id=?1 AND h.worktree_id=?2 AND g.valid=1",
            params![repository_id, worktree_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match row {
        None => Ok(None),
        Some(raw) => serde_json::from_str::<GenerationManifest>(&raw)
            .map(Some)
            .map_err(|e| e.to_string()),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryReport {
    pub restored_generation: i64,
    pub quarantined_generations: Vec<i64>,
    pub unconsumed_events: usize,
    pub unresolved_gaps: Vec<String>,
}

/// Validates head and ancestor manifests + referenced objects on disk;
/// quarantines any corrupt generation, restores the latest valid generation
/// with an explicit recovery gap, and reports unconsumed journal deltas.
pub fn recover_worktree(
    conn: &mut Connection,
    objects_dir: &Path,
    repository_id: &str,
    worktree_id: &str,
    now_ms: i64,
) -> Result<RecoveryReport, String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;

    let mut candidates: Vec<(i64, i64, String, String)> = {
        let mut stmt = tx
            .prepare(
                "SELECT generation, epoch, manifest_sha256, manifest_json
                 FROM generations
                 WHERE repository_id=?1 AND worktree_id=?2 AND valid=1
                 ORDER BY generation DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![repository_id, worktree_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .map_err(|e| e.to_string())?;
        let mut v = Vec::new();
        for r in rows {
            v.push(r.map_err(|e| e.to_string())?);
        }
        v
    };

    let mut quarantined = Vec::new();
    let mut restored_gen = 0i64;
    let mut restored_epoch = 1i64;
    let mut restored_sha = String::new();
    let mut restored_cursor = 0u64;

    for (gen_num, epoch, stored_sha, manifest_json) in candidates.drain(..) {
        let parsed = serde_json::from_str::<GenerationManifest>(&manifest_json);
        let mut corrupt_reason: Option<String> = None;
        if let Ok(ref m) = parsed {
            match m.compute_sha256() {
                Ok(ref computed) if computed == &stored_sha => {
                    // Verify referenced objects on disk
                    let mut obj_stmt = tx
                        .prepare(
                            "SELECT object_sha256 FROM generation_objects
                             WHERE repository_id=?1 AND worktree_id=?2 AND generation=?3",
                        )
                        .map_err(|e| e.to_string())?;
                    let objs: Vec<String> = obj_stmt
                        .query_map(params![repository_id, worktree_id, gen_num], |r| r.get(0))
                        .map_err(|e| e.to_string())?
                        .filter_map(Result::ok)
                        .collect();
                    for sha in objs {
                        let p = objects_dir.join(&sha);
                        match std::fs::read(&p) {
                            Ok(bytes) => {
                                let mut h = Sha256::new();
                                h.update(&bytes);
                                if hex_lower(&h.finalize()) != sha {
                                    corrupt_reason =
                                        Some(format!("object-checksum-mismatch:{sha}"));
                                    break;
                                }
                            }
                            Err(_) => {
                                corrupt_reason = Some(format!("missing-object:{sha}"));
                                break;
                            }
                        }
                    }
                }
                _ => {
                    corrupt_reason = Some("manifest-checksum-mismatch".into());
                }
            }
        } else {
            corrupt_reason = Some("manifest-invalid-json".into());
        }

        if let Some(reason) = corrupt_reason {
            quarantined.push(gen_num);
            tx.execute(
                "UPDATE generations SET valid=0
                 WHERE repository_id=?1 AND worktree_id=?2 AND generation=?3",
                params![repository_id, worktree_id, gen_num],
            )
            .map_err(|e| e.to_string())?;
            let qid = format!("quar-{repository_id}-{worktree_id}-{gen_num}-{now_ms}");
            tx.execute(
                "INSERT OR REPLACE INTO corrupt_quarantine (
                   quarantine_id, repository_id, worktree_id, generation, reason, manifest_json, quarantined_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![qid, repository_id, worktree_id, gen_num, reason, manifest_json, now_ms],
            )
            .map_err(|e| e.to_string())?;
        } else if let Ok(valid_manifest) = parsed {
            restored_gen = gen_num;
            restored_epoch = epoch;
            restored_sha = stored_sha;
            restored_cursor = valid_manifest.journal_cursor;
            break;
        }
    }

    if !quarantined.is_empty() {
        invalidate_query_projections(&tx, repository_id, worktree_id, restored_gen, now_ms)?;
        if restored_gen > 0 {
            tx.execute(
                "INSERT INTO worktree_heads (repository_id, worktree_id, generation, epoch, manifest_sha256, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(repository_id, worktree_id) DO UPDATE SET
                   generation=excluded.generation,
                   epoch=excluded.epoch,
                   manifest_sha256=excluded.manifest_sha256,
                   updated_at_ms=excluded.updated_at_ms",
                params![repository_id, worktree_id, restored_gen, restored_epoch, restored_sha, now_ms],
            )
            .map_err(|e| e.to_string())?;
        } else {
            tx.execute(
                "DELETE FROM worktree_heads WHERE repository_id=?1 AND worktree_id=?2",
                params![repository_id, worktree_id],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.execute(
            "UPDATE journal_state SET committed_cursor=?1
             WHERE repository_id=?2 AND worktree_id=?3",
            params![restored_cursor as i64, repository_id, worktree_id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO journal_gaps (repository_id, worktree_id, scope_path, reason, recorded_seq, recorded_at_ms)
             VALUES (?1, ?2, '.', 'recovered-from-quarantined-generation', ?3, ?4)
             ON CONFLICT(repository_id, worktree_id, scope_path)
             DO UPDATE SET reason=excluded.reason,
               recorded_seq=MAX(journal_gaps.recorded_seq, excluded.recorded_seq),
               recorded_at_ms=excluded.recorded_at_ms",
            params![repository_id, worktree_id, restored_cursor as i64, now_ms],
        )
        .map_err(|e| e.to_string())?;
    }

    let unconsumed_events: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM journal_events e
             LEFT JOIN journal_state s
               ON s.repository_id = e.repository_id AND s.worktree_id = e.worktree_id
             WHERE e.repository_id=?1 AND e.worktree_id=?2
               AND e.seq > COALESCE(s.committed_cursor, 0)",
            params![repository_id, worktree_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;

    let unresolved_gaps: Vec<String> = {
        let mut gstmt = tx
            .prepare(
                "SELECT scope_path FROM journal_gaps
                 WHERE repository_id=?1 AND worktree_id=?2 ORDER BY scope_path",
            )
            .map_err(|e| e.to_string())?;
        let rows = gstmt
            .query_map(params![repository_id, worktree_id], |r| {
                r.get::<_, String>(0)
            })
            .map_err(|e| e.to_string())?;
        rows.filter_map(Result::ok).collect()
    };

    crate::control::commit(|| tx.commit().map_err(|e| e.to_string()))?;
    Ok(RecoveryReport {
        restored_generation: restored_gen,
        quarantined_generations: quarantined,
        unconsumed_events: unconsumed_events as usize,
        unresolved_gaps,
    })
}

/// The current mutable rows belong to the abandoned head, not its ancestor.
/// Remove the complete scoped projection closure in the recovery transaction;
/// immutable objects, publication receipts, and model identities are retained.
fn invalidate_query_projections(
    tx: &rusqlite::Transaction<'_>,
    repository_id: &str,
    worktree_id: &str,
    restored_generation: i64,
    now_ms: i64,
) -> Result<(), String> {
    let has_table = |name: &str| -> Result<bool, String> {
        tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
            [name],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())
    };
    if has_table("lexical_docids")? {
        for table in ["lexical_meta_fts", "lexical_body_fts"] {
            if has_table(table)? {
                tx.execute(
                    &format!(
                        "DELETE FROM {table} WHERE rowid IN (
                        SELECT docid FROM lexical_docids WHERE repository_id=?1 AND worktree_id=?2
                    )"
                    ),
                    params![repository_id, worktree_id],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        tx.execute(
            "DELETE FROM lexical_docids WHERE repository_id=?1 AND worktree_id=?2",
            params![repository_id, worktree_id],
        )
        .map_err(|e| e.to_string())?;
    }
    if has_table("source_chunks")? {
        if has_table("source_vectors")? {
            tx.execute(
                "DELETE FROM source_vectors WHERE chunk IN (
                   SELECT id FROM source_chunks WHERE repo=?1 AND tree=?2
                 )",
                params![repository_id, worktree_id],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.execute(
            "DELETE FROM source_chunks WHERE repo=?1 AND tree=?2",
            params![repository_id, worktree_id],
        )
        .map_err(|e| e.to_string())?;
    }
    for table in ["symbol_occurrences", "worktree_files"] {
        if has_table(table)? {
            tx.execute(
                &format!("DELETE FROM {table} WHERE repository_id=?1 AND worktree_id=?2"),
                params![repository_id, worktree_id],
            )
            .map_err(|e| e.to_string())?;
        }
    }
    tx.execute(
        "INSERT INTO worktree_query_rebuilds (repository_id, worktree_id, restored_generation, invalidated_at_ms)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(repository_id, worktree_id) DO UPDATE SET
           restored_generation=excluded.restored_generation, invalidated_at_ms=excluded.invalidated_at_ms",
        params![repository_id, worktree_id, restored_generation, now_ms],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Garbage-collects unreachable staged objects ONLY after checking all
/// `worktree_heads`, live `repair_holds`, and active `ReaderPinRegistry` pins!
pub fn collect_unreachable_objects(
    conn: &mut Connection,
    objects_dir: &Path,
    pins: &ReaderPinRegistry,
    now_ms: i64,
) -> Result<usize, String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;

    tx.execute(
        "DELETE FROM repair_holds WHERE expires_at_ms <= ?1",
        [now_ms],
    )
    .map_err(|e| e.to_string())?;

    let mut protected_gens: BTreeSet<(String, String, i64)> =
        pins.active_pinned_generations(now_ms);
    {
        let mut hstmt = tx
            .prepare("SELECT repository_id, worktree_id, generation FROM worktree_heads")
            .map_err(|e| e.to_string())?;
        let rows = hstmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            protected_gens.insert(r);
        }
    }
    {
        let mut rstmt = tx
            .prepare("SELECT repository_id, worktree_id, generation FROM repair_holds WHERE expires_at_ms > ?1")
            .map_err(|e| e.to_string())?;
        let rows = rstmt
            .query_map([now_ms], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|e| e.to_string())?;
        for r in rows.flatten() {
            protected_gens.insert(r);
        }
    }

    let mut reachable_objects = BTreeSet::new();
    for (repo, wt, gen_num) in &protected_gens {
        let mut ostmt = tx
            .prepare(
                "SELECT object_sha256 FROM generation_objects
                 WHERE repository_id=?1 AND worktree_id=?2 AND generation=?3",
            )
            .map_err(|e| e.to_string())?;
        let rows = ostmt
            .query_map(params![repo, wt, gen_num], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for sha in rows.flatten() {
            reachable_objects.insert(sha);
        }
    }

    let all_objects: Vec<String> = {
        let mut astmt = tx
            .prepare("SELECT object_sha256 FROM staged_objects")
            .map_err(|e| e.to_string())?;
        let rows = astmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.filter_map(Result::ok).collect()
    };

    let mut removed = 0usize;
    for sha in all_objects {
        if !reachable_objects.contains(&sha) {
            let obj_path = objects_dir.join(&sha);
            match std::fs::remove_file(&obj_path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => continue,
            }
            tx.execute("DELETE FROM staged_objects WHERE object_sha256=?1", [&sha])
                .map_err(|e| e.to_string())?;
            tx.execute(
                "DELETE FROM generation_objects WHERE object_sha256=?1",
                [&sha],
            )
            .map_err(|e| e.to_string())?;
            removed += 1;
        }
    }

    tx.commit().map_err(|e| e.to_string())?;
    Ok(removed)
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::journal::{append_journal_event, ensure_journal_schema};
    use crate::overlay::WatchEventKind;

    #[test]
    fn publication_pinning_gc_and_corruption_quarantine_work_end_to_end() {
        let dir = std::env::temp_dir().join(format!("openbuff-pub-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let objects_dir = dir.join("objects");
        let mut conn = Connection::open(dir.join("pub.sqlite")).unwrap();
        ensure_journal_schema(&conn).unwrap();
        ensure_publication_schema(&conn).unwrap();

        let ev1 = append_journal_event(
            &mut conn,
            "repo-1",
            "wt-main",
            "src/a.ts",
            &WatchEventKind::Modified,
            Some("sha256:1"),
            Some("idem-1"),
            1000,
            1024,
        )
        .unwrap();

        let obj1 = write_synced_artifact(&conn, &objects_dir, "parse", b"ast-v1", 1000).unwrap();
        let m1 = GenerationManifest {
            schema: 2,
            repository_id: "repo-1".into(),
            worktree_id: "wt-main".into(),
            generation: 0,
            parent_generation: 0,
            epoch: 1,
            source_digest: "src-1".into(),
            retrieval_digest: "ret-1".into(),
            policy_hash: "pol-1".into(),
            producer_hashes: BTreeMap::new(),
            journal_cursor: ev1.seq,
            unresolved_gaps: vec![],
            segment_checksums: BTreeMap::from([("parse".into(), obj1.clone())]),
            coverage: None,
            vector_coverage: VectorCoverageSummary {
                enabled: false,
                model_fingerprint: None,
                indexed_chunks: 0,
                total_eligible_chunks: 1,
            },
            published_at_ms: 1000,
        };
        let gap = WatchEventKind::Gap {
            reason: "second gap".into(),
        };
        append_journal_event(
            &mut conn, "repo-1", "wt-main", ".", &gap, None, None, 1001, 1024,
        )
        .unwrap();
        let pub1 = publish_generation(
            &mut conn,
            "op-pub-1",
            0,
            1,
            m1.clone(),
            std::slice::from_ref(&obj1),
            &[".".into()],
            1000,
        )
        .unwrap();
        assert!(pub1.committed);
        assert_eq!(pub1.generation, 1);

        assert_eq!(
            crate::journal::list_unresolved_gaps(&conn, "repo-1", "wt-main")
                .unwrap()
                .len(),
            1
        );
        assert!(
            publish_generation(
                &mut conn,
                "op-pub-1",
                0,
                1,
                m1.clone(),
                std::slice::from_ref(&obj1),
                &[".".into()],
                1001
            )
            .unwrap()
            .idempotent_replay
        );
        assert!(publish_generation(
            &mut conn,
            "op-pub-1",
            0,
            2,
            m1.clone(),
            std::slice::from_ref(&obj1),
            &[".".into()],
            1001
        )
        .is_err());
        assert!(append_journal_event(
            &mut conn,
            "repo-1",
            "wt-main",
            "src/b.ts",
            &WatchEventKind::Modified,
            Some("sha256:1"),
            Some("idem-1"),
            1002,
            1024
        )
        .is_err());

        // Reader A pins gen 1 while gen 2 publishes with obj2
        let mut pins = ReaderPinRegistry::new();
        let pin_a = pins.pin("client-a", "repo-1", "wt-main", 1, 1000, 60_000);
        let obj2 = write_synced_artifact(&conn, &objects_dir, "parse", b"ast-v2", 2000).unwrap();
        let mut m2 = m1;
        m2.source_digest = "src-2".into();
        let pub2 = publish_generation(
            &mut conn,
            "op-pub-2",
            1,
            1,
            m2,
            std::slice::from_ref(&obj2),
            &[],
            2000,
        )
        .unwrap();
        assert!(pub2.committed);
        assert_eq!(pub2.generation, 2);

        // GC while pin_a holds gen 1 must NOT delete obj1!
        let gc_with_pin =
            collect_unreachable_objects(&mut conn, &objects_dir, &pins, 2500).unwrap();
        assert_eq!(gc_with_pin, 0);
        assert!(objects_dir.join(&obj1).exists());

        // Corrupt obj2 on disk -> recover_worktree quarantines gen 2 and restores gen 1!
        std::fs::write(objects_dir.join(&obj2), b"CORRUPTED").unwrap();
        let rec = recover_worktree(&mut conn, &objects_dir, "repo-1", "wt-main", 3000).unwrap();
        assert_eq!(rec.quarantined_generations, vec![2]);
        assert_eq!(rec.restored_generation, 1);
        assert!(rec.unresolved_gaps.contains(&".".to_string()));
        assert!(query_state_needs_rebuild(&conn, "repo-1", "wt-main").unwrap());
        assert!(read_head_manifest(&conn, "repo-1", "wt-main")
            .unwrap()
            .is_none());
        let ancestor = read_publication_head_manifest(&conn, "repo-1", "wt-main")
            .unwrap()
            .unwrap();
        assert_eq!(ancestor.generation, 1);
        let conflict = publish_generation(
            &mut conn,
            "op-stale-after-recovery",
            2,
            1,
            ancestor.clone(),
            std::slice::from_ref(&obj1),
            &[".".into()],
            3100,
        )
        .unwrap();
        assert!(!conflict.committed);
        assert_eq!(conflict.generation, 1);
        assert!(query_state_needs_rebuild(&conn, "repo-1", "wt-main").unwrap());
        let rebuilt = publish_generation(
            &mut conn,
            "op-rebuilt-after-recovery",
            1,
            1,
            ancestor,
            std::slice::from_ref(&obj1),
            &[".".into()],
            3200,
        )
        .unwrap();
        assert!(rebuilt.committed);
        assert_eq!(
            rebuilt.generation, 3,
            "quarantined identity must not be reused"
        );
        assert!(!query_state_needs_rebuild(&conn, "repo-1", "wt-main").unwrap());
        let head = read_head_manifest(&conn, "repo-1", "wt-main")
            .unwrap()
            .unwrap();
        assert_eq!(head.generation, 3);
        assert_eq!(
            head.parent_generation, 1,
            "CAS ancestry follows the restored head"
        );

        // The rebuilt head still protects obj1 after releasing the old reader pin.
        pins.release(&pin_a.handle_id);
        let gc_after = collect_unreachable_objects(&mut conn, &objects_dir, &pins, 3500).unwrap();
        assert_eq!(gc_after, 1);
        assert!(objects_dir.join(&obj1).exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
