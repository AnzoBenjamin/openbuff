//! Queries can observe the watcher without publishing or writing the journal.
//! The next authorized writer drains the same events before its own changes.
use super::{checked_path, content_sha256, IgnoreMatcher, ScopedHandle, WorktreeRuntime};
use crate::journal::{append_in_transaction, list_unresolved_gaps, read_unconsumed_events};
use crate::overlay::{WatchEventKind, WorkspaceOverlay};
use crate::watch::ObservedWatchEvent;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

const MAX_EVENTS: usize = 8192;

#[derive(Default, Clone)]
pub(super) struct PendingWatch {
    events: Vec<ObservedWatchEvent>,
    gaps: BTreeSet<String>,
    pub overlay: WorkspaceOverlay,
}

fn policy_changed(events: &[ObservedWatchEvent]) -> bool {
    use crate::watch::is_ignore_file;
    events.iter().any(|event| {
        is_ignore_file(&event.relative_path)
            || match &event.kind {
                WatchEventKind::Renamed { from } => is_ignore_file(from),
                WatchEventKind::Gap { .. } => true,
                _ => false,
            }
    })
}

impl PendingWatch {
    // Both readers and writers can drain a burst. Reserve one extra slot for
    // a single loss marker until the whole batch has been journaled.
    fn extend(&mut self, events: Vec<ObservedWatchEvent>) {
        for mut ev in events {
            if self.events.len() > MAX_EVENTS {
                break;
            }
            if matches!(ev.kind, WatchEventKind::Gap { .. })
                && (self.gaps.contains(".") || self.gaps.contains(&ev.relative_path))
            {
                continue;
            }
            if self.events.len() == MAX_EVENTS {
                ev.relative_path = ".".into();
                ev.kind = WatchEventKind::Gap {
                    reason: "query-watch-overflow".into(),
                };
            }
            if matches!(ev.kind, WatchEventKind::Gap { .. }) {
                self.gaps.insert(ev.relative_path.clone());
                self.overlay.add_gap(&ev.relative_path);
            }
            self.events.push(ev);
        }
    }
}

pub(super) fn disk_text(root: &Path, path: &str) -> Option<String> {
    let abs = checked_path(root, path).ok()?;
    let meta = std::fs::symlink_metadata(&abs).ok()?;
    if !meta.is_file() || meta.len() > 2 * 1024 * 1024 {
        return None;
    }
    std::fs::read_to_string(abs).ok()
}

/// Parse only the last version of each affected path, including rename sources.
/// Inline bodies are private to the running engine. After restart a mismatched
/// disk digest masks the old posting until the next reconciliation.
fn replay<'a>(
    overlay: &mut WorkspaceOverlay,
    handle: &ScopedHandle,
    matcher: &IgnoreMatcher,
    events: impl Iterator<Item = (u64, &'a str, &'a WatchEventKind, Option<&'a str>)>,
) {
    let mut paths = BTreeMap::new();
    let mut revision = overlay.current_revision();
    for (seq, path, kind, digest) in events {
        revision = revision.max(seq);
        match kind {
            WatchEventKind::Gap { .. } => overlay.add_gap(path),
            WatchEventKind::Deleted => {
                paths.insert(path, (seq, false, None));
            }
            WatchEventKind::Renamed { from } => {
                paths.insert(from.as_str(), (seq, false, None));
                paths.insert(path, (seq, true, digest));
            }
            WatchEventKind::Modified => {
                paths.insert(path, (seq, true, digest));
            }
        }
    }
    for (path, (seq, present, expected)) in paths {
        let mut text = if present && !matcher.is_excluded(path) {
            disk_text(Path::new(&handle.canonical_root), path)
        } else {
            None
        };
        let digest = text.as_ref().map(|s| content_sha256(s.as_bytes()));
        if expected.is_some() && expected != digest.as_deref() {
            text = None;
        }
        let kind = if present {
            WatchEventKind::Modified
        } else {
            WatchEventKind::Deleted
        };
        overlay.align_journal(seq);
        overlay.record_live_event(&handle.worktree_id, path, kind, digest, text.as_deref());
    }
    overlay.align_journal(revision.saturating_add(1));
}

impl WorktreeRuntime {
    pub(super) fn sync_overlay(
        &mut self,
        conn: &Connection,
        h: &ScopedHandle,
        matcher: &IgnoreMatcher,
    ) -> Result<(), String> {
        let (next, committed): (i64, i64) = conn.query_row(
            "SELECT next_seq, committed_cursor FROM journal_state WHERE repository_id=?1 AND worktree_id=?2",
            params![h.repository_id, h.worktree_id], |r| Ok((r.get(0)?, r.get(1)?)),
        ).optional().map_err(|e| e.to_string())?.unwrap_or_default();
        if committed < 0 || next < committed {
            return Err("Invalid journal cursors".into());
        }
        let (next, committed) = (next as u64, committed as u64);
        let current = self.overlay.current_revision();
        if self.overlay_synced && current == next && self.overlay.committed_cursor() == committed {
            return Ok(());
        }
        let (_, events) = read_unconsumed_events(conn, &h.repository_id, &h.worktree_id, 50_000)?;
        let gaps = list_unresolved_gaps(conn, &h.repository_id, &h.worktree_id)?;
        self.overlay
            .commit_through(committed, &self.overlay.unresolved_gaps());
        replay(
            &mut self.overlay,
            h,
            matcher,
            events
                .iter()
                .filter(|ev| ev.seq > current)
                .map(|ev| (ev.seq, ev.path.as_str(), &ev.kind, ev.digest.as_deref())),
        );
        self.overlay.align_journal(next.saturating_add(1));
        for (scope, _) in gaps {
            self.overlay.add_gap(&scope);
        }
        self.overlay_synced = true;
        Ok(())
    }

    /// New control files have no cached stat entry. Drain notifications before
    /// choosing the policy for this read, including for evidence and vectors.
    pub(super) fn observe_watch(&mut self, h: &ScopedHandle) -> IgnoreMatcher {
        let events = self
            .watcher
            .as_mut()
            .map(|w| w.poll_events())
            .unwrap_or_default();
        if policy_changed(&events) {
            self.cached_matcher = None;
        }
        let trust_watched_policy =
            super::trusts_watched_policy(self.watcher.as_ref(), &self.cached_matcher);
        let matcher = super::load_or_refresh_matcher(
            Path::new(&h.canonical_root),
            &mut self.cached_matcher,
            &self.file_excludes,
            trust_watched_policy,
            &mut self.walks,
        );
        let pending = &mut self.pending_watch;
        let start = pending.events.len();
        pending.extend(events);
        if pending.events.len() == start {
            return matcher;
        }
        replay(
            &mut pending.overlay,
            h,
            &matcher,
            pending
                .events
                .iter()
                .enumerate()
                .skip(start)
                .map(|(idx, ev)| (idx as u64 + 1, ev.relative_path.as_str(), &ev.kind, None)),
        );
        matcher
    }

    pub(super) fn journal_watch(
        &mut self,
        conn: &mut Connection,
        h: &ScopedHandle,
        startup: Vec<ObservedWatchEvent>,
        now: i64,
        force: bool,
    ) -> Result<(), String> {
        let pending = &mut self.pending_watch;
        if policy_changed(&startup) {
            self.cached_matcher = None;
        }
        pending.extend(startup);
        if let Some(watcher) = &mut self.watcher {
            let events = watcher.poll_with_recovery(true, force);
            if policy_changed(&events) {
                self.cached_matcher = None;
            }
            pending.extend(events);
        }
        if pending.events.is_empty() {
            return Ok(());
        }
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        for ev in &pending.events {
            append_in_transaction(
                &tx,
                &h.repository_id,
                &h.worktree_id,
                &ev.relative_path,
                &ev.kind,
                None,
                None,
                now,
                MAX_EVENTS,
            )?;
        }
        crate::control::journal_commit(|| tx.commit().map_err(|e| e.to_string()))?;
        *pending = PendingWatch::default();
        Ok(())
    }

    pub(super) fn overlay_revision(&self) -> u64 {
        self.overlay
            .current_revision()
            .saturating_add(self.pending_watch.events.len() as u64)
    }

    pub(super) fn unresolved_gaps(
        &self,
        head: Option<&super::GenerationManifest>,
        matcher: &IgnoreMatcher,
    ) -> Vec<String> {
        let mut gaps = self.overlay.unresolved_gaps();
        gaps.extend(self.pending_watch.overlay.unresolved_gaps());
        if let Some(head) = head {
            gaps.extend(head.unresolved_gaps.iter().cloned());
            if self.indexed_generation != Some(head.generation) {
                gaps.push("unreconciled-restart".into());
            }
            if head.policy_hash != matcher.policy_hash() {
                gaps.push("policy-changed".into());
            }
        }
        gaps.sort();
        gaps.dedup();
        gaps
    }
}
