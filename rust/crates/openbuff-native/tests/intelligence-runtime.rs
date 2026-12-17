//! Exercise authority admission and cancellation through separate real clients.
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
}
impl Peer {
    fn connect(socket: &std::path::Path) -> (Self, Value) {
        let writer = UnixStream::connect(socket).unwrap();
        writer
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut peer = Self {
            reader: BufReader::new(writer.try_clone().unwrap()),
            writer,
        };
        let hello = peer.call(json!({"op":"hello","protocol":1}));
        assert_eq!(hello["ok"], true);
        (peer, hello)
    }
    fn send(&mut self, request: Value) {
        writeln!(self.writer, "{request}").unwrap();
        self.writer.flush().unwrap();
    }
    fn receive(&mut self) -> Value {
        let mut line = String::new();
        self.reader.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    }
    fn call(&mut self, request: Value) -> Value {
        self.send(request);
        self.receive()
    }
    fn register(&mut self, identity: &str) -> String {
        let response=self.call(json!({"op":"register","sessionId":identity,"runId":identity,"turnId":identity,"taskId":identity,"actionId":identity,"attemptId":identity}));
        assert_eq!(response["ok"], true, "{response}");
        response["ticket"].as_str().unwrap().into()
    }
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}
#[test]
fn bound_cancellation_uses_the_trusted_ticket_and_does_not_hold_authority() {
    let directory =
        std::env::temp_dir().join(format!("ob-bound-runtime-{}-{}", std::process::id(), now()));
    let root = directory.join("workspace");
    let state = directory.join("state");
    let socket = directory.join("service.sock");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("a.rs"), "pub fn boundSocketCanary() {}\n").unwrap();
    let child = Command::new(env!("CARGO_BIN_EXE_openbuff-native"))
        .args([
            "daemon",
            "--root",
            root.to_str().unwrap(),
            "--state-dir",
            state.to_str().unwrap(),
            "--socket",
            socket.to_str().unwrap(),
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut daemon = Daemon { child, directory };
    let end = Instant::now() + Duration::from_secs(5);
    while !socket.exists() {
        assert!(daemon.child.try_wait().unwrap().is_none());
        assert!(Instant::now() < end);
        std::thread::sleep(Duration::from_millis(5));
    }
    let (mut a, hello) = Peer::connect(&socket);
    assert_eq!(a.call(json!({"op":"quiesce"}))["ok"], true);
    let active=a.call(json!({"op":"activate","expectedEpoch":hello["epoch"],"legacy":{"unresolvedTransactions":0,"childState":0}}));
    assert_eq!(active["ok"], true, "{active}");
    let ticket_a = a.register("a");
    let (mut b, _) = Peer::connect(&socket);
    let ticket_b = b.register("b");
    let (mut control, _) = Peer::connect(&socket);
    let scope = json!({"repositoryId":hello["repositoryId"],"worktreeId":hello["namespace"]});
    let request = |method: &str, ticket: &str, params: Value| json!({"op":"intelligence-v2","epoch":active["epoch"],"scope":scope,"ticket":ticket,"method":method,"params":params});
    let initial = a.call(request(
        "reconcile",
        &ticket_a,
        json!({"operationId":"initial"}),
    ));
    assert_eq!(initial["ok"], true, "{initial}");
    let db = Connection::open(state.join("intelligence/intelligence-v2.sqlite")).unwrap();
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    a.send(request(
        "reconcile",
        &ticket_a,
        json!({"operationId":"blocked","force":true,"requestId":"blocked-a"}),
    ));
    std::thread::sleep(Duration::from_millis(40));
    // This control uses the main Authority store, proving admission released it.
    assert_eq!(control.call(json!({"op":"status"}))["ok"], true);
    let read = b.call(request(
        "query",
        &ticket_b,
        json!({"query":"boundSocketCanary","deadlineMs":now()+1500}),
    ));
    assert_eq!(read["ok"], true, "{read}");
    assert_eq!(read["results"][0]["path"], "a.rs");
    let foreign = b.call(request(
        "cancel",
        &ticket_b,
        json!({"targetRequestId":"blocked-a","ownerTicket":ticket_a}),
    ));
    assert_eq!(foreign["cancelled"], false, "{foreign}");
    let start = Instant::now();
    let cancelled = control.call(request(
        "cancel",
        &ticket_a,
        json!({"targetRequestId":"blocked-a"}),
    ));
    assert_eq!(cancelled["cancelled"], true, "{cancelled}");
    let stopped = a.receive();
    assert!(start.elapsed() < Duration::from_secs(1));
    assert_eq!(stopped["ok"], false);
    assert!(
        stopped["message"].as_str().unwrap().contains("cancelled"),
        "{stopped}"
    );
    let expired = a.call(request(
        "reconcile",
        &ticket_a,
        json!({"force":true,"operationId":"short","requestId":"short","deadlineMs":now()+40}),
    ));
    assert_eq!(expired["ok"], false);
    assert!(
        expired["message"].as_str().unwrap().contains("deadline"),
        "{expired}"
    );
    a.send(request(
        "reconcile",
        &ticket_a,
        json!({"force":true,"operationId":"abandoned","requestId":"disconnect-a"}),
    ));
    std::thread::sleep(Duration::from_millis(40));
    a.writer.shutdown(std::net::Shutdown::Both).unwrap();
    drop(a);
    // The dropped connection cancels only its local request context. Another
    // authenticated client can still observe the authority and use its engine.
    assert_eq!(control.call(json!({"op":"status"}))["ok"], true);
    std::thread::sleep(Duration::from_millis(40));
    db.execute_batch("ROLLBACK").unwrap();
    let missing = control.call(request(
        "operation_status",
        &ticket_a,
        json!({"operationId":"blocked"}),
    ));
    assert_eq!(missing["ok"], true);
    assert!(missing["operation"].is_null());
    let abandoned = control.call(request(
        "operation_status",
        &ticket_a,
        json!({"operationId":"abandoned"}),
    ));
    assert!(abandoned["operation"].is_null(), "{abandoned}");
    let current = b.call(request(
        "query_current",
        &ticket_b,
        json!({"query":"boundSocketCanary","queryBarrier":true}),
    ));
    assert_eq!(current["ok"], true, "{current}");
    assert_eq!(current["barrier"]["generation"], initial["generation"]);
    assert_eq!(current["query"]["results"][0]["path"], "a.rs");
}
