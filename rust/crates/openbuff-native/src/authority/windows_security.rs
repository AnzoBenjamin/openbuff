//! Windows security boundary. No Unix permission bits stand in for a DACL.
#![cfg(windows)]

use std::ffi::c_void;
use std::fs::File;
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, RawHandle};
use std::path::Path;
use std::ptr::null_mut;

type Handle = *mut c_void;
const TOKEN_QUERY: u32 = 0x0008;
const TOKEN_ADJUST_PRIVILEGES: u32 = 0x0020;
pub(crate) const ACCESS_SYSTEM_SECURITY: u32 = 0x01000000;
const SE_PRIVILEGE_ENABLED: u32 = 0x0002;
const ERROR_NOT_ALL_ASSIGNED: i32 = 1300;
const OWNER_SECURITY_INFORMATION: u32 = 1;
const DACL_SECURITY_INFORMATION: u32 = 4;
const SE_FILE_OBJECT: u32 = 1;
const SE_DACL_PROTECTED: u16 = 0x1000;

#[repr(C)]
pub struct SecurityAttributes {
    length: u32,
    descriptor: *mut c_void,
    inherit_handle: i32,
}

#[repr(C)]
struct SidAndAttributes {
    sid: *mut c_void,
    attributes: u32,
}

#[repr(C)]
struct Luid {
    low: u32,
    high: i32,
}
#[repr(C)]
struct TokenPrivileges {
    count: u32,
    luid: Luid,
    attributes: u32,
}

#[repr(C)]
struct AclSizeInformation {
    count: u32,
    used: u32,
    free: u32,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcess() -> Handle;
    fn SetLastError(error: u32);
    fn CloseHandle(handle: Handle) -> i32;
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
    fn CreateDirectoryW(path: *const u16, security: *const SecurityAttributes) -> i32;
    fn CreateFileW(
        path: *const u16,
        access: u32,
        share: u32,
        security: *const SecurityAttributes,
        disposition: u32,
        flags: u32,
        template: Handle,
    ) -> Handle;
}
#[link(name = "advapi32")]
unsafe extern "system" {
    fn OpenProcessToken(process: Handle, access: u32, token: *mut Handle) -> i32;
    fn LookupPrivilegeValueW(system: *const u16, name: *const u16, luid: *mut Luid) -> i32;
    fn AdjustTokenPrivileges(
        token: Handle,
        disable_all: i32,
        privileges: *const TokenPrivileges,
        size: u32,
        previous: *mut c_void,
        needed: *mut u32,
    ) -> i32;
    fn OpenThreadToken(thread: Handle, access: u32, as_self: i32, token: *mut Handle) -> i32;
    fn GetTokenInformation(
        token: Handle,
        class: u32,
        buffer: *mut c_void,
        size: u32,
        needed: *mut u32,
    ) -> i32;
    fn GetLengthSid(sid: *const c_void) -> u32;
    fn EqualSid(a: *const c_void, b: *const c_void) -> i32;
    fn ConvertSidToStringSidW(sid: *const c_void, text: *mut *mut u16) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        text: *const u16,
        revision: u32,
        descriptor: *mut *mut c_void,
        size: *mut u32,
    ) -> i32;
    fn GetSecurityInfo(
        handle: Handle,
        object_type: u32,
        information: u32,
        owner: *mut *mut c_void,
        group: *mut *mut c_void,
        dacl: *mut *mut c_void,
        sacl: *mut *mut c_void,
        descriptor: *mut *mut c_void,
    ) -> u32;
    fn GetSecurityDescriptorControl(
        descriptor: *const c_void,
        control: *mut u16,
        revision: *mut u32,
    ) -> i32;
    fn GetSecurityDescriptorLength(descriptor: *const c_void) -> u32;
    fn GetAclInformation(
        acl: *const c_void,
        information: *mut c_void,
        size: u32,
        class: u32,
    ) -> i32;
    fn GetAce(acl: *const c_void, index: u32, ace: *mut *mut c_void) -> i32;
    fn ImpersonateNamedPipeClient(pipe: Handle) -> i32;
    fn RevertToSelf() -> i32;
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentThread() -> Handle;
}
#[link(name = "bcrypt")]
unsafe extern "system" {
    fn BCryptGenRandom(algorithm: Handle, buffer: *mut u8, length: u32, flags: u32) -> i32;
}

fn denied(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, message)
}

#[derive(Debug)]
struct SecurityUnavailable(io::Error);
impl std::fmt::Display for SecurityUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "security-unavailable: full owner/group/DACL/SACL preservation requires SeSecurityPrivilege in the current token: {}", self.0)
    }
}
impl std::error::Error for SecurityUnavailable {}

pub(crate) fn security_unavailable(error: io::Error) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, SecurityUnavailable(error))
}
pub(crate) fn is_security_unavailable(error: &io::Error) -> bool {
    error
        .get_ref()
        .is_some_and(|error| error.is::<SecurityUnavailable>())
}

/// Enable only a privilege already assigned to this process token. This never
/// elevates, prompts, or launches a helper. Do not call for pipe authentication
/// or private state verification, which only need owner and DACL access.
pub(crate) fn enable_security_privilege() -> io::Result<()> {
    let mut token = null_mut();
    if unsafe {
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES,
            &mut token,
        )
    } == 0
    {
        return Err(security_unavailable(io::Error::last_os_error()));
    }
    let result = (|| {
        let name: Vec<u16> = "SeSecurityPrivilege"
            .encode_utf16()
            .chain(Some(0))
            .collect();
        let mut privileges = TokenPrivileges {
            count: 1,
            luid: Luid { low: 0, high: 0 },
            attributes: SE_PRIVILEGE_ENABLED,
        };
        if unsafe { LookupPrivilegeValueW(std::ptr::null(), name.as_ptr(), &mut privileges.luid) }
            == 0
        {
            return Err(io::Error::last_os_error());
        }
        // AdjustTokenPrivileges can return TRUE while failing to assign the
        // requested privilege. GetLastError must be checked even on success.
        unsafe {
            SetLastError(0);
        }
        let adjusted =
            unsafe { AdjustTokenPrivileges(token, 0, &privileges, 0, null_mut(), null_mut()) };
        let error = io::Error::last_os_error();
        if adjusted == 0 || error.raw_os_error() == Some(ERROR_NOT_ALL_ASSIGNED) {
            return Err(error);
        }
        if error.raw_os_error() != Some(0) {
            return Err(error);
        }
        Ok(())
    })();
    unsafe {
        CloseHandle(token);
    }
    result.map_err(security_unavailable)
}

// The TokenUser buffer needs pointer alignment. Keep it alive until copying SID.
fn token_sid(token: Handle) -> io::Result<Vec<u8>> {
    let mut needed = 0;
    unsafe {
        GetTokenInformation(token, 1, null_mut(), 0, &mut needed);
    }
    if needed == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut storage = vec![0usize; (needed as usize).div_ceil(std::mem::size_of::<usize>())];
    if unsafe { GetTokenInformation(token, 1, storage.as_mut_ptr().cast(), needed, &mut needed) }
        == 0
    {
        return Err(io::Error::last_os_error());
    }
    let user = unsafe { &*storage.as_ptr().cast::<SidAndAttributes>() };
    let length = unsafe { GetLengthSid(user.sid) } as usize;
    if length == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { std::slice::from_raw_parts(user.sid.cast::<u8>(), length) }.to_vec())
}

fn current_sid() -> io::Result<Vec<u8>> {
    let mut token = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let result = token_sid(token);
    unsafe {
        CloseHandle(token);
    }
    result
}

pub fn current_sid_string() -> io::Result<String> {
    let sid = current_sid()?;
    let mut text = null_mut();
    if unsafe { ConvertSidToStringSidW(sid.as_ptr().cast(), &mut text) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut len = 0;
    unsafe {
        while *text.add(len) != 0 {
            len += 1;
        }
    }
    let result = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, len) });
    unsafe {
        LocalFree(text.cast());
    }
    Ok(result)
}

pub fn random_bytes(bytes: &mut [u8]) -> io::Result<()> {
    for chunk in bytes.chunks_mut(u32::MAX as usize) {
        let status =
            unsafe { BCryptGenRandom(null_mut(), chunk.as_mut_ptr(), chunk.len() as u32, 2) };
        if status < 0 {
            return Err(io::Error::other(format!(
                "BCryptGenRandom failed: {status:#x}"
            )));
        }
    }
    Ok(())
}

/// Owns a self-relative descriptor until CreateFile/CreateNamedPipe returns.
pub struct PrivateSecurity {
    descriptor: *mut c_void,
}
impl PrivateSecurity {
    pub fn new(inherit_children: bool) -> io::Result<Self> {
        let sid = current_sid_string()?;
        let flags = if inherit_children { "OICI" } else { "" };
        // Let the kernel supply the token's primary group. A user's SID need
        // not be an assignable primary-group SID; the DACL grants only the user.
        let sddl = format!("O:{sid}D:P(A;{flags};FA;;;{sid})");
        let text: Vec<u16> = sddl.encode_utf16().chain(Some(0)).collect();
        let mut descriptor = null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                text.as_ptr(),
                1,
                &mut descriptor,
                null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { descriptor })
    }
    pub fn attributes(&self) -> SecurityAttributes {
        SecurityAttributes {
            length: std::mem::size_of::<SecurityAttributes>() as u32,
            descriptor: self.descriptor,
            inherit_handle: 0,
        }
    }
}
impl Drop for PrivateSecurity {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.descriptor);
        }
    }
}

/// Check the owner and every grant, including inherited grants. Null and empty
/// DACLs are refused. Files may inherit the private directory's sole SID grant.
pub fn verify_private_handle(file: &File) -> io::Result<()> {
    verify_handle(file.as_raw_handle(), false)
}
fn verify_handle(handle: RawHandle, protected: bool) -> io::Result<()> {
    let sid = current_sid()?;
    let mut owner = null_mut();
    let mut dacl = null_mut();
    let mut descriptor = null_mut();
    let status = unsafe {
        GetSecurityInfo(
            handle,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut descriptor,
        )
    };
    if status != 0 {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    let result = (|| {
        if owner.is_null() || unsafe { EqualSid(owner, sid.as_ptr().cast()) } == 0 || dacl.is_null()
        {
            return Err(denied(
                "private object owner/DACL differs from the current user",
            ));
        }
        let mut control = 0;
        let mut revision = 0;
        if unsafe { GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if protected && control & SE_DACL_PROTECTED == 0 {
            return Err(denied(
                "private directory DACL must be protected from inheritance",
            ));
        }
        let mut info = AclSizeInformation {
            count: 0,
            used: 0,
            free: 0,
        };
        if unsafe {
            GetAclInformation(
                dacl,
                (&mut info as *mut AclSizeInformation).cast(),
                std::mem::size_of::<AclSizeInformation>() as u32,
                2,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        if info.count == 0 {
            return Err(denied("private DACL contains no user grant"));
        }
        for index in 0..info.count {
            let mut ace = null_mut();
            if unsafe { GetAce(dacl, index, &mut ace) } == 0 {
                return Err(io::Error::last_os_error());
            }
            // ACCESS_ALLOWED_ACE: header(4), mask(4), SID. Fail closed on all
            // other ACE kinds (object/callback grants require other parsing).
            let bytes = ace.cast::<u8>();
            let kind = unsafe { *bytes };
            let flags = unsafe { *bytes.add(1) };
            let size = unsafe { std::ptr::read_unaligned(bytes.add(2).cast::<u16>()) };
            if kind != 0
                || flags & 0x08 != 0
                || size < 16
                || unsafe { EqualSid(bytes.add(8).cast(), sid.as_ptr().cast()) } == 0
            {
                return Err(denied(
                    "private DACL grants access outside the current user",
                ));
            }
            let mask = unsafe { std::ptr::read_unaligned(bytes.add(4).cast::<u32>()) };
            if mask & 0x001f01ff != 0x001f01ff {
                return Err(denied(
                    "private DACL lacks full file control for the current user",
                ));
            }
        }
        Ok(())
    })();
    unsafe {
        LocalFree(descriptor);
    }
    result
}

/// Bounded owner/group/DACL observation; this is not mutation ownership proof.
pub fn security_descriptor_bytes(file: &File) -> io::Result<Vec<u8>> {
    descriptor_bytes(file, 7)
}

/// Exact owner/group/DACL/SACL including mandatory labels, audit ACEs and both
/// ACL protection controls. The handle must have ACCESS_SYSTEM_SECURITY.
pub(crate) fn full_security_descriptor_bytes(file: &File) -> io::Result<Vec<u8>> {
    enable_security_privilege()?;
    descriptor_bytes(file, 15).map_err(security_unavailable)
}

fn descriptor_bytes(file: &File, information: u32) -> io::Result<Vec<u8>> {
    let mut descriptor = null_mut();
    let status = unsafe {
        GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            information,
            null_mut(),
            null_mut(),
            null_mut(),
            null_mut(),
            &mut descriptor,
        )
    };
    if status != 0 {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    let length = unsafe { GetSecurityDescriptorLength(descriptor) } as usize;
    if length == 0 || length > 65536 {
        unsafe {
            LocalFree(descriptor);
        }
        return Err(denied(
            "security descriptor is unavailable or exceeds its bound",
        ));
    }
    let bytes = unsafe { std::slice::from_raw_parts(descriptor.cast::<u8>(), length) }.to_vec();
    unsafe {
        LocalFree(descriptor);
    }
    Ok(bytes)
}

pub fn verify_private_path(path: &Path) -> io::Result<()> {
    let _parents = super::windows_fs::hold_parent(path)?;
    let opened = super::windows_fs::open_checked(path, 0x00020000 | 0x80, 3)?;
    verify_private_handle(&opened)
}

/// Create each missing component with an explicit private descriptor. Existing
/// ancestors are checked for reparse points; only the requested state directory
/// must have a private protected DACL. Existing broad ACLs are never repaired.
pub fn provision_private_directory(path: &Path) -> io::Result<()> {
    let absolute = std::path::absolute(path)?;
    let security = PrivateSecurity::new(true)?;
    let attributes = security.attributes();
    let mut current = std::path::PathBuf::new();
    let mut held = Vec::new();
    for component in absolute.components() {
        use std::path::{Component, Prefix};
        match component {
            Component::Prefix(prefix)
                if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) =>
            {
                current.push(prefix.as_os_str());
                continue;
            }
            Component::RootDir => current.push(component.as_os_str()),
            Component::Normal(name) => {
                super::windows_fs::validate_name(name)?;
                current.push(name);
            }
            _ => {
                return Err(denied(
                    "private state requires an unambiguous local drive path",
                ))
            }
        }
        if matches!(component, Component::RootDir) {
            // Admit the filesystem before creating anything on it. In
            // particular, a mapped drive must never cause a network write.
            let _local_volume = super::windows_fs::open_root(&current)?;
        } else {
            let wide = super::windows_fs::wide(&current)?;
            if unsafe { CreateDirectoryW(wide.as_ptr(), &attributes) } == 0 {
                let error = io::Error::last_os_error();
                if error.raw_os_error() != Some(183) {
                    return Err(error);
                }
            }
        }
        held.push(super::windows_fs::open_checked(
            &current,
            0x00020000 | 0x80,
            3,
        )?);
    }
    let final_dir = held
        .last()
        .ok_or_else(|| denied("state directory is not absolute"))?;
    if !final_dir.metadata()?.is_dir() {
        return Err(denied("state path is not a directory"));
    }
    verify_handle(final_dir.as_raw_handle(), true)
}

/// Private exclusive-open gate/state file. CREATE_NEW never clobbers an object.
/// OPEN_ALWAYS is used for a persistent gate, whose share mode excludes all peers.
pub fn private_file(path: &Path, create_new: bool) -> io::Result<File> {
    let _parent = super::windows_fs::hold_parent(path)?;
    let security = PrivateSecurity::new(false)?;
    let attributes = security.attributes();
    let path = super::windows_fs::wide(path)?;
    let handle = unsafe {
        CreateFileW(
            path.as_ptr(),
            0xc0020000,
            0,
            &attributes,
            if create_new { 1 } else { 4 },
            0x00200000,
            null_mut(),
        )
    };
    if handle as isize == -1 {
        return Err(io::Error::last_os_error());
    }
    let file = unsafe { File::from_raw_handle(handle) };
    super::windows_fs::check_handle(&file, false)?;
    verify_private_handle(&file)?;
    Ok(file)
}

/// The kernel DACL is the primary boundary. Also bind the connected client's
/// impersonation token to the process user, before any request is dispatched.
pub fn authenticate_pipe_client(pipe: &File) -> io::Result<()> {
    let expected = current_sid()?;
    if unsafe { ImpersonateNamedPipeClient(pipe.as_raw_handle()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut token = null_mut();
    let result = if unsafe { OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, 1, &mut token) } == 0
    {
        Err(io::Error::last_os_error())
    } else {
        let result = token_sid(token);
        unsafe {
            CloseHandle(token);
        }
        result.and_then(|actual| {
            if unsafe { EqualSid(actual.as_ptr().cast(), expected.as_ptr().cast()) } != 0 {
                Ok(())
            } else {
                Err(denied("named pipe client is a different user"))
            }
        })
    };
    // Continuing an authority thread while still impersonating would be unsafe.
    if unsafe { RevertToSelf() } == 0 {
        std::process::abort();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn random_and_sid_are_real_os_values() {
        assert!(current_sid_string().unwrap().starts_with("S-1-"));
        let mut a = [0u8; 32];
        let mut b = a;
        random_bytes(&mut a).unwrap();
        random_bytes(&mut b).unwrap();
        assert_ne!(a, b);
    }
    #[test]
    fn broad_existing_acl_is_refused_without_repair() {
        #[link(name = "advapi32")]
        unsafe extern "system" {
            fn SetFileSecurityW(
                path: *const u16,
                information: u32,
                descriptor: *const c_void,
            ) -> i32;
        }
        let mut random = [0u8; 8];
        random_bytes(&mut random).unwrap();
        let path =
            std::env::temp_dir().join(format!("openbuff-broad-{:x}", u64::from_le_bytes(random)));
        provision_private_directory(&path).unwrap();
        let sid = current_sid_string().unwrap();
        let sddl: Vec<u16> = format!("O:{sid}D:P(A;OICI;FA;;;{sid})(A;OICI;FR;;;WD)")
            .encode_utf16()
            .chain(Some(0))
            .collect();
        let mut descriptor = null_mut();
        assert_ne!(
            unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    1,
                    &mut descriptor,
                    null_mut(),
                )
            },
            0
        );
        let wide = super::super::windows_fs::wide(&path).unwrap();
        let status = unsafe {
            SetFileSecurityW(
                wide.as_ptr(),
                DACL_SECURITY_INFORMATION | 0x80000000,
                descriptor,
            )
        };
        unsafe {
            LocalFree(descriptor);
        }
        assert_ne!(status, 0);
        assert!(verify_private_path(&path).is_err());
        assert!(provision_private_directory(&path).is_err());
        assert!(verify_private_path(&path).is_err());
        std::fs::remove_dir_all(path).unwrap();
    }
    #[test]
    fn private_directory_and_gate_have_only_user_acl() {
        let mut random = [0u8; 8];
        random_bytes(&mut random).unwrap();
        let path =
            std::env::temp_dir().join(format!("openbuff-private-{:x}", u64::from_le_bytes(random)));
        provision_private_directory(&path).unwrap();
        verify_private_path(&path).unwrap();
        let gate_path = path.join("gate");
        let gate = private_file(&gate_path, false).unwrap();
        verify_private_handle(&gate).unwrap();
        assert!(private_file(&gate_path, false).is_err());
        drop(gate);
        std::fs::remove_dir_all(path).unwrap();
    }
}
