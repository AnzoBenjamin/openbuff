//! Exact descriptor ACL transport and a bounded, stable security identity.
use super::*;
use std::{ffi::c_void, os::fd::AsRawFd};

type Acl = *mut c_void;
type Flagset = *mut c_void;
const EXTENDED: libc::c_int = 0x100;
// Public Darwin acl_flag_t values, distinct from ACE inheritance flags.
const SUPPORTED_FLAGS: u32 = 1 | (1 << 17); // DEFER_INHERIT | NO_INHERIT
const MAX_ACL: usize = 64 * 1024;
extern "C" {
    fn acl_init(count: libc::c_int) -> Acl;
    fn acl_get_fd_np(fd: libc::c_int, kind: libc::c_int) -> Acl;
    fn acl_set_fd_np(fd: libc::c_int, acl: Acl, kind: libc::c_int) -> libc::c_int;
    fn acl_size(acl: Acl) -> libc::ssize_t;
    fn acl_to_text(acl: Acl, size: *mut libc::ssize_t) -> *mut libc::c_char;
    fn acl_get_flagset_np(object: *mut c_void, flags: *mut Flagset) -> libc::c_int;
    fn acl_get_flag_np(flags: Flagset, flag: u32) -> libc::c_int;
    fn acl_free(value: *mut c_void) -> libc::c_int;
}

struct Owned(Acl);
impl Drop for Owned {
    fn drop(&mut self) {
        unsafe {
            acl_free(self.0);
        }
    }
}

fn get(file: &File) -> R<Owned> {
    let mut acl = unsafe { acl_get_fd_np(file.as_raw_fd(), EXTENDED) };
    if acl.is_null() {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() != Some(libc::ENOENT) {
            return Err(error.into());
        }
        // Setting an explicit empty ACL also removes a destination's inherited
        // ACEs when the source has no extended ACL. Never retain destination
        // inheritance merely because the source descriptor returned ENOENT.
        acl = unsafe { acl_init(0) };
        if acl.is_null() {
            return Err(std::io::Error::last_os_error().into());
        }
    }
    let acl = Owned(acl);
    let size = unsafe { acl_size(acl.0) };
    if size < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    if size as usize > MAX_ACL {
        return Err(unsupported("ACL exceeds its preservation bound"));
    }
    Ok(acl)
}

fn flags(acl: &Owned) -> R<u32> {
    let mut set = std::ptr::null_mut();
    txfs::status(unsafe { acl_get_flagset_np(acl.0, &mut set) })?;
    if set.is_null() {
        return Err(unsupported("ACL flagset is unavailable"));
    }
    let mut bits = 0;
    // Query every bit through the public API; do not inspect opaque structures
    // or silently omit security flags unknown to this implementation.
    for bit in 0..32 {
        let mask = 1u32 << bit;
        match unsafe { acl_get_flag_np(set, mask) } {
            0 => {}
            1 => bits |= mask,
            _ => return Err(std::io::Error::last_os_error().into()),
        }
    }
    if bits & !SUPPORTED_FLAGS != 0 {
        return Err(unsupported("ACL contains unsupported policy flags"));
    }
    Ok(bits)
}

pub(super) fn identity(file: &File) -> R<(String, u32)> {
    let acl = get(file)?;
    let flags = flags(&acl)?;
    let mut length = 0;
    let text = unsafe { acl_to_text(acl.0, &mut length) };
    if text.is_null() {
        return Err(std::io::Error::last_os_error().into());
    }
    let _text = Owned(text.cast());
    if length < 0 || length as usize > MAX_ACL {
        return Err(unsupported("ACL text exceeds its preservation bound"));
    }
    let bytes = unsafe { std::slice::from_raw_parts(text.cast::<u8>(), length as usize) };
    // Only empty entries normalize to absence. ACL-level flags remain an
    // explicit part of the identity even for a zero-entry ACL.
    Ok((
        sha256_label(if bytes == b"!#acl 1\n" { b"" } else { bytes }),
        flags,
    ))
}

pub(super) fn copy(source: &File, destination: &File) -> R<()> {
    let acl = get(source)?;
    flags(&acl)?;
    // The full source object includes ACE order, inherited ACE flags and
    // ACL-level flags. fcopyfile's merge with destination inheritance cannot
    // serve as an exact ACL copy across directories with different policies.
    txfs::status(unsafe { acl_set_fd_np(destination.as_raw_fd(), acl.0, EXTENDED) })?;
    Ok(())
}
