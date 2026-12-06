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
    fn GetSecurityDescriptorDacl(
        descriptor: *const c_void,
        present: *mut i32,
        acl: *mut *mut c_void,
        defaulted: *mut i32,
    ) -> i32;
    fn InitializeAcl(acl: *mut c_void, length: u32, revision: u32) -> i32;
    fn SetSecurityInfo(
        handle: *mut c_void,
        object_type: u32,
        information: u32,
        owner: *mut c_void,
        group: *mut c_void,
        dacl: *mut c_void,
        sacl: *mut c_void,
    ) -> u32;
    fn GetAclInformation(
        acl: *const c_void,
        information: *mut c_void,
        length: u32,
        class: u32,
    ) -> i32;
    fn GetAce(acl: *const c_void, index: u32, ace: *mut *mut c_void) -> i32;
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

fn source_descriptor(h: &Harness, name: &str) -> Descriptor {
    let parent = HeldParent::open(&h.authority().root, name, false).unwrap();
    let (snapshot, _) = parent.open_image().unwrap().unwrap();
    descriptor(&snapshot.file).unwrap()
}

#[test]
fn replacement_preserves_inherited_dacl_and_absent_sacl_through_restart() {
    mutation_security_available();
    let mut h = Harness::new();
    fs::write(h.root.join("inherited"), b"before").unwrap();
    {
        let parent = HeldParent::open(&h.authority().root, "inherited", false).unwrap();
        let (snapshot, basis) = parent.open_image().unwrap().unwrap();
        let path = parent.directory.path().join(&parent.name);
        // The basis snapshot has DELETE access but lacks WRITE_DAC. Retain its
        // exact identity through a metadata handle before releasing it: a new
        // share-3 handle cannot coexist with the snapshot's DELETE access.
        let held = native::open_checked(&path, 0x20000 | 0x80, 7).unwrap();
        assert_eq!(native::identity(&held).unwrap(), basis.identity);
        drop(snapshot);
        let security_file = native::open_checked(
            &path,
            0x20000 | 0x40000 | 0x80, // READ_CONTROL | WRITE_DAC | READ_ATTRIBUTES
            3,                        // FILE_SHARE_READ | FILE_SHARE_WRITE
        )
        .unwrap();
        assert_eq!(native::identity(&security_file).unwrap(), basis.identity);
        // SetSecurityInfo with UNPROTECTED_DACL_SECURITY_INFORMATION enables
        // parent inheritance. Supply a non-NULL empty explicit ACL so the
        // parent's OICI current-user grant supplies the actual inherited ACEs;
        // ordinary CreateFile/default-descriptor behavior need not mark them ID.
        // The ACL header is 8 bytes and requires DWORD alignment (winnt.h).
        let mut empty_acl = [0u32; 2];
        assert_ne!(
            unsafe { InitializeAcl(empty_acl.as_mut_ptr().cast(), 8, 2) },
            0,
            "cannot initialize inheritance fixture ACL: {}",
            std::io::Error::last_os_error()
        );
        let status = unsafe {
            SetSecurityInfo(
                security_file.as_raw_handle(),
                1,              // SE_FILE_OBJECT
                4 | 0x20000000, // DACL | UNPROTECTED_DACL
                null_mut(),
                null_mut(),
                empty_acl.as_mut_ptr().cast(),
                null_mut(),
            )
        };
        assert_eq!(
            status,
            0,
            "cannot recompute source inheritance: {}",
            std::io::Error::from_raw_os_error(status as i32)
        );
        assert_eq!(native::identity(&security_file).unwrap(), basis.identity);
        assert_eq!(native::identity(&held).unwrap(), basis.identity);
        // Release the setup handles and reobserve the installed descriptor.
    }
    let source = source_descriptor(&h, "inherited");
    // Inherited ACE flags below establish inheritance. SE_DACL_AUTO_INHERITED
    // is separate propagation bookkeeping and need not be set on this child.
    // Require a present, unprotected DACL and absent SACL; preserve all actual
    // control bits in the canonical comparisons after replacement and rollback.
    assert_eq!(source.control().unwrap() & 0x1014, 0x0004);
    let mut present = 0;
    let mut defaulted = 0;
    let mut acl = null_mut();
    assert_ne!(
        unsafe {
            GetSecurityDescriptorDacl(
                source.storage.as_ptr().cast(),
                &mut present,
                &mut acl,
                &mut defaulted,
            )
        },
        0
    );
    assert_ne!(present, 0);
    assert!(!acl.is_null());
    // ACL_SIZE_INFORMATION is three DWORDs: count, bytes used, bytes free.
    let mut acl_size = [0u32; 3];
    assert_ne!(
        unsafe {
            GetAclInformation(
                acl,
                acl_size.as_mut_ptr().cast(),
                std::mem::size_of_val(&acl_size) as u32,
                2, // AclSizeInformation
            )
        },
        0
    );
    let mut inherited = 0;
    for index in 0..acl_size[0] {
        let mut ace = null_mut();
        assert_ne!(unsafe { GetAce(acl, index, &mut ace) }, 0);
        if unsafe { *ace.cast::<u8>().add(1) } & 0x10 != 0 {
            inherited += 1; // INHERITED_ACE
        }
    }
    assert!(
        inherited > 0,
        "SetSecurityInfo did not install parent inheritance: ACEs={}, control={:#06x}",
        acl_size[0],
        source.control().unwrap()
    );

    let change = h.change("inherited", Some(b"before"), Some(b"after"));
    let result = h.ok(h.request("inherited-replace", vec![change]));
    assert_eq!(result["status"], "committed", "{result}");
    assert_eq!(
        source_descriptor(&h, "inherited").canonical,
        source.canonical
    );

    let stage = h.prepare("inherited", Some(b"interrupted"));
    h.plant("inherited-restart", std::slice::from_ref(&stage), 1);
    h.publish(&stage, false);
    h.restart();
    assert_eq!(h.outcome("inherited-restart")["status"], "rolled-back");
    assert_eq!(h.observed("inherited"), stage.before);
    assert_eq!(
        source_descriptor(&h, "inherited").canonical,
        source.canonical
    );
}

#[test]
fn unrestorable_absent_dacl_refuses_with_component_diagnostics() {
    mutation_security_available();
    let h = Harness::new();
    fs::write(h.root.join("original"), b"original").unwrap();
    let before = h.observed("original").unwrap();
    let parent = HeldParent::open(&h.authority().root, "original", false).unwrap();
    let (snapshot, _) = parent.open_image().unwrap().unwrap();
    let mut expected = preserved_security(&snapshot).unwrap();
    // Model an absent DACL without weakening the live source's actual ACL.
    // Omitting this ACL from the set cannot remove the staging file's private
    // DACL. The exact comparison must refuse, not accept the stronger ACL.
    let control = expected.descriptor.control().unwrap() & !0x154c;
    let bytes = unsafe {
        std::slice::from_raw_parts_mut(
            expected.descriptor.storage.as_mut_ptr().cast::<u8>(),
            expected.descriptor.storage.len() * std::mem::size_of::<usize>(),
        )
    };
    bytes[2..4].copy_from_slice(&control.to_le_bytes());
    bytes[16..20].fill(0);
    expected.descriptor.canonical =
        super::super::super::super::windows_security::canonical_security_descriptor(bytes).unwrap();
    drop(snapshot);
    let staging = create_private_directory(
        &parent.directory,
        &format!(".openbuff-txn-{}", random_hex(16).unwrap()),
    )
    .unwrap();
    let error = match create_postimage(&staging, "after", b"after", Some(&expected), None) {
        Err(error) => error,
        Ok(_) => panic!("an absent source DACL must not adopt the staging DACL"),
    };
    assert_eq!(error.code, "security-conflict", "{error:?}");
    let detail = error.extra.unwrap();
    assert_eq!(detail["securityInformation"], "0x00000003");
    assert_eq!(detail["expected"]["control"], format!("{control:#06x}"));
    for component in ["owner", "group", "sacl"] {
        assert_eq!(
            detail["expected"]["components"][component], detail["actual"]["components"][component],
            "{detail}"
        );
    }
    assert_ne!(
        detail["expected"]["components"]["dacl"],
        detail["actual"]["components"]["dacl"]
    );
    assert_ne!(
        detail["expected"]["semanticHash"],
        detail["actual"]["semanticHash"]
    );
    assert_eq!(h.observed("original"), Some(before));
}

#[test]
fn replacement_preserves_explicit_audit_sacl_and_low_integrity_label() {
    mutation_security_available();
    let mut h = Harness::new();
    fs::write(h.root.join("labelled"), b"before").unwrap();
    set_audit_and_low_label(&h, "labelled");
    let source = source_descriptor(&h, "labelled");
    assert_eq!(source.control().unwrap() & 0x2010, 0x2010); // PRESENT | PROTECTED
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
