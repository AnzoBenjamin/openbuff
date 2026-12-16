use super::recursive::{Action, Batch, Producer};
use super::*;
use std::fs;

struct Workspace(PathBuf);

impl Workspace {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("openbuff-watch-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        Self(root)
    }

    fn watch(&self) -> NativeWorkspaceWatcher {
        NativeWorkspaceWatcher::start(&self.0, IgnoreMatcher::default(), 32).unwrap().0
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Script(VecDeque<Result<Batch, &'static str>>);

impl Producer for Script {
    fn adapter(&self) -> &'static str {
        "test-recursive"
    }

    fn drain(&mut self) -> Result<Batch, &'static str> {
        self.0.pop_front().unwrap_or_else(|| Ok(Batch::default()))
    }
}

fn batch(paths: &[(&str, Action)]) -> Batch {
    let mut batch = Batch::default();
    for (path, action) in paths {
        batch.push(path.to_string(), action.clone());
    }
    batch
}

#[test]
fn recursive_barrier_tracks_moves_and_never_snapshots_healthy_polls() {
    fn assert_send<T: Send>() {}
    assert_send::<NativeWorkspaceWatcher>();
    let root = Workspace::new("barrier");
    let mut watcher = root.watch();
    fs::write(root.0.join("first.ts"), "one").unwrap();
    let script = Script(VecDeque::from([
        Ok(batch(&[("first.ts", Action::Changed)])),
        Ok(Batch::default()),
        Ok(batch(&[
            ("deep", Action::Rescan),
            (".env", Action::Changed),
            ("node_modules/ignored.ts", Action::Changed),
        ])),
        Ok(batch(&[("deep", Action::Removed)])),
    ]));
    let startup = watcher.start_recursive(Ok(Box::new(script)));
    assert_eq!(startup.len(), 1);
    assert_eq!(startup[0].relative_path, "first.ts");
    assert_eq!(startup[0].app_seq, watcher.health().barrier_seq);
    assert!(watcher.health().complete);
    assert_eq!(watcher.health().adapter, "test-recursive");
    fs::create_dir_all(root.0.join("deep/sub")).unwrap();
    fs::write(root.0.join("deep/sub/file.ts"), "two").unwrap();
    assert!(watcher.poll_events().is_empty());
    assert!(!watcher.discovered_files().contains("deep/sub/file.ts"));
    assert!(watcher.file_fingerprints.is_empty());
    let added = watcher.poll_events();
    assert_eq!(added.len(), 1);
    assert_eq!(added[0].relative_path, "deep/sub/file.ts");
    assert_eq!(added[0].app_seq, startup[0].app_seq + 1);
    assert_eq!(watcher.health().watched_directories, 3);
    fs::remove_dir_all(root.0.join("deep")).unwrap();
    let removed = watcher.poll_events();
    assert!(removed.iter().any(|e| e.relative_path == "deep/sub/file.ts" && e.kind == WatchEventKind::Deleted));
    assert!(!watcher.discovered_files().contains("deep/sub/file.ts"));
    assert_eq!(watcher.health().watched_directories, 1);
    assert_eq!(watcher.health().timer_sweeps_performed, 0);
}

#[test]
fn unsupported_subscription_is_an_explicit_persistent_gap() {
    let root = Workspace::new("unsupported");
    let mut watcher = root.watch();
    let events = watcher.start_recursive(Err("unsupported-filesystem"));
    assert!(events.iter().any(|e| e.relative_path == "." && matches!(&e.kind,
        WatchEventKind::Gap { reason } if reason == "unsupported-filesystem")));
    assert_eq!(watcher.health().adapter, "portable-snapshot");
    assert_eq!(watcher.health().watched_directories, 0);
    watcher.sweep_uncovered_slice(32);
    assert!(!watcher.health().complete);
    assert!(watcher.health().unobserved_by_limit.contains(&".".to_string()));
    fs::write(root.0.join("a.ts"), "abc").unwrap();
    assert_eq!(watcher.poll_events()[0].relative_path, "a.ts");
    assert!(watcher.poll_events().is_empty());
}

#[test]
fn overflow_and_disconnect_surface_gaps_and_preserve_deletions() {
    let root = Workspace::new("loss");
    let mut watcher = root.watch();
    fs::write(root.0.join("a.ts"), "abc").unwrap();
    let mut overflow = Batch::default();
    for i in 0..10_000 {
        overflow.push(format!("{i}.ts"), Action::Changed);
    }
    let script = Script(VecDeque::from([Ok(overflow), Err("stream-disconnected")]));
    let startup = watcher.start_recursive(Ok(Box::new(script)));
    assert_eq!(startup.len(), 1);
    assert!(matches!(&startup[0].kind, WatchEventKind::Gap { reason } if reason.contains("overflow")));
    assert!(!watcher.health().complete);
    fs::remove_file(root.0.join("a.ts")).unwrap();
    let events = watcher.poll_events();
    assert!(events.iter().any(|e| matches!(&e.kind, WatchEventKind::Gap { reason } if reason == "stream-disconnected")));
    assert!(events.iter().any(|e| e.relative_path == "a.ts" && e.kind == WatchEventKind::Deleted));
    assert_eq!(watcher.health().adapter, "portable-snapshot");
    assert!(!watcher.health().complete);
}

impl NativeWorkspaceWatcher {
    // Use the real producer queue limit and delivery path without relying on
    // platform-specific kernel queue sizes or sleeps.
    pub(crate) fn overflow_on_next_poll(&mut self) {
        let mut overflow = Batch::default();
        for i in 0..10_000 {
            overflow.push(format!("{i}.ts"), Action::Changed);
        }
        self.backend = Backend::Recursive(Box::new(Script(VecDeque::from([Ok(overflow)]))));
    }
}

#[test]
fn overflow_sweep_resumes_across_polls_and_then_stops() {
    let root = Workspace::new("slices");
    fs::write(root.0.join("lost.ts"), "old").unwrap();
    let mut watcher = root.watch();
    watcher.overflow_on_next_poll();
    fs::remove_file(root.0.join("lost.ts")).unwrap();
    fs::create_dir_all(root.0.join("added/deep")).unwrap();
    for i in 0..10 {
        fs::write(root.0.join(format!("added/deep/{i}.ts")), "new").unwrap();
    }
    assert!(watcher.poll_events().iter().any(|e| matches!(e.kind, WatchEventKind::Gap { .. })));
    assert!(!watcher.health().complete);
    let mut seen = BTreeSet::new();
    let mut deleted = Vec::new();
    for _ in 0..64 {
        let events = watcher.sweep_uncovered_slice(2);
        assert!(events.len() <= 2);
        for event in events {
            match event.kind {
                WatchEventKind::Modified => assert!(seen.insert(event.relative_path)),
                WatchEventKind::Deleted => deleted.push(event.relative_path),
                WatchEventKind::Gap { .. } => panic!("unexpected gap"),
                WatchEventKind::Renamed { .. } => panic!("unproven rename"),
            }
        }
        if watcher.health().complete {
            break;
        }
    }
    let healthy = watcher.health();
    assert!(healthy.complete);
    assert_eq!(healthy.watched_directories, 3);
    assert_eq!(seen.len(), 10);
    assert_eq!(watcher.discovered_files(), &seen);
    assert_eq!(deleted, ["lost.ts"]);
    assert!(watcher.poll_events().is_empty());
    assert!(watcher.sweep_uncovered_slice(2).is_empty());
    assert_eq!(watcher.health(), healthy);
}

#[test]
fn failed_overflow_sweep_retains_inventory_and_does_not_spin() {
    let root = Workspace::new("failed-sweep");
    fs::write(root.0.join("kept.ts"), "original").unwrap();
    let mut watcher = root.watch();
    watcher.overflow_on_next_poll();
    watcher.poll_events();
    fs::remove_dir_all(&root.0).unwrap();
    assert!(watcher.poll_events().is_empty());
    let failed = watcher.health();
    assert_eq!(failed.timer_sweeps_performed, 1);
    assert!(!failed.complete);
    assert_eq!(failed.unobserved_by_limit, ["."]);
    assert!(watcher.discovered_files().contains("kept.ts"));
    for _ in 0..10 {
        assert!(watcher.poll_events().is_empty());
    }
    assert_eq!(watcher.health(), failed);
    fs::create_dir(&root.0).unwrap();
    let retry = watcher.sweep_uncovered_slice(8);
    assert!(retry.iter().any(|e| e.relative_path == "kept.ts" && e.kind == WatchEventKind::Deleted));
    assert!(watcher.health().complete);
}

#[test]
fn repeated_overflow_invalidates_partial_sweep_and_coalesces_the_retry() {
    let root = Workspace::new("second-overflow");
    let mut watcher = root.watch();
    watcher.overflow_on_next_poll();
    fs::write(root.0.join("old.ts"), "original").unwrap();
    watcher.poll_events();
    assert_eq!(watcher.sweep_uncovered_slice(2)[0].relative_path, "old.ts");
    assert!(!watcher.health().complete);
    fs::remove_file(root.0.join("old.ts")).unwrap();
    fs::write(root.0.join("new.ts"), "replacement").unwrap();
    for _ in 0..3 {
        watcher.overflow_on_next_poll();
        let events = watcher.poll_events();
        assert_eq!(events.len(), 1);
        assert!(matches!(events[0].kind, WatchEventKind::Gap { .. }));
        assert_eq!(watcher.health().unobserved_by_limit, ["."]);
        assert_eq!(watcher.health().timer_sweeps_performed, 1);
    }
    let events = watcher.poll_events();
    assert!(events.iter().any(|e| e.relative_path == "old.ts" && e.kind == WatchEventKind::Deleted));
    assert!(events.iter().any(|e| e.relative_path == "new.ts" && e.kind == WatchEventKind::Modified));
    assert!(watcher.health().complete);
    assert!(watcher.poll_events().is_empty());
}

#[test]
fn watch_limit_retry_reports_changes_but_cannot_certify_coverage() {
    let root = Workspace::new("limited-retry");
    fs::create_dir(root.0.join("sub")).unwrap();
    fs::write(root.0.join("sub/old.ts"), "original").unwrap();
    fs::write(root.0.join("watched.ts"), "watched").unwrap();
    let (mut watcher, _) = NativeWorkspaceWatcher::start(&root.0, IgnoreMatcher::default(), 1).unwrap();
    let first = watcher.sweep_uncovered_slice(16);
    assert_eq!(first.len(), 1);
    assert_eq!(first[0].relative_path, "sub/old.ts");
    assert_eq!(watcher.health().unobserved_by_limit, ["sub"]);
    fs::remove_file(root.0.join("sub/old.ts")).unwrap();
    fs::write(root.0.join("sub/new.ts"), "replacement").unwrap();
    let changes = watcher.sweep_uncovered_slice(16);
    assert_eq!(changes.len(), 2);
    assert!(changes.iter().any(|e| e.relative_path == "sub/old.ts" && e.kind == WatchEventKind::Deleted));
    assert!(changes.iter().any(|e| e.relative_path == "sub/new.ts" && e.kind == WatchEventKind::Modified));
    assert!(!watcher.health().complete);
}

#[test]
fn paired_renames_handle_case_and_policy_boundaries() {
    let root = Workspace::new("paired");
    fs::write(root.0.join("first.ts"), "one").unwrap();
    let mut watcher = root.watch();
    let script = Script(VecDeque::from([
        Ok(Batch::default()),
        Ok(batch(&[("First.ts", Action::Renamed("first.ts".into()))])),
        Ok(batch(&[(".env", Action::Renamed("First.ts".into()))])),
        Ok(batch(&[("second.ts", Action::Renamed(".env".into()))])),
    ]));
    watcher.start_recursive(Ok(Box::new(script)));
    fs::rename(root.0.join("first.ts"), root.0.join("First.ts")).unwrap();
    let renamed = watcher.poll_events();
    assert_eq!(renamed.len(), 1);
    assert_eq!(renamed[0].kind, WatchEventKind::Renamed { from: "first.ts".into() });
    assert_eq!(renamed[0].relative_path, "First.ts");
    fs::rename(root.0.join("First.ts"), root.0.join(".env")).unwrap();
    let removed = watcher.poll_events();
    assert_eq!(removed.len(), 1);
    assert_eq!(removed[0].kind, WatchEventKind::Deleted);
    assert_eq!(removed[0].relative_path, "First.ts");
    fs::rename(root.0.join(".env"), root.0.join("second.ts")).unwrap();
    let added = watcher.poll_events();
    assert_eq!(added.len(), 1);
    assert_eq!(added[0].kind, WatchEventKind::Modified);
    assert_eq!(added[0].relative_path, "second.ts");
}

#[cfg(unix)]
#[test]
fn recursive_events_cannot_walk_outside_the_admitted_root() {
    let root = Workspace::new("containment");
    let outside = Workspace::new("outside");
    fs::write(outside.0.join("file.ts"), "abc").unwrap();
    std::os::unix::fs::symlink(&outside.0, root.0.join("link")).unwrap();
    let mut watcher = root.watch();
    let script = Script(VecDeque::from([Ok(batch(&[
        ("link/file.ts", Action::Changed),
        ("../file.ts", Action::Changed),
        ("/file.ts", Action::Changed),
    ]))]));
    let events = watcher.start_recursive(Ok(Box::new(script)));
    assert!(watcher.discovered_files().is_empty());
    assert!(events.iter().all(|e| matches!(e.kind, WatchEventKind::Gap { .. })));
}

#[cfg(unix)]
#[test]
fn macos_fsevents_suppresses_stale_prestart_events_but_delivers_real_edits() {
    struct MacScript(VecDeque<Result<Batch, &'static str>>);
    impl Producer for MacScript {
        fn adapter(&self) -> &'static str {
            "macos-fsevents"
        }
        fn drain(&mut self) -> Result<Batch, &'static str> {
            self.0.pop_front().unwrap_or_else(|| Ok(Batch::default()))
        }
    }

    let root = Workspace::new("macos-prestart");
    fs::create_dir_all(root.0.join("src")).unwrap();
    let file = root.0.join("src/app.ts");
    fs::write(&file, "export const v = 1;").unwrap();
    let old_mtime = fs::metadata(&file).unwrap().modified().unwrap();

    let mut watcher = root.watch();
    let script = MacScript(VecDeque::from([
        Ok(Batch::default()),
        Ok(batch(&[
            ("src", Action::Rescan),
            ("src/app.ts", Action::Rescan),
            ("src/app.ts", Action::Changed),
        ])),
        Ok(batch(&[("src/app.ts", Action::Changed)])),
        Ok(batch(&[("src/app.ts", Action::Changed)])),
    ]));
    assert!(watcher.start_recursive(Ok(Box::new(script))).is_empty());
    // Stale pre-start FSEvents for untouched directory and file are suppressed.
    assert!(watcher.poll_events().is_empty());

    // Even an edit that restores mtime advances ctime and must be delivered.
    fs::write(&file, "export const v = 2;").unwrap();
    fs::File::options()
        .write(true)
        .open(&file)
        .unwrap()
        .set_modified(old_mtime)
        .unwrap();
    let edited = watcher.poll_events();
    assert_eq!(edited.len(), 1);
    assert_eq!(edited[0].relative_path, "src/app.ts");
    assert_eq!(edited[0].kind, WatchEventKind::Modified);
    // A duplicate FSEvent for the exact same post-edit metadata is deduplicated.
    assert!(watcher.poll_events().is_empty());
}

#[cfg(any(target_os = "macos", windows))]
#[test]
fn native_subscription_observes_unicode_edits_renames_and_shutdown() {
    use std::time::{Duration, Instant};
    fn until(watcher: &mut NativeWorkspaceWatcher, path: &str, deleted: bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let events = watcher.poll_events();
            assert!(watcher.health().complete, "{:?} {events:?}", watcher.health());
            if events.iter().any(|e| e.relative_path == path && (e.kind == WatchEventKind::Deleted) == deleted) {
                return;
            }
            assert!(Instant::now() < deadline, "no notification for {path}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    let root = Workspace::new("platform");
    let mut watcher = root.watch();
    #[cfg(target_os = "macos")]
    assert_eq!(watcher.health().adapter, "macos-fsevents");
    #[cfg(windows)]
    assert_eq!(watcher.health().adapter, "windows-readdirectorychangesw");
    fs::create_dir_all(root.0.join("src/sub")).unwrap();
    let file = root.0.join("src/sub/音.ts");
    fs::write(&file, "one").unwrap();
    until(&mut watcher, "src/sub/音.ts", false);
    fs::write(&file, "two").unwrap();
    until(&mut watcher, "src/sub/音.ts", false);
    fs::rename(&file, root.0.join("src/sub/new.ts")).unwrap();
    until(&mut watcher, "src/sub/new.ts", false);
    fs::remove_file(root.0.join("src/sub/new.ts")).unwrap();
    until(&mut watcher, "src/sub/new.ts", true);
    assert!(watcher.file_fingerprints.is_empty());
    drop(watcher);
    for _ in 0..4 {
        let watcher = root.watch();
        fs::write(&file, "pending").unwrap();
        drop(watcher);
    }
    fs::remove_dir_all(&root.0).unwrap();
}
