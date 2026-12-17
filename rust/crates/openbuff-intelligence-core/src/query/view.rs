use super::{
    checked_path, checked_path_with_dir_cache, graph::GraphView, ScopedHandle, WorktreeRuntime,
};
use crate::overlay::{EditorOverlayAdmission, LiveFile};
use crate::symbols::{detect_language, extract_structural_facts, ExtractedCommand};
use crate::watch::IgnoreMatcher;
use rusqlite::{params, Connection};
use serde::de::{DeserializeOwned, IgnoredAny, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

const SYMBOL_LIMIT: usize = 10;
const HEADING_LIMIT: usize = 5;

/// Decode the selected fields directly from the row's borrowed parsed_json.
/// All three projections select one key (path or digest) before the JSON.
pub(super) fn read_facts<T: DeserializeOwned>(row: &rusqlite::Row<'_>) -> Result<T, String> {
    let raw = row.get_ref(1).map_err(|e| e.to_string())?;
    serde_json::from_str(raw.as_str().map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

#[derive(Deserialize)]
struct SymbolName {
    name: String,
}

#[derive(Deserialize)]
struct ResultFacts {
    #[serde(deserialize_with = "prefix::<_, _, SYMBOL_LIMIT>")]
    symbols: Vec<SymbolName>,
    #[serde(deserialize_with = "prefix::<_, _, HEADING_LIMIT>")]
    headings: Vec<String>,
}

/// Consume the entire array for JSON validation, but allocate only the visible prefix.
fn prefix<'de, D: Deserializer<'de>, T: Deserialize<'de>, const N: usize>(
    de: D,
) -> Result<Vec<T>, D::Error> {
    struct Prefix<T, const N: usize>(std::marker::PhantomData<T>);
    impl<'de, T: Deserialize<'de>, const N: usize> Visitor<'de> for Prefix<T, N> {
        type Value = Vec<T>;

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("an array of indexed facts")
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Vec<T>, A::Error> {
            let mut items = Vec::new();
            while items.len() < N {
                let Some(item) = seq.next_element()? else {
                    return Ok(items);
                };
                items.push(item);
            }
            while seq.next_element::<IgnoredAny>()?.is_some() {}
            Ok(items)
        }
    }
    de.deserialize_seq(Prefix::<T, N>(std::marker::PhantomData))
}

/// A path has exactly one visible version for all retrieval channels.
pub(super) struct QueryView<'a> {
    pub live: BTreeMap<&'a str, Option<LiveFile<'a>>>,
    pub overlay_revision: u64,
    pub omitted: Cell<bool>,
    conn: &'a Connection,
    handle: &'a ScopedHandle,
    matcher: &'a IgnoreMatcher,
    prefix: Option<String>,
    prefixes: Vec<String>,
    types: Vec<String>,
    exclusions: Vec<(bool, IgnoreMatcher)>,
    fs_cache: RefCell<BTreeMap<String, bool>>,
    dirs: RefCell<BTreeMap<PathBuf, bool>>,
    staging: bool,
    draft_paths: BTreeSet<String>,
}

fn normalize_prefix(path: &str) -> String {
    path.replace('\\', "/")
        .trim_start_matches("./")
        .trim_matches('/')
        .to_owned()
}

fn exclusion_rule(raw: &str) -> Option<(bool, IgnoreMatcher)> {
    let raw = raw.trim();
    let rule = raw
        .strip_prefix('!')
        .unwrap_or(raw)
        .trim()
        .trim_start_matches("./");
    let clean = rule.trim_matches('/');
    if clean.is_empty() {
        return None;
    }
    let matcher = if clean.contains(['*', '?']) {
        IgnoreMatcher::new_with_globs([], [], [rule.trim_end_matches('/').to_owned()])
    } else if rule.starts_with('/') || clean.contains('/') {
        IgnoreMatcher::new([], [clean.to_owned()])
    } else {
        IgnoreMatcher::new([clean.to_owned()], [])
    };
    Some((!raw.starts_with('!'), matcher))
}

impl<'a> QueryView<'a> {
    pub fn new(
        conn: &'a Connection,
        handle: &'a ScopedHandle,
        matcher: &'a IgnoreMatcher,
        runtime: &'a WorktreeRuntime,
        admission: Option<&EditorOverlayAdmission>,
        params: &Value,
    ) -> Self {
        let mut live = runtime.overlay.live_files();
        live.extend(runtime.pending_watch.overlay.live_files());
        let drafts = runtime.overlay.admitted_editor_drafts(admission);
        // Draft revisions are buffer-local. Bind the admitted set to the
        // workspace revision, including tab switches and equal-version edits.
        // Reserve the upper half of the JS safe integer range for draft views.
        let mut overlay_revision = runtime.overlay_revision();
        if !drafts.is_empty() {
            let mut hash = Sha256::new();
            hash.update(overlay_revision.to_le_bytes());
            for draft in &drafts {
                hash.update(draft.revision.to_le_bytes());
                for field in [
                    &draft.client_id,
                    &draft.buffer_id,
                    &draft.path,
                    &draft.digest,
                ] {
                    hash.update((field.len() as u64).to_le_bytes());
                    hash.update(field.as_bytes());
                }
            }
            let bits = u64::from_le_bytes(hash.finalize()[..8].try_into().unwrap());
            overlay_revision = (1 << 52) | (bits & ((1 << 52) - 1));
        }
        let draft_paths = drafts.iter().map(|draft| draft.path.clone()).collect();
        for draft in drafts {
            let facts = extract_structural_facts(
                &draft.path,
                detect_language(&draft.path),
                "draft",
                &draft.content,
            );
            live.insert(
                &draft.path,
                Some(LiveFile {
                    digest: &draft.digest,
                    tokens: &draft.tokens,
                    symbols: &draft.symbols,
                    details: Cow::Owned(facts.into()),
                }),
            );
        }
        let strings = |name: &str| {
            params[name]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
        };
        Self {
            live,
            overlay_revision,
            conn,
            handle,
            matcher,
            omitted: Cell::new(false),
            prefix: params["pathPrefix"].as_str().map(normalize_prefix),
            prefixes: strings("pathPrefixes").map(normalize_prefix).collect(),
            types: strings("fileTypes")
                .map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect(),
            exclusions: strings("exclude").filter_map(exclusion_rule).collect(),
            fs_cache: RefCell::default(),
            dirs: RefCell::default(),
            staging: params["_stagingRead"] == true,
            draft_paths,
        }
    }

    /// A user can request callers within a subtree of a target outside it.
    /// The seed still has to pass exclusion, workspace, and live-file checks.
    pub fn visible(&self, path: &str) -> bool {
        // The matcher, exclusions and live files are immutable for one query.
        // Reuse the admitted path across channels, never across requests.
        if let Some(&ok) = self.fs_cache.borrow().get(path) {
            return ok;
        }
        if self.matcher.is_excluded(path) {
            self.omitted.set(true);
            return false;
        }
        if self
            .exclusions
            .iter()
            .rev()
            .find(|(_, rule)| rule.is_excluded(path))
            .is_some_and(|(exclude, _)| *exclude)
        {
            return false;
        }
        let root = Path::new(&self.handle.canonical_root);
        let ok = if let Some(live) = self.live.get(path) {
            live.is_some() && checked_path(root, path).is_ok()
        } else {
            checked_path_with_dir_cache(root, path, &mut self.dirs.borrow_mut())
                .ok()
                .and_then(|abs| std::fs::symlink_metadata(abs).ok())
                .is_some_and(|m| {
                    m.is_file() && !m.file_type().is_symlink() && m.len() <= 2 * 1024 * 1024
                })
        };
        let ok = ok && (!self.staging || self.draft_paths.contains(path) || (|| {
            let digest=if let Some(Some(live))=self.live.get(path) { Some(live.digest.to_owned()) }
                else { self.conn.query_row("SELECT content_sha256 FROM worktree_files WHERE repository_id=?1 AND worktree_id=?2 AND path=?3",
                    params![self.handle.repository_id,self.handle.worktree_id,path],|row|row.get::<_,String>(0)).ok() };
            let abs = checked_path(root,path).ok()?;
            let bytes = crate::control::read_file(&abs,2*1024*1024).ok()?;
            Some(digest.is_some_and(|expected|expected==crate::symbols::content_sha256(&bytes)))
        })().unwrap_or(false));
        if !ok {
            self.omitted.set(true);
        }
        self.fs_cache.borrow_mut().insert(path.to_owned(), ok);
        ok
    }

    /// Check the requested path and extension without probing the filesystem.
    /// Admission still requires `visible` on the selected paths.
    pub(super) fn matches_scope(&self, path: &str) -> bool {
        let within = |prefix: &String| {
            prefix.is_empty()
                || path
                    .strip_prefix(prefix.as_str())
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        };
        self.prefix.as_ref().is_none_or(within)
            && (self.prefixes.is_empty() || self.prefixes.iter().any(within))
            && (self.types.is_empty()
                || Path::new(path)
                    .extension()
                    .and_then(|s| s.to_str())
                    .is_some_and(|ext| self.types.iter().any(|t| t.eq_ignore_ascii_case(ext))))
    }

    pub fn eligible(&self, path: &str) -> bool {
        self.matches_scope(path) && self.visible(path)
    }

    pub fn base_eligible(&self, path: &str) -> bool {
        !self.live.contains_key(path) && self.eligible(path)
    }

    /// Resolve literal worktree paths before tokenization loses punctuation or
    /// short components. Only probe known files, with live entries (including
    /// tombstones) shadowing the published index.
    pub(super) fn explicit_paths(&self, query: &str, index: &super::ImportIndex) -> Vec<String> {
        let mut paths = Vec::new();
        let mut admit = |raw: &str| {
            let path = raw.strip_prefix("./").unwrap_or(raw);
            let present = match self.live.get(path) {
                Some(file) => file.is_some(),
                None => index.contains(path),
            };
            if present && self.eligible(path) && !paths.iter().any(|p| p == path) {
                paths.push(path.to_owned());
            }
        };
        let query = query.trim();
        admit(query);
        // Only a quote at a token boundary opens a quoted path. In particular,
        // apostrophes inside words and backtick-quoted names are literal.
        let mut rest = query;
        for _ in 0..32 {
            rest = rest.trim_start_matches(|c: char| c.is_whitespace() || "(,;:?!".contains(c));
            let Some(first) = rest.chars().next() else {
                break;
            };
            if matches!(first, '`' | '"' | '\'') {
                if let Some((quoted, tail)) = rest[1..].split_once(first) {
                    admit(quoted);
                    rest = tail;
                    continue;
                }
            }
            let (word, tail) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
            let word = word.trim_end_matches([')', ',', ';', ':', '?', '!', '.']);
            if word != query && word.contains(['/', '.']) {
                admit(word);
            }
            rest = tail;
        }
        paths
    }

    pub fn hits(&self, query: &str) -> Vec<String> {
        let needle = query.trim().to_ascii_lowercase();
        self.live
            .iter()
            .filter_map(|(&path, file)| {
                let file = file.as_ref()?;
                let matched = file
                    .tokens
                    .iter()
                    .chain(file.symbols)
                    .any(|tok| tok.to_ascii_lowercase().contains(&needle))
                    || path.to_ascii_lowercase().contains(&needle);
                (matched && self.eligible(path)).then(|| path.to_owned())
            })
            .take(crate::rank::TOP_CANDIDATES_PER_CHANNEL)
            .collect()
    }

    pub fn metadata(&self, path: &str, item: &mut Value) -> Result<bool, String> {
        let (digest, symbols, headings) = if let Some(live) = self.live.get(path) {
            let Some(file) = live else { return Ok(false) };
            (
                file.digest.to_owned(),
                file.symbols
                    .iter()
                    .take(SYMBOL_LIMIT)
                    .cloned()
                    .collect::<Vec<_>>(),
                file.details
                    .headings
                    .iter()
                    .take(HEADING_LIMIT)
                    .cloned()
                    .collect::<Vec<_>>(),
            )
        } else {
            let h = self.handle;
            let mut stmt = self.conn.prepare_cached(
                "SELECT content_sha256, parsed_json FROM worktree_files WHERE repository_id=?1 AND worktree_id=?2 AND path=?3",
            ).map_err(|e| e.to_string())?;
            let mut rows = stmt
                .query(params![h.repository_id, h.worktree_id, path])
                .map_err(|e| e.to_string())?;
            let Some(row) = rows.next().map_err(|e| e.to_string())? else {
                return Ok(false);
            };
            let facts: ResultFacts = read_facts(row)?;
            (
                row.get(0).map_err(|e| e.to_string())?,
                facts.symbols.into_iter().map(|s| s.name).collect(),
                facts.headings,
            )
        };
        item["indexedHash"] = json!(digest);
        item["symbols"] = json!(symbols);
        if !headings.is_empty() {
            item["headings"] = json!(headings);
        }
        Ok(true)
    }

    pub fn lookup_files(&self, paths: &Value) -> Result<Vec<Value>, String> {
        let paths = paths
            .as_array()
            .ok_or("lookup_files requires paths: string[]")?;
        let mut results = Vec::new();
        let mut seen = BTreeSet::new();
        for value in paths {
            let path = value.as_str().ok_or("lookup_files paths must be strings")?;
            if !seen.insert(path) || !self.eligible(path) {
                continue;
            }
            let mut item = json!({"path":path});
            if self.metadata(path, &mut item)? {
                item.as_object_mut().unwrap().remove("headings");
                results.push(item);
                if results.len() == 64 {
                    break;
                }
            }
        }
        Ok(results)
    }

    pub fn commands(&self, query: &str, limit: usize) -> Result<Vec<Value>, String> {
        let q = query.to_ascii_lowercase();
        let mut results = Vec::new();
        let mut append = |path: &str, commands: &[ExtractedCommand]| {
            for c in commands {
                if q.is_empty()
                    || c.name.to_ascii_lowercase().contains(&q)
                    || c.command.to_ascii_lowercase().contains(&q)
                {
                    results.push(json!({"path":path,"name":c.name,"command":c.command,"sourceKind":c.source_kind,"line":c.line}));
                    if results.len() == limit {
                        return true;
                    }
                }
            }
            false
        };
        for (&path, live) in &self.live {
            if let Some(file) = live {
                if self.eligible(path) && append(path, &file.details.commands) {
                    return Ok(results);
                }
            }
        }
        let h = self.handle;
        #[derive(Deserialize)]
        struct CommandFacts {
            commands: Vec<ExtractedCommand>,
        }
        // Only package manifests and CI workflows produce commands. Restrict
        // the scan before filesystem checks and decoding unrelated code files.
        let mut stmt = self.conn.prepare_cached(
            "SELECT path, parsed_json FROM worktree_files WHERE repository_id=?1 AND worktree_id=?2
             AND language IN ('json','yaml') ORDER BY path",
        ).map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query(params![h.repository_id, h.worktree_id])
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let path: String = row.get(0).map_err(|e| e.to_string())?;
            if !self.base_eligible(&path) {
                continue;
            }
            let facts: CommandFacts = read_facts(row)?;
            if append(&path, &facts.commands) {
                break;
            }
        }
        Ok(results)
    }

    pub fn references(
        &self,
        graph: &GraphView<'_>,
        targets: &[String],
        limit: usize,
        uncertain: bool,
    ) -> Result<Value, String> {
        let mut seen = BTreeSet::new();
        let mut results = Vec::new();
        'targets: for target in targets {
            if !self.visible(target) {
                continue;
            }
            for caller in graph.incoming(target) {
                if caller == *target || !self.eligible(&caller) || !seen.insert(caller.clone()) {
                    continue;
                }
                let mut item = json!({
                    "path": caller, "score": 1.0 / (1.0 + results.len() as f64),
                    "matchedOn": ["graph"], "range": {"startLine":1, "endLine":20},
                    "fromOverlay": self.live.contains_key(caller.as_str()), "uncertainty": uncertain,
                });
                if self.eligible(target) {
                    item["relatedFiles"] =
                        json!([{"path":target,"score":1.0,"reason":"references"}]);
                }
                if self.metadata(&caller, &mut item)? {
                    results.push(item);
                }
                if results.len() == limit {
                    break 'targets;
                }
            }
        }
        Ok(
            json!({"fusionMode":"graph-references", "activeChannels":["graph"], "omittedChannels":[], "results":results}),
        )
    }
}
