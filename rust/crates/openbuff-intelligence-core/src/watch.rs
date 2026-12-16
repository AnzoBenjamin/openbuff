//! Native watch protocol (`N2`):
//! - Shared `IgnoreMatcher` separating policy-excluded paths from OS-limit gaps.
//! - Linux `inotify` adapter subscribing BEFORE listing directories, queuing
//!   events during walk, adding new subdirectories before traversing them,
//!   pairing provable `IN_MOVED_FROM` / `IN_MOVED_TO` renames, and recording
//!   durable gaps on overflow (`IN_Q_OVERFLOW`) or watch exhaustion (`ENOSPC`).
//! - Recursive macOS FSEvents and Windows ReadDirectoryChangesW subscriptions.
//!   Portable snapshots explicitly report a gap when native coverage is unavailable.
//! - Zero timer-driven content work when watched scopes are healthy.

use crate::overlay::WatchEventKind;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::{Component, Path, PathBuf};

#[cfg(any(test, not(target_os = "linux")))]
mod recursive;
#[cfg(test)]
mod recursive_tests;
mod rules;
mod sweep;
pub(crate) use rules::control as is_ignore_file;

enum Backend {
    #[cfg(target_os = "linux")]
    Inotify,
    #[cfg(any(test, not(target_os = "linux")))]
    Recursive(Box<dyn recursive::Producer>),
    #[cfg(any(test, not(target_os = "linux")))]
    Snapshot,
}

pub const DEFAULT_POLICY_EXCLUDED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".turbo",
    ".codebuff-index",
    ".openbuff",
    ".bun-install",
    ".nuxt",
    ".output",
    ".cache",
    ".omx",
    "tmp",
    ".tmp",
    "out",
    "coverage",
];

pub fn is_mandatory_sensitive_or_operational_path(rel_path: &str) -> bool {
    let normalized = rel_path.trim_matches('/');
    if normalized.is_empty() {
        return false;
    }
    let basename = normalized.rsplit('/').next().unwrap_or(normalized);
    let lower = basename.to_ascii_lowercase();
    if lower == ".env" {
        return true;
    }
    if lower.starts_with(".env.")
        && lower != ".env.example"
        && lower != ".env.sample"
        && lower != ".env.template"
    {
        return true;
    }
    let portable = normalized.to_ascii_lowercase();
    let parent = portable.rsplit('/').nth(1).unwrap_or("");
    if matches!(
        lower.as_str(),
        ".htpasswd"
            | "credentials"
            | "auth.json"
            | ".pypirc"
            | "terraform.tfvars"
            | ".terraformrc"
            | ".git-credentials"
            | ".pgpass"
            | ".s3cfg"
            | ".s3credentials"
            | ".envrc"
            | ".wgetrc"
            | ".my.cnf"
            | ".netrc.bak"
            | "kubeconfig"
    ) || [
        ".p12",
        ".pfx",
        ".jks",
        ".keystore",
        "_credentials",
        ".kubeconfig",
        ".tfstate",
        ".tfstate.backup",
    ]
    .iter()
    .any(|suffix| lower.ends_with(suffix))
        || (lower.contains("credentials")
            && [".json", ".yaml", ".yml"]
                .iter()
                .any(|suffix| lower.ends_with(suffix)))
        || (matches!(lower.as_str(), "hosts.yml" | "hosts.yaml")
            && portable.split('/').any(|part| part == "gh"))
        || (lower == "config" && matches!(parent, ".kube" | ".aws"))
        || (lower == "config.json" && parent == ".docker")
        || ((lower.starts_with("id_rsa")
            || lower.starts_with("id_ed25519")
            || lower.starts_with("id_dsa")
            || lower.starts_with("id_ecdsa"))
            && !lower.ends_with(".pub"))
        || normalized == ".agents/sessions"
        || normalized.starts_with(".agents/sessions/")
        || (portable.starts_with("debug/")
            && (lower.ends_with(".jsonl") || lower.contains(".jsonl.") || lower.contains(".log.")))
        || (normalized.starts_with("evals/buffbench/")
            && lower.contains("-base2-lite-error-")
            && lower.ends_with(".json"))
        || lower.ends_with(".sqlite-journal")
        || lower.ends_with(".sqlite3-journal")
        || lower.ends_with(".db-journal")
        || lower.ends_with(".pem")
        || lower.ends_with(".key")
        || lower == ".npmrc"
        || lower == ".netrc"
        || lower == "credentials.json"
        || lower.ends_with("-wal")
        || lower.ends_with("-shm")
        || lower.ends_with(".log")
        || lower.ends_with(".tsbuildinfo")
    {
        return true;
    }
    false
}

#[derive(Debug, Clone)]
pub struct IgnoreMatcher {
    rules: std::sync::Arc<rules::Rules>,
    excluded_names: BTreeSet<String>,
    excluded_prefixes: Vec<String>,
    excluded_globs: Vec<String>,
    policy_hash: String,
}

impl Default for IgnoreMatcher {
    fn default() -> Self {
        Self::new(
            DEFAULT_POLICY_EXCLUDED_DIRS
                .iter()
                .map(|s| (*s).to_string()),
            [],
        )
    }
}

fn glob_match_bytes(pat: &[u8], text: &[u8]) -> bool {
    let mut pi = 0usize;
    let mut ti = 0usize;
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;
    let mut star_crosses_slash = false;

    while ti < text.len() {
        if pi < pat.len() && pat[pi] == b'*' {
            let double = pi + 1 < pat.len() && pat[pi + 1] == b'*';
            star_crosses_slash = double;
            while pi < pat.len() && pat[pi] == b'*' {
                pi += 1;
            }
            if double && pi < pat.len() && pat[pi] == b'/' {
                pi += 1;
            }
            star_pi = Some(pi);
            star_ti = ti;
        } else if pi < pat.len() && (pat[pi] == text[ti] || (pat[pi] == b'?' && text[ti] != b'/')) {
            pi += 1;
            ti += 1;
        } else if let Some(sp) = star_pi {
            if !star_crosses_slash && text[star_ti] == b'/' {
                return false;
            }
            star_ti += 1;
            ti = star_ti;
            pi = sp;
        } else {
            return false;
        }
    }
    while pi < pat.len() && pat[pi] == b'*' {
        pi += 1;
    }
    pi == pat.len()
}

fn glob_matches_path_or_ancestor(pat: &str, normalized_path: &str) -> bool {
    if glob_match_bytes(pat.as_bytes(), normalized_path.as_bytes()) {
        return true;
    }
    for (idx, ch) in normalized_path.char_indices() {
        if ch == '/' && glob_match_bytes(pat.as_bytes(), &normalized_path.as_bytes()[..idx]) {
            return true;
        }
    }
    false
}

impl IgnoreMatcher {
    pub fn new(
        names: impl IntoIterator<Item = String>,
        prefixes: impl IntoIterator<Item = String>,
    ) -> Self {
        Self::new_with_globs(names, prefixes, [])
    }

    pub fn new_with_globs(
        names: impl IntoIterator<Item = String>,
        prefixes: impl IntoIterator<Item = String>,
        globs: impl IntoIterator<Item = String>,
    ) -> Self {
        let excluded_names: BTreeSet<String> = names.into_iter().collect();
        let mut excluded_prefixes: Vec<String> = prefixes
            .into_iter()
            .map(|p| p.trim_matches('/').to_string())
            .filter(|p| !p.is_empty())
            .collect();
        excluded_prefixes.sort();
        excluded_prefixes.dedup();
        let mut excluded_globs: Vec<String> = globs
            .into_iter()
            .filter(|g| !g.trim_matches('/').is_empty())
            .collect();
        excluded_globs.sort();
        excluded_globs.dedup();
        let mut hasher = Sha256::new();
        for name in &excluded_names {
            hasher.update(b"n:");
            hasher.update(name.as_bytes());
            hasher.update(b"\n");
        }
        for pfx in &excluded_prefixes {
            hasher.update(b"p:");
            hasher.update(pfx.as_bytes());
            hasher.update(b"\n");
        }
        for g in &excluded_globs {
            hasher.update(b"g:");
            hasher.update(g.as_bytes());
            hasher.update(b"\n");
        }
        let policy_hash = format!("sha256:{}", hex_lower(&hasher.finalize()));
        Self {
            rules: Default::default(),
            excluded_names,
            excluded_prefixes,
            excluded_globs,
            policy_hash,
        }
    }

    pub fn policy_hash(&self) -> &str {
        &self.policy_hash
    }

    pub fn is_excluded(&self, rel_path: &str) -> bool {
        let normalized = rel_path.trim_matches('/');
        if normalized.is_empty() {
            return false;
        }
        if is_mandatory_sensitive_or_operational_path(normalized)
            || self.rules.excluded(normalized, false)
        {
            return true;
        }
        for part in normalized.split('/') {
            if self.excluded_names.contains(part) {
                return true;
            }
        }
        for pfx in &self.excluded_prefixes {
            if normalized
                .strip_prefix(pfx.as_str())
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
            {
                return true;
            }
        }
        for g in &self.excluded_globs {
            if let Some(anchored) = g.strip_prefix('/') {
                if glob_matches_path_or_ancestor(anchored, normalized) {
                    return true;
                }
            } else if g.contains('/') {
                if glob_matches_path_or_ancestor(g, normalized) {
                    return true;
                }
            } else {
                for part in normalized.split('/') {
                    if glob_match_bytes(g.as_bytes(), part.as_bytes()) {
                        return true;
                    }
                }
            }
        }
        false
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ObservedWatchEvent {
    pub app_seq: u64,
    pub session_id: String,
    pub relative_path: String,
    pub kind: WatchEventKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WatchHealthReport {
    pub session_id: String,
    pub adapter: String,
    pub complete: bool,
    pub watched_directories: usize,
    pub max_watchers: usize,
    pub excluded_by_policy: Vec<String>,
    pub unobserved_by_limit: Vec<String>,
    pub app_seq: u64,
    pub barrier_seq: u64,
    pub timer_sweeps_performed: u64,
}

pub fn normalize_under_root(canonical_root: &Path, candidate: &Path) -> Option<String> {
    let rel = candidate.strip_prefix(canonical_root).ok()?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(os) => {
                let s = os.to_str()?;
                if s.is_empty() || s.contains('\0') || s.contains('\\') {
                    return None;
                }
                parts.push(s);
            }
            _ => return None,
        }
    }
    Some(parts.join("/"))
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

/// Native workspace watcher subscribing before listing and enforcing watch budgets.
#[cfg(all(unix, any(test, target_os = "macos")))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct StartupStamp {
    dev: u64,
    ino: u64,
    len: u64,
    mtime_sec: i64,
    mtime_nsec: i64,
    ctime_sec: i64,
    ctime_nsec: i64,
}

#[cfg(all(unix, any(test, target_os = "macos")))]
impl StartupStamp {
    pub(crate) fn from_metadata(meta: &std::fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        Self {
            dev: meta.dev(),
            ino: meta.ino(),
            len: meta.len(),
            mtime_sec: meta.mtime(),
            mtime_nsec: meta.mtime_nsec(),
            ctime_sec: meta.ctime(),
            ctime_nsec: meta.ctime_nsec(),
        }
    }
}

pub struct NativeWorkspaceWatcher {
    backend: Backend,
    canonical_root: PathBuf,
    matcher: IgnoreMatcher,
    session_id: String,
    max_watchers: usize,
    app_seq: u64,
    barrier_seq: u64,
    excluded_by_policy: BTreeSet<String>,
    unobserved_by_limit: BTreeSet<String>,
    discovered_files: BTreeSet<String>,
    timer_sweeps_performed: u64,
    recovery: sweep::Recovery,
    #[cfg(target_os = "linux")]
    inotify_fd: i32,
    #[cfg(target_os = "linux")]
    wd_to_rel_dir: BTreeMap<i32, String>,
    #[cfg(target_os = "linux")]
    rel_dir_to_wd: BTreeMap<String, i32>,
    #[cfg(any(test, not(target_os = "linux")))]
    watched_dirs: BTreeSet<String>,
    #[cfg(any(test, not(target_os = "linux")))]
    file_fingerprints: BTreeMap<String, [u8; 32]>,
    #[cfg(all(unix, any(test, target_os = "macos")))]
    startup_stamps: BTreeMap<String, StartupStamp>,
}

impl NativeWorkspaceWatcher {
    #[cfg(target_os = "linux")]
    fn open_inotify() -> Result<i32, String> {
        let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
        if fd < 0 {
            return Err(format!(
                "inotify_init1 failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(fd)
    }

    pub fn start(
        root: &Path,
        matcher: IgnoreMatcher,
        max_watchers: usize,
    ) -> Result<(Self, Vec<ObservedWatchEvent>), String> {
        let canonical_root = std::fs::canonicalize(root)
            .map_err(|e| format!("Failed to canonicalize watch root {}: {e}", root.display()))?;
        let mut seed = Sha256::new();
        seed.update(canonical_root.to_string_lossy().as_bytes());
        seed.update(std::process::id().to_le_bytes());
        seed.update(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
                .to_le_bytes(),
        );
        let session_id = format!("watch-{}", &hex_lower(&seed.finalize())[..16]);

        #[cfg(target_os = "linux")]
        let inotify_fd = Self::open_inotify()?;

        let mut watcher = Self {
            #[cfg(target_os = "linux")]
            backend: Backend::Inotify,
            #[cfg(not(target_os = "linux"))]
            backend: Backend::Snapshot,
            canonical_root,
            matcher,
            session_id,
            max_watchers: max_watchers.max(1),
            app_seq: 0,
            barrier_seq: 0,
            excluded_by_policy: BTreeSet::new(),
            unobserved_by_limit: BTreeSet::new(),
            discovered_files: BTreeSet::new(),
            timer_sweeps_performed: 0,
            recovery: sweep::Recovery::default(),
            #[cfg(target_os = "linux")]
            inotify_fd,
            #[cfg(target_os = "linux")]
            wd_to_rel_dir: BTreeMap::new(),
            #[cfg(target_os = "linux")]
            rel_dir_to_wd: BTreeMap::new(),
            #[cfg(any(test, not(target_os = "linux")))]
            watched_dirs: BTreeSet::new(),
            #[cfg(any(test, not(target_os = "linux")))]
            file_fingerprints: BTreeMap::new(),
            #[cfg(all(unix, any(test, target_os = "macos")))]
            startup_stamps: BTreeMap::new(),
        };

        #[cfg(target_os = "linux")]
        let initial_events = watcher.subscribe_and_walk_root();
        #[cfg(not(target_os = "linux"))]
        let initial_events = watcher.start_recursive(recursive::subscribe(&watcher.canonical_root));
        Ok((watcher, initial_events))
    }

    pub fn discovered_files(&self) -> &BTreeSet<String> {
        &self.discovered_files
    }

    pub fn matcher(&self) -> &IgnoreMatcher {
        &self.matcher
    }

    pub fn canonical_root(&self) -> &Path {
        &self.canonical_root
    }

    pub(crate) fn coverage(&self) -> serde_json::Value {
        let (adapter, watched_directories) = self.adapter_stats();
        serde_json::json!({
            "active": adapter != "portable-snapshot",
            "complete": self.unobserved_by_limit.is_empty() && adapter != "portable-snapshot",
            "watchedDirectories": watched_directories,
            "uncoveredRoots": self.unobserved_by_limit,
        })
    }

    fn adapter_stats(&self) -> (&str, usize) {
        match &self.backend {
            #[cfg(target_os = "linux")]
            Backend::Inotify => ("linux-inotify", self.wd_to_rel_dir.len()),
            #[cfg(any(test, not(target_os = "linux")))]
            Backend::Recursive(producer) => (producer.adapter(), self.watched_dirs.len()),
            #[cfg(any(test, not(target_os = "linux")))]
            Backend::Snapshot => ("portable-snapshot", 0),
        }
    }

    /// Only inotify queues local changes synchronously. Other producers can
    /// batch notifications and require the metadata check between deliveries.
    pub(crate) fn has_synchronous_coverage(&self) -> bool {
        #[cfg(target_os = "linux")]
        return matches!(self.backend, Backend::Inotify)
            && self.unobserved_by_limit.is_empty()
            && self.rel_dir_to_wd.contains_key("");
        #[cfg(not(target_os = "linux"))]
        false
    }

    pub fn health(&self) -> WatchHealthReport {
        let (adapter, watched_directories) = self.adapter_stats();
        WatchHealthReport {
            session_id: self.session_id.clone(),
            adapter: adapter.to_string(),
            complete: self.unobserved_by_limit.is_empty(),
            watched_directories,
            max_watchers: self.max_watchers,
            excluded_by_policy: self.excluded_by_policy.iter().cloned().collect(),
            unobserved_by_limit: self.unobserved_by_limit.iter().cloned().collect(),
            app_seq: self.app_seq,
            barrier_seq: self.barrier_seq,
            timer_sweeps_performed: self.timer_sweeps_performed,
        }
    }

    fn emit(&mut self, rel_path: String, kind: WatchEventKind) -> ObservedWatchEvent {
        self.app_seq += 1;
        ObservedWatchEvent {
            app_seq: self.app_seq,
            session_id: self.session_id.clone(),
            relative_path: rel_path,
            kind,
        }
    }

    fn record_gap(&mut self, scope: &str, reason: &str) -> ObservedWatchEvent {
        let scope = if scope.is_empty() { "." } else { scope };
        self.track_gap(scope);
        self.emit(
            scope.to_string(),
            WatchEventKind::Gap {
                reason: reason.into(),
            },
        )
    }

    fn add_directory_watch(
        &mut self,
        abs_dir: &Path,
        rel_dir: &str,
    ) -> Result<bool, WatchEventKind> {
        #[cfg(target_os = "linux")]
        if matches!(self.backend, Backend::Inotify) {
            return self.add_inotify_watch(abs_dir, rel_dir);
        }
        #[cfg(any(test, not(target_os = "linux")))]
        {
            if self.watched_dirs.contains(rel_dir) {
                return Ok(true);
            }
            if self.watched_dirs.len() >= self.max_watchers {
                return Err(WatchEventKind::Gap {
                    reason: "max-watchers-exceeded".into(),
                });
            }
            self.watched_dirs.insert(rel_dir.to_string());
            Ok(true)
        }
        #[cfg(all(target_os = "linux", not(test)))]
        unreachable!()
    }

    #[cfg(target_os = "linux")]
    fn add_inotify_watch(&mut self, abs_dir: &Path, rel_dir: &str) -> Result<bool, WatchEventKind> {
        {
            if self.rel_dir_to_wd.contains_key(rel_dir) {
                return Ok(true);
            }
            if self.wd_to_rel_dir.len() >= self.max_watchers {
                return Err(WatchEventKind::Gap {
                    reason: "max-watchers-exceeded".into(),
                });
            }
            use std::ffi::CString;
            use std::os::unix::ffi::OsStrExt;
            let c_path =
                CString::new(abs_dir.as_os_str().as_bytes()).map_err(|_| WatchEventKind::Gap {
                    reason: "invalid-directory-path".into(),
                })?;
            let mask = libc::IN_CREATE
                | libc::IN_DELETE
                | libc::IN_DELETE_SELF
                | libc::IN_MODIFY
                | libc::IN_CLOSE_WRITE
                | libc::IN_ATTRIB
                | libc::IN_MOVED_FROM
                | libc::IN_MOVED_TO
                | libc::IN_MOVE_SELF
                | libc::IN_ONLYDIR
                | libc::IN_DONT_FOLLOW;
            let wd = unsafe { libc::inotify_add_watch(self.inotify_fd, c_path.as_ptr(), mask) };
            if wd < 0 {
                let err = std::io::Error::last_os_error();
                return Err(WatchEventKind::Gap {
                    reason: format!(
                        "inotify-add-watch-failed:{}",
                        err.raw_os_error().unwrap_or(-1)
                    ),
                });
            }
            self.wd_to_rel_dir.insert(wd, rel_dir.to_string());
            self.rel_dir_to_wd.insert(rel_dir.to_string(), wd);
            Ok(true)
        }
    }

    fn subscribe_and_walk_root(&mut self) -> Vec<ObservedWatchEvent> {
        let mut events = Vec::new();
        self.walk_directories(String::new(), false, &mut events);
        events.extend(self.drain_events());
        self.barrier_seq = self.app_seq;
        events
    }

    fn walk_directories(
        &mut self,
        start: String,
        report_files: bool,
        events: &mut Vec<ObservedWatchEvent>,
    ) {
        let mut queue = VecDeque::from([(self.canonical_root.join(&start), start)]);

        while let Some((abs_dir, rel_dir)) = queue.pop_front() {
            // Subscribe BEFORE listing directory contents so concurrent creates/edits are queued!
            if let Err(gap_kind) = self.add_directory_watch(&abs_dir, &rel_dir) {
                let gap_target = if rel_dir.is_empty() {
                    ".".to_string()
                } else {
                    rel_dir.clone()
                };
                self.track_gap(&gap_target);
                events.push(self.emit(gap_target, gap_kind));
                continue;
            }

            let entries = match std::fs::read_dir(&abs_dir) {
                Ok(rd) => rd,
                Err(_) => {
                    events.push(self.record_gap(&rel_dir, "read-dir-failed"));
                    continue;
                }
            };

            let mut subdirs = Vec::new();
            let mut incomplete = false;
            for entry in entries {
                let Ok(entry) = entry else {
                    incomplete = true;
                    continue;
                };
                let path = entry.path();
                let Ok(meta) = std::fs::symlink_metadata(&path) else {
                    incomplete = true;
                    continue;
                };
                #[cfg(windows)]
                if recursive::is_link(&meta) {
                    continue;
                }
                if meta.file_type().is_symlink() {
                    continue;
                }
                let Some(rel_path) = normalize_under_root(&self.canonical_root, &path) else {
                    continue;
                };
                if self.matcher.excluded_entry(&rel_path, meta.is_dir()) {
                    if meta.is_dir() {
                        self.excluded_by_policy.insert(rel_path);
                    }
                    continue;
                }
                if meta.is_dir() {
                    #[cfg(all(unix, any(test, target_os = "macos")))]
                    if !report_files && self.suppresses_prestart_fsevents() {
                        self.startup_stamps
                            .insert(rel_path.clone(), StartupStamp::from_metadata(&meta));
                    }
                    subdirs.push((path, rel_path));
                } else if meta.is_file() {
                    if report_files {
                        events.push(self.emit(rel_path.clone(), WatchEventKind::Modified));
                    } else {
                        #[cfg(all(unix, any(test, target_os = "macos")))]
                        if self.suppresses_prestart_fsevents() {
                            self.startup_stamps
                                .insert(rel_path.clone(), StartupStamp::from_metadata(&meta));
                        }
                    }
                    self.discovered_files.insert(rel_path);
                }
            }
            if incomplete {
                events.push(self.record_gap(&rel_dir, "incomplete-directory-listing"));
            }
            subdirs.sort_by(|a, b| a.1.cmp(&b.1));
            for sub in subdirs {
                queue.push_back(sub);
            }
        }
    }

    /// Drains pending OS events and advances recovery only for uncovered scopes.
    pub fn poll_events(&mut self) -> Vec<ObservedWatchEvent> {
        self.poll_with_recovery(false, false)
    }

    fn drain_events(&mut self) -> Vec<ObservedWatchEvent> {
        #[cfg(any(test, not(target_os = "linux")))]
        match self.backend {
            Backend::Recursive(_) => return self.poll_recursive(),
            Backend::Snapshot => return self.poll_snapshot(),
            #[cfg(target_os = "linux")]
            Backend::Inotify => {}
        }
        #[cfg(target_os = "linux")]
        {
            let mut out = Vec::new();
            let mut buf = [0u8; 16384];
            let mut pending_moves: BTreeMap<u32, String> = BTreeMap::new();
            let mut new_dirs_to_walk: Vec<(PathBuf, String)> = Vec::new();
            // A producer can refill the kernel queue faster than we read it.
            // Bound raw records (including ignored ones) and move-in walks.
            let mut budget = 8192usize;

            loop {
                let n = unsafe {
                    libc::read(
                        self.inotify_fd,
                        buf.as_mut_ptr() as *mut libc::c_void,
                        buf.len(),
                    )
                };
                if n < 0 && std::io::Error::last_os_error().kind() != std::io::ErrorKind::WouldBlock
                {
                    return vec![self.record_gap(".", "inotify-read-failed")];
                }
                if n <= 0 {
                    break;
                }
                let n = n as usize;
                let mut offset = 0usize;
                while offset + std::mem::size_of::<libc::inotify_event>() <= n {
                    let ev_ptr = unsafe { buf.as_ptr().add(offset) as *const libc::inotify_event };
                    let ev = unsafe { std::ptr::read_unaligned(ev_ptr) };
                    let name_offset = offset + std::mem::size_of::<libc::inotify_event>();
                    let name_len = ev.len as usize;
                    offset = name_offset + name_len;
                    if offset > n {
                        break;
                    }

                    if (ev.mask & libc::IN_Q_OVERFLOW) != 0 {
                        // The root sweep covers this entire incomplete batch.
                        return vec![self.record_gap(".", "inotify-queue-overflow")];
                    }

                    if budget == 0 {
                        return vec![self.record_gap(".", "inotify-drain-budget-exceeded")];
                    }
                    budget -= 1;
                    let Some(parent_rel) = self.wd_to_rel_dir.get(&ev.wd).cloned() else {
                        continue;
                    };

                    if (ev.mask & libc::IN_IGNORED) != 0 {
                        self.wd_to_rel_dir.remove(&ev.wd);
                        self.rel_dir_to_wd.remove(&parent_rel);
                        continue;
                    }

                    let raw_name = &buf[name_offset..name_offset + name_len];
                    let nul = raw_name
                        .iter()
                        .position(|&b| b == 0)
                        .unwrap_or(raw_name.len());
                    let Ok(entry_name) = std::str::from_utf8(&raw_name[..nul]) else {
                        continue;
                    };
                    if entry_name.is_empty() {
                        continue;
                    }
                    let rel_path = if parent_rel.is_empty() {
                        entry_name.to_string()
                    } else {
                        format!("{parent_rel}/{entry_name}")
                    };
                    if !is_ignore_file(&rel_path)
                        && self
                            .matcher
                            .excluded_entry(&rel_path, ev.mask & libc::IN_ISDIR != 0)
                    {
                        if (ev.mask & libc::IN_ISDIR) != 0 {
                            self.excluded_by_policy.insert(rel_path);
                        }
                        continue;
                    }

                    let is_dir = (ev.mask & libc::IN_ISDIR) != 0;
                    if is_dir {
                        if (ev.mask & (libc::IN_CREATE | libc::IN_MOVED_TO)) != 0 {
                            let abs = self.canonical_root.join(&rel_path);
                            new_dirs_to_walk.push((abs, rel_path.clone()));
                        }
                        if (ev.mask & (libc::IN_MOVED_FROM | libc::IN_DELETE)) != 0 {
                            out.push(self.emit(
                                rel_path,
                                WatchEventKind::Gap {
                                    reason: "directory-moved-or-removed".into(),
                                },
                            ));
                        }
                        continue;
                    }

                    if (ev.mask & libc::IN_MOVED_FROM) != 0 {
                        if ev.cookie != 0 {
                            pending_moves.insert(ev.cookie, rel_path);
                        } else {
                            self.discovered_files.remove(&rel_path);
                            out.push(self.emit(rel_path, WatchEventKind::Deleted));
                        }
                    } else if (ev.mask & libc::IN_MOVED_TO) != 0 {
                        self.discovered_files.insert(rel_path.clone());
                        if ev.cookie != 0 {
                            if let Some(from_path) = pending_moves.remove(&ev.cookie) {
                                self.discovered_files.remove(&from_path);
                                out.push(
                                    self.emit(
                                        rel_path,
                                        WatchEventKind::Renamed { from: from_path },
                                    ),
                                );
                                continue;
                            }
                        }
                        out.push(self.emit(rel_path, WatchEventKind::Modified));
                    } else if (ev.mask & libc::IN_DELETE) != 0 {
                        self.discovered_files.remove(&rel_path);
                        out.push(self.emit(rel_path, WatchEventKind::Deleted));
                    } else if (ev.mask
                        & (libc::IN_CREATE
                            | libc::IN_MODIFY
                            | libc::IN_CLOSE_WRITE
                            | libc::IN_ATTRIB))
                        != 0
                    {
                        self.discovered_files.insert(rel_path.clone());
                        out.push(self.emit(rel_path, WatchEventKind::Modified));
                    }
                }
            }

            // Unpaired IN_MOVED_FROM cookies moved outside watched scopes -> emit Deleted
            for (_cookie, old_path) in pending_moves {
                self.discovered_files.remove(&old_path);
                out.push(self.emit(old_path, WatchEventKind::Deleted));
            }

            // Add watches on newly created directories BEFORE traversing their children!
            let mut queue: VecDeque<(PathBuf, String)> = new_dirs_to_walk.into_iter().collect();
            while let Some((abs_dir, rel_dir)) = queue.pop_front() {
                let Ok(meta) = std::fs::symlink_metadata(&abs_dir) else {
                    continue;
                };
                if !meta.is_dir() || meta.file_type().is_symlink() {
                    continue;
                }
                if let Err(gap_kind) = self.add_directory_watch(&abs_dir, &rel_dir) {
                    self.track_gap(&rel_dir);
                    out.push(self.emit(rel_dir, gap_kind));
                    continue;
                }
                if let Ok(rd) = std::fs::read_dir(&abs_dir) {
                    for entry in rd.flatten() {
                        if budget == 0 {
                            return vec![self.record_gap(".", "inotify-drain-budget-exceeded")];
                        }
                        budget -= 1;
                        let p = entry.path();
                        let Ok(em) = std::fs::symlink_metadata(&p) else {
                            continue;
                        };
                        if em.file_type().is_symlink() {
                            continue;
                        }
                        let Some(child_rel) = normalize_under_root(&self.canonical_root, &p) else {
                            continue;
                        };
                        if !is_ignore_file(&child_rel)
                            && self.matcher.excluded_entry(&child_rel, em.is_dir())
                        {
                            continue;
                        }
                        if em.is_dir() {
                            queue.push_back((p, child_rel));
                        } else if em.is_file() {
                            self.discovered_files.insert(child_rel.clone());
                            out.push(self.emit(child_rel, WatchEventKind::Modified));
                        }
                    }
                }
            }

            out
        }
    }

    // The portable adapter compares file content at each explicit poll. It
    // cannot rely on timestamp granularity or on the original directory list.
    #[cfg(any(test, not(target_os = "linux")))]
    fn poll_snapshot(&mut self) -> Vec<ObservedWatchEvent> {
        let snapshot = || -> Result<BTreeMap<String, [u8; 32]>, String> {
            let mut files = BTreeMap::new();
            for path in
                crate::query::walk_eligible_files(&self.canonical_root, &self.matcher, usize::MAX)?
                    .0
            {
                let abs = self.canonical_root.join(&path);
                if std::fs::metadata(&abs).map_err(|e| e.to_string())?.len() <= 2 * 1024 * 1024 {
                    let bytes = std::fs::read(&abs).map_err(|e| e.to_string())?;
                    files.insert(path, Sha256::digest(bytes).into());
                }
            }
            Ok(files)
        };
        let Ok(current) = snapshot() else {
            self.unobserved_by_limit.insert(".".into());
            return vec![self.emit(
                ".".into(),
                WatchEventKind::Gap {
                    reason: "portable-snapshot-failed".into(),
                },
            )];
        };
        // A disconnected native producer has a file inventory but no content hashes.
        let previous_files = std::mem::replace(
            &mut self.discovered_files,
            current.keys().cloned().collect(),
        );
        let previous = std::mem::replace(&mut self.file_fingerprints, current);
        let mut changes = Vec::new();
        for (path, digest) in &self.file_fingerprints {
            if previous.get(path) != Some(digest) {
                changes.push((path.clone(), WatchEventKind::Modified));
            }
        }
        for path in previous_files {
            if !self.file_fingerprints.contains_key(&path) {
                changes.push((path, WatchEventKind::Deleted));
            }
        }
        changes
            .into_iter()
            .map(|(path, kind)| self.emit(path, kind))
            .collect()
    }
}

#[cfg(target_os = "linux")]
impl Drop for NativeWorkspaceWatcher {
    fn drop(&mut self) {
        if self.inotify_fd >= 0 {
            unsafe {
                libc::close(self.inotify_fd);
            }
            self.inotify_fd = -1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn inotify_burst_yields_to_recovery_and_restores_nested_subscriptions() {
        let root =
            std::env::temp_dir().join(format!("openbuff-inotify-burst-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("old")).unwrap();
        let (mut watcher, _) =
            NativeWorkspaceWatcher::start(&root, IgnoreMatcher::default(), 8).unwrap();
        // Alternate paths to prevent inotify from merging consecutive events.
        let paths = [root.join("a.ts"), root.join("b.ts")];
        for i in 0..=8192 {
            std::fs::File::create(&paths[i % 2]).unwrap();
        }
        std::fs::rename(root.join("old"), root.join("new")).unwrap();
        std::fs::write(root.join("new/missed.ts"), "missed").unwrap();
        let events = watcher.poll_events();
        assert!(events.len() <= 8193);
        assert!(events
            .iter()
            .any(|e| e.relative_path == "." && matches!(e.kind, WatchEventKind::Gap { .. })));
        assert!(!watcher.health().complete);
        let recovered = watcher.poll_events();
        assert!(recovered.iter().any(|e| e.relative_path == "new/missed.ts"));
        assert!(watcher.health().complete);
        std::fs::write(root.join("new/later.ts"), "later").unwrap();
        assert!(watcher
            .poll_events()
            .iter()
            .any(|e| e.relative_path == "new/later.ts"));
        assert!(watcher.poll_events().is_empty());
        drop(watcher);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn portable_poll_tracks_new_directories_edits_and_deletes() {
        let root = std::env::temp_dir().join(format!("openbuff-portable-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let (mut watcher, _) =
            NativeWorkspaceWatcher::start(&root, IgnoreMatcher::default(), 16).unwrap();
        watcher.poll_snapshot();
        std::fs::create_dir_all(root.join("a/b")).unwrap();
        let file = root.join("a/b/example.ts");
        std::fs::write(&file, "one").unwrap();
        assert_eq!(watcher.poll_snapshot()[0].relative_path, "a/b/example.ts");
        assert!(watcher.poll_snapshot().is_empty());
        std::fs::write(&file, "two").unwrap();
        assert_eq!(watcher.poll_snapshot()[0].kind, WatchEventKind::Modified);
        std::fs::remove_file(&file).unwrap();
        assert_eq!(watcher.poll_snapshot()[0].kind, WatchEventKind::Deleted);
        drop(watcher);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn ignore_matcher_separates_policy_exclusions_from_watch_limits() {
        let dir = std::env::temp_dir().join(format!("openbuff-watch-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(dir.join("src/sub1/sub2")).unwrap();
        std::fs::write(dir.join("node_modules/pkg/index.js"), "module.exports = 1;").unwrap();
        std::fs::write(dir.join("src/a.ts"), "export const a = 1;").unwrap();
        std::fs::write(dir.join("src/sub1/sub2/b.ts"), "export const b = 2;").unwrap();

        // Cap watchers at 2 so root + src succeed, sub1 hits OS/budget limit!
        let matcher = IgnoreMatcher::from_workspace_root(&dir);
        let (mut watcher, _init) = NativeWorkspaceWatcher::start(&dir, matcher, 2).unwrap();
        let health = watcher.health();
        assert!(health
            .excluded_by_policy
            .contains(&"node_modules".to_string()));
        assert!(!health.complete);
        assert!(health
            .unobserved_by_limit
            .iter()
            .any(|g| g.starts_with("src/sub1")));

        // Healthy watcher with generous limit performs zero timer sweeps
        let (mut healthy, _) =
            NativeWorkspaceWatcher::start(&dir, IgnoreMatcher::from_workspace_root(&dir), 64)
                .unwrap();
        let coverage = healthy.health();
        assert_eq!(coverage.complete, coverage.adapter != "portable-snapshot");
        assert!(healthy.sweep_uncovered_slice(100).is_empty());
        assert_eq!(healthy.health().timer_sweeps_performed, 0);

        // Live edit & rename detection on Linux inotify
        #[cfg(target_os = "linux")]
        {
            std::fs::write(dir.join("src/new.ts"), "export const n = 3;").unwrap();
            std::fs::rename(dir.join("src/new.ts"), dir.join("src/renamed.ts")).unwrap();
            let evs = healthy.poll_events();
            assert!(evs.iter().any(|e| e.relative_path == "src/renamed.ts"));
        }

        let _ = watcher.sweep_uncovered_slice(10);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
