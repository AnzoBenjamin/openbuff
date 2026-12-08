//! Transaction I/O. Linux keeps its existing /proc anchoring; macOS tokens
//! are parsed here and are never handed to the filesystem as pathname aliases.
use super::*;

#[cfg(target_os = "macos")]
use std::{
    ffi::CString,
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::ffi::OsStrExt,
    },
};

#[cfg(target_os = "macos")]
const PREFIX: &str = "/@openbuff-held-directory";

#[cfg(target_os = "macos")]
pub(in super::super) fn anchored(directory: &File) -> PathBuf {
    PathBuf::from(PREFIX).join(directory.as_raw_fd().to_string())
}

#[cfg(target_os = "macos")]
fn entry(path: &Path) -> std::io::Result<(libc::c_int, CString)> {
    let mut parts = path
        .strip_prefix(PREFIX)
        .map_err(|_| std::io::Error::from_raw_os_error(libc::EINVAL))?
        .components();
    let fd = parts
        .next()
        .and_then(|p| p.as_os_str().to_str()?.parse::<i32>().ok())
        .filter(|fd| *fd >= 0)
        .ok_or_else(|| std::io::Error::from_raw_os_error(libc::EINVAL))?;
    let Some(Component::Normal(leaf)) = parts.next() else {
        return Err(std::io::Error::from_raw_os_error(libc::EINVAL));
    };
    if parts.next().is_some() {
        return Err(std::io::Error::from_raw_os_error(libc::EINVAL));
    }
    Ok((fd, CString::new(leaf.as_bytes())?))
}

#[cfg(target_os = "macos")]
pub(super) fn status(value: libc::c_int) -> std::io::Result<()> {
    if value == -1 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn open(path: &Path, flags: i32, mode: libc::mode_t) -> std::io::Result<File> {
    let (fd, leaf) = entry(path)?;
    let opened = unsafe {
        libc::openat(
            fd,
            leaf.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            mode as libc::c_uint,
        )
    };
    status(opened)?;
    Ok(unsafe { File::from_raw_fd(opened) })
}

pub(super) fn open_directory(path: &Path) -> std::io::Result<File> {
    #[cfg(target_os = "macos")]
    {
        open(path, libc::O_RDONLY | libc::O_DIRECTORY, 0)
    }
    #[cfg(not(target_os = "macos"))]
    {
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
            .open(path)
    }
}

pub(super) fn create(path: &Path) -> std::io::Result<File> {
    #[cfg(target_os = "macos")]
    {
        open(path, libc::O_RDWR | libc::O_CREAT | libc::O_EXCL, 0o600)
    }
    #[cfg(not(target_os = "macos"))]
    {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
    }
}

pub(super) fn create_dir(path: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let (fd, leaf) = entry(path)?;
        status(unsafe { libc::mkdirat(fd, leaf.as_ptr(), 0o777) })
    }
    #[cfg(not(target_os = "macos"))]
    {
        fs::create_dir(path)
    }
}

pub(super) fn hard_link(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let (src, from) = entry(from)?;
        let (dst, to) = entry(to)?;
        status(unsafe { libc::linkat(src, from.as_ptr(), dst, to.as_ptr(), 0) })
    }
    #[cfg(not(target_os = "macos"))]
    {
        fs::hard_link(from, to)
    }
}

pub(super) fn rename(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let (src, from) = entry(from)?;
        let (dst, to) = entry(to)?;
        status(unsafe { libc::renameat(src, from.as_ptr(), dst, to.as_ptr()) })
    }
    #[cfg(not(target_os = "macos"))]
    {
        fs::rename(from, to)
    }
}

pub(super) fn remove_file(path: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let (fd, leaf) = entry(path)?;
        status(unsafe { libc::unlinkat(fd, leaf.as_ptr(), 0) })
    }
    #[cfg(not(target_os = "macos"))]
    {
        fs::remove_file(path)
    }
}

#[cfg(target_os = "macos")]
pub(in super::super) fn rename_no_replace(from: &Path, to: &Path) -> R<()> {
    let (src, from) = entry(from)?;
    let (dst, to) = entry(to)?;
    status(unsafe { libc::renameatx_np(src, from.as_ptr(), dst, to.as_ptr(), libc::RENAME_EXCL) })?;
    Ok(())
}

/// Open arbitrary identity probes without following any pathname component.
/// Mutation paths must use held-directory tokens, never this absolute probe.
#[cfg(target_os = "macos")]
pub(super) fn read(path: &Path) -> std::io::Result<File> {
    if path.starts_with(PREFIX) {
        return open(path, libc::O_RDONLY, 0);
    }
    if !path.is_absolute() {
        return Err(std::io::Error::from_raw_os_error(libc::EINVAL));
    }
    let mut directory = File::open("/")?;
    let mut parts = path
        .components()
        .filter(|p| *p != Component::RootDir)
        .peekable();
    while let Some(Component::Normal(part)) = parts.next() {
        let child = anchored(&directory).join(part);
        if parts.peek().is_none() {
            return open(&child, libc::O_RDONLY, 0);
        }
        directory = open_directory(&child)?;
    }
    Err(std::io::Error::from_raw_os_error(libc::EINVAL))
}
