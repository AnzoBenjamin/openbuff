//! These tests execute Darwin APIs and must run on a native macOS host.
use super::*;
use std::{
    ffi::CString,
    os::{fd::AsRawFd, unix::fs::symlink},
};

#[path = "transactions_macos_acl_tests.rs"]
mod acl_tests;
#[path = "transactions_macos_safety_tests.rs"]
mod safety_tests;

struct Fixture {
    base: PathBuf,
    root: PathBuf,
    state: PathBuf,
    authority: Authority,
    session: Session,
    ticket: String,
}
impl Fixture {
    fn new() -> Self {
        let base = std::env::temp_dir().join(format!("ob-mac-txn-{}", random_hex(8).unwrap()));
        let root = base.join("repo");
        fs::create_dir_all(&root).unwrap();
        let root = fs::canonicalize(root).unwrap();
        let state = base.join("state");
        let mut f = Self {
            authority: Authority::open(&root, &state, system_clock()).unwrap(),
            base,
            root,
            state,
            session: Session::default(),
            ticket: String::new(),
        };
        f.call(json!({"op":"hello","protocol":1}));
        f.call(json!({"op":"quiesce"}));
        f.call(json!({"op":"activate","expectedEpoch":1,"legacy":{"unresolvedTransactions":0,"childState":0}}));
        f.ticket = f.call(
            json!({"op":"register","sessionId":"s","runId":"r","turnId":"t",
            "taskId":"k","actionId":"a","attemptId":"mac"}),
        )["ticket"]
            .as_str()
            .unwrap()
            .to_owned();
        f
    }
    fn call(&mut self, request: Value) -> Value {
        let result = self.authority.handle(&mut self.session, &request);
        assert_eq!(result["ok"], true, "{result}");
        result
    }
    fn row(&mut self, scope: &str, bytes: Option<&[u8]>) -> Value {
        let generation = self.call(json!({"op":"lease-acquire","epoch":2,"ticket":self.ticket,"scope":scope,"ttlMs":60000}))["generation"].clone();
        let id = file_identity(&self.root.join(scope)).unwrap();
        let mut row = json!({"scope":scope,"generation":generation,"basis":id.as_ref().map(|id| &id.hash),
            "contentHex":bytes.map(hex_encode)});
        if let Some(id) = id {
            row["expectedIdentity"] = json!({"dev":id.dev.to_string(),"ino":id.ino.to_string()});
        }
        row
    }
    fn group(&mut self, rows: Vec<Value>) -> Value {
        self.call(
            json!({"op":"commit-transaction-with-identity","epoch":2,"ticket":self.ticket,
            "transactionId":random_hex(8).unwrap(),"changes":rows}),
        )
    }
    fn restart(self) -> Self {
        let Self {
            base,
            root,
            state,
            authority,
            ticket,
            ..
        } = self;
        drop(authority);
        let mut last_err = None;
        let mut opened = None;
        for _ in 0..25 {
            match Authority::open(&root, &state, system_clock()) {
                Ok(a) => {
                    opened = Some(a);
                    break;
                }
                Err(e) if e.code == "authority-already-held" => {
                    last_err = Some(e);
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                Err(e) => panic!("restart open failed: {e:?}"),
            }
        }
        let authority = opened.unwrap_or_else(|| panic!("restart open failed: {last_err:?}"));
        let mut f = Self {
            base,
            root,
            state,
            authority,
            ticket,
            session: Session::default(),
        };
        f.call(json!({"op":"hello","protocol":1}));
        f
    }
    fn finish(self) {
        let Self {
            authority, base, ..
        } = self;
        drop(authority);
        fs::remove_dir_all(base).unwrap();
    }
    // Prepare a real durable record and simulate its first live publication.
    fn interrupt(&mut self, scope: &str, after: Option<&[u8]>) -> Stage {
        let (directory, _) = self.authority.transaction_parent(scope, false).unwrap();
        let stage = Stage {
            scope: scope.to_owned(),
            parent: directory_identity(&directory).unwrap(),
            tag: format!(".openbuff-txn-{}", random_hex(8).unwrap()),
            before: file_identity(&self.root.join(scope)).unwrap(),
            after: None,
            mac_ancestors: Some(macos::parent(&self.authority, scope, false).unwrap().1),
        };
        let stage = self
            .authority
            .prepare_file_transaction_stage(
                Prepared {
                    stage,
                    content: after.map(<[u8]>::to_vec),
                    mode: 0o751,
                    generation: 1,
                    metadata_source: None,
                },
                true,
            )
            .unwrap();
        self.authority
            .conn
            .execute(
                "INSERT INTO file_transactions(id,ticket,epoch,fingerprint,phase,stages,attempted)
            VALUES('crash',?1,2,'fixture','writing',?2,1)",
                params![self.ticket, serde_json::to_string(&[&stage]).unwrap()],
            )
            .unwrap();
        self.authority
            .conn
            .execute(
                "INSERT INTO file_transaction_paths(id,scope) VALUES('crash',?1)",
                [scope],
            )
            .unwrap();
        let target = anchored(&directory).join(Path::new(scope).file_name().unwrap());
        let staged = anchored(&directory).join(&stage.tag);
        match (&stage.before, &stage.after) {
            (Some(_), Some(_)) => {
                txfs::hard_link(&target, &staged.with_extension("before")).unwrap();
                txfs::rename(&staged, &target).unwrap();
            }
            (Some(_), None) => rename_no_replace(&target, &staged).unwrap(),
            (None, Some(_)) => rename_no_replace(&staged, &target).unwrap(),
            _ => panic!("empty fixture"),
        }
        directory.sync_all().unwrap();
        stage
    }
}

fn set_xattr(path: &Path, name: &str, value: &[u8]) {
    let file = File::open(path).unwrap();
    let name = CString::new(name).unwrap();
    assert_eq!(
        unsafe {
            libc::fsetxattr(
                file.as_raw_fd(),
                name.as_ptr(),
                value.as_ptr().cast(),
                value.len(),
                0,
                0,
            )
        },
        0
    );
}

fn decorate(path: &Path) {
    fs::set_permissions(path, fs::Permissions::from_mode(0o751)).unwrap();
    set_xattr(path, "com.openbuff.fixture", b"retained xattr");
    set_xattr(path, "com.apple.ResourceFork", b"retained resource fork");
    // Build an ACL using libSystem directly, without a mutation subprocess.
    extern "C" {
        fn acl_from_text(text: *const libc::c_char) -> *mut libc::c_void;
        fn acl_set_fd_np(fd: libc::c_int, acl: *mut libc::c_void, kind: libc::c_int)
            -> libc::c_int;
        fn acl_free(acl: *mut libc::c_void) -> libc::c_int;
    }
    let text = CString::new("!#acl 1\nuser:FFFFEEEE-DDDD-CCCC-BBBB-AAAA00000000:root:0:allow:read,write,readattr,writeattr,readextattr,writeextattr,readsecurity\n").unwrap();
    let acl = unsafe { acl_from_text(text.as_ptr()) };
    assert!(!acl.is_null(), "{}", std::io::Error::last_os_error());
    let file = File::open(path).unwrap();
    let result = unsafe { acl_set_fd_np(file.as_raw_fd(), acl, 0x100) };
    unsafe {
        acl_free(acl);
    }
    assert_eq!(result, 0, "{}", std::io::Error::last_os_error());
    assert_eq!(
        unsafe { libc::fchflags(file.as_raw_fd(), libc::UF_NODUMP | libc::UF_HIDDEN) },
        0
    );
}

#[test]
fn exact_group_replaces_creates_deletes_and_moves_metadata() {
    let mut f = Fixture::new();
    for name in ["replace", "delete", "move"] {
        fs::write(f.root.join(name), b"before\r\n").unwrap();
    }
    decorate(&f.root.join("replace"));
    decorate(&f.root.join("move"));
    let replace = file_identity(&f.root.join("replace")).unwrap().unwrap();
    let moved = file_identity(&f.root.join("move")).unwrap().unwrap();
    let replace_row = f.row("replace", Some(b"after\r\n"));
    let create_row = f.row("nested/new", Some(b"new\0bytes"));
    let delete_row = f.row("delete", None);
    let source = f.row("move", None);
    let mut destination = f.row("moved", Some(b"before\r\n"));
    destination["securityFrom"] = json!("move");
    let result = f.group(vec![
        replace_row,
        create_row,
        delete_row,
        source,
        destination,
    ]);
    assert_eq!(result["status"], "committed", "{result}");
    assert_eq!(
        file_identity(&f.root.join("replace"))
            .unwrap()
            .unwrap()
            .mac_metadata,
        replace.mac_metadata
    );
    assert_eq!(
        file_identity(&f.root.join("moved"))
            .unwrap()
            .unwrap()
            .mac_metadata,
        moved.mac_metadata
    );
    assert_eq!(fs::read(f.root.join("replace")).unwrap(), b"after\r\n");
    assert_eq!(fs::read(f.root.join("nested/new")).unwrap(), b"new\0bytes");
    assert!(!f.root.join("delete").exists());
    assert!(!f.root.join("move").exists());
    f.finish();
}

#[test]
fn direct_commit_retains_metadata_and_intent_outcome_contract() {
    let mut f = Fixture::new();
    fs::write(f.root.join("file"), b"before").unwrap();
    decorate(&f.root.join("file"));
    let before = file_identity(&f.root.join("file")).unwrap().unwrap();
    let row = f.row("file", Some(b"after"));
    let result = f.call(
        json!({"op":"commit","epoch":2,"ticket":f.ticket,"scope":"file",
        "generation":row["generation"],"basis":row["basis"],"contentHex":row["contentHex"]}),
    );
    assert_eq!(result["afterHash"], sha256_label(b"after"));
    assert!(result["seq"].as_i64().unwrap() > result["intentSeq"].as_i64().unwrap());
    assert_eq!(
        file_identity(&f.root.join("file"))
            .unwrap()
            .unwrap()
            .mac_metadata,
        before.mac_metadata
    );
    let journal = f.call(json!({"op":"journal"}));
    assert!(journal["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["kind"] == "committed" && e["intentSeq"] == result["intentSeq"]));
    f.finish();
}

#[test]
fn restart_restores_exact_original_inode_metadata_and_absence() {
    for operation in ["replace", "delete", "create"] {
        let mut f = Fixture::new();
        if operation != "create" {
            fs::write(f.root.join("file"), b"original").unwrap();
            decorate(&f.root.join("file"));
        }
        let before = file_identity(&f.root.join("file")).unwrap();
        f.interrupt(
            "file",
            if operation == "delete" {
                None
            } else {
                Some(b"after")
            },
        );
        let mut f = f.restart();
        assert_eq!(file_identity(&f.root.join("file")).unwrap(), before);
        let phase: String = f
            .authority
            .conn
            .query_row(
                "SELECT phase FROM file_transactions WHERE id='crash'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(phase, "rolled-back");
        assert!(
            f.call(json!({"op":"recover-transactions","epoch":2}))["transactions"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        f.finish();
    }
}

#[test]
fn recovery_refuses_foreign_inode_or_metadata_until_exact_postimage_returns() {
    for metadata_only in [false, true] {
        let mut f = Fixture::new();
        fs::write(f.root.join("file"), b"original").unwrap();
        decorate(&f.root.join("file"));
        let before = file_identity(&f.root.join("file")).unwrap();
        f.interrupt("file", Some(b"after"));
        let expected = file_identity(&f.root.join("file")).unwrap();
        if metadata_only {
            set_xattr(&f.root.join("file"), "com.openbuff.foreign", b"foreign");
        } else {
            fs::rename(f.root.join("file"), f.root.join("retained")).unwrap();
            fs::write(f.root.join("file"), b"after").unwrap();
        }
        let mut f = f.restart();
        let result = f.call(json!({"op":"recover-transactions","epoch":2}));
        assert_eq!(result["transactions"][0]["status"], "recovery-required");
        assert_eq!(
            result["transactions"][0]["unresolved"][0]["reason"],
            "foreign-postimage"
        );
        if metadata_only {
            let file = File::open(f.root.join("file")).unwrap();
            let name = CString::new("com.openbuff.foreign").unwrap();
            assert_eq!(
                unsafe { libc::fremovexattr(file.as_raw_fd(), name.as_ptr(), 0) },
                0
            );
        } else {
            fs::remove_file(f.root.join("file")).unwrap();
            fs::rename(f.root.join("retained"), f.root.join("file")).unwrap();
        }
        assert_eq!(file_identity(&f.root.join("file")).unwrap(), expected);
        let result = f.call(json!({"op":"recover-transactions","epoch":2}));
        assert_eq!(result["transactions"][0]["status"], "rolled-back");
        assert_eq!(file_identity(&f.root.join("file")).unwrap(), before);
        f.finish();
    }
}

#[test]
fn recovery_refuses_replaced_ancestor_even_when_final_parent_inode_survives() {
    let mut f = Fixture::new();
    fs::create_dir_all(f.root.join("ancestor/parent")).unwrap();
    fs::write(f.root.join("ancestor/parent/file"), b"original").unwrap();
    let before = file_identity(&f.root.join("ancestor/parent/file")).unwrap();
    f.interrupt("ancestor/parent/file", Some(b"after"));
    fs::rename(f.root.join("ancestor"), f.root.join("retained")).unwrap();
    fs::create_dir(f.root.join("ancestor")).unwrap();
    fs::rename(
        f.root.join("retained/parent"),
        f.root.join("ancestor/parent"),
    )
    .unwrap();
    let mut f = f.restart();
    let result = f.call(json!({"op":"recover-transactions","epoch":2}));
    assert_eq!(
        result["transactions"][0]["unresolved"][0]["reason"],
        "parent-changed"
    );
    fs::rename(
        f.root.join("ancestor/parent"),
        f.root.join("retained/parent"),
    )
    .unwrap();
    fs::remove_dir(f.root.join("ancestor")).unwrap();
    fs::rename(f.root.join("retained"), f.root.join("ancestor")).unwrap();
    assert_eq!(
        f.call(json!({"op":"recover-transactions","epoch":2}))["transactions"][0]["status"],
        "rolled-back"
    );
    assert_eq!(
        file_identity(&f.root.join("ancestor/parent/file")).unwrap(),
        before
    );
    f.finish();
}

#[test]
fn exclusive_rename_and_symlink_parent_never_overwrite_foreign_objects() {
    let f = Fixture::new();
    let (directory, target) = f.authority.transaction_parent("foreign", false).unwrap();
    let staged = anchored(&directory).join(".openbuff-txn-probe");
    txfs::create(&staged).unwrap().write_all(b"ours").unwrap();
    fs::write(f.root.join("foreign"), b"foreign").unwrap();
    assert!(rename_no_replace(&staged, &target).is_err());
    assert_eq!(fs::read(f.root.join("foreign")).unwrap(), b"foreign");
    let outside = f.base.join("outside");
    fs::create_dir(&outside).unwrap();
    symlink(&outside, f.root.join("link")).unwrap();
    assert!(f.authority.transaction_parent("link/file", true).is_err());
    assert!(!outside.join("file").exists());
    f.finish();
}

#[test]
fn missing_legacy_metadata_is_retained_without_replay_or_cleanup() {
    let mut f = Fixture::new();
    fs::write(f.root.join("file"), b"original").unwrap();
    let stage = f.interrupt("file", Some(b"after"));
    let mut raw = serde_json::to_value([&stage]).unwrap();
    raw[0].as_object_mut().unwrap().remove("mac_ancestors");
    for key in ["before", "after"] {
        raw[0][key].as_object_mut().unwrap().remove("mac_metadata");
    }
    f.authority
        .conn
        .execute(
            "UPDATE file_transactions SET stages=?1,attempted=0 WHERE id='crash'",
            [raw.to_string()],
        )
        .unwrap();
    let mut f = f.restart();
    let result = f.call(json!({"op":"recover-transactions","epoch":2}));
    assert_eq!(
        result["transactions"][0]["unresolved"][0]["reason"],
        "missing-macos-metadata"
    );
    assert_eq!(fs::read(f.root.join("file")).unwrap(), b"after");
    assert!(f.root.join(&stage.tag).with_extension("before").exists());
    let phase: String = f
        .authority
        .conn
        .query_row(
            "SELECT phase FROM file_transactions WHERE id='crash'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(phase, "writing");
    f.finish();
}
