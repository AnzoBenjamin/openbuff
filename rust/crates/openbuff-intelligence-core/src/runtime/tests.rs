use super::*;
use crate::control::RequestContext;
use rusqlite::Connection;
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

struct Fixture {
    directory: PathBuf,
    root: PathBuf,
    state: PathBuf,
    runtime: IntelligenceRuntime,
    a: String,
    b: String,
}
impl Fixture {
    fn new() -> Self {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory =
            std::env::temp_dir().join(format!("openbuff-runtime-{}-{nonce}", std::process::id()));
        let root = directory.join("workspace");
        let state = directory.join("state");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.rs"), "pub fn originalAlpha() {}\n").unwrap();
        std::fs::write(root.join("b.rs"), "pub fn untouchedBravo() {}\n").unwrap();
        let runtime = IntelligenceRuntime::new(IntelligenceEngine::open(&state).unwrap()).unwrap();
        let root_text = std::fs::canonicalize(&root)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let a = runtime
            .issue_scoped_handle("a", &root_text, "repo", "tree", 300_000)
            .unwrap()
            .handle_id;
        let b = runtime
            .issue_scoped_handle("b", &root_text, "repo", "tree", 300_000)
            .unwrap()
            .handle_id;
        runtime
            .dispatch_v2("reconcile", json!({"handle":a,"operationId":"initial"}))
            .unwrap();
        Self {
            directory,
            root,
            state,
            runtime,
            a,
            b,
        }
    }
    fn head(&self) -> (i64, u64) {
        let db = Connection::open_with_flags(
            self.state.join("intelligence-v2.sqlite"),
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        let head = crate::publication::read_publication_head_manifest(&db, "repo", "tree")
            .unwrap()
            .unwrap();
        (head.generation, head.journal_cursor)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}
struct Pause {
    entered: mpsc::Receiver<()>,
    resume: mpsc::Sender<()>,
    hook: Arc<dyn Fn() + Send + Sync>,
}
impl Pause {
    fn new() -> Self {
        let (started, entered) = mpsc::channel();
        let (resume, waiting) = mpsc::channel();
        let waiting = Mutex::new(waiting);
        let hook = Arc::new(move || {
            started.send(()).unwrap();
            waiting.lock().unwrap().recv().unwrap();
        });
        Self {
            entered,
            resume,
            hook,
        }
    }
    fn wait(&self) {
        self.entered
            .recv_timeout(Duration::from_secs(3))
            .expect("reconcile reached source staging");
    }
}
impl Drop for Pause {
    fn drop(&mut self) {
        let _ = self.resume.send(());
    }
}
fn paused(
    runtime: IntelligenceRuntime,
    params: Value,
    pause: &Pause,
) -> std::thread::JoinHandle<Result<Value, String>> {
    let context = RequestContext::from_params(&params)
        .unwrap()
        .with_stage_hook(pause.hook.clone());
    std::thread::spawn(move || {
        let _entered = context.enter();
        runtime.dispatch_v2("reconcile", params)
    })
}
fn deadline(after: u64) -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
        + after
}

#[test]
fn paused_source_staging_keeps_readers_live_and_masks_changed_bytes() {
    let fixture = Fixture::new();
    let pause = Pause::new();
    let work = paused(
        fixture.runtime.clone(),
        json!({"handle":fixture.a,"force":true,"requestId":"paused","operationId":"paused-op"}),
        &pause,
    );
    pause.wait();
    // Existing query readers must finish while this real reconciliation is
    // paused in source staging, rather than waiting on the publisher mutex.
    std::fs::write(fixture.root.join("a.rs"), "pub fn replacementAlpha() {}\n").unwrap();
    let (send, receive) = mpsc::channel();
    let runtime = fixture.runtime.clone();
    let handle = fixture.b.clone();
    let reader = std::thread::spawn(move || {
        let stable = runtime
            .dispatch_v2("query", json!({"handle":handle,"query":"untouchedBravo"}))
            .unwrap();
        let changed = runtime
            .dispatch_v2("query", json!({"handle":handle,"query":"originalAlpha"}))
            .unwrap();
        send.send((stable, changed)).unwrap();
    });
    let (stable, changed) = receive
        .recv_timeout(Duration::from_secs(1))
        .expect("reader must execute while staging is paused");
    assert_eq!(stable["results"][0]["path"], "b.rs");
    assert_eq!(stable["uncertainty"], true);
    assert!(changed["results"]
        .as_array()
        .unwrap()
        .iter()
        .all(|r| r["path"] != "a.rs"));
    drop(pause);
    work.join().unwrap().unwrap();
    reader.join().unwrap();
    let db = Connection::open(fixture.state.join("intelligence-v2.sqlite")).unwrap();
    let restarts: i64 = db
        .query_row(
            "SELECT value FROM engine_counters WHERE key='restarts'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        restarts, 1,
        "readers must never reopen the schema-bearing engine"
    );
}

#[test]
fn raw_queries_ingest_watch_edits_and_deletions_without_a_publisher_call() {
    let fixture = Fixture::new();
    std::fs::write(fixture.root.join("a.rs"), "pub fn liveOnlyAlpha() {}\n").unwrap();
    let end = Instant::now() + Duration::from_secs(2);
    loop {
        let answer = fixture
            .runtime
            .dispatch_v2("query", json!({"handle":fixture.a,"query":"liveOnlyAlpha"}))
            .unwrap();
        if answer["results"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["path"] == "a.rs")
        {
            break;
        }
        assert!(Instant::now() < end, "raw query did not observe live edit");
        std::thread::park_timeout(Duration::from_millis(2));
    }
    std::fs::remove_file(fixture.root.join("b.rs")).unwrap();
    let result = fixture
        .runtime
        .dispatch_v2(
            "query",
            json!({"handle":fixture.b,"query":"untouchedBravo"}),
        )
        .unwrap();
    assert!(result["results"]
        .as_array()
        .unwrap()
        .iter()
        .all(|r| r["path"] != "b.rs"));
}

#[test]
fn queued_deadline_and_owner_scoped_cancel_do_not_advance_publication() {
    let fixture = Fixture::new();
    let before = fixture.head();
    let pause = Pause::new();
    let work = paused(
        fixture.runtime.clone(),
        json!({"handle":fixture.a,"force":true,"requestId":"active-a","operationId":"cancelled-a"}),
        &pause,
    );
    pause.wait();
    let runtime = fixture.runtime.clone();
    let handle = fixture.b.clone();
    let (send, receive) = mpsc::channel();
    let queued = std::thread::spawn(move || {
        send.send(runtime.dispatch_v2("reconcile",json!({"handle":handle,"force":true,"requestId":"queued-b","operationId":"never-b","deadlineMs":deadline(30)}))).unwrap();
    });
    let result = receive
        .recv_timeout(Duration::from_secs(1))
        .expect("queued deadline must not wait for the publisher");
    assert!(result.unwrap_err().contains("deadline"));
    queued.join().unwrap();
    let foreign = fixture
        .runtime
        .dispatch_v2(
            "cancel",
            json!({"handle":fixture.b,"targetRequestId":"active-a"}),
        )
        .unwrap();
    assert_eq!(foreign["cancelled"], false);
    let own = fixture
        .runtime
        .dispatch_v2(
            "cancel",
            json!({"handle":fixture.a,"targetRequestId":"active-a"}),
        )
        .unwrap();
    assert_eq!(own["cancelled"], true);
    drop(pause);
    assert!(work.join().unwrap().unwrap_err().contains("cancelled"));
    assert_eq!(fixture.head(), before);
    let result = fixture
        .runtime
        .dispatch_v2(
            "query_current",
            json!({"handle":fixture.b,"query":"untouchedBravo","queryBarrier":true}),
        )
        .unwrap();
    assert_eq!(result["query"]["results"][0]["path"], "b.rs");
    let never = fixture
        .runtime
        .dispatch_v2(
            "operation_status",
            json!({"handle":fixture.b,"operationId":"never-b"}),
        )
        .unwrap();
    assert!(never["operation"].is_null());
}

#[test]
fn running_deadline_rolls_back_and_control_fields_do_not_change_receipt_identity() {
    let fixture = Fixture::new();
    let before = fixture.head();
    let pause = Pause::new();
    let work = paused(
        fixture.runtime.clone(),
        json!({"handle":fixture.a,"force":true,"requestId":"short","operationId":"retry-operation","deadlineMs":deadline(100)}),
        &pause,
    );
    pause.wait();
    std::thread::park_timeout(Duration::from_millis(130));
    drop(pause);
    assert!(work.join().unwrap().unwrap_err().contains("deadline"));
    assert_eq!(fixture.head(), before);
    let first=fixture.runtime.dispatch_v2("reconcile",json!({"handle":fixture.a,"force":true,"requestId":"retry-1","operationId":"retry-operation","deadlineMs":deadline(5000)})).unwrap();
    let replay=fixture.runtime.dispatch_v2("reconcile",json!({"handle":fixture.a,"force":true,"requestId":"retry-2","operationId":"retry-operation","deadlineMs":deadline(10000),"ownerTicket":"ignored"})).unwrap();
    assert_eq!(first, replay);
    let late = fixture
        .runtime
        .dispatch_v2(
            "cancel",
            json!({"handle":fixture.a,"targetRequestId":"retry-1"}),
        )
        .unwrap();
    assert_eq!(late["cancelled"], false);
    assert_eq!(fixture.head().0, first["generation"].as_i64().unwrap());
    let pin = fixture
        .runtime
        .dispatch_v2("open_generation", json!({"handle":fixture.a}))
        .unwrap();
    let cancelled = fixture
        .runtime
        .dispatch_v2(
            "cancel",
            json!({"handle":fixture.a,"pinHandle":pin["pinHandle"]}),
        )
        .unwrap();
    assert_eq!(cancelled["releasedPin"], true);
}

#[test]
fn parser_workers_overlap_and_policy_queries_reserve_their_own_snapshot() {
    let fixture = Fixture::new();
    for file in 0..24 {
        let text = (0..500)
            .map(|i| format!("pub fn parserWork_{file}_{i}() {{ let value={i}; }}\n"))
            .collect::<String>();
        std::fs::write(fixture.root.join(format!("worker{file}.rs")), text).unwrap();
    }
    fixture
        .runtime
        .dispatch_v2("reconcile", json!({"handle":fixture.a,"force":true}))
        .unwrap();
    let status = fixture
        .runtime
        .dispatch_v2("get_status", json!({"handle":fixture.a}))
        .unwrap();
    let peak = status["metrics"]["parserPeakConcurrency"].as_u64().unwrap();
    let limit = status["metrics"]["parserWorkers"].as_u64().unwrap();
    assert!(peak >= 2, "actual parser bodies must overlap");
    assert!(peak <= limit && limit <= 8);
    let mut threads = Vec::new();
    for index in 0..16 {
        let runtime = fixture.runtime.clone();
        let handle = if index % 2 == 0 {
            fixture.a.clone()
        } else {
            fixture.b.clone()
        };
        threads.push(std::thread::spawn(move|| {
            let (query,exclude,expected)=if index%2==0 { ("originalAlpha","b.rs","a.rs") } else { ("untouchedBravo","a.rs","b.rs") };
            let response=runtime.dispatch_v2("query_current",json!({"handle":handle,"requestId":format!("policy-{index}"),"exclude":[exclude],"query":query,"queryBarrier":true})).unwrap();
            assert_eq!(response["barrier"]["generation"],response["query"]["generation"]);
            assert_eq!(response["query"]["results"][0]["path"],expected);
        }));
    }
    for thread in threads {
        thread.join().unwrap();
    }
}
