//! Native Darwin regressions: inheritance must not merge destination policy.
use super::*;
use std::{ffi::c_void, os::fd::AsRawFd};

type Acl = *mut c_void;
extern "C" {
    fn acl_from_text(text: *const libc::c_char) -> Acl;
    fn acl_init(count: libc::c_int) -> Acl;
    fn acl_get_fd_np(fd: libc::c_int, kind: libc::c_int) -> Acl;
    fn acl_set_fd_np(fd: libc::c_int, acl: Acl, kind: libc::c_int) -> libc::c_int;
    fn acl_get_flagset_np(object: *mut c_void, flags: *mut *mut c_void) -> libc::c_int;
    fn acl_add_flag_np(flags: *mut c_void, flag: u32) -> libc::c_int;
    fn acl_delete_flag_np(flags: *mut c_void, flag: u32) -> libc::c_int;
    fn acl_get_flag_np(flags: *mut c_void, flag: u32) -> libc::c_int;
    fn acl_to_text(acl: Acl, length: *mut libc::ssize_t) -> *mut libc::c_char;
    fn acl_free(acl: Acl) -> libc::c_int;
}
struct Owned(Acl);
impl Drop for Owned {
    fn drop(&mut self) {
        unsafe {
            acl_free(self.0);
        }
    }
}
fn checked(acl: Acl) -> Owned {
    assert!(!acl.is_null(), "{}", std::io::Error::last_os_error());
    Owned(acl)
}
fn load(file: &File) -> Owned {
    let acl = unsafe { acl_get_fd_np(file.as_raw_fd(), 0x100) };
    if acl.is_null() && std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT) {
        checked(unsafe { acl_init(0) })
    } else {
        checked(acl)
    }
}
fn set(file: &File, acl: &Owned) {
    assert_eq!(
        unsafe { acl_set_fd_np(file.as_raw_fd(), acl.0, 0x100) },
        0,
        "{}",
        std::io::Error::last_os_error()
    );
}
fn flagset(acl: &Owned) -> *mut c_void {
    let mut flags = std::ptr::null_mut();
    assert_eq!(unsafe { acl_get_flagset_np(acl.0, &mut flags) }, 0);
    assert!(!flags.is_null());
    flags
}
fn set_no_inherit(file: &File, enabled: bool) {
    let acl = load(file);
    let flags = flagset(&acl);
    let result = unsafe {
        if enabled {
            acl_add_flag_np(flags, 1 << 17)
        } else {
            acl_delete_flag_np(flags, 1 << 17)
        }
    };
    assert_eq!(result, 0);
    set(file, &acl);
}
fn snapshot(file: &File) -> (Vec<u8>, u32) {
    let acl = load(file);
    let mut length = 0;
    let text = unsafe { acl_to_text(acl.0, &mut length) };
    let _text = checked(text.cast());
    assert!((0..65536).contains(&length));
    let bytes = unsafe { std::slice::from_raw_parts(text.cast::<u8>(), length as usize) }.to_vec();
    let flags = flagset(&acl);
    let mut bits = 0;
    for bit in 0..32 {
        let mask = 1u32 << bit;
        let value = unsafe { acl_get_flag_np(flags, mask) };
        assert!(value == 0 || value == 1);
        if value == 1 {
            bits |= mask;
        }
    }
    (bytes, bits)
}
fn inheriting_directory(path: &Path, permissions: &str) {
    fs::create_dir(path).unwrap();
    let text = CString::new(format!("!#acl 1\nuser:FFFFEEEE-DDDD-CCCC-BBBB-AAAA00000000:root:0:allow,file_inherit,directory_inherit:{permissions}\n")).unwrap();
    let acl = checked(unsafe { acl_from_text(text.as_ptr()) });
    set(&File::open(path).unwrap(), &acl);
}

#[test]
fn move_between_distinct_inheriting_directories_and_replacements_keep_source_acl() {
    let mut f = Fixture::new();
    inheriting_directory(&f.root.join("a"), "read,readattr");
    inheriting_directory(&f.root.join("b"), "execute,readsecurity");
    let source = f.root.join("a/source");
    let destination = f.root.join("b/moved");
    fs::write(&source, b"original").unwrap();
    fs::write(f.root.join("b/inheritance-probe"), b"probe").unwrap();
    let source_file = File::open(&source).unwrap();
    // This flag applies to the ACL itself, independently of ACE inheritance.
    set_no_inherit(&source_file, true);
    let expected = snapshot(&source_file);
    assert!(String::from_utf8_lossy(&expected.0).contains("inherited"));
    assert_eq!(expected.1 & (1 << 17), 1 << 17);
    assert_ne!(
        snapshot(&File::open(f.root.join("b/inheritance-probe")).unwrap()),
        expected
    );
    let metadata = file_identity(&source).unwrap().unwrap().mac_metadata;
    let deletion = f.row("a/source", None);
    let mut creation = f.row("b/moved", Some(b"original"));
    creation["securityFrom"] = json!("a/source");
    assert_eq!(f.group(vec![deletion, creation])["status"], "committed");
    assert!(!source.exists());
    assert_eq!(snapshot(&File::open(&destination).unwrap()), expected);
    assert_eq!(
        file_identity(&destination).unwrap().unwrap().mac_metadata,
        metadata
    );
    // Staging a replacement in b inherits b's policy too; that policy must
    // never replace the moved file's inherited entries from a.
    let replacement = f.row("b/moved", Some(b"group replacement"));
    assert_eq!(f.group(vec![replacement])["status"], "committed");
    assert_eq!(snapshot(&File::open(&destination).unwrap()), expected);
    let row = f.row("b/moved", Some(b"direct replacement"));
    f.call(
        json!({"op":"commit","epoch":2,"ticket":f.ticket,"scope":"b/moved",
        "generation":row["generation"],"basis":row["basis"],"contentHex":row["contentHex"]}),
    );
    assert_eq!(snapshot(&File::open(&destination).unwrap()), expected);
    assert_eq!(
        snapshot(&source_file),
        expected,
        "held original ACL must remain unchanged"
    );
    f.finish();
}

#[test]
fn absent_and_empty_source_acls_clear_destination_inheritance_and_flags_are_proven() {
    let f = Fixture::new();
    inheriting_directory(&f.root.join("b"), "read,readattr");
    for explicit_empty in [false, true] {
        let source = f.root.join(if explicit_empty { "empty" } else { "absent" });
        fs::write(&source, b"original").unwrap();
        let source = File::open(&source).unwrap();
        if explicit_empty {
            set(&source, &checked(unsafe { acl_init(0) }));
        }
        let expected = macos::identity(&source).unwrap();
        let path = f.root.join(if explicit_empty {
            "b/empty"
        } else {
            "b/absent"
        });
        let destination = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(path)
            .unwrap();
        assert!(String::from_utf8_lossy(&snapshot(&destination).0).contains("inherited"));
        (&destination).write_all(b"after").unwrap();
        macos::preserve(&source, &destination, &expected, expected.mode).unwrap();
        assert_eq!(
            macos::metadata_identity(&destination).unwrap(),
            expected.mac_metadata.unwrap()
        );
    }
    let flagged_path = f.root.join("flagged");
    fs::write(&flagged_path, b"same bytes").unwrap();
    let flagged = File::open(&flagged_path).unwrap();
    set(&flagged, &checked(unsafe { acl_init(0) }));
    let before = macos::identity(&flagged).unwrap();
    set_no_inherit(&flagged, true);
    let after = macos::identity(&flagged).unwrap();
    let observed_flags = snapshot(&flagged).1;
    // Darwin normalizes policy-only empty ACLs to absence. Bind the identity
    // to the policy actually returned by the kernel, not the submitted object.
    assert_eq!(serde_json::to_value(&after).unwrap()["mac_metadata"]["acl_flags"], json!(observed_flags));
    if observed_flags == 0 { assert_eq!(before, after); }
    else { assert_ne!(before, after); }
    let flagged_destination = OpenOptions::new().read(true).write(true).create_new(true)
        .open(f.root.join("b/flagged")).unwrap();
    macos::preserve(&flagged, &flagged_destination, &after, after.mode).unwrap();
    assert_eq!(macos::metadata_identity(&flagged_destination).unwrap(), after.mac_metadata.clone().unwrap());
    let serialized = serde_json::to_value(&after).unwrap();
    assert_eq!(serialized["mac_metadata"]["acl_flags"], json!(observed_flags));
    let mut legacy = serialized;
    legacy["mac_metadata"]
        .as_object_mut()
        .unwrap()
        .remove("acl_flags");
    let legacy: FileIdentity = serde_json::from_value(legacy).unwrap();
    assert_ne!(
        legacy, after,
        "missing flag proof must not match a current identity"
    );
    f.finish();
}

#[test]
fn old_populated_legacy_records_remain_fenced_and_untouched_across_restart() {
    let mut f = Fixture::new();
    fs::write(f.root.join("foreign"), b"foreign").unwrap();
    // Deliberately invalid snapshot: macOS must refuse the record without
    // parsing or interpreting any legacy path or ownership proof.
    f.authority.conn.execute("INSERT INTO legacy_transactions(id,snapshot) VALUES('old','untrusted legacy snapshot')", []).unwrap();
    f.authority
        .conn
        .execute(
            "INSERT INTO legacy_transaction_paths(id,scope) VALUES('old','foreign')",
            [],
        )
        .unwrap();
    let journal_count: i64 = f
        .authority
        .conn
        .query_row("SELECT COUNT(*) FROM journal", [], |r| r.get(0))
        .unwrap();
    f = f.restart();
    for _ in 0..2 {
        let result = f.call(json!({"op":"recover-transactions","epoch":2}));
        assert_eq!(result["legacy"][0]["status"], "recovery-required");
        assert_eq!(
            result["legacy"][0]["unresolved"][0]["reason"],
            "unsupported-platform"
        );
        assert_eq!(
            f.authority
                .require_available_legacy_path("foreign")
                .unwrap_err()
                .code,
            "transaction-recovery-required"
        );
    }
    let record: (String, bool, String) = f
        .authority
        .conn
        .query_row(
            "SELECT snapshot,terminal,outcome FROM legacy_transactions WHERE id='old'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        record,
        ("untrusted legacy snapshot".into(), false, "{}".into())
    );
    let count: i64 = f
        .authority
        .conn
        .query_row("SELECT COUNT(*) FROM journal", [], |r| r.get(0))
        .unwrap();
    assert_eq!(count, journal_count);
    assert_eq!(fs::read(f.root.join("foreign")).unwrap(), b"foreign");
    f.finish();
}
