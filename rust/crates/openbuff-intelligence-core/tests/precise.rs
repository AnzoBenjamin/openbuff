use openbuff_intelligence_core::query::IntelligenceEngine;
use serde_json::{json, Value};
use std::{fs, path::Path};

fn attach(dir: &Path) -> (IntelligenceEngine, String) {
    let mut engine = IntelligenceEngine::open(&dir.join("state")).unwrap();
    let handle = engine
        .issue_scoped_handle(
            "test",
            dir.join("src").to_str().unwrap(),
            "repo",
            "tree",
            60000,
        )
        .handle_id;
    (engine, handle)
}

fn refs(engine: &mut IntelligenceEngine, handle: &str) -> Value {
    engine
        .dispatch_v2(
            "query",
            json!({"mode":"references", "target":"target.ts", "handle":handle}),
        )
        .unwrap()["results"]
        .clone()
}

#[test]
fn precise_submission_is_scoped_replayable_and_invalidated_on_edit() {
    let dir = std::env::temp_dir().join(format!(
        "openbuff-precise-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(dir.join("src")).unwrap();
    let dir = dir.canonicalize().unwrap();
    fs::write(dir.join("src/caller.ts"), "run();").unwrap();
    fs::write(dir.join("src/target.ts"), "export function run() {}").unwrap();
    let (mut engine, h) = attach(&dir);
    let head = engine
        .dispatch_v2("reconcile", json!({"handle":h}))
        .unwrap();
    let mut request = json!({"handle":h, "operationId":"precise-one", "generation":head["generation"], "sourceDigest":head["sourceDigest"], "producer":"scip-typescript", "edges":[{"from":"caller.ts","to":"target.ts"}]});
    let mut invalid = request.clone();
    invalid["edges"][0]["to"] = json!("missing.ts");
    assert!(engine.dispatch_v2("submit_precise", invalid).is_err());
    assert_eq!(refs(&mut engine, &h), json!([]));
    let receipt = engine
        .dispatch_v2("submit_precise", request.clone())
        .unwrap();
    assert_eq!(receipt["accepted"], 1);
    assert_ne!(receipt["retrievalDigest"], head["retrievalDigest"]);
    assert_eq!(refs(&mut engine, &h)[0]["path"], "caller.ts");
    assert_eq!(
        engine
            .dispatch_v2("submit_precise", request.clone())
            .unwrap(),
        receipt
    );
    assert_eq!(engine.full_graph_hydrations(), 0);
    request["operationId"] = json!("different-id");
    assert!(engine
        .dispatch_v2("submit_precise", request.clone())
        .is_err());
    drop(engine);
    let (mut engine, h) = attach(&dir);
    let status = engine
        .dispatch_v2(
            "operation_status",
            json!({"handle":h,"operationId":"precise-one"}),
        )
        .unwrap();
    assert_eq!(status["operation"]["method"], "submit_precise");
    assert_eq!(status["operation"]["generation"], receipt["generation"]);
    assert_eq!(status["result"], receipt);
    assert_eq!(engine.full_graph_hydrations(), 0);
    engine
        .dispatch_v2("reconcile", json!({"handle":h}))
        .unwrap();
    assert_eq!(refs(&mut engine, &h)[0]["path"], "caller.ts");
    fs::write(dir.join("src/target.ts"), "export const other = 2").unwrap();
    engine
        .dispatch_v2(
            "apply_mutations",
            json!({"handle":h,"changes":[{"kind":"modified","path":"target.ts"}]}),
        )
        .unwrap();
    assert_eq!(refs(&mut engine, &h), json!([]));
    engine
        .dispatch_v2("reconcile", json!({"handle":h}))
        .unwrap();
    assert_eq!(refs(&mut engine, &h), json!([]));
    assert_eq!(engine.full_graph_hydrations(), 1);
    request["handle"] = json!(h);
    assert!(engine.dispatch_v2("submit_precise", request).is_err());
    drop(engine);
    fs::remove_dir_all(dir).unwrap();
}
