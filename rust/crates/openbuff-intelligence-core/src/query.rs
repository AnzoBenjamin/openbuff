//! Unified v2 query, evidence pagination, mutation, watch, status, and
//! recovery engine (`N1`, `N2`, `R1`, `R2`) shared by `openbuff-intelligence`
//! and `openbuff-native`.

mod graph;
mod pending;
mod precise;
#[cfg(test)]
mod recovery_tests;
mod vectors;
mod view;

use crate::dependency_graph::DependencyGraph;
use crate::journal::{ensure_journal_schema, list_unresolved_gaps, read_unconsumed_events};
use crate::kv_store::ensure_kv_schema;
#[cfg(test)]
use crate::lexical::search_lexical;
use crate::lexical::{
    delete_file_lexical, ensure_lexical_schema, index_parsed_file, optimize_lexical,
    search_lexical_filtered, tokenize_code_text, LEXICAL_PRODUCER,
};
use crate::overlay::{EditorBufferDraft, EditorOverlayAdmission, WatchEventKind, WorkspaceOverlay};
use crate::publication::{
    collect_unreachable_objects, ensure_publication_schema, publish_in_transaction,
    read_head_manifest, recover_worktree, write_synced_artifact, FileCoverage, GenerationManifest,
    ReaderPinRegistry, VectorCoverageSummary,
};
use crate::rank::{rank_candidates, ChannelCandidate, LinearRankerModel};
use crate::ranking::FusionWeights;
use crate::symbols::{
    content_sha256, ensure_symbols_schema, package_of_path, parse_file_cached, ParsedFileFacts,
    StableSymbolKey, PRODUCER_STRUCTURAL_VERSION,
};
use crate::watch::{IgnoreMatcher, NativeWorkspaceWatcher};
use graph::ImportIndex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedHandle {
    pub handle_id: String,
    pub client_id: String,
    pub canonical_root: String,
    pub repository_id: String,
    pub worktree_id: String,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationRecord {
    pub operation_id: String,
    pub method: String,
    pub state: String,
    pub generation: i64,
    pub cursor: u64,
    pub cancelled: bool,
    pub updated_at_ms: i64,
}

type MatcherStamp = (Vec<(PathBuf, Option<(u64, u128, u64)>)>, Vec<String>);

fn stat_matcher_stamp_entry(path: &Path) -> Option<(u64, u128, u64)> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    #[cfg(unix)]
    let ino = {
        use std::os::unix::fs::MetadataExt;
        meta.ino()
    };
    #[cfg(not(unix))]
    let ino = 0u64;
    Some((meta.len(), mtime_ns, ino))
}

fn load_or_refresh_matcher(
    root: &Path,
    cached: &mut Option<(MatcherStamp, IgnoreMatcher)>,
    excludes: &[String],
    trust_watched_policy: bool,
    walks: &mut u64,
) -> IgnoreMatcher {
    if let Some(((stamp, cached_excludes), matcher)) = cached.as_ref() {
        if cached_excludes == excludes
            && (trust_watched_policy
                || stamp
                    .iter()
                    .all(|(p, expected)| stat_matcher_stamp_entry(p) == *expected))
        {
            return matcher.clone();
        }
    }
    *walks += 1;
    let matcher = IgnoreMatcher::workspace(root, excludes);
    let stamp = matcher
        .controls()
        .iter()
        .map(|p| (p.clone(), stat_matcher_stamp_entry(p)))
        .collect();
    *cached = Some(((stamp, excludes.to_vec()), matcher.clone()));
    matcher
}

fn trusts_watched_policy(
    watcher: Option<&NativeWorkspaceWatcher>,
    cached: &Option<(MatcherStamp, IgnoreMatcher)>,
) -> bool {
    let (Some(watcher), Some((_, matcher))) = (watcher, cached.as_ref()) else {
        return false;
    };
    watcher.has_synchronous_coverage() && watcher.matcher().policy_hash() == matcher.policy_hash()
}

#[derive(Default)]
struct WorktreeRuntime {
    overlay: WorkspaceOverlay,
    overlay_synced: bool,
    pending_watch: pending::PendingWatch,
    graph: DependencyGraph,
    imports: ImportIndex,
    watcher: Option<NativeWorkspaceWatcher>,
    cached_matcher: Option<(MatcherStamp, IgnoreMatcher)>,
    file_excludes: Vec<String>,
    max_files: Option<usize>,
    hydrated: bool,
    graph_generation: Option<i64>,
    full_graph_hydrations: u64,
    indexed_generation: Option<i64>,
    walks: u64,
    vector_requests: u64,
    hashed_files_count: u64,
    parse_attempts: u64,
    parsed_files_count: u64,
    skipped_unchanged_count: u64,
}

/// Shared repository-intelligence engine hosted in-process by both
/// `openbuff-intelligence` and `openbuff-native`.
pub struct IntelligenceEngine {
    state_dir: PathBuf,
    objects_dir: PathBuf,
    conn: Connection,
    handles: BTreeMap<String, ScopedHandle>,
    pins: ReaderPinRegistry,
    operations: BTreeMap<(String, String, String), OperationRecord>,
    worktrees: BTreeMap<(String, String), WorktreeRuntime>,
    vector_cache: vectors::VectorCache,
    linear_model: Option<LinearRankerModel>,
    next_handle_seq: u64,
    restart_count: u64,
    dropped_work: u64,
    shutdown_flag: bool,
}

impl IntelligenceEngine {
    pub fn open(state_dir: &Path) -> Result<Self, String> {
        std::fs::create_dir_all(state_dir).map_err(|e| e.to_string())?;
        let objects_dir = state_dir.join("objects");
        std::fs::create_dir_all(&objects_dir).map_err(|e| e.to_string())?;
        let db_path = state_dir.join("intelligence-v2.sqlite");
        let conn = Connection::open(&db_path).map_err(|e| e.to_string())?;
        conn.busy_timeout(std::time::Duration::from_secs(10))
            .map_err(|e| e.to_string())?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=FULL;
             PRAGMA cache_size=-65536;
             PRAGMA temp_store=MEMORY;",
        )
        .map_err(|e| e.to_string())?;
        ensure_kv_schema(&conn)?;
        ensure_journal_schema(&conn)?;
        ensure_publication_schema(&conn)?;
        ensure_symbols_schema(&conn)?;
        ensure_lexical_schema(&conn)?;
        vectors::ensure_schema(&conn)?;
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_symbol_occ_lookup
               ON symbol_occurrences (
                 repository_id,
                 worktree_id,
                 symbol_name COLLATE NOCASE,
                 path,
                 start_line,
                 end_line,
                 producer,
                 confidence
               );
             CREATE TABLE IF NOT EXISTS worktree_roots (
               repository_id TEXT NOT NULL, worktree_id TEXT NOT NULL, root TEXT NOT NULL,
               PRIMARY KEY (repository_id, worktree_id)
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS request_receipts (
               operation_id TEXT PRIMARY KEY,
               request_hash TEXT NOT NULL,
               result_json TEXT NOT NULL
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS operation_scopes (
               operation_id TEXT PRIMARY KEY, repository_id TEXT NOT NULL,
               worktree_id TEXT NOT NULL, method TEXT NOT NULL,
               generation INTEGER NOT NULL, cursor INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS engine_counters (
               key TEXT PRIMARY KEY,
               value INTEGER NOT NULL
             ) WITHOUT ROWID;
             INSERT OR IGNORE INTO engine_counters VALUES ('restarts', 0);
             UPDATE engine_counters SET value = value + 1 WHERE key = 'restarts';",
        )
        .map_err(|e| e.to_string())?;
        let restart_count: i64 = conn
            .query_row(
                "SELECT value FROM engine_counters WHERE key='restarts'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(1);

        Ok(Self {
            state_dir: state_dir.to_path_buf(),
            objects_dir,
            conn,
            handles: BTreeMap::new(),
            pins: ReaderPinRegistry::new(),
            operations: BTreeMap::new(),
            worktrees: BTreeMap::new(),
            vector_cache: vectors::VectorCache::default(),
            linear_model: None,
            next_handle_seq: 0,
            restart_count: restart_count as u64,
            dropped_work: 0,
            shutdown_flag: false,
        })
    }

    pub fn shutdown_requested(&self) -> bool {
        self.shutdown_flag
    }

    pub fn set_linear_ranker(&mut self, model: Option<LinearRankerModel>) -> Result<(), String> {
        if let Some(ref m) = model {
            m.validate()?;
        }
        self.linear_model = model;
        Ok(())
    }

    /// Successful restores of persisted graphs across all worktrees in this engine.
    pub fn full_graph_hydrations(&self) -> u64 {
        self.worktrees
            .values()
            .map(|wt| wt.full_graph_hydrations)
            .sum()
    }

    pub fn issue_scoped_handle(
        &mut self,
        client_id: &str,
        canonical_root: &str,
        repository_id: &str,
        worktree_id: &str,
        ttl_ms: i64,
    ) -> ScopedHandle {
        let now = now_ms();
        self.handles.retain(|_, h| h.expires_at_ms > now);
        self.pins.expire_idle(now);
        self.next_handle_seq += 1;
        let handle_id = format!("hdl-{}-{}", std::process::id(), self.next_handle_seq);
        let h = ScopedHandle {
            handle_id: handle_id.clone(),
            client_id: client_id.to_string(),
            canonical_root: canonical_root.to_string(),
            repository_id: repository_id.to_string(),
            worktree_id: worktree_id.to_string(),
            expires_at_ms: now.saturating_add(ttl_ms.clamp(5_000, 3_600_000)),
        };
        self.handles.insert(handle_id, h.clone());
        h
    }

    fn require_handle(&mut self, params: &Value) -> Result<ScopedHandle, String> {
        let now = now_ms();
        let handle_id = params
            .get("handle")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing scoped handle".to_string())?;
        let Some(h) = self.handles.get_mut(handle_id) else {
            return Err("Unknown or expired scoped handle".into());
        };
        if h.expires_at_ms <= now {
            self.handles.remove(handle_id);
            return Err("Scoped handle expired due to idle timeout".into());
        }
        let root: Option<String> = self
            .conn
            .query_row(
                "SELECT root FROM worktree_roots WHERE repository_id=?1 AND worktree_id=?2",
                params![h.repository_id, h.worktree_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if root.is_none() {
            self.conn
                .execute(
                    "INSERT OR IGNORE INTO worktree_roots VALUES (?1,?2,?3)",
                    params![h.repository_id, h.worktree_id, h.canonical_root],
                )
                .map_err(|e| e.to_string())?;
        }
        if root.as_ref().is_some_and(|r| *r != h.canonical_root)
            || (root.is_none() && self.conn.changes() == 0)
        {
            return Err("Root mismatch for bound worktree".into());
        }
        h.expires_at_ms = now.saturating_add(300_000);
        Ok(h.clone())
    }

    /// Executes a scoped v2 IPC method.
    pub fn dispatch_v2(&mut self, method: &str, params: Value) -> Result<Value, String> {
        match method {
            "open_generation" => self.op_open_generation(&params),
            "submit_precise" => self.op_precise(&params),
            "embedding_inputs" | "submit_vectors" => self.op_vectors(method, &params),
            "query" => self.op_query(&params),
            "lookup_files" => {
                let mut lookup = params;
                if let Some(fields) = lookup.as_object_mut() {
                    fields.insert("mode".into(), json!("lookup_files"));
                }
                self.op_query(&lookup)
            }
            "read_evidence" => self.op_read_evidence(&params),
            "apply_mutations" => self.op_apply_mutations(&params),
            "reconcile" => self.op_reconcile(&params),
            "watch_health" => self.op_watch_health(&params),
            "get_status" | "subscribe_status" => self.op_get_status(&params),
            "recover" => self.op_recover(&params),
            "operation_status" => self.op_operation_status(&params),
            "cancel" => self.op_cancel(&params),
            "release" => self.op_release(&params),
            "shutdown" => self.op_shutdown(&params),
            other => Err(format!("Unknown v2 intelligence method: {other}")),
        }
    }

    fn op_open_generation(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        let now = now_ms();
        let head = read_head_manifest(&self.conn, &h.repository_id, &h.worktree_id)?;
        let gen_num = head.as_ref().map(|m| m.generation).unwrap_or(0);
        let pin = self.pins.pin(
            &h.client_id,
            &h.repository_id,
            &h.worktree_id,
            gen_num,
            now,
            300_000,
        );
        let wt = self
            .worktrees
            .entry((h.repository_id.clone(), h.worktree_id.clone()))
            .or_default();
        let matcher = wt.observe_watch(&h);
        wt.sync_overlay(&self.conn, &h, &matcher)?;
        Ok(json!({
            "state": "completed",
            "pinHandle": pin.handle_id,
            "generation": gen_num,
            "sourceDigest": head.as_ref().map(|m| &m.source_digest),
            "retrievalDigest": head.as_ref().map(|m| &m.retrieval_digest),
            "overlayRevision": wt.overlay_revision(),
            "cursor": wt.overlay.committed_cursor(),
            "producerVersions": head.as_ref().map(|m| &m.producer_hashes),
            "manifest": head,
        }))
    }

    fn op_apply_mutations(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        let now = now_ms();
        let op_id = params
            .get("operationId")
            .and_then(Value::as_str)
            .unwrap_or("mut-auto")
            .to_string();
        let max_pending = params
            .get("maxPendingEvents")
            .and_then(Value::as_u64)
            .unwrap_or(4096) as usize;

        let root = Path::new(&h.canonical_root);
        let request = RequestReceipt::new(&h, "apply_mutations", params)?;
        let matcher = {
            let wt_init = self
                .worktrees
                .entry((h.repository_id.clone(), h.worktree_id.clone()))
                .or_default();
            wt_init.journal_watch(&mut self.conn, &h, Vec::new(), now, false)?;
            let trust_watched_policy =
                trusts_watched_policy(wt_init.watcher.as_ref(), &wt_init.cached_matcher);
            let matcher = load_or_refresh_matcher(
                root,
                &mut wt_init.cached_matcher,
                &wt_init.file_excludes,
                trust_watched_policy,
                &mut wt_init.walks,
            );
            wt_init.sync_overlay(&self.conn, &h, &matcher)?;
            matcher
        };
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        if let Some(result) = request.replay(&tx)? {
            return Ok(result);
        }
        let wt = self
            .worktrees
            .entry((h.repository_id.clone(), h.worktree_id.clone()))
            .or_default();
        let mut overlay = wt.overlay.clone();
        // Optional unsaved editor draft updates (never persisted to SQLite!)
        if let Some(drafts) = params.get("editorDrafts").and_then(Value::as_array) {
            for d in drafts {
                let discard = d.get("discard").and_then(Value::as_bool).unwrap_or(false);
                let buffer_id = d
                    .get("bufferId")
                    .and_then(Value::as_str)
                    .unwrap_or("default");
                if discard {
                    overlay.discard_editor_buffer(&h.client_id, buffer_id);
                    continue;
                }
                let path = d
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or("editorDraft missing path")?;
                checked_path(root, path)?;
                if matcher.is_excluded(path) {
                    return Err("Excluded draft path".into());
                }
                let content = d.get("content").and_then(Value::as_str).unwrap_or("");
                if content.len() > 2 * 1024 * 1024 {
                    return Err("Editor draft exceeds 2 MiB limit".into());
                }
                let revision = d.get("revision").and_then(Value::as_u64).unwrap_or(1);
                let digest = content_sha256(content.as_bytes());
                let tokens = tokenize_code_text(content);
                let facts = crate::symbols::extract_structural_facts(
                    path,
                    crate::symbols::detect_language(path),
                    "draft",
                    content,
                );
                let symbols = facts.symbols.into_iter().map(|s| s.name).collect();
                overlay.upsert_editor_buffer(EditorBufferDraft {
                    client_id: h.client_id.clone(),
                    buffer_id: buffer_id.to_string(),
                    path: path.to_string(),
                    revision,
                    content: content.to_string(),
                    digest,
                    tokens,
                    symbols,
                });
            }
        }

        let mut applied = 0usize;
        let mut collapsed = 0usize;
        let mut last_seq = 0u64;
        if let Some(changes) = params.get("changes").and_then(Value::as_array) {
            for ch in changes {
                let path = ch
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or("change missing path")?;
                let kind_str = ch.get("kind").and_then(Value::as_str).unwrap_or("modified");
                let kind = match kind_str {
                    "deleted" => WatchEventKind::Deleted,
                    "renamed" => WatchEventKind::Renamed {
                        from: ch
                            .get("from")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                    },
                    "gap" => WatchEventKind::Gap {
                        reason: ch
                            .get("reason")
                            .and_then(Value::as_str)
                            .unwrap_or("client-reported-gap")
                            .to_string(),
                    },
                    _ => WatchEventKind::Modified,
                };
                if !matches!(kind, WatchEventKind::Gap { .. }) {
                    checked_path(root, path)?;
                    if matcher.is_excluded(path) {
                        return Err("Excluded mutation path".into());
                    }
                }
                if let WatchEventKind::Renamed { from } = &kind {
                    checked_path(root, from)?;
                }
                let inline_content = ch.get("content").and_then(Value::as_str);
                if inline_content.is_some_and(|c| c.len() > 2 * 1024 * 1024) {
                    return Err("Inline mutation content exceeds 2 MiB limit".into());
                }
                let disk_text = if inline_content.is_none()
                    && matches!(
                        kind,
                        WatchEventKind::Modified | WatchEventKind::Renamed { .. }
                    ) {
                    pending::disk_text(root, path)
                } else {
                    None
                };
                let body_str = inline_content.or(disk_text.as_deref());
                let digest = body_str.map(|s| content_sha256(s.as_bytes()));
                let idem = ch.get("idempotencyKey").and_then(Value::as_str);
                let outcome = crate::journal::append_in_transaction(
                    &tx,
                    &h.repository_id,
                    &h.worktree_id,
                    path,
                    &kind,
                    digest.as_deref(),
                    idem,
                    now,
                    max_pending,
                )?;
                last_seq = last_seq.max(outcome.seq);
                if outcome.deduplicated || outcome.coalesced {
                    continue;
                }
                overlay.align_journal(outcome.seq);
                applied += 1;
                if outcome.collapsed_to_gap {
                    collapsed += 1;
                    overlay.add_gap(".");
                }

                overlay.record_live_event(&h.worktree_id, path, kind, digest, body_str);
            }
        }

        let result = json!({
            "state": "completed",
            "operationId": op_id,
            "applied": applied,
            "collapsedToGap": collapsed,
            "cursor": last_seq,
            "overlayRevision": overlay.current_revision(),
            "unresolvedGaps": overlay.unresolved_gaps(),
        });
        let generation =
            read_head_manifest(&tx, &h.repository_id, &h.worktree_id)?.map_or(0, |m| m.generation);
        request.persist(&tx, &result, generation, last_seq)?;
        tx.commit().map_err(|e| e.to_string())?;
        wt.overlay = overlay;
        self.dropped_work += collapsed as u64;

        Ok(result)
    }

    fn op_reconcile(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        let now = now_ms();
        let expected_epoch = params
            .get("expectedEpoch")
            .and_then(Value::as_i64)
            .unwrap_or(1);
        let op_id = params
            .get("operationId")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| {
                format!(
                    "reconcile-{}-{}-{}",
                    std::process::id(),
                    self.next_handle_seq,
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_nanos()
                )
            });
        let request = RequestReceipt::new(&h, "reconcile", params)?;
        if let Some(result) = request.replay(&self.conn)? {
            return Ok(result);
        }
        let max_watchers = params
            .get("maxWatchers")
            .and_then(Value::as_u64)
            .unwrap_or(4096)
            .max(1) as usize;

        let max_files = match params.get("maxFiles") {
            Some(limit) => limit
                .as_u64()
                .filter(|n| (1..=100_000).contains(n))
                .ok_or("Invalid maxFiles")? as usize,
            None => 20_000,
        };
        let excludes = params
            .get("exclude")
            .map(|v| serde_json::from_value::<Vec<String>>(v.clone()))
            .transpose()
            .map_err(|_| "Invalid exclude list")?
            .unwrap_or_default();
        let root_path = PathBuf::from(&h.canonical_root);

        let wt = self
            .worktrees
            .entry((h.repository_id.clone(), h.worktree_id.clone()))
            .or_default();
        if params["force"] == true
            || wt.file_excludes != excludes
            || wt.max_files != Some(max_files)
        {
            wt.cached_matcher = None;
            wt.file_excludes = excludes.clone();
            wt.max_files = Some(max_files);
        }
        // Drain the old subscription before choosing the policy for this barrier.
        wt.journal_watch(&mut self.conn, &h, Vec::new(), now, params["force"] == true)?;
        let trust_watched_policy = trusts_watched_policy(wt.watcher.as_ref(), &wt.cached_matcher);
        let matcher = load_or_refresh_matcher(
            &root_path,
            &mut wt.cached_matcher,
            &excludes,
            trust_watched_policy,
            &mut wt.walks,
        );
        let policy_hash = matcher.policy_hash().to_owned();
        if wt.watcher.as_ref().is_none_or(|w| {
            w.matcher().policy_hash() != policy_hash || w.health().max_watchers != max_watchers
        }) {
            wt.indexed_generation = None;
            wt.walks += 1;
            let (new_watcher, initial_events) =
                NativeWorkspaceWatcher::start(&root_path, matcher.clone(), max_watchers)?;
            wt.watcher = Some(new_watcher);
            wt.journal_watch(
                &mut self.conn,
                &h,
                initial_events,
                now,
                params["force"] == true,
            )?;
        }
        let health = wt.watcher.as_ref().unwrap().health();
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        if let Some(result) = request.replay(&tx)? {
            return Ok(result);
        }
        let head = read_head_manifest(&tx, &h.repository_id, &h.worktree_id)?;
        let curr_gen = head.as_ref().map(|m| m.generation).unwrap_or(0);
        ensure_worktree_hydrated(
            &tx,
            &h.repository_id,
            &h.worktree_id,
            wt,
            &self.objects_dir,
            head.as_ref(),
        )?;
        let (committed_cursor, unconsumed) =
            read_unconsumed_events(&tx, &h.repository_id, &h.worktree_id, 50_000)?;
        let gaps = list_unresolved_gaps(&tx, &h.repository_id, &h.worktree_id)?;
        let rebuild_chunks = head.as_ref().is_some_and(|m| !vectors::compatible(m));
        // Equal source bytes can have different definitions, ranges and imports
        // after a parser upgrade. Rebuild all dependent records together.
        let rebuild_facts = head.as_ref().is_some_and(|m| {
            m.producer_hashes.get("structural").map(String::as_str)
                != Some(PRODUCER_STRUCTURAL_VERSION)
        });
        // An unchanged coverage limit remains uncertain, but its last integrity
        // scan already covered the committed cursor. A new loss (including a
        // collapsed journal entry) or restored coverage needs another barrier.
        let new_loss = !gaps.is_empty() && tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM journal_gaps WHERE repository_id=?1 AND worktree_id=?2 AND recorded_seq>?3)",
            params![h.repository_id, h.worktree_id, committed_cursor as i64], |row| row.get::<_, bool>(0),
        ).map_err(|e| e.to_string())?;
        let rebuild_lexical = head.as_ref().is_some_and(|m| {
            m.producer_hashes.get("lexical").map(String::as_str) != Some(LEXICAL_PRODUCER)
        });
        let full_scan = rebuild_chunks
            || rebuild_facts
            || rebuild_lexical
            || curr_gen == 0
            || wt.indexed_generation != Some(curr_gen)
            || new_loss
            || params["force"] == true
            || head.as_ref().is_some_and(|m| {
                m.coverage
                    .as_ref()
                    .is_none_or(|coverage| coverage.max_files != max_files)
                    || m.policy_hash != policy_hash
                    || m.unresolved_gaps != health.unobserved_by_limit
            });
        if !full_scan
            && unconsumed.is_empty()
            && head.as_ref().is_some_and(|m| m.epoch == expected_epoch)
        {
            let result = json!({
                "state": "completed", "noOp": true, "generation": curr_gen,
                "filesParsed": 0, "filesHashed": 0, "cursor": committed_cursor,
                "uncertainty": !health.complete || head.as_ref().and_then(|m| m.coverage.as_ref()).is_some_and(|c| c.truncated),
                "unresolvedGaps": health.unobserved_by_limit,
                "coverage": head.as_ref().and_then(|m| m.coverage.clone()),
                "sourceDigest": head.as_ref().map(|m| &m.source_digest),
                "retrievalDigest": head.as_ref().map(|m| &m.retrieval_digest),
                "overlayRevision": wt.overlay.current_revision(),
            });
            // An SDK query barrier has no durable outcome when it didn't publish.
            // Explicit reconciliation IDs and all publications retain their receipts.
            if params["queryBarrier"] != true {
                request.persist(&tx, &result, curr_gen, committed_cursor)?;
            }
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(result);
        }

        let mut candidate_paths = BTreeSet::new();
        let mut deleted_paths = BTreeSet::new();
        let mut max_seq = head.as_ref().map(|m| m.journal_cursor).unwrap_or(0);

        for ev in &unconsumed {
            max_seq = max_seq.max(ev.seq);
            match &ev.kind {
                WatchEventKind::Deleted => {
                    deleted_paths.insert(ev.path.clone());
                    candidate_paths.remove(&ev.path);
                }
                WatchEventKind::Renamed { from } => {
                    deleted_paths.insert(from.clone());
                    candidate_paths.remove(from);
                    deleted_paths.remove(&ev.path);
                    candidate_paths.insert(ev.path.clone());
                }
                WatchEventKind::Modified => {
                    deleted_paths.remove(&ev.path);
                    candidate_paths.insert(ev.path.clone());
                }
                WatchEventKind::Gap { .. } => {}
            }
        }

        // Edits to existing files leave the fair selection unchanged. Refill
        // only on a membership change at capacity or an integrity barrier.
        let mut file_coverage =
            head.as_ref()
                .and_then(|m| m.coverage.clone())
                .unwrap_or(FileCoverage {
                    max_files,
                    skipped_files: 0,
                    skipped_prefixes: Vec::new(),
                    truncated: false,
                });
        let mut additions = 0;
        let mut removals = !deleted_paths.is_empty();
        if !full_scan {
            for path in &candidate_paths {
                if !wt.imports.contains(path) {
                    additions += 1;
                } else if !checked_path(&root_path, path)
                    .ok()
                    .and_then(|p| std::fs::symlink_metadata(p).ok())
                    .is_some_and(|m| m.is_file() && eligible_size(path, m.len()))
                {
                    removals = true;
                }
            }
        }
        let reselect = full_scan
            || (file_coverage.truncated && (removals || additions > 0))
            || wt.imports.len() + additions > max_files;
        if reselect {
            wt.walks += 1;
            let (selected, coverage) = walk_eligible_files(&root_path, &matcher, max_files)?;
            file_coverage = coverage;
            let selected: BTreeSet<_> = selected.into_iter().collect();
            deleted_paths = wt
                .imports
                .paths()
                .filter(|p| !selected.contains(*p))
                .cloned()
                .collect();
            if full_scan {
                candidate_paths = selected;
            } else {
                candidate_paths.extend(deleted_paths.iter().cloned());
                candidate_paths.retain(|p| selected.contains(p));
                candidate_paths.extend(selected.into_iter().filter(|p| !wt.imports.contains(p)));
            }
        }
        if full_scan {
            // Overflow can advance next_seq without retaining an event. This
            // bounded source walk covers exactly the acknowledged journal tail.
            max_seq = tx
                .query_row(
                    "SELECT next_seq FROM journal_state WHERE repository_id=?1 AND worktree_id=?2",
                    params![h.repository_id, h.worktree_id],
                    |r| r.get::<_, i64>(0).map(|s| s as u64),
                )
                .optional()
                .map_err(|e| e.to_string())?
                .unwrap_or(max_seq);
        }

        let mut files_hashed = 0usize;
        let mut files_parsed = 0usize;
        let mut changed_for_closure = Vec::new();
        let mut imports = BTreeMap::new();
        #[cfg(all(unix, any(test, target_os = "macos")))]
        let mut published_stamps: Vec<(String, crate::watch::StartupStamp)> = Vec::new();
        // 2. Process modified / discovered files incrementally
        for rel_path in &candidate_paths {
            if matcher.is_excluded(rel_path) {
                deleted_paths.insert(rel_path.clone());
                continue;
            }
            let abs_path = checked_path(&root_path, rel_path)?;
            let meta = match std::fs::symlink_metadata(&abs_path) {
                Ok(m) if m.is_file() && eligible_size(rel_path, m.len()) => m,
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
                _ => {
                    deleted_paths.insert(rel_path.clone());
                    continue;
                }
            };
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_nanos() as i64)
                .unwrap_or(0);
            let byte_len = meta.len() as i64;

            let prev_meta: Option<(i64, i64, String)> = tx
                .query_row(
                    "SELECT byte_len, mtime_ns, content_sha256 FROM worktree_files
                     WHERE repository_id=?1 AND worktree_id=?2 AND path=?3",
                    params![h.repository_id, h.worktree_id, rel_path],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?;

            let bytes = std::fs::read(&abs_path).map_err(|e| e.to_string())?;
            let Ok(text) = std::str::from_utf8(&bytes) else {
                deleted_paths.insert(rel_path.clone());
                continue;
            };
            files_hashed += 1;
            wt.hashed_files_count += 1;
            #[cfg(all(unix, any(test, target_os = "macos")))]
            published_stamps.push((
                rel_path.clone(),
                crate::watch::StartupStamp::from_metadata(&meta),
            ));
            let digest = content_sha256(&bytes);

            if let Some((_, prev_mtime, ref prev_sha)) = prev_meta {
                if prev_sha == &digest && !rebuild_facts {
                    // The import index was hydrated at this transaction's head.
                    // Only producer upgrades need the unchanged file's full facts.
                    if rebuild_lexical || rebuild_chunks {
                        let json: String = tx.query_row("SELECT parsed_json FROM worktree_files WHERE repository_id=?1 AND worktree_id=?2 AND path=?3", params![h.repository_id, h.worktree_id, rel_path], |r| r.get(0)).map_err(|e| e.to_string())?;
                        let facts = serde_json::from_str::<ParsedFileFacts>(&json)
                            .map_err(|e| e.to_string())?;
                        if rebuild_lexical {
                            index_parsed_file(
                                &tx,
                                &h.repository_id,
                                &h.worktree_id,
                                rel_path,
                                text,
                                &facts,
                            )?;
                        }
                        if rebuild_chunks {
                            vectors::inventory(&tx, &h, rel_path, &digest, text, &facts)
                                .map_err(|e| e.to_string())?;
                        }
                    }
                    if prev_mtime != mtime_ns {
                        tx.execute(
                            "UPDATE worktree_files SET mtime_ns=?1 WHERE repository_id=?2 AND worktree_id=?3 AND path=?4",
                            params![mtime_ns, h.repository_id, h.worktree_id, rel_path],
                        )
                        .map_err(|e| e.to_string())?;
                    }
                    continue;
                }
            }

            let (facts, cache_hit) = parse_file_cached(&tx, rel_path, text, &policy_hash, now)?;
            if !cache_hit {
                files_parsed += 1;
                wt.parse_attempts += 1;
            }
            changed_for_closure.push(rel_path.clone());

            let parsed_json = serde_json::to_string(&facts).map_err(|e| e.to_string())?;
            tx
                .execute(
                    "INSERT INTO worktree_files (
                       repository_id, worktree_id, path, language, content_sha256, byte_len, mtime_ns, parsed_json
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(repository_id, worktree_id, path) DO UPDATE SET
                       language=excluded.language,
                       content_sha256=excluded.content_sha256,
                       byte_len=excluded.byte_len,
                       mtime_ns=excluded.mtime_ns,
                       parsed_json=excluded.parsed_json",
                    params![
                        h.repository_id,
                        h.worktree_id,
                        rel_path,
                        facts.language,
                        digest,
                        byte_len,
                        mtime_ns,
                        parsed_json
                    ],
                )
                .map_err(|e| e.to_string())?;

            // Refresh symbol occurrences for this file
            tx
                .execute(
                    "DELETE FROM symbol_occurrences WHERE repository_id=?1 AND worktree_id=?2 AND path=?3",
                    params![h.repository_id, h.worktree_id, rel_path],
                )
                .map_err(|e| e.to_string())?;
            let pkg = package_of_path(rel_path);
            // Disambiguate only repeated declarations with identical signatures.
            // Inserting a different declaration must not renumber later symbols.
            let mut symbol_disambiguators = BTreeMap::new();
            for sym in &facts.symbols {
                let identity = (&sym.qualified_owner, &sym.kind, &sym.name, &sym.signature);
                let next = symbol_disambiguators.entry(identity).or_insert(0u32);
                let disambiguator = *next;
                *next = next.saturating_add(1);
                let sk = StableSymbolKey {
                    repository_id: h.repository_id.clone(),
                    language: facts.language.clone(),
                    package: pkg.clone(),
                    qualified_owner: sym.qualified_owner.clone(),
                    normalized_signature: format!("{}:{}:{}", sym.kind, sym.name, sym.signature),
                    disambiguator,
                };
                tx.execute(
                    "INSERT OR REPLACE INTO symbol_occurrences (
                           repository_id, worktree_id, stable_key, symbol_name, kind, path,
                           content_digest, start_line, end_line, producer, confidence
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![
                        h.repository_id,
                        h.worktree_id,
                        sk.canonical_id(),
                        sym.name,
                        sym.kind,
                        rel_path,
                        digest,
                        sym.start_line as i64,
                        sym.end_line as i64,
                        PRODUCER_STRUCTURAL_VERSION,
                        0.95_f64
                    ],
                )
                .map_err(|e| e.to_string())?;
            }

            index_parsed_file(
                &tx,
                &h.repository_id,
                &h.worktree_id,
                rel_path,
                text,
                &facts,
            )?;

            vectors::inventory(&tx, &h, rel_path, &digest, text, &facts)
                .map_err(|e| e.to_string())?;
            imports.insert(rel_path.clone(), facts.imports);
        }
        // 1. Apply deletions
        for del in &deleted_paths {
            tx.execute(
                "DELETE FROM worktree_files WHERE repository_id=?1 AND worktree_id=?2 AND path=?3",
                params![h.repository_id, h.worktree_id, del],
            )
            .map_err(|e| e.to_string())?;
            tx
                .execute(
                    "DELETE FROM symbol_occurrences WHERE repository_id=?1 AND worktree_id=?2 AND path=?3",
                    params![h.repository_id, h.worktree_id, del],
                )
                .map_err(|e| e.to_string())?;
            delete_file_lexical(&tx, &h.repository_id, &h.worktree_id, del)?;
            changed_for_closure.push(del.clone());
        }

        // Stage only changed import specifiers. The published graph stays
        // intact through CAS, receipt persistence and any rollback.
        let invalidated_dependents = wt.imports.invalidated(&wt.graph, &changed_for_closure);
        let (precise_sha, precise_edges) = precise::reconcile(
            &tx,
            &self.objects_dir,
            head.as_ref(),
            &invalidated_dependents,
            now,
        )?;

        // Compute deterministic source digest across `worktree_files`
        let source_digest = compute_worktree_source_digest(&tx, &h.repository_id, &h.worktree_id)?;
        let summary_blob = serde_json::to_vec(&json!({
            "repositoryId": h.repository_id,
            "worktreeId": h.worktree_id,
            "sourceDigest": source_digest,
            "policyHash": policy_hash,
            "coverage": file_coverage,
            "producerVersions": { "structural": PRODUCER_STRUCTURAL_VERSION, "lexical": LEXICAL_PRODUCER },
            "cursor": max_seq,
        }))
        .map_err(|e| e.to_string())?;
        let artifact_sha = write_synced_artifact(
            &tx,
            &self.objects_dir,
            "generation-summary",
            &summary_blob,
            now,
        )?;

        let watch_unobserved = health.unobserved_by_limit;
        let mut cleared_gap_scopes: Vec<String> = gaps
            .into_iter()
            .map(|(s, _)| s)
            .filter(|scope| watch_unobserved.binary_search(scope).is_err())
            .collect();
        let mut manifest = GenerationManifest {
            schema: 2,
            repository_id: h.repository_id.clone(),
            worktree_id: h.worktree_id.clone(),
            generation: 0,
            parent_generation: curr_gen,
            epoch: expected_epoch,
            source_digest: source_digest.clone(),
            retrieval_digest: artifact_sha.clone(),
            policy_hash,
            producer_hashes: BTreeMap::from([
                ("structural".into(), PRODUCER_STRUCTURAL_VERSION.into()),
                ("lexical".into(), LEXICAL_PRODUCER.into()),
                ("semantic".into(), vectors::PRODUCER.into()),
            ]),
            journal_cursor: max_seq,
            unresolved_gaps: watch_unobserved.clone(),
            segment_checksums: BTreeMap::from([("summary".into(), artifact_sha.clone())]),
            coverage: Some(file_coverage.clone()),
            vector_coverage: vectors::coverage(&tx, &h).map_err(|e| e.to_string())?,
            published_at_ms: now,
        };

        precise::bind(&mut manifest, precise_sha);
        let retrieval_digest = manifest.retrieval_digest.clone();
        let objects: Vec<_> = manifest.segment_checksums.values().cloned().collect();
        let pub_outcome = publish_in_transaction(
            &tx,
            &op_id,
            curr_gen,
            expected_epoch,
            manifest,
            &objects,
            &cleared_gap_scopes,
            now,
        )?;

        // Publication may have lost its CAS or stopped at a retry cursor.
        // Report the journal gaps that actually survived this transaction.
        let remaining = list_unresolved_gaps(&tx, &h.repository_id, &h.worktree_id)?;
        let mut unresolved_gaps = watch_unobserved;
        unresolved_gaps.extend(remaining.iter().map(|(scope, _)| scope.clone()));
        unresolved_gaps.sort();
        unresolved_gaps.dedup();
        let result = json!({
            "state": if pub_outcome.committed { "completed" } else { "conflict" },
            "operationId": op_id,
            "committed": pub_outcome.committed,
            "generation": pub_outcome.generation,
            "cursor": pub_outcome.journal_cursor,
            "uncertainty": !pub_outcome.committed || !unresolved_gaps.is_empty() || file_coverage.truncated || pub_outcome.journal_cursor < max_seq,
            "unresolvedGaps": unresolved_gaps,
            "coverage": file_coverage,
            "overlayRevision": wt.overlay.current_revision().max(pub_outcome.journal_cursor),
            "sourceDigest": if pub_outcome.committed { Some(&source_digest) } else { head.as_ref().map(|m| &m.source_digest) },
            "retrievalDigest": if pub_outcome.committed { Some(&retrieval_digest) } else { head.as_ref().map(|m| &m.retrieval_digest) },
            "filesHashed": files_hashed,
            "filesParsed": files_parsed,
            "invalidatedClosure": invalidated_dependents,
            "reason": pub_outcome.reason,
        });
        if pub_outcome.committed && !pub_outcome.idempotent_replay {
            cleared_gap_scopes.retain(|s| !remaining.iter().any(|(path, _)| path == s));
            request.persist(
                &tx,
                &result,
                pub_outcome.generation,
                pub_outcome.journal_cursor,
            )?;
            tx.commit().map_err(|e| e.to_string())?;
            #[cfg(all(unix, any(test, target_os = "macos")))]
            if let Some(watcher) = wt.watcher.as_mut() {
                watcher.acknowledge_published_files(&published_stamps);
            }
            if invalidated_dependents.len() > 16 || files_parsed > 16 {
                let _ = self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
                let _ = optimize_lexical(&self.conn);
                let _ = self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
            }
            wt.imports.update(&mut wt.graph, imports, &deleted_paths);
            if let Some(edges) = precise_edges {
                precise::install(&mut wt.graph, edges);
            }
            wt.hydrated = true;
            wt.parsed_files_count += files_parsed as u64;
            wt.skipped_unchanged_count += (files_hashed - files_parsed) as u64;
            wt.graph_generation = Some(pub_outcome.generation);
            wt.indexed_generation = Some(pub_outcome.generation);
            wt.overlay
                .commit_through(pub_outcome.journal_cursor, &cleared_gap_scopes);
            for (path, _) in remaining {
                wt.overlay.add_gap(&path);
            }
            let _ = collect_unreachable_objects(&mut self.conn, &self.objects_dir, &self.pins, now);
        } else if pub_outcome.committed && pub_outcome.idempotent_replay {
            tx.commit().map_err(|e| e.to_string())?;
        } else {
            let _ = tx.rollback();
        }

        // Failed CAS attempts have no committed receipt. Keep only bounded
        // diagnostics for them, keyed by the same scope as the durable records.
        if !pub_outcome.committed {
            if self.operations.len() >= 256 {
                self.operations.pop_first();
            }
            self.operations.insert(
                (h.repository_id, h.worktree_id, op_id.clone()),
                OperationRecord {
                    operation_id: op_id,
                    method: "reconcile".into(),
                    state: "conflict".into(),
                    generation: pub_outcome.generation,
                    cursor: pub_outcome.journal_cursor,
                    cancelled: false,
                    updated_at_ms: now,
                },
            );
        }

        Ok(result)
    }

    fn op_query(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        let mode = params
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("search");
        let query_str = params.get("query").and_then(Value::as_str).unwrap_or("");
        let limit = params
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(12)
            .clamp(1, 100) as usize;
        let query_linear_override: Option<Option<LinearRankerModel>> =
            match params.get("linearRanker") {
                Some(Value::String(s)) if s == "fixed" => Some(None),
                Some(v) if v.is_object() => serde_json::from_value::<LinearRankerModel>(v.clone())
                    .ok()
                    .map(Some),
                _ => None,
            };
        let editor_adm: Option<EditorOverlayAdmission> = params
            .get("editorOverlay")
            .and_then(|v| serde_json::from_value(v.clone()).ok());

        if editor_adm
            .as_ref()
            .is_some_and(|scope| scope.client_id != h.client_id)
        {
            return Err("Editor scope belongs to another client".into());
        }
        let hybrid = matches!(mode, "search" | "explain") && !params["queryVector"].is_null();
        // Bind each channel, file lookup and response identity to one SQLite snapshot.
        let _snapshot = self
            .conn
            .unchecked_transaction()
            .map_err(|e| e.to_string())?;
        let head = read_head_manifest(&self.conn, &h.repository_id, &h.worktree_id)?;
        let generation = head.as_ref().map(|m| m.generation).unwrap_or(0);

        let wt = self
            .worktrees
            .entry((h.repository_id.clone(), h.worktree_id.clone()))
            .or_default();
        wt.vector_requests += u64::from(hybrid);
        let matcher = wt.observe_watch(&h);
        wt.sync_overlay(&self.conn, &h, &matcher)?;
        if mode != "lookup_files" && mode != "commands" {
            ensure_worktree_hydrated(
                &self.conn,
                &h.repository_id,
                &h.worktree_id,
                wt,
                &self.objects_dir,
                head.as_ref(),
            )?;
        }
        let view = view::QueryView::new(&self.conn, &h, &matcher, wt, editor_adm.as_ref(), params);
        let unresolved_gaps = wt.unresolved_gaps(head.as_ref(), &matcher);
        let cursor = head.as_ref().map_or(0, |m| m.journal_cursor);
        let overlay_revision = view.overlay_revision;
        let has_uncertainty = generation == 0
            || !unresolved_gaps.is_empty()
            || head
                .as_ref()
                .and_then(|m| m.coverage.as_ref())
                .is_some_and(|c| c.truncated)
            || overlay_revision != cursor
            || !view.live.is_empty();

        let source_digest = head.as_ref().map(|m| m.source_digest.clone());
        let published_at_ms = head.as_ref().map(|m| m.published_at_ms);
        // A focused lookup must stay bounded on a cold attach too. For other
        // modes the import index already holds one entry per published file.
        let total_indexed = if mode == "lookup_files" {
            None
        } else if wt.hydrated && wt.graph_generation == head.as_ref().map(|m| m.generation) {
            Some(wt.imports.len() as i64)
        } else {
            // Commands skip graph hydration, including after another writer publishes.
            Some(self.conn.query_row(
                "SELECT count(*) FROM worktree_files WHERE repository_id=?1 AND worktree_id=?2",
                params![h.repository_id, h.worktree_id], |r| r.get::<_, i64>(0),
            ).map_err(|e| e.to_string())?)
        };

        let response = |mut body: Value| {
            let metadata = json!({
                "state": "completed", "mode": mode, "generation": generation,
                "sourceDigest": source_digest, "publishedAtMs": published_at_ms,
                "retrievalDigest": head.as_ref().map(|m| &m.retrieval_digest),
                "livePathOmitted": view.omitted.get(),
                "overlayRevision": overlay_revision, "cursor": cursor,
                "uncertainty": has_uncertainty, "unresolvedGaps": unresolved_gaps,
                "coverage": head.as_ref().and_then(|m| m.coverage.as_ref()),
                "watchCoverage": wt.watcher.as_ref().map(NativeWorkspaceWatcher::coverage),
                "producerVersions": head.as_ref().map(|m| &m.producer_hashes),
            });
            if let Some(total) = total_indexed {
                body["totalIndexed"] = json!(total);
            }
            if let Value::Object(fields) = metadata {
                body.as_object_mut().unwrap().extend(fields);
            }
            Ok(body)
        };

        if mode == "lookup_files" {
            return response(json!({"results": view.lookup_files(&params["paths"])?}));
        }
        if mode == "commands" {
            return response(json!({"commands": view.commands(query_str, limit)?}));
        }
        let graph = wt.imports.view(
            &wt.graph,
            view.live
                .iter()
                .map(|(&path, file)| (path, file.as_ref().map(|f| f.details.imports.as_slice())))
                .collect(),
        );

        // Exact `path` mode
        if mode == "path" {
            let from = params.get("from").and_then(Value::as_str).unwrap_or("");
            let to = params.get("to").and_then(Value::as_str).unwrap_or("");
            let sp = if view.eligible(from) && view.eligible(to) {
                graph.shortest_path(from, to, |path| view.eligible(path))
            } else {
                None
            };
            return response(json!({ "path": sp }));
        }

        // Exact `neighbors` mode
        if mode == "neighbors" {
            let target = params
                .get("target")
                .and_then(Value::as_str)
                .or_else(|| params.get("from").and_then(Value::as_str))
                .unwrap_or(query_str);
            if !view.visible(target) {
                return response(
                    json!({"outgoing":[], "incoming":[], "edges":[], "unknownClosure":true}),
                );
            }
            let outgoing: Vec<_> = graph
                .outgoing(target)
                .into_iter()
                .filter(|p| view.eligible(p))
                .take(limit)
                .collect();
            let incoming: Vec<_> = graph
                .incoming(target)
                .into_iter()
                .filter(|p| view.eligible(p))
                .take(limit)
                .collect();
            let edges: Vec<_> = graph
                .edges_for_file(target)
                .into_iter()
                .filter(|e| outgoing.contains(&e.to))
                .collect();
            return response(json!({
                "outgoing": outgoing, "incoming": incoming, "edges": edges,
                "unknownClosure": graph.has_unknown_closure(target),
            }));
        }

        // An explicit reference target takes priority over any query text.
        let ref_target = params
            .get("target")
            .and_then(Value::as_str)
            .or_else(|| params.get("from").and_then(Value::as_str))
            .or_else(|| params.get("to").and_then(Value::as_str))
            .unwrap_or("");
        if mode == "references" && !ref_target.is_empty() {
            return response(view.references(
                &graph,
                &[ref_target.to_owned()],
                limit,
                has_uncertainty,
            )?);
        }
        let effective_query = if query_str.trim().is_empty() && !ref_target.is_empty() {
            ref_target
        } else {
            query_str
        };

        // Gather candidate channels (`lexical`, `symbol`, `graph`, plus live overlay!)
        let lex_budget = crate::rank::TOP_CANDIDATES_PER_CHANNEL;
        let mut lex_cands = Vec::new();
        if matches!(mode, "search" | "explain") {
            for path in view.explicit_paths(effective_query, &wt.imports) {
                let from_overlay = view.live.contains_key(path.as_str());
                lex_cands.push(ChannelCandidate {
                    path,
                    raw_score: 1.0,
                    producer: if from_overlay {
                        "live-overlay"
                    } else {
                        "worktree"
                    }
                    .into(),
                    match_kind: "path".into(),
                    start_line: 1,
                    end_line: 1,
                    from_overlay,
                    confidence: 1.0,
                });
            }
        }
        let explicit_count = lex_cands.len();
        for ov_path in view.hits(effective_query) {
            if lex_cands[..explicit_count]
                .iter()
                .any(|c| c.path == ov_path)
            {
                continue;
            }
            lex_cands.push(ChannelCandidate {
                path: ov_path,
                raw_score: 25.0,
                producer: "live-overlay".into(),
                match_kind: "overlay-token".into(),
                start_line: 1,
                end_line: 20,
                from_overlay: true,
                confidence: 0.9,
            });
        }
        for hit in search_lexical_filtered(
            &self.conn,
            &h.repository_id,
            &h.worktree_id,
            effective_query,
            lex_budget,
            |path| view.base_eligible(path),
        )? {
            if lex_cands[..explicit_count]
                .iter()
                .any(|c| c.path == hit.path)
            {
                continue;
            }
            lex_cands.push(ChannelCandidate {
                path: hit.path,
                raw_score: hit.bm25_score,
                producer: "sqlite-fts5".into(),
                match_kind: "bm25".into(),
                start_line: 1,
                end_line: 25,
                from_overlay: false,
                confidence: 0.85,
            });
        }

        if explicit_count > 0 {
            lex_cands.truncate(lex_budget);
        }

        let lex_rank_map: BTreeMap<&str, usize> = lex_cands
            .iter()
            .enumerate()
            .map(|(i, c)| (c.path.as_str(), i))
            .collect();

        let mut sym_cands = Vec::new();
        {
            let trimmed = effective_query.trim();
            if !trimmed.is_empty() {
                let probe_tokens = extract_symbol_probe_tokens(trimmed);
                let mut sym_acc: BTreeMap<String, ChannelCandidate> = BTreeMap::new();
                let explicit: BTreeSet<_> = trimmed
                    .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '$')
                    .filter(|word| word.len() >= 3)
                    .collect();
                for (&path, live) in &view.live {
                    let Some(file) = live else { continue };
                    if !view.eligible(path) {
                        continue;
                    }
                    if let Some((_, start, end)) = file
                        .details
                        .definitions
                        .iter()
                        .find(|(name, _, _)| explicit.contains(name.as_str()))
                    {
                        sym_acc.insert(
                            path.into(),
                            ChannelCandidate {
                                path: path.into(),
                                raw_score: 20.0,
                                producer: "live-overlay".into(),
                                match_kind: "definition".into(),
                                start_line: *start,
                                end_line: *end,
                                from_overlay: true,
                                confidence: 0.95,
                            },
                        );
                    }
                }
                let mut exact_stmt = self
                    .conn
                    .prepare_cached(
                        "SELECT path, start_line, end_line, producer, confidence
                         FROM symbol_occurrences INDEXED BY idx_symbol_occ_lookup
                         WHERE repository_id=?1 AND worktree_id=?2 AND symbol_name = ?3 COLLATE NOCASE",
                    )
                    .map_err(|e| e.to_string())?;

                for (probe_tok, is_compound) in &probe_tokens {
                    let exact_rows: Vec<(String, u32, u32, String, f64)> = exact_stmt
                        .query_map(params![h.repository_id, h.worktree_id, probe_tok], |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, i64>(1)? as u32,
                                r.get::<_, i64>(2)? as u32,
                                r.get::<_, String>(3)?,
                                r.get::<_, f64>(4)?,
                            ))
                        })
                        .map_err(|e| e.to_string())?
                        .filter_map(Result::ok)
                        .filter(|r| view.base_eligible(&r.0))
                        .take(crate::rank::TOP_CANDIDATES_PER_CHANNEL)
                        .collect();
                    if exact_rows.is_empty() {
                        continue;
                    }
                    // Skip ubiquitous generic method/variable names (`query`, `get`, `status`) on multi-word queries
                    // while rewarding rare or compound symbol definitions with inverse-frequency weighting!
                    let distinct_paths: BTreeSet<&str> =
                        exact_rows.iter().map(|r| r.0.as_str()).collect();
                    let df = distinct_paths.len();
                    let max_plain_df = if probe_tokens.len() >= 4 { 3 } else { 8 };
                    if !*is_compound && probe_tokens.len() > 1 && df > max_plain_df {
                        continue;
                    }
                    let base = if *is_compound { 20.0 } else { 10.0 };
                    let bonus = base / (1.0 + (df as f64).ln());
                    let named = explicit.contains(probe_tok.as_str())
                        && (*is_compound || trimmed.eq_ignore_ascii_case(probe_tok));
                    let mut credited = BTreeSet::new();
                    for r in exact_rows {
                        if !credited.insert(r.0.clone()) {
                            continue;
                        }
                        let entry =
                            sym_acc
                                .entry(r.0.clone())
                                .or_insert_with(|| ChannelCandidate {
                                    path: r.0,
                                    raw_score: 0.0,
                                    producer: r.3,
                                    match_kind: "symbol".into(),
                                    start_line: r.1,
                                    end_line: r.2,
                                    from_overlay: false,
                                    confidence: r.4,
                                });
                        if named && entry.match_kind != "definition" {
                            entry.match_kind = "definition".into();
                            entry.start_line = r.1;
                            entry.end_line = r.2;
                        }
                        entry.raw_score += bonus;
                        entry.confidence = entry.confidence.max(r.4);
                    }
                }

                // Indexed B-tree prefix range probe (`symbol_name >= lo COLLATE NOCASE AND symbol_name < hi COLLATE NOCASE`),
                // bounded by inverse document frequency so ubiquitous prefixes (`get*`, `test*`) are ignored!
                {
                    let mut pfx_stmt = self
                        .conn
                        .prepare_cached(
                            "SELECT path, start_line, end_line, producer, confidence
                             FROM symbol_occurrences INDEXED BY idx_symbol_occ_lookup
                             WHERE repository_id=?1 AND worktree_id=?2
                               AND symbol_name > ?3 COLLATE NOCASE
                               AND symbol_name < ?4 COLLATE NOCASE",
                        )
                        .map_err(|e| e.to_string())?;
                    for (probe_tok, is_compound) in probe_tokens.iter().filter(|(_, c)| *c).take(16)
                    {
                        let Some(upper_bound) = next_nocase_ascii_prefix_bound(probe_tok) else {
                            continue;
                        };
                        let pfx_rows: Vec<(String, u32, u32, String, f64)> = pfx_stmt
                            .query_map(
                                params![h.repository_id, h.worktree_id, probe_tok, upper_bound],
                                |r| {
                                    Ok((
                                        r.get::<_, String>(0)?,
                                        r.get::<_, i64>(1)? as u32,
                                        r.get::<_, i64>(2)? as u32,
                                        r.get::<_, String>(3)?,
                                        r.get::<_, f64>(4)?,
                                    ))
                                },
                            )
                            .map_err(|e| e.to_string())?
                            .filter_map(Result::ok)
                            .filter(|r| view.base_eligible(&r.0))
                            .take(crate::rank::TOP_CANDIDATES_PER_CHANNEL)
                            .collect();
                        if pfx_rows.is_empty() {
                            continue;
                        }
                        let distinct_paths: BTreeSet<&str> =
                            pfx_rows.iter().map(|r| r.0.as_str()).collect();
                        let df = distinct_paths.len();
                        let max_df = if *is_compound { 24 } else { 5 };
                        if df > max_df {
                            continue;
                        }
                        let base = if *is_compound { 14.0 } else { 7.0 };
                        let bonus = base / (1.0 + (df as f64).ln());
                        let mut credited = BTreeSet::new();
                        for r in pfx_rows {
                            if !credited.insert(r.0.clone()) {
                                continue;
                            }
                            let entry =
                                sym_acc
                                    .entry(r.0.clone())
                                    .or_insert_with(|| ChannelCandidate {
                                        path: r.0,
                                        raw_score: 0.0,
                                        producer: r.3,
                                        match_kind: "symbol".into(),
                                        start_line: r.1,
                                        end_line: r.2,
                                        from_overlay: false,
                                        confidence: r.4,
                                    });
                            entry.raw_score += bonus;
                            entry.confidence = entry.confidence.max(r.4);
                        }
                    }
                }

                let q_low = trimmed.to_ascii_lowercase();
                let wants_test = q_low.contains("test") || q_low.contains("spec");
                sym_cands = sym_acc
                    .into_values()
                    .map(|mut c| {
                        let p_low = c.path.to_ascii_lowercase();
                        if !wants_test
                            && (p_low.contains("/__tests__/")
                                || p_low.contains(".test.")
                                || p_low.contains(".spec."))
                        {
                            c.raw_score *= 0.65;
                        }
                        c
                    })
                    .collect();
                sym_cands.sort_by(|a, b| {
                    b.raw_score
                        .total_cmp(&a.raw_score)
                        .then_with(|| {
                            lex_rank_map
                                .get(a.path.as_str())
                                .copied()
                                .unwrap_or(usize::MAX)
                                .cmp(
                                    &lex_rank_map
                                        .get(b.path.as_str())
                                        .copied()
                                        .unwrap_or(usize::MAX),
                                )
                        })
                        .then_with(|| a.path.cmp(&b.path))
                });
            }
        }

        if mode == "references" {
            let seeds = if sym_cands.is_empty() {
                &lex_cands
            } else {
                &sym_cands
            };
            let targets: Vec<_> = seeds.iter().take(5).map(|c| c.path.clone()).collect();
            return response(view.references(&graph, &targets, limit, has_uncertainty)?);
        }

        let mut grp_cands = Vec::new();
        let q_low_for_grp = effective_query.to_ascii_lowercase();
        let wants_test_grp = q_low_for_grp.contains("test") || q_low_for_grp.contains("spec");
        let mut grp_acc: BTreeMap<String, f64> = BTreeMap::new();
        for (rank_i, seed) in lex_cands
            .iter()
            .take(4)
            .chain(sym_cands.iter().take(3))
            .enumerate()
        {
            let weight = 5.0 / (1.0 + rank_i as f64 * 0.6);
            let neighbors = graph
                .outgoing(&seed.path)
                .into_iter()
                .chain(graph.incoming(&seed.path));
            for nb in neighbors.filter(|path| view.eligible(path)) {
                // In ordinary `search` mode, only boost graph neighbors that also have lexical relevance
                // (or are outgoing dependencies of the top-2 seeds), preventing unrelated importer fans from hijacking RRF!
                let lex_bonus = match lex_rank_map.get(nb.as_str()) {
                    Some(&r) => 1.5 / (1.0 + r as f64 * 0.1),
                    None if rank_i < 2 => 0.35,
                    None => continue,
                };
                let mut delta = weight * lex_bonus;
                let nb_low = nb.to_ascii_lowercase();
                if !wants_test_grp
                    && (nb_low.contains("/__tests__/")
                        || nb_low.contains(".test.")
                        || nb_low.contains(".spec."))
                {
                    delta *= 0.4;
                }
                *grp_acc.entry(nb).or_default() += delta;
            }
        }
        let mut sorted_grp: Vec<(String, f64)> = grp_acc.into_iter().collect();
        sorted_grp.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        for (nb, score) in sorted_grp
            .into_iter()
            .take(crate::rank::TOP_CANDIDATES_PER_CHANNEL)
        {
            grp_cands.push(ChannelCandidate {
                from_overlay: view.live.contains_key(nb.as_str()),
                path: nb,
                raw_score: score,
                producer: "dependency-graph".into(),
                match_kind: "neighbor".into(),
                start_line: 1,
                end_line: 15,
                confidence: 0.8,
            });
        }

        let effective_linear = match &query_linear_override {
            Some(opt) => opt.as_ref(),
            None => self.linear_model.as_ref(),
        };
        let mut search_vectors = |search_mode| {
            self.vector_cache.candidates(
                &self.conn,
                &h,
                &view,
                params,
                head.as_ref(),
                !unresolved_gaps.is_empty(),
                search_mode,
            )
        };
        let vector = hybrid.then(|| search_vectors(vectors::SearchMode::Automatic));
        let vector_hits = vector.as_ref().and_then(|v| v.as_ref().ok());
        let rank = |model| {
            rank_candidates(
                effective_query,
                false,
                &lex_cands,
                &sym_cands,
                &grp_cands,
                vector_hits.map(|v| v.candidates.as_slice()),
                FusionWeights::default(),
                model,
                limit,
                |p| view.eligible(p),
            )
        };
        let vector_method = vector_hits.map(|v| if v.used_hnsw { "hnsw" } else { "exhaustive" });
        let mut report = rank(effective_linear);
        // Compare the actual channel order on a single admitted view. Ordinary
        // searches incur neither a second ranking nor an exhaustive vector scan.
        let diagnostics = if mode == "explain" && params["rankDiagnostics"] == true {
            let k = limit.min(10);
            let paths = |items: &[ChannelCandidate]| {
                let mut seen = BTreeSet::new();
                items
                    .iter()
                    .filter(|c| view.eligible(&c.path) && seen.insert(&c.path))
                    .take(k)
                    .map(|c| c.path.clone())
                    .collect::<Vec<_>>()
            };
            let probe = |result: vectors::VectorResults| paths(&result.candidates);
            let (exact, ann) = if vector_hits.is_some() {
                (
                    Some(probe(
                        search_vectors(vectors::SearchMode::Exhaustive).map_err(str::to_string)?,
                    )),
                    Some(probe(
                        search_vectors(vectors::SearchMode::GraphProbe).map_err(str::to_string)?,
                    )),
                )
            } else {
                (None, None)
            };
            let fixed = rank(None);
            let ranked = |r: &crate::rank::RankingExecutionReport| {
                r.candidates
                    .iter()
                    .take(k)
                    .map(|c| c.path.clone())
                    .collect::<Vec<_>>()
            };
            let model = effective_linear.filter(|m| m.validate().is_ok());
            Some(json!({
                "lexical": paths(&lex_cands), "symbol": paths(&sym_cands), "graph": paths(&grp_cands),
                "vector": vector_hits.map(|v| paths(&v.candidates)),
                "vectorMethod": vector_method,
                "exactVector": exact, "hnswVector": ann,
                "fused": ranked(&fixed), "reranked": model.map(|_| ranked(&report)),
                "rankerChecksum": model.map(|m| &m.checksum_sha256),
            }))
        } else {
            None
        };

        if let Some(Err(reason)) = vector {
            report.omitted_channels.retain(|s| s != "vector:disabled");
            report.omitted_channels.push(reason.into());
        }

        let results: Vec<Value> = report
            .candidates
            .iter()
            .map(|c| {
                let mut matched_on: Vec<String> = Vec::new();
                for mk in &c.match_kinds {
                    let label = match mk.as_str() {
                        "symbol" | "definition" => "symbol",
                        "neighbor" | "reference-caller" => "graph",
                        "bm25" | "overlay-token" => "content",
                        other => other,
                    };
                    if !matched_on.iter().any(|m| m == label) {
                        matched_on.push(label.to_string());
                    }
                }
                if matched_on.is_empty() {
                    matched_on.push("content".into());
                }
                let mut related_files: Vec<Value> = Vec::new();
                for dep in graph
                    .outgoing(&c.path)
                    .into_iter()
                    .filter(|p| p != &c.path && view.eligible(p))
                {
                    related_files.push(json!({
                        "path": dep,
                        "score": 0.6,
                        "reason": "imports",
                    }));
                    if related_files.len() >= 5 {
                        break;
                    }
                }
                if related_files.len() < 5 {
                    for caller in graph.incoming(&c.path) {
                        if caller == c.path
                            || !view.eligible(&caller)
                            || related_files.iter().any(|rf| rf["path"] == caller.as_str())
                        {
                            continue;
                        }
                        related_files.push(json!({
                            "path": caller,
                            "score": 0.5,
                            "reason": "imported-by",
                        }));
                        if related_files.len() >= 5 {
                            break;
                        }
                    }
                }
                let mut item = json!({
                    "path": c.path,
                    "score": c.final_score,
                    "matchedOn": matched_on,
                    "range": { "startLine": c.start_line, "endLine": c.end_line },
                    "fromOverlay": c.from_overlay,
                    "uncertainty": c.from_overlay || has_uncertainty,
                });
                if !related_files.is_empty() {
                    item["relatedFiles"] = json!(related_files);
                }
                view.metadata(&c.path, &mut item)?;
                if mode == "explain" {
                    item["explain"] = json!({
                        "range": { "startLine": c.start_line, "endLine": c.end_line },
                        "match": c.match_kinds,
                        "producer": c.producers,
                        "rawScore": c.channel_raw_scores,
                        "fusedScore": c.fused_rrf_score,
                        "linearScore": c.linear_score,
                        "eligibility": c.eligibility,
                        "omissions": {
                            "channels": report.omitted_channels,
                            "filteredCandidates": report.omitted_candidates,
                        },
                    });
                }
                Ok(item)
            })
            .collect::<Result<_, String>>()?;

        let mut body = json!({
            "fusionMode": report.fusion_mode,
            "activeChannels": report.active_channels,
            "omittedChannels": report.omitted_channels,
            "results": results,
        });
        if let Some(method) = vector_method {
            body["vectorMethod"] = json!(method);
        }
        if let Some(diagnostics) = diagnostics {
            body["rankDiagnostics"] = diagnostics;
        }
        response(body)
    }

    fn op_read_evidence(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        let path = params
            .get("path")
            .and_then(Value::as_str)
            .ok_or("read_evidence requires path")?;
        if path.contains("..") || path.starts_with('/') || path.contains('\0') {
            return Err("Invalid relative path for read_evidence".into());
        }
        let start_line = params
            .get("startLine")
            .and_then(Value::as_u64)
            .unwrap_or(1)
            .max(1) as usize;
        let max_lines = params
            .get("maxLines")
            .and_then(Value::as_u64)
            .unwrap_or(80)
            .clamp(1, 400) as usize;

        let root = Path::new(&h.canonical_root);
        let abs = checked_path(root, path)?;
        let wt = self
            .worktrees
            .entry((h.repository_id.clone(), h.worktree_id.clone()))
            .or_default();
        let matcher = wt.observe_watch(&h);
        if matcher.is_excluded(path) {
            return Err("Excluded evidence path".into());
        }
        let meta = std::fs::symlink_metadata(&abs).map_err(|e| e.to_string())?;
        if !meta.is_file() || meta.file_type().is_symlink() {
            return Err("Evidence target is not a regular file".into());
        }
        if meta.len() > 2 * 1024 * 1024 {
            return Err("Evidence target exceeds 2 MiB limit".into());
        }
        let content = std::fs::read_to_string(&abs).map_err(|e| e.to_string())?;
        let all_lines: Vec<&str> = content.lines().collect();
        let total = all_lines.len();
        let from_idx = (start_line - 1).min(total);
        let to_idx = (from_idx + max_lines).min(total);
        let snippet = all_lines[from_idx..to_idx].join("\n");
        let next_line = if to_idx < total {
            Some(to_idx + 1)
        } else {
            None
        };

        Ok(json!({
            "state": "completed",
            "path": path,
            "startLine": start_line,
            "endLine": to_idx,
            "totalLines": total,
            "snippet": snippet,
            "nextStartLine": next_line,
            "digest": content_sha256(content.as_bytes()),
        }))
    }

    fn op_watch_health(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        let wt = self
            .worktrees
            .entry((h.repository_id.clone(), h.worktree_id.clone()))
            .or_default();
        if wt.watcher.is_some() {
            wt.observe_watch(&h);
        }
        if let Some(ref watcher) = wt.watcher {
            Ok(json!({
                "state": "completed",
                "watch": watcher.health(),
            }))
        } else {
            Ok(json!({
                "state": "completed",
                "watch": {
                    "adapter": "inactive",
                    "complete": false,
                    "watchedDirectories": 0,
                    "excludedByPolicy": [],
                    "unobservedByLimit": ["."],
                }
            }))
        }
    }

    fn op_get_status(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        let head = read_head_manifest(&self.conn, &h.repository_id, &h.worktree_id)?;
        let generation = head.as_ref().map(|m| m.generation).unwrap_or(0);
        let wt = self
            .worktrees
            .entry((h.repository_id.clone(), h.worktree_id.clone()))
            .or_default();
        let matcher = wt.observe_watch(&h);
        wt.sync_overlay(&self.conn, &h, &matcher)?;
        let unresolved_gaps = wt.unresolved_gaps(head.as_ref(), &matcher);
        let fd_count = count_open_fds();
        Ok(json!({
            "state": "completed",
            "protocolVersion": crate::IPC_PROTOCOL_V2,
            "stateDir": self.state_dir.to_string_lossy(),
            "generation": generation,
            "cursor": wt.overlay.committed_cursor(),
            "sourceDigest": head.as_ref().map(|m| &m.source_digest),
            "retrievalDigest": head.as_ref().map(|m| &m.retrieval_digest),
            "overlayRevision": wt.overlay_revision(),
            "pendingOverlayPaths": wt.overlay.pending_count() + wt.pending_watch.overlay.pending_count(),
            "publishedAtMs": head.as_ref().map(|m| m.published_at_ms),
            "totalIndexed": self.conn.query_row(
                "SELECT count(*) FROM worktree_files WHERE repository_id=?1 AND worktree_id=?2",
                params![h.repository_id,h.worktree_id], |row| row.get::<_, i64>(0),
            ).map_err(|e| e.to_string())?,
            "coverage": head.as_ref().and_then(|m| m.coverage.as_ref()),
            "watchCoverage": wt.watcher.as_ref().map(NativeWorkspaceWatcher::coverage),
            "uncertainty": generation == 0 || head.as_ref().and_then(|m| m.coverage.as_ref()).is_some_and(|c| c.truncated)
                || !unresolved_gaps.is_empty() || wt.overlay_revision() != wt.overlay.committed_cursor(),
            "unresolvedGaps": unresolved_gaps,
            "metrics": {
                "droppedWork": self.dropped_work,
                "fdCount": fd_count,
                "restartCount": self.restart_count,
                "fullGraphHydrations": wt.full_graph_hydrations,
                "walksTotal": wt.walks,
                "vectorRequestsTotal": wt.vector_requests,
                "hashedFilesTotal": wt.hashed_files_count,
                "parseAttemptsTotal": wt.parse_attempts,
                "parsedFilesTotal": wt.parsed_files_count,
                "skippedUnchangedTotal": wt.skipped_unchanged_count,
            }
        }))
    }

    fn op_recover(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        // Capture losses observed by read-only requests before the recovery
        // report takes its durable snapshot and the live overlay is reset.
        if let Some(wt) = self
            .worktrees
            .get_mut(&(h.repository_id.clone(), h.worktree_id.clone()))
        {
            wt.journal_watch(&mut self.conn, &h, Vec::new(), now_ms(), true)?;
        }
        let report = recover_worktree(
            &mut self.conn,
            &self.objects_dir,
            &h.repository_id,
            &h.worktree_id,
            now_ms(),
        )?;
        if let Some(wt) = self
            .worktrees
            .get_mut(&(h.repository_id.clone(), h.worktree_id.clone()))
        {
            wt.hydrated = false;
            wt.overlay = WorkspaceOverlay::new();
            wt.overlay_synced = false;
            wt.indexed_generation = None;
            for g in &report.unresolved_gaps {
                wt.overlay.add_gap(g);
            }
        }
        Ok(json!({
            "state": "completed",
            "recovery": report,
        }))
    }

    fn op_operation_status(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        let id = params["operationId"]
            .as_str()
            .ok_or("Missing operationId")?;
        let stored = self
            .conn
            .query_row(
                "SELECT s.method,s.generation,s.cursor,s.updated_at_ms,r.result_json
             FROM operation_scopes s JOIN request_receipts r USING(operation_id)
             WHERE s.operation_id=?1 AND s.repository_id=?2 AND s.worktree_id=?3",
                params![id, h.repository_id, h.worktree_id],
                |row| {
                    Ok((
                        OperationRecord {
                            operation_id: id.to_owned(),
                            method: row.get(0)?,
                            state: "completed".into(),
                            generation: row.get(1)?,
                            cursor: u64::try_from(row.get::<_, i64>(2)?)
                                .map_err(|_| rusqlite::Error::IntegralValueOutOfRange(2, -1))?,
                            updated_at_ms: row.get(3)?,
                            cancelled: false,
                        },
                        row.get::<_, String>(4)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some((operation, raw)) = stored {
            let result: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            return Ok(json!({"state":"completed", "operation":operation, "result":result}));
        }
        let key = (h.repository_id, h.worktree_id, id.to_owned());
        Ok(json!({"state":"completed", "operation":self.operations.get(&key)}))
    }

    fn op_cancel(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        let mut released_pin = false;
        if let Some(pin_id) = params.get("pinHandle").and_then(Value::as_str) {
            released_pin = self.release_pin(&h, pin_id);
        }
        // Completed writes and rejected CAS attempts are terminal. Cancelling
        // a reader releases its pin without rewriting either outcome.
        Ok(json!({
            "state": "completed",
            "releasedPin": released_pin,
        }))
    }

    fn release_pin(&mut self, h: &ScopedHandle, pin_id: &str) -> bool {
        self.pins.get_live(pin_id, now_ms()).is_some_and(|p| {
            p.client_id == h.client_id
                && p.repository_id == h.repository_id
                && p.worktree_id == h.worktree_id
        }) && self.pins.release(pin_id)
    }

    fn op_release(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        if let Some(pin_id) = params.get("pinHandle").and_then(Value::as_str) {
            let released = self.release_pin(&h, pin_id);
            return Ok(json!({"state":"completed","released":released}));
        }
        if let Some(wt) = self
            .worktrees
            .get_mut(&(h.repository_id.clone(), h.worktree_id.clone()))
        {
            wt.overlay.discard_client_buffers(&h.client_id);
        }
        self.handles.remove(&h.handle_id);
        Ok(json!({ "state": "completed", "released": true }))
    }

    fn op_shutdown(&mut self, params: &Value) -> Result<Value, String> {
        self.op_release(params)?;
        self.shutdown_flag = true;
        let _ = self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        Ok(json!({ "state": "completed", "shutdown": true }))
    }
}

fn ensure_worktree_hydrated(
    conn: &Connection,
    repository_id: &str,
    worktree_id: &str,
    wt: &mut WorktreeRuntime,
    objects_dir: &Path,
    head: Option<&GenerationManifest>,
) -> Result<(), String> {
    let generation = head.map(|m| m.generation);
    if wt.hydrated && wt.graph_generation == generation {
        return Ok(());
    }
    // Hydrate dependency graph from persisted `worktree_files` so cold `neighbors` / `path` work before reconcile
    let mut stmt = conn
        .prepare(
            "SELECT path, parsed_json FROM worktree_files
             WHERE repository_id=?1 AND worktree_id=?2 ORDER BY path ASC",
        )
        .map_err(|e| e.to_string())?;
    #[derive(Deserialize)]
    struct ImportFacts {
        imports: Vec<String>,
    }
    let mut rows = stmt
        .query(params![repository_id, worktree_id])
        .map_err(|e| e.to_string())?;
    let mut file_imports = BTreeMap::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let path = row.get(0).map_err(|e| e.to_string())?;
        let facts: ImportFacts = view::read_facts(row)?;
        file_imports.insert(path, facts.imports);
    }
    // Install both layers together. A failed compiler restore must leave the
    // preceding graph and its generation in sync.
    let mut imports = ImportIndex::default();
    let mut graph = DependencyGraph::new();
    imports.update(&mut graph, file_imports, &BTreeSet::new());
    precise::hydrate(objects_dir, head, &mut graph)?;
    wt.imports = imports;
    wt.graph = graph;
    wt.graph_generation = generation;
    wt.hydrated = true;
    if head.is_some() {
        wt.full_graph_hydrations += 1;
    }
    Ok(())
}

fn extract_symbol_probe_tokens(query: &str) -> Vec<(String, bool)> {
    const STOP: &[&str] = &[
        "the", "and", "for", "with", "from", "that", "this", "what", "when", "where", "does",
        "into", "file", "files", "path", "paths", "code", "mode", "modes", "tool", "then", "than",
    ];
    let mut seen = BTreeSet::new();
    let mut compound = Vec::new();
    let mut plain = Vec::new();
    let mut words_in_order = Vec::new();
    for raw in query.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '$') {
        if raw.len() < 3 || raw.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            continue;
        }
        let lower = raw.to_ascii_lowercase();
        if STOP.contains(&lower.as_str()) {
            continue;
        }
        words_in_order.push(raw.to_string());
        if !seen.insert(lower) {
            continue;
        }
        let has_upper = raw.chars().any(|c| c.is_ascii_uppercase());
        let has_lower = raw.chars().any(|c| c.is_ascii_lowercase());
        let is_comp = (has_upper && has_lower) || raw.contains('_') || raw.contains('$');
        if is_comp {
            compound.push((raw.to_string(), true));
        } else {
            plain.push((raw.to_string(), false));
        }
    }
    // Also probe joined adjacent words (`query` + `index` -> `queryIndex` via NOCASE) as compound symbols!
    let mut joined_compounds = Vec::new();
    for i in 0..words_in_order.len() {
        if i + 1 < words_in_order.len() {
            let joined = format!("{}{}", words_in_order[i], words_in_order[i + 1]);
            let lower = joined.to_ascii_lowercase();
            if joined.len() >= 6 && joined.len() <= 64 && seen.insert(lower) {
                joined_compounds.push((joined, true));
            }
        }
        if i + 2 < words_in_order.len() {
            let joined3 = format!(
                "{}{}{}",
                words_in_order[i],
                words_in_order[i + 1],
                words_in_order[i + 2]
            );
            let lower = joined3.to_ascii_lowercase();
            if joined3.len() >= 9 && joined3.len() <= 64 && seen.insert(lower) {
                joined_compounds.push((joined3, true));
            }
        }
    }
    plain.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then_with(|| a.0.cmp(&b.0)));
    compound.extend(plain);
    compound.extend(joined_compounds);
    compound.truncate(20);
    compound
}

struct RequestReceipt<'a> {
    request: Option<(String, String)>,
    handle: &'a ScopedHandle,
    method: &'a str,
}

impl<'a> RequestReceipt<'a> {
    fn new(h: &'a ScopedHandle, method: &'a str, params: &Value) -> Result<Self, String> {
        let Some(id) = params.get("operationId").and_then(Value::as_str) else {
            return Ok(Self {
                request: None,
                handle: h,
                method,
            });
        };
        let mut payload = params.clone();
        payload.as_object_mut().unwrap().remove("handle");
        let identity = serde_json::to_vec(&(
            method,
            &h.canonical_root,
            &h.repository_id,
            &h.worktree_id,
            payload,
        ))
        .map_err(|e| e.to_string())?;
        Ok(Self {
            request: Some((id.into(), content_sha256(&identity))),
            handle: h,
            method,
        })
    }

    fn replay(&self, conn: &Connection) -> Result<Option<Value>, String> {
        let Some((id, hash)) = &self.request else {
            return Ok(None);
        };
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT request_hash,result_json FROM request_receipts WHERE operation_id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((saved, result)) = row else {
            return Ok(None);
        };
        if saved != *hash {
            return Err("operationId reused with different request".into());
        }
        serde_json::from_str(&result)
            .map(Some)
            .map_err(|e| e.to_string())
    }

    fn persist(
        &self,
        conn: &rusqlite::Transaction<'_>,
        result: &Value,
        generation: i64,
        cursor: u64,
    ) -> Result<(), String> {
        if let Some((id, hash)) = &self.request {
            conn.execute(
                "INSERT INTO request_receipts VALUES (?1, ?2, ?3)",
                params![id, hash, result.to_string()],
            )
            .map_err(|e| e.to_string())?;
            let cursor =
                i64::try_from(cursor).map_err(|_| "Journal cursor exceeds SQLite integer range")?;
            conn.execute(
                "INSERT INTO operation_scopes VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![
                    id,
                    self.handle.repository_id,
                    self.handle.worktree_id,
                    self.method,
                    generation,
                    cursor,
                    now_ms()
                ],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

fn next_nocase_ascii_prefix_bound(prefix: &str) -> Option<String> {
    let mut bytes = prefix.to_ascii_lowercase().into_bytes();
    let last = bytes.last_mut()?;
    if !last.is_ascii() || *last >= 0x7e {
        return None;
    }
    *last += 1;
    String::from_utf8(bytes).ok()
}

fn checked_path(root: &Path, path: &str) -> Result<PathBuf, String> {
    let mut abs = root.to_path_buf();
    if path.is_empty() || path.contains(['\\', '\0', ':']) {
        return Err("Invalid workspace path".into());
    }
    for part in path.split('/') {
        if matches!(part, "" | "." | "..") {
            return Err("Invalid workspace component".into());
        }
        abs.push(part);
        if std::fs::symlink_metadata(&abs).is_ok_and(|m| m.is_symlink()) {
            return Err("Workspace symlink refused".into());
        }
    }
    Ok(abs)
}

fn checked_path_with_dir_cache(
    root: &Path,
    path: &str,
    dir_cache: &mut BTreeMap<PathBuf, bool>,
) -> Result<PathBuf, String> {
    let mut abs = root.to_path_buf();
    if path.is_empty() || path.contains(['\\', '\0', ':']) {
        return Err("Invalid workspace path".into());
    }
    let parts: Vec<&str> = path.split('/').collect();
    for (idx, part) in parts.iter().enumerate() {
        if matches!(*part, "" | "." | "..") {
            return Err("Invalid workspace component".into());
        }
        abs.push(part);
        if idx + 1 < parts.len() {
            let ok = if let Some(&cached) = dir_cache.get(&abs) {
                cached
            } else {
                let valid = std::fs::symlink_metadata(&abs)
                    .map(|m| m.is_dir() && !m.file_type().is_symlink())
                    .unwrap_or(false);
                dir_cache.insert(abs.clone(), valid);
                valid
            };
            if !ok {
                return Err("Workspace symlink or missing ancestor refused".into());
            }
        }
    }
    Ok(abs)
}

fn eligible_size(path: &str, size: u64) -> bool {
    let ext = path
        .rsplit_once('.')
        .map_or(String::new(), |(_, ext)| ext.to_ascii_lowercase());
    match ext.as_str() {
        "uasset" | "umap" | "assets" | "png" | "jpg" | "jpeg" | "gif" | "bmp" | "tiff" | "tif"
        | "webp" | "ico" | "svg" | "dds" | "tga" | "psd" | "exr" | "hdr" | "mp3" | "wav"
        | "ogg" | "flac" | "aac" | "m4a" | "wma" | "opus" | "mp4" | "mov" | "avi" | "mkv"
        | "webm" | "wmv" | "flv" | "anim" | "controller" | "mat" | "cub" | "physicmaterial"
        | "class" | "jar" | "war" | "dll" | "lib" | "exe" | "so" | "dylib" | "o" | "a" | "zip"
        | "tar" | "gz" | "rar" | "7z" | "bz2" | "xz" | "dmg" | "iso" | "pkg" | "deb" | "rpm"
        | "pdf" | "docx" | "xlsx" | "pptx" | "epub" | "sqlite" | "db" | "bin" | "dat" => false,
        _ => size <= 500_000,
    }
}

pub(crate) fn walk_eligible_files(
    root: &Path,
    matcher: &IgnoreMatcher,
    max_files: usize,
) -> Result<(Vec<String>, FileCoverage), String> {
    let mut all = Vec::new();
    let canon = std::fs::canonicalize(root).map_err(|e| e.to_string())?;
    let mut stack = vec![canon.clone()];
    while let Some(dir) = stack.pop() {
        let rd = std::fs::read_dir(&dir).map_err(|e| e.to_string())?;
        for entry in rd {
            let p = entry.map_err(|e| e.to_string())?.path();
            let meta = std::fs::symlink_metadata(&p).map_err(|e| e.to_string())?;
            if meta.file_type().is_symlink() {
                continue;
            }
            let Some(rel) = crate::watch::normalize_under_root(&canon, &p) else {
                continue;
            };
            if matcher.excluded_entry(&rel, meta.is_dir()) {
                continue;
            }
            if meta.is_dir() {
                stack.push(p);
            } else if meta.is_file() && eligible_size(&rel, meta.len()) {
                all.push(rel);
            }
        }
    }
    all.sort();
    if all.len() <= max_files {
        return Ok((
            all,
            FileCoverage {
                max_files,
                skipped_files: 0,
                skipped_prefixes: vec![],
                truncated: false,
            },
        ));
    }
    let count = all.len();
    let mut buckets = BTreeMap::<String, std::collections::VecDeque<String>>::new();
    for file in all {
        let prefix = file
            .split_once('/')
            .map_or("<root>", |(prefix, _)| prefix)
            .to_owned();
        buckets.entry(prefix).or_default().push_back(file);
    }
    let mut selected = Vec::with_capacity(max_files);
    while selected.len() < max_files {
        buckets.retain(|_, files| {
            if selected.len() < max_files {
                if let Some(file) = files.pop_front() {
                    selected.push(file);
                }
            }
            !files.is_empty()
        });
    }
    let skipped_prefixes = buckets.into_keys().collect();
    let skipped_files = count - selected.len();
    let coverage = FileCoverage {
        max_files,
        skipped_files,
        skipped_prefixes,
        truncated: skipped_files > 0,
    };
    Ok((selected, coverage))
}

fn import_candidates(from_path: &str, specifiers: &[String]) -> Vec<Vec<String>> {
    let parent = from_path.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
    let mut probes = Vec::new();
    'specifier: for spec in specifiers {
        if !spec.starts_with('.') {
            continue;
        }
        let mut parts: Vec<&str> = if parent.is_empty() {
            Vec::new()
        } else {
            parent.split('/').collect()
        };
        for seg in spec.split('/') {
            match seg {
                "." | "" => {}
                ".." => {
                    if parts.pop().is_none() {
                        continue 'specifier;
                    }
                }
                other => parts.push(other),
            }
        }
        let base = parts.join("/");
        let mut candidates = vec![base.clone()];
        // TypeScript ESM imports commonly reference `./foo.js` / `./foo.mjs` / `./foo.jsx` for `.ts` / `.mts` / `.tsx` sources
        if let Some(stem) = base.strip_suffix(".js") {
            candidates.push(format!("{stem}.ts"));
            candidates.push(format!("{stem}.tsx"));
            candidates.push(format!("{stem}.d.ts"));
        } else if let Some(stem) = base.strip_suffix(".jsx") {
            candidates.push(format!("{stem}.tsx"));
            candidates.push(format!("{stem}.ts"));
        } else if let Some(stem) = base.strip_suffix(".mjs") {
            candidates.push(format!("{stem}.mts"));
            candidates.push(format!("{stem}.ts"));
        } else if let Some(stem) = base.strip_suffix(".cjs") {
            candidates.push(format!("{stem}.cts"));
            candidates.push(format!("{stem}.ts"));
        }
        candidates.extend([
            format!("{base}.ts"),
            format!("{base}.tsx"),
            format!("{base}.js"),
            format!("{base}.jsx"),
            format!("{base}.rs"),
            format!("{base}.py"),
            format!("{base}/index.ts"),
            format!("{base}/index.tsx"),
            format!("{base}/index.js"),
            format!("{base}/mod.rs"),
        ]);
        probes.push(candidates);
    }
    probes
}

fn compute_worktree_source_digest(
    conn: &Connection,
    repository_id: &str,
    worktree_id: &str,
) -> Result<String, String> {
    let mut stmt = conn
        .prepare(
            "SELECT path, content_sha256 FROM worktree_files
             WHERE repository_id=?1 AND worktree_id=?2 ORDER BY path ASC",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = stmt
        .query(params![repository_id, worktree_id])
        .map_err(|e| e.to_string())?;
    let mut h = Sha256::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        // Stream SQLite's borrowed bytes in the same canonical path order.
        let bytes = |column: usize| {
            row.get_ref(column)
                .map_err(|e| e.to_string())?
                .as_bytes()
                .map_err(|e| e.to_string())
        };
        h.update(bytes(0)?);
        h.update(b"=");
        h.update(bytes(1)?);
        h.update(b"\n");
    }
    let bytes = h.finalize();
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::from("sha256:");
    for &b in &bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    Ok(out)
}

fn count_open_fds() -> usize {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_dir("/proc/self/fd")
            .map(|rd| rd.count())
            .unwrap_or(0)
    }
    #[cfg(not(target_os = "linux"))]
    {
        0
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconcile_is_atomic_replayable_and_repairs_offline_changes() {
        let dir = std::env::temp_dir().join(format!("openbuff-reconcile-{}", std::process::id()));
        let root = dir.join("ws");
        let state = dir.join("state");
        std::fs::create_dir_all(&root).unwrap();
        let a = root.join("a.ts");
        let b = root.join("b.ts");
        std::fs::write(&a, "export function alpha() {}").unwrap();
        std::fs::write(&b, "export function bravo() {}").unwrap();
        let canon = std::fs::canonicalize(&root)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let open = || {
            let mut engine = IntelligenceEngine::open(&state).unwrap();
            let handle = engine.issue_scoped_handle("cli", &canon, "repo", "tree", 60_000);
            (engine, handle.handle_id)
        };
        let (mut engine, handle) = open();
        let initial = json!({"handle":handle,"operationId":"initial"});
        let first = engine.op_reconcile(&initial).unwrap();
        let old_mtime = std::fs::metadata(&a).unwrap().modified().unwrap();
        std::fs::write(&a, "export function delta() {}").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&a)
            .unwrap()
            .set_modified(old_mtime)
            .unwrap();
        std::fs::write(
            &b,
            "import { delta } from './a';\nexport function bravo() { delta(); }",
        )
        .unwrap();
        let changes = json!({"handle":handle,"operationId":"dirty","changes":[{"path":"a.ts"},{"path":"b.ts"}]});
        let receipt = engine.op_apply_mutations(&changes).unwrap();
        assert_eq!(receipt, engine.op_apply_mutations(&changes).unwrap());
        assert!(engine
            .op_apply_mutations(&json!({"handle":handle,"operationId":"dirty","changes":[]}))
            .is_err());
        let result = engine
            .op_reconcile(&json!({"handle":handle,"expectedEpoch":99}))
            .unwrap();
        assert_eq!(result["state"], "conflict");
        assert_eq!(engine.op_reconcile(&initial).unwrap(), first);
        assert!(engine
            .op_reconcile(&json!({"handle":handle,"operationId":"initial","expectedEpoch":99}))
            .is_err());
        let graph = || {
            engine
                .worktrees
                .get(&("repo".into(), "tree".into()))
                .unwrap()
        };
        assert!(graph().graph.outgoing("b.ts").is_empty());
        assert_eq!(graph().parsed_files_count, 2);
        assert_eq!(graph().parse_attempts, 4);
        assert!(search_lexical(&engine.conn, "repo", "tree", "delta", 5)
            .unwrap()
            .is_empty());
        assert_eq!(
            search_lexical(&engine.conn, "repo", "tree", "alpha", 5)
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            read_head_manifest(&engine.conn, "repo", "tree")
                .unwrap()
                .unwrap()
                .generation,
            1
        );
        engine.conn.execute_batch("CREATE TRIGGER fail_publish BEFORE INSERT ON worktree_heads BEGIN SELECT RAISE(ABORT,'fixture'); END;").unwrap();
        assert!(engine.op_reconcile(&json!({"handle":handle})).is_err());
        assert!(search_lexical(&engine.conn, "repo", "tree", "delta", 5)
            .unwrap()
            .is_empty());
        engine
            .conn
            .execute_batch("DROP TRIGGER fail_publish")
            .unwrap();
        let updated = engine.op_reconcile(&json!({"handle":handle})).unwrap();
        assert_eq!(updated["filesHashed"], 2);
        assert_eq!(updated["filesParsed"], 2);
        std::fs::write(
            &b,
            "import { delta } from './a';\nexport const other = delta();",
        )
        .unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let inc = loop {
            let res = engine.op_reconcile(&json!({"handle":handle})).unwrap();
            if res["noOp"] != true || std::time::Instant::now() >= deadline {
                break res;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        };
        assert_eq!(inc["filesHashed"], 1);
        assert_eq!(
            engine
                .op_query(&json!({"handle":handle,"mode":"neighbors","target":"b.ts"}))
                .unwrap()["outgoing"],
            json!(["a.ts"])
        );
        drop(engine);
        std::fs::write(root.join("removed.ts"), "export const temporary = 1;").unwrap();
        let (mut engine, handle) = open();
        assert_eq!(
            engine
                .op_reconcile(&json!({"handle":handle,"operationId":"initial"}))
                .unwrap(),
            first
        );
        assert_eq!(
            engine.op_reconcile(&json!({"handle":handle})).unwrap()["filesHashed"],
            3
        );
        assert_eq!(
            engine
                .op_query(&json!({"handle":handle,"mode":"neighbors","target":"b.ts"}))
                .unwrap()["outgoing"],
            json!(["a.ts"])
        );
        drop(engine);
        std::fs::remove_file(root.join("removed.ts")).unwrap();
        let (mut engine, handle) = open();
        assert_eq!(
            engine.op_reconcile(&json!({"handle":handle})).unwrap()["filesHashed"],
            2
        );
        assert!(search_lexical(&engine.conn, "repo", "tree", "temporary", 5)
            .unwrap()
            .is_empty());
        drop(engine);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn engine_supports_one_file_incremental_update_noop_refresh_and_10k_burst_convergence() {
        let dir = std::env::temp_dir().join(format!("openbuff-eng-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let ws1 = dir.join("ws1");
        let ws2 = dir.join("ws2");
        let state = dir.join("state");
        std::fs::create_dir_all(ws1.join("src")).unwrap();
        std::fs::create_dir_all(ws2.join("src")).unwrap();
        std::fs::write(
            ws1.join("src/alpha.ts"),
            "export function computeAlphaScore() { return 1; }\n",
        )
        .unwrap();
        std::fs::write(
            ws1.join("src/beta.ts"),
            "import { computeAlphaScore } from './alpha';\nexport function runBeta() { return computeAlphaScore(); }\n",
        )
        .unwrap();
        std::fs::write(
            ws2.join("src/other.ts"),
            "export function isolatedWorktreeFn() { return 2; }\n",
        )
        .unwrap();

        let canon1 = std::fs::canonicalize(&ws1)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let canon2 = std::fs::canonicalize(&ws2)
            .unwrap()
            .to_string_lossy()
            .to_string();

        let mut engine = IntelligenceEngine::open(&state).unwrap();
        let h1 = engine.issue_scoped_handle("cli-1", &canon1, "repo-1", "wt-1", 60_000);
        let h2 = engine.issue_scoped_handle("cli-2", &canon2, "repo-1", "wt-2", 60_000);

        // Initial full reconcile on wt-1 and wt-2
        let r1 = engine
            .dispatch_v2("reconcile", json!({ "handle": h1.handle_id }))
            .unwrap();
        assert_eq!(r1["generation"], 1);
        assert_eq!(r1["filesParsed"], 2);

        let r2 = engine
            .dispatch_v2("reconcile", json!({ "handle": h2.handle_id }))
            .unwrap();
        assert_eq!(r2["generation"], 1);
        assert_eq!(r2["filesParsed"], 1);

        // No-change refresh performs ZERO source/graph work!
        let noop = engine
            .dispatch_v2("reconcile", json!({ "handle": h1.handle_id }))
            .unwrap();
        assert_eq!(noop["noOp"], true);
        assert_eq!(noop["filesParsed"], 0);
        assert_eq!(noop["filesHashed"], 0);

        // One-file edit hashes and parses ONLY 1 file and computes reverse closure!
        std::fs::write(
            ws1.join("src/alpha.ts"),
            "export function computeAlphaScore() { return 42; }\nexport function brandNewSymbol() {}\n",
        )
        .unwrap();
        engine
            .dispatch_v2(
                "apply_mutations",
                json!({
                    "handle": h1.handle_id,
                    "changes": [{ "path": "src/alpha.ts", "kind": "modified" }]
                }),
            )
            .unwrap();

        // Before reconcile, live overlay already returns `brandNewSymbol` with uncertainty=true!
        let live_q = engine
            .dispatch_v2(
                "query",
                json!({ "handle": h1.handle_id, "mode": "explain", "query": "brandNewSymbol" }),
            )
            .unwrap();
        assert_eq!(live_q["results"][0]["path"], "src/alpha.ts");
        assert_eq!(live_q["results"][0]["fromOverlay"], true);

        // Reconcile parses ONLY `src/alpha.ts` (1 file) and invalidates `src/beta.ts`!
        let inc = engine
            .dispatch_v2("reconcile", json!({ "handle": h1.handle_id }))
            .unwrap();
        assert_eq!(inc["filesHashed"], 1);
        assert_eq!(inc["filesParsed"], 1);
        let closure: Vec<String> =
            serde_json::from_value(inc["invalidatedClosure"].clone()).unwrap();
        assert!(closure.contains(&"src/alpha.ts".to_string()));
        assert!(closure.contains(&"src/beta.ts".to_string()));

        // Reader pin on gen 2 stays valid across 10,000-change burst!
        let pin = engine
            .dispatch_v2("open_generation", json!({ "handle": h1.handle_id }))
            .unwrap();
        assert_eq!(pin["generation"], 2);

        // Exercise a 10,000-event burst across 200 distinct paths with bounded queue (maxPendingEvents = 128) -> collapses excess to durable gap and converges cleanly!
        let mut burst = Vec::with_capacity(10_000);
        for i in 0..10_000 {
            burst.push(json!({
                "path": format!("src/burst_{}.ts", i % 200),
                "kind": "modified",
                "content": format!("export const v_{i} = {i};")
            }));
        }
        for i in 0..25 {
            std::fs::write(
                ws1.join(format!("src/burst_{i}.ts")),
                format!("export function convergedBurstFn{i}() {{ return {i}; }}\n"),
            )
            .unwrap();
        }
        let mut_res = engine
            .dispatch_v2(
                "apply_mutations",
                json!({
                    "handle": h1.handle_id,
                    "maxPendingEvents": 128,
                    "changes": burst,
                }),
            )
            .unwrap();
        assert_eq!(mut_res["applied"], 10_000);
        assert!(mut_res["collapsedToGap"].as_u64().unwrap() > 0);

        // Converge after burst -> all 25 burst files are indexed and searchable, wt-2 stays isolated!
        let conv = engine
            .dispatch_v2("reconcile", json!({ "handle": h1.handle_id }))
            .unwrap();
        assert_eq!(conv["committed"], true);
        let post_q = engine
            .dispatch_v2(
                "query",
                json!({ "handle": h1.handle_id, "mode": "search", "query": "convergedBurstFn24" }),
            )
            .unwrap();
        assert_eq!(post_q["results"][0]["path"], "src/burst_24.ts");

        // Worktree 2 never sees wt-1's burst files
        let wt2_q = engine
            .dispatch_v2(
                "query",
                json!({ "handle": h2.handle_id, "mode": "search", "query": "convergedBurstFn24" }),
            )
            .unwrap();
        assert!(wt2_q["results"].as_array().unwrap().is_empty());

        // Zero full-graph hydrations occurred across all queries
        assert_eq!(engine.full_graph_hydrations(), 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cold_restart_masks_offline_deletes_marks_uncertainty_and_preserves_multiline_esm_edges() {
        let dir =
            std::env::temp_dir().join(format!("openbuff-cold-restart-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let ws = dir.join("ws");
        let state = dir.join("state");
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(
            ws.join("src/a.ts"),
            "export class SnapshotManager {\n  public getSnapshotIdentity(): string {\n    return 'v1';\n  }\n}\n",
        )
        .unwrap();
        std::fs::write(
            ws.join("src/b.ts"),
            "import {\n  SnapshotManager,\n} from './a.js';\nexport function useSnapshot() {\n  return new SnapshotManager().getSnapshotIdentity();\n}\n",
        )
        .unwrap();
        std::fs::write(
            ws.join("src/offline_deleted.ts"),
            "export function offlineDeletedTokenXYZ() { return 99; }\n",
        )
        .unwrap();

        let canon = std::fs::canonicalize(&ws)
            .unwrap()
            .to_string_lossy()
            .to_string();

        // Phase 1: Index initial generation and verify multi-line ESM import + class method symbol
        {
            let mut engine = IntelligenceEngine::open(&state).unwrap();
            let h = engine.issue_scoped_handle("cli", &canon, "repo", "wt", 60_000);
            let rec = engine
                .dispatch_v2("reconcile", json!({ "handle": h.handle_id }))
                .unwrap();
            assert_eq!(rec["generation"], 1);

            let nb = engine
                .dispatch_v2(
                    "query",
                    json!({ "handle": h.handle_id, "mode": "neighbors", "target": "src/b.ts" }),
                )
                .unwrap();
            assert_eq!(nb["outgoing"], json!(["src/a.ts"]));

            // Edit function body of `src/b.ts` -> unchanged dependency edge MUST remain intact!
            std::fs::write(
                ws.join("src/b.ts"),
                "import {\n  SnapshotManager,\n} from './a.js';\nexport function useSnapshot() {\n  const mgr = new SnapshotManager();\n  return mgr.getSnapshotIdentity() + '-v2';\n}\n",
            )
            .unwrap();
            engine
                .dispatch_v2("reconcile", json!({ "handle": h.handle_id }))
                .unwrap();
            let nb_after_edit = engine
                .dispatch_v2(
                    "query",
                    json!({ "handle": h.handle_id, "mode": "neighbors", "target": "src/b.ts" }),
                )
                .unwrap();
            assert_eq!(nb_after_edit["outgoing"], json!(["src/a.ts"]));
        }

        // Phase 2: Delete `src/offline_deleted.ts` while service is stopped!
        std::fs::remove_file(ws.join("src/offline_deleted.ts")).unwrap();

        // Phase 3: Reopen engine and query BEFORE reconcile:
        // - Deleted file MUST NOT be returned!
        // - Surviving files MUST carry `uncertainty: true` until reconciled!
        // - Cold `neighbors` MUST already resolve `src/b.ts -> src/a.ts`!
        {
            let mut engine = IntelligenceEngine::open(&state).unwrap();
            let h = engine.issue_scoped_handle("cli", &canon, "repo", "wt", 60_000);

            let q_del = engine
                .dispatch_v2(
                    "query",
                    json!({ "handle": h.handle_id, "mode": "search", "query": "offlineDeletedTokenXYZ" }),
                )
                .unwrap();
            assert!(
                q_del["results"].as_array().unwrap().is_empty(),
                "file deleted while service was stopped must not be returned before reconcile"
            );

            let q_live = engine
                .dispatch_v2(
                    "query",
                    json!({ "handle": h.handle_id, "mode": "search", "query": "getSnapshotIdentity" }),
                )
                .unwrap();
            assert_eq!(q_live["results"][0]["path"], "src/a.ts");
            assert_eq!(q_live["results"][0]["uncertainty"], true);

            let nb_cold = engine
                .dispatch_v2(
                    "query",
                    json!({ "handle": h.handle_id, "mode": "neighbors", "target": "src/b.ts" }),
                )
                .unwrap();
            assert_eq!(nb_cold["outgoing"], json!(["src/a.ts"]));

            // Reconcile repairs SQLite and clears uncertainty!
            engine
                .dispatch_v2("reconcile", json!({ "handle": h.handle_id }))
                .unwrap();
            let q_clean = engine
                .dispatch_v2(
                    "query",
                    json!({ "handle": h.handle_id, "mode": "search", "query": "getSnapshotIdentity" }),
                )
                .unwrap();
            assert_eq!(q_clean["results"][0]["path"], "src/a.ts");
            assert_eq!(q_clean["results"][0]["uncertainty"], false);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
