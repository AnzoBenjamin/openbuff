//! Multi-channel candidate fusion and offline-trained pairwise linear ranker (`R2`):
//! - Gathers up to top 100 eligible candidates per channel (`lexical`, `symbol`,
//!   `graph`, `vector`), applying access/path filters at retrieval and emission.
//! - Merges on stable path/entity preferring live overlays without duplicate
//!   stale + fresh hits.
//! - Weighted Reciprocal Rank Fusion (`k = 60`) + deterministic tie-breaks.
//! - Versioned pairwise linear ranker scoring top 32 candidates with feature
//!   normalization, SHA-256 verification, and 1-step fallback to fixed RRF
//!   weights when unconfigured or when channels are absent.
//! - Preserves exact mode semantics (`references`, `neighbors`, `commands`, `path`),
//!   using learned scores only to break eligible ties.

use crate::ranking::FusionWeights;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

pub const TOP_CANDIDATES_PER_CHANNEL: usize = 100;
pub const LINEAR_RERANK_TOP_K: usize = 32;
pub const RRF_CONSTANT: f64 = 60.0;

pub const FEATURE_ORDER: &[&str] = &[
    "rrf_score",
    "lexical_rrf",
    "symbol_rrf",
    "graph_rrf",
    "vector_rrf",
    "path_exact_bonus",
    "overlay_fresh_bonus",
    "evidence_confidence",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LinearRankerModel {
    pub version: String,
    pub feature_order: Vec<String>,
    pub weights: Vec<f64>,
    pub bias: f64,
    pub means: Vec<f64>,
    pub stds: Vec<f64>,
    pub training_digest: String,
    pub checksum_sha256: String,
}

impl LinearRankerModel {
    pub fn compute_checksum(&self) -> String {
        let mut h = Sha256::new();
        h.update(self.version.as_bytes());
        h.update(b"|");
        for f in &self.feature_order {
            h.update(f.as_bytes());
            h.update(b",");
        }
        h.update(b"|");
        for &w in &self.weights {
            h.update(format!("{w:.8},").as_bytes());
        }
        h.update(format!("|{:.8}|", self.bias).as_bytes());
        for &m in &self.means {
            h.update(format!("{m:.8},").as_bytes());
        }
        h.update(b"|");
        for &s in &self.stds {
            h.update(format!("{s:.8},").as_bytes());
        }
        h.update(b"|");
        h.update(self.training_digest.as_bytes());
        let bytes = h.finalize();
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = String::with_capacity(64);
        for &b in &bytes {
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
        out
    }

    pub fn validate(&self) -> Result<(), String> {
        let n = FEATURE_ORDER.len();
        if self.feature_order.len() != n
            || self.weights.len() != n
            || self.means.len() != n
            || self.stds.len() != n
        {
            return Err("LinearRankerModel feature dimension mismatch".into());
        }
        for (got, &expected) in self.feature_order.iter().zip(FEATURE_ORDER.iter()) {
            if got != expected {
                return Err(format!("Unexpected feature '{got}', expected '{expected}'"));
            }
        }
        if self
            .weights
            .iter()
            .chain(self.means.iter())
            .chain(self.stds.iter())
            .any(|v| !v.is_finite())
            || !self.bias.is_finite()
        {
            return Err("LinearRankerModel contains non-finite numbers".into());
        }
        if self.compute_checksum() != self.checksum_sha256 {
            return Err("LinearRankerModel checksum verification failed".into());
        }
        Ok(())
    }

    pub fn score_features(&self, raw_features: &[f64; 8]) -> f64 {
        let mut acc = self.bias;
        for i in 0..8 {
            let std = if self.stds[i].abs() < 1e-9 {
                1.0
            } else {
                self.stds[i]
            };
            let z = (raw_features[i] - self.means[i]) / std;
            acc += self.weights[i] * z;
        }
        acc
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChannelCandidate {
    pub path: String,
    pub raw_score: f64,
    pub producer: String,
    pub match_kind: String,
    pub start_line: u32,
    pub end_line: u32,
    pub from_overlay: bool,
    pub confidence: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RankedCandidate {
    pub path: String,
    pub final_score: f64,
    pub fused_rrf_score: f64,
    pub linear_score: Option<f64>,
    pub channel_raw_scores: BTreeMap<String, f64>,
    pub producers: Vec<String>,
    pub match_kinds: Vec<String>,
    pub start_line: u32,
    pub end_line: u32,
    pub from_overlay: bool,
    pub eligibility: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RankingExecutionReport {
    pub fusion_mode: String,
    pub active_channels: Vec<String>,
    pub omitted_channels: Vec<String>,
    pub omitted_candidates: usize,
    pub candidates: Vec<RankedCandidate>,
}

#[allow(clippy::too_many_arguments)]
pub fn rank_candidates<F>(
    query_text: &str,
    exact_mode: bool,
    lexical: &[ChannelCandidate],
    symbol: &[ChannelCandidate],
    graph: &[ChannelCandidate],
    vector: Option<&[ChannelCandidate]>,
    weights: FusionWeights,
    linear_model: Option<&LinearRankerModel>,
    limit: usize,
    is_eligible: F,
) -> RankingExecutionReport
where
    F: Fn(&str) -> bool,
{
    let mut omitted_candidates = 0usize;
    let mut collect_top = |items: &[ChannelCandidate]| -> Vec<ChannelCandidate> {
        let mut seen = BTreeSet::new();
        let mut out = Vec::with_capacity(TOP_CANDIDATES_PER_CHANNEL);
        // Prefer overlay entries first when the same path appears in both overlay and base
        for pass_overlay in [true, false] {
            for item in items {
                if item.from_overlay != pass_overlay {
                    continue;
                }
                if !is_eligible(&item.path) {
                    if pass_overlay {
                        omitted_candidates += 1;
                    }
                    continue;
                }
                if seen.insert(item.path.clone()) {
                    out.push(item.clone());
                    if out.len() >= TOP_CANDIDATES_PER_CHANNEL {
                        return out;
                    }
                }
            }
        }
        out
    };

    let lex_top = collect_top(lexical);
    let sym_top = collect_top(symbol);
    let grp_top = collect_top(graph);
    let vec_top = vector.map(&mut collect_top);

    let mut active_channels = Vec::new();
    let mut omitted_channels = Vec::new();
    if !lex_top.is_empty() {
        active_channels.push("lexical".to_string());
    }
    if !sym_top.is_empty() {
        active_channels.push("symbol".to_string());
    }
    if !grp_top.is_empty() {
        active_channels.push("graph".to_string());
    }
    match &vec_top {
        Some(v) if !v.is_empty() => active_channels.push("vector".to_string()),
        Some(_) => omitted_channels.push("vector:empty".to_string()),
        None => omitted_channels.push("vector:disabled".to_string()),
    }

    // Redistribute weights only across channels that returned eligible hits.
    let avail_sum = if lex_top.is_empty() {
        0.0
    } else {
        weights.lexical
    } + if sym_top.is_empty() {
        0.0
    } else {
        weights.symbol
    } + if grp_top.is_empty() {
        0.0
    } else {
        weights.graph
    } + if vec_top.as_ref().is_some_and(|v| !v.is_empty()) {
        weights.semantic
    } else {
        0.0
    };
    let norm_scale = if avail_sum > 1e-9 {
        1.0 / avail_sum
    } else {
        1.0
    };

    #[derive(Default)]
    struct Acc {
        lex_rrf: f64,
        sym_rrf: f64,
        grp_rrf: f64,
        vec_rrf: f64,
        raw_scores: BTreeMap<String, f64>,
        producers: BTreeSet<String>,
        match_kinds: BTreeSet<String>,
        start_line: u32,
        end_line: u32,
        from_overlay: bool,
        confidence: f64,
    }

    let mut merged: BTreeMap<String, Acc> = BTreeMap::new();
    let mut ingest =
        |chan: &str, list: &[ChannelCandidate], w: f64, set_chan: fn(&mut Acc, f64)| {
            if w <= 0.0 {
                return;
            }
            for (idx, c) in list.iter().enumerate() {
                let rrf = (w * norm_scale) / (RRF_CONSTANT + (idx as f64) + 1.0);
                let entry = merged.entry(c.path.clone()).or_default();
                set_chan(entry, rrf);
                entry.raw_scores.insert(chan.to_string(), c.raw_score);
                entry.producers.insert(c.producer.clone());
                entry.match_kinds.insert(c.match_kind.clone());
                // A structural match carries a declaration span. Later graph or
                // lexical approximations must preserve it, including in drafts.
                if entry.start_line == 0
                    || chan == "symbol"
                    || (chan == "vector" && entry.sym_rrf == 0.0)
                {
                    entry.start_line = c.start_line.max(1);
                    entry.end_line = c.end_line.max(entry.start_line);
                }
                entry.from_overlay |= c.from_overlay;
                entry.confidence = entry.confidence.max(c.confidence);
            }
        };

    ingest("lexical", &lex_top, weights.lexical, |a, v| a.lex_rrf += v);
    ingest("symbol", &sym_top, weights.symbol, |a, v| a.sym_rrf += v);
    ingest("graph", &grp_top, weights.graph, |a, v| a.grp_rrf += v);
    if let Some(ref vt) = vec_top {
        ingest("vector", vt, weights.semantic, |a, v| a.vec_rrf += v);
    }

    let q_lower = query_text.trim().to_ascii_lowercase();
    let q_seg_tokens: Vec<String> = q_lower
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
        .filter(|t| t.len() >= 3)
        .map(str::to_string)
        .collect();
    let mut compound_stems = BTreeSet::new();
    let q_alnum_tokens: Vec<String> = q_seg_tokens
        .iter()
        .map(|t| t.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>())
        .filter(|t| t.len() >= 3)
        .collect();
    for (raw, alnum) in q_seg_tokens.iter().zip(q_alnum_tokens.iter()) {
        // Explicit hyphenated/underscored stems (`index-workspace-watcher`)
        // match compact filename stems directly without turning camelCase
        // symbol names into filename overrides.
        if raw.contains('-') || raw.contains('_') {
            compound_stems.insert(alnum.clone());
        }
    }
    for i in 0..q_alnum_tokens.len() {
        if i + 1 < q_alnum_tokens.len() {
            compound_stems.insert(format!("{}{}", q_alnum_tokens[i], q_alnum_tokens[i + 1]));
            compound_stems.insert(format!("{}{}", q_alnum_tokens[i + 1], q_alnum_tokens[i]));
        }
        if i + 2 < q_alnum_tokens.len() {
            compound_stems.insert(format!(
                "{}{}{}",
                q_alnum_tokens[i],
                q_alnum_tokens[i + 1],
                q_alnum_tokens[i + 2]
            ));
        }
    }
    let valid_model = linear_model.filter(|m| m.validate().is_ok());
    // Path membership and live overlays are not on the BM25 scale.
    let best_lexical = lex_top
        .iter()
        .filter(|c| !c.from_overlay && c.match_kind != "path")
        .map(|c| c.raw_score)
        .fold(0.0_f64, f64::max);
    let best_symbol = sym_top
        .iter()
        .filter(|c| !c.from_overlay)
        .map(|c| c.raw_score)
        .fold(0.0_f64, f64::max);
    let wants_test = q_lower.contains("test") || q_lower.contains("spec");

    let mut items: Vec<(String, Acc, f64)> = merged
        .into_iter()
        .map(|(path, acc)| {
            let mut fused = acc.lex_rrf + acc.sym_rrf + acc.grp_rrf + acc.vec_rrf;
            if !exact_mode && acc.match_kinds.contains("path") {
                // The strongest possible normalized RRF vote is 1/(k+1).
                // Give a literal worktree path priority over incidental hits.
                fused += 2.0 / (RRF_CONSTANT + 1.0);
            } else if !exact_mode {
                // Prefix probes and graph neighbors are seeded by lexical terms.
                // Treat a relative lexical deficit as an equivalent RRF rank gap
                // when crediting those correlated votes. Explicit definitions,
                // independent semantic hits and overlay priority are unaffected,
                // except that graph neighbors and filename-stem bonuses still
                // scale with lexical support so incidental edges cannot overtake
                // a stronger matching definition.
                let lexical = acc.raw_scores.get("lexical").copied().unwrap_or_default();
                let relative = if best_lexical > 0.0 {
                    (lexical / best_lexical).clamp(0.0, 1.0)
                } else {
                    1.0
                };
                let support = 1.0 / (1.0 + RRF_CONSTANT * (1.0 - relative));
                if acc.match_kinds.contains("definition") {
                    let sym_raw = acc.raw_scores.get("symbol").copied().unwrap_or_default();
                    let sym_rel = if best_symbol > 0.0 {
                        (sym_raw / best_symbol).clamp(0.0, 1.0)
                    } else {
                        1.0
                    };
                    let def_bonus =
                        (weights.symbol * norm_scale / (RRF_CONSTANT + 1.0)) * (0.65 + 0.35 * sym_rel);
                    if !acc.from_overlay && best_lexical > 0.0 {
                        fused = acc.lex_rrf * (0.75 + 0.25 * relative)
                            + acc.sym_rrf
                            + def_bonus
                            + acc.grp_rrf * support
                            + acc.vec_rrf;
                    } else {
                        fused += def_bonus;
                    }
                } else if !acc.from_overlay && best_lexical > 0.0 {
                    // A missing lexical hit has zero support. Giving it full
                    // support would make a weak positive match lower the score.
                    fused = acc.lex_rrf * relative
                        + (acc.sym_rrf + acc.grp_rrf) * support
                        + acc.vec_rrf;
                }
                let p_low = path.to_ascii_lowercase();
                let filename = p_low.rsplit('/').next().unwrap_or("");
                if acc.lex_rrf > 0.0 {
                    let stem = filename.split_once('.').map(|(s, _)| s).unwrap_or(filename);
                    let stem_alnum: String =
                        stem.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
                    if !stem_alnum.is_empty() && compound_stems.contains(&stem_alnum) {
                        let stem_scale = if !acc.from_overlay && best_lexical > 0.0 {
                            relative
                        } else {
                            1.0
                        };
                        fused += 0.0045 * stem_scale;
                    }
                }
                if !wants_test
                    && (p_low.contains("/__tests__/")
                        || filename.contains(".test.")
                        || filename.contains(".spec."))
                {
                    fused *= 0.72;
                }
            }
            (path, acc, fused)
        })
        .collect();

    // Sort by deterministic RRF first
    items.sort_by(|a, b| {
        b.2.partial_cmp(&a.2)
            .unwrap_or(Ordering::Equal)
            .then_with(|| a.0.cmp(&b.0))
    });

    let mut fusion_mode = if active_channels.len() == 4 {
        "rrf-4channel".to_string()
    } else {
        "rrf-available-channels".to_string()
    };

    let mut ranked = Vec::with_capacity(items.len());
    for (idx, (path, acc, fused)) in items.into_iter().enumerate() {
        let mut linear_score = None;
        let mut final_score = fused;

        if idx < LINEAR_RERANK_TOP_K {
            if let Some(model) = valid_model {
                let path_lower = path.to_ascii_lowercase();
                let path_bonus = if acc.match_kinds.contains("path")
                    || (!q_lower.is_empty() && path_lower.contains(&q_lower))
                {
                    1.0
                } else if !q_seg_tokens.is_empty() {
                    let filename = path_lower.rsplit('/').next().unwrap_or("");
                    let mut acc_b = 0.0;
                    for tok in &q_seg_tokens {
                        if filename.contains(tok.as_str()) {
                            acc_b += 1.0;
                        } else if path_lower.contains(tok.as_str()) {
                            acc_b += 0.5;
                        }
                    }
                    (acc_b / q_seg_tokens.len() as f64).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let overlay_bonus = if acc.from_overlay { 1.0 } else { 0.0 };
                let feats = [
                    fused,
                    acc.lex_rrf,
                    acc.sym_rrf,
                    acc.grp_rrf,
                    acc.vec_rrf,
                    path_bonus,
                    overlay_bonus,
                    acc.confidence,
                ];
                let ls = model.score_features(&feats);
                linear_score = Some(ls);
                if exact_mode {
                    // In exact modes, learned score breaks eligible ties only (tiny epsilon)!
                    final_score = fused + (ls.tanh() * 1e-6);
                } else {
                    final_score = ls;
                }
                fusion_mode = format!("rrf+linear:{}", model.version);
            }
        }

        if is_eligible(&path) {
            ranked.push(RankedCandidate {
                path,
                final_score,
                fused_rrf_score: fused,
                linear_score,
                channel_raw_scores: acc.raw_scores,
                producers: acc.producers.into_iter().collect(),
                match_kinds: acc.match_kinds.into_iter().collect(),
                start_line: acc.start_line.max(1),
                end_line: acc.end_line.max(1),
                from_overlay: acc.from_overlay,
                eligibility: "admitted".into(),
            });
        } else {
            omitted_candidates += 1;
        }
    }

    if valid_model.is_some() {
        // Re-order only within top 32 (or tie-break in exact mode)
        let k = ranked.len().min(LINEAR_RERANK_TOP_K);
        // Keep explicit paths ahead of the learned ordering of fuzzy matches.
        let pinned = ranked[..k]
            .iter()
            .take_while(|c| !exact_mode && c.match_kinds.iter().any(|kind| kind == "path"))
            .count();
        ranked[pinned..k].sort_by(|a, b| {
            b.final_score
                .partial_cmp(&a.final_score)
                .unwrap_or(Ordering::Equal)
                .then_with(|| a.path.cmp(&b.path))
        });
    }

    ranked.truncate(limit);
    RankingExecutionReport {
        fusion_mode,
        active_channels,
        omitted_channels,
        omitted_candidates,
        candidates: ranked,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strong_lexical_evidence_survives_correlated_prefix_and_neighbor_votes() {
        let hit = |path: &str, kind: &str, raw_score: f64| ChannelCandidate {
            path: path.into(),
            raw_score,
            match_kind: kind.into(),
            producer: "fixture".into(),
            start_line: 1,
            end_line: 1,
            from_overlay: false,
            confidence: 0.9,
        };
        let primary = "billing/rounding.ts";
        let incidental = "app/router.ts";
        let rank = |score, kind| {
            rank_candidates(
                "calculate invoice rounding adjustment",
                false,
                &[hit(primary, "bm25", 100.), hit(incidental, "bm25", score)],
                &[hit(incidental, kind, 3.)],
                &[hit(incidental, "neighbor", 1.)],
                None,
                FusionWeights::default(),
                None,
                2,
                |_| true,
            )
        };
        assert_eq!(rank(10., "symbol").candidates[0].path, primary);
        assert_eq!(rank(98., "symbol").candidates[0].path, incidental);
        assert_eq!(rank(90., "definition").candidates[0].path, incidental);

        // Adding weak lexical evidence to an otherwise identical neighbor
        // should never lower its score below a graph-only neighbor.
        let other = "app/unrelated.ts";
        let result = rank_candidates(
            "calculate invoice rounding adjustment",
            false,
            &[hit(primary, "bm25", 100.), hit(incidental, "bm25", 1.)],
            &[],
            &[hit(incidental, "neighbor", 1.), hit(other, "neighbor", 1.)],
            None,
            FusionWeights::default(),
            None,
            3,
            |_| true,
        );
        assert_eq!(result.candidates[1].path, incidental);
        assert_eq!(result.candidates[2].path, other);
    }

    #[test]
    fn ranker_deduplicates_overlay_falls_back_cleanly_and_preserves_exact_mode_order() {
        let lex = vec![
            ChannelCandidate {
                path: "src/index.ts".into(),
                raw_score: 10.0,
                producer: "fts5".into(),
                match_kind: "token".into(),
                start_line: 5,
                end_line: 12,
                from_overlay: true,
                confidence: 1.0,
            },
            ChannelCandidate {
                path: "src/index.ts".into(),
                raw_score: 4.0,
                producer: "fts5".into(),
                match_kind: "token".into(),
                start_line: 1,
                end_line: 3,
                from_overlay: false,
                confidence: 0.8,
            },
            ChannelCandidate {
                path: "secret/private.ts".into(),
                raw_score: 99.0,
                producer: "fts5".into(),
                match_kind: "token".into(),
                start_line: 1,
                end_line: 1,
                from_overlay: false,
                confidence: 1.0,
            },
        ];

        let mut model = LinearRankerModel {
            version: "v1-test".into(),
            feature_order: FEATURE_ORDER.iter().map(|s| (*s).to_string()).collect(),
            weights: vec![1.0, 0.5, 0.4, 0.3, 0.2, 0.4, 0.2, 0.1],
            bias: 0.0,
            means: vec![0.0; 8],
            stds: vec![1.0; 8],
            training_digest: "train-sha-1".into(),
            checksum_sha256: String::new(),
        };
        model.checksum_sha256 = model.compute_checksum();

        let report = rank_candidates(
            "index",
            false,
            &lex,
            &[],
            &[],
            None,
            FusionWeights::default(),
            Some(&model),
            10,
            |p| !p.starts_with("secret/"),
        );

        assert_eq!(report.candidates.len(), 1);
        assert_eq!(report.candidates[0].path, "src/index.ts");
        assert!(report.candidates[0].from_overlay);
        assert_eq!(report.candidates[0].start_line, 5);
        assert!(report
            .omitted_channels
            .contains(&"vector:disabled".to_string()));
        assert_eq!(report.fusion_mode, "rrf+linear:v1-test");
    }
}
