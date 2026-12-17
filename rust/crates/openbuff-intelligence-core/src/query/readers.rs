//! Immutable view admission for independent SQLite query connections.
use super::*;
use std::sync::Arc;

#[derive(Clone)]
pub(crate) struct ReadView {
    runtime: WorktreeSnapshot,
    pub(crate) handle: ScopedHandle,
    coverage: Option<Value>,
}
#[derive(Clone)]
struct WorktreeSnapshot {
    overlay: WorkspaceOverlay,
    pending: pending::PendingWatch,
    graph: Arc<DependencyGraph>,
    imports: Arc<ImportIndex>,
    matcher: (MatcherStamp, IgnoreMatcher),
    excludes: Vec<String>,
    max_files: Option<usize>,
    hydrated: bool,
    graph_generation: Option<i64>,
    indexed_generation: Option<i64>,
}
impl IntelligenceEngine {
    pub(crate) fn renew_admitted_handle(&mut self, handle: ScopedHandle) {
        if self.handles.contains_key(&handle.handle_id) {
            self.handles.insert(handle.handle_id.clone(), handle);
        }
    }
    pub(crate) fn capture_views(&mut self) -> Result<Vec<ReadView>, String> {
        let handles: Vec<_> = self.handles.values().cloned().collect();
        let mut views = Vec::new();
        for h in handles {
            let wt = self
                .worktrees
                .entry((h.repository_id.clone(), h.worktree_id.clone()))
                .or_default();
            let matcher = wt.observe_watch(&h);
            wt.sync_overlay(&self.conn, &h, &matcher)?;
            views.push(ReadView {
                handle: h,
                coverage: wt.watcher.as_ref().map(|w| json!(w.coverage())),
                runtime: WorktreeSnapshot {
                    overlay: wt.overlay.clone(),
                    pending: wt.pending_watch.clone(),
                    graph: wt.graph.clone(),
                    imports: wt.imports.clone(),
                    matcher: wt.cached_matcher.clone().ok_or("Reader matcher missing")?,
                    excludes: wt.file_excludes.clone(),
                    max_files: wt.max_files,
                    hydrated: wt.hydrated,
                    graph_generation: wt.graph_generation,
                    indexed_generation: wt.indexed_generation,
                },
            });
        }
        Ok(views)
    }
    pub(crate) fn open_reader(&self) -> Result<Self, String> {
        let conn = Connection::open_with_flags(
            self.state_dir.join("intelligence-v2.sqlite"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| e.to_string())?;
        conn.busy_timeout(std::time::Duration::from_millis(50))
            .map_err(|e| e.to_string())?;
        conn.execute_batch(
            "PRAGMA query_only=ON; PRAGMA cache_size=-8192; PRAGMA temp_store=MEMORY;",
        )
        .map_err(|e| e.to_string())?;
        Ok(Self {
            state_dir: self.state_dir.clone(),
            objects_dir: self.objects_dir.clone(),
            conn,
            handles: BTreeMap::new(),
            pins: ReaderPinRegistry::new(),
            operations: BTreeMap::new(),
            worktrees: BTreeMap::new(),
            vector_cache: vectors::VectorCache::default(),
            linear_model: self.linear_model.clone(),
            next_handle_seq: 0,
            restart_count: self.restart_count,
            dropped_work: 0,
            parser_pool: self.parser_pool.clone(),
            reader_activity: self.reader_activity.clone(),
            reader_snapshot: true,
            captured_watch_coverage: None,
            shutdown_flag: false,
        })
    }
    pub(crate) fn reader_enter(&self) {
        self.reader_activity
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    }
    pub(crate) fn reader_leave(&self) {
        self.reader_activity
            .fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
    pub(crate) fn reserve_read(&mut self, view: &ReadView) -> Result<(), String> {
        crate::control::checkpoint()?;
        if !self.conn.is_autocommit() {
            self.conn
                .execute_batch("ROLLBACK")
                .map_err(|e| e.to_string())?;
        }
        self.conn
            .execute_batch("BEGIN DEFERRED")
            .map_err(|e| e.to_string())?;
        // This read fixes the WAL snapshot before the publisher admits another policy.
        let _head = read_head_manifest(
            &self.conn,
            &view.handle.repository_id,
            &view.handle.worktree_id,
        )?;
        let wt = &view.runtime;
        self.handles.clear();
        self.handles
            .insert(view.handle.handle_id.clone(), view.handle.clone());
        self.worktrees.clear();
        self.worktrees.insert(
            (
                view.handle.repository_id.clone(),
                view.handle.worktree_id.clone(),
            ),
            WorktreeRuntime {
                overlay: wt.overlay.clone(),
                overlay_synced: true,
                pending_watch: wt.pending.clone(),
                graph: wt.graph.clone(),
                imports: wt.imports.clone(),
                cached_matcher: Some(wt.matcher.clone()),
                file_excludes: wt.excludes.clone(),
                max_files: wt.max_files,
                hydrated: wt.hydrated,
                graph_generation: wt.graph_generation,
                indexed_generation: wt.indexed_generation,
                ..WorktreeRuntime::default()
            },
        );
        self.captured_watch_coverage = view.coverage.clone();
        // op_query hydrates only modes that need graph traversal. A focused
        // lookup remains bounded even on the first request after restart.
        Ok(())
    }
    pub(crate) fn merge_reader_graph(&mut self, reader: &Self) -> Result<(), String> {
        for (scope, source) in &reader.worktrees {
            let Some(generation) = source.graph_generation else {
                continue;
            };
            let head = read_head_manifest(&self.conn, &scope.0, &scope.1)?;
            if head.as_ref().map(|h| h.generation) != Some(generation) {
                continue;
            }
            let target = self.worktrees.entry(scope.clone()).or_default();
            if source.hydrated && (!target.hydrated || target.graph_generation != Some(generation))
            {
                target.graph = source.graph.clone();
                target.imports = source.imports.clone();
                target.hydrated = true;
                target.graph_generation = Some(generation);
                target.full_graph_hydrations += source.full_graph_hydrations;
            }
        }
        Ok(())
    }
    pub(crate) fn finish_read(&mut self) -> Result<(), String> {
        crate::control::clear_sqlite_progress(&mut self.conn)?;
        if !self.conn.is_autocommit() {
            self.conn
                .execute_batch("ROLLBACK")
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}
