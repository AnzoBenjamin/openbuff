//! Durable SQLite mutation journal (`N2`):
//! - Persists workspace events by `(repository_id, worktree_id, seq)` and
//!   `idempotency_key`.
//! - Coalesces repeated digests above `committed_cursor`, retains tombstones,
//!   and preserves newer events (`seq > cursor_c`) when publishing through `C`.
//! - Collapses bursts exceeding `max_pending_events` into an explicit durable
//!   `Gap` rather than growing unboundedly.
//! - Tracks durable `pending_retries` for unresolved paths before consuming events.

use crate::overlay::WatchEventKind;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};

pub const JOURNAL_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS journal_state (
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  next_seq INTEGER NOT NULL,
  committed_cursor INTEGER NOT NULL,
  dropped_events INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repository_id, worktree_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS journal_receipts (
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (repository_id, worktree_id, idempotency_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS journal_events (
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  path TEXT NOT NULL,
  kind_json TEXT NOT NULL,
  digest TEXT,
  idempotency_key TEXT,
  recorded_at_ms INTEGER NOT NULL,
  PRIMARY KEY (repository_id, worktree_id, seq)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_idempotency
  ON journal_events (repository_id, worktree_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_journal_path
  ON journal_events (repository_id, worktree_id, path, seq);

CREATE TABLE IF NOT EXISTS journal_gaps (
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  scope_path TEXT NOT NULL,
  reason TEXT NOT NULL,
  recorded_seq INTEGER NOT NULL,
  recorded_at_ms INTEGER NOT NULL,
  PRIMARY KEY (repository_id, worktree_id, scope_path)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS pending_retries (
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  path TEXT NOT NULL,
  reason TEXT NOT NULL,
  min_seq INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (repository_id, worktree_id, path)
) WITHOUT ROWID;
";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DurableJournalEntry {
    pub seq: u64,
    pub path: String,
    pub kind: WatchEventKind,
    pub digest: Option<String>,
    pub idempotency_key: Option<String>,
    pub recorded_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JournalAppendOutcome {
    pub seq: u64,
    pub deduplicated: bool,
    pub coalesced: bool,
    pub collapsed_to_gap: bool,
}

pub fn ensure_journal_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(JOURNAL_SCHEMA).map_err(|e| e.to_string())
}

pub fn append_journal_event(
    conn: &mut Connection,
    repository_id: &str,
    worktree_id: &str,
    path: &str,
    kind: &WatchEventKind,
    digest: Option<&str>,
    idempotency_key: Option<&str>,
    now_ms: i64,
    max_pending_events: usize,
) -> Result<JournalAppendOutcome, String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;

    let outcome = append_in_transaction(
        &tx,
        repository_id,
        worktree_id,
        path,
        kind,
        digest,
        idempotency_key,
        now_ms,
        max_pending_events,
    )?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(outcome)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn append_in_transaction(
    tx: &rusqlite::Transaction<'_>,
    repository_id: &str,
    worktree_id: &str,
    path: &str,
    kind: &WatchEventKind,
    digest: Option<&str>,
    idempotency_key: Option<&str>,
    now_ms: i64,
    max_pending_events: usize,
) -> Result<JournalAppendOutcome, String> {
    let identity = if let Some(idem) = idempotency_key {
        let payload = serde_json::to_vec(&(path, kind, digest)).map_err(|e| e.to_string())?;
        let hash = crate::symbols::content_sha256(&payload);
        let existing: Option<(i64, String)> = tx.query_row(
            "SELECT seq, request_hash FROM journal_receipts
             WHERE repository_id=?1 AND worktree_id=?2 AND idempotency_key=?3",
            params![repository_id, worktree_id, idem],
            |r| Ok((r.get(0)?,r.get(1)?)),
        ).optional().map_err(|e| e.to_string())?;
        if let Some((seq,saved)) = existing {
            if hash != saved { return Err("idempotencyKey reused with different change".into()); }
            return Ok(JournalAppendOutcome {
                seq: seq as u64,
                deduplicated: true,
                coalesced: false,
                collapsed_to_gap: false,
            });
        }
        Some((idem, hash))
    } else { None };

    tx.execute(
        "INSERT OR IGNORE INTO journal_state (repository_id, worktree_id, next_seq, committed_cursor, dropped_events)
         VALUES (?1, ?2, 0, 0, 0)",
        params![repository_id, worktree_id],
    )
    .map_err(|e| e.to_string())?;

    let (mut next_seq, committed_cursor): (i64, i64) = tx
        .query_row(
            "SELECT next_seq, committed_cursor FROM journal_state
             WHERE repository_id=?1 AND worktree_id=?2",
            params![repository_id, worktree_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;

    let pending_count: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM journal_events
             WHERE repository_id=?1 AND worktree_id=?2 AND seq > ?3",
            params![repository_id, worktree_id, committed_cursor],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;

    // Check if we can coalesce repeated identical digest on an unpublished Modified entry
    if matches!(kind, WatchEventKind::Modified) && digest.is_some() {
        let latest_for_path: Option<(i64, Option<String>, String)> = tx
            .query_row(
                "SELECT seq, digest, kind_json FROM journal_events
                 WHERE repository_id=?1 AND worktree_id=?2 AND path=?3 AND seq > ?4
                 ORDER BY seq DESC LIMIT 1",
                params![repository_id, worktree_id, path, committed_cursor],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some((prev_seq, prev_digest, prev_kind_json)) = latest_for_path {
            if prev_digest.as_deref() == digest
                && serde_json::from_str::<WatchEventKind>(&prev_kind_json).ok()
                    == Some(WatchEventKind::Modified)
                && idempotency_key.is_none()
            {
                
                return Ok(JournalAppendOutcome {
                    seq: prev_seq as u64,
                    deduplicated: false,
                    coalesced: true,
                    collapsed_to_gap: false,
                });
            }
        }
    }

    next_seq += 1;
    if let Some((idem, hash)) = identity {
        tx.execute(
            "INSERT INTO journal_receipts VALUES (?1,?2,?3,?4,?5)",
            params![repository_id, worktree_id, idem, hash, next_seq],
        )
        .map_err(|e| e.to_string())?;
    }

    // Collapse queue bursts exceeding budget into an explicit durable gap!
    if (pending_count as usize) >= max_pending_events.max(16) && !matches!(kind, WatchEventKind::Gap { .. }) {
        tx.execute(
            "INSERT INTO journal_gaps (repository_id, worktree_id, scope_path, reason, recorded_seq, recorded_at_ms)
             VALUES (?1, ?2, '.', 'queue-budget-overflow', ?3, ?4)
             ON CONFLICT(repository_id, worktree_id, scope_path)
             DO UPDATE SET reason=excluded.reason, recorded_seq=excluded.recorded_seq, recorded_at_ms=excluded.recorded_at_ms",
            params![repository_id, worktree_id, next_seq, now_ms],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE journal_state SET next_seq=?1, dropped_events=dropped_events+1
             WHERE repository_id=?2 AND worktree_id=?3",
            params![next_seq, repository_id, worktree_id],
        )
        .map_err(|e| e.to_string())?;
        
        return Ok(JournalAppendOutcome {
            seq: next_seq as u64,
            deduplicated: false,
            coalesced: false,
            collapsed_to_gap: true,
        });
    }

    // Remove older unpublished Modified events for this path (coalescing superseded edits),
    // while keeping Deleted tombstones and Rename origins intact for dependency invalidation!
    if matches!(kind, WatchEventKind::Modified | WatchEventKind::Deleted) {
        tx.execute(
            "DELETE FROM journal_events
             WHERE repository_id=?1 AND worktree_id=?2 AND path=?3 AND seq > ?4
               AND idempotency_key IS NULL AND kind_json = '\"modified\"'",
            params![repository_id, worktree_id, path, committed_cursor],
        )
        .map_err(|e| e.to_string())?;
    }

    if let WatchEventKind::Gap { reason } = kind {
        tx.execute(
            "INSERT INTO journal_gaps (repository_id, worktree_id, scope_path, reason, recorded_seq, recorded_at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(repository_id, worktree_id, scope_path)
             DO UPDATE SET reason=excluded.reason, recorded_seq=excluded.recorded_seq, recorded_at_ms=excluded.recorded_at_ms",
            params![repository_id, worktree_id, path, reason, next_seq, now_ms],
        )
        .map_err(|e| e.to_string())?;
    }

    let kind_json = serde_json::to_string(kind).map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO journal_events (repository_id, worktree_id, seq, path, kind_json, digest, idempotency_key, recorded_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            repository_id,
            worktree_id,
            next_seq,
            path,
            kind_json,
            digest,
            idempotency_key,
            now_ms
        ],
    )
    .map_err(|e| e.to_string())?;

    tx.execute(
        "UPDATE journal_state SET next_seq=?1 WHERE repository_id=?2 AND worktree_id=?3",
        params![next_seq, repository_id, worktree_id],
    )
    .map_err(|e| e.to_string())?;
    

    Ok(JournalAppendOutcome {
        seq: next_seq as u64,
        deduplicated: false,
        coalesced: false,
        collapsed_to_gap: false,
    })
}

pub fn read_unconsumed_events(
    conn: &Connection,
    repository_id: &str,
    worktree_id: &str,
    limit: usize,
) -> Result<(u64, Vec<DurableJournalEntry>), String> {
    let committed_cursor: i64 = conn
        .query_row(
            "SELECT committed_cursor FROM journal_state WHERE repository_id=?1 AND worktree_id=?2",
            params![repository_id, worktree_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or(0);

    let mut stmt = conn
        .prepare(
            "SELECT seq, path, kind_json, digest, idempotency_key, recorded_at_ms
             FROM journal_events
             WHERE repository_id=?1 AND worktree_id=?2 AND seq > ?3
             ORDER BY seq ASC LIMIT ?4",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map(
            params![repository_id, worktree_id, committed_cursor, limit as i64],
            |r| {
                let kind_str: String = r.get(2)?;
                let kind: WatchEventKind = serde_json::from_str(&kind_str).unwrap_or(
                    WatchEventKind::Gap {
                        reason: "corrupt-journal-kind".into(),
                    });
                Ok(DurableJournalEntry {
                    seq: r.get::<_, i64>(0)? as u64,
                    path: r.get(1)?,
                    kind,
                    digest: r.get(3)?,
                    idempotency_key: r.get(4)?,
                    recorded_at_ms: r.get(5)?,
                })
            },
        )
        .map_err(|e| e.to_string())?;

    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| e.to_string())?);
    }
    Ok((committed_cursor as u64, out))
}

pub fn list_unresolved_gaps(
    conn: &Connection,
    repository_id: &str,
    worktree_id: &str,
) -> Result<Vec<(String, String)>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT scope_path, reason FROM journal_gaps
             WHERE repository_id=?1 AND worktree_id=?2
             ORDER BY scope_path ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![repository_id, worktree_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| e.to_string())?);
    }
    Ok(out)
}

pub fn record_pending_retry(
    conn: &Connection,
    repository_id: &str,
    worktree_id: &str,
    path: &str,
    reason: &str,
    min_seq: u64,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO pending_retries (repository_id, worktree_id, path, reason, min_seq, attempts)
         VALUES (?1, ?2, ?3, ?4, ?5, 1)
         ON CONFLICT(repository_id, worktree_id, path)
         DO UPDATE SET reason=excluded.reason, attempts=pending_retries.attempts + 1",
        params![repository_id, worktree_id, path, reason, min_seq as i64],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn list_pending_retries(
    conn: &Connection,
    repository_id: &str,
    worktree_id: &str,
) -> Result<Vec<(String, String, u64)>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT path, reason, min_seq FROM pending_retries
             WHERE repository_id=?1 AND worktree_id=?2
             ORDER BY path ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![repository_id, worktree_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)? as u64,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| e.to_string())?);
    }
    Ok(out)
}
