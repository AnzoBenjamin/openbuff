//! Reconciliation stages source I/O and CPU work before acquiring the SQLite
//! publication fence. A private scratch database bounds resident batch memory.
use super::*;
use crate::control::{checkpoint, read_file};
use crate::symbols::{
    lookup_file_cached,
    workers::{ParseTask, ParserPool},
    ParseCacheEntry,
};

#[derive(Serialize, Deserialize)]
struct StagedFile {
    path: String,
    digest: String,
    byte_len: i64,
    mtime_ns: i64,
    text: Option<String>,
    facts: Option<ParsedFileFacts>,
    cache: Option<ParseCacheEntry>,
    unchanged: bool,
}
pub(super) struct Staging {
    conn: Option<Connection>,
    file: PathBuf,
    pub hashed: usize,
    pub parsed: usize,
    pub changed: Vec<String>,
    #[cfg(all(unix, any(test, target_os = "macos")))]
    pub stamps: Vec<(String, crate::watch::StartupStamp)>,
}
impl Drop for Staging {
    fn drop(&mut self) {
        self.conn.take();
        let _ = std::fs::remove_file(&self.file);
    }
}
struct PendingFile {
    staged: StagedFile,
    task: Option<ParseTask>,
}
impl Staging {
    fn new(state: &Path) -> Result<Self, String> {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let file = state.join(format!("stage-{}-{nonce}.sqlite", std::process::id()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(&file).map_err(|e| e.to_string())?;
        let conn = Connection::open(&file).map_err(|e| e.to_string())?;
        conn.execute_batch("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-4096; CREATE TABLE staged (path TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID;").map_err(|e|e.to_string())?;
        Ok(Self {
            conn: Some(conn),
            file,
            hashed: 0,
            parsed: 0,
            changed: Vec::new(),
            #[cfg(all(unix, any(test, target_os = "macos")))]
            stamps: Vec::new(),
        })
    }
    fn flush(&mut self, pending: &mut Vec<PendingFile>) -> Result<(), String> {
        for mut file in pending.drain(..) {
            checkpoint()?;
            if let Some(task) = file.task {
                let entry = task.wait()?;
                file.staged.facts = Some(entry.for_path(&file.staged.path));
                file.staged.cache = Some(entry);
                self.parsed += 1;
            }
            if !file.staged.unchanged {
                self.changed.push(file.staged.path.clone());
            }
            self.conn
                .as_ref()
                .unwrap()
                .execute(
                    "INSERT INTO staged VALUES (?1,?2)",
                    params![
                        file.staged.path,
                        serde_json::to_string(&file.staged).map_err(|e| e.to_string())?
                    ],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
    pub(super) fn prepare(
        conn: &Connection,
        pool: &ParserPool,
        state: &Path,
        root: &Path,
        h: &ScopedHandle,
        matcher: &IgnoreMatcher,
        paths: &BTreeSet<String>,
        deleted: &mut BTreeSet<String>,
        policy: &str,
        rebuild_facts: bool,
        rebuild_lexical: bool,
        rebuild_chunks: bool,
    ) -> Result<Self, String> {
        #[cfg(test)]
        if let Some(context) = crate::control::current() {
            context.stage_hook();
        }
        checkpoint()?;
        let mut staging = Self::new(state)?;
        let mut batch = Vec::new();
        let settings = format!(
            "{}\0{}\0{}\0{}",
            h.canonical_root, h.repository_id, h.worktree_id, policy
        );
        for path in paths {
            checkpoint()?;
            if matcher.is_excluded(path) {
                deleted.insert(path.clone());
                continue;
            }
            let abs = checked_path(root, path)?;
            let meta = match std::fs::symlink_metadata(&abs) {
                Ok(m) if m.is_file() && eligible_size(path, m.len()) => m,
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
                _ => {
                    deleted.insert(path.clone());
                    continue;
                }
            };
            let bytes = read_file(&abs, 2 * 1024 * 1024)?;
            let Ok(text) = String::from_utf8(bytes) else {
                deleted.insert(path.clone());
                continue;
            };
            staging.hashed += 1;
            #[cfg(all(unix, any(test, target_os = "macos")))]
            staging.stamps.push((
                path.clone(),
                crate::watch::StartupStamp::from_metadata(&meta),
            ));
            let digest = content_sha256(text.as_bytes());
            let previous: Option<String> = conn.query_row(
                "SELECT content_sha256 FROM worktree_files WHERE repository_id=?1 AND worktree_id=?2 AND path=?3",
                params![h.repository_id,h.worktree_id,path],|r|r.get(0)).optional().map_err(|e|e.to_string())?;
            let unchanged = previous.as_ref() == Some(&digest) && !rebuild_facts;
            let needs_facts = !unchanged || rebuild_lexical || rebuild_chunks;
            let mut staged = StagedFile {
                path: path.clone(),
                digest,
                byte_len: text.len() as i64,
                mtime_ns: meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map_or(0, |d| d.as_nanos() as i64),
                text: None,
                facts: None,
                cache: None,
                unchanged,
            };
            let task = if needs_facts {
                staged.text = Some(text.clone());
                if unchanged {
                    let raw:String = conn.query_row("SELECT parsed_json FROM worktree_files WHERE repository_id=?1 AND worktree_id=?2 AND path=?3",params![h.repository_id,h.worktree_id,path],|r|r.get(0)).map_err(|e|e.to_string())?;
                    staged.facts = Some(serde_json::from_str(&raw).map_err(|e| e.to_string())?);
                    None
                } else if let Some(entry) = lookup_file_cached(conn, path, &text, &settings)? {
                    staged.facts = Some(entry.for_path(path));
                    None
                } else {
                    Some(pool.submit(path.clone(), text, settings.clone())?)
                }
            } else {
                None
            };
            batch.push(PendingFile { staged, task });
            if batch.len() == 32 {
                staging.flush(&mut batch)?;
            }
        }
        staging.flush(&mut batch)?;
        Ok(staging)
    }
    pub(super) fn install(
        &self,
        tx: &Connection,
        h: &ScopedHandle,
        now: i64,
        rebuild_lexical: bool,
        rebuild_chunks: bool,
    ) -> Result<BTreeMap<String, Vec<String>>, String> {
        let mut stmt = self
            .conn
            .as_ref()
            .unwrap()
            .prepare("SELECT body FROM staged ORDER BY path")
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let mut imports = BTreeMap::new();
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            checkpoint()?;
            let file: StagedFile =
                serde_json::from_str(&row.get::<_, String>(0).map_err(|e| e.to_string())?)
                    .map_err(|e| e.to_string())?;
            let path = &file.path;
            if file.unchanged {
                tx.execute("UPDATE worktree_files SET mtime_ns=?1 WHERE repository_id=?2 AND worktree_id=?3 AND path=?4 AND mtime_ns<>?1",params![file.mtime_ns,h.repository_id,h.worktree_id,path]).map_err(|e|e.to_string())?;
                if let Some(facts) = file.facts {
                    let text = file.text.as_deref().unwrap_or("");
                    if rebuild_lexical {
                        index_parsed_file(
                            tx,
                            &h.repository_id,
                            &h.worktree_id,
                            path,
                            text,
                            &facts,
                        )?;
                    }
                    if rebuild_chunks {
                        vectors::inventory(tx, h, path, &file.digest, text, &facts)
                            .map_err(|e| e.to_string())?;
                    }
                }
                continue;
            }
            let facts = file.facts.as_ref().ok_or("Missing staged facts")?;
            let text = file.text.as_deref().unwrap_or("");
            if let Some(cache) = file.cache {
                cache.install(tx, now)?;
            }
            let graph_imports = imports::file_imports(path, text, &facts.imports);
            let mut persisted = serde_json::to_value(facts).map_err(|e| e.to_string())?;
            persisted["graphImports"] = json!(graph_imports);
            tx.execute("INSERT INTO worktree_files VALUES (?1,?2,?3,?4,?5,?6,?7,?8) ON CONFLICT(repository_id,worktree_id,path) DO UPDATE SET language=excluded.language,content_sha256=excluded.content_sha256,byte_len=excluded.byte_len,mtime_ns=excluded.mtime_ns,parsed_json=excluded.parsed_json",
                params![h.repository_id,h.worktree_id,path,facts.language,file.digest,file.byte_len,file.mtime_ns,persisted.to_string()]).map_err(|e|e.to_string())?;
            tx.execute("DELETE FROM symbol_occurrences WHERE repository_id=?1 AND worktree_id=?2 AND path=?3",params![h.repository_id,h.worktree_id,path]).map_err(|e|e.to_string())?;
            let mut disambiguators = BTreeMap::new();
            for sym in &facts.symbols {
                let next = disambiguators
                    .entry((&sym.qualified_owner, &sym.kind, &sym.name, &sym.signature))
                    .or_insert(0u32);
                let key = StableSymbolKey {
                    repository_id: h.repository_id.clone(),
                    language: facts.language.clone(),
                    package: package_of_path(path),
                    qualified_owner: sym.qualified_owner.clone(),
                    normalized_signature: format!("{}:{}:{}", sym.kind, sym.name, sym.signature),
                    disambiguator: *next,
                };
                *next = next.saturating_add(1);
                tx.execute("INSERT OR REPLACE INTO symbol_occurrences VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",params![h.repository_id,h.worktree_id,key.canonical_id(),sym.name,sym.kind,path,file.digest,sym.start_line as i64,sym.end_line as i64,PRODUCER_STRUCTURAL_VERSION,0.95f64]).map_err(|e|e.to_string())?;
            }
            index_parsed_file(tx, &h.repository_id, &h.worktree_id, path, text, facts)?;
            vectors::inventory(tx, h, path, &file.digest, text, facts)
                .map_err(|e| e.to_string())?;
            imports.insert(path.clone(), graph_imports);
        }
        Ok(imports)
    }
}
