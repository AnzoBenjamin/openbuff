//! Source-only semantic index. The host owns provider consent and identity. Only
//! derived names leave this engine. Drafts and pending writes mask the base and
//! never become embedding inputs. A chunk depends only on its own source bytes.
use super::{pending::disk_text, view::QueryView, *};
use crate::rank::TOP_CANDIDATES_PER_CHANNEL as TOP;
use crate::vector::{
    is_sensitive_material, validate_and_normalize_vector, EmbeddingModelSpec, HnswSegment,
    SemanticChunk, VectorHit, VectorNamespace,
};
use rusqlite::TransactionBehavior;

pub(super) const PRODUCER: &str = "source-names-v1";
const MAX_BATCH: usize = 64;
const MAX_DIM: usize = 8192;

// Chunk and vector rows are immutable. Deletion and replacement happen inside
// the generation's publication transaction, including every shadow model.
pub(super) fn ensure_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS source_chunks (
            id INTEGER PRIMARY KEY, repo TEXT NOT NULL, tree TEXT NOT NULL,
            path TEXT NOT NULL, digest TEXT NOT NULL, start INTEGER NOT NULL,
            end INTEGER NOT NULL, description TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS source_chunk_path ON source_chunks(repo,tree,path,start);
        CREATE TABLE IF NOT EXISTS source_models (
            repo TEXT NOT NULL, tree TEXT NOT NULL, model TEXT NOT NULL, dimension INTEGER NOT NULL,
            PRIMARY KEY (repo,tree,model)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS source_vectors (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, chunk INTEGER NOT NULL, model TEXT NOT NULL,
            coords BLOB NOT NULL, UNIQUE(chunk,model)
        );
        CREATE TRIGGER IF NOT EXISTS remove_source_vectors AFTER DELETE ON source_chunks BEGIN
            DELETE FROM source_vectors WHERE chunk=old.id;
        END;
        CREATE TRIGGER IF NOT EXISTS remove_source_chunks AFTER DELETE ON worktree_files BEGIN
            DELETE FROM source_chunks WHERE repo=old.repository_id AND tree=old.worktree_id AND path=old.path;
        END;
    ",
    )
    .map_err(|e| e.to_string())
}

fn denied(path: &str, text: &str) -> bool {
    path.len() > 512
        || path.chars().any(char::is_control)
        || path.to_ascii_lowercase().split('/').any(|part| {
            part.starts_with('.')
                || part.starts_with("secrets.")
                || part.starts_with("credentials.")
                || matches!(part, "secrets" | "credentials" | "id_dsa" | "id_ecdsa")
                || part.ends_with(".p12")
                || part.ends_with(".pfx")
        })
        || is_sensitive_material(path, path)
        || is_sensitive_material(path, text)
        || [
            "PRIVATE KEY-----",
            "github_pat_",
            "gho_",
            "sk-",
            "Bearer ",
            "ASIA",
            "AIza",
            "xoxb-",
        ]
        .iter()
        .any(|m| text.contains(m) || path.contains(m))
}

pub(super) fn inventory(
    conn: &Connection,
    h: &ScopedHandle,
    path: &str,
    digest: &str,
    text: &str,
    facts: &ParsedFileFacts,
) -> rusqlite::Result<()> {
    conn.prepare_cached("DELETE FROM source_chunks WHERE repo=?1 AND tree=?2 AND path=?3")?
        .execute(params![h.repository_id, h.worktree_id, path])?;
    if denied(path, text) || text.contains('\0') || text.is_empty() {
        return Ok(());
    }
    let mut stmt = conn.prepare_cached(
        "INSERT INTO source_chunks(repo,tree,path,digest,start,end,description)
        VALUES (?1,?2,?3,?4,?5,?6,?7)",
    )?;
    let mut add = |start: u32, end: u32, kind: &str, name: &str| -> rusqlite::Result<()> {
        if name.len() <= 256
            && !name.chars().any(char::is_control)
            && !name.contains(['=', '@', '/', '\\'])
        {
            let description = format!("{path}\n{} {kind} {name}", facts.language);
            stmt.execute(params![
                h.repository_id,
                h.worktree_id,
                path,
                digest,
                start,
                end,
                description
            ])?;
        }
        Ok(())
    };
    for s in &facts.symbols {
        add(s.start_line, s.end_line, &s.kind, &s.name)?;
    }
    if facts.symbols.is_empty() && facts.language != "text" {
        add(1, 1, "file", "")?;
    }
    Ok(())
}

pub(super) fn coverage(
    conn: &Connection,
    h: &ScopedHandle,
) -> rusqlite::Result<VectorCoverageSummary> {
    let scope = params![h.repository_id, h.worktree_id];
    let total = conn.query_row(
        "SELECT count(*) FROM source_chunks WHERE repo=?1 AND tree=?2",
        scope,
        |r| r.get::<_, i64>(0),
    )? as usize;
    let best = conn
        .query_row(
            "SELECT v.model,count(*) AS n FROM source_chunks c
        JOIN source_vectors v ON v.chunk=c.id WHERE c.repo=?1 AND c.tree=?2
        GROUP BY v.model ORDER BY n DESC,v.model LIMIT 1",
            scope,
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as usize)),
        )
        .optional()?;
    Ok(VectorCoverageSummary {
        enabled: best.is_some(),
        indexed_chunks: best.as_ref().map_or(0, |m| m.1),
        model_fingerprint: best.map(|m| m.0),
        total_eligible_chunks: total,
    })
}

pub(super) fn compatible(head: &GenerationManifest) -> bool {
    head.producer_hashes
        .get("semantic")
        .is_some_and(|s| s == PRODUCER)
        && head
            .producer_hashes
            .get("structural")
            .is_some_and(|s| s == PRODUCER_STRUCTURAL_VERSION)
}

fn fingerprint(params: &Value) -> Result<&str, String> {
    params["modelFingerprint"]
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 256
                && !s.chars().any(|c| c.is_control() || c.is_whitespace())
        })
        .ok_or_else(|| "Invalid modelFingerprint".into())
}

// The host fingerprint covers provider, endpoint, model and tokenizer. Pin the
// first accepted dimension separately, even when all source files are removed.
fn spec(model: &str, dimension: usize) -> EmbeddingModelSpec {
    EmbeddingModelSpec {
        provider_id: "host".into(),
        model_id: model.into(),
        tokenizer_id: PRODUCER.into(),
        dimension,
    }
}

fn coords(value: &Value) -> Option<Vec<f32>> {
    let values = value
        .as_array()
        .filter(|v| (1..=MAX_DIM).contains(&v.len()))?;
    values
        .iter()
        .map(|v| v.as_f64().map(|x| x as f32))
        .collect()
}

struct Batch<'a> {
    conn: &'a Connection,
    h: &'a ScopedHandle,
    model: &'a str,
    view: QueryView<'a>,
    current: BTreeMap<String, bool>,
}

impl Batch<'_> {
    // Recheck the selected bytes at both sides of the potentially slow provider
    // call. Even on a cold attach a cached file must still match on disk.
    fn fresh(&mut self, path: &str, digest: &str) -> bool {
        *self.current.entry(path.to_owned()).or_insert_with(|| {
            self.view.base_eligible(path)
                && disk_text(Path::new(&self.h.canonical_root), path).is_some_and(|text| {
                    !denied(path, &text) && content_sha256(text.as_bytes()) == digest
                })
        })
    }

    fn id(&self, path: &str, digest: &str, start: u32, end: u32, text: &str) -> String {
        let h = self.h;
        content_sha256(
            json!([
                PRODUCER,
                PRODUCER_STRUCTURAL_VERSION,
                h.repository_id,
                h.worktree_id,
                self.model,
                path,
                digest,
                start,
                end,
                text
            ])
            .to_string()
            .as_bytes(),
        )
    }

    fn inputs(&mut self, limit: usize, generation: i64) -> rusqlite::Result<Value> {
        let h = self.h;
        let mut stmt = self.conn.prepare_cached(
            "SELECT c.path,c.digest,c.start,c.end,c.description
            FROM source_chunks c JOIN worktree_files f ON f.repository_id=c.repo AND f.worktree_id=c.tree
                AND f.path=c.path AND f.content_sha256=c.digest
            WHERE c.repo=?1 AND c.tree=?2 AND NOT EXISTS
                (SELECT 1 FROM source_vectors v WHERE v.chunk=c.id AND v.model=?3)
            ORDER BY c.path,c.start,c.id",
        )?;
        let mut rows = stmt.query(params![h.repository_id, h.worktree_id, self.model])?;
        let mut inputs = Vec::new();
        let mut remaining = 0;
        let mut complete = self.view.live.is_empty();
        while let Some(row) = rows.next()? {
            let path = row.get_ref(0)?.as_str()?;
            if !self.view.base_eligible(path) {
                complete = false;
                continue;
            }
            if inputs.len() >= limit {
                remaining += 1;
                continue;
            }
            let digest = row.get_ref(1)?.as_str()?;
            if !self.fresh(path, digest) {
                complete = false;
                continue;
            }
            let (start, end, text) = (row.get(2)?, row.get(3)?, row.get_ref(4)?.as_str()?);
            inputs.push(
                json!({"path":path,"chunkId":self.id(path,digest,start,end,text),
                "sourceDigest":digest,"startLine":start,"endLine":end,"text":text}),
            );
        }
        let mut result = json!({"inputs":inputs,"remaining":remaining});
        // This generation is complete only after the caller has successfully
        // submitted every input. Never certify a skipped or masked chunk.
        if complete && remaining == 0 {
            result["inventoryGeneration"] = json!(generation);
        }
        Ok(result)
    }

    fn submit(&mut self, inputs: &[Value]) -> rusqlite::Result<Value> {
        let (h, model) = (self.h, self.model);
        let mut dimension: Option<usize> = self
            .conn
            .query_row(
                "SELECT dimension FROM source_models WHERE repo=?1 AND tree=?2 AND model=?3",
                params![h.repository_id, h.worktree_id, model],
                |r| r.get::<_, u32>(0),
            )
            .optional()?
            .map(|n| n as usize);
        let mut stmt = self.conn.prepare_cached(
            "SELECT c.id,c.description FROM source_chunks c
            JOIN worktree_files f ON f.repository_id=c.repo AND f.worktree_id=c.tree AND f.path=c.path
            WHERE c.repo=?1 AND c.tree=?2 AND c.path=?3 AND c.start=?4 AND c.end=?5
                AND c.digest=?6 AND c.digest=f.content_sha256",
        )?;
        let mut insert = self.conn.prepare_cached(
            "INSERT INTO source_vectors(chunk,model,coords)
            VALUES (?1,?2,?3) ON CONFLICT(chunk,model) DO NOTHING",
        )?;
        let mut accepted = 0;
        for item in inputs {
            let (Some(path), Some(digest), Some(start), Some(end), Some(raw)) = (
                item["path"].as_str(),
                item["sourceDigest"].as_str(),
                item["startLine"].as_u64().and_then(|n| n.try_into().ok()),
                item["endLine"].as_u64().and_then(|n| n.try_into().ok()),
                coords(&item["vector"]),
            ) else {
                continue;
            };
            let spec = spec(model, dimension.unwrap_or(raw.len()));
            let Ok(unit) = validate_and_normalize_vector(&raw, &spec, &spec.fingerprint()) else {
                continue;
            };
            let mut rows = stmt.query(params![
                h.repository_id,
                h.worktree_id,
                path,
                start,
                end,
                digest
            ])?;
            while let Some(row) = rows.next()? {
                let description = row.get_ref(1)?.as_str()?;
                if item["chunkId"] != self.id(path, digest, start, end, description)
                    || !self.fresh(path, digest)
                {
                    continue;
                }
                if dimension.is_none() {
                    self.conn.execute(
                        "INSERT INTO source_models VALUES (?1,?2,?3,?4)",
                        params![h.repository_id, h.worktree_id, model, unit.len() as u32],
                    )?;
                    dimension = Some(unit.len());
                }
                let bytes: Vec<u8> = unit.iter().flat_map(|v| v.to_le_bytes()).collect();
                accepted += insert.execute(params![row.get::<_, i64>(0)?, model, bytes])?;
                break;
            }
        }
        Ok(json!({"accepted":accepted}))
    }
}

impl IntelligenceEngine {
    pub(super) fn op_vectors(&mut self, method: &str, params: &Value) -> Result<Value, String> {
        let h = self.require_handle(params)?;
        let model = fingerprint(params)?;
        let write = method == "submit_vectors";
        if params
            .get("exclude")
            .is_some_and(|v| !v.as_array().is_some_and(|a| a.iter().all(Value::is_string)))
        {
            return Err("Invalid exclude list".into());
        }
        let wt = self
            .worktrees
            .entry((h.repository_id.clone(), h.worktree_id.clone()))
            .or_default();
        wt.vector_requests += 1;
        let matcher = wt.observe_watch(&h);
        let behavior = if write {
            TransactionBehavior::Immediate
        } else {
            TransactionBehavior::Deferred
        };
        let tx = self
            .conn
            .transaction_with_behavior(behavior)
            .map_err(|e| e.to_string())?;
        let request = if write {
            Some(RequestReceipt::new(&h, method, params)?)
        } else {
            None
        };
        if let Some(receipt) = &request {
            if let Some(result) = receipt.replay(&tx)? {
                return Ok(result);
            }
        }
        let head = read_head_manifest(&tx, &h.repository_id, &h.worktree_id)?;
        if !head.as_ref().is_some_and(compatible) {
            return Ok(if write {
                json!({"accepted":0})
            } else {
                json!({"inputs":[],"remaining":0})
            });
        }
        wt.sync_overlay(&tx, &h, &matcher)?;
        let view = QueryView::new(&tx, &h, &matcher, wt, None, params);
        let mut batch = Batch {
            conn: &tx,
            h: &h,
            model,
            view,
            current: BTreeMap::new(),
        };
        let result = if write {
            let inputs = params["inputs"]
                .as_array()
                .filter(|a| a.len() <= MAX_BATCH)
                .ok_or("Invalid vector batch")?;
            batch.submit(inputs)
        } else {
            let limit = params["limit"]
                .as_u64()
                .ok_or("Missing embedding input limit")?
                .min(MAX_BATCH as u64);
            batch.inputs(limit as usize, head.as_ref().unwrap().generation)
        }
        .map_err(|e| e.to_string())?;
        drop(batch);
        if let (Some(receipt), Some(head)) = (request, head) {
            receipt.persist(&tx, &result, head.generation, head.journal_cursor)?;
        }
        crate::control::commit(|| tx.commit().map_err(|e| e.to_string()))?;
        Ok(result)
    }
}

// A monotone insertion sequence partitions immutable vectors into bounded
// segments. Between publications only inserts are possible. A publication can
// remove rows, so also check the generation. Keep only the last queried scope
// resident. All models remain independently addressable on disk.
const SEGMENT_SIZE: i64 = 1024;

#[derive(Default)]
pub(super) struct VectorCache {
    basis: Option<(String, String, String, i64, i64)>,
    segments: BTreeMap<(i64, i64), Segment>,
}

struct Segment {
    graph: HnswSegment,
    digests: BTreeMap<String, String>,
}

impl Segment {
    fn load(
        conn: &Connection,
        h: &ScopedHandle,
        spec: &EmbeddingModelSpec,
        block: i64,
    ) -> rusqlite::Result<Self> {
        let mut stmt = conn.prepare_cached(
            "SELECT c.path,c.digest,c.start,c.end,v.coords,c.description
            FROM source_vectors v JOIN source_chunks c ON v.chunk=c.id
            JOIN worktree_files f ON f.repository_id=c.repo AND f.worktree_id=c.tree
                AND f.path=c.path AND f.content_sha256=c.digest
            WHERE v.seq>?1 AND v.seq<=?2 AND c.repo=?3 AND c.tree=?4 AND v.model=?5 ORDER BY v.seq",
        )?;
        let mut rows = stmt.query(params![
            block * SEGMENT_SIZE,
            (block + 1) * SEGMENT_SIZE,
            h.repository_id,
            h.worktree_id,
            spec.model_id
        ])?;
        let mut chunks = Vec::new();
        let mut digests = BTreeMap::new();
        while let Some(row) = rows.next()? {
            let path: String = row.get(0)?;
            let digest: String = row.get(1)?;
            let (start_line, end_line) = (row.get(2)?, row.get(3)?);
            let bytes = row.get_ref(4)?.as_blob()?;
            if bytes.len() != spec.dimension * 4 {
                return Err(rusqlite::Error::InvalidQuery);
            }
            let vector = bytes
                .chunks_exact(4)
                .map(|v| f32::from_le_bytes(v.try_into().unwrap()))
                .collect();
            let chunk_id = content_sha256(
                json!([&path, start_line, end_line, row.get_ref(5)?.as_str()?])
                    .to_string()
                    .as_bytes(),
            );
            digests.insert(path.clone(), digest.clone());
            chunks.push(SemanticChunk {
                chunk_id,
                namespace: VectorNamespace::Source,
                path,
                symbol_key: None,
                start_line,
                end_line,
                source_digest: digest,
                model_fingerprint: spec.fingerprint(),
                vector,
            });
        }
        let graph = HnswSegment::build(spec.clone(), VectorNamespace::Source, chunks)
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        Ok(Self { graph, digests })
    }

    fn hits(
        &self,
        query: &[f32],
        view: &QueryView<'_>,
        filtered: bool,
    ) -> Result<(Vec<VectorHit>, bool), String> {
        if !filtered && self.graph.len() > 64 {
            let hits = self
                .graph
                .search(query, &BTreeSet::new(), &[], None, TOP, 64)?;
            let distinct: BTreeSet<_> = hits.iter().map(|v| &v.path).collect();
            if distinct.len() == TOP || hits.len() == self.graph.len() {
                return Ok((hits, true));
            }
        }
        self.graph
            .exact_hits(query, |path| {
                !view.live.contains_key(path) && view.matches_scope(path)
            })
            .map(|hits| (hits, false))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum SearchMode {
    Automatic,
    Exhaustive,
    GraphProbe,
}

pub(super) struct VectorResults {
    pub candidates: Vec<ChannelCandidate>,
    pub used_hnsw: bool,
}

impl VectorCache {
    fn refresh(
        &mut self,
        conn: &Connection,
        h: &ScopedHandle,
        spec: &EmbeddingModelSpec,
        generation: i64,
    ) -> rusqlite::Result<()> {
        let last: i64 = conn
            .query_row(
                "SELECT seq FROM sqlite_sequence WHERE name='source_vectors'",
                [],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or_default();
        let basis = (
            h.repository_id.clone(),
            h.worktree_id.clone(),
            spec.model_id.clone(),
            generation,
            last,
        );
        if self.basis.as_ref() == Some(&basis) {
            return Ok(());
        }
        let mut stmt = conn.prepare_cached(
            "SELECT (v.seq-1)/?4, max(v.seq), count(*)
            FROM source_chunks c JOIN source_vectors v ON v.chunk=c.id
            WHERE c.repo=?1 AND c.tree=?2 AND v.model=?3 GROUP BY (v.seq-1)/?4",
        )?;
        let mut rows = stmt.query(params![
            h.repository_id,
            h.worktree_id,
            spec.model_id,
            SEGMENT_SIZE
        ])?;
        let mut live = BTreeSet::new();
        while let Some(row) = rows.next()? {
            // Globally unique, never reused seq values mean max+count changes
            // for any combination of insertions and deletions in this block.
            let key = (row.get(1)?, row.get(2)?);
            live.insert(key);
            if let std::collections::btree_map::Entry::Vacant(v) = self.segments.entry(key) {
                v.insert(Segment::load(conn, h, spec, row.get(0)?)?);
            }
        }
        self.segments.retain(|key, _| live.contains(key));
        self.basis = Some(basis);
        Ok(())
    }

    pub(super) fn candidates(
        &mut self,
        conn: &Connection,
        h: &ScopedHandle,
        view: &QueryView<'_>,
        params: &Value,
        head: Option<&GenerationManifest>,
        verify: bool,
        mode: SearchMode,
    ) -> Result<VectorResults, &'static str> {
        let model = fingerprint(params).map_err(|_| "vector:invalid")?;
        let query = coords(&params["queryVector"]).ok_or("vector:invalid")?;
        let head = head.filter(|m| compatible(m)).ok_or("vector:unavailable")?;
        let dim = conn
            .query_row(
                "SELECT dimension FROM source_models WHERE repo=?1 AND tree=?2 AND model=?3",
                params![h.repository_id, h.worktree_id, model],
                |r| r.get::<_, u32>(0),
            )
            .optional()
            .map_err(|_| "vector:unavailable")?
            .ok_or("vector:empty")?;
        let spec = spec(model, dim as usize);
        let query = validate_and_normalize_vector(&query, &spec, &spec.fingerprint())
            .map_err(|_| "vector:invalid")?;
        if self.refresh(conn, h, &spec, head.generation).is_err() {
            *self = Self::default();
            return Err("vector:unavailable");
        }
        // Cache directory exclusions are present on every SDK request. Probe
        // the ranked page and refill exhaustively if exclusions remove hits.
        let filtered = mode != SearchMode::Automatic
            || verify
            || !view.live.is_empty()
            || params["pathPrefix"].as_str().is_some_and(|s| !s.is_empty())
            || ["pathPrefixes", "fileTypes"]
                .iter()
                .any(|k| params[*k].as_array().is_some_and(|v| !v.is_empty()));
        let mut hits = Vec::new();
        let mut used_hnsw = false;
        for segment in self.segments.values() {
            let (mut page, mut approximate) = if mode == SearchMode::GraphProbe {
                (
                    segment
                        .graph
                        .diagnostic_neighbors(&query, TOP)
                        .map_err(|_| "vector:unavailable")?,
                    true,
                )
            } else {
                segment
                    .hits(&query, view, filtered)
                    .map_err(|_| "vector:unavailable")?
            };
            if !filtered
                && page.len() < segment.graph.len()
                && page.iter().any(|hit| !view.base_eligible(&hit.path))
            {
                (page, approximate) = segment
                    .hits(&query, view, true)
                    .map_err(|_| "vector:unavailable")?;
            }
            used_hnsw |= approximate;
            hits.extend(
                page.into_iter()
                    .filter(|hit| hit.similarity > 0.0)
                    .map(|hit| (hit, segment)),
            );
        }
        hits.sort_by(|(a, _), (b, _)| {
            b.similarity
                .total_cmp(&a.similarity)
                .then_with(|| a.chunk_id.cmp(&b.chunk_id))
        });
        let mut seen = BTreeSet::new();
        let mut out = Vec::new();
        for (hit, segment) in hits {
            if !seen.insert(hit.path.clone()) || !view.base_eligible(&hit.path) {
                continue;
            }
            if verify
                && !disk_text(Path::new(&h.canonical_root), &hit.path).is_some_and(|text| {
                    segment.digests.get(&hit.path) == Some(&content_sha256(text.as_bytes()))
                })
            {
                continue;
            }
            out.push(ChannelCandidate {
                path: hit.path,
                raw_score: hit.similarity,
                producer: format!("{PRODUCER}:{model}"),
                match_kind: "semantic".into(),
                start_line: hit.start_line,
                end_line: hit.end_line,
                from_overlay: false,
                confidence: hit.similarity.clamp(0.0, 1.0),
            });
            if out.len() == TOP {
                break;
            }
        }
        if out.is_empty() && mode != SearchMode::GraphProbe {
            return Err("vector:empty");
        }
        Ok(VectorResults {
            candidates: out,
            used_hnsw,
        })
    }
}
