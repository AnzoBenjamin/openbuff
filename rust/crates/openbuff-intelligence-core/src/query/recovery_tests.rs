use super::*;
use std::fs;

struct Workspace(PathBuf);

impl Workspace {
    fn new(name: &str) -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = loop {
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir()
                .join(format!("openbuff-gap-{name}-{}-{id}", std::process::id()));
            match fs::create_dir(&dir) {
                Ok(()) => break dir,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("Could not create disposable workspace: {e}"),
            }
        };
        fs::create_dir(dir.join("ws")).unwrap();
        Self(dir)
    }

    fn open(&self) -> (IntelligenceEngine, Value) {
        let root = self.0.join("ws").canonicalize().unwrap();
        let mut engine = IntelligenceEngine::open(&self.0.join("state")).unwrap();
        let h = engine.issue_scoped_handle("client", root.to_str().unwrap(), "repo", "wt", 60_000);
        (engine, json!({"handle": h.handle_id}))
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn overflow(engine: &mut IntelligenceEngine) {
    let wt = engine
        .worktrees
        .get_mut(&("repo".into(), "wt".into()))
        .unwrap();
    wt.watcher.as_mut().unwrap().overflow_on_next_poll();
}

#[test]
fn cold_graph_reload_is_counted_once_per_worktree_for_query_and_reconcile() {
    let ws = Workspace::new("cold-graph");
    fs::write(ws.0.join("ws/main.ts"), "import './dep';").unwrap();
    fs::write(ws.0.join("ws/dep.ts"), "export const dep = 1;").unwrap();
    let (mut writer, args) = ws.open();
    writer.dispatch_v2("reconcile", args).unwrap();
    assert_eq!(writer.full_graph_hydrations(), 0);
    drop(writer);

    let other = Workspace::new("cold-other");
    let root = other.0.join("ws").canonicalize().unwrap();
    for reconcile_first in [false, true] {
        let (mut engine, args) = ws.open();
        let handle = &args["handle"];
        let count = |e: &mut IntelligenceEngine| {
            e.dispatch_v2("get_status", args.clone()).unwrap()["metrics"]["fullGraphHydrations"]
                .clone()
        };
        assert_eq!(count(&mut engine), 0);
        engine
            .dispatch_v2("lookup_files", json!({"handle":handle,"paths":["main.ts"]}))
            .unwrap();
        engine
            .dispatch_v2("query", json!({"handle":handle,"mode":"commands"}))
            .unwrap();
        assert_eq!(count(&mut engine), 0);
        if reconcile_first {
            engine.dispatch_v2("reconcile", args.clone()).unwrap();
            assert_eq!(count(&mut engine), 1);
        }
        for _ in 0..2 {
            let neighbors = engine
                .dispatch_v2(
                    "query",
                    json!({"handle":handle,"mode":"neighbors","target":"main.ts"}),
                )
                .unwrap();
            assert_eq!(neighbors["outgoing"], json!(["dep.ts"]));
            assert_eq!(count(&mut engine), 1);
        }
        engine.dispatch_v2("reconcile", args.clone()).unwrap();
        assert_eq!(count(&mut engine), 1);
        let h =
            engine.issue_scoped_handle("client", root.to_str().unwrap(), "repo", "other", 60_000);
        let status = engine
            .dispatch_v2("get_status", json!({"handle":h.handle_id}))
            .unwrap();
        assert_eq!(status["metrics"]["fullGraphHydrations"], 0);
        assert_eq!(engine.full_graph_hydrations(), 1);
    }
}

#[test]
fn incremental_publication_preserves_unaffected_imports_and_rolls_back_shadowing() {
    let ws = Workspace::new("import-delta");
    for (path, text) in [
        ("entry.ts", "import './caller';"),
        ("caller.ts", "import './target';"),
        ("other.ts", "export const untouched = 42;"),
    ] {
        fs::write(ws.0.join("ws").join(path), text).unwrap();
    }
    let (mut engine, args) = ws.open();
    engine.dispatch_v2("reconcile", args.clone()).unwrap();
    let key = ("repo".to_owned(), "wt".to_owned());
    let untouched = |e: &IntelligenceEngine| {
        e.worktrees[&key]
            .imports
            .paths()
            .find(|p| *p == "other.ts")
            .unwrap()
            .as_ptr()
    };
    let original = untouched(&engine);
    fs::write(ws.0.join("ws/target.ts"), "export const added = 1;").unwrap();
    engine
        .dispatch_v2(
            "apply_mutations",
            json!({"handle":args["handle"], "changes":[{"path":"target.ts"}]}),
        )
        .unwrap();
    engine.conn.execute_batch("CREATE TRIGGER fail_delta BEFORE INSERT ON worktree_heads BEGIN SELECT RAISE(ABORT,'fixture'); END;").unwrap();
    assert!(engine.dispatch_v2("reconcile", args.clone()).is_err());
    assert!(!engine.worktrees[&key].imports.contains("target.ts"));
    assert!(engine.worktrees[&key]
        .graph
        .outgoing("caller.ts")
        .is_empty());
    engine
        .conn
        .execute_batch("DROP TRIGGER fail_delta")
        .unwrap();
    let published = engine.dispatch_v2("reconcile", args.clone()).unwrap();
    assert_eq!(published["filesHashed"], 1);
    assert_eq!(
        published["invalidatedClosure"],
        json!(["caller.ts", "entry.ts", "target.ts"])
    );
    assert_eq!(
        engine.worktrees[&key].graph.outgoing("caller.ts"),
        ["target.ts"]
    );
    assert_eq!(
        untouched(&engine),
        original,
        "replaced an unrelated path allocation"
    );
    engine
        .conn
        .execute_batch(
            "CREATE TRIGGER reject_rewrite BEFORE UPDATE ON worktree_files
         WHEN OLD.content_sha256 = NEW.content_sha256 AND OLD.mtime_ns = NEW.mtime_ns
         BEGIN SELECT RAISE(ABORT,'rewrote an unchanged file'); END;",
        )
        .unwrap();
    let full = engine
        .dispatch_v2("reconcile", json!({"handle":args["handle"],"force":true}))
        .unwrap();
    assert_eq!(full["filesHashed"], 4);
    assert_eq!(full["filesParsed"], 0);
    assert_eq!(untouched(&engine), original);
    assert_eq!(full["sourceDigest"], published["sourceDigest"]);
    assert_eq!(
        engine.worktrees[&key].graph.outgoing("caller.ts"),
        ["target.ts"]
    );
}

#[test]
fn stable_symbol_keys_survive_unrelated_declarations_and_body_edits() {
    let ws = Workspace::new("stable-symbols");
    let source = ws.0.join("ws/src/lib.ts");
    fs::create_dir_all(source.parent().unwrap()).unwrap();
    fs::write(
        &source,
        "export function target(value: number): number { return value }\n",
    )
    .unwrap();
    let (mut engine, args) = ws.open();
    let reconcile = |engine: &mut IntelligenceEngine, mut args: Value| {
        args["force"] = json!(true);
        engine.dispatch_v2("reconcile", args).unwrap()
    };
    reconcile(&mut engine, args.clone());
    let stable_key = |engine: &IntelligenceEngine| -> String {
        engine.conn.query_row(
            "SELECT stable_key FROM symbol_occurrences WHERE repository_id='repo' AND worktree_id='wt' AND path='src/lib.ts' AND symbol_name='target' ORDER BY start_line LIMIT 1",
            [], |row| row.get(0),
        ).unwrap()
    };
    let first = stable_key(&engine);
    fs::write(&source, "export const unrelated = 1;\nexport function target(value: number): number { return value + 1 }\n").unwrap();
    reconcile(&mut engine, args.clone());
    assert_eq!(stable_key(&engine), first);
    fs::write(&source, "export function unrelated(): void {}\nexport function target(value: number): number { return value + 2 }\nexport function target(value: string): string { return value }\n").unwrap();
    reconcile(&mut engine, args.clone());
    assert_eq!(stable_key(&engine), first);
    let overloads: i64 = engine.conn.query_row(
        "SELECT count(DISTINCT stable_key) FROM symbol_occurrences WHERE repository_id='repo' AND worktree_id='wt' AND path='src/lib.ts' AND symbol_name='target'",
        [], |row| row.get(0),
    ).unwrap();
    assert_eq!(overloads, 2);
    fs::rename(&source, source.with_file_name("moved.ts")).unwrap();
    reconcile(&mut engine, args);
    let moved: String = engine.conn.query_row(
        "SELECT stable_key FROM symbol_occurrences WHERE path='src/moved.ts' AND symbol_name='target' ORDER BY start_line LIMIT 1",
        [], |row| row.get(0),
    ).unwrap();
    assert_eq!(moved, first);
}

#[test]
fn query_barriers_keep_publications_recoverable_without_writing_on_idle() {
    let ws = Workspace::new("query-barrier");
    let (mut engine, args) = ws.open();
    let barrier = |id: &str| json!({"handle":args["handle"],"operationId":id,"queryBarrier":true});
    let receipt = |engine: &mut IntelligenceEngine, id: &str| {
        engine
            .dispatch_v2(
                "operation_status",
                json!({"handle":args["handle"],"operationId":id}),
            )
            .unwrap()["result"]
            .clone()
    };
    let first = engine.dispatch_v2("reconcile", barrier("initial")).unwrap();
    assert_eq!(receipt(&mut engine, "initial"), first);
    let before = engine.conn.total_changes();
    for id in ["read1", "read2"] {
        assert_eq!(
            engine.dispatch_v2("reconcile", barrier(id)).unwrap()["noOp"],
            true
        );
        assert!(receipt(&mut engine, id).is_null());
    }
    assert_eq!(engine.conn.total_changes(), before);
    let explicit = engine
        .dispatch_v2(
            "reconcile",
            json!({"handle":args["handle"],"operationId":"explicit"}),
        )
        .unwrap();
    assert_eq!(receipt(&mut engine, "explicit"), explicit);
    fs::write(ws.0.join("ws/added.ts"), "export const marker = 1").unwrap();
    engine
        .dispatch_v2(
            "apply_mutations",
            json!({"handle":args["handle"],"changes":[{"path":"added.ts","kind":"modified"}]}),
        )
        .unwrap();
    let next = engine.dispatch_v2("reconcile", barrier("edit")).unwrap();
    assert_eq!(next["committed"], true);
    assert_eq!(receipt(&mut engine, "edit"), next);
}

#[test]
fn lexical_upgrade_restores_postings_without_reparsing_or_losing_vectors() {
    let ws = Workspace::new("lexical-upgrade");
    fs::write(ws.0.join("ws/source.py"), "def count_items(): pass\n").unwrap();
    let (mut engine, args) = ws.open();
    let first = engine.dispatch_v2("reconcile", args.clone()).unwrap();
    let mut manifest = read_head_manifest(&engine.conn, "repo", "wt")
        .unwrap()
        .unwrap();
    manifest.producer_hashes.remove("lexical");
    let hash = manifest.compute_sha256().unwrap();
    engine
        .conn
        .execute(
            "UPDATE generations SET manifest_json=?1, manifest_sha256=?2",
            params![serde_json::to_string(&manifest).unwrap(), hash],
        )
        .unwrap();
    engine
        .conn
        .execute("UPDATE worktree_heads SET manifest_sha256=?1", [&hash])
        .unwrap();
    delete_file_lexical(&engine.conn, "repo", "wt", "source.py").unwrap();
    let batch = json!({"handle":args["handle"],"modelFingerprint":"fixture","limit":1});
    let mut item = engine
        .dispatch_v2("embedding_inputs", batch.clone())
        .unwrap()["inputs"][0]
        .clone();
    item["vector"] = json!([1, 0]);
    let mut submission = batch;
    submission["inputs"] = json!([item]);
    assert_eq!(
        engine.dispatch_v2("submit_vectors", submission).unwrap()["accepted"],
        1
    );
    drop(engine);
    let (mut engine, args) = ws.open();
    let next = engine.dispatch_v2("reconcile", args.clone()).unwrap();
    assert_eq!(next["sourceDigest"], first["sourceDigest"]);
    assert_eq!(next["filesParsed"], 0);
    assert_eq!(
        engine
            .conn
            .query_row("SELECT count(*) FROM source_vectors", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        1
    );
    for query in ["countItems", "count_items"] {
        assert_eq!(
            search_lexical(&engine.conn, "repo", "wt", query, 5).unwrap()[0].path,
            "source.py"
        );
    }
    assert_eq!(engine.dispatch_v2("reconcile", args).unwrap()["noOp"], true);
}

#[test]
fn structural_upgrade_rebuilds_occurrences_for_unchanged_bytes() {
    let ws = Workspace::new("producer-upgrade");
    fs::write(
        ws.0.join("ws/unit.ts"),
        "export function NewParserFact() {}\n",
    )
    .unwrap();
    let (mut engine, args) = ws.open();
    let first = engine.dispatch_v2("reconcile", args.clone()).unwrap();
    let mut manifest = read_head_manifest(&engine.conn, "repo", "wt")
        .unwrap()
        .unwrap();
    manifest
        .producer_hashes
        .insert("structural".into(), "old-parser".into());
    let hash = manifest.compute_sha256().unwrap();
    engine
        .conn
        .execute(
            "UPDATE generations SET manifest_json=?1, manifest_sha256=?2",
            params![serde_json::to_string(&manifest).unwrap(), hash],
        )
        .unwrap();
    engine
        .conn
        .execute("UPDATE worktree_heads SET manifest_sha256=?1", [&hash])
        .unwrap();
    engine
        .conn
        .execute_batch("DELETE FROM symbol_occurrences; DELETE FROM parse_cache;")
        .unwrap();
    drop(engine);
    let (mut engine, args) = ws.open();
    let updated = engine.dispatch_v2("reconcile", args.clone()).unwrap();
    assert_eq!(updated["filesParsed"], 1);
    assert_eq!(updated["sourceDigest"], first["sourceDigest"]);
    let producer: String = engine
        .conn
        .query_row(
            "SELECT producer FROM symbol_occurrences WHERE symbol_name='NewParserFact'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(producer, PRODUCER_STRUCTURAL_VERSION);
    assert_eq!(engine.dispatch_v2("reconcile", args).unwrap()["noOp"], true);
}

#[test]
fn overflow_recovers_on_the_normal_read_and_publication_path() {
    let ws = Workspace::new("auto");
    let root = ws.0.join("ws");
    fs::write(root.join("before.ts"), "export class Before {}").unwrap();
    let (mut engine, args) = ws.open();
    let first = engine.dispatch_v2("reconcile", args.clone()).unwrap();
    overflow(&mut engine);
    fs::remove_file(root.join("before.ts")).unwrap();
    fs::create_dir(root.join("new")).unwrap();
    fs::write(root.join("new/after.ts"), "export class After {}").unwrap();
    fs::write(root.join(".env"), "ignored").unwrap();

    let dirty = engine.dispatch_v2("get_status", args.clone()).unwrap();
    assert_eq!(dirty["uncertainty"], true);
    assert_eq!(dirty["unresolvedGaps"], json!(["."]));
    let pending = engine.dispatch_v2("get_status", args.clone()).unwrap();
    assert_eq!(pending["generation"], first["generation"]);
    assert_eq!(pending["pendingOverlayPaths"], 2);
    assert_eq!(pending["uncertainty"], true);
    assert!(list_unresolved_gaps(&engine.conn, "repo", "wt")
        .unwrap()
        .is_empty());

    let rec = engine.dispatch_v2("reconcile", args.clone()).unwrap();
    assert_eq!(rec["committed"], true);
    assert_eq!(rec["filesHashed"], 1);
    let clean = engine.dispatch_v2("get_status", args.clone()).unwrap();
    assert_eq!(clean["uncertainty"], false);
    assert_eq!(clean["unresolvedGaps"], json!([]));
    assert_eq!(clean["totalIndexed"], 1);
    assert_eq!(clean["cursor"], clean["overlayRevision"]);
    assert_eq!(clean["cursor"], rec["cursor"]);
    assert_eq!(
        search_lexical(&engine.conn, "repo", "wt", "After", 4).unwrap()[0].path,
        "new/after.ts"
    );
    assert!(search_lexical(&engine.conn, "repo", "wt", "Before", 4)
        .unwrap()
        .is_empty());
    let health = engine.dispatch_v2("watch_health", args.clone()).unwrap();
    assert_eq!(health["watch"]["complete"], true);
    assert_eq!(health["watch"]["timerSweepsPerformed"], 1);
    let noop = engine.dispatch_v2("reconcile", args.clone()).unwrap();
    assert_eq!(noop["noOp"], true);
    assert_eq!(noop["generation"], rec["generation"]);
    assert_eq!(engine.dispatch_v2("watch_health", args).unwrap(), health);
}

#[test]
fn recovery_reports_durable_overflow_until_successful_publication() {
    let ws = Workspace::new("recover");
    let (mut engine, args) = ws.open();
    engine.dispatch_v2("reconcile", args.clone()).unwrap();
    overflow(&mut engine);
    engine.dispatch_v2("get_status", args.clone()).unwrap();
    fs::remove_dir(ws.0.join("ws")).unwrap();
    let recovery = engine.dispatch_v2("recover", args.clone()).unwrap();
    assert_eq!(recovery["recovery"]["unresolvedGaps"], json!(["."]));
    assert_eq!(recovery["recovery"]["unconsumedEvents"], 1);
    assert!(engine.dispatch_v2("reconcile", args.clone()).is_err());
    let status = engine.dispatch_v2("get_status", args.clone()).unwrap();
    assert_eq!(status["uncertainty"], true);
    assert!(status["unresolvedGaps"]
        .as_array()
        .unwrap()
        .contains(&json!(".")));
    assert_eq!(status["generation"], 1);
    assert_eq!(
        list_unresolved_gaps(&engine.conn, "repo", "wt")
            .unwrap()
            .len(),
        1
    );
    fs::create_dir(ws.0.join("ws")).unwrap();
    let force = json!({"handle": args["handle"], "force": true});
    engine.dispatch_v2("reconcile", force).unwrap();
    assert_eq!(
        engine.dispatch_v2("get_status", args).unwrap()["uncertainty"],
        false
    );
}

#[test]
fn writer_drains_overflow_once_and_preserves_gap_across_conflict() {
    let ws = Workspace::new("conflict");
    let (mut engine, args) = ws.open();
    engine.dispatch_v2("reconcile", args.clone()).unwrap();
    overflow(&mut engine);
    fs::write(ws.0.join("ws/missed.ts"), "export class Missed {}").unwrap();
    let conflict = json!({"handle": args["handle"], "expectedEpoch": 88});
    let rejected = engine.dispatch_v2("reconcile", conflict).unwrap();
    assert_eq!(rejected["state"], "conflict");
    assert_eq!(rejected["uncertainty"], true);
    assert_eq!(rejected["unresolvedGaps"], json!(["."]));
    let status = engine.dispatch_v2("get_status", args.clone()).unwrap();
    assert_eq!(status["generation"], 1);
    assert_eq!(status["uncertainty"], true);
    assert_eq!(status["unresolvedGaps"], json!(["."]));
    assert_eq!(status["pendingOverlayPaths"], 1);
    assert_eq!(
        list_unresolved_gaps(&engine.conn, "repo", "wt")
            .unwrap()
            .len(),
        1
    );
    let retry = engine.dispatch_v2("reconcile", args.clone()).unwrap();
    assert_eq!(retry["committed"], true);
    assert_eq!(retry["generation"], 2);
    assert_eq!(retry["uncertainty"], false);
    assert_eq!(retry["filesHashed"], 1);
    assert!(list_unresolved_gaps(&engine.conn, "repo", "wt")
        .unwrap()
        .is_empty());
    assert_eq!(engine.dispatch_v2("reconcile", args).unwrap()["noOp"], true);
}

#[test]
fn watch_limit_stays_uncertain_without_republishing_an_idle_tree() {
    let ws = Workspace::new("budget");
    fs::create_dir(ws.0.join("ws/sub")).unwrap();
    fs::write(ws.0.join("ws/sub/file.ts"), "export class Limited {}").unwrap();
    let (mut engine, mut args) = ws.open();
    args["maxWatchers"] = json!(1);
    let first = engine.dispatch_v2("reconcile", args.clone()).unwrap();
    for _ in 0..4 {
        let status = engine.dispatch_v2("get_status", args.clone()).unwrap();
        assert_eq!(status["uncertainty"], true);
        assert_eq!(status["unresolvedGaps"], json!(["sub"]));
        let idle = engine.dispatch_v2("reconcile", args.clone()).unwrap();
        assert_eq!(idle["noOp"], true);
        assert_eq!(idle["filesHashed"], 0);
        assert_eq!(idle["generation"], first["generation"]);
    }
    args["maxWatchers"] = json!(8);
    engine.dispatch_v2("reconcile", args.clone()).unwrap();
    assert_eq!(
        engine.dispatch_v2("get_status", args).unwrap()["uncertainty"],
        false
    );
}
