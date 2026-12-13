//! Unified v2 query, evidence pagination, mutation, watch, status, and
//! recovery engine (`N1`, `N2`, `R1`, `R2`) shared by `openbuff-intelligence`
//! and `openbuff-native`.

use crate::dependency_graph::DependencyGraph;
use crate::journal::{
    append_journal_event, ensure_journal_schema, list_unresolved_gaps, read_unconsumed_events,
};
use crate::kv_store::ensure_kv_schema;
use crate::lexical::{
    delete_file_lexical, ensure_lexical_schema, optimize_lexical, search_lexical,
    tokenize_code_text, upsert_file_lexical,
};
use crate::overlay::{
    EditorBufferDraft, EditorOverlayAdmission, WatchEventKind, WorkspaceOverlay,
};
use crate::publication::{
    collect_unreachable_objects, ensure_publication_schema, publish_in_transaction, read_head_manifest,
    recover_worktree, write_synced_artifact, GenerationManifest, ReaderPinRegistry,
    VectorCoverageSummary,
};
use crate::rank::{rank_candidates, ChannelCandidate, LinearRankerModel};
use crate::ranking::FusionWeights;
use crate::symbols::{
    content_sha256, ensure_symbols_schema, package_of_path, parse_file_cached, ParsedFileFacts,
    StableSymbolKey, PRODUCER_STRUCTURAL_VERSION,
};
use crate::vector::LocalVectorStore;
use crate::watch::{IgnoreMatcher, NativeWorkspaceWatcher};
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

type MatcherStamp = Vec<(PathBuf, Option<(u64, u128, u64)>)>;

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
) -> IgnoreMatcher {
    if let Some((stamp, matcher)) = cached.as_ref() {
        if stamp
            .iter()
            .all(|(p, expected)| stat_matcher_stamp_entry(p) == *expected)
        {
            return matcher.clone();
        }
    }
    let matcher = IgnoreMatcher::from_workspace_root(root);
    let mut stamp: MatcherStamp = Vec::new();
    stamp.push((root.to_path_buf(), stat_matcher_stamp_entry(root)));
    let root_gi = root.join(".gitignore");
    stamp.push((root_gi.clone(), stat_matcher_stamp_entry(&root_gi)));
    let default_excluded: BTreeSet<&str> = crate::watch::DEFAULT_POLICY_EXCLUDED_DIRS
        .iter()
        .copied()
        .collect();
    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            if !entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
                continue;
            }
            let sub_name = entry.file_name();
            let Some(sub_str) = sub_name.to_str() else {
                continue;
            };
            if default_excluded.contains(sub_str) {
                continue;
            }
            let gi_path = entry.path().join(".gitignore");
            stamp.push((gi_path.clone(), stat_matcher_stamp_entry(&gi_path)));
        }
    }
    *cached = Some((stamp, matcher.clone()));
    matcher
}

#[derive(Default)]
struct WorktreeRuntime {
    overlay: WorkspaceOverlay,
    graph: DependencyGraph,
    watcher: Option<NativeWorkspaceWatcher>,
    cached_matcher: Option<(MatcherStamp, IgnoreMatcher)>,
    hydrated: bool,
    indexed_generation: Option<i64>,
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
    operations: BTreeMap<String, OperationRecord>,
    worktrees: BTreeMap<(String, String), WorktreeRuntime>,
    vector_store: LocalVectorStore,
    linear_model: Option<LinearRankerModel>,
    next_handle_seq: u64,
    restart_count: u64,
    dropped_work: u64,
    full_graph_hydrations: u64,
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
            vector_store: LocalVectorStore::new(),
            linear_model: None,
            next_handle_seq: 0,
            restart_count: restart_count as u64,
            dropped_work: 0,
            full_graph_hydrations: 0,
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

    pub fn full_graph_hydrations(&self) -> u64 {
        self.full_graph_hydrations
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
        let root:Option<String> = self.conn.query_row(
            "SELECT root FROM worktree_roots WHERE repository_id=?1 AND worktree_id=?2",
            params![h.repository_id,h.worktree_id], |r| r.get(0)).optional().map_err(|e| e.to_string())?;
        if root.is_none() {
            self.conn.execute("INSERT OR IGNORE INTO worktree_roots VALUES (?1,?2,?3)",
                params![h.repository_id,h.worktree_id,h.canonical_root]).map_err(|e| e.to_string())?;
        }
        if root.as_ref().is_some_and(|r| *r != h.canonical_root) || (root.is_none() && self.conn.changes() == 0) {
            return Err("Root mismatch for bound worktree".into());
        }
        h.expires_at_ms = now.saturating_add(300_000);
        Ok(h.clone())
    }

    /// Executes any of the 13 v2 IPC methods.
    pub fn dispatch_v2(&mut self, method: &str, params: Value) -> Result<Value, String> {
        match method {
            "open_generation" => self.op_open_generation(&params),
            "query" => self.op_query(&params),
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
        ensure_worktree_hydrated(&self.conn, &h.repository_id, &h.worktree_id, wt)?;
        Ok(json!({
            "state": "completed",
            "pinHandle": pin.handle_id,
            "generation": gen_num,
            "overlayRevision": wt.overlay.current_revision(),
            "cursor": wt.overlay.committed_cursor(),
            "manifest": head,
            "producerVersions": { "structural": PRODUCER_STRUCTURAL_VERSION },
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
        let matcher = IgnoreMatcher::from_workspace_root(root);
        let request = RequestReceipt::new(&h, "apply_mutations", params)?;
        {
            let wt_init = self
                .worktrees
                .entry((h.repository_id.clone(), h.worktree_id.clone()))
                .or_default();
            ensure_worktree_hydrated(&self.conn, &h.repository_id, &h.worktree_id, wt_init)?;
        }
        let tx = self.conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(|e| e.to_string())?;
        if let Some(result) = request.replay(&tx)? { return Ok(result); }
        let wt = self.worktrees.entry((h.repository_id.clone(), h.worktree_id.clone())).or_default();
        let mut overlay = wt.overlay.clone();
        // Optional unsaved editor draft updates (never persisted to SQLite!)
        if let Some(drafts) = params.get("editorDrafts").and_then(Value::as_array) {

            for d in drafts {
                let discard = d.get("discard").and_then(Value::as_bool).unwrap_or(false);
                let buffer_id = d.get("bufferId").and_then(Value::as_str).unwrap_or("default");
                if discard {
                    overlay.discard_editor_buffer(&h.client_id, buffer_id);
                    continue;
                }
                let path = d
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or("editorDraft missing path")?;
                checked_path(root,path)?;
                if matcher.is_excluded(path) { return Err("Excluded draft path".into()); }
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
                    checked_path(root,path)?;
                    if matcher.is_excluded(path) { return Err("Excluded mutation path".into()); }
                }
                if let WatchEventKind::Renamed { from } = &kind {
                    checked_path(root,from)?;
                }
                let inline_content = ch.get("content").and_then(Value::as_str);
                if inline_content.is_some_and(|c| c.len() > 2 * 1024 * 1024) {
                    return Err("Inline mutation content exceeds 2 MiB limit".into());
                }
                let disk_bytes = if inline_content.is_none() && matches!(kind, WatchEventKind::Modified | WatchEventKind::Renamed { .. }) {
                    let abs = checked_path(root, path)?;
                    match std::fs::symlink_metadata(&abs) {
                        Ok(m) if m.is_file() && !m.file_type().is_symlink() && m.len() <= 2 * 1024 * 1024 => {
                            std::fs::read(&abs).ok()
                        }
                        _ => None,
                    }
                } else {
                    None
                };
                let body_str = inline_content.or_else(|| {
                    disk_bytes
                        .as_deref()
                        .and_then(|b| std::str::from_utf8(b).ok())
                });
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
                if outcome.deduplicated || outcome.coalesced { continue; }
                overlay.align_journal(outcome.seq);
                applied += 1;
                if outcome.collapsed_to_gap {
                    collapsed += 1;
                    overlay.add_gap(".");
                }


                let (tokens, symbols) = if let Some(text) = body_str {
                    let toks = tokenize_code_text(text);
                    let facts = crate::symbols::extract_structural_facts(
                        path,
                        crate::symbols::detect_language(path),
                        "live-overlay",
                        text,
                    );
                    let syms = facts.symbols.into_iter().map(|s| s.name).collect();
                    (toks, syms)
                } else {
                    (Vec::new(), Vec::new())
                };
                overlay.record_event_with_policy(
                    &h.worktree_id,
                    "default",
                    path,
                    kind,
                    digest,
                    tokens,
                    symbols,
                );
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
        let generation = read_head_manifest(&tx, &h.repository_id, &h.worktree_id)?.map_or(0, |m| m.generation);
        request.persist(&tx, &result)?;
        tx.commit().map_err(|e| e.to_string())?;
        wt.overlay = overlay;
        self.dropped_work += collapsed as u64;


        self.operations.insert(
            op_id.clone(),
            OperationRecord {
                operation_id: op_id.clone(),
                method: "apply_mutations".into(),
                state: "completed".into(),
                generation,
                cursor: last_seq,
                cancelled: false,
                updated_at_ms: now,
            },
        );

        Ok(result)
    }

    fn op_reconcile(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        let now = now_ms();
        let expected_epoch = params.get("expectedEpoch").and_then(Value::as_i64).unwrap_or(1);
        let op_id = params
            .get("operationId")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("reconcile-{}-{}-{}", std::process::id(), self.next_handle_seq, std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos()));
        let request = RequestReceipt::new(&h, "reconcile", params)?;
        if let Some(result) = request.replay(&self.conn)? {
            return Ok(result);
        }
        let max_watchers = params
            .get("maxWatchers")
            .and_then(Value::as_u64)
            .unwrap_or(4096) as usize;

        let root_path = PathBuf::from(&h.canonical_root);
        let matcher = IgnoreMatcher::from_workspace_root(&root_path);
        let policy_hash = matcher.policy_hash().to_string();

        let wt = self.worktrees.entry((h.repository_id.clone(), h.worktree_id.clone())).or_default();
        ensure_worktree_hydrated(&self.conn, &h.repository_id, &h.worktree_id, wt)?;
        let mut startup_events = Vec::new();
        if wt.watcher.as_ref().is_none_or(|w| w.matcher().policy_hash() != policy_hash || w.health().max_watchers != max_watchers) {
            wt.indexed_generation = None;
            let (new_watcher, initial_events) =
                NativeWorkspaceWatcher::start(&root_path, matcher.clone(), max_watchers)?;
            startup_events = initial_events;
            wt.watcher = Some(new_watcher);
        }
        let watcher = wt.watcher.as_mut().unwrap();
        for ev in startup_events.into_iter().chain(watcher.poll_events()) {
            if let Err(e) = append_journal_event(&mut self.conn, &h.repository_id, &h.worktree_id,
                &ev.relative_path, &ev.kind, None, None, now, 8192) {
                wt.indexed_generation = None;
                return Err(e);
            }
        }
        let health = watcher.health();
        let tx = self.conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        if let Some(result) = request.replay(&tx)? {
            return Ok(result);
        }
        let head = read_head_manifest(&tx, &h.repository_id, &h.worktree_id)?;
        let curr_gen = head.as_ref().map(|m| m.generation).unwrap_or(0);
        let (committed_cursor, unconsumed) =
            read_unconsumed_events(&tx, &h.repository_id, &h.worktree_id, 50_000)?;
        let gaps = list_unresolved_gaps(&tx, &h.repository_id, &h.worktree_id)?;
        let full_scan = curr_gen == 0 || wt.indexed_generation != Some(curr_gen)
            || !gaps.is_empty() || !health.complete || params["force"] == true
            || head.as_ref().is_some_and(|m| m.policy_hash != policy_hash);
        if !full_scan && unconsumed.is_empty() && head.as_ref().is_some_and(|m| m.epoch == expected_epoch) {
            let result = json!({
                "state": "completed", "noOp": true, "generation": curr_gen,
                "filesParsed": 0, "filesHashed": 0, "cursor": committed_cursor,
                "overlayRevision": wt.overlay.current_revision(),
            });
            request.persist(&tx, &result)?;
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

        let mut known_files = {
            let mut stmt = tx.prepare("SELECT path FROM worktree_files WHERE repository_id=?1 AND worktree_id=?2")
                .map_err(|e| e.to_string())?;
            let paths = stmt.query_map(params![h.repository_id,h.worktree_id], |r| r.get::<_,String>(0))
                .map_err(|e| e.to_string())?;
            paths.collect::<rusqlite::Result<BTreeSet<_>>>().map_err(|e| e.to_string())?
        };
        if full_scan {
            // Overflow can advance next_seq without retaining an event. The walk
            // covers exactly this checkpoint, including deletes while offline.
            max_seq = tx.query_row("SELECT next_seq FROM journal_state WHERE repository_id=?1 AND worktree_id=?2",
                params![h.repository_id,h.worktree_id], |r| r.get::<_,i64>(0).map(|s| s as u64)).optional()
                .map_err(|e| e.to_string())?.unwrap_or(max_seq);
            candidate_paths = walk_eligible_files(&root_path, &matcher)?.into_iter().collect();
            deleted_paths = known_files.difference(&candidate_paths).cloned().collect();
        }

        let mut files_hashed = 0usize;
        let mut files_parsed = 0usize;
        let mut changed_for_closure = Vec::new();
        let mut imports = BTreeMap::new();
        // 2. Process modified / discovered files incrementally
        for rel_path in &candidate_paths {
            if matcher.is_excluded(rel_path) {
                deleted_paths.insert(rel_path.clone());
                continue;
            }
            let abs_path = checked_path(&root_path, rel_path)?;
            let meta = match std::fs::symlink_metadata(&abs_path) {
                Ok(m) if m.is_file() && m.len() <= 2 * 1024 * 1024 => m,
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
            let digest = content_sha256(&bytes);

            if let Some((_, _, ref prev_sha)) = prev_meta {
                if prev_sha == &digest {
                    if full_scan {
                        let json: String = tx.query_row("SELECT parsed_json FROM worktree_files WHERE repository_id=?1 AND worktree_id=?2 AND path=?3", params![h.repository_id, h.worktree_id, rel_path], |r| r.get(0)).map_err(|e| e.to_string())?;
                        imports.insert(rel_path.clone(), serde_json::from_str::<ParsedFileFacts>(&json).map_err(|e| e.to_string())?.imports);
                    }
                    tx
                        .execute(
                            "UPDATE worktree_files SET mtime_ns=?1 WHERE repository_id=?2 AND worktree_id=?3 AND path=?4",
                            params![mtime_ns, h.repository_id, h.worktree_id, rel_path],
                        )
                        .map_err(|e| e.to_string())?;
                    continue;
                }
            }

            let (facts, cache_hit) = parse_file_cached(&tx, rel_path, text, &policy_hash, now)?;
            if !cache_hit {
                files_parsed += 1;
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
            let mut sym_names = Vec::new();
            for (disamb, sym) in facts.symbols.iter().enumerate() {
                sym_names.push(sym.name.clone());
                let sk = StableSymbolKey {
                    repository_id: h.repository_id.clone(),
                    language: facts.language.clone(),
                    package: pkg.clone(),
                    qualified_owner: sym.qualified_owner.clone(),
                    normalized_signature: format!("{}:{}", sym.kind, sym.name),
                    disambiguator: disamb as u32,
                };
                tx
                    .execute(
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

            let cmd_strings: Vec<String> = facts
                .commands
                .iter()
                .map(|c| format!("{} {}", c.name, c.command))
                .collect();
            let mut sym_and_headings = sym_names.clone();
            sym_and_headings.extend(facts.headings.iter().cloned());
            upsert_file_lexical(
                &tx,
                &h.repository_id,
                &h.worktree_id,
                rel_path,
                &sym_and_headings,
                text,
                &facts.comments,
                &cmd_strings,
            )?;

            imports.insert(rel_path.clone(), facts.imports);
            known_files.insert(rel_path.clone());
        }
        // 1. Apply deletions
        for del in &deleted_paths {
            tx
                .execute(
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
            known_files.remove(del);
        }

        let pre_closure = wt.graph.invalidated_closure(&changed_for_closure);
        let mut staged_graph = if full_scan {
            DependencyGraph::new()
        } else {
            wt.graph.clone()
        };
        for del in &deleted_paths {
            staged_graph.remove_file(del);
        }
        for (path, specs) in &imports {
            staged_graph.set_file_imports(path, resolve_file_imports(path, specs, &known_files));
        }
        let post_closure = staged_graph.invalidated_closure(&changed_for_closure);
        let mut closure_set: BTreeSet<String> = pre_closure.into_iter().collect();
        closure_set.extend(post_closure);
        let invalidated_dependents: Vec<String> = closure_set.into_iter().collect();
        staged_graph.purge_stale_precise_edges(&invalidated_dependents);

        // Compute deterministic source digest across `worktree_files`
        let source_digest = compute_worktree_source_digest(
            &tx,
            &h.repository_id,
            &h.worktree_id,
        )?;
        let summary_blob = serde_json::to_vec(&json!({
            "repositoryId": h.repository_id,
            "worktreeId": h.worktree_id,
            "sourceDigest": source_digest,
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

        let mut cleared_gap_scopes: Vec<String> = gaps.into_iter().map(|(s, _)| s).collect();
        let watch_unobserved = health.unobserved_by_limit;
        let manifest = GenerationManifest {
            schema: 2,
            repository_id: h.repository_id.clone(),
            worktree_id: h.worktree_id.clone(),
            generation: 0,
            parent_generation: curr_gen,
            epoch: expected_epoch,
            source_digest: source_digest.clone(),
            retrieval_digest: artifact_sha.clone(),
            policy_hash,
            producer_hashes: BTreeMap::from([(
                "structural".into(),
                PRODUCER_STRUCTURAL_VERSION.into(),
            )]),
            journal_cursor: max_seq,
            unresolved_gaps: watch_unobserved,
            segment_checksums: BTreeMap::from([("summary".into(), artifact_sha.clone())]),
            vector_coverage: VectorCoverageSummary {
                enabled: self
                    .vector_store
                    .active_segment(crate::vector::VectorNamespace::Source)
                    .is_some(),
                model_fingerprint: self
                    .vector_store
                    .active_segment(crate::vector::VectorNamespace::Source)
                    .map(|s| s.spec().fingerprint()),
                indexed_chunks: self
                    .vector_store
                    .active_segment(crate::vector::VectorNamespace::Source)
                    .map(|s| s.len())
                    .unwrap_or(0),
                total_eligible_chunks: known_files.len(),
            },
            published_at_ms: now,
        };

        let pub_outcome = publish_in_transaction(
            &tx,
            &op_id,
            curr_gen,
            expected_epoch,
            manifest,
            &[artifact_sha],
            &cleared_gap_scopes,
            now,
        )?;

        let result = json!({
            "state": if pub_outcome.committed { "completed" } else { "conflict" },
            "operationId": op_id,
            "committed": pub_outcome.committed,
            "generation": pub_outcome.generation,
            "cursor": pub_outcome.journal_cursor,
            "filesHashed": files_hashed,
            "filesParsed": files_parsed,
            "invalidatedClosure": invalidated_dependents,
            "reason": pub_outcome.reason,
        });
        if pub_outcome.committed && !pub_outcome.idempotent_replay {
            let remaining = list_unresolved_gaps(&tx, &h.repository_id, &h.worktree_id)?;
            cleared_gap_scopes.retain(|s| !remaining.iter().any(|(path,_)| path == s));
            request.persist(&tx, &result)?;
            tx.commit().map_err(|e| e.to_string())?;
            if invalidated_dependents.len() > 16 || files_parsed > 16 {
                let _ = self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
                let _ = optimize_lexical(&self.conn);
                let _ = self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
            }
            wt.graph = staged_graph;
            wt.hydrated = true;
            wt.parsed_files_count += files_parsed as u64;
            wt.skipped_unchanged_count += (files_hashed - files_parsed) as u64;
            wt.indexed_generation = Some(pub_outcome.generation);
            wt.overlay.commit_through(pub_outcome.journal_cursor, &cleared_gap_scopes);
            for (path,_) in remaining { wt.overlay.add_gap(&path); }
            let _ = collect_unreachable_objects(
                &mut self.conn,
                &self.objects_dir,
                &self.pins,
                now,
            );
        } else if pub_outcome.committed && pub_outcome.idempotent_replay {
            tx.commit().map_err(|e| e.to_string())?;
        } else {
            let _ = tx.rollback();
        }

        self.operations.insert(
            op_id.clone(),
            OperationRecord {
                operation_id: op_id.clone(),
                method: "reconcile".into(),
                state: if pub_outcome.committed {
                    "completed".into()
                } else {
                    "conflict".into()
                },
                generation: pub_outcome.generation,
                cursor: pub_outcome.journal_cursor,
                cancelled: false,
                updated_at_ms: now,
            },
        );

        Ok(result)
    }

    fn op_query(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        let mode = params.get("mode").and_then(Value::as_str).unwrap_or("search");
        let query_str = params.get("query").and_then(Value::as_str).unwrap_or("");
        let limit = params
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(12)
            .clamp(1, 100) as usize;
        let path_prefix = params.get("pathPrefix").and_then(Value::as_str);
        let path_prefixes: Vec<String> = params
            .get("pathPrefixes")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|p| p.replace('\\', "/").trim_start_matches("./").trim_matches('/').to_string())
                    .filter(|p| !p.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let file_types: Vec<String> = params
            .get("fileTypes")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|ext| ext.trim().trim_start_matches('.').to_ascii_lowercase())
                    .filter(|ext| !ext.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let exclude_rules: Vec<String> = params
            .get("exclude")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|r| r.trim().to_string())
                    .filter(|r| !r.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let query_linear_override: Option<Option<LinearRankerModel>> = match params.get("linearRanker") {
            Some(Value::String(s)) if s == "fixed" => Some(None),
            Some(v) if v.is_object() => serde_json::from_value::<LinearRankerModel>(v.clone())
                .ok()
                .map(Some),
            _ => None,
        };
        let editor_adm: Option<EditorOverlayAdmission> = params
            .get("editorOverlay")
            .and_then(|v| serde_json::from_value(v.clone()).ok());

        if editor_adm.as_ref().is_some_and(|scope| scope.client_id != h.client_id) {
            return Err("Editor scope belongs to another client".into());
        }
        let root_path = PathBuf::from(&h.canonical_root);
        let head = read_head_manifest(&self.conn, &h.repository_id, &h.worktree_id)?;
        let generation = head.as_ref().map(|m| m.generation).unwrap_or(0);

        let wt = self
            .worktrees
            .entry((h.repository_id.clone(), h.worktree_id.clone()))
            .or_default();
        ensure_worktree_hydrated(&self.conn, &h.repository_id, &h.worktree_id, wt)?;
        let matcher = load_or_refresh_matcher(&root_path, &mut wt.cached_matcher);

        let admitted_draft_paths: BTreeSet<String> = wt
            .overlay
            .admitted_editor_drafts(editor_adm.as_ref())
            .into_iter()
            .map(|d| d.path.clone())
            .collect();

        let unreconciled_since_open = generation > 0 && wt.indexed_generation != Some(generation);
        let mut unresolved_gaps = wt.overlay.unresolved_gaps();
        if unreconciled_since_open && !unresolved_gaps.iter().any(|g| g == "unreconciled-restart") {
            unresolved_gaps.push("unreconciled-restart".into());
        }
        let has_uncertainty =
            !unresolved_gaps.is_empty() || wt.overlay.pending_count() > 0 || unreconciled_since_open;

        let fs_cache: std::cell::RefCell<BTreeMap<String, bool>> =
            std::cell::RefCell::new(BTreeMap::new());
        let dir_cache: std::cell::RefCell<BTreeMap<PathBuf, bool>> =
            std::cell::RefCell::new(BTreeMap::new());
        let live_fs_omitted = std::cell::Cell::new(0usize);
        let check_eligible = |p: &str, overlay_ref: &WorkspaceOverlay| -> bool {
            if overlay_ref.is_tombstoned(p) {
                return false;
            }
            if matcher.is_excluded(p) {
                live_fs_omitted.set(live_fs_omitted.get() + 1);
                return false;
            }
            if let Some(pfx) = path_prefix {
                let norm_pfx = pfx.trim_start_matches("./").trim_matches('/');
                if !norm_pfx.is_empty()
                    && !p
                        .strip_prefix(norm_pfx)
                        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
                    && !p.starts_with(pfx)
                {
                    return false;
                }
            }
            if !path_prefixes.is_empty()
                && !path_prefixes.iter().any(|pfx| {
                    p.strip_prefix(pfx.as_str())
                        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
                })
            {
                return false;
            }
            if !file_types.is_empty() {
                let ext = p
                    .rsplit_once('.')
                    .map(|(_, e)| e.to_ascii_lowercase())
                    .unwrap_or_default();
                if !file_types.iter().any(|ft| ft == &ext) {
                    return false;
                }
            }
            if !exclude_rules.is_empty() && matches_exclude_rules(p, &exclude_rules) {
                return false;
            }
            if admitted_draft_paths.contains(p)
                || overlay_ref.get_entry(p).is_some_and(|e| !e.tombstone)
            {
                return true;
            }
            if let Some(&cached_ok) = fs_cache.borrow().get(p) {
                return cached_ok;
            }
            let fs_ok = checked_path_with_dir_cache(&root_path, p, &mut dir_cache.borrow_mut())
                .ok()
                .and_then(|abs| std::fs::symlink_metadata(abs).ok())
                .is_some_and(|m| m.is_file() && !m.file_type().is_symlink());
            if !fs_ok {
                live_fs_omitted.set(live_fs_omitted.get() + 1);
            }
            fs_cache.borrow_mut().insert(p.to_string(), fs_ok);
            fs_ok
        };

        let source_digest = head.as_ref().map(|m| m.source_digest.clone());
        let published_at_ms = head.as_ref().map(|m| m.published_at_ms);
        let total_indexed = head
            .as_ref()
            .map(|m| m.vector_coverage.total_eligible_chunks)
            .unwrap_or(0);

        // Exact `path` mode
        if mode == "path" {
            let from = params.get("from").and_then(Value::as_str).unwrap_or("");
            let to = params.get("to").and_then(Value::as_str).unwrap_or("");
            let sp = if check_eligible(from, &wt.overlay) && check_eligible(to, &wt.overlay) {
                wt.graph
                    .shortest_path(from, to)
                    .filter(|nodes| nodes.iter().all(|n| check_eligible(n, &wt.overlay)))
            } else {
                None
            };
            return Ok(json!({
                "state": "completed",
                "mode": "path",
                "generation": generation,
                "sourceDigest": source_digest,
                "publishedAtMs": published_at_ms,
                "totalIndexed": total_indexed,
                "overlayRevision": wt.overlay.current_revision(),
                "uncertainty": has_uncertainty,
                "unresolvedGaps": unresolved_gaps,
                "path": sp,
            }));
        }

        // Exact `neighbors` mode
        if mode == "neighbors" {
            let target = params
                .get("target")
                .and_then(Value::as_str)
                .or_else(|| params.get("from").and_then(Value::as_str))
                .unwrap_or(query_str);
            let outgoing: Vec<String> = wt
                .graph
                .outgoing(target)
                .into_iter()
                .filter(|p| check_eligible(p, &wt.overlay))
                .collect();
            let incoming: Vec<String> = wt
                .graph
                .incoming(target)
                .into_iter()
                .filter(|p| check_eligible(p, &wt.overlay))
                .collect();
            let edges: Vec<_> = wt
                .graph
                .edges_for_file(target)
                .into_iter()
                .filter(|e| check_eligible(&e.to, &wt.overlay))
                .collect();
            return Ok(json!({
                "state": "completed",
                "mode": "neighbors",
                "generation": generation,
                "sourceDigest": source_digest,
                "publishedAtMs": published_at_ms,
                "totalIndexed": total_indexed,
                "overlayRevision": wt.overlay.current_revision(),
                "uncertainty": has_uncertainty,
                "unresolvedGaps": unresolved_gaps,
                "outgoing": outgoing,
                "incoming": incoming,
                "edges": edges,
                "unknownClosure": wt.graph.has_unknown_closure(target),
            }));
        }

        // Exact `commands` mode
        if mode == "commands" {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT path, parsed_json FROM worktree_files
                     WHERE repository_id=?1 AND worktree_id=?2 ORDER BY path ASC",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![h.repository_id, h.worktree_id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })
                .map_err(|e| e.to_string())?;
            let q_low = query_str.to_ascii_lowercase();
            let mut cmds = Vec::new();
            for row in rows.flatten() {
                if !check_eligible(&row.0, &wt.overlay) {
                    continue;
                }
                if let Ok(facts) = serde_json::from_str::<ParsedFileFacts>(&row.1) {
                    for c in facts.commands {
                        if q_low.is_empty()
                            || c.name.to_ascii_lowercase().contains(&q_low)
                            || c.command.to_ascii_lowercase().contains(&q_low)
                        {
                            cmds.push(json!({
                                "path": row.0,
                                "name": c.name,
                                "command": c.command,
                                "sourceKind": c.source_kind,
                                "line": c.line,
                            }));
                            if cmds.len() >= limit {
                                break;
                            }
                        }
                    }
                }
                if cmds.len() >= limit {
                    break;
                }
            }
            return Ok(json!({
                "state": "completed",
                "mode": "commands",
                "generation": generation,
                "sourceDigest": source_digest,
                "publishedAtMs": published_at_ms,
                "totalIndexed": total_indexed,
                "overlayRevision": wt.overlay.current_revision(),
                "uncertainty": has_uncertainty,
                "unresolvedGaps": unresolved_gaps,
                "commands": cmds,
            }));
        }

        // Effective query string (support `target` / `from` / `to` when `mode == "references"` and `query` is empty)
        let ref_target = params
            .get("target")
            .and_then(Value::as_str)
            .or_else(|| params.get("from").and_then(Value::as_str))
            .or_else(|| params.get("to").and_then(Value::as_str))
            .unwrap_or("");
        if mode == "references" && query_str.trim().is_empty() && !ref_target.is_empty() {
            let mut meta_stmt = self
                .conn
                .prepare_cached(
                    "SELECT content_sha256, parsed_json FROM worktree_files
                     WHERE repository_id=?1 AND worktree_id=?2 AND path=?3",
                )
                .map_err(|e| e.to_string())?;
            let callers: Vec<String> = wt
                .graph
                .incoming(ref_target)
                .into_iter()
                .filter(|p| check_eligible(p, &wt.overlay))
                .take(limit)
                .collect();
            let results: Vec<Value> = callers
                .iter()
                .enumerate()
                .map(|(idx, caller)| {
                    let meta_row: Option<(String, String)> = meta_stmt
                        .query_row(params![h.repository_id, h.worktree_id, caller], |r| {
                            Ok((r.get(0)?, r.get(1)?))
                        })
                        .ok();
                    let mut item = json!({
                        "path": caller,
                        "score": 1.0 / (1.0 + idx as f64),
                        "matchedOn": ["graph"],
                        "range": { "startLine": 1, "endLine": 20 },
                        "fromOverlay": false,
                        "uncertainty": has_uncertainty,
                        "relatedFiles": [{
                            "path": ref_target,
                            "score": 1.0,
                            "reason": "references",
                        }],
                    });
                    if let Some((sha, parsed_json)) = meta_row {
                        item["indexedHash"] = json!(sha);
                        if let Ok(facts) = serde_json::from_str::<ParsedFileFacts>(&parsed_json) {
                            let syms: Vec<String> =
                                facts.symbols.into_iter().take(10).map(|s| s.name).collect();
                            if !syms.is_empty() {
                                item["symbols"] = json!(syms);
                            }
                        }
                    }
                    item
                })
                .collect();
            return Ok(json!({
                "state": "completed",
                "mode": "references",
                "generation": generation,
                "sourceDigest": source_digest,
                "publishedAtMs": published_at_ms,
                "totalIndexed": total_indexed,
                "overlayRevision": wt.overlay.current_revision(),
                "cursor": wt.overlay.committed_cursor(),
                "fusionMode": "graph-references",
                "activeChannels": ["graph"],
                "omittedChannels": [],
                "unresolvedGaps": unresolved_gaps,
                "producerVersions": { "structural": PRODUCER_STRUCTURAL_VERSION },
                "results": results,
            }));
        }
        let effective_query = if query_str.trim().is_empty() && !ref_target.is_empty() {
            ref_target
        } else {
            query_str
        };

        // Gather candidate channels (`lexical`, `symbol`, `graph`, plus live overlay!)
        let mut lex_cands = Vec::new();
        for ov_path in wt
            .overlay
            .overlay_hits_with_editor(effective_query, editor_adm.as_ref())
        {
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
        let lex_budget = crate::rank::TOP_CANDIDATES_PER_CHANNEL;
        for hit in search_lexical(
            &self.conn,
            &h.repository_id,
            &h.worktree_id,
            effective_query,
            lex_budget,
        )? {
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

        let mut sym_cands = Vec::new();
        {
            let trimmed = effective_query.trim();
            if !trimmed.is_empty() {
                let probe_tokens = extract_symbol_probe_tokens(trimmed);
                let mut sym_acc: BTreeMap<String, ChannelCandidate> = BTreeMap::new();
                let mut exact_stmt = self
                    .conn
                    .prepare_cached(
                        "SELECT path, start_line, end_line, producer, confidence
                         FROM symbol_occurrences INDEXED BY idx_symbol_occ_lookup
                         WHERE repository_id=?1 AND worktree_id=?2 AND symbol_name = ?3 COLLATE NOCASE
                         LIMIT 100",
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
                    for r in exact_rows {
                        let entry = sym_acc.entry(r.0.clone()).or_insert_with(|| ChannelCandidate {
                            path: r.0,
                            raw_score: 0.0,
                            producer: r.3,
                            match_kind: "symbol".into(),
                            start_line: r.1,
                            end_line: r.2,
                            from_overlay: false,
                            confidence: r.4,
                        });
                        if *is_compound && entry.raw_score < 16.0 {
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
                               AND symbol_name >= ?3 COLLATE NOCASE
                               AND symbol_name < ?4 COLLATE NOCASE
                             LIMIT 80",
                        )
                        .map_err(|e| e.to_string())?;
                    for (probe_tok, is_compound) in probe_tokens
                        .iter()
                        .filter(|(_, c)| *c)
                        .take(16)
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
                        for r in pfx_rows {
                            let entry =
                                sym_acc.entry(r.0.clone()).or_insert_with(|| ChannelCandidate {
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
                        .then_with(|| a.path.cmp(&b.path))
                });
            }
        }

        // Graph channel: neighbors of top symbol/lexical seeds (and incoming callers for `references`)
        let mut grp_cands = Vec::new();
        if mode == "references" && !ref_target.is_empty() && wt.graph.incoming(ref_target).len() > 0 {
            for caller in wt.graph.incoming(ref_target) {
                grp_cands.push(ChannelCandidate {
                    path: caller,
                    raw_score: 15.0,
                    producer: "dependency-graph".into(),
                    match_kind: "reference-caller".into(),
                    start_line: 1,
                    end_line: 20,
                    from_overlay: false,
                    confidence: 0.9,
                });
            }
        }
        let q_low_for_grp = effective_query.to_ascii_lowercase();
        let wants_test_grp = q_low_for_grp.contains("test") || q_low_for_grp.contains("spec");
        let lex_rank_map: BTreeMap<&str, usize> = lex_cands
            .iter()
            .enumerate()
            .map(|(i, c)| (c.path.as_str(), i))
            .collect();
        let mut grp_acc: BTreeMap<String, f64> = BTreeMap::new();
        for (rank_i, seed) in lex_cands.iter().take(4).chain(sym_cands.iter().take(3)).enumerate() {
            let weight = 5.0 / (1.0 + rank_i as f64 * 0.6);
            let neighbors = if mode == "references" {
                wt.graph.incoming(&seed.path)
            } else {
                wt.graph
                    .outgoing(&seed.path)
                    .into_iter()
                    .chain(wt.graph.incoming(&seed.path))
                    .collect()
            };
            for nb in neighbors {
                // In ordinary `search` mode, only boost graph neighbors that also have lexical relevance
                // (or are outgoing dependencies of the top-2 seeds), preventing unrelated importer fans from hijacking RRF!
                let lex_bonus = match lex_rank_map.get(nb.as_str()) {
                    Some(&r) => 1.5 / (1.0 + r as f64 * 0.1),
                    None if mode == "references" || rank_i < 2 => 0.35,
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
        for (nb, score) in sorted_grp.into_iter().take(crate::rank::TOP_CANDIDATES_PER_CHANNEL) {
            grp_cands.push(ChannelCandidate {
                path: nb,
                raw_score: score,
                producer: "dependency-graph".into(),
                match_kind: "neighbor".into(),
                start_line: 1,
                end_line: 15,
                from_overlay: false,
                confidence: 0.8,
            });
        }

        let exact_mode = mode == "references";
        let overlay_ref = &wt.overlay;
        let effective_linear = match &query_linear_override {
            Some(opt) => opt.as_ref(),
            None => self.linear_model.as_ref(),
        };
        let report = rank_candidates(
            effective_query,
            exact_mode,
            &lex_cands,
            &sym_cands,
            &grp_cands,
            None,
            FusionWeights::default(),
            effective_linear,
            limit,
            |p| check_eligible(p, overlay_ref),
        );

        let mut meta_stmt = self
            .conn
            .prepare_cached(
                "SELECT content_sha256, parsed_json FROM worktree_files
                 WHERE repository_id=?1 AND worktree_id=?2 AND path=?3",
            )
            .map_err(|e| e.to_string())?;
        let results: Vec<Value> = report
            .candidates
            .iter()
            .map(|c| {
                let mut matched_on: Vec<String> = Vec::new();
                for mk in &c.match_kinds {
                    let label = match mk.as_str() {
                        "symbol" => "symbol",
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
                for dep in wt
                    .graph
                    .outgoing(&c.path)
                    .into_iter()
                    .filter(|p| p != &c.path && check_eligible(p, &wt.overlay))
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
                    for caller in wt.graph.incoming(&c.path) {
                        if caller == c.path
                            || !check_eligible(&caller, &wt.overlay)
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
                if let Ok((sha, parsed_json)) = meta_stmt.query_row(
                    params![h.repository_id, h.worktree_id, c.path],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                ) {
                    if !c.from_overlay {
                        item["indexedHash"] = json!(sha);
                    }
                    if let Ok(facts) = serde_json::from_str::<ParsedFileFacts>(&parsed_json) {
                        let syms: Vec<String> =
                            facts.symbols.into_iter().take(10).map(|s| s.name).collect();
                        if !syms.is_empty() {
                            item["symbols"] = json!(syms);
                        }
                        let hdgs: Vec<String> = facts.headings.into_iter().take(5).collect();
                        if !hdgs.is_empty() {
                            item["headings"] = json!(hdgs);
                        }
                    }
                }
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
                item
            })
            .collect();

        Ok(json!({
            "state": "completed",
            "mode": mode,
            "generation": generation,
            "sourceDigest": source_digest,
            "publishedAtMs": published_at_ms,
            "totalIndexed": total_indexed,
            "livePathOmitted": live_fs_omitted.get() > 0,
            "overlayRevision": wt.overlay.current_revision(),
            "cursor": wt.overlay.committed_cursor(),
            "fusionMode": report.fusion_mode,
            "activeChannels": report.active_channels,
            "omittedChannels": report.omitted_channels,
            "unresolvedGaps": unresolved_gaps,
            "producerVersions": { "structural": PRODUCER_STRUCTURAL_VERSION },
            "results": results,
        }))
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
        let abs = checked_path(root,path)?;
        if IgnoreMatcher::from_workspace_root(root).is_excluded(path) {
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
        let next_line = if to_idx < total { Some(to_idx + 1) } else { None };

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
        ensure_worktree_hydrated(&self.conn, &h.repository_id, &h.worktree_id, wt)?;
        let mut unresolved_gaps = wt.overlay.unresolved_gaps();
        if generation > 0
            && wt.indexed_generation != Some(generation)
            && !unresolved_gaps.iter().any(|g| g == "unreconciled-restart")
        {
            unresolved_gaps.push("unreconciled-restart".into());
        }
        let fd_count = count_open_fds();
        Ok(json!({
            "state": "completed",
            "protocolVersion": crate::IPC_PROTOCOL_V2,
            "stateDir": self.state_dir.to_string_lossy(),
            "generation": generation,
            "cursor": wt.overlay.committed_cursor(),
            "overlayRevision": wt.overlay.current_revision(),
            "pendingOverlayPaths": wt.overlay.pending_count(),
            "unresolvedGaps": unresolved_gaps,
            "metrics": {
                "droppedWork": self.dropped_work,
                "fdCount": fd_count,
                "restartCount": self.restart_count,
                "fullGraphHydrations": self.full_graph_hydrations,
                "parsedFilesTotal": wt.parsed_files_count,
                "skippedUnchangedTotal": wt.skipped_unchanged_count,
            }
        }))
    }

    fn op_recover(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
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
        let _h = self.require_handle(params)?;
        let op_id = params
            .get("operationId")
            .and_then(Value::as_str)
            .ok_or("Missing operationId")?;
        Ok(json!({
            "state": "completed",
            "operation": self.operations.get(op_id),
        }))
    }

    fn op_cancel(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        let mut released_pin = false;
        if let Some(pin_id) = params.get("pinHandle").and_then(Value::as_str) {
            released_pin = self.release_pin(&h,pin_id);
        }
        if let Some(op_id) = params.get("operationId").and_then(Value::as_str) {
            if let Some(op) = self.operations.get_mut(op_id) {
                op.cancelled = true;
                if op.state == "running" {
                    op.state = "cancelled".into();
                }
            }
        }
        Ok(json!({
            "state": "completed",
            "releasedPin": released_pin,
        }))
    }

    fn release_pin(&mut self, h: &ScopedHandle, pin_id: &str) -> bool {
        self.pins.get_live(pin_id,now_ms()).is_some_and(|p| p.client_id == h.client_id
            && p.repository_id == h.repository_id && p.worktree_id == h.worktree_id)
            && self.pins.release(pin_id)
    }

    fn op_release(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        if let Some(pin_id) = params.get("pinHandle").and_then(Value::as_str) {
            let released = self.release_pin(&h,pin_id);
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
) -> Result<(), String> {
    if wt.hydrated {
        return Ok(());
    }
    let (committed_cursor, unconsumed) =
        read_unconsumed_events(conn, repository_id, worktree_id, 50_000)?;
    let next_seq: u64 = conn
        .query_row(
            "SELECT next_seq FROM journal_state WHERE repository_id=?1 AND worktree_id=?2",
            params![repository_id, worktree_id],
            |r| r.get::<_, i64>(0).map(|v| v.max(0) as u64),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or(committed_cursor);
    let gaps = list_unresolved_gaps(conn, repository_id, worktree_id)?;

    let mut overlay = WorkspaceOverlay::new();
    overlay.commit_through(committed_cursor, &[]);
    overlay.align_journal(next_seq.saturating_add(1));
    for ev in unconsumed {
        overlay.align_journal(ev.seq);
        overlay.record_event_with_policy(
            worktree_id,
            "default",
            &ev.path,
            ev.kind,
            ev.digest,
            Vec::new(),
            Vec::new(),
        );
    }
    overlay.align_journal(next_seq.saturating_add(1));
    for (scope, _) in gaps {
        overlay.add_gap(&scope);
    }
    wt.overlay = overlay;

    // Hydrate dependency graph from persisted `worktree_files` so cold `neighbors` / `path` work before reconcile
    let mut stmt = conn
        .prepare(
            "SELECT path, parsed_json FROM worktree_files
             WHERE repository_id=?1 AND worktree_id=?2 ORDER BY path ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![repository_id, worktree_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    let mut known_files = BTreeSet::new();
    let mut file_imports: Vec<(String, Vec<String>)> = Vec::new();
    for row in rows.flatten() {
        known_files.insert(row.0.clone());
        if let Ok(facts) = serde_json::from_str::<ParsedFileFacts>(&row.1) {
            if !facts.imports.is_empty() {
                file_imports.push((row.0, facts.imports));
            }
        }
    }
    let mut graph = DependencyGraph::new();
    for (path, specs) in file_imports {
        graph.set_file_imports(&path, resolve_file_imports(&path, &specs, &known_files));
    }
    wt.graph = graph;
    wt.hydrated = true;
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
        let is_comp =
            raw.chars().any(|c| c.is_ascii_uppercase()) || raw.contains('_') || raw.len() >= 10;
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
                words_in_order[i], words_in_order[i + 1], words_in_order[i + 2]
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

fn matches_exclude_rules(rel_path: &str, rules: &[String]) -> bool {
    let normalized = rel_path.trim_matches('/');
    let mut excluded = false;
    for raw_rule in rules {
        let (negated, pat_raw) = if let Some(rest) = raw_rule.strip_prefix('!') {
            (true, rest.trim())
        } else {
            (false, raw_rule.as_str())
        };
        if pat_raw.is_empty() {
            continue;
        }
        let matched = if pat_raw == "/*" || pat_raw == "*" || pat_raw == "**" {
            true
        } else {
            let anchored = pat_raw.starts_with('/');
            let clean = pat_raw.trim_matches('/');
            if clean.is_empty() {
                false
            } else if anchored || clean.contains('/') {
                normalized == clean || normalized.starts_with(&format!("{clean}/"))
            } else {
                normalized.split('/').any(|seg| seg == clean)
            }
        };
        if matched {
            excluded = !negated;
        }
    }
    excluded
}

struct RequestReceipt(Option<(String, String)>);

impl RequestReceipt {
    fn new(h: &ScopedHandle, method: &str, params: &Value) -> Result<Self, String> {
        let Some(id) = params.get("operationId").and_then(Value::as_str) else {
            return Ok(Self(None));
        };
        let mut payload = params.clone();
        payload.as_object_mut().unwrap().remove("handle");
        let identity = serde_json::to_vec(&(method, &h.canonical_root, &h.repository_id, &h.worktree_id, payload))
            .map_err(|e| e.to_string())?;
        Ok(Self(Some((id.into(), content_sha256(&identity)))))
    }

    fn replay(&self, conn: &Connection) -> Result<Option<Value>, String> {
        let Some((id, hash)) = &self.0 else { return Ok(None) };
        let row: Option<(String,String)> = conn.query_row(
            "SELECT request_hash,result_json FROM request_receipts WHERE operation_id=?1", [id],
            |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(|e| e.to_string())?;
        let Some((saved,result)) = row else { return Ok(None) };
        if saved != *hash {
            return Err("operationId reused with different request".into());
        }
        serde_json::from_str(&result).map(Some).map_err(|e| e.to_string())
    }

    fn persist(&self, conn: &Connection, result: &Value) -> Result<(), String> {
        if let Some((id, hash)) = &self.0 {
            conn.execute("INSERT INTO request_receipts VALUES (?1, ?2, ?3)",
                params![id,hash,result.to_string()]).map_err(|e| e.to_string())?;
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
        if matches!(part, "" | "." | "..") { return Err("Invalid workspace component".into()); }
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

pub(crate) fn walk_eligible_files(root: &Path, matcher: &IgnoreMatcher) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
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
            if matcher.is_excluded(&rel) {
                continue;
            }
            if meta.is_dir() {
                stack.push(p);
            } else if meta.is_file() {
                out.push(rel);
            }
        }
    }
    out.sort();
    Ok(out)
}

fn resolve_file_imports(
    from_path: &str,
    specifiers: &[String],
    known_files: &BTreeSet<String>,
) -> Vec<String> {
    let parent = from_path
        .rsplit_once('/')
        .map(|(p, _)| p)
        .unwrap_or("");
    let mut resolved = Vec::new();
    for spec in specifiers {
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
                    parts.pop();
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
        for cand in candidates {
            if known_files.contains(&cand) {
                resolved.push(cand);
                break;
            }
        }
    }
    resolved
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
    let rows = stmt
        .query_map(params![repository_id, worktree_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(|e| e.to_string())?;
    let mut h = Sha256::new();
    for r in rows {
        let (p, sha) = r.map_err(|e| e.to_string())?;
        h.update(p.as_bytes());
        h.update(b"=");
        h.update(sha.as_bytes());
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
        let canon = std::fs::canonicalize(&root).unwrap().to_string_lossy().into_owned();
        let open = || {
            let mut engine = IntelligenceEngine::open(&state).unwrap();
            let handle = engine.issue_scoped_handle("cli", &canon, "repo", "tree", 60_000);
            (engine,handle.handle_id)
        };
        let (mut engine,handle) = open();
        let initial = json!({"handle":handle,"operationId":"initial"});
        let first = engine.op_reconcile(&initial).unwrap();
        let old_mtime = std::fs::metadata(&a).unwrap().modified().unwrap();
        std::fs::write(&a, "export function delta() {}").unwrap();
        std::fs::File::options().write(true).open(&a).unwrap().set_modified(old_mtime).unwrap();
        std::fs::write(&b, "import { delta } from './a';\nexport function bravo() { delta(); }").unwrap();
        let changes = json!({"handle":handle,"operationId":"dirty","changes":[{"path":"a.ts"},{"path":"b.ts"}]});
        let receipt = engine.op_apply_mutations(&changes).unwrap();
        assert_eq!(receipt, engine.op_apply_mutations(&changes).unwrap());
        assert!(engine.op_apply_mutations(&json!({"handle":handle,"operationId":"dirty","changes":[]})).is_err());
        let result = engine.op_reconcile(&json!({"handle":handle,"expectedEpoch":99})).unwrap();
        assert_eq!(result["state"], "conflict");
        assert_eq!(engine.op_reconcile(&initial).unwrap(),first);
        assert!(engine.op_reconcile(&json!({"handle":handle,"operationId":"initial","expectedEpoch":99})).is_err());
        let graph = || engine.worktrees.get(&("repo".into(),"tree".into())).unwrap();
        assert!(graph().graph.outgoing("b.ts").is_empty());
        assert_eq!(graph().parsed_files_count,2);
        assert!(search_lexical(&engine.conn,"repo","tree","delta",5).unwrap().is_empty());
        assert_eq!(search_lexical(&engine.conn,"repo","tree","alpha",5).unwrap().len(),1);
        assert_eq!(read_head_manifest(&engine.conn,"repo","tree").unwrap().unwrap().generation,1);
        engine.conn.execute_batch("CREATE TRIGGER fail_publish BEFORE INSERT ON worktree_heads BEGIN SELECT RAISE(ABORT,'fixture'); END;").unwrap();
        assert!(engine.op_reconcile(&json!({"handle":handle})).is_err());
        assert!(search_lexical(&engine.conn,"repo","tree","delta",5).unwrap().is_empty());
        engine.conn.execute_batch("DROP TRIGGER fail_publish").unwrap();
        let updated = engine.op_reconcile(&json!({"handle":handle})).unwrap();
        assert_eq!(updated["filesHashed"],2);
        assert_eq!(updated["filesParsed"],2);
        std::fs::write(&b, "import { delta } from './a';\nexport const other = delta();").unwrap();
        let inc = engine.op_reconcile(&json!({"handle":handle})).unwrap();
        assert_eq!(inc["filesHashed"],1);
        assert_eq!(engine.op_query(&json!({"handle":handle,"mode":"neighbors","target":"b.ts"})).unwrap()["outgoing"],json!(["a.ts"]));
        drop(engine);
        std::fs::write(root.join("removed.ts"),"export const temporary = 1;").unwrap();
        let (mut engine,handle) = open();
        assert_eq!(engine.op_reconcile(&json!({"handle":handle,"operationId":"initial"})).unwrap(),first);
        assert_eq!(engine.op_reconcile(&json!({"handle":handle})).unwrap()["filesHashed"],3);
        assert_eq!(engine.op_query(&json!({"handle":handle,"mode":"neighbors","target":"b.ts"})).unwrap()["outgoing"],json!(["a.ts"]));
        drop(engine);
        std::fs::remove_file(root.join("removed.ts")).unwrap();
        let (mut engine,handle) = open();
        assert_eq!(engine.op_reconcile(&json!({"handle":handle})).unwrap()["filesHashed"],2);
        assert!(search_lexical(&engine.conn,"repo","tree","temporary",5).unwrap().is_empty());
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

        let canon1 = std::fs::canonicalize(&ws1).unwrap().to_string_lossy().to_string();
        let canon2 = std::fs::canonicalize(&ws2).unwrap().to_string_lossy().to_string();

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
        let closure: Vec<String> = serde_json::from_value(inc["invalidatedClosure"].clone()).unwrap();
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
        let dir = std::env::temp_dir().join(format!("openbuff-cold-restart-{}", std::process::id()));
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

        let canon = std::fs::canonicalize(&ws).unwrap().to_string_lossy().to_string();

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
