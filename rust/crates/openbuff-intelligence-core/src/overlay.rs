use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// N2: Durable journal, live per-path overlay, gap tracking, and atomic
/// publication state machine shared by `openbuff-intelligence` and
/// `openbuff-native`.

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
    pub digest: Option<String>,
    pub revision: u64,
    pub tombstone: bool,
    pub tokens: Vec<String>,
}

#[derive(Debug, Default)]
pub struct WorkspaceOverlay {
    entries: BTreeMap<String, OverlayEntry>,
    gaps: BTreeSet<String>,
    next_seq: u64,
    committed_cursor: u64,
}

impl WorkspaceOverlay {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record_event(
        &mut self,
        worktree_id: &str,
        path: &str,
        kind: WatchEventKind,
        digest: Option<String>,
        tokens: Vec<String>,
    ) -> JournalEvent {
        self.next_seq += 1;
        let seq = self.next_seq;
        match &kind {
            WatchEventKind::Modified => {
                self.entries.insert(
                    path.to_string(),
                    OverlayEntry {
                        path: path.to_string(),
                        digest: digest.clone(),
                        revision: seq,
                        tombstone: false,
                        tokens,
                    },
                );
            }
            WatchEventKind::Deleted => {
                self.entries.insert(
                    path.to_string(),
                    OverlayEntry {
                        path: path.to_string(),
                        digest: None,
                        revision: seq,
                        tombstone: true,
                        tokens: Vec::new(),
                    },
                );
            }
            WatchEventKind::Renamed { from } => {
                self.entries.insert(
                    from.clone(),
                    OverlayEntry {
                        path: from.clone(),
                        digest: None,
                        revision: seq,
                        tombstone: true,
                        tokens: Vec::new(),
                    },
                );
                self.entries.insert(
                    path.to_string(),
                    OverlayEntry {
                        path: path.to_string(),
                        digest: digest.clone(),
                        revision: seq,
                        tombstone: false,
                        tokens,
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

    pub fn is_tombstoned(&self, path: &str) -> bool {
        self.entries
            .get(path)
            .map(|entry| entry.tombstone)
            .unwrap_or(false)
    }

    pub fn unresolved_gaps(&self) -> Vec<String> {
        self.gaps.iter().cloned().collect()
    }

    /// Advances the durable cursor through `published_seq` while retaining
    /// any newer overlay entries that arrived during publication.
    pub fn commit_through(&mut self, published_seq: u64, cleared_gaps: &[String]) {
        if published_seq > self.committed_cursor {
            self.committed_cursor = published_seq;
        }
        self.entries
            .retain(|_, entry| entry.revision > self.committed_cursor);
        for gap in cleared_gaps {
            self.gaps.remove(gap);
        }
    }

    pub fn committed_cursor(&self) -> u64 {
        self.committed_cursor
    }

    pub fn pending_count(&self) -> usize {
        self.entries.len()
    }

    /// Queries the live overlay first, masking tombstoned paths and surfacing
    /// freshly edited paths immediately.
    pub fn overlay_hits(&self, query_token: &str) -> Vec<String> {
        let needle = query_token.to_lowercase();
        self.entries
            .values()
            .filter(|entry| {
                !entry.tombstone
                    && entry
                        .tokens
                        .iter()
                        .any(|tok| tok.to_lowercase().contains(&needle))
            })
            .map(|entry| entry.path.clone())
            .collect()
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
        let _e2 = overlay.record_event(
            "wt-1",
            "src/old.ts",
            WatchEventKind::Deleted,
            None,
            vec![],
        );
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
