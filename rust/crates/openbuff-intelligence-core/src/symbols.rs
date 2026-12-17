//! Content-addressed native parsing, symbol identities, commands and headings.

mod ast;
mod config;
mod grammar;
mod incremental;
mod queries;
pub mod workers;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Bump the prefix for changes in extraction semantics. Grammar, runtime and
/// query updates automatically invalidate both parse objects and worktree heads.
pub const PRODUCER_STRUCTURAL_VERSION: &str =
    concat!("openbuff-structural-v3-", env!("STRUCTURAL_ASSETS_SHA256"));

pub const SUPPORTED_CODE_LANGUAGES: &[&str] = &[
    "typescript",
    "javascript",
    "python",
    "go",
    "rust",
    "java",
    "c",
    "cpp",
    "csharp",
    "ruby",
    "php",
    "swift",
    "kotlin",
    "gdscript",
];

pub const SYMBOLS_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS parse_cache (
  cache_key TEXT PRIMARY KEY,
  content_sha256 TEXT NOT NULL,
  language TEXT NOT NULL,
  grammar_sha256 TEXT NOT NULL,
  producer_version TEXT NOT NULL,
  parsed_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS worktree_files (
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  path TEXT NOT NULL,
  language TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  byte_len INTEGER NOT NULL,
  mtime_ns INTEGER NOT NULL,
  parsed_json TEXT NOT NULL,
  PRIMARY KEY (repository_id, worktree_id, path)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS symbol_occurrences (
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  stable_key TEXT NOT NULL,
  symbol_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  content_digest TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  producer TEXT NOT NULL,
  confidence REAL NOT NULL,
  PRIMARY KEY (repository_id, worktree_id, path, stable_key, start_line)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_symbol_name
  ON symbol_occurrences (repository_id, worktree_id, symbol_name);
CREATE INDEX IF NOT EXISTS idx_symbol_stable_key
  ON symbol_occurrences (repository_id, worktree_id, stable_key);
";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StableSymbolKey {
    pub repository_id: String,
    pub language: String,
    pub package: String,
    pub qualified_owner: String,
    pub normalized_signature: String,
    pub disambiguator: u32,
}

impl StableSymbolKey {
    pub fn canonical_id(&self) -> String {
        format!(
            "{}::{}::{}::{}::{}#{}",
            self.repository_id,
            self.language,
            self.package,
            self.qualified_owner,
            self.normalized_signature,
            self.disambiguator
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedSymbol {
    pub name: String,
    pub kind: String,
    pub qualified_owner: String,
    pub signature: String,
    pub start_line: u32,
    pub end_line: u32,
    pub exported: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedCommand {
    pub name: String,
    pub command: String,
    pub source_kind: String,
    pub line: u32,
}

#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ParseStatus {
    #[default]
    Unsupported,
    Builtin,
    Parsed,
    Recovered,
    GrammarUnavailable,
    QueryUnavailable,
    ParseFailed,
    QueryLimit,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedFileFacts {
    pub language: String,
    pub grammar_sha256: String,
    pub producer_version: String,
    #[serde(default)]
    pub parse_status: ParseStatus,
    pub symbols: Vec<ExtractedSymbol>,
    pub imports: Vec<String>,
    pub references: Vec<String>,
    pub headings: Vec<String>,
    pub commands: Vec<ExtractedCommand>,
    pub comments: Vec<String>,
}

pub fn ensure_symbols_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(SYMBOLS_SCHEMA)
        .map_err(|e| e.to_string())
}

pub fn detect_language(path: &str) -> &'static str {
    let Some((_, extension)) = path.rsplit_once('.') else {
        return "text";
    };
    match extension.to_ascii_lowercase().as_str() {
        "ts" | "tsx" | "mts" | "cts" => "typescript",
        "js" | "jsx" | "mjs" | "cjs" => "javascript",
        "py" | "pyi" => "python",
        "go" => "go",
        "rs" => "rust",
        "java" => "java",
        "c" | "h" => "c",
        "cc" | "cpp" | "cxx" | "hh" | "hpp" | "hxx" => "cpp",
        "cs" => "csharp",
        "rb" => "ruby",
        "php" => "php",
        "swift" => "swift",
        "kt" | "kts" => "kotlin",
        "gd" => "gdscript",
        "md" | "mdx" => "markdown",
        "json" => "json",
        "yml" | "yaml" => "yaml",
        "toml" => "toml",
        _ => "text",
    }
}

fn dialect<'a>(path: &str, language: &'a str) -> &'a str {
    if language == "typescript"
        && path
            .rsplit('.')
            .next()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("tsx"))
    {
        "tsx"
    } else {
        language
    }
}

pub fn grammar_asset_sha256(language: &str) -> String {
    grammar::lookup(language).map_or_else(
        || env!("BUILTIN_EXTRACTOR_SHA256").to_owned(),
        |grammar| grammar.digest.to_owned(),
    )
}

pub fn content_sha256(content: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(content))
}

pub fn parse_cache_key(
    content_digest: &str,
    language: &str,
    grammar_sha256: &str,
    settings_hash: &str,
) -> String {
    let mut h = Sha256::new();
    for part in [
        content_digest,
        language,
        grammar_sha256,
        settings_hash,
        PRODUCER_STRUCTURAL_VERSION,
    ] {
        h.update((part.len() as u64).to_le_bytes());
        h.update(part.as_bytes());
    }
    format!("{:x}", h.finalize())
}

/// A path-independent cache object, computed without a publication transaction.
#[derive(Clone, Serialize, Deserialize)]
pub struct ParseCacheEntry {
    key: String,
    digest: String,
    pub facts: ParsedFileFacts,
}
impl ParseCacheEntry {
    pub fn for_path(&self, path: &str) -> ParsedFileFacts {
        self.facts.clone().for_path(path)
    }
    pub fn install(&self, conn: &Connection, now_ms: i64) -> Result<(), String> {
        conn.execute(
            "INSERT OR REPLACE INTO parse_cache (cache_key,content_sha256,language,grammar_sha256,producer_version,parsed_json,created_at_ms) VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![self.key,self.digest,self.facts.language,self.facts.grammar_sha256,PRODUCER_STRUCTURAL_VERSION,
                serde_json::to_string(&self.facts).map_err(|e|e.to_string())?,now_ms],
        ).map_err(|e|e.to_string())?;
        Ok(())
    }
}
pub fn lookup_file_cached(
    conn: &Connection,
    path: &str,
    content: &str,
    settings: &str,
) -> Result<Option<ParseCacheEntry>, String> {
    crate::control::checkpoint()?;
    let language = detect_language(path);
    let grammar = grammar_asset_sha256(dialect(path, language));
    let digest = content_sha256(content.as_bytes());
    let key = parse_cache_key(&digest, language, &grammar, settings);
    let raw: Option<String> = conn
        .query_row(
            "SELECT parsed_json FROM parse_cache WHERE cache_key=?1",
            [&key],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(raw
        .and_then(|raw| serde_json::from_str::<ParsedFileFacts>(&raw).ok())
        .filter(|f| {
            f.language == language
                && f.grammar_sha256 == grammar
                && f.producer_version == PRODUCER_STRUCTURAL_VERSION
        })
        .map(|facts| ParseCacheEntry { key, digest, facts }))
}
pub fn compute_file(
    conn: &Connection,
    path: &str,
    content: &str,
    settings: &str,
) -> Result<ParseCacheEntry, String> {
    crate::control::checkpoint()?;
    let language = detect_language(path);
    let id = dialect(path, language);
    let grammar = grammar_asset_sha256(id);
    let digest = content_sha256(content.as_bytes());
    let key = parse_cache_key(&digest, language, &grammar, settings);
    let slot = incremental::for_file(conn, path, settings, &grammar);
    let facts = parse(language, id, content, slot);
    crate::control::checkpoint()?;
    Ok(ParseCacheEntry { key, digest, facts })
}

/// Only store path-independent data. Apply ownership on both hits and misses.
pub fn parse_file_cached(
    conn: &Connection,
    path: &str,
    content: &str,
    settings_hash: &str,
    now_ms: i64,
) -> Result<(ParsedFileFacts, bool), String> {
    let language = detect_language(path);
    let id = dialect(path, language);
    let grammar_sha = grammar_asset_sha256(id);
    let digest = content_sha256(content.as_bytes());
    let key = parse_cache_key(&digest, language, &grammar_sha, settings_hash);
    // Retire the last scope's trees even on a durable fact hit.
    let slot = incremental::for_file(conn, path, settings_hash, &grammar_sha);
    if let Some(raw) = conn
        .query_row(
            "SELECT parsed_json FROM parse_cache WHERE cache_key=?1",
            params![key],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
    {
        if let Ok(facts) = serde_json::from_str::<ParsedFileFacts>(&raw) {
            if facts.language == language
                && facts.grammar_sha256 == grammar_sha
                && facts.producer_version == PRODUCER_STRUCTURAL_VERSION
            {
                return Ok((facts.for_path(path), true));
            }
        }
    }

    let facts = parse(language, id, content, slot);
    let raw = serde_json::to_string(&facts).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT OR REPLACE INTO parse_cache (
           cache_key, content_sha256, language, grammar_sha256, producer_version, parsed_json, created_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![key, digest, language, grammar_sha, PRODUCER_STRUCTURAL_VERSION, raw, now_ms],
    )
    .map_err(|e| e.to_string())?;
    Ok((facts.for_path(path), false))
}

/// Overlay callers historically pass a producer label in the third argument.
/// The fingerprint always describes the actual loaded assets.
pub fn extract_structural_facts(
    path: &str,
    language: &str,
    _grammar_sha: &str,
    content: &str,
) -> ParsedFileFacts {
    // Drafts and live overlays never read or populate the connection's trees.
    parse(language, dialect(path, language), content, None).for_path(path)
}

fn parse(
    language: &str,
    id: &str,
    content: &str,
    slot: Option<incremental::FileSlot<'_>>,
) -> ParsedFileFacts {
    let mut facts = ParsedFileFacts {
        language: language.to_owned(),
        grammar_sha256: grammar_asset_sha256(id),
        producer_version: PRODUCER_STRUCTURAL_VERSION.to_owned(),
        ..Default::default()
    };
    facts.parse_status = match grammar::lookup(id) {
        Some(grammar) => ast::extract(grammar, content, &mut facts, slot),
        None => config::extract(content, &mut facts),
    };
    facts
}

impl ParsedFileFacts {
    fn for_path(mut self, path: &str) -> Self {
        let path = path.replace('\\', "/");
        let package = package_of_path(&path);
        for sym in &mut self.symbols {
            sym.qualified_owner = if sym.kind == "heading" {
                path.clone()
            } else if sym.qualified_owner.is_empty() {
                package.clone()
            } else {
                format!("{package}::{}", sym.qualified_owner)
            };
        }
        if (self.language == "json" && path.rsplit('/').next() != Some("package.json"))
            || (self.language == "yaml"
                && !path.starts_with(".github/workflows/")
                && !path.contains("/.github/workflows/"))
        {
            self.commands.clear();
        }
        self
    }
}

pub fn package_of_path(path: &str) -> String {
    match path.split_once('/') {
        Some((base @ ("packages" | "rust"), rest)) => {
            format!("{base}/{}", rest.split('/').next().unwrap_or_default())
        }
        Some((base, _)) => base.to_owned(),
        None => "root".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_symbols_across_all_supported_code_map_languages_and_reuses_cache() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_symbols_schema(&conn).unwrap();

        let samples: &[(&str, &str, &str)] = &[
            (
                "src/a.ts",
                "export async function buildIndex() {}",
                "buildIndex",
            ),
            (
                "src/a.py",
                "def compute_rank(items):\n    return items",
                "compute_rank",
            ),
            ("src/a.go", "func (s *Service) ServeHTTP() {}", "ServeHTTP"),
            ("src/a.rs", "pub struct EngineState {}", "EngineState"),
            ("src/A.java", "public class QueryRouter {}", "QueryRouter"),
            (
                "src/a.c",
                "int parse_buffer(const char *buf) {",
                "parse_buffer",
            ),
            ("src/a.cpp", "class VectorSegment {};", "VectorSegment"),
            (
                "src/A.cs",
                "public interface IStoragePort {}",
                "IStoragePort",
            ),
            (
                "src/a.rb",
                "class MemoryStore\ndef query_active\nend\nend",
                "MemoryStore",
            ),
            (
                "src/a.php",
                "class AuthGuard { public function verifyPeer() {} }",
                "AuthGuard",
            ),
            (
                "src/a.swift",
                "public struct GenerationPin {}",
                "GenerationPin",
            ),
            (
                "src/a.kt",
                "suspend fun resolveSymbol() {}",
                "resolveSymbol",
            ),
            (
                "src/a.gd",
                "class_name PlayerController\nfunc _ready():\n\tpass",
                "PlayerController",
            ),
        ];

        for &(path, src, expected_sym) in samples {
            let (facts, hit1) = parse_file_cached(&conn, path, src, "default", 1000).unwrap();
            assert!(!hit1, "first parse for {path} should populate cache");
            assert!(
                facts.symbols.iter().any(|s| s.name == expected_sym),
                "expected {expected_sym} in {path}, got {:?}",
                facts.symbols
            );
            let (_facts2, hit2) = parse_file_cached(&conn, path, src, "default", 1001).unwrap();
            assert!(
                hit2,
                "second identical parse for {path} must hit parse_cache"
            );
        }
    }
}
