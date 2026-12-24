//! Versioned local repository intelligence and storage service (`N1`, `N2`, `R1`, `R2`).
//! Hosts `openbuff-intelligence-core` for both v1 KV/CAS compatibility and v2
//! capability-negotiated repository intelligence operations.

use openbuff_intelligence_core::kv_store::{
    ensure_kv_schema, kv_batch, kv_get, kv_query, kv_stats, KvBatch, KvKey, KvQuery, KvScope,
};
use openbuff_intelligence_core::query::IntelligenceEngine;
use openbuff_intelligence_core::runtime::IntelligenceRuntime;
use openbuff_intelligence_core::{
    negotiate_v2_handshake, IpcV2HandshakeRequest, IPC_PROTOCOL_V2, SUPPORTED_CAPABILITIES,
};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(windows)]
mod windows_pipe;

const VERSION_V1: u32 = 1;
const MAX_MESSAGE: usize = 32 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    id: String,
    protocol_version: u32,
    method: String,
    #[serde(default)]
    params: Value,
}

fn ensure_private_directory(directory: &Path) -> Result<(), String> {
    std::fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let metadata = std::fs::symlink_metadata(directory).map_err(|e| e.to_string())?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err("Storage must be a real private directory".into());
        }
        std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn open(directory: &Path) -> Result<Connection, String> {
    ensure_private_directory(directory)?;
    let file = directory.join("repository.sqlite");
    if let Ok(meta) = std::fs::symlink_metadata(&file) {
        if !meta.is_file() || meta.file_type().is_symlink() {
            return Err("Unsafe storage file".into());
        }
    }
    let db = Connection::open(&file).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(10))
        .map_err(|e| e.to_string())?;
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;")
        .map_err(|e| e.to_string())?;
    ensure_kv_schema(&db)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    Ok(db)
}

fn dispatch_v1(db: &mut Connection, method: &str, input: Value) -> Result<Value, String> {
    match method {
        "hello" => Ok(json!({
            "protocolVersion": VERSION_V1,
            "backend": "rust-sqlite",
            "supportedProtocolVersions": [VERSION_V1, IPC_PROTOCOL_V2],
            "capabilities": [
                "atomic-cas",
                "pagination",
                "shared-objects",
                "durable-journal",
                "v2-intelligence"
            ]
        })),
        "get" => kv_get(
            db,
            &serde_json::from_value::<KvKey>(input).map_err(|e| e.to_string())?,
        ),
        "query" => kv_query(
            db,
            serde_json::from_value::<KvQuery>(input).map_err(|e| e.to_string())?,
        ),
        "batch" => kv_batch(
            db,
            serde_json::from_value::<KvBatch>(input).map_err(|e| e.to_string())?,
            "rust",
        ),
        "stats" => {
            let scope = input
                .get("scope")
                .map(|v| serde_json::from_value::<KvScope>(v.clone()))
                .transpose()
                .map_err(|e| e.to_string())?;
            kv_stats(db, scope, "rust-sqlite")
        }
        "close" => Ok(Value::Null),
        _ => Err("Unknown repository service method".into()),
    }
}

fn dispatch_v2_connection(
    v2_engine: &Option<IntelligenceRuntime>,
    connection_handle: &mut Option<String>,
    daemon_bound_root: &Arc<Mutex<Option<String>>>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let Some(engine_arc) = v2_engine else {
        return Err("Repository v2 intelligence engine unavailable".into());
    };
    if method == "hello" {
        let canonical_root = params
            .get("canonicalRoot")
            .or_else(|| params.get("canonical_root"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let mandatory: Vec<String> = params
            .get("mandatoryCapabilities")
            .or_else(|| params.get("mandatory_capabilities"))
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        if connection_handle.is_some() {
            return Err("Handshake already completed".into());
        }
        if !Path::new(&canonical_root).is_absolute() {
            return Err("Expected an absolute workspace directory".into());
        }
        let root = std::fs::canonicalize(&canonical_root).map_err(|e| e.to_string())?;
        if !root.is_dir() {
            return Err("Expected an absolute workspace directory".into());
        }
        let canonical_root = root.to_string_lossy().into_owned();
        let mut root_guard = daemon_bound_root
            .lock()
            .map_err(|_| "Daemon root binding mutex poisoned".to_string())?;
        let bound_root = root_guard.as_deref().unwrap_or("");
        let hs = negotiate_v2_handshake(
            &IpcV2HandshakeRequest {
                protocol_version: IPC_PROTOCOL_V2,
                canonical_root: canonical_root.clone(),
                mandatory_capabilities: mandatory,
            },
            bound_root,
        );
        if !hs.accepted {
            return Err(hs
                .reason
                .unwrap_or_else(|| "v2 handshake rejected".to_string()));
        }
        if root_guard.is_none() {
            *root_guard = Some(canonical_root.clone());
        }
        drop(root_guard);
        let client_id = params
            .get("clientId")
            .and_then(Value::as_str)
            .unwrap_or("local-client");
        let repository_id = params
            .get("repositoryId")
            .and_then(Value::as_str)
            .unwrap_or("default-repo");
        let worktree_id = params
            .get("worktreeId")
            .and_then(Value::as_str)
            .unwrap_or("default-worktree");
        let ttl_ms = params
            .get("ttlMs")
            .and_then(Value::as_i64)
            .unwrap_or(300_000);
        let handle = engine_arc.issue_scoped_handle(
            client_id,
            &canonical_root,
            repository_id,
            worktree_id,
            ttl_ms,
        )?;
        *connection_handle = Some(handle.handle_id.clone());
        return Ok(json!({
            "accepted": true,
            "protocolVersion": IPC_PROTOCOL_V2,
            "backend": "rust-intelligence-v2",
            "handle": handle.handle_id,
            "expiresAtMs": handle.expires_at_ms,
            "supportedCapabilities": SUPPORTED_CAPABILITIES,
        }));
    }

    if method == "close" {
        return Ok(Value::Null);
    }

    if connection_handle.is_none() {
        return Err("Repository protocol v2 requires hello capability handshake first".into());
    }

    if params.get("handle").and_then(Value::as_str) != connection_handle.as_deref() {
        return Err("Handle does not belong to this connection".into());
    }
    engine_arc.dispatch_v2(method, params)
}

fn serve_connection_with_root<R: BufRead, W: Write + Send>(
    reader: &mut R,
    writer: &mut W,
    db: &Mutex<Connection>,
    v2_engine: Option<IntelligenceRuntime>,
    daemon_bound_root: Arc<Mutex<Option<String>>>,
) {
    let mut connection_handle = None;
    let writer = Mutex::new(writer);
    let inflight = std::sync::atomic::AtomicUsize::new(0);
    let respond = |id: &str, result: Result<Value, String>| {
        let response = match result {
            Ok(value) => json!({"id":id,"ok":true,"result":value}),
            Err(message) => json!({"id":id,"ok":false,"error":{"message":message}}),
        };
        let bytes = response.to_string();
        let mut writer = writer.lock().map_err(|_| ())?;
        if bytes.len() > MAX_MESSAGE {
            return Err(());
        }
        writeln!(writer, "{bytes}")
            .and_then(|_| writer.flush())
            .map_err(|_| ())
    };
    std::thread::scope(|workers| {
        let mut pending_workers: Vec<std::thread::ScopedJoinHandle<'_, ()>> = Vec::new();
        loop {
            let mut index = 0;
            while index < pending_workers.len() {
                if pending_workers[index].is_finished() {
                    let _ = pending_workers.swap_remove(index).join();
                } else {
                    index += 1;
                }
            }
            let mut line = Vec::new();
            let read = (&mut *reader)
                .take((MAX_MESSAGE + 1) as u64)
                .read_until(b'\n', &mut line);
            if read.is_err()
                || line.is_empty()
                || line.len() > MAX_MESSAGE
                || line.last() != Some(&b'\n')
            {
                break;
            }
            let request = match serde_json::from_slice::<Request>(&line) {
                Ok(r) => r,
                Err(_) => break,
            };
            if request.id.is_empty() || request.id.len() > 128 {
                break;
            }
            // v2 frames carry IDs, so terminal replies may arrive out of order.
            // Keep reading cancel frames while execution is in a worker.
            if request.protocol_version == IPC_PROTOCOL_V2
                && !matches!(request.method.as_str(), "hello" | "cancel" | "close")
            {
                let admitted = request.params["handle"].as_str() == connection_handle.as_deref()
                    && connection_handle.is_some();
                if !admitted {
                    if respond(
                        &request.id,
                        Err("Handle does not belong to this connection".into()),
                    )
                    .is_err()
                    {
                        break;
                    }
                    continue;
                }
                if inflight.load(std::sync::atomic::Ordering::Acquire) >= 16 {
                    if respond(&request.id, Err("Connection request queue full".into())).is_err() {
                        break;
                    }
                    continue;
                }
                inflight.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
                let engine = v2_engine.clone();
                let respond = &respond;
                let inflight = &inflight;
                pending_workers.push(workers.spawn(move || {
                    let result = engine
                        .ok_or_else(|| "Repository v2 intelligence engine unavailable".to_owned())
                        .and_then(|engine| engine.dispatch_v2(&request.method, request.params));
                    let _ = respond(&request.id, result);
                    inflight.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
                }));
                continue;
            }
            let result = match request.protocol_version {
                VERSION_V1 => db
                    .lock()
                    .map_err(|_| "Repository writer unavailable".into())
                    .and_then(|mut db| dispatch_v1(&mut db, &request.method, request.params)),
                IPC_PROTOCOL_V2 => dispatch_v2_connection(
                    &v2_engine,
                    &mut connection_handle,
                    &daemon_bound_root,
                    &request.method,
                    request.params,
                ),
                _ => Err("Repository protocol version mismatch".into()),
            };
            if respond(&request.id, result).is_err() || request.method == "close" {
                break;
            }
        }
        if let (Some(engine), Some(handle)) = (&v2_engine, &connection_handle) {
            engine.cancel_owner(handle);
        }
    });
    if let (Some(engine), Some(handle)) = (v2_engine, connection_handle) {
        let _ = engine.dispatch_v2("release", json!({"handle":handle}));
    }
}

fn serve_connection_full<R: BufRead, W: Write + Send>(
    reader: &mut R,
    writer: &mut W,
    db: &Mutex<Connection>,
    v2_engine: Option<IntelligenceRuntime>,
) {
    serve_connection_with_root(reader, writer, db, v2_engine, Arc::new(Mutex::new(None)));
}

#[allow(dead_code)]
fn serve_connection<R: BufRead, W: Write + Send>(
    reader: &mut R,
    writer: &mut W,
    db: &Mutex<Connection>,
) {
    serve_connection_full(reader, writer, db, None);
}

#[cfg(unix)]
fn configure_peer(stream: &std::os::unix::net::UnixStream) -> std::io::Result<()> {
    // macOS can inherit O_NONBLOCK from the listener. The frame reader needs
    // blocking I/O so a gap between writes does not end the connection.
    stream.set_nonblocking(false)?;
    let timeout = Some(Duration::from_secs(60));
    stream.set_read_timeout(timeout)?;
    stream.set_write_timeout(timeout)
}

#[cfg(unix)]
fn acquire_daemon_lock(
    lock: &std::fs::File,
    socket: &Path,
    timeout: Duration,
) -> Result<bool, String> {
    use std::os::unix::net::UnixStream;
    let deadline = Instant::now() + timeout;
    loop {
        if lock.try_lock().is_ok() {
            return Ok(true);
        }
        if socket.exists() && UnixStream::connect(socket).is_ok() {
            return Ok(false);
        }
        if Instant::now() >= deadline {
            return Ok(false);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(unix)]
fn daemon(directory: PathBuf) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::{UnixListener, UnixStream};
    // Validate directory and acquire `service.lock` FIRST before opening SQLite or mutating restart counters!
    ensure_private_directory(&directory)?;
    let socket = directory.join("service.sock");
    let lock_path = directory.join("service.lock");
    if let Ok(meta) = std::fs::symlink_metadata(&lock_path) {
        if !meta.is_file() || meta.file_type().is_symlink() {
            return Err("Unsafe service lock".into());
        }
    }
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|e| e.to_string())?;
    std::fs::set_permissions(&lock_path, std::fs::Permissions::from_mode(0o600))
        .map_err(|e| e.to_string())?;
    if !acquire_daemon_lock(&lock, &socket, Duration::from_secs(5))? {
        return Ok(());
    }
    let db = Arc::new(Mutex::new(open(&directory)?));
    let v2_engine = IntelligenceRuntime::new(IntelligenceEngine::open(&directory)?)?;
    let daemon_bound_root: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    if let Ok(meta) = std::fs::symlink_metadata(&socket) {
        use std::os::unix::fs::FileTypeExt;
        if !meta.file_type().is_socket() {
            return Err("Unsafe service socket".into());
        }
    }
    if socket.exists() {
        if UnixStream::connect(&socket).is_ok() {
            return Ok(());
        }
        std::fs::remove_file(&socket).map_err(|e| e.to_string())?;
    }
    let listener = match UnixListener::bind(&socket) {
        Ok(l) => l,
        Err(e) => {
            if UnixStream::connect(&socket).is_ok() {
                return Ok(());
            }
            return Err(e.to_string());
        }
    };
    std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))
        .map_err(|e| e.to_string())?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let active = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let last = Arc::new(Mutex::new(Instant::now()));
    let shutdown_requested = Arc::new(std::sync::atomic::AtomicBool::new(false));
    struct ActiveConnGuard {
        active: Arc<std::sync::atomic::AtomicUsize>,
        last: Arc<Mutex<Instant>>,
    }
    impl Drop for ActiveConnGuard {
        fn drop(&mut self) {
            self.active.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            if let Ok(mut time) = self.last.lock() {
                *time = Instant::now();
            }
        }
    }
    use std::os::unix::io::AsRawFd;
    loop {
        match listener.accept() {
            Ok((mut stream, _)) => {
                // Enforce same-user peer UID verification on Unix domain sockets!
                if openbuff_intelligence_core::verify_unix_peer_uid(&stream).is_err() {
                    continue;
                }
                if active.load(std::sync::atomic::Ordering::SeqCst) >= 32 {
                    continue;
                }
                active.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let db = db.clone();
                let v2_engine = v2_engine.clone();
                let daemon_bound_root = daemon_bound_root.clone();
                let guard = ActiveConnGuard {
                    active: active.clone(),
                    last: last.clone(),
                };
                let shutdown_requested = shutdown_requested.clone();
                std::thread::spawn(move || {
                    let _guard = guard;
                    if configure_peer(&stream).is_err() {
                        return;
                    }
                    if let Ok(copy) = stream.try_clone() {
                        serve_connection_with_root(
                            &mut BufReader::new(copy),
                            &mut stream,
                            &db,
                            Some(v2_engine.clone()),
                            daemon_bound_root,
                        );
                    }
                    if v2_engine.shutdown_requested() {
                        shutdown_requested.store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                if active.load(std::sync::atomic::Ordering::SeqCst) == 0
                    && (shutdown_requested.load(std::sync::atomic::Ordering::SeqCst)
                        || last.lock().map_err(|e| e.to_string())?.elapsed()
                            > Duration::from_secs(900))
                {
                    break;
                }
                let mut pfd = libc::pollfd {
                    fd: listener.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                let _ = unsafe { libc::poll(&mut pfd, 1, 250) };
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    drop(listener);
    drop(v2_engine);
    drop(db);
    let _ = std::fs::remove_file(socket);
    drop(lock);
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args == ["--version"] {
        println!("openbuff-intelligence 0.1.0 protocol=1,2");
        return;
    }
    if args.len() != 2 || !["--serve", "--stdio"].contains(&args[0].as_str()) {
        eprintln!("Usage: openbuff-intelligence --serve|--stdio <private-directory>");
        std::process::exit(2);
    }
    let directory = PathBuf::from(&args[1]);
    if !directory.is_absolute() {
        eprintln!("Directory must be absolute");
        std::process::exit(2);
    }
    let result = if args[0] == "--stdio" {
        open(&directory).and_then(|db| {
            let v2_engine = IntelligenceRuntime::new(IntelligenceEngine::open(&directory)?)?;
            serve_connection_full(
                &mut BufReader::new(std::io::stdin()),
                &mut std::io::stdout(),
                &Mutex::new(db),
                Some(v2_engine),
            );
            Ok(())
        })
    } else {
        #[cfg(unix)]
        {
            daemon(directory)
        }
        #[cfg(windows)]
        {
            windows_pipe::daemon(directory)
        }
        #[cfg(not(any(unix, windows)))]
        {
            Err(
                "Local repository service unavailable on this platform; use embedded storage"
                    .into(),
            )
        }
    };
    if let Err(message) = result {
        eprintln!("{}", message);
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn accepted_peer_does_not_keep_listener_nonblocking_mode() {
        use std::os::fd::AsRawFd;
        use std::os::unix::net::UnixStream;

        let (peer, _client) = UnixStream::pair().unwrap();
        peer.set_nonblocking(true).unwrap();
        configure_peer(&peer).unwrap();

        // SAFETY: peer owns this live descriptor and F_GETFL takes no argument.
        let flags = unsafe { libc::fcntl(peer.as_raw_fd(), libc::F_GETFL) };
        assert!(flags >= 0);
        assert_eq!(flags & libc::O_NONBLOCK, 0);
        assert!(peer.read_timeout().unwrap().is_some());
        assert!(peer.write_timeout().unwrap().is_some());
    }

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        ensure_kv_schema(&db).unwrap();
        db
    }
    fn put(key: &str, value: Value) -> Value {
        json!({"scope":{"repositoryId":"r","worktreeId":"w"},"table":"files","key":key,"value":value})
    }
    #[test]
    fn fractional_source_metadata_keeps_exact_numeric_identity() {
        let values = [
            1700000000000.0103_f64,
            0.10000000000000003,
            1.234567890123456e-100,
        ];
        let mut db = database();
        for (index, original) in values.iter().enumerate() {
            let wire = serde_json::to_string(&put(&index.to_string(), json!(original))).unwrap();
            let input: Value = serde_json::from_str(&wire).unwrap();
            dispatch_v1(&mut db, "batch", json!({"puts": [input]})).unwrap();
            let answer = dispatch_v1(
                &mut db,
                "get",
                json!({"scope":{"repositoryId":"r","worktreeId":"w"},"table":"files","key":index.to_string()}),
            )
            .unwrap();
            assert_eq!(
                answer["value"].as_f64().unwrap().to_bits(),
                original.to_bits()
            );
        }
    }
    #[test]
    fn protocol_versions_fail_without_writes() {
        let db = Mutex::new(database());
        let mut bytes = Vec::new();
        serve_connection(
            &mut std::io::Cursor::new(
                b"{\"id\":\"a\",\"protocolVersion\":2,\"method\":\"batch\",\"params\":{}}\n",
            ),
            &mut bytes,
            &db,
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap()["ok"],
            false
        );
        assert_eq!(
            dispatch_v1(&mut db.lock().unwrap(), "stats", json!({})).unwrap()["transactions"],
            0
        );
    }
    #[test]
    fn failed_cas_is_transactional_across_scopes() {
        let mut db = database();
        dispatch_v1(&mut db, "batch", json!({"puts":[put("a",json!(1))]})).unwrap();
        let answer = dispatch_v1(
            &mut db,
            "batch",
            json!({"checks":[{"scope":{"repositoryId":"r","worktreeId":"w"},"table":"files","key":"a","expectedVersion":"wrong"}],"puts":[put("b",json!(2))]}),
        )
        .unwrap();
        assert_eq!(answer["committed"], false);
        assert_eq!(dispatch_v1(&mut db, "stats", json!({})).unwrap()["records"], 1);
    }
    #[test]
    fn explicit_missing_keys_do_not_truncate_pages() {
        let mut db = database();
        dispatch_v1(
            &mut db,
            "batch",
            json!({"puts":[put("a",json!(1)),put("b",json!(2)),put("c",json!(3))]}),
        )
        .unwrap();
        let page = dispatch_v1(
            &mut db,
            "query",
            json!({"scope":{"repositoryId":"r","worktreeId":"w"},"table":"files","keys":["missing-1","missing-2","a","b","c"],"limit":2}),
        )
        .unwrap();
        assert_eq!(page["records"].as_array().unwrap().len(), 2);
        assert_eq!(page["cursor"], "b");
    }
    #[test]
    fn v2_handshake_and_query_execute_over_framed_ipc() {
        let dir = std::env::temp_dir().join(format!("openbuff-svc-v2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let ws = dir.join("ws");
        let state = dir.join("state");
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(
            ws.join("src/hello.ts"),
            "export function greetV2Engine() { return 'ok'; }\n",
        )
        .unwrap();
        let canon = std::fs::canonicalize(&ws).unwrap().to_string_lossy().to_string();

        let db = Mutex::new(open(&state).unwrap());
        let eng = IntelligenceRuntime::new(IntelligenceEngine::open(&state).unwrap()).unwrap();

        // Step 1: v2 hello
        let hello_req = format!(
            "{}\n",
            json!({
                "id": "1",
                "protocolVersion": 2,
                "method": "hello",
                "params": {
                    "canonicalRoot": canon,
                    "repositoryId": "repo-x",
                    "worktreeId": "wt-x",
                    "mandatoryCapabilities": ["query", "reconcile"]
                }
            })
        );
        let mut out = Vec::new();
        serve_connection_full(
            &mut std::io::Cursor::new(hello_req.as_bytes()),
            &mut out,
            &db,
            Some(eng.clone()),
        );
        let hello_resp: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(hello_resp["ok"], true);
        let handle = hello_resp["result"]["handle"].as_str().unwrap().to_string();

        let mut session = None;
        let bound_root = Arc::new(Mutex::new(None));
        let engine = Some(eng);
        let mut call = |method, params| {
            dispatch_v2_connection(&engine, &mut session, &bound_root, method, params)
        };
        let hello = call(
            "hello",
            json!({"canonicalRoot":canon,"repositoryId":"repo-x","worktreeId":"wt-x"}),
        )
        .unwrap();
        assert!(call("reconcile", json!({"handle":handle})).is_err());
        let handle = &hello["handle"];
        call("reconcile", json!({"handle":handle})).unwrap();
        let result = call(
            "query",
            json!({"handle":handle,"mode":"search","query":"greetV2Engine"}),
        )
        .unwrap();
        assert_eq!(result["results"][0]["path"], "src/hello.ts");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn acquire_daemon_lock_waits_for_exiting_holder_and_bails_when_socket_live() {
        use std::os::unix::net::UnixListener;

        let dir = std::env::temp_dir().join(format!(
            "ob-intel-lock-race-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let lock_path = dir.join("service.lock");
        let socket_path = dir.join("service.sock");

        // Case 1: Exiting daemon unlinked socket but still holds lock briefly while closing SQLite.
        let holder = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock_path)
            .unwrap();
        holder.try_lock().unwrap();
        let contender = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&lock_path)
            .unwrap();
        let releaser = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(120));
            drop(holder);
        });
        assert_eq!(
            acquire_daemon_lock(&contender, &socket_path, Duration::from_secs(2)).unwrap(),
            true
        );
        releaser.join().unwrap();

        // Case 2: Live daemon holds both lock and listening socket; contender exits immediately.
        let _listener = UnixListener::bind(&socket_path).unwrap();
        let second_contender = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&lock_path)
            .unwrap();
        let started = Instant::now();
        assert_eq!(
            acquire_daemon_lock(&second_contender, &socket_path, Duration::from_secs(2)).unwrap(),
            false
        );
        assert!(started.elapsed() < Duration::from_secs(1));

        drop(_listener);
        drop(contender);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
