use openbuff_intelligence_core::symbols::{
    detect_language, ensure_symbols_schema, extract_structural_facts, grammar_asset_sha256,
    parse_file_cached, ExtractedSymbol, ParsedFileFacts, PRODUCER_STRUCTURAL_VERSION,
    SUPPORTED_CODE_LANGUAGES,
};
use rusqlite::Connection;
use std::collections::BTreeSet;

fn extract(path: &str, source: &str) -> ParsedFileFacts {
    extract_structural_facts(path, detect_language(path), "live-overlay", source)
}

fn symbol<'a>(facts: &'a ParsedFileFacts, name: &str) -> &'a ExtractedSymbol {
    facts
        .symbols
        .iter()
        .find(|s| s.name == name)
        .unwrap_or_else(|| panic!("{name} absent in {facts:?}"))
}

#[test]
fn ast_ranges_owners_and_imports_exclude_quoted_and_commented_source() {
    let source = r#"import {
  helper,
} from './lib.js'
export {
  x
} from './x'
const text = `
function bogus() { fakeCall() }
require('fake')
`
/* class Fake {}
import 'wrong' */
export class Service {
  async run(
    arg
  ) {
    function nested() { return helper(arg) }
    // real comment
    return nested()
  }
}
const b = require(
  './legacy'
)
import('./lazy')
obj.require('unrelated')
require(dynamic, 'unrelated')
"#;
    for path in ["src/foo.ts", "src/foo.js", "src/foo.tsx", "src/foo.jsx"] {
        let facts = extract(path, source);
        assert_eq!(
            facts.imports,
            ["./lazy", "./legacy", "./lib.js", "./x"],
            "{path}"
        );
        let class = symbol(&facts, "Service");
        assert_eq!((class.start_line, class.end_line), (13, 21));
        assert!(class.exported);
        let method = symbol(&facts, "run");
        assert_eq!((method.start_line, method.end_line), (14, 20));
        assert_eq!(method.kind, "method");
        assert_eq!(method.qualified_owner, "src::Service");
        let inner = symbol(&facts, "nested");
        assert_eq!((inner.start_line, inner.end_line), (17, 17));
        assert_eq!(inner.qualified_owner, "src::Service::run");
        assert!(facts.comments.iter().any(|line| line == "real comment"));
        assert!(facts.references.iter().any(|name| name == "helper"));
        for fake in ["bogus", "fakeCall", "Fake", "wrong", "Service"] {
            assert!(
                !facts.references.iter().any(|name| name == fake),
                "{facts:?}"
            );
        }
        assert!(!facts
            .symbols
            .iter()
            .any(|s| matches!(s.name.as_str(), "bogus" | "Fake")));
    }
}

#[test]
fn multiline_export_ranges_and_signature_do_not_depend_on_body_edits() {
    let short = "export\nasync function\ncompute<T>(\n  value: T\n): Promise<T> {\n  return value\n}\nconst next = 0;";
    let long = short.replace(
        "return value",
        &format!("{}return value", "work()\n".repeat(30)),
    );
    let a = extract("lib/a.ts", short);
    let b = extract("lib/moved.ts", &long);
    let first = symbol(&a, "compute");
    let second = symbol(&b, "compute");
    assert!(first.exported && second.exported, "{a:?}");
    assert_eq!((first.start_line, first.end_line), (1, 7));
    assert_eq!((second.start_line, second.end_line), (1, 37));
    assert_eq!(first.signature, second.signature);
    assert!(first.signature.contains("Promise<T>"));
    assert_eq!(first.qualified_owner, second.qualified_owner);
    assert_eq!(a.symbols.len(), 2);
    assert_eq!(symbol(&b, "next").start_line, 38);
    assert!(!a.references.iter().any(|reference| reference == "export"));
    let separate = extract("lib/separate.ts", "export;\nfunction unrelated() {}\n");
    let unrelated = symbol(&separate, "unrelated");
    assert_eq!(unrelated.start_line, 2);
    assert!(!unrelated.exported);
}

#[test]
fn typescript_methods_arrows_types_and_jsx() {
    let facts = extract("component.tsx", "export interface View { draw(x: Widget): void }\nexport type Props = { name: string };\nexport const Panel = (p: Props) => (\n  <Widget>{p.name}</Widget>\n);\nconst ops = { draw() { return call() } };");
    assert_eq!(symbol(&facts, "Props").kind, "type");
    assert_eq!(symbol(&facts, "Panel").end_line, 5);
    assert!(facts.references.iter().any(|s| s == "Widget"));
    let owners: Vec<_> = facts
        .symbols
        .iter()
        .filter(|s| s.name == "draw")
        .map(|s| s.qualified_owner.as_str())
        .collect();
    assert_eq!(owners, ["root::View", "root::ops"]);
}

#[test]
fn cache_separates_dialects_commands_and_owners_while_reusing_content() {
    let conn = Connection::open_in_memory().unwrap();
    ensure_symbols_schema(&conn).unwrap();
    let parse = |path, src| parse_file_cached(&conn, path, src, "same", 123).unwrap();
    let src = "export class Foo { run() {} }";
    let (a, hit) = parse("packages/a/index.ts", src);
    assert!(!hit);
    let (b, _) = parse("packages/b/index.ts", src);
    assert_eq!(symbol(&a, "run").qualified_owner, "packages/a::Foo");
    assert_eq!(symbol(&b, "run").qualified_owner, "packages/b::Foo");
    assert!(parse("packages/b/moved.ts", src).1);
    assert!(
        !parse_file_cached(&conn, "packages/b/moved.ts", src, "new", 125)
            .unwrap()
            .1
    );
    let (jsx, hit) = parse("packages/b/index.tsx", src);
    assert!(!hit);
    assert_ne!(jsx.grammar_sha256, b.grammar_sha256);
    assert_eq!(
        a.grammar_sha256,
        extract("packages/a/index.ts", src).grammar_sha256
    );
    let json = r#"{"scripts":{"build":"build-command"}}"#;
    assert!(parse("otherpackage.json", json).0.commands.is_empty());
    assert_eq!(parse("package.json", json).0.commands.len(), 1);
    assert!(parse("foo.json", json).0.commands.is_empty());
    let yaml = "- run: build-command";
    assert_eq!(
        parse(".github/workflows/test.yml", yaml).0.commands.len(),
        1
    );
    assert!(parse("build.yml", yaml).0.commands.is_empty());
    for path in ["README.md", "docs/notes.md"] {
        assert_eq!(
            symbol(&parse(path, "# Title").0, "Title").qualified_owner,
            path
        );
    }
}

#[test]
fn cached_edits_match_cold_facts_across_unicode_crlf_and_recovery() {
    let conn = Connection::open_in_memory().unwrap();
    ensure_symbols_schema(&conn).unwrap();
    let path = "packages/ui/panel.tsx";
    let base = "import { View } from './view'\r\n// café\r\nexport function Panel() {\r\n  return <View>東京</View>\r\n}\r\nconst end = next()\r\n";
    let changed = base.replace("café", "cafè");
    let inserted = changed.replace("東京", "東京\r\n  {render()}\r\n  中");
    let removed = inserted.replace("// cafè\r\n", "");
    let revisions = [
        base.to_owned(),
        changed,
        inserted,
        removed.clone(),
        removed.replace("\r\n", "\n"),
        removed.replace("</View>", ""),
        removed.replace("Panel", "NewPanel"),
        String::new(),
        "// 你好\r\nexport function Hello() {}".into(),
    ];
    for (i, source) in revisions.iter().enumerate() {
        let (facts, hit) = parse_file_cached(&conn, path, source, "ui", 1).unwrap();
        assert!(!hit, "unexpected durable cache hit on revision {i}");
        assert_eq!(facts, extract(path, source), "revision {i}");
        let repeat = parse_file_cached(&conn, path, source, "ui", 2).unwrap();
        assert_eq!(repeat, (facts, true));
    }
}

#[test]
fn cached_php_edits_track_the_actual_parser_input() {
    let conn = Connection::open_in_memory().unwrap();
    ensure_symbols_schema(&conn).unwrap();
    let path = "src/main.php";
    for source in [
        "function greet() { return 'é'; }\r\nfunction later() {}",
        "function greet() { return 'ê'; }\r\nfunction later() {}",
        "<?php\r\nfunction greet() { return 'ê'; }\r\nfunction later() {}",
        "function greet() { return 'hi'; }\nfunction later() {}",
    ] {
        let (facts, hit) = parse_file_cached(&conn, path, source, "php", 1).unwrap();
        assert!(!hit);
        assert_eq!(facts, extract(path, source));
    }
}

#[test]
fn pinned_languages_extract_real_imports_and_nested_calls() {
    let cases = [
        (
            "a.ts",
            "import x from './util'; export function make() { return helper() }",
            "./util",
        ),
        (
            "a.js",
            "import './util'; export function make() { return helper() }",
            "./util",
        ),
        (
            "a.py",
            "from .util import (helper,)\nclass Api:\n    def make(self):\n        return helper()",
            ".util",
        ),
        (
            "a.go",
            "package api\nimport (\n lib `lib/util`\n)\nfunc (a *Api) make() { lib.helper() }",
            "lib/util",
        ),
        (
            "a.rs",
            "use crate::util::{helper}; impl Api { pub fn make() { helper(); } }",
            "crate::util",
        ),
        (
            "a.java",
            "import lib.Util; class Api { void make() { helper(); } }",
            "lib.Util",
        ),
        (
            "a.c",
            "#include <util.h>\nint make() { return helper(); }",
            "util.h",
        ),
        (
            "a.hxx",
            "#include \"util.hh\"\nclass Api { int make() { return helper(); } };",
            "util.hh",
        ),
        (
            "a.cs",
            "using Lib.Util; class Api { void make() { helper(); } }",
            "Lib.Util",
        ),
        (
            "a.rb",
            "require_relative 'util'\nclass Api\n  def make\n    helper()\n  end\nend",
            "util",
        ),
        (
            "a.php",
            "<?php use Lib\\Util; class Api { public function make() { helper(); } }",
            "Lib\\Util",
        ),
        (
            "a.swift",
            "import Util\nstruct Api { func make() { helper() } }",
            "Util",
        ),
        (
            "a.kt",
            "import lib.Util\nclass Api { fun make() { helper() } }",
            "lib.Util",
        ),
        ("a.gd", "extends Node\nfunc make():\n\thelper()", "Node"),
    ];
    let mut hashes = BTreeSet::new();
    let conn = Connection::open_in_memory().unwrap();
    ensure_symbols_schema(&conn).unwrap();
    for (path, source, import) in cases {
        let facts = extract(path, source);
        for revision in [source.to_owned(), source.replace("helper", "longer_call")] {
            let (cached, hit) = parse_file_cached(&conn, path, &revision, "all", 1).unwrap();
            assert!(!hit);
            assert_eq!(cached, extract(path, &revision), "{path}");
        }
        assert_eq!(facts.imports, [import], "{path}: {facts:?}");
        let make = symbol(&facts, "make");
        if source.contains("Api") {
            assert!(make.qualified_owner.ends_with("::Api"), "{path}: {make:?}");
        }
        assert!(
            facts.references.iter().any(|name| name == "helper"),
            "{path}: {facts:?}"
        );
        assert_eq!(
            facts.grammar_sha256,
            grammar_asset_sha256(detect_language(path))
        );
        assert_eq!(facts.grammar_sha256.len(), 64);
        hashes.insert(facts.grammar_sha256);
    }
    assert_eq!(hashes.len(), SUPPORTED_CODE_LANGUAGES.len());
    let fingerprint = PRODUCER_STRUCTURAL_VERSION
        .strip_prefix("openbuff-structural-v3-")
        .unwrap();
    assert_eq!(fingerprint.len(), 64);
    assert!(fingerprint.bytes().all(|b| b.is_ascii_hexdigit()));
}

#[test]
fn go_type_uses_are_references_and_do_not_open_owner_scopes() {
    let facts = extract("types.go", "package sample\ntype Alias = Original\ntype Item Base\nvar Active Current\nfunc Make(input Argument) Result { return convert(input) }\n");
    let names: Vec<_> = facts.symbols.iter().map(|s| s.name.as_str()).collect();
    assert_eq!(names, ["Alias", "Item", "Active", "Make"]);
    for reference in [
        "Original", "Base", "Current", "Argument", "Result", "convert",
    ] {
        assert!(facts.references.iter().any(|s| s == reference), "{facts:?}");
    }
}

#[test]
fn unknown_files_and_multiline_literals_do_not_fabricate_declarations() {
    for (path, src) in [
        ("file.unknown", "function fake() {}"),
        ("file.py", "s = '''\ndef fake():\n    helper()\n'''"),
        ("file.rs", "let s = r#\"\npub fn fake() { helper(); }\n\"#;"),
        ("file.rb", "text = 'def fake; helper(); end'"),
    ] {
        let facts = extract(path, src);
        assert!(!facts.symbols.iter().any(|s| s.name == "fake"), "{path}");
        assert!(!facts.references.iter().any(|s| s == "helper"), "{path}");
    }
}
