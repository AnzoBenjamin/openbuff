pub mod control;
pub mod dependency_graph;
pub mod journal;
pub mod kv_store;
pub mod lexical;
pub mod overlay;
pub mod publication;
pub mod query;
pub mod rank;
pub mod ranking;
pub mod runtime;
pub mod scheduler;
pub mod symbols;
pub mod vector;
pub mod watch;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::Path;

pub const IPC_PROTOCOL_V2: u32 = 2;

pub const SUPPORTED_CAPABILITIES: &[&str] = &[
    "open_generation",
    "query",
    "query_current",
    "lookup_files",
    "embedding_inputs",
    "submit_vectors",
    "submit_precise",
    "read_evidence",
    "apply_mutations",
    "reconcile",
    "watch_health",
    "get_status",
    "subscribe_status",
    "recover",
    "operation_status",
    "cancel",
    "release",
    "shutdown",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AdmissionState {
    UnboundNative,
    BoundTsActive,
    BoundTsQuiescing,
    BoundNativeActive,
    MissingDaemon,
    StaleBinding,
    UnsupportedProtocol,
    UncertainCommit,
    VirtualProject,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WriterOwner {
    OpenbuffIntelligence,
    TsEnrolledWriter,
    OpenbuffNative,
    InMemoryEmbedded,
    NoneFailClosed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ActionKind {
    ReadSnapshot,
    WriteMutation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdmissionDecision {
    pub allowed: bool,
    pub owner: WriterOwner,
    pub reason: String,
}

/// Enforces the N1 host admission and writer-fencing matrix.
pub fn admit_host_action(state: AdmissionState, action: ActionKind) -> AdmissionDecision {
    match state {
        AdmissionState::UnboundNative => AdmissionDecision {
            allowed: true,
            owner: WriterOwner::OpenbuffIntelligence,
            reason: "Unbound native install owned by openbuff-intelligence.".into(),
        },
        AdmissionState::BoundTsActive => AdmissionDecision {
            allowed: true,
            owner: WriterOwner::TsEnrolledWriter,
            reason: "Bound ts-active workspace uses enrolled TS writer; independent publisher prohibited.".into(),
        },
        AdmissionState::BoundTsQuiescing => match action {
            ActionKind::ReadSnapshot => AdmissionDecision {
                allowed: true,
                owner: WriterOwner::TsEnrolledWriter,
                reason: "Bound ts-quiescing allows admitted snapshot reads while draining.".into(),
            },
            ActionKind::WriteMutation => AdmissionDecision {
                allowed: false,
                owner: WriterOwner::NoneFailClosed,
                reason: "Bound ts-quiescing refuses new writes while draining leases.".into(),
            },
        },
        AdmissionState::BoundNativeActive => AdmissionDecision {
            allowed: true,
            owner: WriterOwner::OpenbuffNative,
            reason: "Bound native-active workspace hosted in-process by openbuff-native.".into(),
        },
        AdmissionState::VirtualProject => AdmissionDecision {
            allowed: true,
            owner: WriterOwner::InMemoryEmbedded,
            reason: "Virtual project stays in-memory under host-supplied policy.".into(),
        },
        AdmissionState::MissingDaemon
        | AdmissionState::StaleBinding
        | AdmissionState::UnsupportedProtocol
        | AdmissionState::UncertainCommit => match action {
            ActionKind::ReadSnapshot => AdmissionDecision {
                allowed: true,
                owner: WriterOwner::NoneFailClosed,
                reason: "Degraded binding serves only previously admitted labeled hints.".into(),
            },
            ActionKind::WriteMutation => AdmissionDecision {
                allowed: false,
                owner: WriterOwner::NoneFailClosed,
                reason: "Fail closed on writes; never self-select an alternate writer.".into(),
            },
        },
    }
}

/// Verifies same-user peer credentials on a Unix domain socket (`SO_PEERCRED` on Linux).
#[cfg(unix)]
pub fn verify_unix_peer_uid(stream: &std::os::unix::net::UnixStream) -> Result<u32, String> {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::io::AsRawFd;
        let fd = stream.as_raw_fd();
        let mut cred = libc::ucred {
            pid: 0,
            uid: u32::MAX,
            gid: u32::MAX,
        };
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        let rc = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                &mut cred as *mut _ as *mut libc::c_void,
                &mut len,
            )
        };
        if rc != 0 || len as usize != std::mem::size_of::<libc::ucred>() {
            return Err("Failed to read SO_PEERCRED from Unix domain socket".into());
        }
        let euid = unsafe { libc::geteuid() };
        if cred.uid != euid {
            return Err(format!(
                "Cross-user access rejected: socket peer uid {} != owner uid {}",
                cred.uid, euid
            ));
        }
        Ok(cred.uid)
    }
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    ))]
    {
        use std::os::unix::io::AsRawFd;
        let fd = stream.as_raw_fd();
        let mut peer_uid: libc::uid_t = libc::uid_t::MAX;
        let mut peer_gid: libc::gid_t = libc::gid_t::MAX;
        let rc = unsafe { libc::getpeereid(fd, &mut peer_uid, &mut peer_gid) };
        if rc != 0 {
            return Err("Failed to read peer credentials via getpeereid".into());
        }
        let euid = unsafe { libc::geteuid() };
        if peer_uid != euid {
            return Err(format!(
                "Cross-user access rejected: socket peer uid {} != owner uid {}",
                peer_uid, euid
            ));
        }
        Ok(peer_uid as u32)
    }
    #[cfg(not(any(
        target_os = "linux",
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    )))]
    {
        let _ = stream;
        Err("Peer credential verification is unsupported on this Unix target".into())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcV2HandshakeRequest {
    #[serde(alias = "protocol_version")]
    pub protocol_version: u32,
    #[serde(alias = "canonical_root")]
    pub canonical_root: String,
    #[serde(default, alias = "mandatory_capabilities")]
    pub mandatory_capabilities: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcV2HandshakeResponse {
    pub accepted: bool,
    pub protocol_version: u32,
    pub supported_capabilities: Vec<String>,
    pub reason: Option<String>,
}

/// Validates IPC v2 handshake: rejects version skew, non-absolute roots, and
/// unknown mandatory capabilities.
pub fn negotiate_v2_handshake(
    req: &IpcV2HandshakeRequest,
    expected_root: &str,
) -> IpcV2HandshakeResponse {
    let supported: Vec<String> = SUPPORTED_CAPABILITIES
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    if req.protocol_version != IPC_PROTOCOL_V2 {
        return IpcV2HandshakeResponse {
            accepted: false,
            protocol_version: IPC_PROTOCOL_V2,
            supported_capabilities: supported,
            reason: Some(format!(
                "Protocol version mismatch: expected {}, got {}",
                IPC_PROTOCOL_V2, req.protocol_version
            )),
        };
    }
    if req.canonical_root.trim().is_empty()
        || (!req.canonical_root.starts_with('/') && !std::path::Path::new(&req.canonical_root).is_absolute())
        || (!expected_root.is_empty() && req.canonical_root != expected_root)
    {
        return IpcV2HandshakeResponse {
            accepted: false,
            protocol_version: IPC_PROTOCOL_V2,
            supported_capabilities: supported,
            reason: Some("Root mismatch or forged root rejected.".into()),
        };
    }
    for cap in &req.mandatory_capabilities {
        if !SUPPORTED_CAPABILITIES.contains(&cap.as_str()) {
            return IpcV2HandshakeResponse {
                accepted: false,
                protocol_version: IPC_PROTOCOL_V2,
                supported_capabilities: supported,
                reason: Some(format!("Unknown mandatory capability: {cap}")),
            };
        }
    }
    IpcV2HandshakeResponse {
        accepted: true,
        protocol_version: IPC_PROTOCOL_V2,
        supported_capabilities: supported,
        reason: None,
    }
}

/// SQLite-fenced generation store with immediate transactions, CAS, and
/// operation-ID idempotency.
pub struct IntelligenceCoreStore {
    conn: Connection,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GenerationCommitResult {
    pub committed: bool,
    pub generation: i64,
    pub idempotent_replay: bool,
    pub reason: String,
}

impl IntelligenceCoreStore {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = FULL;
             CREATE TABLE IF NOT EXISTS head_state (
               id INTEGER PRIMARY KEY CHECK (id = 1),
               generation INTEGER NOT NULL,
               manifest_json TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS committed_operations (
               operation_id TEXT PRIMARY KEY,
               generation INTEGER NOT NULL
             );",
        )?;
        Ok(Self { conn })
    }

    pub fn current_generation(&self) -> rusqlite::Result<i64> {
        let gen: Option<i64> = self
            .conn
            .query_row(
                "SELECT generation FROM head_state WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        Ok(gen.unwrap_or(0))
    }

    pub fn lookup_operation(&self, operation_id: &str) -> rusqlite::Result<Option<i64>> {
        self.conn
            .query_row(
                "SELECT generation FROM committed_operations WHERE operation_id = ?1",
                params![operation_id],
                |row| row.get(0),
            )
            .optional()
    }

    /// Commits a new generation under BEGIN IMMEDIATE with CAS on
    /// `expected_generation` and idempotent operation-ID lookup.
    pub fn commit_generation(
        &mut self,
        operation_id: &str,
        expected_generation: i64,
        manifest_json: &str,
    ) -> rusqlite::Result<GenerationCommitResult> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;

        let existing_op: Option<i64> = tx
            .query_row(
                "SELECT generation FROM committed_operations WHERE operation_id = ?1",
                params![operation_id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(gen) = existing_op {
            tx.commit()?;
            return Ok(GenerationCommitResult {
                committed: true,
                generation: gen,
                idempotent_replay: true,
                reason: "Operation already committed; returning stored generation.".into(),
            });
        }

        let current_gen: i64 = tx
            .query_row(
                "SELECT generation FROM head_state WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(0);

        if current_gen != expected_generation {
            tx.rollback()?;
            return Ok(GenerationCommitResult {
                committed: false,
                generation: current_gen,
                idempotent_replay: false,
                reason: format!(
                    "CAS conflict: expected generation {}, found {}",
                    expected_generation, current_gen
                ),
            });
        }

        let next_gen = current_gen + 1;
        tx.execute(
            "INSERT INTO head_state (id, generation, manifest_json)
             VALUES (1, ?1, ?2)
             ON CONFLICT(id) DO UPDATE SET generation = excluded.generation, manifest_json = excluded.manifest_json",
            params![next_gen, manifest_json],
        )?;
        tx.execute(
            "INSERT INTO committed_operations (operation_id, generation) VALUES (?1, ?2)",
            params![operation_id, next_gen],
        )?;
        tx.commit()?;

        Ok(GenerationCommitResult {
            committed: true,
            generation: next_gen,
            idempotent_replay: false,
            reason: "Committed new generation.".into(),
        })
    }
}

/// Derives a deterministic, user-private Windows named-pipe path for the
/// standalone `openbuff-intelligence` service rooted at `directory`.
/// Strips any verbatim `\\?\` prefix, normalizes separators to `/`, and
/// lowercases before hashing so Rust and Node/Bun compute identical pipe names.
pub fn windows_intelligence_pipe_name(directory: &Path) -> String {
    use sha2::{Digest, Sha256};
    let raw = directory.to_string_lossy();
    let stripped = raw
        .strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
        .unwrap_or(&raw);
    let normalized = stripped.replace('\\', "/");
    let trimmed = normalized.trim_end_matches('/');
    let canonical = trimmed.to_ascii_lowercase();
    let digest = Sha256::digest(canonical.as_bytes());
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut hex = String::with_capacity(32);
    for &b in &digest[..16] {
        hex.push(HEX[(b >> 4) as usize] as char);
        hex.push(HEX[(b & 0x0f) as usize] as char);
    }
    format!(r"\\.\pipe\openbuff-intelligence-{hex}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admission_matrix_fails_closed_on_degraded_writes() {
        for state in [
            AdmissionState::BoundTsQuiescing,
            AdmissionState::MissingDaemon,
            AdmissionState::StaleBinding,
            AdmissionState::UnsupportedProtocol,
            AdmissionState::UncertainCommit,
        ] {
            let write = admit_host_action(state, ActionKind::WriteMutation);
            assert!(!write.allowed, "{state:?} must fail closed on writes");
            assert_eq!(write.owner, WriterOwner::NoneFailClosed);
        }
        let unbound = admit_host_action(AdmissionState::UnboundNative, ActionKind::WriteMutation);
        assert!(unbound.allowed);
        assert_eq!(unbound.owner, WriterOwner::OpenbuffIntelligence);
    }

    #[test]
    fn handshake_rejects_version_skew_forged_root_and_unknown_capability() {
        let ok = negotiate_v2_handshake(
            &IpcV2HandshakeRequest {
                protocol_version: IPC_PROTOCOL_V2,
                canonical_root: "/repo".into(),
                mandatory_capabilities: vec!["query".into(), "recover".into()],
            },
            "/repo",
        );
        assert!(ok.accepted);

        let skew = negotiate_v2_handshake(
            &IpcV2HandshakeRequest {
                protocol_version: 1,
                canonical_root: "/repo".into(),
                mandatory_capabilities: vec![],
            },
            "/repo",
        );
        assert!(!skew.accepted);

        let forged = negotiate_v2_handshake(
            &IpcV2HandshakeRequest {
                protocol_version: IPC_PROTOCOL_V2,
                canonical_root: "/other".into(),
                mandatory_capabilities: vec![],
            },
            "/repo",
        );
        assert!(!forged.accepted);

        let unknown = negotiate_v2_handshake(
            &IpcV2HandshakeRequest {
                protocol_version: IPC_PROTOCOL_V2,
                canonical_root: "/repo".into(),
                mandatory_capabilities: vec!["nonexistent_cap".into()],
            },
            "/repo",
        );
        assert!(!unknown.accepted);
    }

    #[test]
    fn sqlite_store_enforces_cas_and_operation_idempotency() {
        let dir = std::env::temp_dir().join(format!(
            "openbuff-intel-core-test-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let db_path = dir.join("store.sqlite");
        let _ = std::fs::remove_file(&db_path);

        let mut store = IntelligenceCoreStore::open(&db_path).expect("open store");
        assert_eq!(store.current_generation().unwrap(), 0);

        let first = store
            .commit_generation("op-1", 0, r#"{"files":10}"#)
            .unwrap();
        assert!(first.committed);
        assert_eq!(first.generation, 1);
        assert!(!first.idempotent_replay);

        let replay = store
            .commit_generation("op-1", 0, r#"{"files":10}"#)
            .unwrap();
        assert!(replay.committed);
        assert_eq!(replay.generation, 1);
        assert!(replay.idempotent_replay);

        let conflict = store
            .commit_generation("op-2", 0, r#"{"files":11}"#)
            .unwrap();
        assert!(!conflict.committed);
        assert_eq!(conflict.generation, 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows_intelligence_pipe_name_is_deterministic_and_normalizes_verbatim_paths() {
        let a =
            windows_intelligence_pipe_name(Path::new(r"C:\Users\Dev\AppData\Local\Temp\ob-i\abc"));
        let b = windows_intelligence_pipe_name(Path::new(
            r"\\?\c:\users\dev\appdata\local\temp\ob-i\abc\",
        ));
        let c =
            windows_intelligence_pipe_name(Path::new("C:/Users/Dev/AppData/Local/Temp/ob-i/abc"));
        assert_eq!(a, b);
        assert_eq!(a, c);
        assert!(a.starts_with(r"\\.\pipe\openbuff-intelligence-"));
        assert_eq!(a.len(), r"\\.\pipe\openbuff-intelligence-".len() + 32);
    }
}
