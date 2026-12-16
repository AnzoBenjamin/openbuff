use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};

use super::*;

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[path = "publication_check_tests.rs"]
mod publication_check_tests;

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
    fs::canonicalize(dir).unwrap()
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
        let mut last_err = None;
        let mut opened = None;
        for _ in 0..25 {
            match Authority::open(&self.root, &self.state, clock(&self.now)) {
                Ok(a) => {
                    opened = Some(a);
                    break;
                }
                Err(e) if e.code == "authority-already-held" => {
                    last_err = Some(e);
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                Err(e) => panic!("reopen failed: {e:?}"),
            }
        }
        self.authority = opened.unwrap_or_else(|| panic!("reopen failed: {last_err:?}"));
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
fn a_second_state_directory_cannot_open_the_same_physical_repository() {
    let mut harness = Harness::new("root-gate");
    harness.activate();
    let other_state = harness.state.with_file_name("other-state");
    let error = Authority::open(&harness.root, &other_state, system_clock())
        .err()
        .expect("alternate state directory must not open a second authority");
    assert_eq!(error.code, "authority-already-held");
    assert!(!other_state.exists());
    assert_eq!(harness.call(json!({"op": "status"}))["epoch"], 2);
}

#[test]
fn an_active_repository_cannot_restart_with_a_different_database() {
    let mut harness = Harness::new("durable-store-gate");
    harness.activate();
    let root = harness.root.clone();
    let state = harness.state.clone();
    drop(harness.authority);
    let alternate = state.with_file_name("alternate");
    let error = Authority::open(&root, &alternate, system_clock()).err().unwrap();
    assert_eq!(error.code, "store-binding-mismatch");
    assert!(!alternate.exists());
    assert_eq!(Authority::open(&root, &state, system_clock()).unwrap().record().unwrap().epoch, 2);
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
fn a_quiescing_backend_renews_only_live_enrollments_in_the_current_epoch() {
    let mut harness = Harness::new("renew-enrollment");
    harness.call(json!({"op": "enroll", "holder": "worker", "label": "supervised", "ttlMs": 100}));
    harness.call(json!({"op": "quiesce"}));
    harness.now.fetch_add(50, Ordering::SeqCst);
    let renew = |epoch, holder| json!({"op": "renew-enrollment", "epoch": epoch, "holder": holder, "ttlMs": 200});
    assert_eq!(error(&harness.call(renew(2, "worker"))), "stale-epoch");
    assert_eq!(error(&harness.call(renew(1, "other"))), "enrollment-not-live");
    assert_eq!(harness.call(renew(1, "worker"))["expiresMs"], 1_250);
    harness.now.fetch_add(200, Ordering::SeqCst);
    assert_eq!(error(&harness.call(renew(1, "worker"))), "enrollment-not-live");
    assert_eq!(harness.call(json!({"op": "status"}))["enrollments"][0]["expired"], true);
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
    for scope in ["../outside.txt", "/etc/passwd", "a/../../b", "", "a\0b", "a//b", "a/./b", "a/b/"] {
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
fn recovery_preserves_outside_bytes_and_does_not_treat_an_unobservable_scope_as_missing() {
    let mut harness = Harness::new("recovery-symlink-parent");
    let epoch = harness.activate();
    let ticket = harness.ticket("w1");
    let scope = "folder/file.txt";
    let parent = harness.root.join("folder");
    fs::create_dir(&parent).unwrap();
    harness.lease(&ticket, scope, epoch);
    harness.authority.begin_commit(&json!({
        "op": "commit", "epoch": epoch, "ticket": ticket, "scope": scope,
        "generation": 1, "contentHex": hex_encode(b"new"), "basis": null
    })).unwrap();
    let original = harness.root.join("original-folder");
    fs::rename(&parent, &original).unwrap();
    let outside = harness.root.parent().unwrap().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("file.txt"), "foreign").unwrap();
    std::os::unix::fs::symlink(&outside, &parent).unwrap();
    let recovery = harness.authority.recover().unwrap();
    assert_eq!(recovery[0]["outcome"], "uncertain");
    assert!(!original.join("file.txt").exists());
    assert_eq!(fs::read_to_string(outside.join("file.txt")).unwrap(), "foreign");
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

#[test]
fn landing_checks_the_reviewed_tree_and_base_and_preserves_the_checkout() {
    use std::process::Command;

    let mut h = Harness::new("landing");
    let git = |args: &[&str]| -> String {
        let result = Command::new("/usr/bin/git")
            .current_dir(&h.root)
            .env_clear()
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .args(["-c", "user.name=Fixture", "-c", "user.email=fixture@local"])
            .args(args)
            .output()
            .unwrap();
        assert!(result.status.success(), "{args:?}: {}", String::from_utf8_lossy(&result.stderr));
        String::from_utf8(result.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-b", "main"]);
    let file = h.root.join("file.txt");
    fs::write(&file, b"base").unwrap();
    git(&["add", "file.txt"]);
    git(&["commit", "-m", "base"]);
    let base = git(&["rev-parse", "HEAD"]);
    let base_tree = git(&["write-tree"]);
    fs::write(&file, b"reviewed").unwrap();
    git(&["add", "file.txt"]);
    let tree = git(&["write-tree"]);
    git(&["read-tree", &base]);
    fs::write(&file, b"local edits").unwrap();
    let root = h.root.clone();
    let git = move |args: &[&str]| -> String {
        let result = Command::new("/usr/bin/git").current_dir(&root).args(args).output().unwrap();
        assert!(result.status.success(), "{args:?}: {}", String::from_utf8_lossy(&result.stderr));
        String::from_utf8(result.stdout).unwrap().trim().to_owned()
    };
    let epoch = h.activate();
    let ticket = h.ticket("land");
    let id = "a".repeat(64);
    let scope = format!(".openbuff/landings/{id}");
    let generation = h.lease(&ticket, &scope, epoch)["generation"].as_i64().unwrap();
    let mut validations = Vec::new();
    for index in 0..2 {
        let lane = format!("00000000-0000-0000-0000-{:012}", index);
        let checkout = h.state.join(format!("lane-{index}"));
        git(&["worktree", "add", "--detach", checkout.to_str().unwrap(), &base]);
        let scope = format!(".openbuff/lane-validations/{lane}");
        let lane_generation = h.lease(&ticket, &scope, epoch)["generation"].as_i64().unwrap();
        let receipt = "c".repeat(64);
        let validation = h.call(json!({
            "op":"record-lane-validation","epoch":epoch,"ticket":ticket,"generation":lane_generation,
            "laneId":lane,"receiptId":receipt,"baseCommit":base,"contractDigest":"d".repeat(64),
            "checkout":checkout,"checkoutIdentity":root_identity(&checkout).unwrap(),
            "outcome":{"passed":true,"cleanupConfirmed":true,"exitCode":0,"stdoutDigest":"e".repeat(64),"stderrDigest":"f".repeat(64)}
        }));
        assert_eq!(validation["ok"], true, "{validation}");
        validations.push(json!({"laneId":lane,"receiptId":receipt,"validationId":validation["validationId"]}));
    }
    let mut request = json!({
        "op":"land", "epoch": epoch, "ticket": ticket, "landingId": id,
        "generation": generation, "baseRef": "refs/heads/main", "baseCommit": base,
        "validations": validations, "tree": base_tree, "changes": [{"path":"file.txt","mode":"100644","contentHex":hex_encode(b"reviewed")}]
    });
    let mismatch = h.call(request.clone());
    assert_eq!(error(&mismatch), "landing-tree-mismatch", "{mismatch}");
    request["tree"] = json!(tree);
    git(&["update-ref", "refs/heads/moved", &base]);
    request["baseRef"] = json!("refs/heads/missing");
    assert_eq!(error(&h.call(request.clone())), "landing-conflict");
    request["baseRef"] = json!("refs/heads/main");
    let published = h.call(request.clone());
    assert_eq!(published["ok"], true, "{published}");
    let target = published["ref"].as_str().unwrap();
    assert_eq!(git(&["show", &format!("{target}:file.txt")]), "reviewed");
    assert_eq!(git(&["rev-parse", "HEAD"]), base);
    assert_eq!(git(&["write-tree"]), base_tree);
    assert_eq!(fs::read(&file).unwrap(), b"local edits");
    h.authority.conn.execute("DELETE FROM journal WHERE kind = 'landing-committed'", []).unwrap();
    let Harness { root, state, now, authority, .. } = h;
    drop(authority);
    let mut authority = Authority::open(&root, &state, clock(&now)).unwrap();
    let mut session = Session::default();
    assert_eq!(authority.handle(&mut session, &json!({"op":"hello","protocol":1}))["ok"], true);
    let recovered = authority.handle(&mut session, &json!({"op":"journal"}));
    let entries = recovered["entries"].as_array().unwrap();
    assert!(entries.iter().any(|row| row["kind"] == "landing-recovered-committed" && row["scope"] == target));
    let retried = authority.handle(&mut session, &request);
    assert_eq!(retried["alreadyPublished"], true, "{retried}");
    assert_eq!(retried["commit"], published["commit"]);
}

#[test]
fn child_custody_preserves_cancellation_and_fences_a_transferred_owner() {
    let mut h = Harness::new("children");
    let first = "a".repeat(64);
    let next = "b".repeat(64);
    let monitor = "c".repeat(64);
    let created = h.call(json!({
        "op":"child-register","epoch":1,"childId":"supervised:original","kind":"supervised",
        "owner":"lead","ownerSecret":first,"monitorSecret":monitor,"runId":"child-run","parentId":"parent-run","ttlMs":1000,
    }));
    assert_eq!(created["generation"],1,"{created}");
    h.now.store(3_000, Ordering::SeqCst);
    h.call(json!({"op":"quiesce"}));
    assert_eq!(error(&h.call(json!({"op":"activate","expectedEpoch":1,
        "legacy":{"unresolvedTransactions":0,"childState":1}}))),"children-block-cutover");
    let cancelled = h.call(json!({"op":"child-cancel","epoch":1,"childId":"supervised:original","ownerSecret":first,"generation":1}));
    assert_eq!(cancelled["requested"],true);
    let adopted = h.call(json!({
        "op":"child-adopt","epoch":1,"childId":"supervised:original","ownerSecret":first,
        "generation":1,"owner":"reconnected","newOwnerSecret":next,"ttlMs":5000,
    }));
    assert_eq!(adopted["cancelRequested"],true);
    assert_eq!(adopted["generation"],2);
    let observed = h.call(json!({"op":"child-monitor","epoch":1,"childId":"supervised:original","monitorSecret":monitor,"ttlMs":1000}));
    assert_eq!(observed["cancelRequested"],true,"{observed}");
    assert_eq!(error(&h.call(json!({"op":"child-renew","epoch":1,"childId":"supervised:original",
        "ownerSecret":first,"generation":1,"ttlMs":5000}))),"child-owner-fenced");
    assert_eq!(h.call(json!({"op":"child-settle","epoch":1,"childId":"supervised:original",
        "monitorSecret":monitor,"cleanupConfirmed":true,"outcome":{"status":"cancelled"}}))["phase"],"settled");
    assert_eq!(h.call(json!({"op":"activate","expectedEpoch":1,
        "legacy":{"unresolvedTransactions":0,"childState":1}}))["epoch"],2);
    assert_eq!(error(&h.call(json!({"op":"child-cancel","epoch":1,"childId":"supervised:original",
        "ownerSecret":next,"generation":2}))),"stale-epoch");
    let children = h.call(json!({"op":"child-inventory"}));
    assert_eq!(children["unresolved"],0);
    assert_eq!(children["children"][0]["runId"],"child-run");
    assert_eq!(children["children"][0]["originalEpoch"],1);
    assert_eq!(children["children"][0]["outcome"]["status"],"cancelled");
}

#[test]
fn index_publication_is_repository_scoped_and_checks_versions_before_any_write() {
    let mut h = Harness::new("index");
    let epoch = h.activate();
    let ticket = h.ticket("index");
    let status = h.call(json!({"op":"status"}));
    let scope = json!({"repositoryId": status["repositoryId"], "worktreeId": status["namespace"]});
    let result = h.call(json!({"op":"index-batch","epoch":epoch,"ticket":ticket,"puts":[
        {"scope":scope,"table":"state","key":"head","value":{"generation":1}}
    ]}));
    assert_eq!(result["committed"],true,"{result}");
    let version = &result["versions"][0]["version"];
    let refused = h.call(json!({"op":"index-batch","epoch":epoch,"ticket":ticket,
        "checks":[{"scope":scope,"table":"state","key":"head","expectedVersion":null}],
        "puts":[{"scope":scope,"table":"state","key":"unreachable","value":true}]
    }));
    assert_eq!(refused["committed"],false);
    let after = h.call(json!({"op":"index-query","epoch":epoch,"scope":scope,"table":"state"}));
    assert_eq!(after["records"],json!([{"key":"head","version":version,"value":{"generation":1}}]));
    assert_eq!(error(&h.call(json!({"op":"index-query","epoch":epoch,"table":"state",
        "scope":{"repositoryId":"foreign","worktreeId":status["namespace"]}}))),"invalid-index-scope");
}

#[cfg(not(target_os = "linux"))]
#[test]
fn populated_legacy_transactions_are_refused_without_linux_fencing() {
    let mut h = Harness::new("legacy-recovery-unsupported");
    let state = h.call(json!({"op":"quiesce"}));
    let staged = h.call(json!({
        "op":"stage-legacy-transactions","epoch":1,
        "migrationId":state["migrationId"],"sourceDigest":sha256_label(b"legacy log"),
        "transactions":[{
            "transactionId":"previous-tx","operationId":"previous-op",
            "startedAt":"2026-12-01T00:00:00Z","mayAlreadyBeCommitted":false,"entries":[]
        }]
    }));
    assert_eq!(error(&staged), "unsupported-platform");
}

#[cfg(target_os = "linux")]
#[test]
fn migrated_legacy_intents_preserve_foreign_bytes_and_retry_a_replaced_parent() {
    use std::os::unix::fs::symlink;

    let mut h = Harness::new("legacy-recovery");
    let cwd = h.root.clone();
    let unstable = cwd.join("unstable");
    fs::create_dir(&unstable).unwrap();
    fs::write(unstable.join("owned.txt"), b"after").unwrap();
    fs::write(cwd.join("foreign.txt"), b"foreign").unwrap();
    let parent = fs::metadata(&unstable).unwrap();
    let live = fs::metadata(unstable.join("owned.txt")).unwrap();
    let root = fs::metadata(&cwd).unwrap();
    let ctime = i128::from(live.ctime()) * 1_000_000_000 + i128::from(live.ctime_nsec());
    let intent = json!({
        "transactionId":"previous-tx","operationId":"previous-op","startedAt":"2026-12-01T00:00:00Z","mayAlreadyBeCommitted":false,
        "entries":[
            {"path":"unstable/owned.txt","beforeHash":sha256_label(b"before\r\n"),
             "beforeBytes":"before\r\n","beforeMode":493,"afterKnown":true,"afterHash":sha256_label(b"after"),
             "afterMode":live.mode()&0o777,"parent":{"canonicalPath":unstable,"dev":parent.dev().to_string(),"ino":parent.ino().to_string()},
             "actionId":"action-original","proof":{"receiptId":"receipt-original","actionId":"action-original",
             "dev":live.dev().to_string(),"ino":live.ino().to_string(),"ctimeNs":ctime.to_string(),"mode":live.mode()&0o777}},
            {"path":"foreign.txt","beforeHash":sha256_label(b"base"),"beforeBytes":"base",
             "afterKnown":false,"parent":{"canonicalPath":cwd,"dev":root.dev().to_string(),"ino":root.ino().to_string()}},
        ]
    });
    let state = h.call(json!({"op":"quiesce"}));
    let staged = h.call(json!({"op":"stage-legacy-transactions","epoch":1,
        "migrationId":state["migrationId"],"sourceDigest":sha256_label(b"original legacy log"),"transactions":[intent]}));
    assert_eq!(staged["ok"],true,"{staged}");
    let original = cwd.join("retained-parent");
    let outside = h.state.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("owned.txt"),b"outside").unwrap();
    fs::rename(&unstable,&original).unwrap();
    symlink(&outside,&unstable).unwrap();
    let active = h.call(json!({"op":"activate","expectedEpoch":1,
        "legacy":{"unresolvedTransactions":1,"childState":0,"manifestDigest":staged["manifestDigest"]}}));
    assert_eq!(active["epoch"],2,"{active}");
    let status = h.call(json!({"op":"legacy-status"}));
    assert_eq!(status["transactions"][0]["terminal"],false);
    assert_eq!(fs::read(outside.join("owned.txt")).unwrap(),b"outside");
    assert_eq!(fs::read(cwd.join("foreign.txt")).unwrap(),b"foreign");
    fs::remove_file(&unstable).unwrap();
    fs::rename(&original,&unstable).unwrap();
    let pending = h.call(json!({"op":"recover-transactions","epoch":2}));
    assert_eq!(pending["legacy"][0]["restored"],json!(["unstable/owned.txt"]));
    assert_eq!(pending["legacy"][0]["unresolved"][0]["reason"],"legacy-missing-after-state");
    assert_eq!(fs::read(unstable.join("owned.txt")).unwrap(),b"before\r\n");
    assert_eq!(fs::metadata(unstable.join("owned.txt")).unwrap().mode()&0o777,0o755);
    assert_eq!(fs::read(cwd.join("foreign.txt")).unwrap(),b"foreign");
}

#[test]
fn intelligence_v2_is_fenced_by_phase_epoch_scope_and_ticket() {
    let mut h = Harness::new("intel-v2");
    fs::create_dir_all(h.root.join("src")).unwrap();
    fs::write(
        h.root.join("src/authority_owned.rs"),
        "pub fn nativeAuthoritySymbol() -> i32 { 7 }\n",
    )
    .unwrap();

    // Refused during ts-quiescing on mutating reconcile
    h.call(json!({"op": "quiesce"}));
    let status = h.call(json!({"op": "status"}));
    let repo_id = status["repositoryId"].as_str().unwrap().to_string();
    let ns = status["namespace"].as_str().unwrap().to_string();
    let refused_quiesce = h.call(json!({
        "op": "intelligence-v2",
        "method": "reconcile",
        "epoch": 1,
        "scope": { "repositoryId": repo_id, "worktreeId": ns },
        "params": {}
    }));
    assert_eq!(error(&refused_quiesce), "admission-refused");

    // Activate native epoch (epoch = 2) and register ticket
    let active = h.call(json!({
        "op": "activate",
        "expectedEpoch": 1,
        "legacy": { "unresolvedTransactions": 0, "childState": 0 }
    }));
    let epoch = active["epoch"].as_i64().unwrap();
    let ticket = h.ticket("intel-attempt-1");

    // Reconcile requires valid ticket and epoch
    let rec = h.call(json!({
        "op": "intelligence-v2",
        "method": "reconcile",
        "epoch": epoch,
        "ticket": ticket,
        "scope": { "repositoryId": repo_id, "worktreeId": ns },
        "params": {}
    }));
    assert_eq!(rec["ok"], true, "{rec}");
    assert_eq!(rec["generation"], 1);
    assert_eq!(rec["owner"], "openbuff-native");

    // Read query succeeds in native-active epoch and finds nativeAuthoritySymbol
    let q = h.call(json!({
        "op": "intelligence-v2",
        "method": "query",
        "epoch": epoch,
        "scope": { "repositoryId": repo_id, "worktreeId": ns },
        "params": { "mode": "search", "query": "nativeAuthoritySymbol" }
    }));
    assert_eq!(q["ok"], true, "{q}");
    assert_eq!(q["results"][0]["path"], "src/authority_owned.rs");

    // Full-handle release without pinHandle is refused on the shared authority handle
    let bad_release = h.call(json!({
        "op": "intelligence-v2",
        "method": "release",
        "epoch": epoch,
        "scope": { "repositoryId": repo_id, "worktreeId": ns },
        "params": {}
    }));
    assert_eq!(error(&bad_release), "admission-refused");

    // Mutating pin release / open_generation / cancel require a valid ticket
    let unauth_pin = h.call(json!({
        "op": "intelligence-v2",
        "method": "open_generation",
        "epoch": epoch,
        "scope": { "repositoryId": repo_id, "worktreeId": ns },
        "params": {}
    }));
    assert_eq!(error(&unauth_pin), "bad-request");
}
