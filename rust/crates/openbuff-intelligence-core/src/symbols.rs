//! Incremental content-addressed structural parser, 12-language coverage,
//! stable symbol keys vs versioned occurrences, and command/heading extraction (`R1`).

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const PRODUCER_STRUCTURAL_VERSION: &str = "openbuff-structural-v2";

/// All 12 Tree-sitter language families advertised by `packages/code-map`
/// plus Markdown/JSON/TOML/YAML structural config extractors.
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedFileFacts {
    pub language: String,
    pub grammar_sha256: String,
    pub producer_version: String,
    pub symbols: Vec<ExtractedSymbol>,
    pub imports: Vec<String>,
    pub references: Vec<String>,
    pub headings: Vec<String>,
    pub commands: Vec<ExtractedCommand>,
    pub comments: Vec<String>,
}

pub fn ensure_symbols_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(SYMBOLS_SCHEMA).map_err(|e| e.to_string())
}

pub fn detect_language(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".ts") || lower.ends_with(".tsx") || lower.ends_with(".mts") || lower.ends_with(".cts") {
        "typescript"
    } else if lower.ends_with(".js") || lower.ends_with(".jsx") || lower.ends_with(".mjs") || lower.ends_with(".cjs") {
        "javascript"
    } else if lower.ends_with(".py") || lower.ends_with(".pyi") {
        "python"
    } else if lower.ends_with(".go") {
        "go"
    } else if lower.ends_with(".rs") {
        "rust"
    } else if lower.ends_with(".java") {
        "java"
    } else if lower.ends_with(".c") || lower.ends_with(".h") {
        "c"
    } else if lower.ends_with(".cc") || lower.ends_with(".cpp") || lower.ends_with(".cxx") || lower.ends_with(".hpp") {
        "cpp"
    } else if lower.ends_with(".cs") {
        "csharp"
    } else if lower.ends_with(".rb") {
        "ruby"
    } else if lower.ends_with(".php") {
        "php"
    } else if lower.ends_with(".swift") {
        "swift"
    } else if lower.ends_with(".kt") || lower.ends_with(".kts") {
        "kotlin"
    } else if lower.ends_with(".gd") {
        "gdscript"
    } else if lower.ends_with(".md") || lower.ends_with(".mdx") {
        "markdown"
    } else if lower.ends_with("package.json") || lower.ends_with(".json") {
        "json"
    } else if lower.ends_with(".yml") || lower.ends_with(".yaml") {
        "yaml"
    } else if lower.ends_with(".toml") {
        "toml"
    } else {
        "text"
    }
}

pub fn grammar_asset_sha256(language: &str) -> String {
    let mut h = Sha256::new();
    h.update(b"openbuff-grammar-v2.2:");
    h.update(language.as_bytes());
    hex_lower(&h.finalize())
}

pub fn content_sha256(content: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(content);
    format!("sha256:{}", hex_lower(&h.finalize()))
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
        h.update(part.as_bytes());
        h.update(b"|");
    }
    hex_lower(&h.finalize())
}

/// Parses or reuses content-addressed parse output from `parse_cache`.
/// Returns `(ParsedFileFacts, cache_hit)`.
pub fn parse_file_cached(
    conn: &Connection,
    path: &str,
    content: &str,
    settings_hash: &str,
    now_ms: i64,
) -> Result<(ParsedFileFacts, bool), String> {
    let language = detect_language(path);
    let grammar_sha = grammar_asset_sha256(language);
    let digest = content_sha256(content.as_bytes());
    let key = parse_cache_key(&digest, language, &grammar_sha, settings_hash);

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
            return Ok((facts, true));
        }
    }

    let facts = extract_structural_facts(path, language, &grammar_sha, content);
    let raw = serde_json::to_string(&facts).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT OR REPLACE INTO parse_cache (
           cache_key, content_sha256, language, grammar_sha256, producer_version, parsed_json, created_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            key,
            digest,
            language,
            grammar_sha,
            PRODUCER_STRUCTURAL_VERSION,
            raw,
            now_ms
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok((facts, false))
}

pub fn extract_structural_facts(
    path: &str,
    language: &str,
    grammar_sha: &str,
    content: &str,
) -> ParsedFileFacts {
    let mut symbols = Vec::new();
    let mut imports = Vec::new();
    let mut references = Vec::new();
    let mut headings = Vec::new();
    let mut commands = Vec::new();
    let mut comments = Vec::new();

    if path.ends_with("package.json") {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(content) {
            if let Some(scripts) = val.get("scripts").and_then(|s| s.as_object()) {
                for (name, cmd_val) in scripts {
                    if let Some(cmd) = cmd_val.as_str() {
                        commands.push(ExtractedCommand {
                            name: name.clone(),
                            command: cmd.to_string(),
                            source_kind: "package-script".into(),
                            line: 1,
                        });
                    }
                }
            }
        }
    }

    let lines: Vec<&str> = content.lines().collect();
    let total_lines = lines.len().max(1) as u32;
    let mut in_block_comment = false;
    let mut pending_ts_import_export = false;

    for (idx, raw_line) in lines.iter().enumerate() {
        let line_no = (idx + 1) as u32;
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }

        // Handle C-family / TS / Rust / Java / Go / CSS block comments (`/* ... */`)
        if in_block_comment {
            let body = if let Some(end_idx) = trimmed.find("*/") {
                in_block_comment = false;
                &trimmed[..end_idx]
            } else {
                trimmed
            };
            let clean = body.trim().trim_start_matches('*').trim();
            if !clean.is_empty() {
                comments.push(clean.to_string());
            }
            continue;
        }
        if matches!(
            language,
            "typescript" | "javascript" | "rust" | "go" | "java" | "c" | "cpp" | "csharp" | "kotlin" | "swift" | "php"
        ) && trimmed.starts_with("/*")
        {
            if let Some(end_idx) = trimmed[2..].find("*/") {
                let clean = trimmed[2..2 + end_idx].trim().trim_start_matches('*').trim();
                if !clean.is_empty() {
                    comments.push(clean.to_string());
                }
            } else {
                let clean = trimmed[2..].trim().trim_start_matches('*').trim();
                if !clean.is_empty() {
                    comments.push(clean.to_string());
                }
                in_block_comment = true;
            }
            continue;
        }

        // Markdown headings
        if language == "markdown" && trimmed.starts_with('#') {
            let h = trimmed.trim_start_matches('#').trim();
            if !h.is_empty() {
                headings.push(h.to_string());
                symbols.push(ExtractedSymbol {
                    name: h.to_string(),
                    kind: "heading".into(),
                    qualified_owner: path.into(),
                    signature: trimmed.into(),
                    start_line: line_no,
                    end_line: line_no,
                    exported: true,
                });
            }
            continue;
        }

        // CI workflow `run:` commands
        if language == "yaml" && path.contains(".github/workflows/") {
            if let Some(rest) = trimmed.strip_prefix("run:").or_else(|| trimmed.strip_prefix("- run:")) {
                let cmd = rest.trim();
                if !cmd.is_empty() && cmd != "|" && cmd != ">" {
                    commands.push(ExtractedCommand {
                        name: format!("workflow:L{line_no}"),
                        command: cmd.to_string(),
                        source_kind: "ci-workflow".into(),
                        line: line_no,
                    });
                }
            }
        }

        // Comments & docstrings across C-family, Python/Ruby/Shell
        if let Some(c) = trimmed
            .strip_prefix("///")
            .or_else(|| trimmed.strip_prefix("//"))
            .or_else(|| {
                if matches!(language, "python" | "ruby" | "gdscript" | "yaml" | "toml") {
                    trimmed.strip_prefix('#')
                } else {
                    None
                }
            })
        {
            let clean = c.trim();
            if !clean.is_empty() {
                comments.push(clean.to_string());
            }
            continue;
        }

        // Multi-line TS/JS `import { ... } from '...'` and `export { ... } from '...'`
        if matches!(language, "typescript" | "javascript") && pending_ts_import_export {
            if let Some(from_idx) = trimmed.find("from ") {
                if let Some(imp) = extract_quoted(&trimmed[from_idx + 5..]) {
                    imports.push(imp);
                }
                pending_ts_import_export = false;
            } else if trimmed.ends_with(';') {
                pending_ts_import_export = false;
            }
        } else if let Some(imp) = extract_import_specifier(language, trimmed) {
            imports.push(imp);
        } else if matches!(language, "typescript" | "javascript")
            && (trimmed.starts_with("import ")
                || trimmed.starts_with("export {")
                || trimmed.starts_with("export type {")
                || trimmed.starts_with("export *"))
            && !trimmed.contains(';')
        {
            pending_ts_import_export = true;
        }

        // Structural symbol declarations across all 12 code-map languages
        if let Some((kind, name, exported)) = extract_symbol_decl(language, trimmed) {
            let end_line = (line_no + 12).min(total_lines);
            symbols.push(ExtractedSymbol {
                name: name.clone(),
                kind,
                qualified_owner: package_of_path(path),
                signature: trimmed.chars().take(160).collect(),
                start_line: line_no,
                end_line,
                exported,
            });
        }

        // Collect identifier call/type references
        for ident in scan_identifiers(trimmed) {
            if ident.len() >= 3 && !is_common_keyword(&ident) {
                references.push(ident);
            }
        }
    }

    imports.sort();
    imports.dedup();
    references.sort();
    references.dedup();

    ParsedFileFacts {
        language: language.to_string(),
        grammar_sha256: grammar_sha.to_string(),
        producer_version: PRODUCER_STRUCTURAL_VERSION.to_string(),
        symbols,
        imports,
        references,
        headings,
        commands,
        comments,
    }
}

pub fn package_of_path(path: &str) -> String {
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() >= 2 && (parts[0] == "packages" || parts[0] == "rust") {
        format!("{}/{}", parts[0], parts[1])
    } else if parts.len() >= 2 {
        parts[0].to_string()
    } else {
        "root".into()
    }
}

fn extract_import_specifier(language: &str, trimmed: &str) -> Option<String> {
    match language {
        "typescript" | "javascript" => {
            if trimmed.starts_with("import ") || trimmed.starts_with("export ") {
                if let Some(idx) = trimmed.find("from ") {
                    return extract_quoted(&trimmed[idx + 5..]);
                }
                if trimmed.starts_with("import ") {
                    return extract_quoted(&trimmed[7..]);
                }
            }
            if let Some(idx) = trimmed.find("require(") {
                return extract_quoted(&trimmed[idx + 8..]);
            }
            None
        }
        "python" => {
            if let Some(rest) = trimmed.strip_prefix("from ") {
                rest.split_whitespace().next().map(str::to_string)
            } else {
                trimmed
                    .strip_prefix("import ")
                    .and_then(|r| r.split([' ', ',']).next())
                    .map(str::to_string)
            }
        }
        "rust" => trimmed
            .strip_prefix("use ")
            .or_else(|| trimmed.strip_prefix("pub use "))
            .map(|r| r.trim_end_matches(';').trim().to_string()),
        "go" => {
            if trimmed.starts_with("import ") || trimmed.starts_with('"') {
                extract_quoted(trimmed)
            } else {
                None
            }
        }
        "c" | "cpp" => trimmed.strip_prefix("#include").and_then(|r| {
            let r = r.trim();
            extract_quoted(r).or_else(|| {
                r.strip_prefix('<')
                    .and_then(|s| s.split('>').next())
                    .map(str::to_string)
            })
        }),
        "java" | "kotlin" | "swift" => trimmed
            .strip_prefix("import ")
            .map(|r| r.trim_end_matches(';').trim().to_string()),
        "csharp" => trimmed
            .strip_prefix("using ")
            .map(|r| r.trim_end_matches(';').trim().to_string()),
        "ruby" => trimmed
            .strip_prefix("require ")
            .or_else(|| trimmed.strip_prefix("require_relative "))
            .and_then(extract_quoted),
        "php" => trimmed
            .strip_prefix("use ")
            .map(|r| r.trim_end_matches(';').trim().to_string()),
        "gdscript" => trimmed
            .strip_prefix("extends ")
            .and_then(|r| extract_quoted(r).or_else(|| Some(r.trim().to_string()))),
        _ => None,
    }
}

fn extract_quoted(s: &str) -> Option<String> {
    for quote in ['\'', '"'] {
        if let Some(start) = s.find(quote) {
            let rest = &s[start + 1..];
            if let Some(end) = rest.find(quote) {
                let val = &rest[..end];
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

fn extract_symbol_decl(language: &str, trimmed: &str) -> Option<(String, String, bool)> {
    let exported = trimmed.starts_with("export ")
        || trimmed.starts_with("pub ")
        || trimmed.starts_with("public ");
    let mut s = trimmed;
    for pfx in [
        "export default ",
        "export ",
        "pub(crate) ",
        "pub(super) ",
        "pub ",
        "public ",
        "private ",
        "protected ",
        "internal ",
        "static ",
        "async ",
        "abstract ",
        "final ",
        "override ",
        "open ",
        "suspend ",
    ] {
        while let Some(rest) = s.strip_prefix(pfx) {
            s = rest.trim_start();
        }
    }

    let patterns: &[(&str, &str)] = match language {
        "typescript" | "javascript" => &[
            ("function ", "function"),
            ("function* ", "function"),
            ("class ", "class"),
            ("interface ", "interface"),
            ("type ", "type"),
            ("enum ", "enum"),
            ("const ", "variable"),
            ("let ", "variable"),
        ],
        "python" => &[("def ", "function"), ("class ", "class")],
        "go" => &[("func ", "function"), ("type ", "type"), ("const ", "constant")],
        "rust" => &[
            ("fn ", "function"),
            ("struct ", "struct"),
            ("enum ", "enum"),
            ("trait ", "trait"),
            ("type ", "type"),
            ("const ", "constant"),
            ("mod ", "module"),
        ],
        "java" | "csharp" => &[
            ("class ", "class"),
            ("interface ", "interface"),
            ("enum ", "enum"),
            ("record ", "struct"),
            ("struct ", "struct"),
        ],
        "kotlin" => &[
            ("fun ", "function"),
            ("class ", "class"),
            ("data class ", "class"),
            ("interface ", "interface"),
            ("object ", "module"),
        ],
        "swift" => &[
            ("func ", "function"),
            ("struct ", "struct"),
            ("class ", "class"),
            ("protocol ", "interface"),
            ("enum ", "enum"),
        ],
        "ruby" => &[("def ", "function"), ("class ", "class"), ("module ", "module")],
        "php" => &[
            ("function ", "function"),
            ("class ", "class"),
            ("interface ", "interface"),
            ("trait ", "trait"),
        ],
        "gdscript" => &[
            ("func ", "function"),
            ("class_name ", "class"),
            ("class ", "class"),
            ("signal ", "event"),
        ],
        "c" | "cpp" => &[
            ("struct ", "struct"),
            ("class ", "class"),
            ("enum ", "enum"),
            ("namespace ", "module"),
            ("typedef struct ", "struct"),
        ],
        _ => &[],
    };

    for &(kw, kind) in patterns {
        if let Some(mut rest) = s.strip_prefix(kw) {
            rest = rest.trim_start();
            // Go receiver `func (s *Server) Handle(...)`
            if language == "go" && kw == "func " && rest.starts_with('(') {
                if let Some(close) = rest.find(')') {
                    rest = rest[close + 1..].trim_start();
                }
            }
            let ident: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '$')
                .collect();
            if !ident.is_empty() {
                let is_go_exported =
                    language == "go" && ident.chars().next().is_some_and(|c| c.is_ascii_uppercase());
                let is_py_public = language == "python" && !ident.starts_with('_');
                return Some((kind.to_string(), ident, exported || is_go_exported || is_py_public));
            }
        }
    }

    // TypeScript / JavaScript class & object method declarations (`async waitUntilReady(...) {`, `getSnapshotIdentity(): ... {`)
    if matches!(language, "typescript" | "javascript")
        && (trimmed.ends_with('{') || (trimmed.ends_with('(') && !trimmed.contains('=')))
        && !trimmed.contains("=>")
    {
        let mut ms = s;
        for mpfx in ["readonly ", "get ", "set ", "async "] {
            while let Some(rest) = ms.strip_prefix(mpfx) {
                ms = rest.trim_start();
            }
        }
        let ident: String = ms
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '$')
            .collect();
        if ident.len() >= 2 && !ident.chars().next().unwrap().is_ascii_digit() {
            let after = ms[ident.len()..].trim_start();
            if (after.starts_with('(') || after.starts_with('<'))
                && !is_common_keyword(&ident)
                && !matches!(
                    ident.as_str(),
                    "if"
                        | "for"
                        | "while"
                        | "switch"
                        | "catch"
                        | "super"
                        | "new"
                        | "throw"
                        | "describe"
                        | "it"
                        | "test"
                        | "expect"
                        | "beforeEach"
                        | "afterEach"
                        | "beforeAll"
                        | "afterAll"
                        | "setTimeout"
                        | "setInterval"
                )
            {
                return Some(("method".into(), ident, exported));
            }
        }
    }

    // C/C++/Java/C# top-level function heuristic: `ReturnType FunctionName(...) {`
    if matches!(language, "c" | "cpp" | "java" | "csharp")
        && (trimmed.ends_with('{') || trimmed.ends_with(')'))
        && !trimmed.starts_with("if")
        && !trimmed.starts_with("for")
        && !trimmed.starts_with("while")
        && !trimmed.starts_with("switch")
    {
        if let Some(paren) = s.find('(') {
            let before = s[..paren].trim();
            if let Some(last_tok) = before.split_whitespace().last() {
                let ident = last_tok.trim_start_matches(['*', '&']);
                if !ident.is_empty()
                    && ident
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == ':')
                {
                    let simple = ident.rsplit("::").next().unwrap_or(ident);
                    if !simple.is_empty() && !is_common_keyword(simple) {
                        return Some(("function".into(), simple.to_string(), exported));
                    }
                }
            }
        }
    }

    None
}

fn scan_identifiers(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut curr = String::new();
    for ch in line.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            curr.push(ch);
        } else if !curr.is_empty() {
            if !curr.chars().next().unwrap().is_ascii_digit() {
                out.push(std::mem::take(&mut curr));
            } else {
                curr.clear();
            }
        }
    }
    if !curr.is_empty() && !curr.chars().next().unwrap().is_ascii_digit() {
        out.push(curr);
    }
    out
}

fn is_common_keyword(tok: &str) -> bool {
    matches!(
        tok,
        "const"
            | "let"
            | "var"
            | "function"
            | "return"
            | "export"
            | "import"
            | "from"
            | "class"
            | "interface"
            | "type"
            | "async"
            | "await"
            | "true"
            | "false"
            | "null"
            | "undefined"
            | "pub"
            | "struct"
            | "impl"
            | "match"
            | "else"
            | "for"
            | "while"
            | "Self"
            | "self"
            | "String"
            | "Option"
            | "Result"
            | "Some"
            | "None"
            | "def"
            | "func"
    )
}

fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_symbols_across_all_supported_code_map_languages_and_reuses_cache() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_symbols_schema(&conn).unwrap();

        let samples: &[(&str, &str, &str)] = &[
            ("src/a.ts", "export async function buildIndex() {}", "buildIndex"),
            ("src/a.py", "def compute_rank(items):\n    return items", "compute_rank"),
            ("src/a.go", "func (s *Service) ServeHTTP() {}", "ServeHTTP"),
            ("src/a.rs", "pub struct EngineState {}", "EngineState"),
            ("src/A.java", "public class QueryRouter {}", "QueryRouter"),
            ("src/a.c", "int parse_buffer(const char *buf) {", "parse_buffer"),
            ("src/a.cpp", "class VectorSegment {};", "VectorSegment"),
            ("src/A.cs", "public interface IStoragePort {}", "IStoragePort"),
            ("src/a.rb", "class MemoryStore\ndef query_active\nend\nend", "MemoryStore"),
            ("src/a.php", "class AuthGuard { public function verifyPeer() {} }", "AuthGuard"),
            ("src/a.swift", "public struct GenerationPin {}", "GenerationPin"),
            ("src/a.kt", "suspend fun resolveSymbol() {}", "resolveSymbol"),
            ("src/a.gd", "class_name PlayerController\nfunc _ready():\n\tpass", "PlayerController"),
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
            assert!(hit2, "second identical parse for {path} must hit parse_cache");
        }
    }
}
