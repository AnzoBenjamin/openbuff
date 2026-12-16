use crate::symbols::{
    detect_language, extract_structural_facts, ExtractedCommand, ParsedFileFacts,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// N2: Durable journal, live per-path overlay, gap tracking, client-isolated
/// unsaved editor buffers, and atomic publication state machine shared by
/// `openbuff-intelligence` and `openbuff-native`.

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WatchEventKind {
    Modified,
    Deleted,
    Renamed { from: String },
    Gap { reason: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JournalEvent {
    pub seq: u64,
    pub worktree_id: String,
    pub path: String,
    pub kind: WatchEventKind,
    pub digest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverlayEntry {
    pub path: String,
    pub policy_hash: String,
    pub digest: Option<String>,
    pub revision: u64,
    pub tombstone: bool,
    pub tokens: Vec<String>,
    pub symbols: Vec<String>,
    pub graph_closed: bool,
}

/// Unsaved editor draft isolated by `(client_id, buffer_id)`.
/// Visible ONLY to queries carrying an explicit `EditorOverlayScope` admission;
/// never persisted as canonical source facts or used to grant edit authority.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EditorBufferDraft {
    pub client_id: String,
    pub buffer_id: String,
    pub path: String,
    pub revision: u64,
    pub content: String,
    pub digest: String,
    pub tokens: Vec<String>,
    pub symbols: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorOverlayAdmission {
    pub client_id: String,
    pub active_buffer_ids: Vec<String>,
}

#[derive(Debug, Default, Clone)]
pub(crate) struct OverlayDetails {
    pub definitions: Vec<(String, u32, u32)>,
    pub imports: Vec<String>,
    pub commands: Vec<ExtractedCommand>,
    pub headings: Vec<String>,
}

impl From<ParsedFileFacts> for OverlayDetails {
    fn from(facts: ParsedFileFacts) -> Self {
        Self {
            definitions: facts
                .symbols
                .into_iter()
                .map(|s| (s.name, s.start_line, s.end_line))
                .collect(),
            imports: facts.imports,
            commands: facts.commands,
            headings: facts.headings,
        }
    }
}

pub(crate) struct LiveFile<'a> {
    pub digest: &'a str,
    pub symbols: &'a [String],
    pub tokens: &'a [String],
    pub details: std::borrow::Cow<'a, OverlayDetails>,
}

#[derive(Debug, Default, Clone)]
pub struct WorkspaceOverlay {
    entries: BTreeMap<String, OverlayEntry>,
    details: BTreeMap<String, OverlayDetails>,
    editor_buffers: BTreeMap<(String, String), EditorBufferDraft>,
    gaps: BTreeSet<String>,
    next_seq: u64,
    committed_cursor: u64,
}

impl WorkspaceOverlay {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn align_journal(&mut self, seq: u64) {
        self.next_seq = seq.saturating_sub(1);
    }

    pub fn record_event(
        &mut self,
        worktree_id: &str,
        path: &str,
        kind: WatchEventKind,
        digest: Option<String>,
        tokens: Vec<String>,
    ) -> JournalEvent {
        self.record_event_with_policy(
            worktree_id,
            "default",
            path,
            kind,
            digest,
            tokens,
            Vec::new(),
        )
    }

    pub(crate) fn record_live_event(
        &mut self,
        worktree_id: &str,
        path: &str,
        kind: WatchEventKind,
        digest: Option<String>,
        text: Option<&str>,
    ) {
        let facts = text.map(|body| {
            extract_structural_facts(path, detect_language(path), "live-overlay", body)
        });
        let symbols = facts
            .as_ref()
            .map(|f| f.symbols.iter().map(|s| s.name.clone()).collect())
            .unwrap_or_default();
        let tokens = text
            .map(crate::lexical::tokenize_code_text)
            .unwrap_or_default();
        let live = matches!(
            kind,
            WatchEventKind::Modified | WatchEventKind::Renamed { .. }
        );
        self.record_event_with_policy(worktree_id, "default", path, kind, digest, tokens, symbols);
        if let (true, Some(facts)) = (live, facts) {
            self.details.insert(path.to_owned(), facts.into());
        }
    }

    /// An absent value masks the committed file even if its replacement bytes
    /// are unavailable (for example a journal replay after a restart).
    pub(crate) fn live_files(&self) -> BTreeMap<&str, Option<LiveFile<'_>>> {
        self.entries
            .iter()
            .map(|(path, entry)| {
                let live =
                    entry
                        .digest
                        .as_deref()
                        .zip(self.details.get(path))
                        .map(|(digest, details)| LiveFile {
                            digest,
                            symbols: &entry.symbols,
                            tokens: &entry.tokens,
                            details: std::borrow::Cow::Borrowed(details),
                        });
                (path.as_str(), live)
            })
            .collect()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_event_with_policy(
        &mut self,
        worktree_id: &str,
        policy_hash: &str,
        path: &str,
        kind: WatchEventKind,
        digest: Option<String>,
        tokens: Vec<String>,
        symbols: Vec<String>,
    ) -> JournalEvent {
        self.next_seq += 1;
        let seq = self.next_seq;
        if !matches!(kind, WatchEventKind::Gap { .. }) {
            self.details.remove(path);
        }
        if let WatchEventKind::Renamed { from } = &kind {
            self.details.remove(from);
        }
        match &kind {
            WatchEventKind::Modified => {
                self.entries.insert(
                    path.to_string(),
                    OverlayEntry {
                        path: path.to_string(),
                        policy_hash: policy_hash.to_string(),
                        digest: digest.clone(),
                        revision: seq,
                        tombstone: false,
                        tokens,
                        symbols,
                        graph_closed: false,
                    },
                );
            }
            WatchEventKind::Deleted => {
                self.entries.insert(
                    path.to_string(),
                    OverlayEntry {
                        path: path.to_string(),
                        policy_hash: policy_hash.to_string(),
                        digest: None,
                        revision: seq,
                        tombstone: true,
                        tokens: Vec::new(),
                        symbols: Vec::new(),
                        graph_closed: false,
                    },
                );
            }
            WatchEventKind::Renamed { from } => {
                self.entries.insert(
                    from.clone(),
                    OverlayEntry {
                        path: from.clone(),
                        policy_hash: policy_hash.to_string(),
                        digest: None,
                        revision: seq,
                        tombstone: true,
                        tokens: Vec::new(),
                        symbols: Vec::new(),
                        graph_closed: false,
                    },
                );
                self.entries.insert(
                    path.to_string(),
                    OverlayEntry {
                        path: path.to_string(),
                        policy_hash: policy_hash.to_string(),
                        digest: digest.clone(),
                        revision: seq,
                        tombstone: false,
                        tokens,
                        symbols,
                        graph_closed: false,
                    },
                );
            }
            WatchEventKind::Gap { .. } => {
                self.gaps.insert(path.to_string());
            }
        }
        JournalEvent {
            seq,
            worktree_id: worktree_id.to_string(),
            path: path.to_string(),
            kind,
            digest,
        }
    }

    /// Returns true if a completing background parse for `path` at `parse_revision`
    /// is still current; returns false when a newer edit has superseded it!
    pub fn accept_completed_parse(
        &mut self,
        path: &str,
        parse_revision: u64,
        symbols: Vec<String>,
    ) -> bool {
        let Some(entry) = self.entries.get_mut(path) else {
            return false;
        };
        if entry.revision != parse_revision || entry.tombstone {
            return false;
        }
        entry.symbols = symbols;
        entry.graph_closed = true;
        true
    }

    pub fn upsert_editor_buffer(&mut self, draft: EditorBufferDraft) {
        let key = (draft.client_id.clone(), draft.buffer_id.clone());
        if let Some(existing) = self.editor_buffers.get(&key) {
            if draft.revision < existing.revision {
                return;
            }
        }
        self.editor_buffers.insert(key, draft);
    }

    pub fn discard_editor_buffer(&mut self, client_id: &str, buffer_id: &str) -> bool {
        self.editor_buffers
            .remove(&(client_id.to_string(), buffer_id.to_string()))
            .is_some()
    }

    pub fn discard_client_buffers(&mut self, client_id: &str) {
        self.editor_buffers.retain(|(cid, _), _| cid != client_id);
    }

    pub fn admitted_editor_drafts<'a>(
        &'a self,
        admission: Option<&EditorOverlayAdmission>,
    ) -> Vec<&'a EditorBufferDraft> {
        let Some(adm) = admission else {
            return Vec::new();
        };
        let mut by_path: BTreeMap<&str, &'a EditorBufferDraft> = BTreeMap::new();
        for buf_id in &adm.active_buffer_ids {
            if let Some(draft) = self
                .editor_buffers
                .get(&(adm.client_id.clone(), buf_id.clone()))
            {
                match by_path.get(draft.path.as_str()) {
                    Some(prev) if prev.revision >= draft.revision => {}
                    _ => {
                        by_path.insert(draft.path.as_str(), draft);
                    }
                }
            }
        }
        by_path.into_values().collect()
    }

    pub fn get_entry(&self, path: &str) -> Option<&OverlayEntry> {
        self.entries.get(path)
    }

    pub fn entries(&self) -> &BTreeMap<String, OverlayEntry> {
        &self.entries
    }

    pub fn is_tombstoned(&self, path: &str) -> bool {
        self.entries
            .get(path)
            .map(|entry| entry.tombstone)
            .unwrap_or(false)
    }

    pub fn unresolved_gaps(&self) -> Vec<String> {
        self.gaps.iter().cloned().collect()
    }

    pub fn add_gap(&mut self, scope: &str) {
        self.gaps.insert(scope.to_string());
    }

    /// Advances the durable cursor through `published_seq` while retaining
    /// any newer overlay entries that arrived during publication.
    pub fn commit_through(&mut self, published_seq: u64, cleared_gaps: &[String]) {
        if published_seq > self.committed_cursor {
            self.committed_cursor = published_seq;
            self.next_seq = self.next_seq.max(published_seq);
        }
        self.entries
            .retain(|_, entry| entry.revision > self.committed_cursor);
        self.details
            .retain(|path, _| self.entries.contains_key(path));
        for gap in cleared_gaps {
            self.gaps.remove(gap);
        }
    }

    pub fn committed_cursor(&self) -> u64 {
        self.committed_cursor
    }

    pub fn current_revision(&self) -> u64 {
        self.next_seq
    }

    pub fn pending_count(&self) -> usize {
        self.entries.len()
    }

    /// Queries the live overlay first, masking tombstoned paths and surfacing
    /// freshly edited paths immediately.
    pub fn overlay_hits(&self, query_token: &str) -> Vec<String> {
        self.overlay_hits_with_editor(query_token, None)
    }

    pub fn overlay_hits_with_editor(
        &self,
        query_token: &str,
        editor_admission: Option<&EditorOverlayAdmission>,
    ) -> Vec<String> {
        let needle = query_token.to_lowercase();
        let drafts = self.admitted_editor_drafts(editor_admission);
        let mut draft_paths = BTreeSet::new();
        let mut hits = BTreeSet::new();

        for draft in drafts {
            draft_paths.insert(draft.path.clone());
            if draft
                .tokens
                .iter()
                .chain(draft.symbols.iter())
                .any(|tok| tok.to_lowercase().contains(&needle))
            {
                hits.insert(draft.path.clone());
            }
        }

        for entry in self.entries.values() {
            if draft_paths.contains(&entry.path) || entry.tombstone {
                continue;
            }
            if entry
                .tokens
                .iter()
                .chain(entry.symbols.iter())
                .any(|tok| tok.to_lowercase().contains(&needle))
            {
                hits.insert(entry.path.clone());
            }
        }
        hits.into_iter().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_masks_tombstones_and_retains_newer_edits_across_publication() {
        let mut overlay = WorkspaceOverlay::new();
        let e1 = overlay.record_event(
            "wt-1",
            "src/a.ts",
            WatchEventKind::Modified,
            Some("sha256:1".into()),
            vec!["alpha".into()],
        );
        let _e2 = overlay.record_event("wt-1", "src/old.ts", WatchEventKind::Deleted, None, vec![]);
        let e3 = overlay.record_event(
            "wt-1",
            "src/b.ts",
            WatchEventKind::Modified,
            Some("sha256:2".into()),
            vec!["beta".into()],
        );

        assert!(overlay.is_tombstoned("src/old.ts"));
        assert_eq!(overlay.overlay_hits("alpha"), vec!["src/a.ts"]);

        // Publish through e1: e1 is retired, e3 (newer) is retained!
        overlay.commit_through(e1.seq, &[]);
        assert_eq!(overlay.committed_cursor(), e1.seq);
        assert_eq!(overlay.overlay_hits("alpha"), Vec::<String>::new());
        assert_eq!(overlay.overlay_hits("beta"), vec!["src/b.ts"]);
        assert!(e3.seq > e1.seq);
    }

    #[test]
    fn newer_edit_wins_over_completing_parse_and_editor_drafts_stay_isolated() {
        let mut overlay = WorkspaceOverlay::new();
        let e1 = overlay.record_event(
            "wt-1",
            "src/app.ts",
            WatchEventKind::Modified,
            Some("sha256:v1".into()),
            vec!["v1token".into()],
        );
        let e2 = overlay.record_event(
            "wt-1",
            "src/app.ts",
            WatchEventKind::Modified,
            Some("sha256:v2".into()),
            vec!["v2token".into()],
        );
        assert!(!overlay.accept_completed_parse("src/app.ts", e1.seq, vec!["StaleSym".into()]));
        assert!(overlay.accept_completed_parse("src/app.ts", e2.seq, vec!["FreshSym".into()]));
        assert_eq!(overlay.overlay_hits("freshsym"), vec!["src/app.ts"]);

        // Unsaved editor draft isolated by client + buffer_id
        overlay.upsert_editor_buffer(EditorBufferDraft {
            client_id: "client-A".into(),
            buffer_id: "buf-1".into(),
            path: "src/app.ts".into(),
            revision: 1,
            content: "export function unsavedDraftOnly() {}".into(),
            digest: "sha256:draft1".into(),
            tokens: vec!["unsaveddraftonly".into()],
            symbols: vec!["unsavedDraftOnly".into()],
        });
        // Normal queries and other clients never see client-A's unsaved buffer
        assert!(overlay.overlay_hits("unsaveddraftonly").is_empty());
        assert!(overlay
            .overlay_hits_with_editor(
                "unsaveddraftonly",
                Some(&EditorOverlayAdmission {
                    client_id: "client-B".into(),
                    active_buffer_ids: vec!["buf-1".into()],
                })
            )
            .is_empty());
        // Admitted client-A query sees its draft overriding on-disk v2token
        assert_eq!(
            overlay.overlay_hits_with_editor(
                "unsaveddraftonly",
                Some(&EditorOverlayAdmission {
                    client_id: "client-A".into(),
                    active_buffer_ids: vec!["buf-1".into()],
                })
            ),
            vec!["src/app.ts"]
        );
        // Discard restores underlying workspace view
        assert!(overlay.discard_editor_buffer("client-A", "buf-1"));
        assert!(overlay
            .overlay_hits_with_editor(
                "unsaveddraftonly",
                Some(&EditorOverlayAdmission {
                    client_id: "client-A".into(),
                    active_buffer_ids: vec!["buf-1".into()],
                })
            )
            .is_empty());
    }

    #[test]
    fn gap_tracking_records_and_clears_uncovered_scopes() {
        let mut overlay = WorkspaceOverlay::new();
        let ev = overlay.record_event(
            "wt-1",
            "packages/deep",
            WatchEventKind::Gap {
                reason: "inotify-limit".into(),
            },
            None,
            vec![],
        );
        assert_eq!(overlay.unresolved_gaps(), vec!["packages/deep"]);
        overlay.commit_through(ev.seq, &["packages/deep".to_string()]);
        assert!(overlay.unresolved_gaps().is_empty());
    }
}
