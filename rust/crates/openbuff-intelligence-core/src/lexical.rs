//! Persistent incremental lexical candidate engine (`R2`):
//! - Uses SQLite FTS5 (`bm25()`) with code-aware tokenization splitting
//!   `camelCase`, `PascalCase`, `snake_case`, `kebab-case`, paths/extensions,
//!   symbols, comments/docstrings, and package/CI commands.
//! - Supports O(1-file) incremental upsert and delete without rebuilding corpus.

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub const LEXICAL_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS lexical_docids (
  docid INTEGER PRIMARY KEY AUTOINCREMENT,
  repository_id TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  path TEXT NOT NULL,
  symbol_tokens TEXT NOT NULL DEFAULT '',
  comment_tokens TEXT NOT NULL DEFAULT '',
  UNIQUE(repository_id, worktree_id, path)
);

CREATE VIRTUAL TABLE IF NOT EXISTS lexical_meta_fts USING fts5(
  path_tokens,
  symbol_tokens,
  comment_tokens,
  command_tokens,
  tokenize = 'porter unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS lexical_body_fts USING fts5(
  body_tokens,
  tokenize = 'porter unicode61'
);
";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LexicalCandidate {
    pub path: String,
    pub bm25_score: f64,
}

pub fn ensure_lexical_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(LEXICAL_SCHEMA).map_err(|e| e.to_string())?;
    let _ = conn.execute(
        "ALTER TABLE lexical_docids ADD COLUMN symbol_tokens TEXT NOT NULL DEFAULT ''",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE lexical_docids ADD COLUMN comment_tokens TEXT NOT NULL DEFAULT ''",
        [],
    );
    let _ = conn.execute(
        "INSERT INTO lexical_meta_fts(lexical_meta_fts, rank) VALUES('rank', 'bm25(4.0, 5.0, 1.4, 3.0)')",
        [],
    );
    let _ = conn.execute(
        "INSERT INTO lexical_body_fts(lexical_body_fts, rank) VALUES('rank', 'bm25(1.0)')",
        [],
    );
    Ok(())
}

pub fn optimize_lexical(conn: &Connection) -> Result<(), String> {
    conn.execute(
        "INSERT INTO lexical_meta_fts(lexical_meta_fts) VALUES('optimize')",
        [],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO lexical_body_fts(lexical_body_fts) VALUES('optimize')",
        [],
    )
    .map(|_| ())
    .map_err(|e| e.to_string())
}

/// Code-aware tokenizer splitting identifiers (`camelCase`, `PascalCase`,
/// `snake_case`, `kebab-case`, `HTTPServer` -> `http server httpserver`),
/// paths, extensions, and symbols into normalized search terms.
pub fn tokenize_code_text(text: &str) -> Vec<String> {
    let mut terms = Vec::new();
    let mut raw_word = String::new();

    let flush_word = |word: &str, out: &mut Vec<String>| {
        if word.is_empty() {
            return;
        }
        let lower_full = word.to_ascii_lowercase();
        if lower_full.len() >= 2 && lower_full.len() <= 96 {
            out.push(lower_full);
        }
        // Split camelCase / PascalCase / acronym transitions (`XMLHttpRequest` -> `xml`, `http`, `request`)
        let chars: Vec<char> = word.chars().collect();
        let mut sub = String::new();
        for i in 0..chars.len() {
            let c = chars[i];
            if c == '_' || c == '-' || c == '.' || c == '/' {
                if sub.len() >= 2 {
                    out.push(sub.to_ascii_lowercase());
                }
                sub.clear();
                continue;
            }
            let boundary = if i > 0 && c.is_ascii_uppercase() {
                let prev_lower = chars[i - 1].is_ascii_lowercase() || chars[i - 1].is_ascii_digit();
                let next_lower = i + 1 < chars.len() && chars[i + 1].is_ascii_lowercase();
                prev_lower || (chars[i - 1].is_ascii_uppercase() && next_lower)
            } else {
                false
            };
            if boundary && !sub.is_empty() {
                if sub.len() >= 2 {
                    out.push(sub.to_ascii_lowercase());
                }
                sub.clear();
            }
            sub.push(c);
        }
        if sub.len() >= 2 {
            let s = sub.to_ascii_lowercase();
            if out.last() != Some(&s) {
                out.push(s);
            }
        }
    };

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || ch == '/' || ch == '.' {
            raw_word.push(ch);
            if raw_word.len() > 256 {
                flush_word(&raw_word, &mut terms);
                raw_word.clear();
            }
        } else {
            flush_word(&raw_word, &mut terms);
            raw_word.clear();
        }
    }
    flush_word(&raw_word, &mut terms);
    terms
}

#[allow(clippy::too_many_arguments)]
pub fn upsert_file_lexical(
    conn: &Connection,
    repository_id: &str,
    worktree_id: &str,
    path: &str,
    symbols: &[String],
    body: &str,
    comments: &[String],
    commands: &[String],
) -> Result<(), String> {
    delete_file_lexical(conn, repository_id, worktree_id, path)?;
    let mut path_tok_vec = tokenize_code_text(path);
    let file_stem = path
        .rsplit('/')
        .next()
        .unwrap_or(path)
        .split_once('.')
        .map(|(s, _)| s)
        .unwrap_or(path);
    let stem_alnum: String = file_stem
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if stem_alnum.len() >= 4 {
        path_tok_vec.push(stem_alnum);
    }
    let path_toks = path_tok_vec.join(" ");
    let sym_tok_vec = tokenize_code_text(&symbols.join(" "));
    let sym_toks = sym_tok_vec.join(" ");
    const BODY_SYNTAX_NOISE: &[&str] = &[
        "const", "let", "var", "return", "import", "export", "from", "async", "await", "true",
        "false", "null", "undefined", "this", "the", "and", "for", "with", "that",
    ];
    let mut body_tf: std::collections::BTreeMap<String, u8> = std::collections::BTreeMap::new();
    let mut capped_body = Vec::new();
    for tok in tokenize_code_text(body) {
        if BODY_SYNTAX_NOISE.contains(&tok.as_str()) {
            continue;
        }
        let count = body_tf.entry(tok.clone()).or_insert(0);
        if *count < 2 {
            *count += 1;
            capped_body.push(tok);
        }
    }
    let body_toks = capped_body.join(" ");
    let comment_tok_vec = tokenize_code_text(&comments.join(" "));
    let comment_unique: Vec<String> = comment_tok_vec
        .into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .take(120)
        .collect();
    let comment_toks = comment_unique.join(" ");
    let command_toks = tokenize_code_text(&commands.join(" ")).join(" ");

    let sym_meta: String = sym_tok_vec
        .into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .take(256)
        .collect::<Vec<_>>()
        .join(" ");
    let comment_meta = comment_toks.clone();

    conn.execute(
        "INSERT INTO lexical_docids (repository_id, worktree_id, path, symbol_tokens, comment_tokens)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![repository_id, worktree_id, path, sym_meta, comment_meta],
    )
    .map_err(|e| e.to_string())?;
    let docid = conn.last_insert_rowid();

    conn.execute(
        "INSERT INTO lexical_meta_fts (
           rowid, path_tokens, symbol_tokens, comment_tokens, command_tokens
         ) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![docid, path_toks, sym_toks, comment_toks, command_toks],
    )
    .map_err(|e| e.to_string())?;

    conn.execute(
        "INSERT INTO lexical_body_fts (rowid, body_tokens) VALUES (?1, ?2)",
        params![docid, body_toks],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn delete_file_lexical(
    conn: &Connection,
    repository_id: &str,
    worktree_id: &str,
    path: &str,
) -> Result<(), String> {
    let existing_docid: Option<i64> = conn
        .query_row(
            "SELECT docid FROM lexical_docids WHERE repository_id=?1 AND worktree_id=?2 AND path=?3",
            params![repository_id, worktree_id, path],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(docid) = existing_docid {
        conn.execute("DELETE FROM lexical_meta_fts WHERE rowid=?1", params![docid])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM lexical_body_fts WHERE rowid=?1", params![docid])
            .map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM lexical_docids WHERE docid=?1", params![docid])
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn search_lexical(
    conn: &Connection,
    repository_id: &str,
    worktree_id: &str,
    query: &str,
    limit: usize,
) -> Result<Vec<LexicalCandidate>, String> {
    const STOPWORDS: &[&str] = &[
        "in", "to", "of", "on", "by", "at", "is", "it", "or", "an", "as", "be", "do", "if", "no",
        "so", "up", "we", "how", "the", "and", "for", "are", "with", "from", "that", "this",
        "what", "when", "where", "does", "then", "than", "into", "also", "only", "each", "more",
        "most", "some", "such", "very", "will", "just", "over",
    ];
    let raw_tokens: Vec<String> = tokenize_code_text(query)
        .into_iter()
        .filter(|tok| tok.chars().all(|c| c.is_ascii_alphanumeric()) && tok.len() >= 2)
        .collect();
    if raw_tokens.is_empty() {
        return Ok(Vec::new());
    }
    let non_stop: Vec<String> = raw_tokens
        .iter()
        .filter(|t| !STOPWORDS.contains(&t.as_str()))
        .cloned()
        .collect();
    let candidate_terms: Vec<String> = if non_stop.is_empty() {
        raw_tokens
    } else {
        non_stop
    };
    let mut seen_terms = BTreeSet::new();
    let mut unique_terms: Vec<String> = Vec::new();
    for tok in candidate_terms {
        if seen_terms.insert(tok.clone()) {
            unique_terms.push(tok);
            if unique_terms.len() >= 24 {
                break;
            }
        }
    }

    // Track compound identifier tokens (camelCase/PascalCase/snake_case in raw query)
    let mut explicit_compounds = BTreeSet::new();
    let mut compound_terms = BTreeSet::new();
    for word in query.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-') {
        if word.len() >= 6
            && (word.chars().any(|c| c.is_ascii_uppercase())
                || word.contains('_')
                || word.contains('-'))
        {
            let cleaned: String = word
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .map(|c| c.to_ascii_lowercase())
                .collect();
            if cleaned.len() >= 4 {
                explicit_compounds.insert(cleaned.clone());
                compound_terms.insert(cleaned);
            }
        }
    }

    // Also synthesize standard code-identifier abbreviations (`maximum` -> `max`,
    // `configuration` -> `config`, `parameters` -> `params`, `directory` -> `dir`, etc.)
    // and adjacent joined compounds (`query` + `index` -> `queryindex`, `max` + `files` -> `maxfiles`)
    // so natural-language developer queries match camelCase/PascalCase symbols and filenames!
    let code_abbrev = |w: &str| -> Option<&'static str> {
        match w {
            "maximum" => Some("max"),
            "minimum" => Some("min"),
            "configuration" | "configure" => Some("config"),
            "parameters" | "parameter" => Some("params"),
            "directory" | "directories" => Some("dir"),
            "repository" | "repositories" => Some("repo"),
            "environment" => Some("env"),
            "authentication" => Some("auth"),
            _ => None,
        }
    };
    let mut joined_compounds = Vec::new();
    let plain_words: Vec<String> = query
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| w.len() >= 2)
        .map(|w| w.to_ascii_lowercase())
        .filter(|w| !STOPWORDS.contains(&w.as_str()))
        .take(12)
        .collect();
    for w in &plain_words {
        if let Some(ab) = code_abbrev(w) {
            if seen_terms.insert(ab.to_string()) && unique_terms.len() < 32 {
                unique_terms.push(ab.to_string());
            }
        }
    }
    for i in 0..plain_words.len() {
        if i + 1 < plain_words.len() {
            let w0 = plain_words[i].as_str();
            let w1 = plain_words[i + 1].as_str();
            for a0 in [Some(w0), code_abbrev(w0)].into_iter().flatten() {
                for a1 in [Some(w1), code_abbrev(w1)].into_iter().flatten() {
                    let pair = format!("{a0}{a1}");
                    if pair.len() >= 6 && pair.len() <= 64 {
                        compound_terms.insert(pair.clone());
                        if seen_terms.insert(pair.clone()) {
                            joined_compounds.push(pair);
                        }
                    }
                }
            }
        }
        if i + 2 < plain_words.len() {
            let tri = format!("{}{}{}", plain_words[i], plain_words[i + 1], plain_words[i + 2]);
            if tri.len() >= 9 && tri.len() <= 64 {
                compound_terms.insert(tri.clone());
                if seen_terms.insert(tri.clone()) {
                    joined_compounds.push(tri);
                }
            }
        }
    }
    for jc in joined_compounds {
        if unique_terms.len() < 20 {
            unique_terms.push(jc);
        }
    }

    let mut exact_terms = BTreeSet::new();
    let mut prefix_terms = BTreeSet::new();
    for tok in &unique_terms {
        exact_terms.insert(format!("\"{tok}\""));
        if tok.len() >= 4 {
            prefix_terms.insert(format!("\"{tok}\"*"));
        } else {
            prefix_terms.insert(format!("\"{tok}\""));
        }
    }
    if exact_terms.is_empty() {
        return Ok(Vec::new());
    }
    let exact_vec: Vec<String> = exact_terms.into_iter().collect();
    let prefix_vec: Vec<String> = prefix_terms.into_iter().collect();
    let cap = limit.clamp(1, 200) as i64;
    let pool_cap = (cap * 3 / 2).clamp(40, 120);

    // O(log N) endpoint check on `UNIQUE(repository_id, worktree_id, path)` B-tree (never scans 3,395 rows!)
    let first_scope: Option<(String, String)> = conn
        .prepare_cached(
            "SELECT repository_id, worktree_id FROM lexical_docids
             ORDER BY repository_id ASC, worktree_id ASC LIMIT 1",
        )
        .ok()
        .and_then(|mut s| s.query_row([], |r| Ok((r.get(0)?, r.get(1)?))).optional().ok())
        .flatten();
    let last_scope: Option<(String, String)> = conn
        .prepare_cached(
            "SELECT repository_id, worktree_id FROM lexical_docids
             ORDER BY repository_id DESC, worktree_id DESC LIMIT 1",
        )
        .ok()
        .and_then(|mut s| s.query_row([], |r| Ok((r.get(0)?, r.get(1)?))).optional().ok())
        .flatten();
    let single_worktree = match (first_scope, last_scope) {
        (Some((r0, w0)), Some((r1, w1))) => {
            r0 == repository_id && w0 == worktree_id && r1 == repository_id && w1 == worktree_id
        }
        _ => true,
    };

    // Pure single-table FTS5 queries with ZERO SQLite JOINs so SQLite never flattens or nested-loop scans `lexical_docids`!
    let doc_cache: std::cell::RefCell<
        std::collections::BTreeMap<i64, Option<(String, String, String)>>,
    > = std::cell::RefCell::new(std::collections::BTreeMap::new());

    let resolve_docid = |docid: i64| -> Option<(String, String, String)> {
        if let Some(cached) = doc_cache.borrow().get(&docid) {
            return cached.clone();
        }
        let resolved = conn
            .prepare_cached(
                "SELECT repository_id, worktree_id, path, symbol_tokens, comment_tokens
                 FROM lexical_docids WHERE docid = ?1",
            )
            .ok()
            .and_then(|mut stmt| {
                stmt.query_row(params![docid], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                    ))
                })
                .ok()
            })
            .filter(|(repo, wt, _, _, _)| repo == repository_id && wt == worktree_id)
            .map(|(_, _, p, sym, com)| (p, sym, com));
        doc_cache.borrow_mut().insert(docid, resolved.clone());
        resolved
    };

    let fetch_scale: i64 = if single_worktree { 1 } else { 4 };

    let run_meta_fts = |expr: &str, max_rows: i64| -> Result<Vec<(i64, LexicalCandidate)>, String> {
        let mut stmt = conn
            .prepare_cached(
                "SELECT rowid, -rank
                 FROM lexical_meta_fts
                 WHERE lexical_meta_fts MATCH ?1
                 ORDER BY rank
                 LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let raw_rows: Vec<(i64, f64)> = stmt
            .query_map(params![expr, max_rows.saturating_mul(fetch_scale)], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, f64>(1)?.max(0.0)))
            })
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        let mut res = Vec::with_capacity(raw_rows.len().min(max_rows as usize));
        for (docid, bm25_score) in raw_rows {
            if let Some((path, _, _)) = resolve_docid(docid) {
                res.push((docid, LexicalCandidate { path, bm25_score }));
                if res.len() >= max_rows as usize {
                    break;
                }
            }
        }
        Ok(res)
    };

    let run_body_fts = |expr: &str, max_rows: i64| -> Result<Vec<(i64, LexicalCandidate)>, String> {
        let mut stmt = conn
            .prepare_cached(
                "SELECT rowid, -rank
                 FROM lexical_body_fts
                 WHERE lexical_body_fts MATCH ?1
                 ORDER BY rank
                 LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let raw_rows: Vec<(i64, f64)> = stmt
            .query_map(params![expr, max_rows.saturating_mul(fetch_scale)], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, f64>(1)?.max(0.0)))
            })
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        let mut res = Vec::with_capacity(raw_rows.len().min(max_rows as usize));
        for (docid, bm25_score) in raw_rows {
            if let Some((path, _, _)) = resolve_docid(docid) {
                res.push((docid, LexicalCandidate { path, bm25_score }));
                if res.len() >= max_rows as usize {
                    break;
                }
            }
        }
        Ok(res)
    };

    let or_expr = exact_vec.join(" OR ");
    let mut out_with_docids: Vec<(i64, LexicalCandidate)> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut cooccur_bonuses: std::collections::BTreeMap<String, f64> =
        std::collections::BTreeMap::new();

    // 1. Sub-millisecond full-term search across `lexical_meta_fts` (`path`, `symbol`, `comment`, `command`)
    for (docid, hit) in run_meta_fts(&or_expr, cap)? {
        if seen.insert(hit.path.clone()) {
            out_with_docids.push((docid, hit));
        }
    }

    // 2. Bounded body search: multi-term `AND` co-occurrence pairs + top <= 3 rare/compound terms
    // (never scanning 30 generic single-term body posting lists unless metadata+pair hits are sparse!)
    if plain_words.len() <= 1 && exact_vec.len() <= 3 {
        for (docid, hit) in run_body_fts(&or_expr, pool_cap)? {
            if seen.insert(hit.path.clone()) {
                out_with_docids.push((docid, hit));
            }
        }
    } else {
        if plain_words.len() >= 2 {
            let win_words: Vec<&str> = plain_words.iter().take(6).map(String::as_str).collect();
            let mut pair_clauses = Vec::new();
            if win_words.len() >= 3 {
                let all_and: Vec<String> = win_words
                    .iter()
                    .take(5)
                    .map(|w| format!("\"{w}\""))
                    .collect();
                pair_clauses.push(format!("({})", all_and.join(" AND ")));
            }
            for i in 0..win_words.len() {
                for step in 1..=2 {
                    if i + step < win_words.len() && win_words[i] != win_words[i + step] {
                        pair_clauses.push(format!(
                            "(\"{}\" AND \"{}\")",
                            win_words[i],
                            win_words[i + step]
                        ));
                        if pair_clauses.len() >= 9 {
                            break;
                        }
                    }
                }
                if pair_clauses.len() >= 9 {
                    break;
                }
            }
            if !pair_clauses.is_empty() {
                if let Ok(pair_hits) = run_body_fts(&pair_clauses.join(" OR "), cap) {
                    for (idx, (docid, hit)) in pair_hits.into_iter().enumerate() {
                        let bonus = if idx < 5 { 12.0 } else { 7.0 };
                        cooccur_bonuses
                            .entry(hit.path.clone())
                            .and_modify(|v| *v = (*v).max(bonus))
                            .or_insert(bonus);
                        if seen.insert(hit.path.clone()) {
                            out_with_docids.push((docid, hit));
                        }
                    }
                }
            }
        }

        const COMMON_BODY_WORDS: &[&str] = &[
            "openbuff",
            "packages",
            "function",
            "functions",
            "interface",
            "component",
            "components",
            "repository",
            "intelligence",
            "memory",
            "config",
            "status",
            "string",
            "result",
            "results",
        ];
        let mut rare_body_terms: Vec<String> = explicit_compounds
            .iter()
            .take(3)
            .map(|c| format!("\"{c}\""))
            .collect();
        let mut long_words: Vec<&str> = plain_words
            .iter()
            .map(String::as_str)
            .filter(|w| w.len() >= 6 && !COMMON_BODY_WORDS.contains(w))
            .collect();
        long_words.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        for w in long_words {
            if rare_body_terms.len() >= 3 {
                break;
            }
            let q = format!("\"{w}\"");
            if !rare_body_terms.contains(&q) {
                rare_body_terms.push(q);
            }
        }
        if !rare_body_terms.is_empty() {
            for (docid, hit) in run_body_fts(&rare_body_terms.join(" OR "), 40)? {
                if seen.insert(hit.path.clone()) {
                    out_with_docids.push((docid, hit));
                }
            }
        }

        if out_with_docids.len() < 12 {
            for (docid, hit) in run_body_fts(&or_expr, cap)? {
                if seen.insert(hit.path.clone()) {
                    out_with_docids.push((docid, hit));
                }
            }
        }
    }

    out_with_docids.truncate(120);
    let mut out: Vec<LexicalCandidate> = Vec::with_capacity(out_with_docids.len());
    if !out_with_docids.is_empty() {
        // Space-padded flat token buffers (`" tok1 tok2 "`) avoid 18,000 String allocations and BTreeSet scans!
        let mut pool_meta: Vec<(String, String, String)> =
            Vec::with_capacity(out_with_docids.len());
        for (docid, hit) in out_with_docids {
            let (_, sym_str, com_str) = resolve_docid(docid).unwrap_or_default();
            let sym_pad = if sym_str.is_empty() {
                String::new()
            } else {
                format!(" {sym_str} ")
            };
            let com_pad = if com_str.is_empty() {
                String::new()
            } else {
                format!(" {com_str} ")
            };
            pool_meta.push((hit.path.to_ascii_lowercase(), sym_pad, com_pad));
            out.push(hit);
        }

        // Compute pool-relative IDF so generic terms (`index`, `store`, `query`, `test`) do not drown out specific symbols!
        let light_stem = |w: &str| -> String {
            if w.len() >= 5 && w.ends_with("ies") {
                return format!("{}y", &w[..w.len() - 3]);
            }
            for suffix in ["ing", "ers", "ed", "er", "es", "s"] {
                if w.len() >= suffix.len() + 3 && w.ends_with(suffix) {
                    let base = &w[..w.len() - suffix.len()];
                    if suffix == "s" && base.ends_with('s') {
                        continue;
                    }
                    return base.to_string();
                }
            }
            w.to_string()
        };
        let pool_n = pool_meta.len() as f64;
        let mut term_weights: Vec<(&str, String, String, String, f64)> =
            Vec::with_capacity(unique_terms.len());
        for term in &unique_terms {
            let t = term.as_str();
            let t_spaced = format!(" {t} ");
            let t_stem = light_stem(t);
            let t_stem_spaced = format!(" {t_stem} ");
            let mut df = 0usize;
            for (p_low, sym_pad, com_pad) in &pool_meta {
                if p_low.contains(t)
                    || sym_pad.contains(&t_spaced)
                    || com_pad.contains(&t_spaced)
                    || (t_stem.len() >= 4
                        && (p_low.contains(&t_stem) || sym_pad.contains(&t_stem_spaced)))
                {
                    df += 1;
                }
            }
            let mut idf = ((pool_n + 1.0) / (df as f64 + 1.0)).ln() + 1.0;
            if compound_terms.contains(t) || t.len() >= 9 {
                idf *= 1.6;
            }
            term_weights.push((t, t_spaced, t_stem, t_stem_spaced, idf));
        }

        let q_lower = query.to_ascii_lowercase();
        let wants_test = q_lower.contains("test") || q_lower.contains("spec");
        let wants_fixture = q_lower.contains("fixture");
        let wants_session =
            q_lower.contains("session") || q_lower.contains("plan") || q_lower.contains("execution");

        for (hit, (path_low, sym_pad, com_pad)) in out.iter_mut().zip(pool_meta.iter()) {
            let filename = path_low.rsplit('/').next().unwrap_or("");
            let stem = filename
                .split_once('.')
                .map(|(s, _)| s)
                .unwrap_or(filename);
            let stem_alnum: String = stem.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
            let mut field_score = 0.0;
            for (term, t_spaced, t_stem, t_stem_spaced, weight) in &term_weights {
                let term = *term;
                let weight = *weight;
                if stem == term || (!stem_alnum.is_empty() && stem_alnum == term) {
                    field_score += 12.0 * weight;
                } else if filename.contains(term)
                    || (!stem_alnum.is_empty() && term.len() >= 6 && stem_alnum.contains(term))
                    || (t_stem.len() >= 4 && filename.contains(t_stem.as_str()))
                {
                    field_score += 5.5 * weight;
                } else if path_low.contains(term)
                    || (t_stem.len() >= 4 && path_low.contains(t_stem.as_str()))
                {
                    field_score += 2.0 * weight;
                }
                if !sym_pad.is_empty() {
                    if sym_pad.contains(t_spaced.as_str())
                        || (t_stem.len() >= 4 && sym_pad.contains(t_stem_spaced.as_str()))
                    {
                        field_score += 3.5 * weight;
                    } else if (term.len() >= 4 && sym_pad.contains(term))
                        || (t_stem.len() >= 4 && sym_pad.contains(t_stem.as_str()))
                    {
                        field_score += 2.0 * weight;
                    }
                }
                if !com_pad.is_empty()
                    && (com_pad.contains(t_spaced.as_str())
                        || (t_stem.len() >= 4 && com_pad.contains(t_stem_spaced.as_str())))
                {
                    field_score += 1.2 * weight;
                }
            }
            if let Some(&co_bonus) = cooccur_bonuses.get(&hit.path) {
                field_score += co_bonus;
            }
            hit.bm25_score += field_score;

            let depth = path_low.split('/').count();
            if depth > 4 {
                hit.bm25_score *= 0.95_f64.powi((depth - 4) as i32);
            }
            if !wants_session
                && (path_low.starts_with(".agents/sessions/")
                    || path_low.starts_with("docs/execution/")
                    || path_low.starts_with("scripts/body-fixtures/"))
            {
                hit.bm25_score *= 0.35;
            }
            if !wants_fixture && (path_low.contains("/fixtures/") || path_low.starts_with("fixtures/")) {
                hit.bm25_score *= 0.45;
            }
            if !wants_test
                && (path_low.contains("/__tests__/")
                    || filename.contains(".test.")
                    || filename.contains(".spec."))
            {
                hit.bm25_score *= 0.65;
            }
        }
        out.sort_by(|a, b| {
            b.bm25_score
                .total_cmp(&a.bm25_score)
                .then_with(|| a.path.cmp(&b.path))
        });
        out.truncate(cap as usize);
    }

    // Tier 3: prefix wildcard fallback only when exact tokens yielded zero hits (e.g. partial identifier prefix)
    if out.is_empty() {
        let mut by_len = prefix_vec;
        by_len.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        by_len.truncate(3);
        let pfx_expr = by_len.join(" OR ");
        out = run_meta_fts(&pfx_expr, cap)?
            .into_iter()
            .chain(run_body_fts(&pfx_expr, cap)?)
            .map(|(_, hit)| hit)
            .collect();
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_aware_fts5_splits_identifiers_and_updates_incrementally() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_lexical_schema(&conn).unwrap();

        upsert_file_lexical(
            &conn,
            "repo-1",
            "wt-1",
            "packages/indexer/src/index-store.ts",
            &["recoverIndexLock".into(), "diagnoseIndexLock".into()],
            "export async function recoverIndexLock(cacheDir: string) {}",
            &["time-bounded lock receipt".into()],
            &[],
        )
        .unwrap();
        upsert_file_lexical(
            &conn,
            "repo-1",
            "wt-1",
            "cli/src/utils/theme.ts",
            &["resolveTheme".into()],
            "export function resolveTheme() {}",
            &[],
            &[],
        )
        .unwrap();

        // Searching snake_case or split terms matches camelCase `recoverIndexLock`!
        let hits = search_lexical(&conn, "repo-1", "wt-1", "recover lock receipt", 10).unwrap();
        assert_eq!(hits[0].path, "packages/indexer/src/index-store.ts");

        // Deleting a single file removes it immediately without touching other files
        delete_file_lexical(&conn, "repo-1", "wt-1", "packages/indexer/src/index-store.ts")
            .unwrap();
        let after = search_lexical(&conn, "repo-1", "wt-1", "recover lock", 10).unwrap();
        assert!(after.is_empty());
    }
}
