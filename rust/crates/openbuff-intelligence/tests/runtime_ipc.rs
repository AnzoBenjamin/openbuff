//! Real socket coverage for pipelined native cancellation and WAL readers.
#![cfg(unix)]
use rusqlite::Connection;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct Daemon {
    child: Child,
    directory: PathBuf,
}
impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}
struct Peer {
    writer: UnixStream,
    reader: BufReader<UnixStream>,
    handle: String,
}
impl Peer {
    fn connect(socket: &std::path::Path, root: &str, client: &str) -> Self {
        let writer = UnixStream::connect(socket).unwrap();
        writer
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut peer = Self {
            reader: BufReader::new(writer.try_clone().unwrap()),
            writer,
            handle: String::new(),
        };
        peer.send("hello","hello",json!({"canonicalRoot":root,"repositoryId":"repo","worktreeId":"tree","clientId":client}));
        let answer = peer.receive();
        assert_eq!(answer["ok"], true, "{answer}");
        peer.handle = answer["result"]["handle"].as_str().unwrap().into();
        peer
    }
    fn send(&mut self, id: &str, method: &str, mut params: Value) {
        if method != "hello" {
            params["handle"] = json!(self.handle);
        }
        writeln!(
            self.writer,
            "{}",
            json!({"id":id,"protocolVersion":2,"method":method,"params":params})
        )
        .unwrap();
        self.writer.flush().unwrap();
    }
    fn receive(&mut self) -> Value {
        let mut line = String::new();
        self.reader.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    }
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}
#[test]
fn real_socket_reads_and_cancel_bypass_a_blocked_publisher() {
    let directory =
        std::env::temp_dir().join(format!("ob-ipc-runtime-{}-{}", std::process::id(), now()));
    let root = directory.join("workspace");
    let state = directory.join("state");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("a.rs"), "pub fn socketCanary() {}\n").unwrap();
    let child = Command::new(env!("CARGO_BIN_EXE_openbuff-intelligence"))
        .args(["--serve", state.to_str().unwrap()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut daemon = Daemon { child, directory };
    let socket = state.join("service.sock");
    let end = Instant::now() + Duration::from_secs(5);
    while !socket.exists() {
        assert!(daemon.child.try_wait().unwrap().is_none());
        assert!(Instant::now() < end);
        std::thread::sleep(Duration::from_millis(5));
    }
    let root = root.canonicalize().unwrap().to_string_lossy().into_owned();
    let mut a = Peer::connect(&socket, &root, "a");
    let mut b = Peer::connect(&socket, &root, "b");
    a.send("initial", "reconcile", json!({"operationId":"initial"}));
    let initial = a.receive();
    assert_eq!(initial["ok"], true, "{initial}");
    let db = Connection::open(state.join("intelligence-v2.sqlite")).unwrap();
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    a.send(
        "blocked",
        "reconcile",
        json!({"force":true,"operationId":"blocked","requestId":"running-a"}),
    );
    std::thread::sleep(Duration::from_millis(40));
    b.send(
        "reader",
        "query",
        json!({"query":"socketCanary","deadlineMs":now()+1500}),
    );
    let read = b.receive();
    assert_eq!(
        read["ok"], true,
        "query must run while write lock is retained: {read}"
    );
    assert_eq!(read["result"]["results"][0]["path"], "a.rs");
    b.send("foreign", "cancel", json!({"targetRequestId":"running-a"}));
    assert_eq!(b.receive()["result"]["cancelled"], false);
    let start = Instant::now();
    a.send("cancel", "cancel", json!({"targetRequestId":"running-a"}));
    let first = a.receive();
    let second = a.receive();
    assert!(start.elapsed() < Duration::from_secs(1));
    let (cancel, blocked) = if first["id"] == "cancel" {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(cancel["result"]["cancelled"], true, "{cancel}");
    assert_eq!(blocked["ok"], false, "{blocked}");
    assert!(blocked["error"]["message"]
        .as_str()
        .unwrap()
        .contains("cancelled"));
    a.send(
        "deadline",
        "reconcile",
        json!({"force":true,"requestId":"short","operationId":"short","deadlineMs":now()+40}),
    );
    let expired = a.receive();
    assert_eq!(expired["ok"], false);
    assert!(
        expired["error"]["message"]
            .as_str()
            .unwrap()
            .contains("deadline"),
        "{expired}"
    );
    db.execute_batch("ROLLBACK").unwrap();
    a.send(
        "status",
        "operation_status",
        json!({"operationId":"blocked"}),
    );
    assert!(a.receive()["result"]["operation"].is_null());
    b.send(
        "current",
        "query_current",
        json!({"query":"socketCanary","queryBarrier":true}),
    );
    let current = b.receive();
    assert_eq!(current["ok"], true, "{current}");
    assert_eq!(
        current["result"]["barrier"]["generation"],
        initial["result"]["generation"]
    );
    assert_eq!(current["result"]["query"]["results"][0]["path"], "a.rs");
}
