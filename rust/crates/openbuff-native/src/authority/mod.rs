//! M22-CORE repository authority: one admitted backend/epoch per repository,
//! common identity tickets, owner leases with fencing generations, a durable
//! journal and a fenced commit primitive.
//!
//! Scope of this baseline (and what it deliberately does not do):
//! - Only **fresh** namespaces activate. A legacy manifest that reports
//!   unresolved transactions or child state is refused (M22-TXN / M22-CHILD own
//!   those imports).
//! - The fence covers operations admitted through this daemon. A same-user
//!   process that writes the file directly is outside the fence; the commit
//!   primitive observes it as a basis conflict and keeps the evidence.
//! - Once the native backend is active there is no fallback to the TS backend
//!   and no in-place rollback of the old state.

pub mod server;

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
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
        Refusal { code, message: message.into(), extra: None }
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

pub struct Authority {
    conn: Connection,
    root: PathBuf,
    clock: Clock,
    // Held for the daemon's life: the OS releases it when the process dies.
    _gate: File,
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
        _ => Err(Refusal::new("bad-request", format!("`{name}` must be a non-empty string"))),
    }
}

fn int_field(request: &Value, name: &str) -> R<i64> {
    request
        .get(name)
        .and_then(Value::as_i64)
        .ok_or_else(|| Refusal::new("bad-request", format!("`{name}` must be an integer")))
}

fn random_hex(bytes: usize) -> R<String> {
    let mut buffer = vec![0u8; bytes];
    File::open("/dev/urandom")?.read_exact(&mut buffer)?;
    Ok(hex_encode(&buffer))
}

fn root_identity(root: &Path) -> R<String> {
    let meta = fs::metadata(root)?;
    Ok(format!("{}:{}", meta.dev(), meta.ino()))
}

impl Authority {
    pub fn open(root: &Path, state_dir: &Path, clock: Clock) -> R<Authority> {
        let root = fs::canonicalize(root)
            .map_err(|e| Refusal::new("root-unavailable", format!("{}: {e}", root.display())))?;
        fs::create_dir_all(state_dir)?;
        fs::set_permissions(state_dir, fs::Permissions::from_mode(0o700))?;
        let gate = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(state_dir.join("gate.lock"))?;
        match gate.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::WouldBlock) => {
                return Err(Refusal::new(
                    "authority-already-held",
                    "another process holds this repository's authority gate",
                ))
            }
            Err(std::fs::TryLockError::Error(error)) => return Err(error.into()),
        }
        let conn = Connection::open(state_dir.join("authority.db"))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch(SCHEMA)?;
        let mut authority = Authority { conn, root, clock, _gate: gate };
        authority.ensure_record()?;
        authority.recover()?;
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
            "backend": record.backend,
            "epoch": record.epoch,
            "phase": record.phase,
            "namespace": record.namespace,
            "protocol": PROTOCOL,
            "storeSchema": STORE_SCHEMA,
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
        let pending: Vec<(i64, i64, Option<String>, String, Option<String>, Option<String>)> = {
            let mut statement = self.conn.prepare(
                "SELECT i.seq, i.epoch, i.ticket, i.scope, i.basis, i.after_hash FROM journal i
                 WHERE i.kind = 'intent'
                   AND NOT EXISTS (SELECT 1 FROM journal o WHERE o.intent_seq = i.seq)
                 ORDER BY i.seq",
            )?;
            let rows = statement
                .query_map([], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let mut resolved = Vec::new();
        for (seq, epoch, ticket, scope, basis, after) in pending {
            let observed = self.observe(&scope).ok().flatten();
            let (kind, detail) = if observed.is_some() && observed == after {
                ("recovered-committed", "file already holds the intended bytes")
            } else if observed == basis {
                ("recovered-abandoned", "file still holds the captured basis")
            } else {
                ("uncertain", "file matches neither the basis nor the intended bytes; originals and foreign bytes are untouched")
            };
            self.journal(
                epoch,
                ticket.as_deref(),
                kind,
                Some(&scope),
                basis.as_deref(),
                after.as_deref(),
                observed.as_deref(),
                Some(detail),
                Some(seq),
            )?;
            resolved.push(json!({"intentSeq": seq, "outcome": kind, "scope": scope}));
        }
        Ok(resolved)
    }

    /// Resolve `scope` under the root. Rejects absolute paths, `..`, NUL and
    /// anything whose existing ancestor resolves outside the root.
    fn resolve(&self, scope: &str) -> R<PathBuf> {
        if scope.contains('\0') {
            return Err(Refusal::new("bad-scope", "scope contains NUL"));
        }
        let relative = Path::new(scope);
        if relative.is_absolute()
            || relative.components().any(|c| !matches!(c, Component::Normal(_)))
            || relative.components().next().is_none()
        {
            return Err(Refusal::new("bad-scope", format!("`{scope}` must be a normalised relative path")));
        }
        let target = self.root.join(relative);
        let mut ancestor = target.parent().map(Path::to_path_buf).unwrap_or_else(|| self.root.clone());
        while !ancestor.exists() {
            if !ancestor.pop() {
                break;
            }
        }
        let real = fs::canonicalize(&ancestor)?;
        if !real.starts_with(&self.root) {
            return Err(Refusal::new("scope-escapes-root", format!("`{scope}` resolves outside the repository root")));
        }
        Ok(target)
    }

    fn observe(&self, scope: &str) -> R<Option<String>> {
        let path = self.resolve(scope)?;
        match fs::read(&path) {
            Ok(bytes) => Ok(Some(sha256_label(&bytes))),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub fn handle(&mut self, session: &mut Session, request: &Value) -> Value {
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
            return Err(Refusal::new("hello-required", "negotiate the protocol with `hello` first"));
        }
        match op {
            "status" => self.status(),
            "register" => self.register(request),
            "enroll" => self.enroll(request),
            "unenroll" => self.unenroll(request),
            "quiesce" => self.quiesce(),
            "abandon-quiesce" => self.abandon_quiesce(),
            "activate" => self.activate(request),
            "lease-acquire" => self.lease_acquire(request),
            "lease-renew" => self.lease_renew(request),
            "lease-release" => self.lease_release(request),
            "commit" => self.commit(request),
            "journal" => self.journal_since(request),
            other => Err(Refusal::new("unknown-op", format!("unknown operation `{other}`"))),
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
            .query_row("SELECT ticket FROM tickets WHERE attempt_id = ?1", [attempt_id], |r| r.get(0))
            .optional()?;
        match existing {
            Some(found) if found != ticket => Err(Refusal::new(
                "identity-remint",
                "this attempt id is already registered under a different identity tuple",
            )),
            Some(found) => Ok(json!({"ticket": found, "epoch": record.epoch, "adopted": true})),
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
            .query_row("SELECT 1 FROM tickets WHERE ticket = ?1", [ticket], |r| r.get(0))
            .optional()?;
        found.map(|_| ()).ok_or_else(|| Refusal::new("unknown-ticket", "ticket is not registered"))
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
            return Err(Refusal::new("quiescing", "new TS-backend writers are not admitted during quiescence"));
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
        self.conn.execute(
            "INSERT INTO enrollments(holder, label, enrolled_ms, ttl_ms) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(holder) DO UPDATE SET label = ?2, enrolled_ms = ?3, ttl_ms = ?4",
            params![holder, label, self.now(), ttl],
        )?;
        Ok(json!({"holder": holder, "epoch": record.epoch}))
    }

    fn unenroll(&mut self, request: &Value) -> R<Value> {
        let holder = text_field(request, "holder")?;
        let removed = self.conn.execute("DELETE FROM enrollments WHERE holder = ?1", [holder])?;
        Ok(json!({"released": removed > 0}))
    }

    fn quiesce(&mut self) -> R<Value> {
        let record = self.record()?;
        match record.phase.as_str() {
            PHASE_TS_ACTIVE => {
                self.conn.execute("UPDATE authority SET phase = ?1 WHERE id = 1", [PHASE_TS_QUIESCING])?;
                self.journal(record.epoch, None, "quiesce", None, None, None, None, None, None)?;
            }
            PHASE_TS_QUIESCING => {}
            _ => return Err(Refusal::new("not-ts-active", "only the TS backend can be quiesced")),
        }
        Ok(json!({"phase": PHASE_TS_QUIESCING, "enrollments": self.enrollment_list()?}))
    }

    fn abandon_quiesce(&mut self) -> R<Value> {
        let record = self.record()?;
        match record.phase.as_str() {
            PHASE_TS_QUIESCING => {
                self.conn.execute("UPDATE authority SET phase = ?1 WHERE id = 1", [PHASE_TS_ACTIVE])?;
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
            return Err(Refusal::new("already-active", "the native backend is already active"));
        }
        if record.phase != PHASE_TS_QUIESCING {
            return Err(Refusal::new("not-quiescing", "quiesce the TS backend before activation"));
        }
        let expected = int_field(request, "expectedEpoch")?;
        if expected != record.epoch {
            return Err(Refusal::new("stale-epoch", format!("expected epoch {expected}, current {}", record.epoch)));
        }
        let legacy = request.get("legacy").and_then(Value::as_object).ok_or_else(|| {
            Refusal::new("legacy-manifest-required", "activation needs the legacy state manifest")
        })?;
        let unresolved = legacy.get("unresolvedTransactions").and_then(Value::as_i64);
        let children = legacy.get("childState").and_then(Value::as_i64);
        let (Some(unresolved), Some(children)) = (unresolved, children) else {
            return Err(Refusal::new(
                "legacy-manifest-required",
                "`legacy.unresolvedTransactions` and `legacy.childState` must be integers",
            ));
        };
        if unresolved != 0 || children != 0 {
            return Err(Refusal::new(
                "populated-namespace",
                "legacy transaction or child state exists; its import is gated by M22-TXN and M22-CHILD, not this baseline",
            )
            .with(json!({"unresolvedTransactions": unresolved, "childState": children})));
        }
        let journal_rows: i64 = self.conn.query_row("SELECT COUNT(*) FROM journal WHERE kind IN ('intent','committed','conflict','uncertain')", [], |r| r.get(0))?;
        if journal_rows != 0 {
            return Err(Refusal::new("populated-namespace", "the store already holds commit history"));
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
        tx.commit()?;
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
        self.journal(record.epoch, Some(ticket), "lease-acquire", Some(scope), None, None, None, Some(&generation.to_string()), None)?;
        Ok(json!({"scope": scope, "generation": generation, "expiresMs": now + ttl, "epoch": record.epoch}))
    }

    fn check_lease(&self, ticket: &str, scope: &str, generation: i64) -> R<i64> {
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
                    Err(Refusal::new("stale-generation", "the lease generation has moved on")
                        .with(json!({"currentGeneration": current_generation})))
                } else if holder != ticket {
                    Err(Refusal::new("not-lease-holder", "this ticket does not hold the lease"))
                } else if released != 0 {
                    Err(Refusal::new("lease-released", "the lease was released"))
                } else if expires <= now {
                    Err(Refusal::new("lease-expired", "the lease expired; acquire it again")
                        .with(json!({"expiresMs": expires, "nowMs": now})))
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
        self.conn.execute("UPDATE leases SET expires_ms = ?1 WHERE scope = ?2", params![expires, scope])?;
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
    fn begin_commit(&mut self, request: &Value) -> R<(i64, Record, String, String, Vec<u8>, Option<String>, String)> {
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
        let content = hex_decode(hex)
            .ok_or_else(|| Refusal::new("bad-request", "`contentHex` is not valid lowercase hex"))?;
        if content.len() > MAX_CONTENT_BYTES {
            return Err(Refusal::new("content-too-large", format!("content exceeds {MAX_CONTENT_BYTES} bytes")));
        }
        let basis = match request.get("basis") {
            Some(Value::String(label)) => Some(label.clone()),
            Some(Value::Null) | None => None,
            Some(_) => return Err(Refusal::new("bad-request", "`basis` must be a sha256 label or null")),
        };
        self.resolve(&scope)?;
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
            return Err(Refusal::new("basis-conflict", "the file changed since the basis was captured")
                .with(json!({"basis": basis, "observed": observed, "intentSeq": seq})));
        }
        if let Err(error) = self.write_atomic(&scope, &content, seq) {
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
        Ok(json!({"seq": outcome, "intentSeq": seq, "scope": scope, "afterHash": after, "epoch": record.epoch}))
    }

    fn write_atomic(&self, scope: &str, content: &[u8], seq: i64) -> R<()> {
        let target = self.resolve(scope)?;
        let parent = target.parent().unwrap_or(&self.root).to_path_buf();
        fs::create_dir_all(&parent)?;
        // Re-check containment after the directories exist.
        if !fs::canonicalize(&parent)?.starts_with(&self.root) {
            return Err(Refusal::new("scope-escapes-root", "parent resolves outside the repository root"));
        }
        let mode = fs::metadata(&target).map(|m| m.permissions().mode() & 0o777).unwrap_or(0o644);
        let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let temporary = parent.join(format!(".{name}.openbuff-{seq}.tmp"));
        {
            let mut file = OpenOptions::new().write(true).create_new(true).mode(mode).open(&temporary)?;
            file.write_all(content)?;
            file.sync_all()?;
        }
        if let Err(error) = fs::rename(&temporary, &target) {
            let _ = fs::remove_file(&temporary);
            return Err(error.into());
        }
        File::open(&parent)?.sync_all()?;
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

#[cfg(test)]
mod tests;
