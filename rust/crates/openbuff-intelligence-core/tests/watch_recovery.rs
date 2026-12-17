use openbuff_intelligence_core::{query::IntelligenceEngine, symbols::content_sha256};
use serde_json::{json, Value};
use std::{fs, path::PathBuf};

struct Project {
    dir: PathBuf,
    root: PathBuf,
    state: PathBuf,
    engine: IntelligenceEngine,
    handle: String,
}

impl Project {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "openbuff-watch-recovery-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let root = dir.join("source");
        let state = dir.join("state");
        fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let mut engine = IntelligenceEngine::open(&state).unwrap();
        let handle = engine
            .issue_scoped_handle("client", root.to_str().unwrap(), "repo", "tree", 60_000)
            .handle_id;
        Self {
            dir,
            root,
            state,
            engine,
            handle,
        }
    }

    fn write(&self, path: &str, text: &str) {
        let absolute = self.root.join(path);
        fs::create_dir_all(absolute.parent().unwrap()).unwrap();
        fs::write(absolute, text).unwrap();
    }

    fn call(&mut self, method: &str, mut params: Value) -> Value {
        params["handle"] = json!(self.handle);
        self.engine.dispatch_v2(method, params).unwrap()
    }

    fn reconcile(&mut self) -> Value {
        self.call("reconcile", json!({}))
    }

    fn query(&mut self, token: &str) -> Value {
        self.call("query", json!({"query":token, "mode":"explain"}))
    }

    fn corrupt_generation(&self, generation: i64) {
        let conn = rusqlite::Connection::open(self.state.join("intelligence-v2.sqlite")).unwrap();
        let raw: String = conn.query_row(
            "SELECT manifest_json FROM generations WHERE repository_id='repo' AND worktree_id='tree' AND generation=?1",
            [generation], |row| row.get(0),
        ).unwrap();
        let manifest: Value = serde_json::from_str(&raw).unwrap();
        let sha = manifest["segmentChecksums"]["summary"].as_str().unwrap();
        fs::write(self.state.join("objects").join(sha), b"corrupt summary").unwrap();
    }

    fn embed_current_files(&mut self) {
        let page = self.call(
            "embedding_inputs",
            json!({"modelFingerprint":"recovery-model", "limit":64}),
        );
        let inputs: Vec<_> = page["inputs"]
            .as_array()
            .unwrap()
            .iter()
            .cloned()
            .map(|mut item| {
                item["vector"] = json!([1.0, 0.0]);
                item
            })
            .collect();
        assert!(!inputs.is_empty());
        assert_eq!(
            self.call(
                "submit_vectors",
                json!({
                    "modelFingerprint":"recovery-model", "inputs":inputs
                })
            )["accepted"],
            inputs.len()
        );
    }

    fn reopen(&mut self) {
        self.engine = IntelligenceEngine::open(&self.state).unwrap();
        self.handle = self
            .engine
            .issue_scoped_handle(
                "client",
                self.root.to_str().unwrap(),
                "repo",
                "tree",
                60_000,
            )
            .handle_id;
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn assert_no_symbol(response: &Value, symbol: &str) {
    for hit in response["results"].as_array().unwrap() {
        assert!(
            !hit["symbols"].as_array().unwrap().contains(&json!(symbol)),
            "{response}"
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn renamed_directory_and_recreated_old_path_both_keep_live_watch_coverage() {
    let mut p = Project::new("rename-recreate");
    p.write(
        "old/deep/file.ts",
        "export function OriginalTreeToken() {}\n",
    );
    assert_eq!(p.reconcile()["uncertainty"], false);
    fs::rename(p.root.join("old"), p.root.join("new")).unwrap();
    p.reconcile();
    p.write(
        "old/deep/file.ts",
        "export function RecreatedTreeBefore() {}\n",
    );
    p.reconcile();
    for (path, token) in [
        ("old/deep/file.ts", "RecreatedTreeAfter"),
        ("new/deep/file.ts", "MovedTreeAfter"),
    ] {
        let text = format!("export function {token}() {{}}\n");
        p.write(path, &text);
        let published = p.reconcile();
        assert_eq!(published["filesHashed"], 1, "{published}");
        assert_eq!(published["uncertainty"], false, "{published}");
        let query = p.query(token);
        assert_eq!(query["uncertainty"], false, "{query}");
        assert_eq!(query["results"][0]["path"], path, "{query}");
        assert_eq!(
            query["results"][0]["indexedHash"],
            content_sha256(text.as_bytes())
        );
        assert_eq!(query["results"][0]["fromOverlay"], false);
    }
    assert_no_symbol(&p.query("RecreatedTreeBefore"), "RecreatedTreeBefore");
    assert_no_symbol(&p.query("OriginalTreeToken"), "OriginalTreeToken");
    assert_eq!(p.call("watch_health", json!({}))["watch"]["complete"], true);
    assert_eq!(p.reconcile()["noOp"], true);
}

#[cfg(target_os = "linux")]
#[test]
fn directory_removal_and_recreation_in_one_batch_restore_nested_subscriptions() {
    let mut p = Project::new("remove-recreate");
    p.write(
        "old/deep/file.ts",
        "export function BeforeRemovalToken() {}\n",
    );
    p.reconcile();
    for generation in 0..3 {
        fs::remove_dir_all(p.root.join("old")).unwrap();
        let token = format!("RecreatedBatch{generation}");
        p.write(
            "old/deep/file.ts",
            &format!("export function {token}() {{}}\n"),
        );
        let published = p.reconcile();
        assert_eq!(published["uncertainty"], false, "{published}");
        assert_eq!(p.query(&token)["results"][0]["path"], "old/deep/file.ts");
        let edited = format!("export function EditedBatch{generation}() {{}}\n");
        p.write("old/deep/file.ts", &edited);
        let published = p.reconcile();
        assert_eq!(published["filesHashed"], 1, "{published}");
        assert_eq!(published["uncertainty"], false, "{published}");
        let query = p.query(&format!("EditedBatch{generation}"));
        assert_eq!(
            query["results"][0]["indexedHash"],
            content_sha256(edited.as_bytes())
        );
        assert_no_symbol(&p.query(&token), &token);
    }
    assert_no_symbol(&p.query("BeforeRemovalToken"), "BeforeRemovalToken");
    assert_eq!(p.reconcile()["noOp"], true);
}

#[test]
fn corruption_recovery_invalidates_all_query_projections_until_a_successful_rebuild() {
    use openbuff_intelligence_core::publication::{
        query_state_needs_rebuild, read_head_manifest, read_publication_head_manifest,
    };
    for restart in [false, true] {
        let mut p = Project::new(if restart {
            "corrupt-restart"
        } else {
            "corrupt-live"
        });
        p.write("file.ts", "export function BeforeRecoveryCanary() {}\n");
        let first = p.reconcile();
        let pin = p.call("open_generation", json!({}));
        p.write("file.ts", "export function AfterRecoveryCanary() {}\n");
        p.write("added.ts", "export const AddedAfterAncestor = 2;\n");
        p.call(
            "apply_mutations",
            json!({"changes":[{"path":"file.ts"},{"path":"added.ts"}]}),
        );
        let abandoned = p.reconcile();
        assert_eq!(abandoned["committed"], true, "{abandoned}");
        assert_ne!(abandoned["generation"], first["generation"], "{abandoned}");
        p.embed_current_files();
        // Populate both graph and vector caches before invalidation.
        p.call("query", json!({"query":"unrelated", "modelFingerprint":"recovery-model", "queryVector":[1.0,0.0]}));
        assert_eq!(
            p.query("AfterRecoveryCanary")["results"][0]["path"],
            "file.ts"
        );
        p.corrupt_generation(abandoned["generation"].as_i64().unwrap());
        let recovered = p.call("recover", json!({}));
        assert_eq!(
            recovered["recovery"]["restoredGeneration"], first["generation"],
            "{recovered}"
        );
        assert_eq!(
            recovered["recovery"]["quarantinedGenerations"],
            json!([abandoned["generation"]])
        );
        let conn = rusqlite::Connection::open(p.state.join("intelligence-v2.sqlite")).unwrap();
        assert!(query_state_needs_rebuild(&conn, "repo", "tree").unwrap());
        assert!(read_head_manifest(&conn, "repo", "tree").unwrap().is_none());
        assert_eq!(
            read_publication_head_manifest(&conn, "repo", "tree")
                .unwrap()
                .unwrap()
                .generation,
            first["generation"]
        );
        for table in [
            "worktree_files",
            "symbol_occurrences",
            "lexical_docids",
            "lexical_meta_fts",
            "lexical_body_fts",
            "source_chunks",
            "source_vectors",
        ] {
            let count: i64 = conn
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 0, "stale {table} survived recovery");
        }
        if restart {
            p.reopen();
            // Rechecking an already recovered store must preserve invalidation.
            p.call("recover", json!({}));
        }
        for token in [
            "BeforeRecoveryCanary",
            "AfterRecoveryCanary",
            "AddedAfterAncestor",
        ] {
            let withheld = p.query(token);
            assert_eq!(withheld["generation"], 0, "{withheld}");
            assert!(withheld["sourceDigest"].is_null(), "{withheld}");
            assert_eq!(withheld["uncertainty"], true, "{withheld}");
            assert_eq!(withheld["results"], json!([]), "{withheld}");
        }
        let vector_inputs = p.call(
            "embedding_inputs",
            json!({"modelFingerprint":"recovery-model", "limit":64}),
        );
        assert_eq!(vector_inputs["inputs"], json!([]));
        assert!(vector_inputs["inventoryGeneration"].is_null());
        let lookup = p.call("lookup_files", json!({"paths":["file.ts", "added.ts"]}));
        assert_eq!(lookup["results"], json!([]));
        assert_eq!(lookup["generation"], 0);
        if !restart {
            conn.execute_batch("CREATE TRIGGER reject_recovery_publish BEFORE INSERT ON worktree_heads BEGIN SELECT RAISE(ABORT, 'recovery fixture'); END;").unwrap();
            assert!(p
                .engine
                .dispatch_v2("reconcile", json!({"handle":p.handle}))
                .is_err());
            assert!(query_state_needs_rebuild(&conn, "repo", "tree").unwrap());
            assert_eq!(p.query("AfterRecoveryCanary")["generation"], 0);
            assert_eq!(
                conn.query_row("SELECT count(*) FROM worktree_files", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
            conn.execute_batch("DROP TRIGGER reject_recovery_publish")
                .unwrap();
        }
        let rebuilt = p.reconcile();
        assert_eq!(rebuilt["committed"], true, "{rebuilt}");
        assert_eq!(rebuilt["uncertainty"], false, "{rebuilt}");
        assert!(
            rebuilt["generation"].as_i64().unwrap() > abandoned["generation"].as_i64().unwrap()
        );
        assert!(!query_state_needs_rebuild(&conn, "repo", "tree").unwrap());
        let manifest = read_head_manifest(&conn, "repo", "tree").unwrap().unwrap();
        assert_eq!(manifest.parent_generation, first["generation"]);
        let current = p.query("AfterRecoveryCanary");
        assert_eq!(current["sourceDigest"], rebuilt["sourceDigest"]);
        assert_eq!(current["generation"], rebuilt["generation"]);
        assert_eq!(current["uncertainty"], false);
        assert_eq!(current["results"][0]["path"], "file.ts");
        assert_eq!(current["results"][0]["fromOverlay"], false);
        assert_no_symbol(&p.query("BeforeRecoveryCanary"), "BeforeRecoveryCanary");
        assert_eq!(
            p.query("AddedAfterAncestor")["results"][0]["path"],
            "added.ts"
        );
        // Current chunks must be regenerated; old vectors cannot survive rebasing.
        assert_eq!(
            conn.query_row("SELECT count(*) FROM source_vectors", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        p.embed_current_files();
        let hybrid = p.call("query", json!({"query":"unrelated", "modelFingerprint":"recovery-model", "queryVector":[1.0,0.0]}));
        assert!(
            !hybrid["results"].as_array().unwrap().is_empty(),
            "{hybrid}"
        );
        assert_eq!(p.reconcile()["noOp"], true);
        if !restart {
            p.call("release", json!({"pinHandle":pin["pinHandle"]}));
        }
    }
}

#[test]
fn losing_every_generation_still_publishes_a_fresh_monotonic_identity() {
    let mut p = Project::new("no-valid-ancestor");
    p.write("file.ts", "export function OriginalRecoveryToken() {}\n");
    let first = p.reconcile();
    p.call("open_generation", json!({}));
    p.write("file.ts", "export function RebuiltRecoveryToken() {}\n");
    p.call("apply_mutations", json!({"changes":[{"path":"file.ts"}]}));
    let last = p.reconcile();
    assert_eq!(last["committed"], true, "{last}");
    assert_ne!(last["generation"], first["generation"], "{last}");
    p.corrupt_generation(first["generation"].as_i64().unwrap());
    p.corrupt_generation(last["generation"].as_i64().unwrap());
    let recovered = p.call("recover", json!({}));
    assert_eq!(
        recovered["recovery"]["restoredGeneration"], 0,
        "{recovered}"
    );
    assert_eq!(
        recovered["recovery"]["quarantinedGenerations"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let rebuilt = p.reconcile();
    assert_eq!(rebuilt["committed"], true, "{rebuilt}");
    assert!(rebuilt["generation"].as_i64().unwrap() > last["generation"].as_i64().unwrap());
    assert_eq!(
        p.query("RebuiltRecoveryToken")["results"][0]["path"],
        "file.ts"
    );
    assert_no_symbol(&p.query("OriginalRecoveryToken"), "OriginalRecoveryToken");
    assert_eq!(p.reconcile()["noOp"], true);
}
