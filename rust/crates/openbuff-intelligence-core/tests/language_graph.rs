use openbuff_intelligence_core::query::IntelligenceEngine;
use serde_json::{json, Value};
use std::{fs, path::PathBuf};

struct Project {
    root: PathBuf,
    state: PathBuf,
    engine: IntelligenceEngine,
    handle: String,
}
impl Project {
    fn new(name: &str, files: &[(&str, &str)]) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "openbuff-language-graph-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let root = dir.join("source");
        let state = dir.join("state");
        fs::create_dir_all(&root).unwrap();
        for (path, text) in files {
            let p = root.join(path);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, text).unwrap();
        }
        let root = root.canonicalize().unwrap();
        let mut engine = IntelligenceEngine::open(&state).unwrap();
        let handle = engine
            .issue_scoped_handle("test", root.to_str().unwrap(), "repo", "tree", 60_000)
            .handle_id;
        let mut p = Self {
            root,
            state,
            engine,
            handle,
        };
        p.call("reconcile", json!({}));
        p
    }
    fn call(&mut self, method: &str, mut params: Value) -> Value {
        params["handle"] = json!(self.handle);
        self.engine.dispatch_v2(method, params).unwrap()
    }
    fn edge(&mut self, from: &str, to: &str) {
        let n = self.call("query", json!({"mode":"neighbors", "target":from}));
        assert!(
            n["outgoing"].as_array().unwrap().contains(&json!(to)),
            "{from} -> {to}: {n}"
        );
        assert_eq!(n["unknownClosure"], false, "{n}");
        let p = self.call("query", json!({"mode":"path", "from":from, "to":to}));
        assert_eq!(p["path"], json!([from, to]), "{p}");
        let r = self.call("query", json!({"mode":"references", "target":to}));
        assert!(
            r["results"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["path"] == from),
            "{r}"
        );
    }
    fn reopen(&mut self) {
        self.engine = IntelligenceEngine::open(&self.state).unwrap();
        self.handle = self
            .engine
            .issue_scoped_handle("test", self.root.to_str().unwrap(), "repo", "tree", 60_000)
            .handle_id;
    }
}
impl Drop for Project {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(self.state.parent().unwrap());
    }
}

#[test]
fn language_imports_resolve_through_native_queries_and_restart() {
    let cases: &[(&str, &str, &str, &[(&str, &str)])] = &[
        ("ts", "src/main.ts", "src/helper.ts", &[("src/main.ts", "import { invoice } from './helper.js'; export const total = invoice();"), ("src/helper.ts", "export function invoice() { return 1; }")]),
        ("js", "src/main.js", "src/helper.js", &[("src/main.js", "const helper = require('./helper'); helper.invoice();"), ("src/helper.js", "exports.invoice = function () { return 1; }")]),
        ("rust", "src/main.rs", "src/helper.rs", &[("Cargo.toml", "[package]\nname = 'graph'\nversion = '0.1.0'\n"), ("src/main.rs", "mod helper;\nuse crate::helper::invoice;\nfn main() { invoice(); }"), ("src/helper.rs", "pub fn invoice() -> i32 { 1 }")]),
        ("python", "app/main.py", "app/helper.py", &[("app/main.py", "from .helper import invoice\ninvoice()\n"), ("app/helper.py", "def invoice():\n    return 1\n")]),
        ("go", "cmd/main.go", "helper/invoice.go", &[("go.mod", "module example.com/shop\n\ngo 1.23\n"), ("cmd/main.go", "package main\nimport \"example.com/shop/helper\"\nfunc main() { helper.Invoice() }"), ("helper/invoice.go", "package helper\nfunc Invoice() int { return 1 }")]),
        ("java", "src/Main.java", "src/Helper.java", &[("src/Main.java", "package app;\nimport shop.Helper;\nclass Main {}"), ("src/Helper.java", "package shop;\npublic class Helper {}")]),
        ("c", "src/main.c", "src/helper.h", &[("src/main.c", "#include \"helper.h\"\nint main() { return invoice(); }"), ("src/helper.h", "int invoice(void);")]),
        ("cpp", "src/main.cpp", "src/helper.hpp", &[("src/main.cpp", "#include \"helper.hpp\"\nint main() { return invoice(); }"), ("src/helper.hpp", "int invoice();")]),
        ("csharp", "src/Main.cs", "src/Helper.cs", &[("src/Main.cs", "using Shop.Helpers;\nclass Main {}"), ("src/Helper.cs", "namespace Shop.Helpers;\npublic class Helper {}")]),
        ("ruby", "src/main.rb", "src/helper.rb", &[("src/main.rb", "require_relative 'helper'\ninvoice()"), ("src/helper.rb", "def invoice\n 1\nend")]),
        ("php", "src/main.php", "src/Helper.php", &[("src/main.php", "<?php\nuse Shop\\Helper;\nnew Helper();"), ("src/Helper.php", "<?php\nnamespace Shop;\nclass Helper {}")]),
        ("swift", "Sources/App/main.swift", "Sources/Helper/invoice.swift", &[("Package.swift", "import PackageDescription\nlet package = Package(name: \"Shop\", targets: [\n.target(name: \"Helper\"),\n.executableTarget(name: \"App\", dependencies: [\"Helper\"])\n])"), ("Sources/App/main.swift", "import Helper\nlet total = invoice()"), ("Sources/Helper/invoice.swift", "public func invoice() -> Int { return 1 }")]),
        ("kotlin", "src/Main.kt", "src/Helper.kt", &[("src/Main.kt", "package app\nimport shop.Helper\nfun main() {}"), ("src/Helper.kt", "package shop\nclass Helper {}")]),
        ("gdscript", "scripts/main.gd", "scripts/helper.gd", &[("scripts/main.gd", "extends \"res://scripts/helper.gd\"\nfunc run():\n    pass\n"), ("scripts/helper.gd", "func invoice():\n    return 1\n")]),
    ];
    for (name, from, to, files) in cases {
        let mut p = Project::new(name, files);
        p.edge(from, to);
        p.reopen();
        p.edge(from, to);
    }
}

#[test]
fn ambiguous_modules_missing_imports_and_external_dependencies_are_explicit() {
    let mut p = Project::new(
        "ambiguous",
        &[
            (
                "Cargo.toml",
                "[package]\nname='ambiguous'\nversion='0.1.0'\n",
            ),
            ("src/lib.rs", "mod helper;\nuse external::invoice;"),
            ("src/helper.rs", "pub fn invoice() {}"),
            ("src/helper/mod.rs", "pub fn invoice() {}"),
            ("other/main.ts", "import value from './missing';"),
            ("other/missing.rs", "pub fn value() {}"),
        ],
    );
    for from in ["src/lib.rs", "other/main.ts"] {
        let n = p.call("query", json!({"mode":"neighbors", "target":from}));
        assert_eq!(n["outgoing"], json!([]), "{n}");
        assert_eq!(n["unknownClosure"], true, "{n}");
    }
    fs::remove_file(p.root.join("src/helper/mod.rs")).unwrap();
    p.call("apply_mutations", json!({"operationId":"remove-ambiguity", "changes":[{"path":"src/helper/mod.rs", "kind":"delete"}]}));
    p.call("reconcile", json!({}));
    let n = p.call("query", json!({"mode":"neighbors", "target":"src/lib.rs"}));
    assert_eq!(n["outgoing"], json!(["src/helper.rs"]), "{n}");
    assert_eq!(
        n["unknownClosure"], true,
        "external import still unknown: {n}"
    );
}

#[test]
fn manifest_alias_and_declaration_edits_invalidate_edges() {
    let mut p = Project::new(
        "metadata",
        &[
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"baseUrl":".","paths":{"@shop/*":["src/*"]}}}"#,
            ),
            ("src/main.ts", "import { invoice } from '@shop/helper';"),
            ("src/helper.ts", "export function invoice() {}"),
            ("Main.java", "import shop.Helper;\nclass Main {}"),
            ("Helper.java", "package shop;\nclass Helper {}"),
        ],
    );
    p.edge("src/main.ts", "src/helper.ts");
    p.edge("Main.java", "Helper.java");
    fs::write(
        p.root.join("Helper.java"),
        "package other;\nclass Helper {}\n",
    )
    .unwrap();
    fs::write(
        p.root.join("tsconfig.json"),
        r#"{"compilerOptions":{"paths":{"@shop/*":["missing/*"]}}}"#,
    )
    .unwrap();
    p.call("apply_mutations", json!({"operationId":"edit-basis", "changes":[{"path":"Helper.java"},{"path":"tsconfig.json"}]}));
    p.call("reconcile", json!({}));
    for from in ["Main.java", "src/main.ts"] {
        let n = p.call("query", json!({"mode":"neighbors", "target":from}));
        assert_eq!(n["outgoing"], json!([]), "{n}");
        assert_eq!(n["unknownClosure"], true, "{n}");
    }
}
