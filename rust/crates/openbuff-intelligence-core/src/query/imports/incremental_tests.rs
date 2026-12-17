use super::*;
use crate::query::imports::file_imports;
use std::time::Instant;

type File<'a> = (&'a str, &'a str, &'a [&'a str]);

fn facts(path: &str, text: &str, imports: &[&str]) -> Vec<String> {
    file_imports(
        path,
        text,
        &imports.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
    )
}

fn project(files: &[File<'_>]) -> (ImportIndex, DependencyGraph) {
    let mut index = ImportIndex::default();
    let mut graph = DependencyGraph::new();
    index.update(
        &mut graph,
        files
            .iter()
            .map(|(p, t, i)| (p.to_string(), facts(p, t, i)))
            .collect(),
        &BTreeSet::new(),
    );
    (index, graph)
}

fn publish(index: &mut ImportIndex, graph: &mut DependencyGraph, file: File<'_>) {
    index.update(
        graph,
        BTreeMap::from([(file.0.to_string(), facts(file.0, file.1, file.2))]),
        &BTreeSet::new(),
    );
}

fn remove(index: &mut ImportIndex, graph: &mut DependencyGraph, path: &str) {
    index.update(graph, BTreeMap::new(), &BTreeSet::from([path.to_string()]));
}

fn matches_rebuild(index: &ImportIndex, graph: &DependencyGraph) {
    let mut rebuilt = ImportIndex::default();
    let mut expected = DependencyGraph::new();
    rebuilt.update(&mut expected, index.files.clone(), &BTreeSet::new());
    for path in index.paths() {
        assert_eq!(graph.outgoing(path), expected.outgoing(path), "{path}");
        assert_eq!(graph.incoming(path), expected.incoming(path), "{path}");
        assert_eq!(
            graph.has_unknown_closure(path),
            expected.has_unknown_closure(path),
            "{path}"
        );
    }
}

#[test]
fn unrelated_edits_do_not_reresolve_contextual_languages() {
    let mut files = BTreeMap::new();
    for n in 0..160 {
        let path = format!("java/Client{n}.java");
        files.insert(
            path.clone(),
            facts(&path, "class Client {}", &[&format!("shop{n}.Helper")]),
        );
        let path = format!("java/Helper{n}.java");
        files.insert(
            path.clone(),
            facts(&path, &format!("package shop{n};\nclass Helper {{}}"), &[]),
        );
    }
    files.insert(
        "go.mod".into(),
        facts("go.mod", "module example.com/shop\n", &[]),
    );
    files.insert(
        "helper/helper.go".into(),
        facts("helper/helper.go", "package helper\n", &[]),
    );
    files.insert(
        "Cargo.toml".into(),
        facts("Cargo.toml", "[package]\nname='graph'\n", &[]),
    );
    files.insert("src/lib.rs".into(), facts("src/lib.rs", "", &[]));
    files.insert("src/helper.rs".into(), facts("src/helper.rs", "", &[]));
    files.insert("pkg/helper.py".into(), facts("pkg/helper.py", "", &[]));
    files.insert(
        "Package.swift".into(),
        facts("Package.swift", ".target(name: \"Helper\"),\n", &[]),
    );
    files.insert(
        "Sources/Helper/helper.swift".into(),
        facts("Sources/Helper/helper.swift", "", &[]),
    );
    for n in 0..64 {
        for (path, import) in [
            (format!("cmd/client{n}.go"), "example.com/shop/helper"),
            (format!("src/client{n}.rs"), "crate::helper::invoice"),
            (format!("pkg/client{n}.py"), "pkg.helper"),
            (format!("Sources/App/client{n}.swift"), "Helper"),
        ] {
            files.insert(path.clone(), facts(&path, "", &[import]));
        }
    }
    for n in 0..4_000 {
        files.insert(format!("typescript/file{n}.ts"), Vec::new());
    }
    let mut index = ImportIndex::default();
    let mut graph = DependencyGraph::new();
    index.update(&mut graph, files, &BTreeSet::new());
    let path = "typescript/new.ts".to_owned();
    let affected = index.affected(std::iter::once(&path));
    let started = Instant::now();
    for _ in 0..5 {
        index.update(
            &mut graph,
            BTreeMap::from([(path.clone(), Vec::new())]),
            &BTreeSet::new(),
        );
    }
    eprintln!(
        "five unrelated edits: {:?}; affected importers: {}",
        started.elapsed(),
        affected.len()
    );
    // Work-count assertions, not wall-clock thresholds, keep this regression
    // deterministic under load. Publication, invalidation and drafts agree.
    assert_eq!(affected, BTreeSet::from([path.clone()]));
    assert_eq!(
        index.invalidated(&graph, &[path.clone()]),
        vec![path.clone()]
    );
    let view = index.view(&graph, BTreeMap::from([(path.as_str(), Some(&[][..]))]));
    assert_eq!(view.replaced, BTreeSet::from([path]));
    assert_eq!(
        graph.outgoing("java/Client0.java"),
        vec!["java/Helper0.java"]
    );
    assert_eq!(graph.outgoing("cmd/client0.go"), vec!["helper/helper.go"]);
    assert!(!graph.has_unknown_closure("pkg/client0.py"));
}

#[test]
fn missing_members_and_ambiguities_repair_without_global_resolution() {
    // A target need not share any filename component with its importer or its
    // import string. Declaration and membership keys must discover it anyway.
    let cases: &[(&[File<'_>], &str, File<'_>, File<'_>, bool)] = &[
        (
            &[
                ("go.mod", "module example.com/shop\n", &[]),
                (
                    "cmd/main.go",
                    "package main\n",
                    &["example.com/shop/helper"],
                ),
            ],
            "cmd/main.go",
            ("helper/first.go", "package helper\n", &[]),
            ("helper/second.go", "package helper\n", &[]),
            true,
        ),
        (
            &[
                ("Package.swift", ".target(name: \"Helper\"),\n", &[]),
                ("Sources/App/main.swift", "", &["Helper"]),
            ],
            "Sources/App/main.swift",
            ("Sources/Helper/first.swift", "", &[]),
            ("Sources/Helper/nested/second.swift", "", &[]),
            true,
        ),
        (
            &[("app/main.py", "", &["newpkg.helper"])],
            "app/main.py",
            ("newpkg/helper.py", "", &[]),
            ("newpkg/helper.pyi", "", &[]),
            false,
        ),
        (
            &[("Main.java", "", &["shop.Helper"])],
            "Main.java",
            ("impl/First.java", "package shop;\nclass Helper {}", &[]),
            ("impl/Second.java", "package shop;\nclass Helper {}", &[]),
            false,
        ),
        (
            &[("Main.kt", "", &["shop.Helper"])],
            "Main.kt",
            ("impl/First.kt", "package shop\nclass Helper {}", &[]),
            ("impl/Second.java", "package shop;\nclass Helper {}", &[]),
            false,
        ),
        (
            &[("Main.cs", "", &["Shop.Helpers"])],
            "Main.cs",
            (
                "impl/First.cs",
                "namespace Shop.Helpers;\nclass Helper {}",
                &[],
            ),
            (
                "impl/Second.cs",
                "namespace Shop.Helpers;\nclass Other {}",
                &[],
            ),
            true,
        ),
        (
            &[("main.php", "", &["Shop\\Helper"])],
            "main.php",
            ("impl/First.php", "namespace Shop;\nclass Helper {}", &[]),
            ("impl/Second.php", "namespace Shop;\nclass Helper {}", &[]),
            false,
        ),
    ];
    for (base, importer, first, second, expands) in cases {
        let (mut index, mut graph) = project(base);
        assert!(graph.outgoing(importer).is_empty());
        assert!(graph.has_unknown_closure(importer));
        let added = facts(first.0, first.1, first.2);
        let view = index.view(&graph, BTreeMap::from([(first.0, Some(added.as_slice()))]));
        assert_eq!(view.outgoing(importer), vec![first.0], "{importer}");
        assert_eq!(
            view.replaced,
            BTreeSet::from([first.0.to_string(), importer.to_string()])
        );
        assert!(
            graph.outgoing(importer).is_empty(),
            "draft leaked: {importer}"
        );
        publish(&mut index, &mut graph, *first);
        assert_eq!(graph.outgoing(importer), vec![first.0], "{importer}");
        assert!(!graph.has_unknown_closure(importer), "{importer}");
        publish(&mut index, &mut graph, *second);
        if *expands {
            assert_eq!(
                graph.outgoing(importer),
                vec![first.0, second.0],
                "{importer}"
            );
            assert!(!graph.has_unknown_closure(importer));
        } else {
            assert!(graph.outgoing(importer).is_empty(), "{importer}");
            assert!(graph.has_unknown_closure(importer));
        }
        matches_rebuild(&index, &graph);
        remove(&mut index, &mut graph, second.0);
        assert_eq!(graph.outgoing(importer), vec![first.0], "{importer}");
        assert!(!graph.has_unknown_closure(importer));
        let view = index.view(&graph, BTreeMap::from([(first.0, None)]));
        assert!(view.outgoing(importer).is_empty());
        assert_eq!(graph.outgoing(importer), vec![first.0]);
        remove(&mut index, &mut graph, first.0);
        assert!(graph.outgoing(importer).is_empty());
        assert!(graph.has_unknown_closure(importer));
        matches_rebuild(&index, &graph);
        publish(&mut index, &mut graph, *first);
        assert_eq!(graph.outgoing(importer), vec![first.0]);
        assert!(!graph.has_unknown_closure(importer));
    }
}

#[test]
fn declaration_moves_track_old_and_new_namespaces_and_retire_subscriptions() {
    let (mut index, mut graph) = project(&[
        ("Old.java", "", &["old.Helper"]),
        ("New.java", "", &["new.Helper"]),
        ("Unrelated.java", "", &["unrelated.Other"]),
        ("impl/File.java", "package old;\nclass Helper {}", &[]),
    ]);
    let moved = facts("impl/File.java", "package new;\nclass Helper {}", &[]);
    let view = index.view(
        &graph,
        BTreeMap::from([("impl/File.java", Some(moved.as_slice()))]),
    );
    assert!(view.outgoing("Old.java").is_empty());
    assert_eq!(view.outgoing("New.java"), vec!["impl/File.java"]);
    assert!(!view.replaced.contains("Unrelated.java"));
    assert_eq!(graph.outgoing("Old.java"), vec!["impl/File.java"]);
    publish(
        &mut index,
        &mut graph,
        ("impl/File.java", "package new;\nclass Helper {}", &[]),
    );
    assert!(graph.has_unknown_closure("Old.java"));
    assert_eq!(graph.outgoing("New.java"), vec!["impl/File.java"]);
    matches_rebuild(&index, &graph);
    publish(
        &mut index,
        &mut graph,
        ("New.java", "", &["unrelated.Other"]),
    );
    assert!(!index
        .affected(std::iter::once("impl/File.java"))
        .contains("New.java"));
    // The deleted importer must release both positive and missing subscriptions.
    remove(&mut index, &mut graph, "New.java");
    assert!(index
        .context_by
        .values()
        .all(|paths| !paths.contains("New.java")));
    assert!(index
        .probed_by
        .values()
        .all(|paths| !paths.contains("New.java")));
    matches_rebuild(&index, &graph);
}

#[test]
fn rust_root_creation_and_ambiguity_repair_existing_importers() {
    let (mut index, mut graph) = project(&[
        ("Cargo.toml", "[package]\nname='graph'\n", &[]),
        ("src/nested.rs", "", &["crate::helper::invoice"]),
        ("src/helper.rs", "", &[]),
    ]);
    assert!(graph.has_unknown_closure("src/nested.rs"));
    for _ in 0..2 {
        publish(&mut index, &mut graph, ("src/lib.rs", "", &[]));
        assert_eq!(graph.outgoing("src/nested.rs"), vec!["src/helper.rs"]);
        assert!(!graph.has_unknown_closure("src/nested.rs"));
        publish(&mut index, &mut graph, ("src/main.rs", "", &[]));
        assert!(graph.outgoing("src/nested.rs").is_empty());
        assert!(graph.has_unknown_closure("src/nested.rs"));
        matches_rebuild(&index, &graph);
        remove(&mut index, &mut graph, "src/main.rs");
        assert_eq!(graph.outgoing("src/nested.rs"), vec!["src/helper.rs"]);
        remove(&mut index, &mut graph, "src/lib.rs");
        assert!(graph.has_unknown_closure("src/nested.rs"));
    }
}

#[test]
fn nearest_config_creation_edit_and_removal_repair_only_recorded_importers() {
    let (mut index, mut graph) = project(&[
        ("src/main.ts", "", &["@shop/helper"]),
        ("helper.ts", "", &[]),
        ("go.mod", "module example.com/shop\n", &[]),
        (
            "cmd/main.go",
            "package main\n",
            &["example.com/shop/helper"],
        ),
        ("helper/helper.go", "package helper\n", &[]),
    ]);
    publish(
        &mut index,
        &mut graph,
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"baseUrl":".","paths":{"@shop/*":["*"]}}}"#,
            &[],
        ),
    );
    assert_eq!(graph.outgoing("src/main.ts"), vec!["helper.ts"]);
    let affected = index.affected(std::iter::once("src/tsconfig.json"));
    assert_eq!(
        affected,
        BTreeSet::from(["src/main.ts".into(), "src/tsconfig.json".into()])
    );
    publish(&mut index, &mut graph, ("src/tsconfig.json", "{}", &[]));
    assert!(graph.outgoing("src/main.ts").is_empty());
    assert!(graph.has_unknown_closure("src/main.ts"));
    remove(&mut index, &mut graph, "src/tsconfig.json");
    assert_eq!(graph.outgoing("src/main.ts"), vec!["helper.ts"]);
    publish(
        &mut index,
        &mut graph,
        ("helper/go.mod", "module example.com/other\n", &[]),
    );
    assert!(graph.outgoing("cmd/main.go").is_empty());
    assert!(graph.has_unknown_closure("cmd/main.go"));
    remove(&mut index, &mut graph, "helper/go.mod");
    assert_eq!(graph.outgoing("cmd/main.go"), vec!["helper/helper.go"]);
    publish(
        &mut index,
        &mut graph,
        ("go.mod", "module example.com/different\n", &[]),
    );
    assert!(graph.outgoing("cmd/main.go").is_empty());
    assert!(graph.has_unknown_closure("cmd/main.go"));
    matches_rebuild(&index, &graph);
}
