//! Darwin metadata identities and named ancestry fencing for transactions.
use super::*;
use std::{
    ffi::CString,
    os::{fd::AsRawFd, macos::fs::MetadataExt as _},
};

// Darwin's ACL API is not declared by libc. ACL_TYPE_EXTENDED is 0x100.
type Acl = *mut libc::c_void;
extern "C" {
    fn acl_get_fd_np(fd: libc::c_int, kind: libc::c_int) -> Acl;
    fn acl_size(acl: Acl) -> libc::ssize_t;
    fn acl_to_text(acl: Acl, size: *mut libc::ssize_t) -> *mut libc::c_char;
    fn acl_free(value: *mut libc::c_void) -> libc::c_int;
}

const MAX_METADATA: usize = MAX_CONTENT_BYTES;
const MAX_ACL: usize = 64 * 1024;
const MAX_NAMES: usize = 64 * 1024;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(super) struct MetadataIdentity {
    uid: u32,
    gid: u32,
    mode: u32,
    flags: u32,
    acl: String,
    attributes: Vec<(String, usize, String)>,
}

fn unsupported(message: &str) -> Refusal {
    Refusal::new("unsupported-file-metadata", message)
}

fn acl_identity(file: &File) -> R<String> {
    let acl = unsafe { acl_get_fd_np(file.as_raw_fd(), 0x100) };
    if acl.is_null() {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::ENOENT) {
            return Ok(sha256_label(b""));
        }
        return Err(error.into());
    }
    struct Free(Acl);
    impl Drop for Free {
        fn drop(&mut self) {
            unsafe {
                acl_free(self.0);
            }
        }
    }
    let _acl = Free(acl);
    let size = unsafe { acl_size(acl) };
    if size < 0 || size as usize > MAX_ACL {
        return Err(unsupported("ACL exceeds its preservation bound"));
    }
    let mut length = 0;
    let text = unsafe { acl_to_text(acl, &mut length) };
    if text.is_null() {
        return Err(std::io::Error::last_os_error().into());
    }
    let _text = Free(text.cast());
    if length < 0 || length as usize > MAX_ACL {
        return Err(unsupported("ACL text exceeds its preservation bound"));
    }
    let bytes = unsafe { std::slice::from_raw_parts(text.cast::<u8>(), length as usize) };
    // The empty extended ACL and absence carry the same security policy.
    Ok(sha256_label(if bytes == b"!#acl 1\n" {
        b""
    } else {
        bytes
    }))
}

pub(super) fn metadata_identity(file: &File) -> R<MetadataIdentity> {
    let stat = file.metadata()?;
    // Compression, tracked/dataless objects, immutable/append flags and unknown
    // flags need transformations this authority cannot safely undo. Refuse
    // before linking, renaming or deleting a live object.
    if stat.st_flags() & !(libc::UF_NODUMP | libc::UF_HIDDEN) != 0 {
        return Err(unsupported("file flags cannot be preserved reversibly"));
    }
    let fd = file.as_raw_fd();
    let size = unsafe { libc::flistxattr(fd, std::ptr::null_mut(), 0, 0) };
    if size < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    if size as usize > MAX_NAMES {
        return Err(unsupported("attribute names exceed their bound"));
    }
    let mut names = vec![0u8; size as usize];
    let count = unsafe { libc::flistxattr(fd, names.as_mut_ptr().cast(), names.len(), 0) };
    if count != size {
        return Err(Refusal::new(
            "basis-conflict",
            "attributes changed while listing",
        ));
    }
    let mut attributes = Vec::new();
    let mut remaining = MAX_METADATA;
    for name in names.split(|b| *b == 0).filter(|name| !name.is_empty()) {
        if attributes.len() >= 256 {
            return Err(unsupported("too many extended attributes"));
        }
        let name = CString::new(name).map_err(|_| unsupported("invalid attribute name"))?;
        let size = unsafe { libc::fgetxattr(fd, name.as_ptr(), std::ptr::null_mut(), 0, 0, 0) };
        if size < 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        if size as usize > remaining {
            return Err(unsupported(
                "extended attributes exceed their preservation bound",
            ));
        }
        remaining -= size as usize;
        let mut bytes = vec![0u8; size as usize];
        let read = unsafe {
            libc::fgetxattr(
                fd,
                name.as_ptr(),
                bytes.as_mut_ptr().cast(),
                bytes.len(),
                0,
                0,
            )
        };
        if read != size {
            return Err(Refusal::new(
                "basis-conflict",
                "attribute changed during reading",
            ));
        }
        attributes.push((
            hex_encode(name.as_bytes()),
            bytes.len(),
            sha256_label(&bytes),
        ));
    }
    attributes.sort();
    Ok(MetadataIdentity {
        uid: stat.uid(),
        gid: stat.gid(),
        mode: stat.mode() & 0o7777,
        flags: stat.st_flags(),
        acl: acl_identity(file)?,
        attributes,
    })
}

pub(in super::super) fn file_identity(path: &Path) -> R<Option<FileIdentity>> {
    let file = match txfs::read(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    identity(&file).map(Some)
}

pub(super) fn identity(file: &File) -> R<FileIdentity> {
    let before = file.metadata()?;
    if !before.is_file() || before.len() > MAX_CONTENT_BYTES as u64 {
        return Err(Refusal::new(
            "invalid-transaction-file",
            "expected a bounded regular file",
        ));
    }
    let metadata = metadata_identity(file)?;
    let mut bytes = Vec::new();
    // Cloned descriptors share offsets; positional reads avoid changing a
    // retained source's position when identity is checked repeatedly.
    use std::os::unix::fs::FileExt;
    let mut buffer = [0u8; 8192];
    loop {
        let count = file.read_at(&mut buffer, bytes.len() as u64)?;
        if count == 0 {
            break;
        }
        bytes.extend_from_slice(&buffer[..count]);
        if bytes.len() > MAX_CONTENT_BYTES {
            return Err(Refusal::new("basis-conflict", "file grew during reading"));
        }
    }
    let after = file.metadata()?;
    if (
        before.dev(),
        before.ino(),
        before.len(),
        before.mtime(),
        before.mtime_nsec(),
        before.ctime(),
        before.ctime_nsec(),
    ) != (
        after.dev(),
        after.ino(),
        after.len(),
        after.mtime(),
        after.mtime_nsec(),
        after.ctime(),
        after.ctime_nsec(),
    ) || bytes.len() as u64 != after.len()
        || metadata != metadata_identity(file)?
    {
        return Err(Refusal::new(
            "basis-conflict",
            "file or metadata changed during reading",
        ));
    }
    Ok(FileIdentity {
        dev: before.dev(),
        ino: before.ino(),
        mode: before.mode() & 0o777,
        hash: sha256_label(&bytes),
        mac_metadata: Some(metadata),
    })
}

/// fcopyfile is a transport, never the authority for what was retained.
/// Compare independently read ownership, mode, ACL, flags and every xattr.
pub(super) fn preserve(
    source: &File,
    destination: &File,
    expected: &FileIdentity,
    mode: u32,
) -> R<()> {
    let mut wanted = expected
        .mac_metadata
        .clone()
        .ok_or_else(|| unsupported("source metadata identity is missing"))?;
    if identity(source)? != *expected {
        return Err(Refusal::new("basis-conflict", "metadata source changed"));
    }
    txfs::status(unsafe {
        libc::fcopyfile(
            source.as_raw_fd(),
            destination.as_raw_fd(),
            std::ptr::null_mut(),
            libc::COPYFILE_METADATA,
        )
    })?;
    txfs::status(unsafe { libc::fchown(destination.as_raw_fd(), wanted.uid, wanted.gid) })?;
    wanted.mode = (wanted.mode & 0o7000) | mode;
    txfs::status(unsafe { libc::fchmod(destination.as_raw_fd(), wanted.mode as libc::mode_t) })?;
    if metadata_identity(destination)? != wanted || identity(source)? != *expected {
        return Err(unsupported(
            "copied metadata does not exactly match the captured source",
        ));
    }
    Ok(())
}

pub(super) fn validate_security_sources(rows: &[Value]) -> R<()> {
    for row in rows {
        if let Some(source) = row.get("securityFrom").filter(|value| !value.is_null()) {
            let source = source.as_str().ok_or_else(|| {
                Refusal::new(
                    "bad-transaction",
                    "securityFrom must name a same-group deletion",
                )
            })?;
            let valid = rows.iter().any(|candidate| {
                candidate.get("scope").and_then(Value::as_str) == Some(source)
                    && candidate.get("basis").is_some_and(Value::is_string)
                    && candidate.get("contentHex") == Some(&Value::Null)
                    && candidate.get("securityFrom").is_none_or(Value::is_null)
            });
            if !valid
                || row.get("scope").and_then(Value::as_str) == Some(source)
                || row.get("basis") != Some(&Value::Null)
                || !row.get("contentHex").is_some_and(Value::is_string)
            {
                return Err(Refusal::new(
                    "bad-transaction",
                    "securityFrom requires a create and an exact leased same-group deletion",
                ));
            }
        }
    }
    Ok(())
}

pub(super) fn link_security_sources(rows: &[Value], items: &mut [Prepared]) -> R<()> {
    for (index, row) in rows.iter().enumerate() {
        if let Some(source) = row.get("securityFrom").and_then(Value::as_str) {
            let before = items
                .iter()
                .find(|item| item.stage.scope == source && item.content.is_none())
                .and_then(|item| item.stage.before.clone())
                .ok_or_else(|| {
                    Refusal::new(
                        "bad-transaction",
                        "metadata source is not an exact deletion",
                    )
                })?;
            if row.get("mode").is_none_or(Value::is_null) {
                items[index].mode = before.mode;
            }
            items[index].metadata_source = Some((source.to_owned(), before));
        }
    }
    Ok(())
}

pub(super) struct Cleanup {
    path: PathBuf,
    file: File,
    keep: bool,
}
impl Cleanup {
    pub(super) fn new(path: &Path, file: &File) -> R<Self> {
        Ok(Self {
            path: path.to_owned(),
            file: file.try_clone()?,
            keep: false,
        })
    }
    pub(super) fn keep(&mut self) {
        self.keep = true;
    }
}
impl Drop for Cleanup {
    fn drop(&mut self) {
        if !self.keep {
            let _ = remove_created(&self.path, &self.file);
        }
    }
}

pub(super) fn remove_created(path: &Path, created: &File) -> R<()> {
    let current = match txfs::read(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let held = created.metadata()?;
    let named = current.metadata()?;
    if (held.dev(), held.ino()) == (named.dev(), named.ino()) {
        txfs::remove_file(path)?;
    }
    Ok(())
}

pub(super) fn require_stage(stage: &Stage) -> R<()> {
    if stage.mac_ancestors.is_none()
        || stage
            .before
            .iter()
            .chain(stage.after.iter())
            .any(|id| id.mac_metadata.is_none())
    {
        return Err(Refusal::new(
            "missing-macos-metadata",
            "legacy staging cannot authorize macOS publication or recovery",
        ));
    }
    Ok(())
}

/// Walk the named checkout from / with no symlink traversal, then the relative
/// target parent. Keeping every identity detects ancestor substitution even
/// when an attacker moves the original final parent underneath a new ancestor.
pub(super) fn parent(
    authority: &Authority,
    scope: &str,
    create: bool,
) -> R<(File, Vec<DirectoryIdentity>)> {
    let mut directory = File::open("/")?;
    let mut identities = vec![directory_identity(&directory)?];
    for component in authority
        .root
        .components()
        .filter(|p| *p != Component::RootDir)
    {
        let Component::Normal(name) = component else {
            return Err(Refusal::new("parent-changed", "invalid checkout ancestor"));
        };
        directory = txfs::open_directory(&anchored(&directory).join(name))?;
        identities.push(directory_identity(&directory)?);
    }
    if directory_identity(&directory)? != directory_identity(&authority._root_gate)? {
        return Err(Refusal::new(
            "parent-changed",
            "named checkout was replaced",
        ));
    }
    for component in Path::new(scope)
        .parent()
        .unwrap_or(Path::new(""))
        .components()
    {
        let Component::Normal(name) = component else {
            return Err(Refusal::new("bad-scope", "invalid parent component"));
        };
        let path = anchored(&directory).join(name);
        if create {
            match txfs::create_dir(&path) {
                Ok(()) => directory.sync_all()?,
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
        }
        directory = txfs::open_directory(&path)?;
        identities.push(directory_identity(&directory)?);
    }
    Ok((directory, identities))
}
