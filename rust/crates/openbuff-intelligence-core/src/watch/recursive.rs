//! A recursive OS subscription covers the entire tree, including directories
//! created while listing. Keep policy, inventory and journal sequencing here,
//! outside the callback / overlapped I/O lifetime.
use super::{Backend, NativeWorkspaceWatcher, ObservedWatchEvent, WatchEventKind};
use std::fs;
use std::io::ErrorKind;
#[cfg(not(target_os = "linux"))]
use std::path::Path;

#[cfg(any(test, target_os = "macos"))]
mod macos;
#[cfg(any(test, windows))]
mod windows;

pub(super) trait Producer: Send {
    fn adapter(&self) -> &'static str;
    // An error means that future coverage is lost. A gap in a batch means
    // the subscription is still live, but some history needs reconciliation.
    fn drain(&mut self) -> Result<Batch, &'static str>;
}

#[cfg(not(target_os = "linux"))]
pub(super) fn subscribe(root: &Path) -> Result<Box<dyn Producer>, &'static str> {
    #[cfg(target_os = "macos")]
    return macos::subscribe(root);
    #[cfg(windows)]
    return windows::subscribe(root);
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = root;
        Err("unsupported-watch-platform")
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Action {
    Changed,
    Removed,
    #[cfg(any(test, windows))]
    Renamed(String),
    #[cfg(any(test, target_os = "macos"))]
    Gap(&'static str),
    // Creation, move-in or a coalesced event. Inspect the current object and
    // seed its children even if it replaced an already known directory.
    Rescan,
}

#[derive(Default)]
pub(super) struct Batch {
    entries: Vec<(String, Action)>,
    bytes: usize,
    gap: Option<&'static str>,
}

impl Batch {
    pub(super) fn push(&mut self, path: String, action: Action) {
        if self.gap.is_some() {
            return;
        }
        self.bytes += path.len();
        if self.entries.len() >= 8192 || self.bytes > 4 * 1024 * 1024 {
            self.loss("watch-queue-overflow");
        } else {
            self.entries.push((path, action));
        }
    }

    fn loss(&mut self, reason: &'static str) {
        self.entries.clear();
        self.gap.get_or_insert(reason);
    }
}

pub(super) fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Includes junctions and volume mount points.
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    meta.file_type().is_symlink()
}

fn valid(path: &str) -> bool {
    !path.contains(['\0', '\\', ':'])
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

impl NativeWorkspaceWatcher {
    #[cfg(all(unix, any(test, target_os = "macos")))]
    pub(super) fn suppresses_prestart_fsevents(&self) -> bool {
        matches!(&self.backend, Backend::Recursive(p) if p.adapter() == "macos-fsevents")
    }

    #[cfg(all(unix, any(test, target_os = "macos")))]
    pub(crate) fn acknowledge_published_files(&mut self, files: &[(String, super::StartupStamp)]) {
        if !self.suppresses_prestart_fsevents() {
            return;
        }
        for (path, stamp) in files {
            self.discovered_files.insert(path.clone());
            self.startup_stamps.insert(path.clone(), *stamp);
        }
    }

    #[cfg(all(unix, any(test, target_os = "macos")))]
    fn is_unchanged_startup_entry(&mut self, path: &str, meta: &fs::Metadata) -> bool {
        if !self.suppresses_prestart_fsevents() {
            return false;
        }
        let current = super::StartupStamp::from_metadata(meta);
        if self.startup_stamps.get(path) == Some(&current) {
            return true;
        }
        self.startup_stamps.insert(path.to_owned(), current);
        false
    }

    #[cfg(not(all(unix, any(test, target_os = "macos"))))]
    fn is_unchanged_startup_entry(&mut self, _path: &str, _meta: &fs::Metadata) -> bool {
        false
    }

    pub(super) fn start_recursive(
        &mut self,
        subscription: Result<Box<dyn Producer>, &'static str>,
    ) -> Vec<ObservedWatchEvent> {
        let mut events = Vec::new();
        #[cfg(all(unix, any(test, target_os = "macos")))]
        self.startup_stamps.clear();
        match subscription {
            Ok(producer) => self.backend = Backend::Recursive(producer),
            Err(reason) => {
                self.backend = Backend::Snapshot;
                events.push(self.record_gap(".", reason));
            }
        }
        events.extend(self.subscribe_and_walk_root());
        events
    }

    pub(super) fn poll_recursive(&mut self) -> Vec<ObservedWatchEvent> {
        let Backend::Recursive(producer) = &mut self.backend else {
            unreachable!()
        };
        let batch = match producer.drain() {
            Ok(batch) => batch,
            Err(reason) => {
                // Drop and quiesce the failing producer before reading the snapshot.
                self.backend = Backend::Snapshot;
                let mut events = vec![self.record_gap(".", reason)];
                events.extend(self.poll_snapshot());
                return events;
            }
        };
        if let Some(reason) = batch.gap {
            return vec![self.record_gap(".", reason)];
        }
        let mut events = Vec::new();
        for (path, action) in batch.entries {
            if !valid(&path) {
                events.push(self.record_gap(".", "invalid-watch-path"));
                break;
            }
            #[cfg(any(test, windows))]
            if let Action::Renamed(from) = action {
                if !valid(&from) {
                    events.push(self.record_gap(".", "invalid-watch-path"));
                    break;
                }
                self.rename_path(from, path, &mut events);
                continue;
            }
            if !super::is_ignore_file(&path) && self.matcher.is_excluded(&path) {
                continue;
            }
            #[cfg(any(test, target_os = "macos"))]
            if let Action::Gap(reason) = action {
                events.push(self.record_gap(&path, reason));
                continue;
            }
            if action == Action::Removed {
                self.remove_path(path, &mut events);
                continue;
            }
            self.observe_path(path, action, &mut events);
        }
        events
    }

    #[cfg(any(test, windows))]
    fn rename_path(&mut self, from: String, to: String, out: &mut Vec<ObservedWatchEvent>) {
        let include_from = super::is_ignore_file(&from) || !self.matcher.is_excluded(&from);
        if !super::is_ignore_file(&to) && self.matcher.is_excluded(&to) {
            if include_from {
                self.remove_path(from, out);
            }
            return;
        }
        if !include_from || from == to {
            self.observe_path(to, Action::Rescan, out);
            return;
        }
        if !self.discovered_files.remove(&from) {
            // A directory move needs a tombstone per old descendant, followed
            // by a walk of the destination (including previously ignored files).
            self.remove_path(from, out);
            self.observe_path(to, Action::Rescan, out);
            return;
        }
        let start = out.len();
        self.observe_path(to.clone(), Action::Rescan, out);
        if let [event] = &mut out[start..] {
            if event.relative_path == to && event.kind == WatchEventKind::Modified {
                event.kind = WatchEventKind::Renamed { from };
                return;
            }
        }
        out.push(self.emit(from, WatchEventKind::Deleted));
    }

    fn observe_path(&mut self, path: String, action: Action, out: &mut Vec<ObservedWatchEvent>) {
        // A notification can arrive after a parent was replaced by a link.
        // Walk from the admitted root and inspect each component without following it.
        let mut absolute = self.canonical_root.clone();
        let mut prefix = String::new();
        for part in path.split('/') {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(part);
            absolute.push(part);
            let meta = match fs::symlink_metadata(&absolute) {
                Ok(meta) if !is_link(&meta) => meta,
                Ok(_) => {
                    if self.watched_dirs.contains(&prefix)
                        || self.discovered_files.contains(&prefix)
                    {
                        self.remove_path(prefix, out);
                    }
                    return;
                }
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    self.remove_path(prefix, out);
                    return;
                }
                Err(_) => {
                    let parent = prefix.rsplit_once('/').map_or(".", |(p, _)| p);
                    out.push(self.record_gap(parent, "watch-stat-failed"));
                    return;
                }
            };
            if meta.is_dir() {
                if self.discovered_files.remove(&prefix) {
                    #[cfg(all(unix, any(test, target_os = "macos")))]
                    self.startup_stamps.remove(&prefix);
                    out.push(self.emit(prefix.clone(), WatchEventKind::Deleted));
                }
                if !self.watched_dirs.contains(&prefix)
                    || (prefix == path && action == Action::Rescan)
                {
                    if self.watched_dirs.contains(&prefix)
                        && self.is_unchanged_startup_entry(&prefix, &meta)
                    {
                        return;
                    }
                    self.forget_directory(&prefix, out);
                    self.walk_directories(prefix, true, out);
                    return;
                }
            } else {
                let already_discovered = self.discovered_files.contains(&prefix);
                if meta.is_file()
                    && self.is_unchanged_startup_entry(&prefix, &meta)
                    && already_discovered
                {
                    return;
                }
                self.forget_directory(&prefix, out);
                if meta.is_file() {
                    self.discovered_files.insert(prefix.clone());
                    out.push(self.emit(prefix, WatchEventKind::Modified));
                }
                return;
            }
        }
    }

    fn remove_path(&mut self, path: String, out: &mut Vec<ObservedWatchEvent>) {
        #[cfg(all(unix, any(test, target_os = "macos")))]
        self.startup_stamps.remove(&path);
        if !self.forget_directory(&path, out) {
            self.discovered_files.remove(&path);
            out.push(self.emit(path, WatchEventKind::Deleted));
        }
    }

    fn forget_directory(&mut self, path: &str, out: &mut Vec<ObservedWatchEvent>) -> bool {
        if !self.watched_dirs.remove(path) && !self.unobserved_by_limit.contains(path) {
            return false;
        }
        let prefix = format!("{path}/");
        #[cfg(all(unix, any(test, target_os = "macos")))]
        self.startup_stamps
            .retain(|p, _| p != path && !p.starts_with(&prefix));
        self.watched_dirs.retain(|p| !p.starts_with(&prefix));
        self.excluded_by_policy.retain(|p| !p.starts_with(&prefix));
        self.unobserved_by_limit
            .retain(|p| p != path && !p.starts_with(&prefix));
        let files: Vec<_> = self
            .discovered_files
            .range(prefix.clone()..)
            .take_while(|p| p.starts_with(&prefix))
            .cloned()
            .collect();
        for file in files {
            self.discovered_files.remove(&file);
            out.push(self.emit(file, WatchEventKind::Deleted));
        }
        true
    }
}
