//! Recover lost history cooperatively. A poll advances at most one slice. A
//! failed pass leaves its scope uncovered and yields to the other scopes.
use super::{
    normalize_under_root, Backend, NativeWorkspaceWatcher, ObservedWatchEvent, WatchEventKind,
};
use std::collections::{BTreeSet, VecDeque};
use std::fs::{self, ReadDir};
use std::io::ErrorKind;
use std::ops::Bound::{Excluded, Included, Unbounded};
use std::path::Path;
use std::time::{Duration, Instant};

const SLICE: usize = 256;
const RETRY: Duration = Duration::from_secs(60);
const MAX_SCOPES: usize = 256;

#[derive(Default)]
pub(super) struct Recovery {
    active: Option<Sweep>,
    failed: BTreeSet<String>,
    retry_at: Option<Instant>,
}

struct Sweep {
    scope: String,
    dirs: VecDeque<String>,
    listing: Option<ReadDir>,
    subscribed: bool,
    // Resume deletion checks by key. Live notifications can change the inventory
    // between slices, so never retain an iterator or infer deletion from absence
    // in a partial listing.
    last_checked: Option<String>,
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    return super::recursive::is_link(meta);
    #[cfg(not(windows))]
    meta.is_symlink()
}

// A queued directory (or any ancestor) may have turned into a link since the
// previous poll. A missing or inaccessible directory cannot prove coverage.
fn check_directory(root: &Path, rel: &str) -> Result<(), ()> {
    let mut path = root.to_path_buf();
    for part in std::iter::once("").chain(rel.split('/').filter(|p| !p.is_empty())) {
        if matches!(part, "." | "..") || part.contains(['\\', ':', '\0']) {
            return Err(());
        }
        if !part.is_empty() {
            path.push(part);
        }
        let meta = fs::symlink_metadata(&path).map_err(|_| ())?;
        if linked(&meta) || !meta.is_dir() {
            return Err(());
        }
    }
    Ok(())
}

impl Sweep {
    fn new(scope: String) -> Self {
        let rel = if scope == "." {
            String::new()
        } else {
            scope.clone()
        };
        Self {
            scope,
            dirs: VecDeque::from([rel]),
            listing: None,
            subscribed: true,
            last_checked: None,
        }
    }

    fn directory(&self) -> &str {
        if self.scope == "." {
            ""
        } else {
            &self.scope
        }
    }

    // Charge directory opens, entries (even excluded ones), and inventory
    // checks to the same budget. Only a completely verified pass clears a gap.
    fn step(
        &mut self,
        watcher: &mut NativeWorkspaceWatcher,
        out: &mut Vec<ObservedWatchEvent>,
    ) -> Result<bool, ()> {
        let root = &watcher.canonical_root;
        if let Some(dir) = self.dirs.front() {
            if let Some(listing) = &mut self.listing {
                let Some(entry) = listing.next() else {
                    self.listing = None;
                    self.dirs.pop_front();
                    return Ok(false);
                };
                let path = entry.map_err(|_| ())?.path();
                let rel = normalize_under_root(root, &path).ok_or(())?;
                let meta = fs::symlink_metadata(&path).map_err(|_| ())?;
                if watcher.matcher.excluded_entry(&rel, meta.is_dir()) {
                    return Ok(false);
                }
                if !linked(&meta) {
                    if meta.is_dir() {
                        self.dirs.push_back(rel);
                    } else if meta.is_file() {
                        watcher.discovered_files.insert(rel.clone());
                        out.push(watcher.emit(rel, WatchEventKind::Modified));
                    }
                }
            } else {
                check_directory(root, dir)?;
                let abs = root.join(dir);
                // A resource limit still permits an inventory pass. Report changes
                // from the uncovered tree and retry the subscription after backoff.
                if watcher.add_directory_watch(&abs, dir).is_err() {
                    self.subscribed = false;
                }
                self.listing = Some(fs::read_dir(abs).map_err(|_| ())?);
            }
            return Ok(false);
        }

        let prefix = if self.scope == "." {
            String::new()
        } else {
            format!("{}/", self.scope)
        };
        let from = self
            .last_checked
            .as_ref()
            .map_or(Included(&prefix), Excluded);
        let path = watcher
            .discovered_files
            .range::<String, _>((from, Unbounded))
            .next();
        let Some(path) = path.filter(|p| p.starts_with(&prefix)).cloned() else {
            return self.subscribed.then_some(true).ok_or(());
        };
        self.last_checked = Some(path.clone());
        // A removed directory can have many old descendants. Check components
        // without following links, emitting one tombstone per missing file.
        let mut absolute = root.clone();
        let mut present = false;
        for part in path.split('/') {
            absolute.push(part);
            match fs::symlink_metadata(&absolute) {
                Ok(meta) if !linked(&meta) => present = meta.is_file(),
                Ok(_) => {
                    present = false;
                    break;
                }
                Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
                    present = false;
                    break;
                }
                Err(_) => return Err(()),
            }
        }
        if !present {
            watcher.discovered_files.remove(&path);
            out.push(watcher.emit(path, WatchEventKind::Deleted));
        }
        Ok(false)
    }
}

impl NativeWorkspaceWatcher {
    pub(super) fn track_gap(&mut self, scope: &str) {
        let gaps = &mut self.unobserved_by_limit;
        // A later loss invalidates any earlier pass over that scope. A root
        // gap covers all descendants, including a burst of distinct losses.
        if scope == "." || gaps.len() >= MAX_SCOPES || gaps.contains(".") {
            gaps.clear();
            gaps.insert(".".into());
            self.recovery = Recovery::default();
        } else {
            gaps.insert(scope.into());
            if self
                .recovery
                .active
                .as_ref()
                .is_some_and(|s| s.scope == scope)
            {
                self.recovery.active = None;
            }
        }
    }

    /// Deliver a fresh loss immediately. Writers also start the first slice
    /// at their barrier, even if this is the first poll since the overflow.
    pub(crate) fn poll_with_recovery(
        &mut self,
        writer: bool,
        force: bool,
    ) -> Vec<ObservedWatchEvent> {
        // A fresh inotify root pass replaces the old descriptor. Draining its
        // stale backlog first could keep hitting the budget and starve recovery.
        #[cfg(target_os = "linux")]
        if matches!(self.backend, Backend::Inotify)
            && self.unobserved_by_limit.contains(".")
            && self.recovery.active.is_none()
            && self.recovery.failed.is_empty()
        {
            let mut events = self.sweep_slice(SLICE, force);
            events.extend(self.drain_events());
            return events;
        }
        let mut events = self.drain_events();
        // Avoid restarting a partial sweep on every poll during a burst of losses.
        if writer
            || !events
                .iter()
                .any(|ev| matches!(ev.kind, WatchEventKind::Gap { .. }))
        {
            events.extend(self.sweep_slice(SLICE, force));
        }
        events
    }

    /// Explicit requests can retry a failed scope before the automatic delay.
    pub fn sweep_uncovered_slice(&mut self, max_files: usize) -> Vec<ObservedWatchEvent> {
        self.sweep_slice(max_files, true)
    }

    fn sweep_slice(&mut self, mut budget: usize, force: bool) -> Vec<ObservedWatchEvent> {
        let mut events = Vec::new();
        #[cfg(any(test, not(target_os = "linux")))]
        if matches!(self.backend, Backend::Snapshot) {
            // A snapshot cannot re-establish OS coverage.
            return events;
        }
        if budget == 0 || self.unobserved_by_limit.is_empty() {
            return events;
        }
        if force
            || self
                .recovery
                .retry_at
                .is_some_and(|at| Instant::now() >= at)
        {
            self.recovery.failed.clear();
            self.recovery.retry_at = None;
        }
        let mut started = false;
        while budget > 0 {
            let mut sweep = match self.recovery.active.take() {
                Some(s) if self.unobserved_by_limit.contains(&s.scope) => s,
                _ => {
                    let Some(scope) = self
                        .unobserved_by_limit
                        .difference(&self.recovery.failed)
                        .next()
                        .cloned()
                    else {
                        break;
                    };
                    Sweep::new(scope)
                }
            };
            if !started {
                self.timer_sweeps_performed += 1;
                started = true;
            }
            let result = self.advance_sweep(&mut sweep, &mut budget, &mut events);
            match result {
                Ok(true) => {
                    self.unobserved_by_limit.remove(&sweep.scope);
                    self.barrier_seq = self.app_seq;
                }
                Ok(false) => self.recovery.active = Some(sweep),
                Err(()) => {
                    self.recovery.failed.insert(sweep.scope);
                    self.recovery
                        .retry_at
                        .get_or_insert_with(|| Instant::now() + RETRY);
                    budget = budget.saturating_sub(1);
                }
            }
        }
        events
    }

    fn advance_sweep(
        &mut self,
        sweep: &mut Sweep,
        budget: &mut usize,
        out: &mut Vec<ObservedWatchEvent>,
    ) -> Result<bool, ()> {
        check_directory(&self.canonical_root, sweep.directory())?;
        if let Some(dir) = sweep.dirs.front() {
            if sweep.listing.is_some() {
                check_directory(&self.canonical_root, dir)?;
            } else if dir.is_empty() {
                // Overflow may have hidden directory moves and watch removals.
                // Rebuild subscriptions before listing, even for familiar paths.
                match self.backend {
                    #[cfg(target_os = "linux")]
                    Backend::Inotify => {
                        let fd = Self::open_inotify().map_err(|_| ())?;
                        unsafe { libc::close(self.inotify_fd) };
                        self.inotify_fd = fd;
                        self.wd_to_rel_dir.clear();
                        self.rel_dir_to_wd.clear();
                        self.wd_identities.clear();
                    }
                    #[cfg(any(test, not(target_os = "linux")))]
                    Backend::Recursive(_) => self.watched_dirs.clear(),
                    #[cfg(any(test, not(target_os = "linux")))]
                    Backend::Snapshot => return Err(()),
                }
            }
        }
        while *budget > 0 {
            *budget -= 1;
            if sweep.step(self, out)? {
                check_directory(&self.canonical_root, sweep.directory())?;
                return Ok(true);
            }
        }
        Ok(false)
    }
}
