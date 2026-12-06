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
        if owner.is_null() || unsafe { EqualSid(owner, sid.as_ptr().cast()) } == 0 {
            return Err(denied("private object owner differs from the current user"));
        }
        if dacl.is_null() {
            return Err(denied("private object DACL is NULL"));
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

/// Canonical comparison key for a bounded self-relative descriptor. Keep the
/// native bytes separately when applying security. Offsets, ACL capacity/revision,
/// padding and *_DEFAULTED provenance do not change logical file security.
/// Preserve every other control bit (including protection/auto-inheritance and
/// RM control), owner/group SIDs, absent vs NULL vs empty ACLs, ACE order, types,
/// flags, masks, object GUIDs, audit/integrity SIDs and opaque callback payloads.
/// ACEs are never sorted: changing deny/allow order can change access.
pub(crate) fn canonical_security_descriptor(bytes: &[u8]) -> io::Result<Vec<u8>> {
    fn malformed() -> io::Error {
        denied("invalid or unsupported security descriptor representation")
    }
    fn word(bytes: &[u8], offset: usize) -> io::Result<u16> {
        Ok(u16::from_le_bytes(
            bytes
                .get(offset..offset + 2)
                .ok_or_else(malformed)?
                .try_into()
                .unwrap(),
        ))
    }
    fn dword(bytes: &[u8], offset: usize) -> io::Result<u32> {
        Ok(u32::from_le_bytes(
            bytes
                .get(offset..offset + 4)
                .ok_or_else(malformed)?
                .try_into()
                .unwrap(),
        ))
    }
    fn sid(bytes: &[u8]) -> io::Result<&[u8]> {
        if bytes.len() < 8 || bytes[0] != 1 || bytes[1] > 15 {
            return Err(malformed());
        }
        bytes.get(..8 + bytes[1] as usize * 4).ok_or_else(malformed)
    }
    fn field(out: &mut Vec<u8>, bytes: &[u8]) {
        out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        out.extend_from_slice(bytes);
    }
    if bytes.len() < 20 || bytes.len() > 65536 || bytes[0] != 1 {
        return Err(malformed());
    }
    let control = word(bytes, 2)?;
    if control & 0x8000 == 0 {
        return Err(malformed()); // Only self-relative buffers may contain offsets.
    }
    let mut out = b"openbuff-security-v1\0".to_vec();
    out.push(bytes[0]);
    // SELF_RELATIVE and OWNER/GROUP/DACL/SACL_DEFAULTED are serialization and
    // provenance only. Do not mask auto-inheritance or access-affecting bits.
    out.extend_from_slice(&(control & !(0x8000 | 0x0001 | 0x0002 | 0x0008 | 0x0020)).to_le_bytes());
    out.push(if control & 0x4000 != 0 { bytes[1] } else { 0 });
    for offset in [4, 8] {
        // owner, group
        let start = dword(bytes, offset)? as usize;
        if start == 0 {
            field(&mut out, &[]);
        } else {
            if start < 20 {
                return Err(malformed());
            }
            field(&mut out, sid(bytes.get(start..).ok_or_else(malformed)?)?);
        }
    }
    for (offset, present) in [(16, 0x0004), (12, 0x0010)] {
        // DACL, SACL
        if control & present == 0 {
            out.push(0); // Absent ACL; offsets have no meaning.
            continue;
        }
        let start = dword(bytes, offset)? as usize;
        if start == 0 {
            out.push(1); // Present NULL ACL is distinct from an empty ACL.
            continue;
        }
        if start < 20 {
            return Err(malformed());
        }
        let remaining = bytes.get(start..).ok_or_else(malformed)?;
        let size = word(remaining, 2)? as usize;
        let acl = remaining
            .get(..size)
            .filter(|acl| acl.len() >= 8)
            .ok_or_else(malformed)?;
        if !matches!(acl[0], 2 | 4) {
            return Err(malformed());
        }
        out.push(2);
        let count = word(acl, 4)?;
        out.extend_from_slice(&count.to_le_bytes());
        let mut cursor = 8;
        for _ in 0..count {
            let size = word(acl, cursor + 2)? as usize;
            if size < 4 || size % 4 != 0 {
                return Err(malformed());
            }
            let ace = acl.get(cursor..cursor + size).ok_or_else(malformed)?;
            // Known SID-ending ACEs have no application payload. Ignore only
            // their trailing alignment padding. Other ACEs remain opaque and
            // exact, including callback conditions/resource attributes.
            let sid_offset = match ace[0] {
                0..=3 | 17 | 19 | 20 => Some(8),
                5..=8 => {
                    let flags = dword(ace, 8)?;
                    Some(
                        12 + if flags & 1 != 0 { 16 } else { 0 }
                            + if flags & 2 != 0 { 16 } else { 0 },
                    )
                }
                _ => None,
            };
            let length = if let Some(offset) = sid_offset {
                offset + sid(ace.get(offset..).ok_or_else(malformed)?)?.len()
            } else {
                ace.len()
            };
            out.extend_from_slice(&ace[..2]); // Type and all ACE flags.
            field(&mut out, &ace[4..length]); // Mask, GUIDs, SID, opaque data.
            cursor += size;
        }
    }
    Ok(out)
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

    fn sddl_bytes(sddl: &str) -> Vec<u8> {
        let text: Vec<u16> = sddl.encode_utf16().chain(Some(0)).collect();
        let mut descriptor = null_mut();
        let mut length = 0;
        assert_ne!(
            unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    text.as_ptr(),
                    1,
                    &mut descriptor,
                    &mut length,
                )
            },
            0
        );
        let bytes = unsafe { std::slice::from_raw_parts(descriptor.cast::<u8>(), length as usize) }
            .to_vec();
        unsafe {
            LocalFree(descriptor);
        }
        bytes
    }

    #[test]
    fn logical_security_ignores_layout_padding_and_defaulted_provenance() {
        let bytes = sddl_bytes("O:SYG:BAD:AI(A;ID;FA;;;SY)S:P(AU;SAFA;FW;;;WD)(ML;;NW;;;LW)");
        let mut relocated = bytes[..20].to_vec();
        relocated[1] = 0x7f; // RM byte is unused without SE_RM_CONTROL_VALID.
        let control = u16::from_le_bytes(bytes[2..4].try_into().unwrap()) | 0x002b;
        relocated[2..4].copy_from_slice(&control.to_le_bytes());
        // Reorder all four sections, insert gaps and give ACLs spare capacity.
        for offset in [16, 12, 8, 4] {
            let start = u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap()) as usize;
            assert_ne!(start, 0);
            let length = if offset >= 12 {
                u16::from_le_bytes(bytes[start + 2..start + 4].try_into().unwrap()) as usize
            } else {
                8 + bytes[start + 1] as usize * 4
            };
            relocated.extend_from_slice(&[0xcc; 12]);
            let next = relocated.len();
            relocated[offset..offset + 4].copy_from_slice(&(next as u32).to_le_bytes());
            relocated.extend_from_slice(&bytes[start..start + length]);
            if offset >= 12 {
                relocated[next] = 4; // ACL_REVISION_DS supports the same ACEs.
                relocated[next + 1] = 0x77; // Reserved ACL fields are not policy.
                relocated[next + 6..next + 8].copy_from_slice(&[0x66, 0x55]);
                relocated.extend_from_slice(&[0xaa; 16]);
                relocated[next + 2..next + 4]
                    .copy_from_slice(&((length + 16) as u16).to_le_bytes());
            }
        }
        assert_ne!(bytes, relocated);
        assert_eq!(
            canonical_security_descriptor(&bytes).unwrap(),
            canonical_security_descriptor(&relocated).unwrap()
        );
    }

    #[test]
    fn logical_security_retains_access_audit_integrity_and_inheritance_semantics() {
        let base = "O:SYG:BAD:P(A;;FA;;;SY)S:P(AU;SAFA;FW;;;WD)(ML;;NW;;;LW)";
        let expected = canonical_security_descriptor(&sddl_bytes(base)).unwrap();
        for changed in [
            base.replacen("O:SY", "O:BA", 1),
            base.replacen("G:BA", "G:SY", 1),
            base.replacen("FA", "FR", 1),
            base.replacen("(A;;", "(A;OI;", 1),
            base.replacen("(A;;", "(D;;", 1),
            base.replacen("D:P", "D:", 1),
            base.replacen("S:P", "S:", 1),
            base.replacen("SAFA", "SA", 1),
            base.replacen("FW;;;WD", "FR;;;WD", 1),
            base.replacen("NW;;;LW", "NW;;;ME", 1),
            base.replacen("NW;;;LW", "NRNW;;;LW", 1),
        ] {
            assert_ne!(
                expected,
                canonical_security_descriptor(&sddl_bytes(&changed)).unwrap(),
                "{changed}"
            );
        }
        let mut bytes = sddl_bytes(base);
        for flag in [0x0100u16, 0x0200, 0x0400, 0x0800, 0x4000] {
            let control = u16::from_le_bytes(bytes[2..4].try_into().unwrap());
            bytes[2..4].copy_from_slice(&(control ^ flag).to_le_bytes());
            assert_ne!(expected, canonical_security_descriptor(&bytes).unwrap());
            bytes[2..4].copy_from_slice(&control.to_le_bytes());
        }
        let first = sddl_bytes("D:P(A;;FA;;;SY)(D;;FW;;;WD)");
        let reversed = sddl_bytes("D:P(D;;FW;;;WD)(A;;FA;;;SY)");
        assert_ne!(
            canonical_security_descriptor(&first).unwrap(),
            canonical_security_descriptor(&reversed).unwrap()
        );
        // Absent, NULL and present empty ACLs must remain distinct.
        let absent = sddl_bytes("O:SY");
        let null_acl = sddl_bytes("O:SYD:NO_ACCESS_CONTROL");
        let empty_acl = sddl_bytes("O:SYD:");
        let keys: Vec<_> = [absent, null_acl, empty_acl]
            .iter()
            .map(|b| canonical_security_descriptor(b).unwrap())
            .collect();
        assert_ne!(keys[0], keys[1]);
        assert_ne!(keys[0], keys[2]);
        assert_ne!(keys[1], keys[2]);
        assert!(canonical_security_descriptor(&bytes[..19]).is_err());
        bytes[16..20].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(canonical_security_descriptor(&bytes).is_err());
    }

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
