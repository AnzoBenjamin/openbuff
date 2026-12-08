//! Runs on an actual Windows test host; Linux compilation is not execution credit.
use super::*;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;

#[path = "transactions_windows_security_tests.rs"]
mod security_tests;

#[path = "publication_check_windows_tests.rs"]
mod publication_check_tests;

// Actual Windows acceptance must exercise mutations. A missing token capability
// fails this test lane instead of silently crediting tests that returned early.
fn mutation_security_available() -> bool {
    super::super::super::windows_security::enable_security_privilege()
        .expect("Windows mutation acceptance requires SeSecurityPrivilege in the runner token");
    true
}

struct Harness {
    base: PathBuf,
    root: PathBuf,
    state: PathBuf,
    authority: Option<Authority>,
    session: Session,
    now: Arc<AtomicI64>,
    epoch: i64,
    ticket: String,
}
impl Harness {
    fn new() -> Self {
        let base =
            std::env::temp_dir().join(format!("openbuff-win-txn-{}", random_hex(12).unwrap()));
        let root = base.join("repo");
        let state = base.join("state");
        super::super::super::windows_security::provision_private_directory(&root).unwrap();
        let now = Arc::new(AtomicI64::new(1_000));
        let clock = Arc::clone(&now);
        let authority = Authority::open(
            &root,
            &state,
            Box::new(move || clock.load(Ordering::SeqCst)),
        )
        .unwrap();
        let mut h = Self {
            base,
            root,
            state,
            authority: Some(authority),
            session: Session::default(),
            now,
            epoch: 2,
            ticket: String::new(),
        };
        h.ok(json!({"op":"hello","protocol":1}));
        h.ok(json!({"op":"quiesce"}));
        h.ok(json!({"op":"activate","expectedEpoch":1,"legacy":{"unresolvedTransactions":0,"childState":0}}));
        h.ticket = h.ok(
            json!({"op":"register","sessionId":"s","runId":"r","turnId":"t",
            "taskId":"k","actionId":"a","attemptId":"windows-txn"}),
        )["ticket"]
            .as_str()
            .unwrap()
            .to_owned();
        h
    }
    fn authority(&self) -> &Authority {
        self.authority.as_ref().unwrap()
    }
    fn call(&mut self, request: Value) -> Value {
        self.authority
            .as_mut()
            .unwrap()
            .handle(&mut self.session, &request)
    }
    fn ok(&mut self, request: Value) -> Value {
        let result = self.call(request);
        assert_eq!(result["ok"], true, "{result}");
        result
    }
    fn change(&mut self, scope: &str, before: Option<&[u8]>, after: Option<&[u8]>) -> Value {
        let lease = self.ok(json!({"op":"lease-acquire","epoch":self.epoch,"ticket":self.ticket,"scope":scope,"ttlMs":10000}));
        json!({"scope":scope,"generation":lease["generation"],"basis":before.map(sha256_label),"contentHex":after.map(hex_encode)})
    }
    fn request(&self, id: &str, changes: Vec<Value>) -> Value {
        json!({"op":"commit-transaction","epoch":self.epoch,"ticket":self.ticket,"transactionId":id,"changes":changes})
    }
    fn restart(&mut self) {
        drop(self.authority.take());
        let now = Arc::clone(&self.now);
        self.authority = Some(
            Authority::open(
                &self.root,
                &self.state,
                Box::new(move || now.load(Ordering::SeqCst)),
            )
            .unwrap(),
        );
        self.session = Session::default();
        self.ok(json!({"op":"hello","protocol":1}));
    }
    fn observed(&self, scope: &str) -> Option<Image> {
        HeldParent::open(&self.authority().root, scope, false)
            .unwrap()
            .image()
            .unwrap()
    }
    fn prepare(&self, scope: &str, after: Option<&[u8]>) -> WindowsStage {
        let parent = HeldParent::open(&self.authority().root, scope, false).unwrap();
        let original = parent.open_image().unwrap();
        let tag = format!(".openbuff-txn-{}", random_hex(16).unwrap());
        let staging = create_private_directory(&parent.directory, &tag).unwrap();
        let postimage = after.map(|bytes| {
            let preserved = original
                .as_ref()
                .map(|(file, _)| preserved_security(file).unwrap());
            create_postimage(&staging, "after", bytes, preserved.as_ref(), None).unwrap()
        });
        WindowsStage {
            scope: scope.to_owned(),
            parent: parent.directory.identity().unwrap(),
            tag,
            staging: Some(staging.identity().unwrap()),
            before: original.map(|(_, image)| image),
            after: postimage.map(|snapshot| image(&snapshot).unwrap()),
        }
    }
    fn plant(&self, id: &str, stages: &[WindowsStage], attempted: usize) {
        self.authority().conn.execute("INSERT INTO file_transactions(id,ticket,epoch,fingerprint,phase,stages,attempted) VALUES(?1,?2,?3,'fixture','writing',?4,?5)",
            params![id,self.ticket,self.epoch,serde_json::to_string(stages).unwrap(),attempted as i64]).unwrap();
        for stage in stages {
            self.authority()
                .conn
                .execute(
                    "INSERT INTO file_transaction_paths(id,scope) VALUES(?1,?2)",
                    params![id, stage.scope],
                )
                .unwrap();
        }
    }
    fn publish(&self, stage: &WindowsStage, original_only: bool) {
        let parent = self.authority().windows_stage_parent(stage).unwrap();
        let staging = parent.staging(stage).unwrap();
        if let Some((file, _)) = parent.open_image().unwrap() {
            rename(file, &staging, "before").unwrap();
        }
        if !original_only {
            if let Some((file, _)) = open_image(&staging, "after").unwrap() {
                rename(file, &parent.directory, &parent.name).unwrap();
            }
        }
    }
    fn outcome(&self, id: &str) -> Value {
        let raw: String = self
            .authority()
            .conn
            .query_row(
                "SELECT outcome FROM file_transactions WHERE id=?1",
                [id],
                |r| r.get(0),
            )
            .unwrap();
        serde_json::from_str(&raw).unwrap()
    }
}
impl Drop for Harness {
    fn drop(&mut self) {
        drop(self.authority.take());
        let _ = fs::remove_dir_all(&self.base);
    }
}

#[test]
fn grouped_create_replace_delete_has_a_durable_idempotent_receipt() {
    if !mutation_security_available() {
        return;
    }
    let mut h = Harness::new();
    fs::write(h.root.join("replace"), b"before\r\n").unwrap();
    fs::write(h.root.join("delete"), b"delete me").unwrap();
    let original = h.observed("replace").unwrap();
    let replace = h.change("replace", Some(b"before\r\n"), Some(b"after\r\n"));
    let create = h.change("nested/create", None, Some(&[0, 1, 255]));
    let delete = h.change("delete", Some(b"delete me"), None);
    let request = h.request("group", vec![replace, create, delete]);
    let result = h.ok(request.clone());
    assert_eq!(result["status"], "committed", "{result}");
    assert_eq!(fs::read(h.root.join("replace")).unwrap(), b"after\r\n");
    assert_eq!(fs::read(h.root.join("nested/create")).unwrap(), [0, 1, 255]);
    assert!(!h.root.join("delete").exists());
    let after = h.observed("replace").unwrap();
    assert_ne!(after.identity, original.identity);
    assert_eq!(after.security, original.security);
    assert_eq!(after.attributes, original.attributes);
    // Receipt replay survives expired leases and daemon restart; it performs no
    // second publication and does not adopt later independent bytes.
    h.now.store(100000, Ordering::SeqCst);
    h.restart();
    fs::write(h.root.join("replace"), b"external later").unwrap();
    assert_eq!(h.ok(request.clone()), result);
    let mut renewed_transport = request.clone();
    renewed_transport["changes"][0]["generation"] = json!(999);
    assert_eq!(h.ok(renewed_transport), result);
    assert_eq!(fs::read(h.root.join("replace")).unwrap(), b"external later");
    let mut reminted = request;
    reminted["changes"][0]["contentHex"] = json!(hex_encode(b"different"));
    assert_eq!(h.call(reminted)["error"], "transaction-identity-conflict");
}

#[test]
fn bounds_exact_basis_and_transport_fences_refuse_before_live_effects() {
    if !mutation_security_available() {
        return;
    }
    let mut h = Harness::new();
    fs::write(h.root.join("file"), b"basis").unwrap();
    let change = h.change("file", Some(b"basis"), Some(b"after"));
    let valid = h.request("gates", vec![change]);
    for (field, value, error) in [
        ("epoch", json!(1), "stale-epoch"),
        ("ticket", json!("unknown"), "unknown-ticket"),
    ] {
        let mut request = valid.clone();
        request[field] = value;
        assert_eq!(h.call(request)["error"], error);
    }
    for (field, value, error) in [
        ("basis", json!(sha256_label(b"stale")), "basis-conflict"),
        ("generation", json!(999), "stale-generation"),
        ("contentHex", json!("ffX"), "bad-transaction"),
    ] {
        let mut request = valid.clone();
        request["changes"][0][field] = value;
        assert_eq!(h.call(request)["error"], error);
    }
    let mut duplicate = valid.clone();
    duplicate["changes"] = json!([valid["changes"][0], valid["changes"][0]]);
    assert_eq!(h.call(duplicate)["error"], "bad-transaction");
    let mut too_many = valid.clone();
    too_many["changes"] = json!(vec![valid["changes"][0].clone(); 129]);
    assert_eq!(h.call(too_many)["error"], "bad-transaction");
    let mut oversized = valid.clone();
    oversized["changes"][0]["contentHex"] = json!("ff".repeat(MAX_CONTENT_BYTES + 1));
    assert_eq!(h.call(oversized)["error"], "bad-transaction");
    let second = h.change("second", None, Some(b"x"));
    let mut aggregate = h.request("aggregate", vec![valid["changes"][0].clone(), second]);
    aggregate["changes"][0]["contentHex"] = json!("ff".repeat(MAX_CONTENT_BYTES));
    assert_eq!(h.call(aggregate)["error"], "bad-transaction");
    assert!(!h.root.join("second").exists());
    h.now.store(20000, Ordering::SeqCst);
    assert_eq!(h.call(valid)["error"], "lease-expired");
    assert_eq!(fs::read(h.root.join("file")).unwrap(), b"basis");
    let intents: i64 = h
        .authority()
        .conn
        .query_row("SELECT COUNT(*) FROM file_transactions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(intents, 0);
}

#[test]
fn restart_rolls_back_only_the_attempted_prefix_and_retains_original_ids() {
    if !mutation_security_available() {
        return;
    }
    let mut h = Harness::new();
    fs::write(h.root.join("replace"), b"original").unwrap();
    fs::write(h.root.join("delete"), b"original delete").unwrap();
    fs::write(h.root.join("untouched"), b"original untouched").unwrap();
    let replace = h.prepare("replace", Some(b"postimage"));
    let create = h.prepare("create", Some(b"created"));
    let delete = h.prepare("delete", None);
    let untouched = h.prepare("untouched", Some(b"unattempted"));
    let stages = vec![replace, create, delete, untouched];
    h.plant("restart", &stages, 3);
    for stage in stages.iter().take(3) {
        h.publish(stage, false);
    }
    fs::write(h.root.join("untouched"), b"foreign unattempted").unwrap();
    h.restart();
    assert_eq!(h.outcome("restart")["status"], "rolled-back");
    assert_eq!(h.observed("replace"), stages[0].before);
    assert_eq!(h.observed("create"), None);
    assert_eq!(h.observed("delete"), stages[2].before);
    assert_eq!(
        fs::read(h.root.join("untouched")).unwrap(),
        b"foreign unattempted"
    );
    h.restart();
    assert_eq!(h.outcome("restart")["status"], "rolled-back");
    assert!(h
        .authority
        .as_mut()
        .unwrap()
        .recover_file_transactions()
        .unwrap()
        .is_empty());
}

#[test]
fn restart_restores_the_exact_original_after_the_replacement_gap() {
    if !mutation_security_available() {
        return;
    }
    let mut h = Harness::new();
    fs::write(h.root.join("file"), b"original").unwrap();
    let stage = h.prepare("file", Some(b"after"));
    h.plant("gap", std::slice::from_ref(&stage), 1);
    h.publish(&stage, true);
    assert!(!h.root.join("file").exists());
    h.restart();
    assert_eq!(h.outcome("gap")["status"], "rolled-back");
    assert_eq!(h.observed("file"), stage.before);
}

#[test]
fn equal_foreign_bytes_do_not_grant_rollback_ownership_and_remain_retryable() {
    if !mutation_security_available() {
        return;
    }
    let mut h = Harness::new();
    fs::write(h.root.join("file"), b"original").unwrap();
    let stage = h.prepare("file", Some(b"after"));
    h.plant("foreign", std::slice::from_ref(&stage), 1);
    h.publish(&stage, false);
    fs::rename(h.root.join("file"), h.root.join("retained-postimage")).unwrap();
    fs::write(h.root.join("file"), b"after").unwrap();
    assert_ne!(
        h.observed("file").unwrap().identity,
        stage.after.as_ref().unwrap().identity
    );
    h.restart();
    assert_eq!(h.outcome("foreign")["status"], "recovery-required");
    assert_eq!(fs::read(h.root.join("file")).unwrap(), b"after");
    let change = h.change("file", Some(b"after"), Some(b"blocked"));
    let request = h.request("blocked", vec![change]);
    assert_eq!(h.call(request)["error"], "transaction-recovery-required");
    // Reconciliation makes the target absent. Only then can the retained exact
    // original return via no-clobber rename; the foreign file is never replaced.
    fs::remove_file(h.root.join("file")).unwrap();
    let recovered = h.ok(json!({"op":"recover-transactions","epoch":h.epoch}));
    assert_eq!(recovered["transactions"][0]["status"], "rolled-back");
    assert_eq!(h.observed("file"), stage.before);
    assert_eq!(
        fs::read(h.root.join("retained-postimage")).unwrap(),
        b"after"
    );
}

#[test]
fn a_replaced_parent_blocks_restart_rollback_until_its_identity_returns() {
    if !mutation_security_available() {
        return;
    }
    let mut h = Harness::new();
    fs::create_dir(h.root.join("parent")).unwrap();
    fs::write(h.root.join("parent/file"), b"original").unwrap();
    let stage = h.prepare("parent/file", Some(b"after"));
    h.plant("parent", std::slice::from_ref(&stage), 1);
    h.publish(&stage, false);
    fs::rename(h.root.join("parent"), h.root.join("retained-parent")).unwrap();
    fs::create_dir(h.root.join("parent")).unwrap();
    fs::write(h.root.join("parent/file"), b"foreign").unwrap();
    h.restart();
    assert_eq!(h.outcome("parent")["status"], "recovery-required");
    assert_eq!(fs::read(h.root.join("parent/file")).unwrap(), b"foreign");
    fs::remove_dir_all(h.root.join("parent")).unwrap();
    fs::rename(h.root.join("retained-parent"), h.root.join("parent")).unwrap();
    h.ok(json!({"op":"recover-transactions","epoch":h.epoch}));
    assert_eq!(h.observed("parent/file"), stage.before);
}

#[test]
fn replacement_preserves_readonly_attributes_and_owner_group_dacl_sacl() {
    if !mutation_security_available() {
        return;
    }
    let mut h = Harness::new();
    let path = h.root.join("readonly");
    fs::write(&path, b"basis").unwrap();
    let mut permissions = fs::metadata(&path).unwrap().permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&path, permissions).unwrap();
    let before = h.observed("readonly").unwrap();
    let change = h.change("readonly", Some(b"basis"), Some(b"after"));
    let request = h.request("readonly", vec![change]);
    let outcome = h.ok(request);
    assert_eq!(outcome["status"], "committed", "{outcome}");
    let after = h.observed("readonly").unwrap();
    assert_eq!(after.security, before.security);
    assert_eq!(after.attributes, before.attributes);
    assert_eq!(after.attributes & 1, 1);
    let stage = h.prepare("readonly", Some(b"rollback postimage"));
    h.plant("readonly-rollback", std::slice::from_ref(&stage), 1);
    h.publish(&stage, false);
    h.restart();
    assert_eq!(h.outcome("readonly-rollback")["status"], "rolled-back");
    assert_eq!(h.observed("readonly"), stage.before);
}

#[test]
fn save_and_move_refuse_named_streams_before_transaction_intent() {
    mutation_security_available();
    let mut h = Harness::new();
    let source = h.root.join("source.txt");
    let stream = h.root.join("source.txt:metadata:$DATA");
    fs::write(&source, b"basis").unwrap();
    fs::write(&stream, b"alternate content").unwrap();

    // Editor observation still reads the unnamed data; it grants no mutation.
    let read = native::read_path(&source, 100).unwrap().unwrap();
    assert_eq!(read.bytes, b"basis");
    drop(read);

    let mut save = h.change("source.txt", Some(b"basis"), Some(b"edit"));
    save["requireParent"] = json!(true);
    let mut remove = h.change("source.txt", Some(b"basis"), None);
    remove["requireParent"] = json!(true);
    let mut create = h.change("destination.txt", None, Some(b"basis"));
    create["requireParent"] = json!(true);
    create["securityFrom"] = json!("source.txt");
    for request in [
        h.request("ads-save", vec![save]),
        h.request("ads-move", vec![remove, create]),
    ] {
        let result = h.call(request);
        assert_eq!(result["ok"], false, "{result}");
        assert!(
            result["message"]
                .as_str()
                .is_some_and(|message| message.contains("alternate streams are not preserved")),
            "{result}"
        );
        assert_eq!(fs::read(&source).unwrap(), b"basis");
        assert_eq!(fs::read(&stream).unwrap(), b"alternate content");
        assert!(!h.root.join("destination.txt").try_exists().unwrap());
    }
    let intents: i64 = h
        .authority()
        .conn
        .query_row("SELECT COUNT(*) FROM file_transactions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(intents, 0);
}

#[test]
fn restart_does_not_touch_images_with_new_named_streams() {
    mutation_security_available();
    for live_has_stream in [true, false] {
        let mut h = Harness::new();
        let live = h.root.join("file.txt");
        fs::write(&live, b"original").unwrap();
        let stage = h.prepare("file.txt", Some(b"postimage"));
        let staging = h.root.join(&stage.tag);
        h.plant("ads-restart", std::slice::from_ref(&stage), 1);
        h.publish(&stage, false);
        let stream = if live_has_stream {
            h.root.join("file.txt:metadata:$DATA")
        } else {
            staging.join("before:metadata:$DATA")
        };
        fs::write(&stream, b"alternate content").unwrap();

        h.restart();
        assert_eq!(h.outcome("ads-restart")["status"], "recovery-required");
        assert_eq!(fs::read(&live).unwrap(), b"postimage");
        assert_eq!(fs::read(staging.join("before")).unwrap(), b"original");
        assert_eq!(fs::read(&stream).unwrap(), b"alternate content");
    }
}

#[test]
fn aliases_ads_hardlinks_and_reparse_ancestors_are_refused() {
    if !mutation_security_available() {
        return;
    }
    let mut h = Harness::new();
    fs::write(h.root.join("Canonical"), b"basis").unwrap();
    let canonical = h.change("Canonical", Some(b"basis"), Some(b"after"));
    for scope in [
        "canonical",
        "Canonical:stream",
        "Canonical.",
        ".GIT/config",
        "NUL",
    ] {
        let mut change = canonical.clone();
        change["scope"] = json!(scope);
        let request = h.request("alias", vec![change]);
        assert_eq!(h.call(request)["ok"], false, "{scope}");
    }
    fs::hard_link(h.root.join("Canonical"), h.root.join("hardlink")).unwrap();
    let request = h.request("hardlink", vec![canonical]);
    assert_eq!(h.call(request)["ok"], false);
    fs::remove_file(h.root.join("hardlink")).unwrap();
    fs::create_dir(h.root.join("real")).unwrap();
    fs::write(h.root.join("real/file"), b"basis").unwrap();
    if std::os::windows::fs::symlink_dir(h.root.join("real"), h.root.join("alias")).is_ok() {
        let request = h.request("reparse",vec![json!({"scope":"alias/file","generation":1,"basis":sha256_label(b"basis"),"contentHex":hex_encode(b"after")})]);
        assert_eq!(h.call(request)["ok"], false);
        assert_eq!(fs::read(h.root.join("real/file")).unwrap(), b"basis");
    }
}
