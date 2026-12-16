//! Persistent incremental lexical candidate engine (`R2`):
//! - Uses SQLite FTS5 (`bm25()`) with code-aware tokenization splitting
//!   `camelCase`, `PascalCase`, `snake_case`, `kebab-case`, paths/extensions,
//!   symbols, comments/docstrings, and package/CI commands.
//! - Supports O(1-file) incremental upsert and delete without rebuilding corpus.

use memchr::memmem::Finder;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub(crate) const LEXICAL_PRODUCER: &str = "fts5-code-v2";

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
    conn.execute_batch(LEXICAL_SCHEMA)
        .map_err(|e| e.to_string())?;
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
            if lower_full.contains(['_', '-']) && !lower_full.contains(['/', '.']) {
                let joined = lower_full.replace(['_', '-'], "");
                if joined.len() >= 3 {
                    out.push(joined);
                }
            }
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

pub(crate) fn index_parsed_file(
    conn: &Connection,
    repository_id: &str,
    worktree_id: &str,
    path: &str,
    body: &str,
    facts: &crate::symbols::ParsedFileFacts,
) -> Result<(), String> {
    let symbols: Vec<_> = facts
        .symbols
        .iter()
        .map(|s| &s.name)
        .chain(&facts.headings)
        .cloned()
        .collect();
    let commands: Vec<_> = facts
        .commands
        .iter()
        .map(|c| format!("{} {}", c.name, c.command))
        .collect();
    upsert_file_lexical(
        conn,
        repository_id,
        worktree_id,
        path,
        &symbols,
        body,
        &facts.comments,
        &commands,
    )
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
        "const",
        "let",
        "var",
        "return",
        "import",
        "export",
        "from",
        "async",
        "await",
        "true",
        "false",
        "null",
        "undefined",
        "this",
        "the",
        "and",
        "for",
        "with",
        "that",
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
        conn.execute(
            "DELETE FROM lexical_meta_fts WHERE rowid=?1",
            params![docid],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM lexical_body_fts WHERE rowid=?1",
            params![docid],
        )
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
    search_lexical_filtered(conn, repository_id, worktree_id, query, limit, |_| true)
}

pub(crate) fn search_lexical_filtered(
    conn: &Connection,
    repository_id: &str,
    worktree_id: &str,
    query: &str,
    limit: usize,
    eligible: impl Fn(&str) -> bool,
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
            let tri = format!(
                "{}{}{}",
                plain_words[i],
                plain_words[i + 1],
                plain_words[i + 2]
            );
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
    const MAX_POOL: usize = 120;
    let pool_cap = (cap * 3 / 2).clamp(40, MAX_POOL as i64);

    // Stream FTS rows in rank order. Only admitted documents count against
    // the pool, even when a different worktree owns all early matches.
    // Probe a bounded top-K page first so SQLite can use a bounded heap sort;
    // only fall back to an unbounded scan when eligibility filtering exhausts
    // the page before filling `max_rows`.
    let run_fts = |bounded_sql: &str,
                   full_sql: &str,
                   expr: &str,
                   max_rows: i64|
     -> Result<Vec<(LexicalCandidate, String, String)>, String> {
        let mut resolve = conn
            .prepare_cached(
                "SELECT path, symbol_tokens, comment_tokens FROM lexical_docids WHERE docid=?1 AND repository_id=?2 AND worktree_id=?3",
            )
            .map_err(|e| e.to_string())?;
        let page_limit = (max_rows.saturating_mul(2)).max(64);
        let mut hits = Vec::with_capacity(max_rows as usize);
        let mut raw_seen = 0usize;
        {
            let mut stmt = conn
                .prepare_cached(bounded_sql)
                .map_err(|e| e.to_string())?;
            let mut rows = stmt
                .query(params![expr, page_limit])
                .map_err(|e| e.to_string())?;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                raw_seen += 1;
                let docid: i64 = row.get(0).map_err(|e| e.to_string())?;
                let resolved: Option<(String, String, String)> = resolve
                    .query_row(params![docid, repository_id, worktree_id], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                    })
                    .optional()
                    .map_err(|e| e.to_string())?;
                let Some((path, sym_str, com_str)) = resolved.filter(|(p, _, _)| eligible(p)) else {
                    continue;
                };
                let bm25_score = row.get::<_, f64>(1).map_err(|e| e.to_string())?.max(0.0);
                hits.push((LexicalCandidate { path, bm25_score }, sym_str, com_str));
                if hits.len() >= max_rows as usize {
                    return Ok(hits);
                }
            }
        }
        if raw_seen < page_limit as usize {
            return Ok(hits);
        }
        hits.clear();
        let mut stmt = conn.prepare_cached(full_sql).map_err(|e| e.to_string())?;
        let mut rows = stmt.query([expr]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let docid: i64 = row.get(0).map_err(|e| e.to_string())?;
            let resolved: Option<(String, String, String)> = resolve
                .query_row(params![docid, repository_id, worktree_id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
                .optional()
                .map_err(|e| e.to_string())?;
            let Some((path, sym_str, com_str)) = resolved.filter(|(p, _, _)| eligible(p)) else {
                continue;
            };
            let bm25_score = row.get::<_, f64>(1).map_err(|e| e.to_string())?.max(0.0);
            hits.push((LexicalCandidate { path, bm25_score }, sym_str, com_str));
            if hits.len() >= max_rows as usize {
                break;
            }
        }
        Ok(hits)
    };
    // Sorting the projected scalar score keeps FTS5's bounded top-K heap sort
    // without materializing large token strings into a temp B-tree.
    let run_meta_fts = |expr: &str, max_rows| {
        run_fts(
            "SELECT rowid, -rank AS score FROM lexical_meta_fts
             WHERE lexical_meta_fts MATCH ?1 ORDER BY score DESC, rowid LIMIT ?2",
            "SELECT rowid, -rank AS score FROM lexical_meta_fts
             WHERE lexical_meta_fts MATCH ?1 ORDER BY score DESC, rowid",
            expr,
            max_rows,
        )
    };
    let run_body_fts = |expr: &str, max_rows| {
        run_fts(
            "SELECT rowid, -rank AS score FROM lexical_body_fts
             WHERE lexical_body_fts MATCH ?1 ORDER BY score DESC, rowid LIMIT ?2",
            "SELECT rowid, -rank AS score FROM lexical_body_fts
             WHERE lexical_body_fts MATCH ?1 ORDER BY score DESC, rowid",
            expr,
            max_rows,
        )
    };

    let or_expr = exact_vec.join(" OR ");
    let mut out_with_meta: Vec<(LexicalCandidate, String, String)> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut cooccur_bonuses: std::collections::BTreeMap<String, f64> =
        std::collections::BTreeMap::new();

    // A single code identifier is a much more selective posting than the union
    // of its components. Search metadata and uses before expanding it. FTS5
    // treats underscores as separators, so also probe the joined spelling.
    // Only eligible hits can suppress the broader fallback below.
    let identifier = query.trim();
    if (4..=96).contains(&identifier.len())
        && identifier
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && (identifier.contains('_') || tokenize_code_text(identifier).len() > 1)
    {
        let joined = identifier.replace('_', "");
        if joined.len() >= 3 {
            let phrase = if joined == identifier {
                format!("\"{identifier}\"")
            } else {
                format!("\"{identifier}\" OR \"{joined}\"")
            };
            for (hit, sym_str, com_str) in run_meta_fts(&phrase, cap)?
                .into_iter()
                .chain(run_body_fts(&phrase, pool_cap)?)
            {
                if seen.insert(hit.path.clone()) {
                    out_with_meta.push((hit, sym_str, com_str));
                }
            }
        }
    }
    if out_with_meta.is_empty() {
        // Natural-language queries and unmatched identifiers use expanded terms.
        for (hit, sym_str, com_str) in run_meta_fts(&or_expr, cap)? {
            if seen.insert(hit.path.clone()) {
                out_with_meta.push((hit, sym_str, com_str));
            }
        }

        // 2. Bounded body search: multi-term `AND` co-occurrence pairs + top <= 3 rare/compound terms
        // (never scanning 30 generic single-term body posting lists unless metadata+pair hits are sparse!)
        if plain_words.len() <= 1 && exact_vec.len() <= 3 {
            for (hit, sym_str, com_str) in run_body_fts(&or_expr, pool_cap)? {
                if seen.insert(hit.path.clone()) {
                    out_with_meta.push((hit, sym_str, com_str));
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
                        for (idx, (hit, sym_str, com_str)) in pair_hits.into_iter().enumerate() {
                            let bonus = if idx < 5 { 12.0 } else { 7.0 };
                            cooccur_bonuses
                                .entry(hit.path.clone())
                                .and_modify(|v| *v = (*v).max(bonus))
                                .or_insert(bonus);
                            if seen.insert(hit.path.clone()) {
                                out_with_meta.push((hit, sym_str, com_str));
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
            // Rare terms only append new candidates. Unlike the pair pass,
            // they cannot affect the scores of paths already in the pool.
            if out_with_meta.len() < MAX_POOL && !rare_body_terms.is_empty() {
                for (hit, sym_str, com_str) in run_body_fts(&rare_body_terms.join(" OR "), 40)? {
                    if seen.insert(hit.path.clone()) {
                        out_with_meta.push((hit, sym_str, com_str));
                    }
                }
            }

            if out_with_meta.len() < 12 {
                for (hit, sym_str, com_str) in run_body_fts(&or_expr, cap)? {
                    if seen.insert(hit.path.clone()) {
                        out_with_meta.push((hit, sym_str, com_str));
                    }
                }
            }
        }
    }

    out_with_meta.truncate(MAX_POOL);
    let mut out: Vec<LexicalCandidate> = Vec::with_capacity(out_with_meta.len());
    if !out_with_meta.is_empty() {
        // Space padding lets the same searcher distinguish tokens from substrings.
        struct Fields {
            path: String,
            compact_stem: String,
            symbols: String,
            comments: String,
            score: f64,
        }
        let mut pool_meta = Vec::with_capacity(out_with_meta.len());
        for (hit, sym_str, com_str) in out_with_meta {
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
            let path = hit.path.to_ascii_lowercase();
            let filename = path.rsplit('/').next().unwrap_or("");
            let stem = filename.split_once('.').map_or(filename, |(s, _)| s);
            pool_meta.push(Fields {
                compact_stem: stem.chars().filter(char::is_ascii_alphanumeric).collect(),
                path,
                symbols: sym_pad,
                comments: com_pad,
                score: 0.0,
            });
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
        // Match each term against the bounded pool once. Frequency counts
        // exact comment tokens only, while scoring also credits their stems.
        let mut matches = Vec::with_capacity(pool_meta.len());
        for term in &unique_terms {
            let t = term.as_str();
            let spaced = format!(" {t} ");
            let stem = light_stem(t);
            let stem_spaced = format!(" {stem} ");
            let token = Finder::new(&spaced);
            let substring = Finder::new(t);
            let distinct_stem = stem.len() >= 4 && stem != t;
            let stem_token = distinct_stem.then(|| Finder::new(&stem_spaced));
            let stem_substring = distinct_stem.then(|| Finder::new(&stem));
            matches.clear();
            let mut df = 0usize;
            for fields in &pool_meta {
                let symbols = fields.symbols.as_bytes();
                let comments = fields.comments.as_bytes();
                let path = &fields.path;
                let filename = path.rsplit('/').next().unwrap_or("");
                let file_stem = filename.split_once('.').map_or(filename, |(s, _)| s);
                let compact = &fields.compact_stem;
                let in_path = path.contains(t) || (distinct_stem && path.contains(&stem));
                let path_score = if file_stem == t || compact == t {
                    12.0
                } else if filename.contains(t)
                    || (t.len() >= 6 && compact.contains(t))
                    || (distinct_stem && filename.contains(&stem))
                {
                    5.5
                } else if in_path {
                    2.0
                } else {
                    0.0
                };
                let in_symbols = token.find(symbols).is_some()
                    || stem_token
                        .as_ref()
                        .is_some_and(|s| s.find(symbols).is_some());
                let in_comments = token.find(comments).is_some();
                df += usize::from(in_path || in_symbols || in_comments);
                let symbol_score = if in_symbols {
                    3.5
                } else if (t.len() >= 4 && substring.find(symbols).is_some())
                    || stem_substring
                        .as_ref()
                        .is_some_and(|s| s.find(symbols).is_some())
                {
                    2.0
                } else {
                    0.0
                };
                let comment = in_comments
                    || stem_token
                        .as_ref()
                        .is_some_and(|s| s.find(comments).is_some());
                matches.push((path_score, symbol_score, comment));
            }
            let mut idf = ((pool_meta.len() as f64 + 1.0) / (df as f64 + 1.0)).ln() + 1.0;
            if compound_terms.contains(t) || t.len() >= 9 {
                idf *= 1.6;
            }
            // Preserve the original addition order for score and tie stability.
            for (fields, &(path_score, symbol_score, comment)) in pool_meta.iter_mut().zip(&matches)
            {
                fields.score += path_score * idf;
                fields.score += symbol_score * idf;
                if comment {
                    fields.score += 1.2 * idf;
                }
            }
        }

        let q_lower = query.to_ascii_lowercase();
        let wants_test = q_lower.contains("test") || q_lower.contains("spec");
        let wants_fixture = q_lower.contains("fixture");
        let wants_session = q_lower.contains("session")
            || q_lower.contains("plan")
            || q_lower.contains("execution");

        for (hit, fields) in out.iter_mut().zip(pool_meta) {
            let path_low = fields.path;
            let mut field_score = fields.score;
            let filename = path_low.rsplit('/').next().unwrap_or("");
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
            if !wants_fixture
                && (path_low.contains("/fixtures/") || path_low.starts_with("fixtures/"))
            {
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
            .map(|(hit, _, _)| hit)
            .filter(|hit| seen.insert(hit.path.clone()))
            .take(cap as usize)
            .collect();
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn field_scoring_distinguishes_stems_substrings_and_exact_tokens() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_lexical_schema(&conn).unwrap();
        // Identical body scores. Only full symbol tokens, symbol stems, path
        // substrings and exact comment tokens affect document frequency.
        for (path, symbol, comment) in [
            ("ships.ts", "", ""),
            ("a.ts", "ship", ""),
            ("b.ts", "starship", ""),
            ("c.ts", "", "ship"),
            ("d.ts", "", "ships"),
            ("e.ts", "", ""),
        ] {
            upsert_file_lexical(&conn, "r", "w", path, &[], "ships", &[], &[]).unwrap();
            // Isolate reranking fields from the FTS metadata producer.
            conn.execute(
                "UPDATE lexical_docids SET symbol_tokens=?1,comment_tokens=?2 WHERE path=?3",
                params![symbol, comment, path],
            )
            .unwrap();
        }
        let hits = search_lexical(&conn, "r", "w", "ships", 10).unwrap();
        assert_eq!(hits.len(), 6);
        let score = |p: &str| hits.iter().find(|h| h.path == p).unwrap().bm25_score;
        let idf = (7.0_f64 / 4.0).ln() + 1.0;
        for (path, weight) in [("a.ts", 3.5), ("b.ts", 2.0), ("c.ts", 1.2), ("d.ts", 1.2)] {
            assert_eq!(score(path), score("e.ts") + weight * idf, "{path}");
        }
    }

    #[test]
    fn tied_hits_fill_the_scoped_pool_in_rowid_order_after_edits() {
        for metadata in [true, false] {
            let conn = Connection::open_in_memory().unwrap();
            ensure_lexical_schema(&conn).unwrap();
            let put = |tree: &str, path: &str, text: &str| {
                let (symbols, body) = if metadata {
                    (vec![text.to_owned()], "")
                } else {
                    (Vec::new(), text)
                };
                upsert_file_lexical(&conn, "r", tree, path, &symbols, body, &[], &[]).unwrap();
            };
            // Ties reach the candidate cap in insertion order. The final rerank
            // breaks remaining ties by path within that admitted set.
            put("other", "src/a.ts", "oak elm");
            put("w", "lib/b.ts", "oak elm");
            for path in ["src/z.ts", "src/y.ts", "src/x.ts"] {
                put("w", path, "oak elm");
            }
            let search = || {
                let hits = search_lexical_filtered(&conn, "r", "w", "oak elm", 2, |path| {
                    path.starts_with("src/")
                })
                .unwrap();
                assert_eq!(hits.len(), 2);
                assert_eq!(hits[0].bm25_score, hits[1].bm25_score);
                hits.into_iter().map(|hit| hit.path).collect::<Vec<_>>()
            };
            assert_eq!(search(), ["src/y.ts", "src/z.ts"]);
            put("w", "src/z.ts", "pine ash");
            assert_eq!(search(), ["src/x.ts", "src/y.ts"]);
            put("w", "src/z.ts", "oak elm");
            delete_file_lexical(&conn, "r", "w", "src/y.ts").unwrap();
            assert_eq!(search(), ["src/x.ts", "src/z.ts"]);
        }
    }

    #[test]
    fn full_pool_skips_rare_body_scan_but_scoped_search_still_refills() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_lexical_schema(&conn).unwrap();
        for i in 0..100 {
            upsert_file_lexical(
                &conn,
                "r",
                "w",
                &format!("meta/{i}.ts"),
                &["shipping".into()],
                "",
                &[],
                &[],
            )
            .unwrap();
            upsert_file_lexical(
                &conn,
                "r",
                "w",
                &format!("body/{i}.ts"),
                &[],
                "shipping address",
                &[],
                &[],
            )
            .unwrap();
        }
        upsert_file_lexical(&conn, "r", "w", "extra/use.ts", &[], "shipping", &[], &[]).unwrap();
        let checked = std::cell::Cell::new(0);
        let hits = search_lexical_filtered(&conn, "r", "w", "shipping address", 100, |_| {
            checked.set(checked.get() + 1);
            true
        })
        .unwrap();
        assert_eq!(hits.len(), 100);
        assert!(
            checked.get() <= 200,
            "{} checks beyond the useful search passes",
            checked.get()
        );
        let scoped = search_lexical_filtered(&conn, "r", "w", "shipping address", 100, |path| {
            path.starts_with("extra/")
        })
        .unwrap();
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[0].path, "extra/use.ts");
    }

    #[test]
    fn compound_lookup_limits_common_postings_and_keeps_scoped_callers() {
        let conn = Connection::open_in_memory().unwrap();
        ensure_lexical_schema(&conn).unwrap();
        for i in 0..300 {
            let name = format!("catalogEntry{i}");
            upsert_file_lexical(
                &conn,
                "r",
                "w",
                &format!("lib/{i}.ts"),
                &[name.clone()],
                &name,
                &[],
                &[],
            )
            .unwrap();
        }
        for (path, body) in [
            ("uses/a.ts", "catalogEntry271()"),
            ("uses/b.py", "catalog_entry_271()"),
            ("fallback/c.ts", "catalog entry 271"),
        ] {
            upsert_file_lexical(&conn, "r", "w", path, &[], body, &[], &[]).unwrap();
        }
        let checked = std::cell::Cell::new(0);
        let hits = search_lexical_filtered(&conn, "r", "w", "catalogEntry271", 100, |path| {
            checked.set(checked.get() + 1);
            path.starts_with("uses/")
        })
        .unwrap();
        assert!(hits.iter().any(|h| h.path == "uses/a.ts"));
        assert!(hits.iter().any(|h| h.path == "uses/b.py"));
        assert!(hits.iter().all(|h| h.path.starts_with("uses/")));
        assert!(
            checked.get() < 20,
            "{} eligibility checks for an exact name",
            checked.get()
        );
        let hits = search_lexical_filtered(&conn, "r", "w", "catalog_entry_271", 100, |path| {
            path.starts_with("uses/")
        })
        .unwrap();
        assert!(hits.iter().any(|h| h.path == "uses/b.py"));
        assert!(hits.iter().any(|h| h.path == "uses/a.ts"));
        let fallback = search_lexical_filtered(&conn, "r", "w", "catalogEntry271", 100, |path| {
            path.starts_with("fallback/")
        })
        .unwrap();
        assert_eq!(fallback[0].path, "fallback/c.ts");
    }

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
        delete_file_lexical(
            &conn,
            "repo-1",
            "wt-1",
            "packages/indexer/src/index-store.ts",
        )
        .unwrap();
        let after = search_lexical(&conn, "repo-1", "wt-1", "recover lock", 10).unwrap();
        assert!(after.is_empty());
    }
}
