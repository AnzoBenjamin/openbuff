//! Offline E1 oracle. Both paths use the same normalized, eligible source segment.
use openbuff_intelligence_core::vector::{
    EmbeddingModelSpec, HnswSegment, SemanticChunk, VectorNamespace,
};
use serde::Deserialize;
use std::{collections::BTreeSet, io};

#[derive(Deserialize)]
struct Fixture {
    items: Vec<Vec<f32>>,
    queries: Vec<Vec<f32>>,
}

fn main() -> Result<(), String> {
    let Fixture { items, queries } =
        serde_json::from_reader(io::stdin().lock()).map_err(|err| err.to_string())?;
    // A prefix filter or <= 64 chunks selects the exact fallback in search().
    if items.len() <= 64 || queries.is_empty() {
        return Err("E1 requires an approximate segment and held-out queries".into());
    }
    let spec = EmbeddingModelSpec {
        provider_id: "offline-fixture".into(),
        model_id: "e1-clusters-v1".into(),
        tokenizer_id: "none".into(),
        dimension: items[0].len(),
    };
    let chunks = items
        .into_iter()
        .enumerate()
        .map(|(i, vector)| SemanticChunk {
            chunk_id: format!("vec-{i}"),
            namespace: VectorNamespace::Source,
            path: format!("src/item_{i}.ts"),
            symbol_key: None,
            start_line: 1,
            end_line: 1,
            source_digest: format!("fixture-{i}"),
            model_fingerprint: spec.fingerprint(),
            vector,
        })
        .collect();
    let segment = HnswSegment::build(spec, VectorNamespace::Source, chunks)?;
    let deleted = BTreeSet::new();
    let mut overlaps = Vec::new();
    for query in queries {
        let approximate = segment.search(&query, &deleted, &[], None, 10, 64)?;
        let exact = segment.exhaustive_search(&query, &deleted, 10)?;
        let ids: BTreeSet<_> = exact.iter().map(|hit| &hit.chunk_id).collect();
        if ids.len() != 10 {
            return Err("exhaustive oracle did not return ten distinct IDs".into());
        }
        let found: BTreeSet<_> = approximate.iter().map(|hit| &hit.chunk_id).collect();
        overlaps.push(ids.intersection(&found).count());
    }
    println!("{}", serde_json::json!(overlaps));
    Ok(())
}
