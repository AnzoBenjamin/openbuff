//! Real Windows security metadata tests; target compilation is not execution.
use super::*;
use std::ptr::{null, null_mut};

#[link(name = "advapi32")]
unsafe extern "system" {
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        text: *const u16,
        revision: u32,
        descriptor: *mut *mut c_void,
        length: *mut u32,
    ) -> i32;
    fn ImpersonateSelf(level: u32) -> i32;
    fn RevertToSelf() -> i32;
    fn OpenThreadToken(
        thread: *mut c_void,
        access: u32,
        as_self: i32,
        token: *mut *mut c_void,
    ) -> i32;
    fn LookupPrivilegeValueW(system: *const u16, name: *const u16, luid: *mut Luid) -> i32;
    fn AdjustTokenPrivileges(
        token: *mut c_void,
        disable: i32,
        privileges: *const Privileges,
        size: u32,
        previous: *mut c_void,
        needed: *mut u32,
    ) -> i32;
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
    fn GetCurrentThread() -> *mut c_void;
    fn CloseHandle(handle: *mut c_void) -> i32;
}
#[repr(C)]
struct Luid {
    low: u32,
    high: i32,
}
#[repr(C)]
struct Privileges {
    count: u32,
    luid: Luid,
    attributes: u32,
}

fn set_audit_and_low_label(h: &Harness, name: &str) {
    let parent = HeldParent::open(&h.authority().root, name, false).unwrap();
    let (snapshot, _) = parent.open_image().unwrap().unwrap();
    let sddl: Vec<u16> = "S:P(AU;SAFA;FW;;;WD)(ML;;NW;;;LW)"
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let mut security = null_mut();
    assert_ne!(
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut security,
                null_mut(),
            )
        },
        0,
        "cannot construct audit and mandatory-label fixture: {}",
        std::io::Error::last_os_error()
    );
    let status =
        unsafe { SetKernelObjectSecurity(snapshot.file.as_raw_handle(), 8 | 0x40000000, security) };
    unsafe {
        LocalFree(security);
    }
    assert_ne!(
        status,
        0,
        "cannot install source SACL fixture: {}",
        std::io::Error::last_os_error()
    );
    // The old snapshot's metadata is now stale. Drop it without authorizing effects.
}

#[test]
fn replacement_preserves_explicit_audit_sacl_and_low_integrity_label() {
    mutation_security_available();
    let mut h = Harness::new();
    fs::write(h.root.join("labelled"), b"before").unwrap();
    set_audit_and_low_label(&h, "labelled");
    let before = h.observed("labelled").unwrap();
    let change = h.change("labelled", Some(b"before"), Some(b"after"));
    let result = h.ok(h.request("sacl-replace", vec![change]));
    assert_eq!(result["status"], "committed", "{result}");
    assert_eq!(h.observed("labelled").unwrap().security, before.security);
}

#[test]
fn native_move_copies_complete_source_security_and_rejects_unrelated_security_sources() {
    mutation_security_available();
    let mut h = Harness::new();
    fs::write(h.root.join("source"), b"content").unwrap();
    set_audit_and_low_label(&h, "source");
    let before = h.observed("source").unwrap();
    let source = h.change("source", Some(b"content"), None);
    let mut destination = h.change("destination", None, Some(b"content"));
    destination["securityFrom"] = json!("source");
    let result = h.ok(h.request("sacl-move", vec![source, destination]));
    assert_eq!(result["status"], "committed", "{result}");
    assert!(!h.root.join("source").exists());
    assert_eq!(h.observed("destination").unwrap().security, before.security);
    let mut unrelated = h.change("other", None, Some(b"x"));
    unrelated["securityFrom"] = json!("destination");
    let result = h.call(h.request("bad-security-source", vec![unrelated]));
    assert_eq!(result["error"], "bad-transaction", "{result}");
    assert!(!h.root.join("other").exists());
}

struct Revert;
impl Drop for Revert {
    fn drop(&mut self) {
        assert_ne!(
            unsafe { RevertToSelf() },
            0,
            "could not end restricted test impersonation"
        );
    }
}
#[test]
fn a_token_without_sacl_access_refuses_before_publication() {
    mutation_security_available();
    let mut h = Harness::new();
    fs::write(h.root.join("file"), b"original").unwrap();
    let change = h.change("file", Some(b"original"), Some(b"after"));
    let request = h.request("missing-security-privilege", vec![change]);
    assert_ne!(unsafe { ImpersonateSelf(2) }, 0);
    let revert = Revert;
    let mut token = null_mut();
    assert_ne!(
        unsafe { OpenThreadToken(GetCurrentThread(), 0x28, 1, &mut token) },
        0
    );
    let name: Vec<u16> = "SeSecurityPrivilege"
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let mut privileges = Privileges {
        count: 1,
        luid: Luid { low: 0, high: 0 },
        attributes: 4,
    }; // SE_PRIVILEGE_REMOVED
    assert_ne!(
        unsafe { LookupPrivilegeValueW(null(), name.as_ptr(), &mut privileges.luid) },
        0
    );
    let changed =
        unsafe { AdjustTokenPrivileges(token, 0, &privileges, 0, null_mut(), null_mut()) };
    unsafe {
        CloseHandle(token);
    }
    assert_ne!(changed, 0);
    let outcome = h.call(request);
    drop(revert);
    assert_eq!(outcome["error"], "security-unavailable", "{outcome}");
    assert_eq!(fs::read(h.root.join("file")).unwrap(), b"original");
    let rows: i64 = h
        .authority()
        .conn
        .query_row("SELECT COUNT(*) FROM file_transactions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(rows, 0);
}
