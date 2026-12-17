//! Optional compiler edges are immutable, checksummed objects of the published
//! generation. A producer replaces only its own contribution in one transaction.
use super::*;
use crate::dependency_graph::{EdgeLayer, GraphEdge};

const KEY: &str = "scip";
const MAX_BYTES: usize = 32 * 1024 * 1024;
pub(super) type Edges = BTreeMap<String, BTreeSet<(String, String)>>;

fn load(dir: &Path, manifest: &GenerationManifest) -> Result<Edges, String> {
    let Some(sha) = manifest.segment_checksums.get(KEY) else {
        return Ok(Edges::new());
    };
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid compiler reference checksum".into());
    }
    let file = dir.join(sha);
    let meta = std::fs::symlink_metadata(&file).map_err(|err| err.to_string())?;
    if !meta.is_file() || meta.len() > MAX_BYTES as u64 {
        return Err("Invalid compiler reference object".into());
    }
    let raw = std::fs::read(file).map_err(|err| err.to_string())?;
    if content_sha256(&raw) != format!("sha256:{sha}") {
        return Err("Corrupt compiler reference object".into());
    }
    serde_json::from_slice(&raw).map_err(|err| err.to_string())
}

pub(super) fn install(graph: &mut DependencyGraph, edges: Edges) {
    graph.clear_precise_edges();
    let mut by_file = BTreeMap::<String, Vec<GraphEdge>>::new();
    for (producer, pairs) in edges {
        for (from, to) in pairs {
            by_file.entry(from.clone()).or_default().push(GraphEdge {
                from,
                to,
                producer: producer.clone(),
                layer: EdgeLayer::Scip,
                kind: "references".into(),
                confidence: 1.0,
            });
        }
    }
    for (file, rows) in by_file {
        graph.set_layer_edges(&file, EdgeLayer::Scip, rows);
    }
}

pub(super) fn hydrate(
    dir: &Path,
    head: Option<&GenerationManifest>,
    graph: &mut DependencyGraph,
) -> Result<(), String> {
    if let Some(m) = head.filter(|m| m.segment_checksums.contains_key(KEY)) {
        install(graph, load(dir, m)?);
    }
    Ok(())
}

fn save(conn: &Connection, dir: &Path, edges: &Edges, now: i64) -> Result<String, String> {
    let data = serde_json::to_vec(edges).map_err(|err| err.to_string())?;
    if data.len() > MAX_BYTES {
        return Err("Compiler reference segment exceeds size limit".into());
    }
    write_synced_artifact(conn, dir, KEY, &data, now)
}

/// Stage the compiler layer for installation only after publication commits.
/// An empty replacement clears the old edges. None leaves the layer alone.
pub(super) fn reconcile(
    conn: &Connection,
    dir: &Path,
    head: Option<&GenerationManifest>,
    invalidated: &[String],
    now: i64,
) -> Result<(Option<String>, Option<Edges>), String> {
    let Some(head) = head.filter(|m| m.segment_checksums.contains_key(KEY)) else {
        return Ok((None, None));
    };
    let mut edges = load(dir, head)?;
    let changed: BTreeSet<_> = invalidated.iter().collect();
    edges.retain(|_, pairs| {
        pairs.retain(|(from, to)| !changed.contains(from) && !changed.contains(to));
        !pairs.is_empty()
    });
    let digest = if edges.is_empty() {
        None
    } else {
        Some(save(conn, dir, &edges, now)?)
    };
    Ok((digest, Some(edges)))
}

pub(super) fn bind(manifest: &mut GenerationManifest, sha: Option<String>) {
    manifest.segment_checksums.remove(KEY);
    manifest.producer_hashes.remove(KEY);
    if let Some(sha) = sha {
        manifest
            .producer_hashes
            .insert(KEY.into(), "scip-file-edges-v1".into());
        manifest.segment_checksums.insert(KEY.into(), sha);
    }
    if let Some(summary) = manifest.segment_checksums.get("summary") {
        manifest.retrieval_digest = match manifest.segment_checksums.get(KEY) {
            Some(compiler) => content_sha256(format!("{summary}:{compiler}").as_bytes()),
            None => summary.clone(),
        };
    }
}

impl IntelligenceEngine {
    pub(super) fn op_precise(&mut self, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        let receipt = RequestReceipt::new(&h, "submit_precise", params)?;
        let op_id = params["operationId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("Missing operationId")?;
        let producer = params["producer"]
            .as_str()
            .filter(|p| !p.trim().is_empty() && p.len() <= 256 && !p.chars().any(char::is_control))
            .ok_or("Invalid compiler producer")?;
        let rows = params["edges"]
            .as_array()
            .filter(|a| a.len() <= 100_000)
            .ok_or("Invalid compiler edge batch")?;
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        if let Some(result) = receipt.replay(&tx)? {
            return Ok(result);
        }
        let mut head = read_head_manifest(&tx, &h.repository_id, &h.worktree_id)?
            .ok_or("Missing source generation")?;
        let generation = head.generation;
        let epoch = head.epoch;
        if params["generation"] != generation
            || params["sourceDigest"] != head.source_digest
            || params["expectedEpoch"].as_i64().unwrap_or(1) != epoch
        {
            return Err("Stale compiler source generation".into());
        }
        let root = Path::new(&h.canonical_root);
        let wt = self
            .worktrees
            .entry((h.repository_id.clone(), h.worktree_id.clone()))
            .or_default();
        let matcher = wt.observe_watch(&h);
        wt.sync_overlay(&tx, &h, &matcher)?;
        let mut pairs = BTreeSet::new();
        let mut checked = BTreeSet::new();
        {
            let view = view::QueryView::new(&tx, &h, &matcher, wt, None, params);
            for row in rows {
                let from = row["from"].as_str().ok_or("Missing origin")?;
                let to = row["to"].as_str().ok_or("Missing target")?;
                for path in [from, to] {
                    if !checked.insert(path) {
                        continue;
                    }
                    if !view.base_eligible(path) {
                        return Err("Ineligible compiler reference".into());
                    }
                    let digest: String = tx.query_row("SELECT content_sha256 FROM worktree_files WHERE repository_id=?1 AND worktree_id=?2 AND path=?3", params![h.repository_id,h.worktree_id,path], |r| r.get(0)).map_err(|_| "Unknown compiler reference")?;
                    if pending::disk_text(root, path)
                        .is_none_or(|text| content_sha256(text.as_bytes()) != digest)
                    {
                        return Err("Compiler source changed".into());
                    }
                }
                if from != to {
                    pairs.insert((from.to_owned(), to.to_owned()));
                }
            }
        }
        let accepted = pairs.len();
        let mut edges = load(&self.objects_dir, &head)?;
        if pairs.is_empty() {
            edges.remove(producer);
        } else {
            edges.insert(producer.to_owned(), pairs);
        }
        let now = now_ms();
        let digest = if edges.is_empty() {
            None
        } else {
            Some(save(&tx, &self.objects_dir, &edges, now)?)
        };
        bind(&mut head, digest);
        let objects: Vec<_> = head.segment_checksums.values().cloned().collect();
        let retrieval = head.retrieval_digest.clone();
        let matcher = wt.observe_watch(&h);
        if wt.overlay_revision() != head.journal_cursor
            || !wt.unresolved_gaps(Some(&head), &matcher).is_empty()
        {
            return Err("Compiler source pending reconciliation".into());
        }
        let outcome =
            publish_in_transaction(&tx, op_id, generation, epoch, head, &objects, &[], now)?;
        if !outcome.committed {
            return Err(outcome.reason);
        }
        let result = json!({"state":"completed","generation":outcome.generation,"operationId":op_id,"retrievalDigest":retrieval,"accepted":accepted});
        receipt.persist(&tx, &result, outcome.generation, outcome.journal_cursor)?;
        crate::control::commit(|| tx.commit().map_err(|e| e.to_string()))?;
        install(std::sync::Arc::make_mut(&mut wt.graph), edges);
        wt.indexed_generation = Some(outcome.generation);
        wt.graph_generation = Some(outcome.generation);
        Ok(result)
    }
}
