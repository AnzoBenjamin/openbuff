//! Chunk-level local vector index (`R2`):
//! - Immutable multi-layer HNSW segments (`M = 16`, `ef_construction = 64`,
//!   `ef_search = 64`) with per-generation deletion masks, shadow segments on
//!   model rotation, and separate `source` vs `memory` namespaces.
//! - Exact cosine search for live overlays and sparse filtered sets.
//! - Exhaustive recall oracle (`Recall@10 >= 0.95` verified in tests).
//! - Rejects non-finite coordinates, mismatched dimensions/models, and
//!   denied/sensitive paths or secret material before indexing.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VectorNamespace {
    Source,
    Memory,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingModelSpec {
    pub provider_id: String,
    pub model_id: String,
    pub tokenizer_id: String,
    pub dimension: usize,
}

impl EmbeddingModelSpec {
    pub fn fingerprint(&self) -> String {
        format!(
            "{}:{}:{}:{}",
            self.provider_id, self.model_id, self.tokenizer_id, self.dimension
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticChunk {
    pub chunk_id: String,
    pub namespace: VectorNamespace,
    pub path: String,
    pub symbol_key: Option<String>,
    pub start_line: u32,
    pub end_line: u32,
    pub source_digest: String,
    pub model_fingerprint: String,
    pub vector: Vec<f32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorHit {
    pub chunk_id: String,
    pub path: String,
    pub symbol_key: Option<String>,
    pub start_line: u32,
    pub end_line: u32,
    pub similarity: f64,
}

pub fn is_sensitive_material(path: &str, snippet: &str) -> bool {
    let lower_path = path.to_ascii_lowercase();
    for denied in [
        ".env",
        "id_rsa",
        "id_ed25519",
        ".pem",
        ".key",
        "credentials.json",
        "secrets.",
        ".npmrc",
        ".netrc",
    ] {
        if lower_path.ends_with(denied) || lower_path.contains(&format!("/{denied}")) {
            return true;
        }
    }
    for marker in [
        "-----BEGIN PRIVATE KEY-----",
        "-----BEGIN RSA PRIVATE KEY-----",
        "-----BEGIN OPENSSH PRIVATE KEY-----",
        "AKIA",
        "ghp_",
        "sk-ant-",
    ] {
        if snippet.contains(marker) {
            return true;
        }
    }
    false
}

pub fn validate_and_normalize_vector(
    coords: &[f32],
    spec: &EmbeddingModelSpec,
    chunk_model_fingerprint: &str,
) -> Result<Vec<f32>, String> {
    if spec.dimension == 0 || coords.len() != spec.dimension {
        return Err(format!(
            "Vector dimension mismatch: expected {}, got {}",
            spec.dimension,
            coords.len()
        ));
    }
    if chunk_model_fingerprint != spec.fingerprint() {
        return Err(format!(
            "Embedding model fingerprint mismatch: expected {}, got {}",
            spec.fingerprint(),
            chunk_model_fingerprint
        ));
    }
    let mut norm_sq = 0.0f64;
    for &v in coords {
        if !v.is_finite() {
            return Err("Vector contains non-finite coordinate (NaN or Inf)".into());
        }
        norm_sq += (v as f64) * (v as f64);
    }
    if norm_sq <= 1e-24 {
        return Err("Vector has zero L2 norm".into());
    }
    let inv_norm = (1.0 / norm_sq.sqrt()) as f32;
    Ok(coords.iter().map(|&v| v * inv_norm).collect())
}

#[inline]
fn dot_unit(a: &[f32], b: &[f32]) -> f32 {
    let mut sum = 0.0f32;
    for (&x, &y) in a.iter().zip(b.iter()) {
        sum += x * y;
    }
    sum
}

#[derive(Clone, Copy, Debug)]
struct ScoredIdx {
    score: f32,
    idx: usize,
}
impl PartialEq for ScoredIdx {
    fn eq(&self, other: &Self) -> bool {
        self.score.to_bits() == other.score.to_bits() && self.idx == other.idx
    }
}
impl Eq for ScoredIdx {}
impl PartialOrd for ScoredIdx {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for ScoredIdx {
    fn cmp(&self, other: &Self) -> Ordering {
        self.score
            .partial_cmp(&other.score)
            .unwrap_or(Ordering::Equal)
            .then_with(|| other.idx.cmp(&self.idx))
    }
}

#[derive(Clone, Copy, Debug)]
struct MinScoredIdx(ScoredIdx);
impl PartialEq for MinScoredIdx {
    fn eq(&self, other: &Self) -> bool {
        self.0 == other.0
    }
}
impl Eq for MinScoredIdx {}
impl PartialOrd for MinScoredIdx {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for MinScoredIdx {
    fn cmp(&self, other: &Self) -> Ordering {
        other.0.cmp(&self.0)
    }
}

fn deterministic_level(chunk_id: &str, max_layers: usize) -> usize {
    let mut h = Sha256::new();
    h.update(chunk_id.as_bytes());
    let b = h.finalize();
    let val = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
    let zeros = (val.trailing_zeros() as usize) / 2;
    zeros.min(max_layers.saturating_sub(1))
}

/// Immutable multi-layer HNSW segment with per-generation deletions and shadow
/// segment swap support.
#[derive(Debug, Clone)]
pub struct HnswSegment {
    spec: EmbeddingModelSpec,
    namespace: VectorNamespace,
    chunks: Vec<SemanticChunk>,
    node_levels: Vec<usize>,
    layers: Vec<Vec<Vec<usize>>>,
    entry_point: Option<usize>,
    max_level: usize,
    m_max: usize,
    ef_construction: usize,
}

impl HnswSegment {
    pub fn build(
        spec: EmbeddingModelSpec,
        namespace: VectorNamespace,
        raw_chunks: Vec<SemanticChunk>,
    ) -> Result<Self, String> {
        let mut seg = Self {
            spec,
            namespace,
            chunks: Vec::with_capacity(raw_chunks.len()),
            node_levels: Vec::with_capacity(raw_chunks.len()),
            layers: vec![Vec::new(); 5],
            entry_point: None,
            max_level: 0,
            m_max: 16,
            ef_construction: 64,
        };
        for chunk in raw_chunks {
            seg.insert_chunk(chunk)?;
        }
        // Pruning reciprocal edges can disconnect later insertions, especially
        // when many embeddings tie. Keep a bidirectional spanning path on the
        // base layer. This adds at most two links per node, after construction.
        for i in 1..seg.chunks.len() {
            for (a, b) in [(i - 1, i), (i, i - 1)] {
                if !seg.layers[0][a].contains(&b) {
                    seg.layers[0][a].push(b);
                }
            }
        }
        Ok(seg)
    }

    pub fn spec(&self) -> &EmbeddingModelSpec {
        &self.spec
    }

    pub fn namespace(&self) -> VectorNamespace {
        self.namespace
    }

    pub fn len(&self) -> usize {
        self.chunks.len()
    }

    pub fn is_empty(&self) -> bool {
        self.chunks.is_empty()
    }

    fn insert_chunk(&mut self, mut chunk: SemanticChunk) -> Result<(), String> {
        if chunk.namespace != self.namespace {
            return Err("Chunk namespace mismatch for HNSW segment".into());
        }
        if is_sensitive_material(&chunk.path, "") {
            return Err(format!(
                "Sensitive path rejected from vector index: {}",
                chunk.path
            ));
        }
        chunk.vector =
            validate_and_normalize_vector(&chunk.vector, &self.spec, &chunk.model_fingerprint)?;

        let idx = self.chunks.len();
        let lvl = deterministic_level(&chunk.chunk_id, self.layers.len());
        self.chunks.push(chunk);
        self.node_levels.push(lvl);
        for l in 0..self.layers.len() {
            self.layers[l].push(Vec::new());
        }

        let Some(mut curr_ep) = self.entry_point else {
            self.entry_point = Some(idx);
            self.max_level = lvl;
            return Ok(());
        };

        let query_vec = self.chunks[idx].vector.clone();
        // Greedy descent above `lvl`
        if self.max_level > lvl {
            for l in ((lvl + 1)..=self.max_level).rev() {
                curr_ep = self.greedy_closest(&query_vec, curr_ep, l);
            }
        }

        // Connect neighbors on levels `min(lvl, max_level)..=0`
        let top_connect = lvl.min(self.max_level);
        for l in (0..=top_connect).rev() {
            let candidates = self.search_layer(&query_vec, curr_ep, self.ef_construction, l);
            if let Some(best) = candidates.first() {
                curr_ep = best.idx;
            }
            let selected: Vec<usize> = candidates
                .into_iter()
                .filter(|c| c.idx != idx)
                .take(self.m_max)
                .map(|c| c.idx)
                .collect();
            self.layers[l][idx] = selected.clone();

            let max_deg = if l == 0 { self.m_max * 2 } else { self.m_max };
            for nb in selected {
                if !self.layers[l][nb].contains(&idx) {
                    self.layers[l][nb].push(idx);
                    if self.layers[l][nb].len() > max_deg {
                        let nb_vec = self.chunks[nb].vector.clone();
                        self.layers[l][nb].sort_by(|&a, &b| {
                            let sa = dot_unit(&nb_vec, &self.chunks[a].vector);
                            let sb = dot_unit(&nb_vec, &self.chunks[b].vector);
                            sb.partial_cmp(&sa).unwrap_or(Ordering::Equal)
                        });
                        self.layers[l][nb].truncate(max_deg);
                    }
                }
            }
        }

        if lvl > self.max_level {
            self.entry_point = Some(idx);
            self.max_level = lvl;
        }
        Ok(())
    }

    fn greedy_closest(&self, query_vec: &[f32], mut curr: usize, layer: usize) -> usize {
        let mut curr_sim = dot_unit(query_vec, &self.chunks[curr].vector);
        loop {
            let mut improved = false;
            for &nb in &self.layers[layer][curr] {
                let sim = dot_unit(query_vec, &self.chunks[nb].vector);
                if sim > curr_sim {
                    curr = nb;
                    curr_sim = sim;
                    improved = true;
                }
            }
            if !improved {
                break;
            }
        }
        curr
    }

    fn search_layer(
        &self,
        query_vec: &[f32],
        entry: usize,
        ef: usize,
        layer: usize,
    ) -> Vec<ScoredIdx> {
        let mut visited = vec![false; self.chunks.len()];
        let mut candidates = BinaryHeap::new();
        let mut top_results: BinaryHeap<MinScoredIdx> = BinaryHeap::new();

        let entry_score = dot_unit(query_vec, &self.chunks[entry].vector);
        visited[entry] = true;
        let s0 = ScoredIdx {
            score: entry_score,
            idx: entry,
        };
        candidates.push(s0);
        top_results.push(MinScoredIdx(s0));

        while let Some(curr) = candidates.pop() {
            let worst_best = top_results
                .peek()
                .map(|m| m.0.score)
                .unwrap_or(f32::NEG_INFINITY);
            if curr.score < worst_best && top_results.len() >= ef {
                break;
            }
            for &nb in &self.layers[layer][curr.idx] {
                if visited[nb] {
                    continue;
                }
                visited[nb] = true;
                let sim = dot_unit(query_vec, &self.chunks[nb].vector);
                let worst = top_results
                    .peek()
                    .map(|m| m.0.score)
                    .unwrap_or(f32::NEG_INFINITY);
                if top_results.len() < ef || sim > worst {
                    let item = ScoredIdx {
                        score: sim,
                        idx: nb,
                    };
                    candidates.push(item);
                    top_results.push(MinScoredIdx(item));
                    if top_results.len() > ef {
                        top_results.pop();
                    }
                }
            }
        }

        let mut res: Vec<ScoredIdx> = top_results.into_iter().map(|m| m.0).collect();
        res.sort_by(|a, b| b.cmp(a));
        res
    }

    fn graph_candidates(&self, query: &[f32], ef: usize) -> Vec<ScoredIdx> {
        let Some(mut ep) = self.entry_point else {
            return Vec::new();
        };
        for layer in (1..=self.max_level).rev() {
            ep = self.greedy_closest(query, ep, layer);
        }
        self.search_layer(query, ep, ef, 0)
    }

    /// Run the graph even for small or filtered diagnostic cohorts. Return the
    /// complete search beam so the caller can admit and deduplicate paths before
    /// taking k. A short beam is a measured miss, never an exact refill.
    pub(crate) fn diagnostic_neighbors(
        &self,
        raw_query: &[f32],
        limit: usize,
    ) -> Result<Vec<VectorHit>, String> {
        let q = validate_and_normalize_vector(raw_query, &self.spec, &self.spec.fingerprint())?;
        Ok(self
            .graph_candidates(&q, (limit * 4).max(64))
            .into_iter()
            .map(|cand| {
                let chunk = &self.chunks[cand.idx];
                VectorHit {
                    chunk_id: chunk.chunk_id.clone(),
                    path: chunk.path.clone(),
                    symbol_key: chunk.symbol_key.clone(),
                    start_line: chunk.start_line,
                    end_line: chunk.end_line,
                    similarity: cand.score as f64,
                }
            })
            .collect())
    }

    /// Searches HNSW graph with per-generation `deleted_paths` mask and
    /// `overlay_chunks` exact cosine merge. Falls back to exact cosine scan on
    /// small/sparse sets (`<= 64` chunks).
    pub fn search(
        &self,
        raw_query: &[f32],
        deleted_paths: &BTreeSet<String>,
        overlay_chunks: &[SemanticChunk],
        path_prefix_filter: Option<&str>,
        limit: usize,
        ef_search: usize,
    ) -> Result<Vec<VectorHit>, String> {
        let q = validate_and_normalize_vector(raw_query, &self.spec, &self.spec.fingerprint())?;
        let mut best_by_chunk: BTreeMap<String, VectorHit> = BTreeMap::new();
        let overlay_paths: BTreeSet<&str> =
            overlay_chunks.iter().map(|c| c.path.as_str()).collect();

        // 1. Exact cosine search over live overlay chunks
        for oc in overlay_chunks {
            if oc.namespace != self.namespace || deleted_paths.contains(&oc.path) {
                continue;
            }
            if let Some(pfx) = path_prefix_filter {
                if !oc.path.starts_with(pfx) {
                    continue;
                }
            }
            if let Ok(ov_vec) =
                validate_and_normalize_vector(&oc.vector, &self.spec, &oc.model_fingerprint)
            {
                let sim = dot_unit(&q, &ov_vec) as f64;
                best_by_chunk.insert(
                    oc.chunk_id.clone(),
                    VectorHit {
                        chunk_id: oc.chunk_id.clone(),
                        path: oc.path.clone(),
                        symbol_key: oc.symbol_key.clone(),
                        start_line: oc.start_line,
                        end_line: oc.end_line,
                        similarity: sim,
                    },
                );
            }
        }

        // 2. HNSW search (or exact scan if sparse/filtered)
        let candidates: Vec<ScoredIdx> = if self.chunks.len() <= 64 || path_prefix_filter.is_some()
        {
            let mut all: Vec<ScoredIdx> = self
                .chunks
                .iter()
                .enumerate()
                .map(|(idx, c)| ScoredIdx {
                    score: dot_unit(&q, &c.vector),
                    idx,
                })
                .collect();
            all.sort_by(|a, b| b.cmp(a));
            all
        } else {
            self.graph_candidates(&q, ef_search.max(limit * 4).max(64))
        };

        for cand in candidates {
            let ch = &self.chunks[cand.idx];
            if deleted_paths.contains(&ch.path) || overlay_paths.contains(ch.path.as_str()) {
                continue;
            }
            if let Some(pfx) = path_prefix_filter {
                if !ch.path.starts_with(pfx) {
                    continue;
                }
            }
            best_by_chunk
                .entry(ch.chunk_id.clone())
                .or_insert_with(|| VectorHit {
                    chunk_id: ch.chunk_id.clone(),
                    path: ch.path.clone(),
                    symbol_key: ch.symbol_key.clone(),
                    start_line: ch.start_line,
                    end_line: ch.end_line,
                    similarity: cand.score as f64,
                });
        }

        let mut hits: Vec<VectorHit> = best_by_chunk.into_values().collect();
        hits.sort_by(|a, b| {
            b.similarity
                .partial_cmp(&a.similarity)
                .unwrap_or(Ordering::Equal)
                .then_with(|| a.chunk_id.cmp(&b.chunk_id))
        });
        hits.truncate(limit);
        Ok(hits)
    }

    /// Score every matching chunk. The caller orders the hits after merging
    /// segments so no local cutoff can hide an eligible file.
    pub(crate) fn exact_hits(
        &self,
        raw_query: &[f32],
        include: impl Fn(&str) -> bool,
    ) -> Result<Vec<VectorHit>, String> {
        let q = validate_and_normalize_vector(raw_query, &self.spec, &self.spec.fingerprint())?;
        Ok(self
            .chunks
            .iter()
            .filter(|c| include(&c.path))
            .map(|c| VectorHit {
                chunk_id: c.chunk_id.clone(),
                path: c.path.clone(),
                symbol_key: c.symbol_key.clone(),
                start_line: c.start_line,
                end_line: c.end_line,
                similarity: dot_unit(&q, &c.vector) as f64,
            })
            .collect())
    }

    /// Exhaustive exact cosine oracle used to verify HNSW Recall@10 >= 0.95.
    pub fn exhaustive_search(
        &self,
        raw_query: &[f32],
        deleted_paths: &BTreeSet<String>,
        limit: usize,
    ) -> Result<Vec<VectorHit>, String> {
        let mut hits = self.exact_hits(raw_query, |path| !deleted_paths.contains(path))?;
        hits.sort_by(|a, b| {
            b.similarity
                .partial_cmp(&a.similarity)
                .unwrap_or(Ordering::Equal)
                .then_with(|| a.chunk_id.cmp(&b.chunk_id))
        });
        hits.truncate(limit);
        Ok(hits)
    }
}

/// Manages active and shadow segments per namespace (`Source` vs `Memory`),
/// switching readers atomically only after shadow segment validation succeeds.
#[derive(Debug, Default)]
pub struct LocalVectorStore {
    active: BTreeMap<VectorNamespace, HnswSegment>,
    shadow: BTreeMap<VectorNamespace, HnswSegment>,
}

impl LocalVectorStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn stage_shadow_segment(&mut self, segment: HnswSegment) {
        self.shadow.insert(segment.namespace(), segment);
    }

    pub fn promote_shadow(&mut self, namespace: VectorNamespace) -> bool {
        if let Some(seg) = self.shadow.remove(&namespace) {
            self.active.insert(namespace, seg);
            true
        } else {
            false
        }
    }

    pub fn active_segment(&self, namespace: VectorNamespace) -> Option<&HnswSegment> {
        self.active.get(&namespace)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synth_vec(seed: u64, dim: usize) -> Vec<f32> {
        let mut s = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        let mut out = Vec::with_capacity(dim);
        for _ in 0..dim {
            s = s
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let val = ((s >> 32) as i32 as f32) / (i32::MAX as f32);
            out.push(val);
        }
        out
    }

    #[test]
    fn hnsw_achieves_high_recall_at_10_against_exhaustive_oracle_and_blocks_secrets() {
        let spec = EmbeddingModelSpec {
            provider_id: "local".into(),
            model_id: "code-embed-v1".into(),
            tokenizer_id: "bpe-v1".into(),
            dimension: 32,
        };
        let fp = spec.fingerprint();

        // Reject sensitive `.env` before embedding
        assert!(HnswSegment::build(
            spec.clone(),
            VectorNamespace::Source,
            vec![SemanticChunk {
                chunk_id: "secret".into(),
                namespace: VectorNamespace::Source,
                path: "config/.env".into(),
                symbol_key: None,
                start_line: 1,
                end_line: 2,
                source_digest: "sha256:0".into(),
                model_fingerprint: fp.clone(),
                vector: synth_vec(1, 32),
            }]
        )
        .is_err());

        // Build 300 chunks (> 64 so full multi-layer HNSW graph search runs!)
        let mut chunks = Vec::new();
        for i in 0..300u64 {
            chunks.push(SemanticChunk {
                chunk_id: format!("chunk-{i}"),
                namespace: VectorNamespace::Source,
                path: format!("src/mod_{i}.ts"),
                symbol_key: Some(format!("sym_{i}")),
                start_line: 1,
                end_line: 20,
                source_digest: format!("sha256:{i}"),
                model_fingerprint: fp.clone(),
                vector: synth_vec(i + 100, 32),
            });
        }
        let segment = HnswSegment::build(spec, VectorNamespace::Source, chunks).unwrap();
        let deleted = BTreeSet::new();

        let mut total_recall = 0.0;
        let queries = 25u64;
        for q_idx in 0..queries {
            let qv = synth_vec(q_idx + 10_000, 32);
            let approx = segment.search(&qv, &deleted, &[], None, 10, 96).unwrap();
            let exact = segment.exhaustive_search(&qv, &deleted, 10).unwrap();
            let exact_ids: BTreeSet<&str> = exact.iter().map(|h| h.chunk_id.as_str()).collect();
            let overlap = approx
                .iter()
                .filter(|h| exact_ids.contains(h.chunk_id.as_str()))
                .count();
            total_recall += (overlap as f64) / 10.0;
        }
        let mean_recall = total_recall / (queries as f64);
        assert!(
            mean_recall >= 0.95,
            "Expected HNSW Recall@10 >= 0.95, got {mean_recall:.4}"
        );
    }
}
