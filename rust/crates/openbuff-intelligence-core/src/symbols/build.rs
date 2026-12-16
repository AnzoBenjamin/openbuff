//! Cargo verifies the source archive checksums before compiling the grammars.
//! Only parser inputs participate in migration, not unrelated lockfile entries.
mod queries;

use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs};

fn main() {
    println!("cargo:rerun-if-changed=../../Cargo.lock");
    println!("cargo:rerun-if-changed=src/symbols/queries.rs");
    println!("cargo:rerun-if-changed=../../../packages/code-map/src/tree-sitter-queries");
    let lock = fs::read_to_string("../../Cargo.lock").unwrap();
    let mut sources = BTreeMap::new();
    for package in lock.split("[[package]]").skip(1) {
        let field = |key: &str| {
            package
                .lines()
                .find_map(|line| line.strip_prefix(key)?.strip_suffix('"'))
        };
        let Some(name) = field("name = \"").filter(|s| s.starts_with("tree-sitter")) else {
            continue;
        };
        let version = field("version = \"").unwrap();
        let checksum = field("checksum = \"").expect("Tree-sitter crates must be checksum-pinned");
        assert!(
            sources
                .insert(name, format!("{name}@{version}:{checksum}"))
                .is_none(),
            "duplicate grammar {name}"
        );
    }
    let mut runtime = Sha256::new();
    for name in ["tree-sitter", "tree-sitter-language"] {
        runtime.update(&sources[name]);
    }
    println!("cargo:rerun-if-changed=src/symbols/config.rs");
    let builtin = Sha256::digest(include_bytes!("config.rs"));
    println!("cargo:rustc-env=BUILTIN_EXTRACTOR_SHA256={builtin:x}");
    let mut producer = runtime.clone();
    producer.update(b"stable-symbol-signature-v2");
    for source in [
        "src/symbols/ast.rs",
        "src/symbols/grammar.rs",
        "src/symbols/incremental.rs",
        "src/symbols.rs",
    ] {
        println!("cargo:rerun-if-changed={source}");
        producer.update(Sha256::digest(fs::read(source).unwrap()));
    }
    producer.update(builtin);
    for (language, package, query) in [
        ("typescript", "typescript", queries::TYPESCRIPT),
        ("tsx", "typescript", queries::TYPESCRIPT),
        ("javascript", "javascript", queries::JAVASCRIPT),
        ("python", "python", queries::PYTHON),
        ("go", "go", queries::GO),
        ("rust", "rust", queries::RUST),
        ("java", "java", queries::JAVA),
        ("c", "c", queries::C),
        ("cpp", "cpp", queries::CPP),
        ("csharp", "c-sharp", queries::CSHARP),
        ("ruby", "ruby", queries::RUBY),
        ("php", "php", queries::PHP),
        ("swift", "swift", queries::SWIFT),
        ("kotlin", "kotlin-ng", queries::KOTLIN),
        ("gdscript", "gdscript", queries::GDSCRIPT),
    ] {
        let mut hash = runtime.clone();
        hash.update(&sources[format!("tree-sitter-{package}").as_str()]);
        hash.update(language);
        hash.update(query);
        let digest = hash.finalize();
        producer.update(digest);
        println!("cargo:rustc-env=GRAMMAR_{language}={digest:x}");
    }
    println!(
        "cargo:rustc-env=STRUCTURAL_ASSETS_SHA256={:x}",
        producer.finalize()
    );
}
