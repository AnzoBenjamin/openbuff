use openbuff_intelligence_core::{query::IntelligenceEngine, symbols::content_sha256};
use serde_json::{json, Value};
use std::{fs, path::PathBuf};

struct Project {
    root: PathBuf,
    state: PathBuf,
    engine: IntelligenceEngine,
    handle: String,
}

impl Project {
    fn new(name: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("openbuff-query-{name}-{}", std::process::id()));
        let root = dir.join("source");
        let state = dir.join("state");
        fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let mut engine = IntelligenceEngine::open(&state).unwrap();
        let handle = engine
            .issue_scoped_handle("client", root.to_str().unwrap(), "repo", "tree", 60_000)
            .handle_id;
        Self {
            root,
            state,
            engine,
            handle,
        }
    }

    fn write(&self, path: &str, text: &str) {
        let file = self.root.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }

    fn call(&mut self, method: &str, mut params: Value) -> Value {
        params["handle"] = json!(self.handle);
        self.engine.dispatch_v2(method, params).unwrap()
    }

    fn query(&mut self, params: Value) -> Value {
        self.call("query", params)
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

    fn reconcile(&mut self) -> Value {
        self.call("reconcile", json!({}))
    }

    fn wait_until<T>(&mut self, label: &str, mut f: impl FnMut(&mut Self) -> Option<T>) -> T {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            if let Some(value) = f(self) {
                return value;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "timed out waiting for watch delivery: {label}"
            );
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    fn reconcile_after_watch(&mut self, label: &str) -> Value {
        self.wait_until(label, |p| {
            let res = p.reconcile();
            (res["noOp"] != true).then_some(res)
        })
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(self.state.parent().unwrap());
    }
}

fn paths(response: &Value) -> Vec<&str> {
    response["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["path"].as_str().unwrap())
        .collect()
}

#[test]
fn explain_prefers_the_requested_definition_and_reports_its_source_range() {
    let mut p = Project::new("definition");
    p.write(
        "src/util.ts",
        "// internal helper\n\nexport function refreshInventory() {\n  return 42\n}\n",
    );
    p.write("src/refresh-inventory.ts", "import { refreshInventory } from './util'\nexport function refreshInventoryCache() { return refreshInventory() }\n");
    p.write(
        "src/refreshInventoryConfig.ts",
        "export const refreshInventoryConfig = 1\n",
    );
    p.reconcile();
    for query in ["refreshInventory", "where is refreshInventory defined?"] {
        let response = p.query(json!({"mode":"explain", "query":query}));
        let hit = &response["results"][0];
        assert_eq!(hit["path"], "src/util.ts", "{response}");
        assert_eq!(hit["range"]["startLine"], 3);
        assert_eq!(hit["explain"]["range"], hit["range"]);
        assert!(hit["matchedOn"]
            .as_array()
            .unwrap()
            .contains(&json!("symbol")));
    }
    let filtered = p.query(json!({"query":"refreshInventory", "exclude":["src/util.ts"]}));
    assert!(!paths(&filtered).contains(&"src/util.ts"));
}

#[cfg(target_os = "linux")]
#[test]
fn moved_in_ignore_rules_apply_before_overlay_and_publication() {
    let mut p = Project::new("move-policy");
    p.write(".gitignore", ".openbuffignore\n");
    p.reconcile();
    let incoming = p.state.join("incoming");
    fs::create_dir_all(incoming.join("deep")).unwrap();
    fs::write(incoming.join("deep/.openbuffignore"), "hidden.ts\n").unwrap();
    for file in ["public.ts", "hidden.ts"] {
        fs::write(
            incoming.join("deep").join(file),
            "export function MovedWidget() {}\n",
        )
        .unwrap();
    }
    fs::rename(incoming, p.root.join("new")).unwrap();
    let lookup = json!({"paths":["new/deep/hidden.ts", "new/deep/public.ts"]});
    assert_eq!(
        paths(&p.call("lookup_files", lookup.clone())),
        ["new/deep/public.ts"]
    );
    p.reconcile();
    assert_eq!(
        paths(&p.query(json!({"query":"MovedWidget"}))),
        ["new/deep/public.ts"]
    );
    p.write("new/deep/.openbuffignore", "public.ts\n");
    p.reconcile();
    assert_eq!(
        paths(&p.call("lookup_files", lookup)),
        ["new/deep/hidden.ts"]
    );
}

#[test]
fn nested_ignore_files_filter_live_queries_and_reconcile_unignored_files() {
    let mut p = Project::new("nested-ignore");
    let lookup = json!({"paths":["src/child/a.ts", "src/child/b.ts", "src/child/c.ts", "src/child/d.ts", "src/child/e.ts"]});
    for name in ["a", "b", "c", "d", "e"] {
        p.write(
            &format!("src/child/{name}.ts"),
            "export function NestedWidget() {}\n",
        );
    }
    p.write("src/child/.gitignore", "[ab].ts\n!b.ts\n");
    p.write("src/child/.openbuffignore", "/c.ts\n");
    p.write("src/child/.codebuffignore", "d.ts\n");
    p.reconcile();
    assert_eq!(
        paths(&p.call("lookup_files", lookup.clone())),
        vec!["src/child/b.ts", "src/child/e.ts"]
    );
    p.write("src/child/.gitignore", "[ab].ts\n!a.ts\n");
    p.wait_until("update .gitignore", |p| {
        (!paths(&p.query(json!({"query":"NestedWidget"}))).contains(&"src/child/b.ts"))
            .then_some(())
    });
    p.reconcile();
    assert_eq!(
        paths(&p.call("lookup_files", lookup.clone())),
        vec!["src/child/a.ts", "src/child/e.ts"]
    );
    fs::remove_file(p.root.join("src/child/.openbuffignore")).unwrap();
    p.reconcile_after_watch("remove .openbuffignore");
    assert_eq!(
        paths(&p.call("lookup_files", lookup.clone())),
        vec!["src/child/a.ts", "src/child/c.ts", "src/child/e.ts"]
    );
    p.write("src/child/.openbuffignore", "*.ts\n!e.ts\n");
    p.wait_until("rewrite .openbuffignore", |p| {
        (paths(&p.call("lookup_files", lookup.clone())) == vec!["src/child/e.ts"]).then_some(())
    });
    p.reconcile();
    assert_eq!(
        paths(&p.call("lookup_files", lookup)),
        vec!["src/child/e.ts"]
    );
    assert_eq!(p.reconcile()["noOp"], true);
}

#[test]
fn budget_is_fair_reproducible_and_refills_after_deletion() {
    let mut p = Project::new("file-budget");
    for name in ["a/1.ts", "a/2.ts", "a/3.ts", "b/1.ts", "ignored/1.ts"] {
        p.write(name, "export const BudgetItem = 1;");
    }
    let config = json!({"maxFiles":2,"exclude":["ignored"]});
    let head = p.call("reconcile", config.clone());
    let coverage = json!({"maxFiles":2,"skippedFiles":2,"truncated":true,"skippedPrefixes":["a"]});
    assert_eq!(head["coverage"], coverage);
    let lookup = json!({"paths":["a/1.ts","a/2.ts","a/3.ts","b/1.ts","ignored/1.ts"]});
    assert_eq!(
        paths(&p.call("lookup_files", lookup.clone())),
        vec!["a/1.ts", "b/1.ts"]
    );
    let status = p.call("get_status", json!({}));
    assert_eq!(status["coverage"], coverage);
    assert_eq!(status["totalIndexed"], 2);
    let idle = p.call("reconcile", config.clone());
    assert_eq!(idle["noOp"], true);
    assert_eq!(idle["filesHashed"], 0);
    fs::remove_file(p.root.join("a/1.ts")).unwrap();
    p.call(
        "apply_mutations",
        json!({"changes":[{"path":"a/1.ts","kind":"deleted"}]}),
    );
    let next = p.call("reconcile", config.clone());
    assert_eq!(next["coverage"]["skippedFiles"], 1);
    assert_eq!(
        paths(&p.call("lookup_files", lookup.clone())),
        vec!["a/2.ts", "b/1.ts"]
    );
    let full = p.call("reconcile", json!({"maxFiles":10,"exclude":["ignored"]}));
    assert_eq!(full["coverage"]["truncated"], false);
    assert_eq!(
        paths(&p.call("lookup_files", lookup)),
        vec!["a/2.ts", "a/3.ts", "b/1.ts"]
    );
}

#[test]
fn unchanged_importers_follow_additions_shadowing_and_deletions() {
    let mut p = Project::new("resolve");
    p.write(
        "a.ts",
        "import { invoice } from './b'\nexport function charge() {return invoice()}",
    );
    p.write("consumer.ts", "import { charge } from './a'");
    p.write("other.ts", "export function ManganeseWidget() {return 1}");
    p.reconcile();
    let refs = json!({"mode":"references", "from":"b.ts"});
    assert!(paths(&p.query(refs.clone())).is_empty());
    p.write("b.ts", "export function invoice() {return 2}");
    let added = p.reconcile_after_watch("add b.ts");
    assert_eq!(added["filesHashed"], 1);
    assert_eq!(added["filesParsed"], 1);
    assert_eq!(
        added["invalidatedClosure"],
        json!(["a.ts", "b.ts", "consumer.ts"])
    );
    assert_eq!(paths(&p.query(refs.clone())), ["a.ts"]);
    assert_eq!(
        paths(&p.query(json!({"mode":"references", "from":"b.ts", "query":"ManganeseWidget"}))),
        ["a.ts"]
    );
    assert!(
        paths(&p.query(json!({"mode":"references", "from":"other.ts", "query":"charge"})))
            .is_empty()
    );
    assert_eq!(
        paths(&p.query(json!({"mode":"references", "query":"invoice"}))),
        ["a.ts"]
    );
    p.write("b.js", "export function invoice() {}");
    p.reconcile_after_watch("add b.js");
    let js_refs = json!({"mode":"references", "from":"b.js"});
    assert!(paths(&p.query(js_refs.clone())).is_empty());
    fs::remove_file(p.root.join("b.ts")).unwrap();
    assert_eq!(
        p.reconcile_after_watch("remove b.ts")["invalidatedClosure"],
        json!(["a.ts", "b.ts", "consumer.ts"])
    );
    assert_eq!(paths(&p.query(js_refs.clone())), ["a.ts"]);
    p.write("b.ts", "export const invoice = 0;");
    assert_eq!(p.reconcile_after_watch("re-add b.ts")["filesHashed"], 1);
    assert!(paths(&p.query(js_refs.clone())).is_empty());
    assert_eq!(paths(&p.query(refs.clone())), ["a.ts"]);
    p.call("reconcile", json!({"force":true}));
    assert_eq!(paths(&p.query(refs)), ["a.ts"]);
    fs::remove_file(p.root.join("b.ts")).unwrap();
    fs::remove_file(p.root.join("b.js")).unwrap();
    p.wait_until("remove b.ts and b.js", |p| {
        p.reconcile();
        (p.query(json!({"mode":"neighbors","from":"a.ts"}))["outgoing"] == json!([])).then_some(())
    });
    assert!(paths(&p.query(js_refs)).is_empty());
}

#[test]
fn explicit_file_path_survives_a_crowded_pool_and_tracks_live_bytes() {
    let mut p = Project::new("explicit-path");
    let target = "src/z/index.ts";
    let initial = "export const original = 1\n";
    for i in 0..160 {
        p.write(&format!("src/a{i}/index.ts"), "export const index = 0\n");
    }
    p.write(target, initial);
    p.reconcile();
    for query in [
        target,
        "./src/z/index.ts",
        "inspect `src/z/index.ts` exports",
    ] {
        for mode in ["search", "explain"] {
            let reply = p.query(json!({"mode":mode, "query":query, "limit":1}));
            assert_eq!(paths(&reply), [target], "{mode} {query}");
            let hit = &reply["results"][0];
            assert_eq!(hit["indexedHash"], content_sha256(initial.as_bytes()));
            assert!(hit["matchedOn"]
                .as_array()
                .unwrap()
                .contains(&json!("path")));
            assert_eq!(hit["fromOverlay"], false);
        }
    }
    let weights: Value = serde_json::from_str(include_str!(
        "../../../../evals/repository-intelligence/ranker-weights.json"
    ))
    .unwrap();
    let ranked = p.query(json!({
        "query":"inspect `src/z/index.ts` exports", "mode":"explain", "limit":1,
        "linearRanker":weights["ranker"]
    }));
    assert_eq!(paths(&ranked), [target]);
    assert!(ranked["results"][0]["explain"]["linearScore"].is_number());
    assert_eq!(
        ranked["results"][0]["indexedHash"],
        content_sha256(initial.as_bytes())
    );
    let edited = "export function newVersion() {}\n";
    p.call(
        "apply_mutations",
        json!({"changes":[{"path":target,"content":edited}]}),
    );
    let reply = p.query(json!({"query":"inspect `src/z/index.ts` exports", "limit":10}));
    let hit = &reply["results"][0];
    assert_eq!(hit["path"], target);
    assert_eq!(hit["fromOverlay"], true);
    assert_eq!(hit["indexedHash"], content_sha256(edited.as_bytes()));
    assert_eq!(paths(&reply).iter().filter(|&&s| s == target).count(), 1);
    for filter in [
        json!({"query":target, "exclude":[target]}),
        json!({"query":target, "fileTypes":["py"]}),
        json!({"query":target, "pathPrefixes":["src/a0"]}),
    ] {
        assert!(!paths(&p.query(filter)).contains(&target));
    }
    fs::remove_file(p.root.join(target)).unwrap();
    p.call(
        "apply_mutations",
        json!({"changes":[{"path":target, "kind":"deleted"}]}),
    );
    assert!(!paths(&p.query(json!({"query":target}))).contains(&target));
    p.reconcile();
    assert!(!paths(&p.query(json!({"query":target}))).contains(&target));
}

#[test]
fn explicit_paths_keep_quotes_and_drafts_scoped_to_the_admitted_view() {
    let mut p = Project::new("quoted-path");
    let target = "src/team's guide.ts";
    p.write(target, "export const published = 1\n");
    p.write("src/guide.ts", "export const guide = 1\n");
    p.reconcile();
    for query in [
        "what's in `src/team's guide.ts`?",
        "open \"./src/team's guide.ts\"",
        "what's in src/guide.ts?",
    ] {
        let reply = p.query(json!({"query":query, "limit":1}));
        let hit = &reply["results"][0];
        let expected = if query.contains("team") {
            target
        } else {
            "src/guide.ts"
        };
        assert_eq!(hit["path"], expected, "{query}");
        assert!(
            hit["matchedOn"]
                .as_array()
                .unwrap()
                .contains(&json!("path")),
            "{query}"
        );
    }
    let draft = "export const draft = 2\n";
    p.call(
        "apply_mutations",
        json!({"editorDrafts":[{
            "path":target, "bufferId":"notes", "content":draft
        }]}),
    );
    let query = "read `src/team's guide.ts`";
    let scoped = p.query(json!({"query":query, "limit":1, "editorOverlay":{
        "clientId":"client", "activeBufferIds":["notes"]
    }}));
    assert_eq!(paths(&scoped), [target]);
    assert_eq!(
        scoped["results"][0]["indexedHash"],
        content_sha256(draft.as_bytes())
    );
    let base = p.query(json!({"query":query, "limit":1}));
    assert_eq!(paths(&base), [target]);
    assert_eq!(base["results"][0]["fromOverlay"], false);
}

#[test]
fn published_path_survives_a_full_overlay_channel() {
    let mut p = Project::new("overlay-path");
    let target = "src/index.ts";
    p.write(target, "export const current = 1\n");
    p.reconcile();
    let changes: Vec<_> = (0..110)
        .map(|i| {
            json!({
                "path":format!("other/{i}/src/index.ts"), "content":"export const index = 2\n"
            })
        })
        .collect();
    p.call("apply_mutations", json!({"changes":changes}));
    let reply = p.query(json!({"query":target, "limit":100}));
    assert_eq!(paths(&reply).len(), 100);
    assert_eq!(paths(&reply)[0], target);
    assert_eq!(reply["results"][0]["fromOverlay"], false);
    let filtered = p.query(json!({"query":target, "exclude":[target], "limit":100}));
    assert!(!paths(&filtered).contains(&target));
    assert_eq!(paths(&filtered).len(), 100);
}

#[test]
fn eligibility_precedes_fts_and_symbol_limits() {
    let mut p = Project::new("refill");
    for i in 0..160 {
        p.write(
            &format!("alpha/alpha{i}.js"),
            "// tangerinemango\nexport function SharedWidget() {}",
        );
    }
    p.write(
        "omega/scoped.ts",
        "// tangerinemango\nexport function SharedWidget() {}",
    );
    p.reconcile();
    for mut options in [
        json!({"pathPrefixes":["omega"]}),
        json!({"fileTypes":[".TS"]}),
        json!({"exclude":["alpha"]}),
        json!({"exclude":["alpha/**"]}),
    ] {
        options["query"] = json!("tangerinemango");
        assert_eq!(paths(&p.query(options.clone())), ["omega/scoped.ts"]);
        options["query"] = json!("SharedWidget");
        options["mode"] = json!("explain");
        let hit = p.query(options);
        assert_eq!(paths(&hit), ["omega/scoped.ts"]);
        assert!(hit["results"][0]["matchedOn"]
            .as_array()
            .unwrap()
            .contains(&json!("symbol")));
    }
}

#[test]
fn explain_verifies_trained_weights_and_falls_back_on_invalid_checksum() {
    let mut p = Project::new("ranker");
    p.write("other.ts", "export function ManganeseWidget() {return 1}");
    p.reconcile();
    let artifact: Value = serde_json::from_str(include_str!(
        "../../../../evals/repository-intelligence/ranker-weights.json"
    ))
    .unwrap();
    let mut weights = artifact["ranker"].clone();
    let mut explain = |model: &Value| {
        p.query(json!({
            "mode":"explain", "query":"ManganeseWidget", "linearRanker":model
        }))
    };
    let ranked = explain(&weights);
    assert_eq!(
        ranked["fusionMode"],
        format!("rrf+linear:{}", weights["version"].as_str().unwrap())
    );
    assert!(ranked["results"][0]["explain"]["linearScore"].is_number());
    assert_eq!(ranked["omittedChannels"], json!(["vector:disabled"]));
    weights["checksumSha256"] = json!("bad-checksum");
    let fallback = explain(&weights);
    assert_eq!(fallback["fusionMode"], "rrf-available-channels");
    assert!(fallback["results"][0]["explain"]["linearScore"].is_null());
}

#[test]
fn pending_overlays_replace_occurrences_and_metadata_in_every_mode() {
    let mut p = Project::new("overlay");
    p.write(
        "other.ts",
        "import './a'\nexport function ManganeseWidget() {return 1}",
    );
    p.write("a.ts", "export const first = 0");
    p.write("b.ts", "export const second = 0");
    p.write("package.json", r#"{"scripts":{"oldcmd":"oldcmd"}}"#);
    p.reconcile();
    let fresh = "import './b'\nexport function PlumVolt() {return 34}\n";
    let pending = p.call(
        "apply_mutations",
        json!({"changes":[
            {"path":"other.ts","content":fresh},
            {"path":"package.json","content":r#"{"scripts":{"newcmd":"newcmd"}}"#}
        ]}),
    );
    let q = p.query(json!({"query":"PlumVolt"}));
    assert_eq!(q["results"][0]["path"], "other.ts");
    assert_eq!(q["results"][0]["fromOverlay"], true);
    assert_eq!(q["results"][0]["symbols"], json!(["PlumVolt"]));
    assert_eq!(
        q["results"][0]["indexedHash"],
        content_sha256(fresh.as_bytes())
    );
    assert_eq!(q["overlayRevision"], pending["overlayRevision"]);
    assert!(paths(&p.query(json!({"query":"ManganeseWidget"}))).is_empty());
    assert_eq!(
        p.query(json!({"mode":"neighbors", "from":"other.ts"}))["outgoing"],
        json!(["b.ts"])
    );
    assert_eq!(
        p.query(json!({"mode":"path", "from":"other.ts","to":"a.ts"}))["path"],
        Value::Null
    );
    let refs = p.query(json!({"mode":"references", "from":"b.ts"}));
    assert_eq!(paths(&refs), ["other.ts"]);
    assert_eq!(refs["results"][0]["symbols"], json!(["PlumVolt"]));
    assert_eq!(
        p.query(json!({"mode":"commands"}))["commands"][0]["name"],
        "newcmd"
    );
    let scope = json!({"clientId":"client","activeBufferIds":["buffer"]});
    p.call("apply_mutations", json!({"editorDrafts":[{"bufferId":"buffer","path":"other.ts","content":"export class AppleCore {}"}]}));
    let draft = p.query(json!({"query":"AppleCore","editorOverlay":scope}));
    assert_eq!(draft["results"][0]["symbols"], json!(["AppleCore"]));
    assert!(paths(&p.query(json!({"query":"PlumVolt","editorOverlay":scope}))).is_empty());
    assert!(paths(&p.query(json!({"query":"AppleCore"}))).is_empty());
    assert_eq!(
        p.query(json!({"query":"PlumVolt"}))["results"][0]["symbols"],
        json!(["PlumVolt"])
    );
}

#[test]
fn draft_revision_tracks_only_the_admitted_view() {
    let mut p = Project::new("draft-identity");
    p.write("a.ts", "export class Published {}");
    p.reconcile();
    let base = p.query(json!({"query":"Published"}));
    let scope = json!({"clientId":"client","activeBufferIds":["a"]});
    let mut previous = base["overlayRevision"].clone();
    for revision in [1, 2] {
        let name = format!("Draft{revision}");
        p.call(
            "apply_mutations",
            json!({"editorDrafts":[{
                "bufferId":"a", "path":"a.ts", "revision":revision,
                "content":format!("export class {name} {{}}")
            }]}),
        );
        let draft = p.query(json!({"query":name,"editorOverlay":scope}));
        let lookup = p.call(
            "lookup_files",
            json!({"paths":["a.ts"],"editorOverlay":scope}),
        );
        assert_eq!(lookup["results"][0]["symbols"], json!([name]));
        assert_eq!(lookup["overlayRevision"], draft["overlayRevision"]);
        assert_ne!(draft["overlayRevision"], previous);
        assert_eq!(draft["uncertainty"], true);
        assert_eq!(draft["cursor"], base["cursor"]);
        previous = draft["overlayRevision"].clone();
        assert_eq!(p.query(json!({"query":"Published"})), base);
    }
    p.call(
        "apply_mutations",
        json!({"editorDrafts":[{"bufferId":"a", "discard":true}]}),
    );
    assert_eq!(
        p.query(json!({"query":"Published","editorOverlay":scope})),
        base
    );
}

#[test]
fn raw_queries_report_pending_watch_events_even_on_empty_results() {
    let mut p = Project::new("events");
    p.write("other.ts", "export const oldtoken = 1");
    assert_eq!(p.query(json!({"query":"missing"}))["uncertainty"], true);
    let generation = p.reconcile();
    let manifest = p.call("open_generation", json!({}))["manifest"].clone();
    let clean = p.query(json!({"query":"missing"}));
    assert_eq!(clean["uncertainty"], false);
    assert_ne!(clean["sourceDigest"], clean["retrievalDigest"]);
    assert_eq!(clean["retrievalDigest"], manifest["retrievalDigest"]);
    p.write("other.ts", "export const newtoken = 1");
    p.wait_until("modify other.ts", |p| {
        (p.query(json!({"mode":"search","query":"missing"}))["uncertainty"] == true).then_some(())
    });
    for mode in [
        "search",
        "explain",
        "neighbors",
        "path",
        "references",
        "commands",
    ] {
        let resp =
            p.query(json!({"mode":mode,"query":"missing","from":"other.ts","to":"missing.ts"}));
        assert_eq!(resp["generation"], generation["generation"]);
        assert_eq!(resp["cursor"], generation["cursor"]);
        assert!(resp["overlayRevision"].as_u64().unwrap() > resp["cursor"].as_u64().unwrap());
        assert_eq!(resp["sourceDigest"], manifest["sourceDigest"]);
        assert_eq!(resp["retrievalDigest"], manifest["retrievalDigest"]);
        assert_eq!(resp["uncertainty"], true, "{mode}");
        assert!(resp["unresolvedGaps"].is_array());
    }
    assert!(paths(&p.query(json!({"query":"oldtoken"}))).is_empty());
    assert_eq!(paths(&p.query(json!({"query":"newtoken"}))), ["other.ts"]);
    assert_eq!(p.reconcile()["filesHashed"], 1);
    let after = p.query(json!({"query":"newtoken"}));
    assert_eq!(after["uncertainty"], false);
    assert_eq!(after["cursor"], after["overlayRevision"]);
    assert_ne!(after["sourceDigest"], clean["sourceDigest"]);
    assert_ne!(after["retrievalDigest"], clean["retrievalDigest"]);
}

#[test]
fn cold_metadata_preserves_order_limits_hash_and_escaped_names() {
    let mut p = Project::new("cold-metadata");
    let names = [
        "Marmalade",
        "Café \"menu\"",
        "A\\B",
        "First",
        "First",
        "Two",
        "Three",
        "Four",
        "Five",
        "Six",
        "Seven",
        "Eight",
    ];
    let text = names
        .iter()
        .map(|name| format!("## {name}\n"))
        .collect::<String>();
    p.write("guide.md", &text);
    p.reconcile();
    p.reopen();

    let lookup = p.call("lookup_files", json!({"paths":["guide.md"]}));
    let file = &lookup["results"][0];
    assert_eq!(file["symbols"], json!(names[..10]));
    assert_eq!(file["indexedHash"], content_sha256(text.as_bytes()));
    assert!(file.get("headings").is_none());
    let response = p.query(json!({"query":"Marmalade"}));
    let hit = &response["results"][0];
    assert_eq!(hit["path"], "guide.md");
    assert_eq!(hit["symbols"], file["symbols"]);
    assert_eq!(hit["indexedHash"], file["indexedHash"]);
    assert_eq!(hit["headings"], json!(names[..5]));
}

#[test]
fn cold_commands_respect_source_paths_filters_and_pending_replacements() {
    let mut p = Project::new("cold-commands");
    let package = r#"{"scripts":{"check":"bun test"}}"#;
    let workflow = "steps:\n  - run: bun run lint\n";
    for path in ["web/package.json", "web/data.json", "other/package.json"] {
        p.write(path, package);
    }
    for path in ["web/.github/workflows/build.yml", "web/build.yaml"] {
        p.write(path, workflow);
    }
    p.reconcile();
    p.reopen();
    let request = json!({"mode":"commands","query":"BUN", "pathPrefixes":["web"]});
    let output = p.query(request.clone());
    assert_eq!(output["commands"].as_array().unwrap().len(), 2);
    assert_eq!(
        output["commands"][0]["path"],
        "web/.github/workflows/build.yml"
    );
    assert_eq!(output["commands"][0]["line"], 2);
    assert_eq!(output["commands"][1]["path"], "web/package.json");
    assert_eq!(output["commands"][1]["name"], "check");
    p.call(
        "apply_mutations",
        json!({"changes":[
            {"path":"web/package.json", "content":"{}"},
            {"path":"web/.github/workflows/build.yml", "kind":"deleted"}
        ]}),
    );
    assert_eq!(p.query(request)["commands"], json!([]));
}

#[test]
fn cold_lookup_replays_only_verified_disk_bytes_and_masks_missing_inline_edits() {
    let mut p = Project::new("replay");
    p.write("saved.ts", "export class OldSaved {}");
    p.write("inline.ts", "export class OldInline {}");
    p.reconcile();
    p.write("saved.ts", "export class CurrentSaved {}");
    let pending = p.call(
        "apply_mutations",
        json!({"changes":[
            {"path":"saved.ts"},
            {"path":"inline.ts", "content":"export class OnlyInline {}"}
        ]}),
    );
    p.reopen();
    let lookup = p.call("lookup_files", json!({"paths":["saved.ts","inline.ts"]}));
    assert_eq!(paths(&lookup), ["saved.ts"]);
    assert_eq!(lookup["results"][0]["symbols"], json!(["CurrentSaved"]));
    assert_eq!(lookup["uncertainty"], true);
    assert_eq!(lookup["overlayRevision"], pending["overlayRevision"]);
    assert_eq!(lookup["unresolvedGaps"], json!(["unreconciled-restart"]));
    assert!(paths(&p.query(json!({"query":"OldInline"}))).is_empty());
    assert!(paths(&p.query(json!({"query":"OldSaved"}))).is_empty());
    assert_eq!(
        paths(&p.query(json!({"query":"CurrentSaved"}))),
        ["saved.ts"]
    );
    p.reconcile();
    let restored = p.call("lookup_files", json!({"paths":["inline.ts"]}));
    assert_eq!(restored["results"][0]["symbols"], json!(["OldInline"]));
    assert_eq!(restored["uncertainty"], false);
}

#[test]
fn failed_publication_preserves_pending_watch_events_for_raw_queries() {
    let mut p = Project::new("conflict");
    p.write("changed.ts", "export class Original {}");
    let original = p.reconcile();
    p.write("changed.ts", "export class Replacement {}");
    let pending = p.wait_until("modify changed.ts", |p| {
        let resp = p.query(json!({"query":"Replacement"}));
        (paths(&resp) == ["changed.ts"]).then_some(resp)
    });
    let conflict = p.call("reconcile", json!({"expectedEpoch":99}));
    assert_eq!(conflict["state"], "conflict");
    let replay = p.call("lookup_files", json!({"paths":["changed.ts"]}));
    for key in ["generation", "sourceDigest", "retrievalDigest", "cursor"] {
        assert_eq!(replay[key], original[key]);
    }
    assert_eq!(replay["overlayRevision"], pending["overlayRevision"]);
    assert_eq!(replay["uncertainty"], true);
    assert_eq!(replay["results"][0]["symbols"], json!(["Replacement"]));
    assert!(paths(&p.query(json!({"query":"Original"}))).is_empty());
    assert_eq!(p.reconcile()["cursor"], pending["overlayRevision"]);
    let current = p.query(json!({"query":"Replacement"}));
    assert_eq!(current["uncertainty"], false);
    assert_eq!(current["results"][0]["fromOverlay"], false);
}

#[test]
fn newer_watch_events_replace_pending_inline_content_before_publication() {
    let mut p = Project::new("watch-order");
    p.write("a.ts", "export class Published {}");
    p.reconcile();
    p.call(
        "apply_mutations",
        json!({"changes":[{"path":"a.ts", "content":"export class Inline {}"}]}),
    );
    p.write("a.ts", "export class Overwrite {}");
    let current = p.wait_until("overwrite a.ts", |p| {
        let resp = p.call("lookup_files", json!({"paths":["a.ts"]}));
        (resp["results"][0]["symbols"] == json!(["Overwrite"])).then_some(resp)
    });
    assert_eq!(current["uncertainty"], true);
    assert!(paths(&p.query(json!({"query":"Inline"}))).is_empty());
    assert_eq!(paths(&p.query(json!({"query":"Overwrite"}))), ["a.ts"]);
    let next = p.call(
        "apply_mutations",
        json!({"changes":[{"path":"a.ts", "content":"export class LastEdit {}"}]}),
    );
    assert!(
        next["overlayRevision"].as_u64().unwrap() > current["overlayRevision"].as_u64().unwrap()
    );
    assert!(paths(&p.query(json!({"query":"Overwrite"}))).is_empty());
    assert_eq!(paths(&p.query(json!({"query":"LastEdit"}))), ["a.ts"]);
    assert_eq!(p.reconcile()["filesHashed"], 1);
    let published = p.query(json!({"query":"Overwrite"}));
    assert_eq!(paths(&published), ["a.ts"]);
    assert_eq!(published["uncertainty"], false);
}

#[test]
fn lookup_files_is_scoped_ordered_bounded_and_overlay_aware() {
    let mut p = Project::new("lookup");
    let files: Vec<_> = (0..70).map(|i| format!("src/item{i}.ts")).collect();
    for file in &files {
        p.write(file, "export function ManganeseWidget() {}");
    }
    p.write("src/excluded.ts", "export const excluded = 1");
    p.write("outside.ts", "export const outside = 1");
    p.write("src/other.js", "export const wrongtype = 1");
    p.reconcile();
    let bounded = p.call("lookup_files", json!({"paths":files}));
    assert_eq!(paths(&bounded), files[..64]);
    assert_eq!(bounded["uncertainty"], false);
    let refilled = p.call(
        "lookup_files",
        json!({
            "paths":files, "exclude":["src/item0.ts", "src/item1.ts"]
        }),
    );
    assert_eq!(paths(&refilled), files[2..66]);
    let pending = p.call(
        "apply_mutations",
        json!({"changes":[
            {"path":"src/item0.ts","kind":"deleted"},
            {"path":"src/item1.ts","content":"export const PlumVolt = 3"}
        ]}),
    );
    let found = p.call("lookup_files", json!({
        "paths":["src/item0.ts","src/item2.ts","src/item1.ts","src/item2.ts","outside.ts","src/other.js","src/excluded.ts","src/missing.ts","../bad.ts"],
        "pathPrefixes":["src"],"fileTypes":["ts"],"exclude":["src/excluded.ts"]
    }));
    assert_eq!(paths(&found), ["src/item2.ts", "src/item1.ts"]);
    for key in [
        "generation",
        "sourceDigest",
        "retrievalDigest",
        "cursor",
        "unresolvedGaps",
    ] {
        assert!(!found[key].is_null());
        assert_eq!(found[key], bounded[key]);
    }
    assert_eq!(found["overlayRevision"], pending["overlayRevision"]);
    assert_eq!(found["uncertainty"], true);
    assert_eq!(found["results"][0]["symbols"], json!(["ManganeseWidget"]));
    assert_eq!(found["results"][1]["symbols"], json!(["PlumVolt"]));
    assert_eq!(
        found["results"][1]["indexedHash"],
        content_sha256(b"export const PlumVolt = 3")
    );
}

#[test]
fn ordinary_long_lowercase_words_do_not_hijack_ranking_as_compound_definitions() {
    let mut p = Project::new("long-word-rank");
    p.write(
        "src/engine.ts",
        "export function computeVectorScore(query: string) {\n  // vector similarity scoring repository search engine\n  return query.length;\n}\n",
    );
    p.write(
        "src/helpers.ts",
        "export function similarity(a: number, b: number) {\n  return a * b;\n}\n",
    );
    p.reconcile();
    let res = p.query(json!({
        "query": "vector similarity scoring repository search engine",
        "limit": 5
    }));
    let ranked = paths(&res);
    assert_eq!(
        ranked.first().copied(),
        Some("src/engine.ts"),
        "expected src/engine.ts at rank 1, got {ranked:?}"
    );
}

#[test]
fn definition_tie_break_and_graph_damping_prefer_stronger_lexical_definition() {
    let mut p = Project::new("def-tie-break");
    p.write("b/dep1.ts", "export const depOne = 1;\n");
    p.write("b/dep2.ts", "export const depTwo = 2;\n");
    p.write(
        "a/wrapper.ts",
        "import { depOne } from '../b/dep1';\nimport { depTwo } from '../b/dep2';\nexport const queryParamsSchema = depOne + depTwo;\n",
    );
    p.write(
        "z/core-schema.ts",
        "export const queryParamsSchema = {\n  queryIndexParams: true,\n  limit: 10,\n  mode: 'search',\n};\n",
    );
    p.reconcile();
    let res = p.query(json!({
        "query": "queryParamsSchema queryIndexParams limit mode search",
        "limit": 5
    }));
    let ranked = paths(&res);
    assert_eq!(
        ranked.first().copied(),
        Some("z/core-schema.ts"),
        "expected z/core-schema.ts at rank 1, got {ranked:?}"
    );
}
