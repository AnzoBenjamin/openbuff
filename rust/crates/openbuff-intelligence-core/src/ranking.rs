use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// R2: Deterministic Reciprocal Rank Fusion (RRF) across lexical, symbol,
/// graph, and semantic channels with normalized weights and fixed-weight
/// rollback.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct FusionWeights {
    pub lexical: f64,
    pub symbol: f64,
    pub graph: f64,
    pub semantic: f64,
}

impl Default for FusionWeights {
    fn default() -> Self {
        Self {
            lexical: 0.45,
            symbol: 0.25,
            graph: 0.15,
            semantic: 0.15,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FusedHit {
    pub path: String,
    pub score: f64,
}

pub fn fuse_rankings(
    lexical: &[String],
    symbol: &[String],
    graph: &[String],
    semantic: &[String],
    weights: FusionWeights,
    limit: usize,
) -> Vec<FusedHit> {
    const K: f64 = 60.0;
    let mut scores: BTreeMap<String, f64> = BTreeMap::new();
    let mut accumulate = |list: &[String], weight: f64| {
        if weight <= 0.0 {
            return;
        }
        for (idx, path) in list.iter().enumerate() {
            let rrf = weight / (K + (idx as f64) + 1.0);
            *scores.entry(path.clone()).or_insert(0.0) += rrf;
        }
    };
    accumulate(lexical, weights.lexical);
    accumulate(symbol, weights.symbol);
    accumulate(graph, weights.graph);
    accumulate(semantic, weights.semantic);

    let mut hits: Vec<FusedHit> = scores
        .into_iter()
        .map(|(path, score)| FusedHit { path, score })
        .collect();
    hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.path.cmp(&b.path))
    });
    hits.truncate(limit);
    hits
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rrf_fusion_combines_channels_deterministically() {
        let hits = fuse_rankings(
            &["src/a.ts".into(), "src/b.ts".into()],
            &["src/b.ts".into(), "src/c.ts".into()],
            &["src/b.ts".into()],
            &[],
            FusionWeights::default(),
            5,
        );
        assert_eq!(hits[0].path, "src/b.ts");
        assert_eq!(hits.len(), 3);
    }
}
