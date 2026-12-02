use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};

use super::*;

struct Harness {
    root: PathBuf,
    state: PathBuf,
    now: Arc<AtomicI64>,
    authority: Authority,
    session: Session,
}

fn scratch(label: &str) -> PathBuf {
    let mut bytes = [0u8; 6];
    File::open("/dev/urandom").unwrap().read_exact(&mut bytes).unwrap();
    let dir = std::env::temp_dir().join(format!("ob-auth-{label}-{}", hex_encode(&bytes)));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn clock(now: &Arc<AtomicI64>) -> Clock {
    let now = Arc::clone(now);
    Box::new(move || now.load(Ordering::SeqCst))
}

impl Harness {
    fn new(label: &str) -> Harness {
        let base = scratch(label);
        let root = base.join("repo");
        let state = base.join("state");
        fs::create_dir_all(&root).unwrap();
        let now = Arc::new(AtomicI64::new(1_000));
        let authority = Authority::open(&root, &state, clock(&now)).unwrap();
        let mut harness = Harness { root, state, now, authority, session: Session::default() };
        assert_eq!(harness.call(json!({"op": "hello", "protocol": 1}))["ok"], true);
        harness
    }

    fn reopen(&mut self) {
        let fresh = Authority::open(&self.root, &self.state, clock(&self.now));
        self.authority = fresh.unwrap();
        self.session = Session::default();
        assert_eq!(self.call(json!({"op": "hello", "protocol": 1}))["ok"], true);
    }

    fn call(&mut self, request: Value) -> Value {
        self.authority.handle(&mut self.session, &request)
    }

    fn ticket(&mut self, attempt: &str) -> String {
        let reply = self.call(json!({
            "op": "register", "sessionId": "s", "runId": "r", "turnId": "t",
            "taskId": "k", "actionId": "a", "attemptId": attempt
        }));
        assert_eq!(reply["ok"], true, "{reply}");
        reply["ticket"].as_str().unwrap().to_string()
    }

    fn activate(&mut self) -> i64 {
        assert_eq!(self.call(json!({"op": "quiesce"}))["ok"], true);
        let reply = self.call(json!({
            "op": "activate", "expectedEpoch": 1,
            "legacy": {"unresolvedTransactions": 0, "childState": 0}
        }));
        assert_eq!(reply["ok"], true, "{reply}");
        reply["epoch"].as_i64().unwrap()
    }

    fn lease(&mut self, ticket: &str, scope: &str, epoch: i64) -> Value {
        self.call(json!({"op": "lease-acquire", "epoch": epoch, "ticket": ticket, "scope": scope, "ttlMs": 10_000}))
    }

    fn commit(&mut self, epoch: i64, ticket: &str, scope: &str, generation: i64, content: &str, basis: Value) -> Value {
        self.call(json!({
            "op": "commit", "epoch": epoch, "ticket": ticket, "scope": scope,
            "generation": generation, "contentHex": hex_encode(content.as_bytes()), "basis": basis
        }))
    }
}

fn error(reply: &Value) -> &str {
    assert_eq!(reply["ok"], false, "expected a refusal: {reply}");
    reply["error"].as_str().unwrap()
}

#[test]
fn version_zero_and_unknown_protocols_are_refused_with_the_supported_range() {
    let mut harness = Harness::new("version");
    harness.session = Session::default();
    for bad in [json!({"op": "hello", "protocol": 0}), json!({"op": "hello"}), json!({"op": "hello", "protocol": 2})] {
        let reply = harness.call(bad);
        assert_eq!(error(&reply), "version-refused");
        assert_eq!(reply["detail"], json!({"min": 1, "max": 1}));
    }
    assert_eq!(error(&harness.call(json!({"op": "status"}))), "hello-required");
}

#[test]
fn fresh_namespace_starts_in_the_ts_backend_and_activates_with_an_epoch_bump() {
    let mut harness = Harness::new("activate");
    let status = harness.call(json!({"op": "status"}));
    assert_eq!((status["backend"].as_str(), status["epoch"].as_i64()), (Some("ts"), Some(1)));
    assert_eq!(harness.activate(), 2);
    let status = harness.call(json!({"op": "status"}));
    assert_eq!((status["backend"].as_str(), status["phase"].as_str()), (Some("native"), Some("native-active")));
}

#[test]
fn activation_needs_quiescence_the_right_epoch_and_a_legacy_manifest() {
    let mut harness = Harness::new("activate-gates");
    let legacy = json!({"unresolvedTransactions": 0, "childState": 0});
    let reply = harness.call(json!({"op": "activate", "expectedEpoch": 1, "legacy": legacy}));
    assert_eq!(error(&reply), "not-quiescing");
    harness.call(json!({"op": "quiesce"}));
    assert_eq!(error(&harness.call(json!({"op": "activate", "expectedEpoch": 7, "legacy": legacy}))), "stale-epoch");
    assert_eq!(error(&harness.call(json!({"op": "activate", "expectedEpoch": 1}))), "legacy-manifest-required");
}

#[test]
fn populated_legacy_state_is_refused_not_imported() {
    let mut harness = Harness::new("populated");
    harness.call(json!({"op": "quiesce"}));
    for legacy in [
        json!({"unresolvedTransactions": 1, "childState": 0}),
        json!({"unresolvedTransactions": 0, "childState": 3}),
    ] {
        let reply = harness.call(json!({"op": "activate", "expectedEpoch": 1, "legacy": legacy}));
        assert_eq!(error(&reply), "populated-namespace");
    }
    assert_eq!(harness.call(json!({"op": "status"}))["backend"], "ts");
}

#[test]
fn live_and_expired_holders_both_block_cutover_until_released() {
    let mut harness = Harness::new("holders");
    harness.call(json!({"op": "enroll", "holder": "ts-1", "label": "old cli", "ttlMs": 100}));
    harness.call(json!({"op": "quiesce"}));
    let legacy = json!({"unresolvedTransactions": 0, "childState": 0});
    let live = harness.call(json!({"op": "activate", "expectedEpoch": 1, "legacy": legacy}));
    assert_eq!(error(&live), "holders-block-cutover");
    harness.now.fetch_add(10_000, Ordering::SeqCst);
    let expired = harness.call(json!({"op": "activate", "expectedEpoch": 1, "legacy": legacy}));
    assert_eq!(error(&expired), "holders-block-cutover");
    assert_eq!(expired["detail"]["holders"][0]["expired"], true);
    harness.call(json!({"op": "unenroll", "holder": "ts-1"}));
    assert_eq!(harness.call(json!({"op": "activate", "expectedEpoch": 1, "legacy": legacy}))["ok"], true);
}

#[test]
fn new_ts_writers_are_refused_while_quiescing_and_after_activation() {
    let mut harness = Harness::new("enroll");
    harness.call(json!({"op": "quiesce"}));
    let enroll = json!({"op": "enroll", "holder": "late", "label": "x", "ttlMs": 1000});
    assert_eq!(error(&harness.call(enroll.clone())), "quiescing");
    harness.call(json!({"op": "abandon-quiesce"}));
    assert_eq!(harness.call(enroll.clone())["ok"], true);
    harness.call(json!({"op": "unenroll", "holder": "late"}));
    harness.activate();
    assert_eq!(error(&harness.call(enroll)), "not-ts-active");
}

#[test]
fn there_is_no_in_place_rollback_after_activation() {
    let mut harness = Harness::new("rollback");
    harness.activate();
    assert_eq!(error(&harness.call(json!({"op": "abandon-quiesce"}))), "post-activation-no-rollback");
    assert_eq!(error(&harness.call(json!({"op": "quiesce"}))), "not-ts-active");
    assert_eq!(harness.call(json!({"op": "status"}))["epoch"], 2);
}

#[test]
fn mutations_are_refused_until_the_native_backend_is_active() {
    let mut harness = Harness::new("pre-native");
    let ticket = harness.ticket("a1");
    let reply = harness.lease(&ticket, "a.txt", 1);
    assert_eq!(error(&reply), "not-native-active");
}

#[test]
fn tickets_are_deterministic_and_attempt_ids_cannot_be_reminted() {
    let mut harness = Harness::new("tickets");
    let first = harness.call(json!({"op": "register", "sessionId": "s", "runId": "r", "turnId": "t", "taskId": "k", "actionId": "a", "attemptId": "x"}));
    let again = harness.call(json!({"op": "register", "sessionId": "s", "runId": "r", "turnId": "t", "taskId": "k", "actionId": "a", "attemptId": "x"}));
    assert_eq!((first["adopted"].as_bool(), again["adopted"].as_bool()), (Some(false), Some(true)));
    assert_eq!(first["ticket"], again["ticket"]);
    let remint = harness.call(json!({"op": "register", "sessionId": "s2", "runId": "r", "turnId": "t", "taskId": "k", "actionId": "a", "attemptId": "x"}));
    assert_eq!(error(&remint), "identity-remint");
    // Field boundaries are length-prefixed: moving a character between two
    // fields is a different tuple, not the same ticket.
    let moved = harness.call(json!({"op": "register", "sessionId": "sr", "runId": "", "turnId": "t", "taskId": "k", "actionId": "a", "attemptId": "z"}));
    assert_eq!(error(&moved), "bad-request");
    let one = harness.call(json!({"op": "register", "sessionId": "ab", "runId": "c", "turnId": "t", "taskId": "k", "actionId": "a", "attemptId": "p"}));
    let two = harness.call(json!({"op": "register", "sessionId": "a", "runId": "bc", "turnId": "t", "taskId": "k", "actionId": "a", "attemptId": "q"}));
    assert_ne!(one["ticket"], two["ticket"]);
}

#[test]
fn a_fenced_commit_writes_atomically_and_journals_intent_then_outcome() {
    let mut harness = Harness::new("commit");
    let epoch = harness.activate();
    let ticket = harness.ticket("w1");
    let lease = harness.lease(&ticket, "src/a.txt", epoch);
    assert_eq!(lease["generation"], 1, "{lease}");
    let reply = harness.commit(epoch, &ticket, "src/a.txt", 1, "hello", Value::Null);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(fs::read_to_string(harness.root.join("src/a.txt")).unwrap(), "hello");
    let basis = reply["afterHash"].clone();
    let next = harness.commit(epoch, &ticket, "src/a.txt", 1, "world", basis);
    assert_eq!(next["ok"], true, "{next}");
    let journal = harness.call(json!({"op": "journal"}));
    let kinds: Vec<&str> = journal["entries"].as_array().unwrap().iter().map(|e| e["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["quiesce", "activate", "lease-acquire", "intent", "committed", "intent", "committed"]);
}

#[test]
fn a_stale_epoch_or_unknown_ticket_cannot_commit() {
    let mut harness = Harness::new("fence");
    let epoch = harness.activate();
    let ticket = harness.ticket("w1");
    harness.lease(&ticket, "a.txt", epoch);
    assert_eq!(error(&harness.commit(epoch - 1, &ticket, "a.txt", 1, "x", Value::Null)), "stale-epoch");
    assert_eq!(error(&harness.commit(epoch, "tkt_nope", "a.txt", 1, "x", Value::Null)), "unknown-ticket");
    assert!(!harness.root.join("a.txt").exists());
}

#[test]
fn leases_are_exclusive_fenced_and_take_over_with_a_new_generation() {
    let mut harness = Harness::new("lease");
    let epoch = harness.activate();
    let first = harness.ticket("w1");
    let second = harness.ticket("w2");
    assert_eq!(harness.lease(&first, "a.txt", epoch)["generation"], 1);
    assert_eq!(error(&harness.lease(&second, "a.txt", epoch)), "lease-held");
    // The holder re-acquiring keeps its generation.
    assert_eq!(harness.lease(&first, "a.txt", epoch)["generation"], 1);
    harness.now.fetch_add(20_000, Ordering::SeqCst);
    assert_eq!(error(&harness.commit(epoch, &first, "a.txt", 1, "late", Value::Null)), "lease-expired");
    let taken = harness.lease(&second, "a.txt", epoch);
    assert_eq!(taken["generation"], 2);
    // The old holder is fenced even though it still has a valid ticket.
    assert_eq!(error(&harness.commit(epoch, &first, "a.txt", 1, "zombie", Value::Null)), "stale-generation");
    assert_eq!(error(&harness.commit(epoch, &first, "a.txt", 2, "thief", Value::Null)), "not-lease-holder");
    assert_eq!(harness.commit(epoch, &second, "a.txt", 2, "ok", Value::Null)["ok"], true);
    assert_eq!(fs::read_to_string(harness.root.join("a.txt")).unwrap(), "ok");
}

#[test]
fn released_leases_cannot_commit_and_renewal_extends_a_live_lease() {
    let mut harness = Harness::new("release");
    let epoch = harness.activate();
    let ticket = harness.ticket("w1");
    harness.lease(&ticket, "a.txt", epoch);
    harness.now.fetch_add(9_000, Ordering::SeqCst);
    let renewed = harness.call(json!({"op": "lease-renew", "epoch": epoch, "ticket": ticket, "scope": "a.txt", "generation": 1, "ttlMs": 10_000}));
    assert_eq!(renewed["ok"], true, "{renewed}");
    harness.now.fetch_add(9_000, Ordering::SeqCst);
    assert_eq!(harness.commit(epoch, &ticket, "a.txt", 1, "still mine", Value::Null)["ok"], true);
    harness.call(json!({"op": "lease-release", "epoch": epoch, "ticket": ticket, "scope": "a.txt", "generation": 1}));
    assert_eq!(error(&harness.commit(epoch, &ticket, "a.txt", 1, "after", json!(sha256_label(b"still mine")))), "lease-released");
}

#[test]
fn an_unaware_external_writer_is_seen_as_a_basis_conflict_and_nothing_is_overwritten() {
    let mut harness = Harness::new("external");
    let epoch = harness.activate();
    let ticket = harness.ticket("w1");
    harness.lease(&ticket, "a.txt", epoch);
    let first = harness.commit(epoch, &ticket, "a.txt", 1, "ours", Value::Null);
    let basis = first["afterHash"].clone();
    // A writer that knows nothing about the daemon edits the file directly.
    fs::write(harness.root.join("a.txt"), "foreign").unwrap();
    let reply = harness.commit(epoch, &ticket, "a.txt", 1, "ours again", basis);
    assert_eq!(error(&reply), "basis-conflict");
    assert_eq!(reply["detail"]["observed"], json!(sha256_label(b"foreign")));
    assert_eq!(fs::read_to_string(harness.root.join("a.txt")).unwrap(), "foreign");
    let journal = harness.call(json!({"op": "journal"}));
    let last = journal["entries"].as_array().unwrap().last().unwrap().clone();
    assert_eq!(last["kind"], "conflict");
    assert_eq!(last["observed"], json!(sha256_label(b"foreign")));
}

#[test]
fn creating_a_file_requires_an_absent_basis() {
    let mut harness = Harness::new("create");
    let epoch = harness.activate();
    let ticket = harness.ticket("w1");
    harness.lease(&ticket, "a.txt", epoch);
    fs::write(harness.root.join("a.txt"), "already here").unwrap();
    assert_eq!(error(&harness.commit(epoch, &ticket, "a.txt", 1, "new", Value::Null)), "basis-conflict");
    assert_eq!(fs::read_to_string(harness.root.join("a.txt")).unwrap(), "already here");
}

#[test]
fn scopes_cannot_leave_the_repository_root() {
    let mut harness = Harness::new("scope");
    let epoch = harness.activate();
    let ticket = harness.ticket("w1");
    for scope in ["../outside.txt", "/etc/passwd", "a/../../b", "", "a\0b"] {
        let reply = harness.lease(&ticket, scope, epoch);
        assert!(reply["ok"] == false, "{scope}: {reply}");
    }
    let outside = harness.root.parent().unwrap().join("outside");
    fs::create_dir_all(&outside).unwrap();
    std::os::unix::fs::symlink(&outside, harness.root.join("link")).unwrap();
    assert_eq!(error(&harness.lease(&ticket, "link/x.txt", epoch)), "scope-escapes-root");
    assert!(!outside.join("x.txt").exists());
}

#[test]
fn oversized_and_malformed_content_is_refused_before_any_intent() {
    let mut harness = Harness::new("content");
    let epoch = harness.activate();
    let ticket = harness.ticket("w1");
    harness.lease(&ticket, "a.txt", epoch);
    let big = "0".repeat((MAX_CONTENT_BYTES + 1) * 2);
    let reply = harness.call(json!({"op": "commit", "epoch": epoch, "ticket": ticket, "scope": "a.txt", "generation": 1, "contentHex": big, "basis": null}));
    assert_eq!(error(&reply), "content-too-large");
    let odd = harness.call(json!({"op": "commit", "epoch": epoch, "ticket": ticket, "scope": "a.txt", "generation": 1, "contentHex": "abc", "basis": null}));
    assert_eq!(error(&odd), "bad-request");
    let journal = harness.call(json!({"op": "journal"}));
    assert!(journal["entries"].as_array().unwrap().iter().all(|e| e["kind"] != "intent"));
}

#[test]
fn an_empty_file_is_a_legal_commit() {
    let mut harness = Harness::new("empty");
    let epoch = harness.activate();
    let ticket = harness.ticket("w1");
    harness.lease(&ticket, "empty.txt", epoch);
    let reply = harness.call(json!({"op": "commit", "epoch": epoch, "ticket": ticket, "scope": "empty.txt", "generation": 1, "contentHex": "", "basis": null}));
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(fs::read(harness.root.join("empty.txt")).unwrap().len(), 0);
}

#[test]
fn only_one_authority_may_hold_a_repository_at_a_time() {
    let harness = Harness::new("gate");
    let second = Authority::open(&harness.root, &harness.state, system_clock());
    assert_eq!(second.err().unwrap().code, "authority-already-held");
}

#[test]
fn a_store_is_bound_to_the_root_it_was_created_for() {
    let harness = Harness::new("bound");
    let other = scratch("bound-other");
    let state = harness.state.clone();
    drop(harness.authority);
    let reopened = Authority::open(&other, &state, system_clock());
    assert_eq!(reopened.err().unwrap().code, "root-mismatch");
}

#[test]
fn state_survives_a_restart_and_the_epoch_never_goes_back() {
    let mut harness = Harness::new("restart");
    let epoch = harness.activate();
    let ticket = harness.ticket("w1");
    harness.lease(&ticket, "a.txt", epoch);
    harness.commit(epoch, &ticket, "a.txt", 1, "kept", Value::Null);
    let before = harness.call(json!({"op": "status"}))["repositoryId"].clone();
    drop(std::mem::replace(&mut harness.authority, {
        // Release the gate by replacing the authority with a throwaway one.
        let other = scratch("restart-throwaway");
        Authority::open(&other, &other.join("state"), system_clock()).unwrap()
    }));
    harness.reopen();
    let status = harness.call(json!({"op": "status"}));
    assert_eq!((status["epoch"].as_i64(), status["backend"].as_str()), (Some(2), Some("native")));
    assert_eq!(status["repositoryId"], before);
    assert_eq!(error(&harness.call(json!({"op": "abandon-quiesce"}))), "post-activation-no-rollback");
    // The old ticket and lease are still the same facts after the restart.
    assert_eq!(harness.ticket("w1"), ticket);
}

fn plant_intent(harness: &mut Harness, scope: &str, basis: Option<&str>, content: &[u8]) -> i64 {
    harness
        .authority
        .journal(2, None, "intent", Some(scope), basis, Some(&sha256_label(content)), None, None, None)
        .unwrap()
}

#[test]
fn recovery_resolves_an_intent_by_what_is_actually_on_disk() {
    let mut harness = Harness::new("recover");
    harness.activate();
    // Died after the rename but before the outcome row.
    fs::write(harness.root.join("done.txt"), "new").unwrap();
    plant_intent(&mut harness, "done.txt", Some(&sha256_label(b"old")), b"new");
    // Died before the rename.
    fs::write(harness.root.join("never.txt"), "old").unwrap();
    plant_intent(&mut harness, "never.txt", Some(&sha256_label(b"old")), b"new");
    // Somebody else changed it in the meantime.
    fs::write(harness.root.join("odd.txt"), "foreign").unwrap();
    plant_intent(&mut harness, "odd.txt", Some(&sha256_label(b"old")), b"new");
    let resolved = harness.authority.recover().unwrap();
    let outcomes: Vec<&str> = resolved.iter().map(|r| r["outcome"].as_str().unwrap()).collect();
    assert_eq!(outcomes, ["recovered-committed", "recovered-abandoned", "uncertain"]);
    assert_eq!(fs::read_to_string(harness.root.join("odd.txt")).unwrap(), "foreign");
    assert_eq!(harness.authority.recover().unwrap().len(), 0, "recovery is idempotent");
}

#[test]
fn a_restart_runs_recovery_before_serving() {
    let mut harness = Harness::new("recover-open");
    harness.activate();
    fs::write(harness.root.join("a.txt"), "new").unwrap();
    plant_intent(&mut harness, "a.txt", None, b"new");
    let throwaway = scratch("recover-open-throwaway");
    drop(std::mem::replace(&mut harness.authority, Authority::open(&throwaway, &throwaway.join("s"), system_clock()).unwrap()));
    harness.reopen();
    let status = harness.call(json!({"op": "status"}));
    assert_eq!(status["unresolvedIntents"], 0);
    let journal = harness.call(json!({"op": "journal"}));
    assert!(journal["entries"].as_array().unwrap().iter().any(|e| e["kind"] == "recovered-committed"));
}

#[test]
fn malformed_requests_get_typed_refusals() {
    let mut harness = Harness::new("malformed");
    assert_eq!(error(&harness.call(json!({"nope": 1}))), "bad-request");
    assert_eq!(error(&harness.call(json!({"op": "teleport"}))), "unknown-op");
    assert_eq!(error(&harness.call(json!({"op": "activate"}))), "not-quiescing");
}
