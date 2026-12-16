use openbuff_intelligence_core::query::IntelligenceEngine;
use serde_json::{json, Value};
use std::{fs, path::PathBuf};

struct Workspace(PathBuf);

impl Workspace {
    fn new(name: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("openbuff-vectors-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("ws")).unwrap();
        Self(dir.canonicalize().unwrap())
    }

    fn open(&self) -> IntelligenceEngine {
        IntelligenceEngine::open(&self.0.join("state")).unwrap()
    }

    fn write(&self, path: &str, text: &str) {
        let file = self.0.join("ws").join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }

    fn handle(&self, engine: &mut IntelligenceEngine, repo: &str, tree: &str) -> String {
        engine
            .issue_scoped_handle(
                "test",
                self.0.join("ws").to_str().unwrap(),
                repo,
                tree,
                60_000,
            )
            .handle_id
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn call(engine: &mut IntelligenceEngine, handle: &str, method: &str, mut params: Value) -> Value {
    params["handle"] = json!(handle);
    engine.dispatch_v2(method, params).unwrap()
}

fn inputs(engine: &mut IntelligenceEngine, h: &str, model: &str) -> Vec<Value> {
    call(
        engine,
        h,
        "embedding_inputs",
        json!({"modelFingerprint":model,"limit":64}),
    )["inputs"]
        .as_array()
        .unwrap()
        .clone()
}

fn submit(engine: &mut IntelligenceEngine, h: &str, model: &str, rows: &[Value]) -> usize {
    let batch: Vec<_> = rows
        .iter()
        .cloned()
        .map(|mut input| {
            input.as_object_mut().unwrap().remove("text");
            input
        })
        .collect();
    call(
        engine,
        h,
        "submit_vectors",
        json!({"modelFingerprint":model,"inputs":batch}),
    )["accepted"]
        .as_u64()
        .unwrap() as usize
}

fn query(engine: &mut IntelligenceEngine, h: &str, mut params: Value) -> Value {
    params["query"] = json!("UnrelatedPhrase");
    params["modelFingerprint"] = json!("model-a");
    params["queryVector"] = json!([1, 0]);
    call(engine, h, "query", params)
}

#[test]
fn inventory_is_scoped_bounded_and_excludes_secrets_before_export() {
    let ws = Workspace::new("inventory");
    ws.write(
        "src/code.ts",
        "export function alpha() { return 'body-only' }\n\nexport function beta() {}\n",
    );
    ws.write("notes.md", "# Overview\nprivate prose\n");
    ws.write(".env.local", "API_KEY=never");
    ws.write("secrets.ts", "export const ignoreMe = 'x'");
    ws.write(".agents/sessions/history.md", "# Private history");
    ws.write("ignore.ts", "export const ignored = 123");
    ws.write(
        "unsafe.ts",
        "export function hidden() { return 'ghp_dont_export' }",
    );
    let mut e = ws.open();
    let h = ws.handle(&mut e, "r", "t");
    call(&mut e, &h, "reconcile", json!({}));
    let page = call(
        &mut e,
        &h,
        "embedding_inputs",
        json!({"modelFingerprint":"model-a","limit":1,"exclude":["ignore.ts"]}),
    );
    assert_eq!(page["inputs"].as_array().unwrap().len(), 1);
    assert_eq!(page["remaining"], 2);
    let all = call(
        &mut e,
        &h,
        "embedding_inputs",
        json!({"modelFingerprint":"model-a","limit":64,"exclude":["ignore.ts"]}),
    );
    let rows = all["inputs"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0], page["inputs"][0]);
    assert!(rows
        .iter()
        .any(|r| r["text"].as_str().unwrap().contains("Overview")));
    assert!(rows
        .iter()
        .any(|r| r["startLine"] == 3 && r["text"].as_str().unwrap().contains("beta")));
    assert!(!all.to_string().contains("body-only"));
    assert!(!all.to_string().contains("private prose"));
    assert!(e
        .dispatch_v2(
            "embedding_inputs",
            json!({"limit":1,"modelFingerprint":"a"})
        )
        .is_err());
    assert!(e
        .dispatch_v2(
            "embedding_inputs",
            json!({"handle":h,"modelFingerprint":"","limit":1})
        )
        .is_err());
}

#[test]
fn operation_receipts_survive_restart_and_stay_in_the_original_worktree() {
    let ws = Workspace::new("receipts");
    ws.write("a.ts", "export function invoice() {}");
    let mut e = ws.open();
    let h = ws.handle(&mut e, "r", "t");
    let foreign = ws.handle(&mut e, "r", "other");
    let mutation = call(
        &mut e,
        &h,
        "apply_mutations",
        json!({"operationId":"edit","changes":[{"path":"a.ts","kind":"modified"}]}),
    );
    let head = call(&mut e, &h, "reconcile", json!({"operationId":"publish"}));
    let mut rows = inputs(&mut e, &h, "model-a");
    rows[0]["vector"] = json!([1, 2]);
    let batch = json!({"operationId":"batch","modelFingerprint":"model-a","inputs":rows});
    let vectors = call(&mut e, &h, "submit_vectors", batch.clone());
    assert_eq!(vectors["accepted"], 1);
    for id in ["edit", "publish", "batch"] {
        let status = call(
            &mut e,
            &foreign,
            "operation_status",
            json!({"operationId":id}),
        );
        assert!(status["operation"].is_null() && status["result"].is_null());
    }
    drop(e);
    let mut e = ws.open();
    let h = ws.handle(&mut e, "r", "t");
    for (id, method, result) in [
        ("edit", "apply_mutations", mutation),
        ("publish", "reconcile", head),
        ("batch", "submit_vectors", vectors.clone()),
    ] {
        let status = call(&mut e, &h, "operation_status", json!({"operationId":id}));
        assert_eq!(status["operation"]["method"], method);
        assert_eq!(status["operation"]["state"], "completed");
        assert_eq!(status["result"], result);
    }
    assert_eq!(call(&mut e, &h, "submit_vectors", batch.clone()), vectors);
    let mut changed = batch;
    changed["handle"] = json!(h);
    changed["inputs"][0]["vector"] = json!([0, 1]);
    assert!(e.dispatch_v2("submit_vectors", changed).is_err());
}

#[test]
fn submissions_are_idempotent_and_only_current_files_resume_after_restart() {
    let ws = Workspace::new("submit");
    ws.write("a.ts", "export function first() {}");
    ws.write("b.ts", "export function second() {}");
    let mut e = ws.open();
    let h = ws.handle(&mut e, "r", "t");
    call(&mut e, &h, "reconcile", json!({}));
    let mut rows = inputs(&mut e, &h, "model-a");
    for row in &mut rows {
        row["vector"] = json!([3, 4]);
    }
    assert_eq!(submit(&mut e, &h, "model-a", &rows[..1]), 1);
    assert_eq!(submit(&mut e, &h, "model-a", &rows[..1]), 0);
    drop(e);
    ws.write("b.ts", "export function third() {}");
    let mut e = ws.open();
    let h = ws.handle(&mut e, "r", "t");
    assert_eq!(submit(&mut e, &h, "model-a", &rows[1..]), 0);
    assert!(inputs(&mut e, &h, "model-a").is_empty());
    call(&mut e, &h, "reconcile", json!({}));
    let pending = inputs(&mut e, &h, "model-a");
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0]["path"], "b.ts");
    assert_ne!(pending[0]["chunkId"], rows[1]["chunkId"]);
    let head = call(&mut e, &h, "open_generation", json!({}));
    assert_eq!(head["manifest"]["vectorCoverage"]["indexedChunks"], 1);
    assert_eq!(head["manifest"]["vectorCoverage"]["totalEligibleChunks"], 2);
}

#[test]
fn ingestion_guards_identity_dimension_and_resume_across_restart_and_model_rotation() {
    let ws = Workspace::new("durable");
    ws.write(
        "code.ts",
        "export function alpha() {}\nexport function beta() {}\n",
    );
    let mut e = ws.open();
    let h = ws.handle(&mut e, "r", "t");
    call(&mut e, &h, "reconcile", json!({}));
    let mut rows = inputs(&mut e, &h, "model-a");
    assert_eq!(rows.len(), 2);
    for row in &mut rows {
        row["vector"] = if row["startLine"] == 2 {
            json!([4, 0])
        } else {
            json!([0, 1])
        };
    }
    for (key, value) in [
        ("path", json!("../code.ts")),
        ("chunkId", json!("forged")),
        ("sourceDigest", json!("stale")),
        ("endLine", json!(999)),
        ("vector", json!([0, 0])),
        ("vector", json!([1e100, 0])),
    ] {
        let mut bad = rows[0].clone();
        bad[key] = value;
        assert_eq!(submit(&mut e, &h, "model-a", &[bad]), 0);
    }
    assert_eq!(submit(&mut e, &h, "other", &rows), 0);
    assert_eq!(submit(&mut e, &h, "model-a", &rows[..1]), 1);
    assert_eq!(inputs(&mut e, &h, "model-a").len(), 1);
    let mut wrong = rows[1].clone();
    wrong["vector"] = json!([1, 0, 0]);
    assert_eq!(submit(&mut e, &h, "model-a", &[wrong]), 0);
    assert_eq!(submit(&mut e, &h, "model-a", &rows[1..]), 1);
    let mut different = inputs(&mut e, &h, "other");
    assert_eq!(different.len(), 2);
    different[0]["vector"] = json!([1, 2, 3]);
    assert_eq!(submit(&mut e, &h, "other", &different[..1]), 1);
    drop(e);
    let mut e = ws.open();
    let h = ws.handle(&mut e, "r", "t");
    assert!(inputs(&mut e, &h, "model-a").is_empty());
    assert_eq!(inputs(&mut e, &h, "other").len(), 1);
    let result = query(&mut e, &h, json!({"mode":"explain"}));
    assert_eq!(result["activeChannels"], json!(["vector"]));
    assert_eq!(result["results"].as_array().unwrap().len(), 1);
    assert_eq!(result["results"][0]["matchedOn"], json!(["semantic"]));
    assert_eq!(result["results"][0]["range"]["startLine"], 2);
    assert_eq!(result["results"][0]["explain"]["rawScore"]["vector"], 1.0);
    assert_eq!(result["results"][0]["indexedHash"], rows[0]["sourceDigest"]);
    let alternate = call(
        &mut e,
        &h,
        "query",
        json!({
            "query":"UnrelatedPhrase", "modelFingerprint":"other", "queryVector":[1,2,3]
        }),
    );
    assert_eq!(alternate["results"][0]["range"]["startLine"], 1);
    let original = query(
        &mut e,
        &h,
        json!({"mode":"explain","exclude":[],"fileTypes":[],"pathPrefixes":[]}),
    );
    assert_eq!(original["results"], result["results"]);
    for (repo, tree) in [("r", "other"), ("other", "t")] {
        let other = ws.handle(&mut e, repo, tree);
        call(&mut e, &other, "reconcile", json!({}));
        assert_eq!(submit(&mut e, &other, "model-a", &rows), 0);
        assert_eq!(inputs(&mut e, &other, "model-a").len(), 2);
        assert_eq!(query(&mut e, &other, json!({}))["results"], json!([]));
    }
    let baseline = call(&mut e, &h, "query", json!({"query":"alpha"}));
    assert_eq!(baseline["omittedChannels"], json!(["vector:disabled"]));
    for invalid in [json!([0, 0]), json!([1, 2, 3]), json!([1e100, 0])] {
        let fallback = call(
            &mut e,
            &h,
            "query",
            json!({"query":"alpha","modelFingerprint":"model-a","queryVector":invalid}),
        );
        assert_eq!(fallback["results"], baseline["results"]);
        assert_eq!(fallback["activeChannels"], baseline["activeChannels"]);
        assert_eq!(fallback["omittedChannels"], json!(["vector:invalid"]));
        assert_eq!(fallback["fusionMode"], baseline["fusionMode"]);
    }
    for mode in ["commands", "references", "neighbors", "path"] {
        let exact = query(
            &mut e,
            &h,
            json!({"mode":mode,"from":"code.ts","to":"code.ts"}),
        );
        assert!(!exact["activeChannels"].to_string().contains("vector"));
    }
}

#[test]
fn drafts_tombstones_edits_and_late_batches_never_resurrect_base_vectors() {
    let ws = Workspace::new("freshness");
    ws.write("a.ts", "export function prior() {}");
    let mut e = ws.open();
    let h = ws.handle(&mut e, "r", "t");
    call(&mut e, &h, "reconcile", json!({}));
    let mut rows = inputs(&mut e, &h, "model-a");
    rows[0]["vector"] = json!([1, 0]);
    assert_eq!(submit(&mut e, &h, "model-a", &rows), 1);
    assert_eq!(query(&mut e, &h, json!({}))["results"][0]["path"], "a.ts");
    call(
        &mut e,
        &h,
        "apply_mutations",
        json!({"editorDrafts":[{"bufferId":"b","path":"a.ts","content":"export function secretDraft() {}"}]}),
    );
    let admitted = query(
        &mut e,
        &h,
        json!({"editorOverlay":{"clientId":"test","activeBufferIds":["b"]}}),
    );
    assert_eq!(admitted["results"], json!([]));
    assert_eq!(query(&mut e, &h, json!({}))["results"][0]["path"], "a.ts");
    assert!(!inputs(&mut e, &h, "other")[0]
        .to_string()
        .contains("secretDraft"));
    call(
        &mut e,
        &h,
        "apply_mutations",
        json!({"changes":[{"path":"a.ts","content":"export const edited = 0"}]}),
    );
    assert_eq!(submit(&mut e, &h, "model-a", &rows), 0);
    assert!(inputs(&mut e, &h, "other").is_empty());
    assert_eq!(query(&mut e, &h, json!({}))["results"], json!([]));
    ws.write("a.ts", "export function prior() { return 1 }");
    call(&mut e, &h, "reconcile", json!({"force":true}));
    assert_eq!(submit(&mut e, &h, "model-a", &rows), 0);
    assert_eq!(query(&mut e, &h, json!({}))["results"], json!([]));
    let mut changed = inputs(&mut e, &h, "model-a");
    assert_ne!(changed[0]["sourceDigest"], rows[0]["sourceDigest"]);
    changed[0]["vector"] = json!([1, 0]);
    assert_eq!(submit(&mut e, &h, "model-a", &changed), 1);
    assert_eq!(query(&mut e, &h, json!({}))["results"][0]["path"], "a.ts");
    call(
        &mut e,
        &h,
        "apply_mutations",
        json!({"changes":[{"path":"a.ts","kind":"deleted"}]}),
    );
    assert_eq!(query(&mut e, &h, json!({}))["results"], json!([]));
}

#[test]
fn published_deletes_invalidate_cached_and_shadow_model_segments_across_clients() {
    let ws = Workspace::new("rotation");
    ws.write("a.ts", "export function first() {}");
    ws.write("b.ts", "export function second() {}");
    let mut writer = ws.open();
    let h = ws.handle(&mut writer, "r", "t");
    call(&mut writer, &h, "reconcile", json!({}));
    let mut reader = ws.open();
    let r = ws.handle(&mut reader, "r", "t");
    for model in ["model-a", "model-b"] {
        let mut rows = inputs(&mut writer, &h, model);
        for row in &mut rows {
            row["vector"] = if (row["path"] == "a.ts") == (model == "model-a") {
                json!([1, 0])
            } else {
                json!([0, 1])
            };
        }
        assert_eq!(submit(&mut writer, &h, model, &rows), 2);
    }
    let q = |engine: &mut IntelligenceEngine, model: &str| {
        call(
            engine,
            &r,
            "query",
            json!({
                "query":"UnrelatedPhrase", "modelFingerprint":model, "queryVector":[1,0], "exclude":[]
            }),
        )
    };
    for (model, path) in [
        ("model-a", "a.ts"),
        ("model-b", "b.ts"),
        ("model-a", "a.ts"),
    ] {
        let result = q(&mut reader, model);
        assert_eq!(result["results"].as_array().unwrap().len(), 1);
        assert_eq!(result["results"][0]["path"], path);
    }
    assert_eq!(reader.full_graph_hydrations(), 1);
    fs::remove_file(ws.0.join("ws/a.ts")).unwrap();
    let deleted = call(&mut writer, &h, "reconcile", json!({"force":true}));
    let commands = call(&mut reader, &r, "query", json!({"mode":"commands"}));
    assert_eq!(commands["generation"], deleted["generation"]);
    assert_eq!(commands["totalIndexed"], 1);
    assert_eq!(reader.full_graph_hydrations(), 1);
    ws.write("a.ts", "export function first() {}");
    call(&mut writer, &h, "reconcile", json!({"force":true}));
    assert_eq!(
        q(&mut reader, "model-a")["omittedChannels"],
        json!(["vector:empty"])
    );
    assert_eq!(reader.full_graph_hydrations(), 2);
    for model in ["model-a", "model-b"] {
        let mut rows = inputs(&mut writer, &h, model);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["path"], "a.ts");
        rows[0]["vector"] = json!([1, 0]);
        assert_eq!(submit(&mut writer, &h, model, &rows), 1);
    }
    assert_eq!(q(&mut reader, "model-a")["results"][0]["path"], "a.ts");
    assert_eq!(reader.full_graph_hydrations(), 2);
    assert_eq!(writer.full_graph_hydrations(), 0);
    ws.write("a.ts", "export function third() {}");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        if q(&mut reader, "model-a")["results"] == json!([]) {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting for watch invalidation of a.ts"
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

#[test]
fn scoped_exact_search_keeps_the_best_chunk_per_file() {
    let ws = Workspace::new("scoped-chunks");
    for path in [
        "src/core/a.ts",
        "src/core/b.ts",
        "src/core/skip.ts",
        "src/core2/a.ts",
        "other/a.ts",
    ] {
        ws.write(
            path,
            "export function first() {}\nexport function second() {}\n",
        );
    }
    ws.write("src/core/module.rs", "pub fn extra() {}");
    let mut e = ws.open();
    let h = ws.handle(&mut e, "r", "t");
    call(&mut e, &h, "reconcile", json!({}));
    let mut batch = inputs(&mut e, &h, "model-a");
    assert_eq!(batch.len(), 11);
    for row in &mut batch {
        row["vector"] = match row["path"].as_str().unwrap() {
            "src/core/a.ts" if row["startLine"] == 2 => json!([3, 4]),
            "src/core/a.ts" => json!([1, 4]),
            "src/core/b.ts" => json!([1, 2]),
            _ => json!([1, 0]),
        };
    }
    assert_eq!(submit(&mut e, &h, "model-a", &batch), batch.len());
    let filters = json!({
        "mode":"explain", "rankDiagnostics":true, "pathPrefix":"./src/",
        "pathPrefixes":["src/core", "other"], "fileTypes":[".TS"],
        "exclude":["src/core/skip.ts"]
    });
    let scoped = query(&mut e, &h, filters.clone());
    assert_eq!(scoped["vectorMethod"], "exhaustive");
    for channel in ["vector", "exactVector", "hnswVector"] {
        assert_eq!(
            scoped["rankDiagnostics"][channel],
            json!(["src/core/a.ts", "src/core/b.ts"])
        );
    }
    let best = &scoped["results"][0];
    assert_eq!(best["path"], "src/core/a.ts");
    assert_eq!(best["range"]["startLine"], 2);
    let score = best["explain"]["rawScore"]["vector"].as_f64().unwrap();
    assert!((score - 0.6).abs() < 1e-6);
    let mut empty = filters.clone();
    empty["fileTypes"] = json!(["py"]);
    assert_eq!(query(&mut e, &h, empty)["results"], json!([]));
    assert_eq!(query(&mut e, &h, filters)["results"], scoped["results"]);
}

#[test]
fn filtered_retrieval_refills_past_hnsw_budget() {
    let ws = Workspace::new("filter");
    for n in 0..120 {
        ws.write(&format!("src/{n}.ts"), "export function normal() {}");
    }
    ws.write("wanted/file.rs", "pub fn needle() {}");
    let mut e = ws.open();
    let h = ws.handle(&mut e, "r", "t");
    call(&mut e, &h, "reconcile", json!({}));
    let mut processed = 0;
    loop {
        let page = call(
            &mut e,
            &h,
            "embedding_inputs",
            json!({"modelFingerprint":"model-a","limit":1000}),
        );
        let mut batch = page["inputs"].as_array().unwrap().clone();
        if batch.is_empty() {
            break;
        }
        assert!(batch.len() <= 64);
        for row in &mut batch {
            row["vector"] = if row["path"] == "wanted/file.rs" {
                json!([1, 2])
            } else {
                json!([1, 0])
            };
        }
        assert_eq!(submit(&mut e, &h, "model-a", &batch), batch.len());
        processed += batch.len();
        assert_eq!(page["remaining"], 121 - processed);
    }
    assert_eq!(processed, 121);
    let all = query(&mut e, &h, json!({}));
    assert_eq!(all["activeChannels"], json!(["vector"]));
    assert!(all.get("rankDiagnostics").is_none());
    assert_eq!(all["vectorMethod"], "hnsw");
    let measured = query(
        &mut e,
        &h,
        json!({"mode":"explain","rankDiagnostics":true,"limit":10}),
    );
    let diagnostic = &measured["rankDiagnostics"];
    assert_eq!(diagnostic["vectorMethod"], "hnsw");
    assert_eq!(diagnostic["vector"].as_array().unwrap().len(), 10);
    assert_eq!(diagnostic["exactVector"].as_array().unwrap().len(), 10);
    assert_eq!(diagnostic["vector"], diagnostic["exactVector"]);
    assert_eq!(diagnostic["hnswVector"], diagnostic["exactVector"]);
    let excluded_cache = query(
        &mut e,
        &h,
        json!({"mode":"explain", "rankDiagnostics":true, "exclude":[".codebuff-index/"],"limit":10}),
    );
    assert_eq!(excluded_cache["rankDiagnostics"], *diagnostic);
    assert_eq!(diagnostic["graph"], json!([]));
    assert_eq!(diagnostic["lexical"], json!([]));
    assert!(diagnostic["reranked"].is_null());
    for mut filter in [
        json!({"pathPrefix":"wanted"}),
        json!({"pathPrefixes":["wanted"]}),
        json!({"fileTypes":["rs"]}),
        json!({"exclude":["src/**"]}),
    ] {
        filter["mode"] = json!("explain");
        filter["rankDiagnostics"] = json!(true);
        let result = query(&mut e, &h, filter);
        let diag = &result["rankDiagnostics"];
        assert_eq!(result["vectorMethod"], "exhaustive");
        assert_eq!(diag["vectorMethod"], result["vectorMethod"]);
        // The sole eligible hit ranks below all 120 excluded files. The
        // diagnostic must filter the graph traversal before taking its top ten.
        for channel in ["vector", "hnswVector", "exactVector", "fused"] {
            assert_eq!(diag[channel], json!(["wanted/file.rs"]));
        }
        assert_eq!(result["results"].as_array().unwrap().len(), 1);
        assert_eq!(result["results"][0]["path"], "wanted/file.rs");
    }
}
