//! Repository authority for the selected TS or native epoch. The daemon owns
//! the physical repository gate, durable ownership and publication records,
//! transaction recovery, and staged cutover state. Fences cover participating
//! writers; independent filesystem changes are checked against captured bases.

mod children;
mod index_storage;
mod landing;
mod lanes;
mod migration;
mod platform;
mod run_journal;
pub mod server;
mod transactions;
#[cfg(windows)]
mod windows_fs;
#[cfg(windows)]
mod windows_security;

use platform::*;

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const PROTOCOL: i64 = 1;
pub const STORE_SCHEMA: i64 = 1;
pub const MAX_CONTENT_BYTES: usize = 4 * 1024 * 1024;

const PHASE_TS_ACTIVE: &str = "ts-active";
const PHASE_TS_QUIESCING: &str = "ts-quiescing";
const PHASE_NATIVE_ACTIVE: &str = "native-active";

/// A typed refusal. `code` is the stable contract; `message` is for people.
#[derive(Debug, Clone)]
pub struct Refusal {
    pub code: &'static str,
    pub message: String,
    pub extra: Option<Value>,
}

impl Refusal {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Refusal {
            code,
            message: message.into(),
            extra: None,
        }
    }
    fn with(mut self, extra: Value) -> Self {
        self.extra = Some(extra);
        self
    }
    pub fn to_json(&self) -> Value {
        let mut value = json!({"ok": false, "error": self.code, "message": self.message});
        if let (Some(extra), Some(map)) = (&self.extra, value.as_object_mut()) {
            map.insert("detail".into(), extra.clone());
        }
        value
    }
}

impl From<rusqlite::Error> for Refusal {
    fn from(error: rusqlite::Error) -> Self {
        Refusal::new("store-error", error.to_string())
    }
}
impl From<std::io::Error> for Refusal {
    fn from(error: std::io::Error) -> Self {
        Refusal::new("io-error", error.to_string())
    }
}

type R<T> = Result<T, Refusal>;

/// Per-connection state. A connection must negotiate the protocol first.
#[derive(Default)]
pub struct Session {
    pub hello: bool,
}

pub type Clock = Box<dyn Fn() -> i64 + Send>;

pub fn system_clock() -> Clock {
    Box::new(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    })
}

pub fn sha256_label(bytes: &[u8]) -> String {
    format!("sha256:{}", hex_encode(&Sha256::digest(bytes)))
}

fn hex_encode(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 15) as usize] as char);
    }
    out
}

fn hex_decode(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 {
        return None;
    }
    let digit = |c: u8| match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        _ => None,
    };
    text.as_bytes()
        .chunks(2)
        .map(|pair| Some(digit(pair[0])? << 4 | digit(pair[1])?))
        .collect()
}

#[derive(Debug, Clone)]
pub struct Record {
    pub repository_id: String,
    pub backend: String,
    pub epoch: i64,
    pub phase: String,
    pub namespace: String,
}

pub(super) struct GateFile(File);

impl std::ops::Deref for GateFile {
    type Target = File;
    fn deref(&self) -> &File {
        &self.0
    }
}

#[cfg(unix)]
impl Drop for GateFile {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

pub struct Authority {
    conn: Connection,
    root: PathBuf,
    state_dir: PathBuf,
    clock: Clock,
    intelligence: Option<openbuff_intelligence_core::runtime::IntelligenceRuntime>,
    intelligence_fence: std::sync::Arc<std::sync::Mutex<()>>,
    intelligence_handles: std::collections::BTreeMap<(String, String), String>,
    // Held for the daemon's life and dropped AFTER SQLite connections close.
    _gate: GateFile,
    _root_gate: GateFile,
    #[cfg(windows)]
    _physical_gate: (File, windows_fs::Parent),
    #[cfg(windows)]
    _storage_pins: (windows_fs::Parent, File, File),
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS authority(
  id INTEGER PRIMARY KEY CHECK(id = 1),
  repository_id TEXT NOT NULL,
  root TEXT NOT NULL,
  root_identity TEXT NOT NULL,
  backend TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  phase TEXT NOT NULL,
  namespace TEXT NOT NULL,
  store_schema INTEGER NOT NULL,
  protocol INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tickets(
  ticket TEXT PRIMARY KEY,
  session_id TEXT NOT NULL, run_id TEXT NOT NULL, turn_id TEXT NOT NULL,
  task_id TEXT NOT NULL, action_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL UNIQUE,
  registered_epoch INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS leases(
  scope TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  generation INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL,
  released INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS enrollments(
  holder TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  enrolled_ms INTEGER NOT NULL,
  ttl_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS journal(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  epoch INTEGER NOT NULL,
  ticket TEXT,
  kind TEXT NOT NULL,
  scope TEXT,
  basis TEXT,
  after_hash TEXT,
  observed TEXT,
  detail TEXT,
  intent_seq INTEGER,
  at_ms INTEGER NOT NULL
);
";

fn text_field<'a>(request: &'a Value, name: &str) -> R<&'a str> {
    match request.get(name).and_then(Value::as_str) {
        Some(value) if !value.is_empty() => Ok(value),
        _ => Err(Refusal::new(
            "bad-request",
            format!("`{name}` must be a non-empty string"),
        )),
    }
}

fn expected_mutation_identity(row: &Value) -> R<Option<(u64, u128)>> {
    let Some(value) = row.get("expectedIdentity") else {
        return Ok(None);
    };
    let number = |name| {
        value
            .get(name)
            .and_then(Value::as_str)
            .filter(|s| s.len() <= 39 && s.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|s| s.parse::<u128>().ok())
    };
    match (
        number("dev").and_then(|dev| u64::try_from(dev).ok()),
        number("ino"),
    ) {
        (Some(dev), Some(ino)) if ino != 0 && row.get("basis").is_some_and(Value::is_string) => {
            Ok(Some((dev, ino)))
        }
        _ => Err(Refusal::new(
            "bad-transaction",
            "expectedIdentity requires a valid file identifier and an existing-file basis",
        )),
    }
}

const MAX_PUBLICATION_GROUP: usize = 16;

/// Validate the deliberately narrow checkpoint operation before any challenge.
fn validate_publication_check(request: &Value) -> R<()> {
    if text_field(request, "op")? != "commit-transaction-with-publication-check" {
        return Err(Refusal::new(
            "unknown-op",
            "publication checks require the guarded transaction operation",
        ));
    }
    let id = text_field(request, "transactionId")?;
    if id.len() > 128 {
        return Err(Refusal::new(
            "bad-transaction",
            "transaction identity exceeds its bound",
        ));
    }
    let max_members = if cfg!(target_os = "linux") {
        MAX_PUBLICATION_GROUP
    } else {
        1
    };
    let rows = request
        .get("changes")
        .and_then(Value::as_array)
        .filter(|rows| !rows.is_empty() && rows.len() <= max_members)
        .ok_or_else(|| {
            Refusal::new(
                "bad-transaction",
                if cfg!(target_os = "linux") {
                    "publication checks require 1 to 16 existing-file replacements"
                } else {
                    "publication checks require exactly one existing-file replacement"
                },
            )
        })?;
    for row in rows {
        if !row.get("basis").is_some_and(Value::is_string)
            || !row.get("contentHex").is_some_and(Value::is_string)
            || row.get("securityFrom").is_some()
            || expected_mutation_identity(row)?.is_none()
        {
            return Err(Refusal::new("bad-transaction", "publication checks require every member to have a basis, contentHex and expectedIdentity; creates, deletes and moves are unavailable"));
        }
    }
    Ok(())
}

fn int_field(request: &Value, name: &str) -> R<i64> {
    request
        .get(name)
        .and_then(Value::as_i64)
        .ok_or_else(|| Refusal::new("bad-request", format!("`{name}` must be an integer")))
}

const STORE_BINDING: &str = ".openbuff/repository-authority-store.json";

impl Authority {
    pub fn open(root: &Path, state_dir: &Path, clock: Clock) -> R<Authority> {
        #[cfg(windows)]
        let admission_parents = windows_fs::hold_parent(root)?;
        #[cfg(windows)]
        let admission_root = platform::open_root(root)?;
        let root = fs::canonicalize(root)
            .map_err(|e| Refusal::new("root-unavailable", format!("{}: {e}", root.display())))?;
        let root_gate = GateFile(platform::open_root(&root)?);
        #[cfg(windows)]
        drop((admission_root, admission_parents));
        #[cfg(windows)]
        let physical_gate = platform::open_repository_gate(&root)?;
        let binding = read_store_binding(&root)?;
        if let Some(expected) = &binding {
            #[cfg(windows)]
            let matches = store_identity(state_dir)
                .map_err(|error| {
                    Refusal::new(
                        "store-binding-mismatch",
                        format!(
                            "cannot validate the bound authority store: {}",
                            error.message
                        ),
                    )
                })?
                .eq(expected);
            #[cfg(unix)]
            let matches = store_identity(state_dir).ok().as_ref() == Some(expected);
            if !matches {
                return Err(Refusal::new(
                    "store-binding-mismatch",
                    "this repository is already bound to a different authority store",
                ));
            }
        }
        let gate = GateFile(platform::open_store(state_dir)?);
        #[cfg(windows)]
        let storage_pins = (
            windows_fs::hold_parent(state_dir)?,
            windows_fs::open_checked(state_dir, 0x0002_0080, 3)?,
            windows_fs::open_checked(&root.join(".openbuff"), 0x0002_0080, 3)?,
        );
        let conn = Connection::open(state_dir.join("authority.db"))?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        #[cfg(windows)]
        platform::prepare_sqlite_wal(&conn, state_dir)?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.execute_batch(SCHEMA)?;
        conn.execute_batch(transactions::SCHEMA)?;
        conn.execute_batch(migration::SCHEMA)?;
        conn.execute_batch(children::SCHEMA)?;
        conn.execute_batch(lanes::SCHEMA)?;
        conn.execute_batch(index_storage::SCHEMA)?;
        conn.execute_batch(run_journal::SCHEMA)?;
        let mut authority = Authority {
            conn,
            root,
            state_dir: fs::canonicalize(state_dir)?,
            clock,
            intelligence: None,
            intelligence_fence: std::sync::Arc::new(std::sync::Mutex::new(())),
            intelligence_handles: std::collections::BTreeMap::new(),
            _gate: gate,
            _root_gate: root_gate,
            #[cfg(windows)]
            _physical_gate: physical_gate,
            #[cfg(windows)]
            _storage_pins: storage_pins,
        };
        authority.ensure_record()?;
        if binding.is_none() {
            publish_store_binding(&authority.root, &store_identity(state_dir)?)?;
        }
        authority.recover()?;
        authority.recover_landings()?;
        authority.recover_file_transactions()?;
        authority.recover_legacy_transactions()?;
        Ok(authority)
    }

    fn now(&self) -> i64 {
        (self.clock)()
    }

    fn ensure_record(&mut self) -> R<()> {
        let identity = root_identity(&self.root)?;
        let existing: Option<(String, String, i64)> = self
            .conn
            .query_row(
                "SELECT root, root_identity, store_schema FROM authority WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        match existing {
            Some((root, stored_identity, schema)) => {
                if root != self.root.to_string_lossy() || stored_identity != identity {
                    return Err(Refusal::new(
                        "root-mismatch",
                        "this authority store is bound to a different repository root",
                    ));
                }
                if schema != STORE_SCHEMA {
                    return Err(Refusal::new(
                        "store-schema-mismatch",
                        format!("store schema {schema} is not {STORE_SCHEMA}"),
                    ));
                }
            }
            None => {
                let repository_id = format!("repo_{}", random_hex(16)?);
                let namespace = format!("ns_{}", &repository_id[5..17]);
                self.conn.execute(
                    "INSERT INTO authority(id, repository_id, root, root_identity, backend, epoch, phase, namespace, store_schema, protocol)
                     VALUES (1, ?1, ?2, ?3, 'ts', 1, ?4, ?5, ?6, ?7)",
                    params![
                        repository_id,
                        self.root.to_string_lossy(),
                        identity,
                        PHASE_TS_ACTIVE,
                        namespace,
                        STORE_SCHEMA,
                        PROTOCOL
                    ],
                )?;
            }
        }
        Ok(())
    }

    pub fn record(&self) -> R<Record> {
        Ok(self.conn.query_row(
            "SELECT repository_id, backend, epoch, phase, namespace FROM authority WHERE id = 1",
            [],
            |row| {
                Ok(Record {
                    repository_id: row.get(0)?,
                    backend: row.get(1)?,
                    epoch: row.get(2)?,
                    phase: row.get(3)?,
                    namespace: row.get(4)?,
                })
            },
        )?)
    }

    fn record_json(&self) -> R<Value> {
        let record = self.record()?;
        Ok(json!({
            "repositoryId": record.repository_id,
            "root": platform::wire_root(&self.root),
            "backend": record.backend,
            "epoch": record.epoch,
            "phase": record.phase,
            "namespace": record.namespace,
            "protocol": PROTOCOL,
            "storeSchema": STORE_SCHEMA,
            "intelligenceCapabilities": openbuff_intelligence_core::SUPPORTED_CAPABILITIES,
        }))
    }

    #[allow(clippy::too_many_arguments)]
    fn journal(
        &self,
        epoch: i64,
        ticket: Option<&str>,
        kind: &str,
        scope: Option<&str>,
        basis: Option<&str>,
        after: Option<&str>,
        observed: Option<&str>,
        detail: Option<&str>,
        intent_seq: Option<i64>,
    ) -> R<i64> {
        self.conn.execute(
            "INSERT INTO journal(epoch, ticket, kind, scope, basis, after_hash, observed, detail, intent_seq, at_ms)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![epoch, ticket, kind, scope, basis, after, observed, detail, intent_seq, self.now()],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    /// Resolve intents that never recorded an outcome (the process died between
    /// intent and effect, or between effect and outcome) from what is on disk.
    pub fn recover(&mut self) -> R<Vec<Value>> {
        let pending: Vec<(
            i64,
            i64,
            Option<String>,
            String,
            Option<String>,
            Option<String>,
        )> = {
            let mut statement = self.conn.prepare(
                "SELECT i.seq, i.epoch, i.ticket, i.scope, i.basis, i.after_hash FROM journal i
                 WHERE i.kind = 'intent'
                   AND NOT EXISTS (SELECT 1 FROM journal o WHERE o.intent_seq = i.seq)
                 ORDER BY i.seq",
            )?;
            let rows = statement
                .query_map([], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let mut resolved = Vec::new();
        for (seq, epoch, ticket, scope, basis, after) in pending {
            let (observed, kind, detail) = match self.observe(&scope) {
                Ok(observed) if observed.is_some() && observed == after =>
                    (observed, "recovered-committed", "file already holds the intended bytes".into()),
                Ok(observed) if observed == basis =>
                    (observed, "recovered-abandoned", "file still holds the captured basis".into()),
                Ok(observed) =>
                    (observed, "uncertain", "file matches neither the basis nor the intended bytes; originals and foreign bytes are untouched".into()),
                Err(error) =>
                    (None, "uncertain", format!("could not observe the original scope: {}", error.message)),
            };
            self.journal(
                epoch,
                ticket.as_deref(),
                kind,
                Some(&scope),
                basis.as_deref(),
                after.as_deref(),
                observed.as_deref(),
                Some(&detail),
                Some(seq),
            )?;
            resolved.push(json!({"intentSeq": seq, "outcome": kind, "scope": scope}));
        }
        Ok(resolved)
    }

    /// Validate the physical repository and require one spelling per fenced path.
    #[cfg(unix)]
    fn resolve(&self, scope: &str) -> R<PathBuf> {
        platform::validate_root(&self.root, &self._root_gate)?;
        let relative = Path::new(scope);
        if scope == STORE_BINDING || relative.starts_with(".git") {
            return Err(Refusal::new(
                "bad-scope",
                "scope points to repository authority metadata",
            ));
        }
        if scope.contains(['\0', '\\'])
            || scope.split('/').any(|part| {
                part.is_empty() || part == "." || part == ".." || part.starts_with(".openbuff-txn-")
            })
        {
            return Err(Refusal::new(
                "bad-scope",
                format!("`{scope}` must be a normalised relative path"),
            ));
        }
        let mut candidate = self.root.clone();
        let mut components = relative.components().peekable();
        while let Some(component) = components.next() {
            let Component::Normal(name) = component else {
                return Err(Refusal::new("bad-scope", "scope is not project-relative"));
            };
            candidate.push(name);
            match fs::symlink_metadata(&candidate) {
                Ok(info) if info.file_type().is_symlink() => {
                    return Err(Refusal::new(
                        "scope-escapes-root",
                        format!("`{scope}` traverses a symbolic link"),
                    ));
                }
                Ok(info)
                    if (components.peek().is_some() && !info.is_dir())
                        || (components.peek().is_none() && !info.is_file()) =>
                {
                    return Err(Refusal::new(
                        "bad-scope",
                        format!("`{scope}` does not name a regular file path"),
                    ));
                }
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(candidate)
    }

    #[cfg(unix)]
    fn observe(&self, scope: &str) -> R<Option<String>> {
        let path = self.resolve(scope)?;
        match fs::read(&path) {
            Ok(bytes) => Ok(Some(sha256_label(&bytes))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub fn handle(&mut self, session: &mut Session, request: &Value) -> Value {
        let fence = self.intelligence_fence.clone();
        let _publication = fence.lock().unwrap_or_else(|e| e.into_inner());
        match self.dispatch(session, request) {
            Ok(mut value) => {
                if let Some(map) = value.as_object_mut() {
                    map.insert("ok".into(), Value::Bool(true));
                }
                value
            }
            Err(refusal) => refusal.to_json(),
        }
    }

    /// The caller must retain its authority mutex through this call. The guard
    /// may observe client filesystem/Git state; it must not reenter Authority.
    pub fn handle_with_publication_check(
        &mut self,
        session: &mut Session,
        request: &Value,
        callback: &mut dyn FnMut() -> R<()>,
    ) -> Value {
        let fence = self.intelligence_fence.clone();
        let _publication = fence.lock().unwrap_or_else(|e| e.into_inner());
        let mut callback_called = false;
        let result = (|| {
            if !session.hello {
                return Err(Refusal::new(
                    "hello-required",
                    "negotiate the protocol with `hello` first",
                ));
            }
            validate_publication_check(request)?;
            self.commit_transaction_guarded(request, &mut || {
                callback_called = true;
                callback()
            })
        })();
        match result {
            Ok(mut value) => {
                // The inner path validates the guarded fingerprint before returning
                // an existing receipt. Annotate only the response, never the store.
                if !callback_called
                    && matches!(value.get("status").and_then(Value::as_str), Some("committed" | "aborted" | "rolled-back"))
                    && value.get("transactionId") == request.get("transactionId")
                {
                    value["publicationCheckReplayed"] = json!(true);
                }
                value["ok"] = json!(true);
                value
            }
            Err(refusal) => refusal.to_json(),
        }
    }

    fn dispatch(&mut self, session: &mut Session, request: &Value) -> R<Value> {
        let op = text_field(request, "op")?;
        if op == "hello" {
            let protocol = request.get("protocol").and_then(Value::as_i64).unwrap_or(0);
            if protocol != PROTOCOL {
                return Err(Refusal::new(
                    "version-refused",
                    format!("protocol {protocol} is not supported"),
                )
                .with(json!({"min": PROTOCOL, "max": PROTOCOL})));
            }
            session.hello = true;
            return self.record_json();
        }
        if !session.hello {
            return Err(Refusal::new(
                "hello-required",
                "negotiate the protocol with `hello` first",
            ));
        }
        match op {
            "status" => self.status(),
            "register" => self.register(request),
            "enroll" => self.enroll(request),
            "renew-enrollment" => self.renew_enrollment(request),
            "unenroll" => self.unenroll(request),
            "quiesce" => self.quiesce(),
            "stage-legacy-transactions" => self.stage_legacy_transactions(request),
            "legacy-status" => self.legacy_status(),
            "child-register" => self.child_register(request),
            "child-renew" => self.child_renew(request),
            "child-monitor" => self.child_monitor(request),
            "child-adopt" => self.child_adopt(request),
            "child-cancel" => self.child_cancel(request),
            "child-settle" => self.child_settle(request),
            "child-inventory" => self.child_inventory(),
            "stage-legacy-children" => self.stage_legacy_children(request),
            "abandon-quiesce" => self.abandon_quiesce(),
            "activate" => self.activate(request),
            "lease-acquire" => self.lease_acquire(request),
            "lease-renew" => self.lease_renew(request),
            "lease-release" => self.lease_release(request),
            "commit" => self.commit(request),
            "commit-transaction" | "commit-transaction-with-identity" => {
                self.commit_transaction(request)
            }
            "recover-transactions" => self.retry_file_transaction_recovery(request),
            "land" => self.land(request),
            "snapshot-publish" => self.publish_turn_snapshot(request),
            "record-lane-validation" => self.record_lane_validation(request),
            "index-get" => self.index_get(request),
            "index-query" => self.index_query(request),
            "index-batch" => self.index_batch(request),
            "index-stats" => self.index_stats(request),
            "intelligence-v2" => self.intelligence_v2(request),
            "publish-run-event" => self.publish_run_event(request),
            "read-run-events" => self.read_run_events(request),
            "journal" => self.journal_since(request),
            other => Err(Refusal::new(
                "unknown-op",
                format!("unknown operation `{other}`"),
            )),
        }
    }

    fn status(&mut self) -> R<Value> {
        let mut value = self.record_json()?;
        let enrollments = self.enrollment_list()?;
        let intents: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM journal i WHERE i.kind = 'intent'
             AND NOT EXISTS (SELECT 1 FROM journal o WHERE o.intent_seq = i.seq)",
            [],
            |row| row.get(0),
        )?;
        let tickets: i64 = self.conn.query_row("SELECT COUNT(*) FROM tickets", [], |r| r.get(0))?;
        if let Some(map) = value.as_object_mut() {
            map.insert("enrollments".into(), Value::Array(enrollments));
            map.insert("unresolvedIntents".into(), json!(intents));
            map.insert("tickets".into(), json!(tickets));
        }
        Ok(value)
    }

    fn register(&mut self, request: &Value) -> R<Value> {
        let session_id = text_field(request, "sessionId")?;
        let run_id = text_field(request, "runId")?;
        let turn_id = text_field(request, "turnId")?;
        let task_id = text_field(request, "taskId")?;
        let action_id = text_field(request, "actionId")?;
        let attempt_id = text_field(request, "attemptId")?;
        let mut hasher = Sha256::new();
        for part in [session_id, run_id, turn_id, task_id, action_id, attempt_id] {
            hasher.update((part.len() as u64).to_be_bytes());
            hasher.update(part.as_bytes());
        }
        let ticket = format!("tkt_{}", &hex_encode(&hasher.finalize())[..32]);
        let record = self.record()?;
        let existing: Option<String> = self
            .conn
            .query_row(
                "SELECT ticket FROM tickets WHERE attempt_id = ?1",
                [attempt_id],
                |r| r.get(0),
            )
            .optional()?;
        match existing {
            Some(found) if found != ticket => Err(Refusal::new(
                "identity-remint",
                "this attempt id is already registered under a different identity tuple",
            )),
            Some(found) => {
                self.conn.execute("UPDATE tickets SET registered_epoch=?1 WHERE ticket=?2 AND registered_epoch!=?1",
                    params![record.epoch, found])?;
                Ok(json!({"ticket": found, "epoch": record.epoch, "adopted": true}))
            }
            None => {
                self.conn.execute(
                    "INSERT INTO tickets(ticket, session_id, run_id, turn_id, task_id, action_id, attempt_id, registered_epoch)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![ticket, session_id, run_id, turn_id, task_id, action_id, attempt_id, record.epoch],
                )?;
                Ok(json!({"ticket": ticket, "epoch": record.epoch, "adopted": false}))
            }
        }
    }

    fn require_ticket(&self, ticket: &str) -> R<()> {
        let found: Option<i64> = self
            .conn
            .query_row(
                "SELECT registered_epoch FROM tickets WHERE ticket = ?1",
                [ticket],
                |r| r.get(0),
            )
            .optional()?;
        match found {
            None => Err(Refusal::new("unknown-ticket", "ticket is not registered")),
            Some(epoch) if epoch != self.record()?.epoch => Err(Refusal::new(
                "stale-ticket",
                "the original identity must be adopted in the selected epoch",
            )),
            Some(_) => Ok(()),
        }
    }

    fn require_native(&self, request: &Value) -> R<Record> {
        let record = self.record()?;
        if record.phase != PHASE_NATIVE_ACTIVE || record.backend != "native" {
            return Err(Refusal::new(
                "not-native-active",
                format!("the repository is in phase `{}`; mutations are admitted only by the native backend", record.phase),
            ));
        }
        let epoch = int_field(request, "epoch")?;
        if epoch != record.epoch {
            return Err(Refusal::new(
                "stale-epoch",
                format!("request epoch {epoch} is not the current epoch {}", record.epoch),
            )
            .with(json!({"currentEpoch": record.epoch})));
        }
        Ok(record)
    }

    // ---- TS-backend enrollment and cutover --------------------------------

    fn enrollment_list(&self) -> R<Vec<Value>> {
        let now = self.now();
        let mut statement = self
            .conn
            .prepare("SELECT holder, label, enrolled_ms, ttl_ms FROM enrollments ORDER BY enrolled_ms, holder")?;
        let rows = statement
            .query_map([], |row| {
                let holder: String = row.get(0)?;
                let label: String = row.get(1)?;
                let enrolled: i64 = row.get(2)?;
                let ttl: i64 = row.get(3)?;
                Ok(json!({
                    "holder": holder,
                    "label": label,
                    "expired": enrolled + ttl <= now,
                }))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    fn enroll(&mut self, request: &Value) -> R<Value> {
        let record = self.record()?;
        if record.phase == PHASE_TS_QUIESCING {
            return Err(Refusal::new(
                "quiescing",
                "new TS-backend writers are not admitted during quiescence",
            ));
        }
        if record.phase != PHASE_TS_ACTIVE {
            return Err(Refusal::new(
                "not-ts-active",
                "the native backend is active; TS-backend writers are not admitted",
            ));
        }
        let holder = text_field(request, "holder")?;
        let label = text_field(request, "label")?;
        let ttl = int_field(request, "ttlMs")?.clamp(1, 24 * 60 * 60 * 1000);
        let inserted = self.conn.execute(
            "INSERT INTO enrollments(holder, label, enrolled_ms, ttl_ms) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(holder) DO NOTHING",
            params![holder, label, self.now(), ttl],
        )?;
        if inserted != 1 {
            return Err(Refusal::new(
                "enrollment-exists",
                "renew the live holder or reconcile its previous enrollment",
            ));
        }
        Ok(json!({"holder": holder, "epoch": record.epoch}))
    }

    fn unenroll(&mut self, request: &Value) -> R<Value> {
        let holder = text_field(request, "holder")?;
        let removed = self.conn.execute("DELETE FROM enrollments WHERE holder = ?1", [holder])?;
        Ok(json!({"released": removed > 0}))
    }

    fn renew_enrollment(&mut self, request: &Value) -> R<Value> {
        let record = self.record()?;
        let epoch = int_field(request, "epoch")?;
        if record.epoch != epoch {
            return Err(Refusal::new(
                "stale-epoch",
                "the enrollment belongs to a different repository epoch",
            ));
        }
        if record.backend != "ts" {
            return Err(Refusal::new(
                "not-ts-active",
                "the native backend is active",
            ));
        }
        let holder = text_field(request, "holder")?;
        let ttl = int_field(request, "ttlMs")?.clamp(1, 24 * 60 * 60 * 1000);
        let now = self.now();
        let renewed = self.conn.execute(
            "UPDATE enrollments SET enrolled_ms = ?1, ttl_ms = ?2
             WHERE holder = ?3 AND enrolled_ms + ttl_ms > ?1",
            params![now, ttl, holder],
        )?;
        if renewed != 1 {
            return Err(Refusal::new(
                "enrollment-not-live",
                "unknown or expired holder needs explicit reconciliation",
            ));
        }
        Ok(json!({"holder": holder, "epoch": epoch, "expiresMs": now + ttl}))
    }

    fn quiesce(&mut self) -> R<Value> {
        let record = self.record()?;
        match record.phase.as_str() {
            PHASE_TS_ACTIVE => {
                self.conn.execute(
                    "UPDATE authority SET phase = ?1 WHERE id = 1",
                    [PHASE_TS_QUIESCING],
                )?;
                self.journal(
                    record.epoch,
                    None,
                    "quiesce",
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                )?;
            }
            PHASE_TS_QUIESCING => {}
            _ => {
                return Err(Refusal::new(
                    "not-ts-active",
                    "only the TS backend can be quiesced",
                ))
            }
        }
        Ok(
            json!({"phase": PHASE_TS_QUIESCING, "migrationId": self.migration_id()?, "enrollments": self.enrollment_list()?}),
        )
    }

    fn abandon_quiesce(&mut self) -> R<Value> {
        let record = self.record()?;
        match record.phase.as_str() {
            PHASE_TS_QUIESCING => {
                let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                tx.execute("UPDATE authority SET phase = ?1 WHERE id = 1", [PHASE_TS_ACTIVE])?;
                tx.execute("DELETE FROM legacy_transaction_paths", [])?;
                tx.execute("DELETE FROM staged_legacy_children", [])?;
                tx.execute("DELETE FROM legacy_transactions", [])?;
                tx.execute("DELETE FROM authority_migration", [])?;
                tx.commit()?;
                self.journal(record.epoch, None, "abandon-quiesce", None, None, None, None, None, None)?;
                Ok(json!({"phase": PHASE_TS_ACTIVE, "epoch": record.epoch}))
            }
            PHASE_NATIVE_ACTIVE => Err(Refusal::new(
                "post-activation-no-rollback",
                "the native backend is active; restoring the old TS state in place is refused. Recover the native epoch",
            )),
            _ => Err(Refusal::new("not-quiescing", "no quiescence is in progress")),
        }
    }

    fn activate(&mut self, request: &Value) -> R<Value> {
        let record = self.record()?;
        if record.phase == PHASE_NATIVE_ACTIVE {
            return Err(Refusal::new(
                "already-active",
                "the native backend is already active",
            ));
        }
        if record.phase != PHASE_TS_QUIESCING {
            return Err(Refusal::new(
                "not-quiescing",
                "quiesce the TS backend before activation",
            ));
        }
        let expected = int_field(request, "expectedEpoch")?;
        if expected != record.epoch {
            return Err(Refusal::new(
                "stale-epoch",
                format!("expected epoch {expected}, current {}", record.epoch),
            ));
        }
        let legacy = request
            .get("legacy")
            .and_then(Value::as_object)
            .ok_or_else(|| {
                Refusal::new(
                    "legacy-manifest-required",
                    "activation needs the legacy state manifest",
                )
            })?;
        let unresolved = legacy.get("unresolvedTransactions").and_then(Value::as_i64);
        let children = legacy.get("childState").and_then(Value::as_i64);
        let (Some(unresolved), Some(children)) = (unresolved, children) else {
            return Err(Refusal::new(
                "legacy-manifest-required",
                "`legacy.unresolvedTransactions` and `legacy.childState` must be integers",
            ));
        };
        let digest = legacy.get("manifestDigest").and_then(Value::as_str);
        self.require_known_children_for_cutover(children)?;
        if !self.legacy_manifest_matches(unresolved, digest)? {
            return Err(Refusal::new(
                "populated-namespace",
                "legacy transaction or child state exists; its import is gated by M22-TXN and M22-CHILD, not this baseline",
            )
            .with(json!({"unresolvedTransactions": unresolved, "childState": children})));
        }
        let journal_rows: i64 = self.conn.query_row("SELECT COUNT(*) FROM journal WHERE kind IN ('intent','committed','conflict','uncertain')", [], |r| r.get(0))?;
        if journal_rows != 0 {
            return Err(Refusal::new(
                "populated-namespace",
                "the store already holds commit history",
            ));
        }
        let holders = self.enrollment_list()?;
        if !holders.is_empty() {
            // Expired holders are not evidence of death: they still block.
            return Err(Refusal::new(
                "holders-block-cutover",
                "TS-backend operation holders are still enrolled; drain or release them",
            )
            .with(json!({"holders": holders})));
        }
        let now = self.now();
        let next = record.epoch + 1;
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE authority SET backend = 'native', epoch = ?1, phase = ?2 WHERE id = 1 AND epoch = ?3",
            params![next, PHASE_NATIVE_ACTIVE, record.epoch],
        )?;
        tx.execute(
            "INSERT INTO journal(epoch, kind, detail, at_ms) VALUES (?1, 'activate', ?2, ?3)",
            params![next, format!("epoch {} -> {}", record.epoch, next), (self.clock)()],
        )?;
        Self::adopt_legacy_children(&tx, record.epoch, now)?;
        tx.commit()?;
        self.recover_legacy_transactions()?;
        Ok(json!({"epoch": next, "phase": PHASE_NATIVE_ACTIVE, "backend": "native"}))
    }

    // ---- leases ------------------------------------------------------------

    fn lease_acquire(&mut self, request: &Value) -> R<Value> {
        let record = self.require_native(request)?;
        let ticket = text_field(request, "ticket")?;
        self.require_ticket(ticket)?;
        let scope = text_field(request, "scope")?;
        self.resolve(scope)?;
        let ttl = int_field(request, "ttlMs")?.clamp(1, 60 * 60 * 1000);
        let now = self.now();
        let current: Option<(String, i64, i64, i64)> = self
            .conn
            .query_row(
                "SELECT holder, generation, expires_ms, released FROM leases WHERE scope = ?1",
                [scope],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let generation = match current {
            None => 1,
            Some((holder, generation, expires, released)) => {
                let live = released == 0 && expires > now;
                if live && holder == ticket {
                    generation
                } else if live {
                    return Err(Refusal::new("lease-held", "another live holder owns this scope")
                        .with(json!({"holder": holder, "generation": generation, "expiresMs": expires})));
                } else {
                    generation + 1
                }
            }
        };
        self.conn.execute(
            "INSERT INTO leases(scope, holder, generation, expires_ms, released) VALUES (?1, ?2, ?3, ?4, 0)
             ON CONFLICT(scope) DO UPDATE SET holder = ?2, generation = ?3, expires_ms = ?4, released = 0",
            params![scope, ticket, generation, now + ttl],
        )?;
        self.journal(
            record.epoch,
            Some(ticket),
            "lease-acquire",
            Some(scope),
            None,
            None,
            None,
            Some(&generation.to_string()),
            None,
        )?;
        Ok(
            json!({"scope": scope, "generation": generation, "expiresMs": now + ttl, "epoch": record.epoch}),
        )
    }

    fn check_lease(&self, ticket: &str, scope: &str, generation: i64) -> R<i64> {
        #[cfg(windows)]
        self.resolve(scope)?;
        let now = self.now();
        let current: Option<(String, i64, i64, i64)> = self
            .conn
            .query_row(
                "SELECT holder, generation, expires_ms, released FROM leases WHERE scope = ?1",
                [scope],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        match current {
            None => Err(Refusal::new("no-lease", "no lease exists for this scope")),
            Some((holder, current_generation, expires, released)) => {
                if current_generation != generation {
                    Err(
                        Refusal::new("stale-generation", "the lease generation has moved on")
                            .with(json!({"currentGeneration": current_generation})),
                    )
                } else if holder != ticket {
                    Err(Refusal::new(
                        "not-lease-holder",
                        "this ticket does not hold the lease",
                    ))
                } else if released != 0 {
                    Err(Refusal::new("lease-released", "the lease was released"))
                } else if expires <= now {
                    Err(
                        Refusal::new("lease-expired", "the lease expired; acquire it again")
                            .with(json!({"expiresMs": expires, "nowMs": now})),
                    )
                } else {
                    Ok(expires)
                }
            }
        }
    }

    fn lease_renew(&mut self, request: &Value) -> R<Value> {
        self.require_native(request)?;
        let ticket = text_field(request, "ticket")?;
        let scope = text_field(request, "scope")?;
        let generation = int_field(request, "generation")?;
        self.check_lease(ticket, scope, generation)?;
        let ttl = int_field(request, "ttlMs")?.clamp(1, 60 * 60 * 1000);
        let expires = self.now() + ttl;
        self.conn.execute(
            "UPDATE leases SET expires_ms = ?1 WHERE scope = ?2",
            params![expires, scope],
        )?;
        Ok(json!({"scope": scope, "generation": generation, "expiresMs": expires}))
    }

    fn lease_release(&mut self, request: &Value) -> R<Value> {
        self.require_native(request)?;
        let ticket = text_field(request, "ticket")?;
        let scope = text_field(request, "scope")?;
        let generation = int_field(request, "generation")?;
        self.check_lease(ticket, scope, generation)?;
        self.conn.execute("UPDATE leases SET released = 1 WHERE scope = ?1", [scope])?;
        Ok(json!({"scope": scope, "generation": generation, "released": true}))
    }

    // ---- fenced commit -----------------------------------------------------

    /// Phase one of a commit: validate the fence and make the intent durable.
    /// Returns the intent sequence. Split out so recovery can be exercised.
    #[cfg(unix)]
    fn begin_commit(
        &mut self,
        request: &Value,
    ) -> R<(i64, Record, String, String, Vec<u8>, Option<String>, String)> {
        let record = self.require_native(request)?;
        let ticket = text_field(request, "ticket")?.to_string();
        self.require_ticket(&ticket)?;
        let scope = text_field(request, "scope")?.to_string();
        let generation = int_field(request, "generation")?;
        // An empty file is legal, so `contentHex` may be the empty string.
        let hex = request
            .get("contentHex")
            .and_then(Value::as_str)
            .ok_or_else(|| Refusal::new("bad-request", "`contentHex` must be a hex string"))?;
        let content = hex_decode(hex).ok_or_else(|| {
            Refusal::new("bad-request", "`contentHex` is not valid lowercase hex")
        })?;
        if content.len() > MAX_CONTENT_BYTES {
            return Err(Refusal::new(
                "content-too-large",
                format!("content exceeds {MAX_CONTENT_BYTES} bytes"),
            ));
        }
        let basis = match request.get("basis") {
            Some(Value::String(label)) => Some(label.clone()),
            Some(Value::Null) | None => None,
            Some(_) => {
                return Err(Refusal::new(
                    "bad-request",
                    "`basis` must be a sha256 label or null",
                ))
            }
        };
        self.resolve(&scope)?;
        self.require_available_transaction_path(&scope)?;
        self.check_lease(&ticket, &scope, generation)?;
        let after = sha256_label(&content);
        let seq = self.journal(
            record.epoch,
            Some(&ticket),
            "intent",
            Some(&scope),
            basis.as_deref(),
            Some(&after),
            None,
            Some(&generation.to_string()),
            None,
        )?;
        Ok((seq, record, ticket, scope, content, basis, after))
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    fn commit(&mut self, request: &Value) -> R<Value> {
        let (seq, record, ticket, scope, content, basis, after) = self.begin_commit(request)?;
        let observed = self.observe(&scope)?;
        if observed != basis {
            self.journal(
                record.epoch,
                Some(&ticket),
                "conflict",
                Some(&scope),
                basis.as_deref(),
                Some(&after),
                observed.as_deref(),
                Some("the file differs from the captured basis; nothing was written"),
                Some(seq),
            )?;
            return Err(Refusal::new(
                "basis-conflict",
                "the file changed since the basis was captured",
            )
            .with(json!({"basis": basis, "observed": observed, "intentSeq": seq})));
        }
        if let Err(error) = self.write_atomic(&scope, &content, seq, basis.is_none()) {
            if error.code == "write-unconfirmed" {
                return Err(error);
            }
            self.journal(
                record.epoch,
                Some(&ticket),
                "failed",
                Some(&scope),
                basis.as_deref(),
                Some(&after),
                observed.as_deref(),
                Some(&error.message),
                Some(seq),
            )?;
            return Err(error);
        }
        let outcome = self.journal(
            record.epoch,
            Some(&ticket),
            "committed",
            Some(&scope),
            basis.as_deref(),
            Some(&after),
            Some(&after),
            None,
            Some(seq),
        )?;
        Ok(
            json!({"seq": outcome, "intentSeq": seq, "scope": scope, "afterHash": after, "epoch": record.epoch}),
        )
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    fn write_atomic(&self, scope: &str, content: &[u8], seq: i64, create_only: bool) -> R<()> {
        let target = self.resolve(scope)?;
        let parent = target.parent().unwrap_or(&self.root).to_path_buf();
        fs::create_dir_all(&parent)?;
        // Re-check containment after the directories exist.
        if !fs::canonicalize(&parent)?.starts_with(&self.root) {
            return Err(Refusal::new(
                "scope-escapes-root",
                "parent resolves outside the repository root",
            ));
        }
        let mode = fs::metadata(&target).map(|m| m.permissions().mode() & 0o777).unwrap_or(0o644);
        let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let temporary = parent.join(format!(".{name}.openbuff-{seq}.tmp"));
        {
            let mut file = OpenOptions::new().write(true).create_new(true).mode(mode).open(&temporary)?;
            file.write_all(content)?;
            file.sync_all()?;
        }
        let publication = if create_only {
            let result = fs::hard_link(&temporary, &target);
            let _ = fs::remove_file(&temporary);
            result
        } else {
            fs::rename(&temporary, &target)
        };
        if let Err(error) = publication {
            let _ = fs::remove_file(&temporary);
            if create_only && error.kind() == std::io::ErrorKind::AlreadyExists {
                return Err(Refusal::new(
                    "basis-conflict",
                    "the path was created during the write",
                )
                .with(json!({"basis": null, "observed": self.observe(scope)?, "intentSeq": seq})));
            }
            return Err(error.into());
        }
        File::open(&parent)
            .and_then(|directory| directory.sync_all())
            .map_err(|error| {
                Refusal::new(
                    "write-unconfirmed",
                    format!("published bytes but could not confirm directory durability: {error}"),
                )
                .with(json!({"intentSeq": seq}))
        })?;
        Ok(())
    }

    fn journal_since(&mut self, request: &Value) -> R<Value> {
        let since = request.get("sinceSeq").and_then(Value::as_i64).unwrap_or(0);
        let limit = request.get("limit").and_then(Value::as_i64).unwrap_or(500).clamp(1, 5000);
        let mut statement = self.conn.prepare(
            "SELECT seq, epoch, ticket, kind, scope, basis, after_hash, observed, detail, intent_seq FROM journal
             WHERE seq > ?1 ORDER BY seq LIMIT ?2",
        )?;
        let entries = statement
            .query_map(params![since, limit], |row| {
                Ok(json!({
                    "seq": row.get::<_, i64>(0)?,
                    "epoch": row.get::<_, i64>(1)?,
                    "ticket": row.get::<_, Option<String>>(2)?,
                    "kind": row.get::<_, String>(3)?,
                    "scope": row.get::<_, Option<String>>(4)?,
                    "basis": row.get::<_, Option<String>>(5)?,
                    "afterHash": row.get::<_, Option<String>>(6)?,
                    "observed": row.get::<_, Option<String>>(7)?,
                    "detail": row.get::<_, Option<String>>(8)?,
                    "intentSeq": row.get::<_, Option<i64>>(9)?,
                }))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(json!({"entries": entries}))
    }
}

#[cfg(all(test, unix))]
mod tests;
